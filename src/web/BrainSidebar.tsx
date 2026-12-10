import { type FormEvent, type KeyboardEvent, useCallback, useEffect, useMemo, useState } from "react";
import type { DocumentSearchItem } from "../shared/chat.js";
import {
  BRAIN_NOTE_KINDS,
  type AdbStatusResponse,
  type BrainNoteKind,
  type BrainNoteRecord,
  type MemorySimilarMatch
} from "../shared/memory.js";
import {
  checkSimilarMemory,
  createBrainNote,
  fetchAdbStatus,
  fetchBrainDocuments,
  fetchBrainNotes,
  fetchDocuments,
  setDocumentInBrain,
  supersedeBrainNote,
  updateBrainNote
} from "./chatClient.js";
import { BrainIcon, FileTextIcon, LinkIcon, PlusIcon, XIcon } from "./icons.js";
import { formatRelativeTimeShort } from "./relativeTime.js";

export interface BrainCaptureDraft {
  key: number;
  title: string;
  content: string;
  kind?: BrainNoteKind;
  repos?: string[];
  tags?: string[];
  derivedFrom?: string[];
}

export interface BrainSidebarProps {
  selectedNoteId: string | null;
  refreshToken: number;
  captureDraft: BrainCaptureDraft | null;
  onConsumeCaptureDraft: () => void;
  onOpenBrainNote: (id: string, filePath?: string | null) => void;
  onOpenDocumentPath: (relativePath: string) => void;
  /** Plan 48 D6: start an Ask Brain session with this question as its first message. */
  onAskBrain: (question: string) => Promise<void> | void;
  onCloseMobile: () => void;
  onNoteMutated?: () => void;
}

const KIND_LABELS: Record<BrainNoteKind, string> = {
  til: "TIL",
  decision: "Decision",
  pattern: "Pattern",
  postmortem: "Postmortem",
  reference: "Reference"
};

function splitCommaList(value: string): string[] {
  return Array.from(
    new Set(
      value
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean)
    )
  );
}

function closeOnMobile(onCloseMobile: () => void) {
  if (typeof window !== "undefined" && window.innerWidth < 1024) {
    onCloseMobile();
  }
}

/** A library note that could join the Brain: notes zone, not a Brain note, not already in. */
function canJoinBrain(doc: DocumentSearchItem): boolean {
  return !doc.isBrainNote && !doc.relativePath.startsWith("notes/brain/") && !doc.inBrainAt;
}

/**
 * Plan 48 D6: the Brain tab does three things (ask, write a note, include a library note) and
 * lists what the Brain holds.
 */
export function BrainSidebar({
  selectedNoteId,
  refreshToken,
  captureDraft,
  onConsumeCaptureDraft,
  onOpenBrainNote,
  onOpenDocumentPath,
  onAskBrain,
  onCloseMobile,
  onNoteMutated
}: BrainSidebarProps) {
  const [question, setQuestion] = useState("");
  const [asking, setAsking] = useState(false);
  const [filter, setFilter] = useState("");

  const [adbStatus, setAdbStatus] = useState<AdbStatusResponse | null>(null);
  const [notes, setNotes] = useState<BrainNoteRecord[]>([]);
  const [brainDocs, setBrainDocs] = useState<DocumentSearchItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [listToken, setListToken] = useState(0);

  // Add from Documents picker
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerQuery, setPickerQuery] = useState("");
  const [pickerDocs, setPickerDocs] = useState<DocumentSearchItem[]>([]);
  const [pickerLoading, setPickerLoading] = useState(false);
  const [busyDocId, setBusyDocId] = useState<string | null>(null);

  // Quick capture panel state
  const [captureOpen, setCaptureOpen] = useState(false);
  const [capTitle, setCapTitle] = useState("");
  const [capKind, setCapKind] = useState<BrainNoteKind>("decision");
  const [capReposText, setCapReposText] = useState("");
  const [capTagsText, setCapTagsText] = useState("");
  const [capDerivedFrom, setCapDerivedFrom] = useState<string[]>([]);
  const [capContent, setCapContent] = useState("");
  const [similarMatches, setSimilarMatches] = useState<MemorySimilarMatch[]>([]);
  const [allowDuplicate, setAllowDuplicate] = useState(false);
  const [savingCapture, setSavingCapture] = useState(false);
  const [captureError, setCaptureError] = useState<string | null>(null);

  // Open prefilled capture draft when user triggers "Save to Brain" or "Distill to Brain"
  useEffect(() => {
    if (!captureDraft) return;
    setCaptureOpen(true);
    setCapTitle(captureDraft.title);
    setCapKind(captureDraft.kind ?? "decision");
    setCapReposText((captureDraft.repos ?? []).join(", "));
    setCapTagsText((captureDraft.tags ?? []).join(", "));
    setCapDerivedFrom(captureDraft.derivedFrom ?? []);
    setCapContent(captureDraft.content);
    setSimilarMatches([]);
    setAllowDuplicate(false);
    setCaptureError(null);
    onConsumeCaptureDraft();
  }, [captureDraft, onConsumeCaptureDraft]);

  useEffect(() => {
    const controller = new AbortController();
    void fetchAdbStatus(controller.signal)
      .then(setAdbStatus)
      .catch(() => {});
    return () => controller.abort();
  }, [refreshToken]);

  useEffect(() => {
    const controller = new AbortController();
    setErrorMessage(null);
    void Promise.all([
      fetchBrainNotes({ status: "active" }, controller.signal),
      fetchBrainDocuments(controller.signal).catch(() => [] as DocumentSearchItem[])
    ])
      .then(([noteList, docList]) => {
        setNotes(noteList);
        setBrainDocs(docList);
        setLoading(false);
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        setErrorMessage(err instanceof Error ? err.message : "Failed to load the Brain");
        setLoading(false);
      });
    return () => controller.abort();
  }, [refreshToken, listToken]);

  useEffect(() => {
    if (!pickerOpen) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      setPickerLoading(true);
      void fetchDocuments({ query: pickerQuery, zone: "notes" }, controller.signal)
        .then((res) => {
          setPickerDocs(res.documents.filter(canJoinBrain));
          setPickerLoading(false);
        })
        .catch(() => {
          if (!controller.signal.aborted) setPickerLoading(false);
        });
    }, 150);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [pickerOpen, pickerQuery, listToken]);

  // Live debounced duplicate guard while composing a Quick Capture note
  useEffect(() => {
    if (!captureOpen) return;
    if (capTitle.trim().length < 3 && capContent.trim().length < 20) {
      setSimilarMatches([]);
      return;
    }
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void checkSimilarMemory({ title: capTitle, content: capContent }, controller.signal)
        .then((res) => {
          setSimilarMatches(res.matches.filter((m) => m.score >= 0.85));
          setAllowDuplicate(false);
        })
        .catch(() => {});
    }, 220);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [captureOpen, capTitle, capContent]);

  const showLocalFallbackBadge = adbStatus !== null && adbStatus.state !== "ok";

  const submitQuestion = async (event?: FormEvent) => {
    event?.preventDefault();
    const text = question.trim();
    if (!text || asking) return;
    setAsking(true);
    try {
      await onAskBrain(text);
      setQuestion("");
      closeOnMobile(onCloseMobile);
    } finally {
      setAsking(false);
    }
  };

  const handleQuestionKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void submitQuestion();
    }
  };

  const toggleDocumentInBrain = async (doc: DocumentSearchItem, inBrain: boolean) => {
    setBusyDocId(doc.id);
    setErrorMessage(null);
    try {
      await setDocumentInBrain(doc.id, inBrain);
      setListToken((prev) => prev + 1);
      onNoteMutated?.();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Failed to update the Brain");
    } finally {
      setBusyDocId(null);
    }
  };

  const closeAndResetCapture = useCallback(() => {
    setCaptureOpen(false);
    setCaptureError(null);
    setSimilarMatches([]);
    setAllowDuplicate(false);
  }, []);

  const handleOpenNewCapture = () => {
    setCapTitle("");
    setCapKind("decision");
    setCapReposText("");
    setCapTagsText("");
    setCapDerivedFrom([]);
    setCapContent("");
    setSimilarMatches([]);
    setAllowDuplicate(false);
    setCaptureError(null);
    setCaptureOpen(true);
  };

  const handleCreateNote = async (links: string[] = []) => {
    const title = capTitle.trim();
    if (!title) {
      setCaptureError("Title is required.");
      return;
    }
    if (similarMatches.length > 0 && !allowDuplicate && links.length === 0) {
      setCaptureError(
        "Choose an action for the similar note below (Update existing, Supersede, Link as related, or Keep separate)."
      );
      return;
    }
    setSavingCapture(true);
    setCaptureError(null);
    try {
      const created = await createBrainNote({
        title,
        content: capContent,
        kind: capKind,
        repos: splitCommaList(capReposText),
        tags: splitCommaList(capTagsText),
        derivedFrom: capDerivedFrom,
        links
      });
      closeAndResetCapture();
      onNoteMutated?.();
      onOpenBrainNote(created.note.id, created.note.relativePath);
      closeOnMobile(onCloseMobile);
    } catch (err) {
      setCaptureError(err instanceof Error ? err.message : "Failed to save brain note");
    } finally {
      setSavingCapture(false);
    }
  };

  const handleUpdateExisting = async (targetId: string) => {
    setSavingCapture(true);
    setCaptureError(null);
    try {
      const updated = await updateBrainNote(targetId, {
        title: capTitle.trim() || undefined,
        content: capContent,
        kind: capKind,
        repos: splitCommaList(capReposText),
        tags: splitCommaList(capTagsText)
      });
      closeAndResetCapture();
      onNoteMutated?.();
      onOpenBrainNote(updated.note.id, updated.note.relativePath);
    } catch (err) {
      setCaptureError(err instanceof Error ? err.message : "Failed to update existing note");
    } finally {
      setSavingCapture(false);
    }
  };

  const handleSupersedeExisting = async (targetId: string) => {
    setSavingCapture(true);
    setCaptureError(null);
    try {
      const res = await supersedeBrainNote(targetId, {
        title: capTitle.trim() || undefined,
        content: capContent,
        kind: capKind,
        repos: splitCommaList(capReposText),
        tags: splitCommaList(capTagsText)
      });
      closeAndResetCapture();
      onNoteMutated?.();
      onOpenBrainNote(res.note.id, res.note.relativePath);
    } catch (err) {
      setCaptureError(err instanceof Error ? err.message : "Failed to supersede note");
    } finally {
      setSavingCapture(false);
    }
  };

  const filterLower = filter.trim().toLowerCase();
  const visibleNotes = useMemo(
    () =>
      [...notes]
        .filter(
          (note) =>
            !filterLower ||
            note.title.toLowerCase().includes(filterLower) ||
            note.tags.some((tag) => tag.toLowerCase().includes(filterLower))
        )
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
    [notes, filterLower]
  );
  const visibleDocs = useMemo(
    () =>
      brainDocs.filter(
        (doc) =>
          !filterLower ||
          doc.title.toLowerCase().includes(filterLower) ||
          doc.relativePath.toLowerCase().includes(filterLower)
      ),
    [brainDocs, filterLower]
  );
  const isEmpty = !loading && notes.length === 0 && brainDocs.length === 0;

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      <div className="flex items-center justify-between gap-1.5 px-1">
        <div className="flex items-center gap-1.5">
          <BrainIcon className="h-3.5 w-3.5 text-sky-400" />
          <h2 className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
            Brain
          </h2>
        </div>
        <button
          type="button"
          onClick={handleOpenNewCapture}
          className="inline-flex min-h-9 items-center gap-1 rounded-lg border border-zinc-700 bg-zinc-900 px-2 py-1 text-[11px] font-medium text-zinc-100 transition hover:border-zinc-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 sm:min-h-7"
        >
          <PlusIcon className="h-3 w-3" />
          <span>Note</span>
        </button>
      </div>

      <form
        onSubmit={(e) => void submitQuestion(e)}
        className="mx-1 flex flex-col gap-1.5 rounded-xl border border-sky-500/30 bg-sky-950/20 p-2"
      >
        <textarea
          aria-label="Ask Brain"
          rows={2}
          placeholder="Ask about your notes, documents or past sessions…"
          value={question}
          onChange={(e) => setQuestion(e.target.value)}
          onKeyDown={handleQuestionKeyDown}
          className="w-full resize-none rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-1.5 text-base text-zinc-100 placeholder:text-zinc-500 focus:border-sky-500 focus:outline-none sm:text-xs"
        />
        <div className="flex items-center justify-between gap-2">
          <span className="text-[10px] text-zinc-500">Read-only chat that searches everything</span>
          <button
            type="submit"
            disabled={!question.trim() || asking}
            className="min-h-9 rounded-lg bg-sky-500/90 px-3 py-1 text-[11px] font-semibold text-zinc-950 transition hover:bg-sky-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-300 disabled:opacity-40 sm:min-h-7"
          >
            {asking ? "Starting…" : "Ask"}
          </button>
        </div>
      </form>

      {showLocalFallbackBadge && (
        <div
          data-testid="brain-local-fallback-badge"
          className="mx-1 rounded-lg border border-amber-500/35 bg-amber-950/30 px-2 py-1 text-[11px] text-amber-200"
        >
          Local search (ADB offline)
        </div>
      )}

      {captureOpen && (
        <section
          aria-label="Quick Capture Brain Note"
          className="mx-1 flex flex-col gap-2 rounded-xl border border-zinc-700 bg-zinc-900/90 p-2.5 text-xs shadow-lg"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="font-semibold text-zinc-100">Quick Capture</span>
            <button
              type="button"
              aria-label="Close quick capture"
              onClick={closeAndResetCapture}
              className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
            >
              <XIcon className="h-3.5 w-3.5" />
            </button>
          </div>

          <input
            type="text"
            aria-label="Brain note title"
            placeholder="Title (e.g. Oracle Thin Mode Decision)"
            value={capTitle}
            onChange={(e) => setCapTitle(e.target.value)}
            className="min-h-9 w-full rounded-lg border border-zinc-700 bg-zinc-950 px-2.5 py-1 text-base text-zinc-100 placeholder:text-zinc-500 focus:border-sky-500 focus:outline-none sm:text-xs"
          />

          <div className="grid grid-cols-2 gap-1.5">
            <select
              aria-label="Brain note kind"
              value={capKind}
              onChange={(e) => setCapKind(e.target.value as BrainNoteKind)}
              className="min-h-9 rounded-lg border border-zinc-700 bg-zinc-950 px-2 py-1 text-base text-zinc-100 focus:border-sky-500 focus:outline-none sm:text-xs"
            >
              {BRAIN_NOTE_KINDS.map((k) => (
                <option key={k} value={k}>
                  {KIND_LABELS[k]}
                </option>
              ))}
            </select>
            <input
              type="text"
              aria-label="Brain note repos"
              placeholder="Repos (comma)"
              value={capReposText}
              onChange={(e) => setCapReposText(e.target.value)}
              className="min-h-9 rounded-lg border border-zinc-700 bg-zinc-950 px-2 py-1 text-base text-zinc-100 placeholder:text-zinc-500 focus:border-sky-500 focus:outline-none sm:text-xs"
            />
          </div>

          <input
            type="text"
            aria-label="Brain note tags"
            placeholder="Tags (comma separated)"
            value={capTagsText}
            onChange={(e) => setCapTagsText(e.target.value)}
            className="min-h-9 w-full rounded-lg border border-zinc-700 bg-zinc-950 px-2.5 py-1 text-base text-zinc-100 placeholder:text-zinc-500 focus:border-sky-500 focus:outline-none sm:text-xs"
          />

          <textarea
            aria-label="Brain note content"
            rows={4}
            placeholder="Curated markdown knowledge, [[wikilinks]], code pointers…"
            value={capContent}
            onChange={(e) => setCapContent(e.target.value)}
            className="w-full rounded-lg border border-zinc-700 bg-zinc-950 p-2 text-base text-zinc-100 placeholder:text-zinc-500 focus:border-sky-500 focus:outline-none sm:text-xs"
          />

          {similarMatches.length > 0 && !allowDuplicate && (
            <div
              role="alert"
              data-testid="brain-duplicate-warning"
              className="flex flex-col gap-1.5 rounded-lg border border-amber-500/45 bg-amber-950/35 p-2 text-[11px] text-amber-100"
            >
              <div className="font-semibold text-amber-200">
                Similar note already exists ({Math.round(similarMatches[0]!.score * 100)}% match)
              </div>
              {similarMatches.slice(0, 2).map((match) => (
                <div
                  key={match.id}
                  className="flex flex-col gap-1 rounded border border-amber-500/25 bg-zinc-950/60 p-1.5"
                >
                  <div className="flex items-center justify-between gap-1 font-medium">
                    <span className="truncate text-amber-100">{match.title}</span>
                    <span className="shrink-0 font-mono text-[10px] text-amber-300">
                      {Math.round(match.score * 100)}%
                    </span>
                  </div>
                  <div className="flex flex-wrap gap-1">
                    <button
                      type="button"
                      disabled={savingCapture}
                      onClick={() => void handleUpdateExisting(match.id)}
                      className="rounded border border-sky-500/40 bg-sky-500/15 px-1.5 py-0.5 text-[10px] font-medium text-sky-200 hover:bg-sky-500/25"
                    >
                      Update existing
                    </button>
                    <button
                      type="button"
                      disabled={savingCapture}
                      onClick={() => void handleSupersedeExisting(match.id)}
                      className="rounded border border-amber-500/40 bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-200 hover:bg-amber-500/25"
                    >
                      Supersede
                    </button>
                    <button
                      type="button"
                      disabled={savingCapture}
                      onClick={() => void handleCreateNote([match.id])}
                      className="inline-flex items-center gap-0.5 rounded border border-emerald-500/40 bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-200 hover:bg-emerald-500/25"
                    >
                      <LinkIcon className="h-2.5 w-2.5" />
                      <span>Link as related</span>
                    </button>
                    <button
                      type="button"
                      disabled={savingCapture}
                      onClick={() => setAllowDuplicate(true)}
                      className="rounded border border-zinc-700 bg-zinc-900 px-1.5 py-0.5 text-[10px] text-zinc-300 hover:border-zinc-500"
                    >
                      Keep separate
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}

          {captureError && (
            <p role="alert" className="text-[11px] text-rose-300">
              {captureError}
            </p>
          )}

          <div className="flex items-center justify-end gap-1.5">
            <button
              type="button"
              onClick={closeAndResetCapture}
              className="min-h-8 rounded-lg border border-zinc-700 px-2.5 py-1 text-[11px] text-zinc-300 hover:text-zinc-100"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={savingCapture}
              onClick={() => void handleCreateNote()}
              className="min-h-8 rounded-lg bg-zinc-100 px-3 py-1 text-[11px] font-semibold text-zinc-950 transition hover:bg-white disabled:opacity-50"
            >
              {savingCapture ? "Saving…" : "Save Note"}
            </button>
          </div>
        </section>
      )}

      {pickerOpen && (
        <section
          aria-label="Add from Documents"
          className="mx-1 flex max-h-72 flex-col gap-1.5 rounded-xl border border-zinc-700 bg-zinc-900/90 p-2 text-xs shadow-lg"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="font-semibold text-zinc-100">Add from Documents</span>
            <button
              type="button"
              aria-label="Close Add from Documents"
              onClick={() => setPickerOpen(false)}
              className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
            >
              <XIcon className="h-3.5 w-3.5" />
            </button>
          </div>
          <input
            type="search"
            aria-label="Search library notes"
            placeholder="Search library notes…"
            value={pickerQuery}
            onChange={(e) => setPickerQuery(e.target.value)}
            className="min-h-9 w-full rounded-lg border border-zinc-700 bg-zinc-950 px-2.5 py-1 text-base text-zinc-100 placeholder:text-zinc-500 focus:border-sky-500 focus:outline-none sm:min-h-8 sm:text-xs"
          />
          <ul className="flex min-h-0 flex-col gap-1 overflow-y-auto">
            {pickerLoading && pickerDocs.length === 0 ? (
              <li className="py-3 text-center text-[11px] text-zinc-500">Loading…</li>
            ) : pickerDocs.length === 0 ? (
              <li className="py-3 text-center text-[11px] text-zinc-500">No library notes to add.</li>
            ) : (
              pickerDocs.map((doc) => (
                <li key={doc.id} className="flex items-center gap-1.5">
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[11px] text-zinc-100">{doc.title}</span>
                    <span className="block truncate font-mono text-[10px] text-zinc-500">
                      {doc.relativePath}
                    </span>
                  </span>
                  <button
                    type="button"
                    aria-label={`Add ${doc.title} to the Brain`}
                    disabled={busyDocId === doc.id}
                    onClick={() => void toggleDocumentInBrain(doc, true)}
                    className="min-h-8 shrink-0 rounded-md border border-sky-500/40 bg-sky-500/15 px-2 text-[10px] font-medium text-sky-200 hover:bg-sky-500/25 disabled:opacity-50"
                  >
                    Add
                  </button>
                </li>
              ))
            )}
          </ul>
        </section>
      )}

      {errorMessage && (
        <div
          role="alert"
          className="mx-1 rounded-lg border border-rose-500/40 bg-rose-950/30 px-2.5 py-1.5 text-[11px] text-rose-200"
        >
          {errorMessage}
        </div>
      )}

      <div className="flex items-center gap-1.5 px-1">
        <input
          type="search"
          aria-label="Filter Brain notes"
          placeholder="Filter notes…"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          className="min-h-9 min-w-0 flex-1 rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-1 text-base text-zinc-100 placeholder:text-zinc-500 focus:border-sky-500 focus:outline-none sm:min-h-7 sm:text-xs"
        />
        <button
          type="button"
          aria-expanded={pickerOpen}
          onClick={() => {
            setPickerOpen((open) => !open);
            setPickerQuery("");
          }}
          className="inline-flex min-h-9 shrink-0 items-center gap-1 rounded-lg border border-zinc-800 bg-zinc-900 px-2 py-1 text-[11px] text-zinc-300 transition hover:border-zinc-600 hover:text-zinc-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 sm:min-h-7"
        >
          <FileTextIcon className="h-3 w-3" />
          <span>Add from Documents</span>
        </button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-1">
        {loading ? (
          <div className="space-y-2 py-2">
            <div className="h-12 rounded-lg bg-zinc-900/80 motion-safe:animate-pulse" />
            <div className="h-12 rounded-lg bg-zinc-900/60 motion-safe:animate-pulse" />
          </div>
        ) : isEmpty ? (
          <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed border-zinc-800 p-4 text-center">
            <BrainIcon className="h-5 w-5 text-zinc-500" />
            <p className="text-xs text-zinc-400">
              The Brain is empty. Write a note, or add one of your library notes. Ask still searches
              your documents and past sessions.
            </p>
            <button
              type="button"
              onClick={handleOpenNewCapture}
              className="min-h-9 rounded-lg bg-zinc-100 px-3 py-1 text-xs font-semibold text-zinc-950 hover:bg-white"
            >
              + Create first Brain note
            </button>
          </div>
        ) : (
          <div className="flex flex-col gap-3 pb-2">
            {visibleNotes.length > 0 && (
              <ul aria-label="Brain notes" className="flex flex-col gap-1">
                {visibleNotes.map((note) => {
                  const isSelected = selectedNoteId === note.id;
                  return (
                    <li key={note.id}>
                      <button
                        type="button"
                        onClick={() => {
                          onOpenBrainNote(note.id, note.relativePath);
                          closeOnMobile(onCloseMobile);
                        }}
                        className={`w-full rounded-xl border p-2 text-left transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 ${
                          isSelected
                            ? "border-sky-500/60 bg-sky-950/30"
                            : "border-zinc-800/80 bg-zinc-900/40 hover:border-zinc-700 hover:bg-zinc-900"
                        }`}
                      >
                        <div className="flex items-start justify-between gap-1.5">
                          <span className="line-clamp-1 text-xs font-medium text-zinc-100">
                            {note.title}
                          </span>
                          <span className="shrink-0 text-[10px] text-zinc-500 tabular-nums">
                            {formatRelativeTimeShort(note.updatedAt)}
                          </span>
                        </div>
                        <div className="mt-1 flex flex-wrap items-center gap-1 text-[10px]">
                          <span className="rounded bg-zinc-800 px-1.5 py-0.5 font-medium text-zinc-300">
                            {KIND_LABELS[note.kind]}
                          </span>
                          {note.repos.map((r) => (
                            <span
                              key={r}
                              className="rounded bg-zinc-800/70 px-1.5 py-0.5 font-mono text-zinc-400"
                            >
                              {r}
                            </span>
                          ))}
                          {note.tags.slice(0, 3).map((tag) => (
                            <span key={tag} className="text-zinc-500">
                              #{tag}
                            </span>
                          ))}
                        </div>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}

            {visibleDocs.length > 0 && (
              <div className="flex flex-col gap-1">
                <div className="px-1 text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                  From Documents ({visibleDocs.length})
                </div>
                <ul aria-label="Documents in the Brain" className="flex flex-col gap-1">
                  {visibleDocs.map((doc) => (
                    <li
                      key={doc.id}
                      className="flex items-center gap-1 rounded-xl border border-zinc-800/80 bg-zinc-900/40 p-1 pl-2"
                    >
                      <button
                        type="button"
                        onClick={() => {
                          onOpenDocumentPath(doc.relativePath);
                          closeOnMobile(onCloseMobile);
                        }}
                        className="min-w-0 flex-1 rounded-lg py-1 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
                      >
                        <span className="flex items-center gap-1.5">
                          <FileTextIcon className="h-3 w-3 shrink-0 text-zinc-500" />
                          <span className="line-clamp-1 text-xs font-medium text-zinc-100">
                            {doc.title}
                          </span>
                        </span>
                        <span className="mt-0.5 block truncate font-mono text-[10px] text-zinc-500">
                          {doc.relativePath}
                        </span>
                      </button>
                      <button
                        type="button"
                        aria-label={`Remove ${doc.title} from the Brain`}
                        title="Remove from the Brain (the document stays in your library)"
                        disabled={busyDocId === doc.id}
                        onClick={() => void toggleDocumentInBrain(doc, false)}
                        className="shrink-0 rounded-md p-2 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200 disabled:opacity-50"
                      >
                        <XIcon className="h-3.5 w-3.5" />
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {visibleNotes.length === 0 && visibleDocs.length === 0 && (
              <p className="py-6 text-center text-xs text-zinc-500">
                Nothing matches “{filter.trim()}”.
              </p>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
