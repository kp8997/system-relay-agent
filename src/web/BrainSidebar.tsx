import { useCallback, useEffect, useMemo, useState } from "react";
import type { RepoSummary } from "../shared/chat.js";
import {
  BRAIN_NOTE_KINDS,
  type AdbStatusResponse,
  type BrainNoteKind,
  type BrainNoteRecord,
  type MemorySearchHit,
  type MemorySearchResponse,
  type MemorySearchScope,
  type MemorySimilarMatch
} from "../shared/memory.js";
import {
  checkSimilarMemory,
  createBrainNote,
  fetchAdbStatus,
  fetchBrainNotes,
  searchMemory,
  supersedeBrainNote,
  updateBrainNote
} from "./chatClient.js";
import { BrainIcon, LinkIcon, PlusIcon, XIcon } from "./icons.js";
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
  repos: readonly RepoSummary[];
  selectedNoteId: string | null;
  refreshToken: number;
  captureDraft: BrainCaptureDraft | null;
  onConsumeCaptureDraft: () => void;
  onOpenBrainNote: (id: string, filePath?: string | null) => void;
  onOpenSessionMessage: (sessionId: string, messageId: string | null) => void;
  onOpenDocumentPath: (relativePath: string) => void;
  onAskBrain: () => void;
  onCloseMobile: () => void;
  onNoteMutated?: () => void;
}

const SCOPE_OPTIONS: ReadonlyArray<{ id: MemorySearchScope; label: string }> = [
  { id: "all", label: "All" },
  { id: "brain", label: "Brain" },
  { id: "sessions", label: "Sessions" },
  { id: "docs", label: "Docs" },
  { id: "history", label: "History" }
];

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

function sourceBadgeLabel(hit: MemorySearchHit): string {
  switch (hit.sourceKind) {
    case "brain_note":
      return hit.brainKind ? KIND_LABELS[hit.brainKind] : "Brain";
    case "session_message":
      return "Session";
    case "task":
      return "Task";
    case "artifact":
      return "Artifact";
    case "verification":
      return "Verify";
    default:
      return "Doc";
  }
}

export function BrainSidebar({
  repos,
  selectedNoteId,
  refreshToken,
  captureDraft,
  onConsumeCaptureDraft,
  onOpenBrainNote,
  onOpenSessionMessage,
  onOpenDocumentPath,
  onAskBrain,
  onCloseMobile,
  onNoteMutated
}: BrainSidebarProps) {
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<MemorySearchScope>("all");
  const [repoFilter, setRepoFilter] = useState<string>("");
  const [includeSuperseded, setIncludeSuperseded] = useState(false);

  const [adbStatus, setAdbStatus] = useState<AdbStatusResponse | null>(null);
  const [notes, setNotes] = useState<BrainNoteRecord[]>([]);
  const [searchResult, setSearchResult] = useState<MemorySearchResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Quick capture modal/panel state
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

  const trimmedQuery = query.trim();

  // Browse Brain notes when query is empty; search hybrid memory when query is entered.
  useEffect(() => {
    const controller = new AbortController();
    if (!trimmedQuery) {
      setSearchResult(null);
      setLoading(true);
      setErrorMessage(null);
      void fetchBrainNotes(
        {
          repo: repoFilter || undefined,
          status: includeSuperseded ? undefined : "active"
        },
        controller.signal
      )
        .then((list) => {
          setNotes(list);
          setLoading(false);
        })
        .catch((err) => {
          if (controller.signal.aborted) return;
          setErrorMessage(err instanceof Error ? err.message : "Failed to load brain notes");
          setLoading(false);
        });
      return () => controller.abort();
    }

    const timer = window.setTimeout(() => {
      setLoading(true);
      setErrorMessage(null);
      void searchMemory(
        {
          query: trimmedQuery,
          scope,
          repo: repoFilter || null,
          includeSuperseded,
          limit: 30
        },
        controller.signal
      )
        .then((res) => {
          setSearchResult(res);
          setLoading(false);
        })
        .catch((err) => {
          if (controller.signal.aborted) return;
          setErrorMessage(err instanceof Error ? err.message : "Failed to search memory");
          setLoading(false);
        });
    }, 200);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [trimmedQuery, scope, repoFilter, includeSuperseded, refreshToken]);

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

  const showLocalFallbackBadge =
    searchResult?.fallback === "sqlite_fts" ||
    (adbStatus !== null && adbStatus.state !== "ok");

  const closeAndResetCapture = useCallback(() => {
    setCaptureOpen(false);
    setCaptureError(null);
    setSimilarMatches([]);
    setAllowDuplicate(false);
  }, []);

  const handleOpenNewCapture = () => {
    setCapTitle("");
    setCapKind("decision");
    setCapReposText(repoFilter);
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
      if (typeof window !== "undefined" && window.innerWidth < 1024) {
        onCloseMobile();
      }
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

  const handleSelectHit = (hit: MemorySearchHit) => {
    if (hit.sourceKind === "brain_note") {
      onOpenBrainNote(hit.id, hit.filePath);
    } else if (hit.sourceKind === "session_message" && hit.sessionId) {
      onOpenSessionMessage(hit.sessionId, hit.messageId);
    } else if (hit.filePath) {
      onOpenDocumentPath(hit.filePath);
    } else if (hit.sessionId) {
      onOpenSessionMessage(hit.sessionId, hit.messageId);
    }
    if (typeof window !== "undefined" && window.innerWidth < 1024) {
      onCloseMobile();
    }
  };

  const groupedNotes = useMemo(() => {
    const groups = new Map<BrainNoteKind, BrainNoteRecord[]>();
    for (const kind of BRAIN_NOTE_KINDS) {
      groups.set(kind, []);
    }
    for (const note of notes) {
      const bucket = groups.get(note.kind) ?? [];
      bucket.push(note);
      groups.set(note.kind, bucket);
    }
    return BRAIN_NOTE_KINDS.map((kind) => ({
      kind,
      label: KIND_LABELS[kind],
      items: groups.get(kind) ?? []
    })).filter((g) => g.items.length > 0);
  }, [notes]);

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      <div className="flex items-center justify-between gap-1.5 px-1">
        <div className="flex items-center gap-1.5">
          <BrainIcon className="h-3.5 w-3.5 text-sky-400" />
          <h2 className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
            Brain
          </h2>
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={handleOpenNewCapture}
            className="inline-flex min-h-9 items-center gap-1 rounded-lg border border-zinc-700 bg-zinc-900 px-2 py-1 text-[11px] font-medium text-zinc-100 transition hover:border-zinc-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 sm:min-h-7"
          >
            <PlusIcon className="h-3 w-3" />
            <span>Note</span>
          </button>
          <button
            type="button"
            onClick={() => {
              onAskBrain();
              if (typeof window !== "undefined" && window.innerWidth < 1024) {
                onCloseMobile();
              }
            }}
            className="inline-flex min-h-9 items-center rounded-lg border border-sky-500/40 bg-sky-500/15 px-2 py-1 text-[11px] font-medium text-sky-200 transition hover:border-sky-400/70 hover:bg-sky-500/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 sm:min-h-7"
          >
            Ask Brain
          </button>
        </div>
      </div>

      {showLocalFallbackBadge && (
        <div
          data-testid="brain-local-fallback-badge"
          className="mx-1 rounded-lg border border-amber-500/35 bg-amber-950/30 px-2 py-1 text-[11px] text-amber-200"
        >
          Local search (ADB offline)
        </div>
      )}

      <div className="px-1">
        <input
          type="search"
          aria-label="Search Brain and memory"
          placeholder="Search decisions, sessions, docs…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          className="min-h-10 w-full rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-1.5 text-base text-zinc-100 placeholder:text-zinc-500 focus:border-sky-500 focus:outline-none sm:min-h-8 sm:text-xs"
        />
      </div>

      <div className="flex flex-wrap gap-1 px-1" role="group" aria-label="Memory search scope">
        {SCOPE_OPTIONS.map((opt) => (
          <button
            key={opt.id}
            type="button"
            aria-pressed={scope === opt.id}
            onClick={() => setScope(opt.id)}
            className={`min-h-8 rounded-md px-2 py-0.5 text-[11px] font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 sm:min-h-6 ${
              scope === opt.id
                ? "bg-sky-500/20 text-sky-200 border border-sky-500/40"
                : "border border-zinc-800 bg-zinc-900 text-zinc-400 hover:text-zinc-200"
            }`}
          >
            {opt.label}
          </button>
        ))}
      </div>

      <div className="flex items-center justify-between gap-2 px-1">
        <select
          aria-label="Filter memory by repository"
          value={repoFilter}
          onChange={(e) => setRepoFilter(e.target.value)}
          className="min-h-9 min-w-0 flex-1 rounded-lg border border-zinc-800 bg-zinc-950 px-2 py-1 text-base text-zinc-200 focus:border-sky-500 focus:outline-none sm:min-h-7 sm:text-xs"
        >
          <option value="">All repos</option>
          {repos.map((r) => (
            <option key={r.name} value={r.name}>
              {r.name}
            </option>
          ))}
        </select>

        <label className="flex shrink-0 cursor-pointer items-center gap-1.5 text-[11px] text-zinc-400 select-none">
          <input
            type="checkbox"
            checked={includeSuperseded}
            onChange={(e) => setIncludeSuperseded(e.target.checked)}
            aria-label="Include superseded notes"
            className="h-3.5 w-3.5 rounded border-zinc-700 bg-zinc-950 text-sky-500 focus:ring-sky-400"
          />
          <span>Superseded</span>
        </label>
      </div>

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

      {errorMessage && (
        <div
          role="alert"
          className="mx-1 rounded-lg border border-rose-500/40 bg-rose-950/30 px-2.5 py-1.5 text-[11px] text-rose-200"
        >
          {errorMessage}
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto px-1">
        {loading ? (
          <div className="space-y-2 py-2">
            <div className="h-12 rounded-lg bg-zinc-900/80 motion-safe:animate-pulse" />
            <div className="h-12 rounded-lg bg-zinc-900/60 motion-safe:animate-pulse" />
          </div>
        ) : trimmedQuery ? (
          searchResult && searchResult.hits.length > 0 ? (
            <ul className="flex flex-col gap-1.5 pb-2">
              {searchResult.hits.map((hit) => {
                const isSelected = selectedNoteId === hit.id;
                return (
                  <li key={hit.id}>
                    <button
                      type="button"
                      onClick={() => handleSelectHit(hit)}
                      className={`w-full rounded-xl border p-2 text-left transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 ${
                        isSelected
                          ? "border-sky-500/60 bg-sky-950/30"
                          : "border-zinc-800/90 bg-zinc-900/50 hover:border-zinc-700 hover:bg-zinc-900"
                      }`}
                    >
                      <div className="flex items-start justify-between gap-1.5">
                        <span className="line-clamp-1 text-xs font-medium text-zinc-100">
                          {hit.title}
                        </span>
                        <span className="shrink-0 rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] font-medium text-zinc-300">
                          {sourceBadgeLabel(hit)}
                        </span>
                      </div>
                      {hit.snippet && (
                        <p className="mt-1 line-clamp-2 text-[11px] text-zinc-400">
                          {hit.snippet}
                        </p>
                      )}
                      <div className="mt-1.5 flex flex-wrap items-center gap-1 text-[10px] text-zinc-500">
                        {hit.status === "superseded" && (
                          <span className="rounded bg-amber-500/20 px-1.5 py-0.5 font-medium text-amber-200">
                            Superseded
                          </span>
                        )}
                        {hit.repoName && (
                          <span className="rounded bg-zinc-800/80 px-1.5 py-0.5 font-mono text-zinc-300">
                            {hit.repoName}
                          </span>
                        )}
                        {hit.alsoIn && hit.alsoIn.length > 0 && (
                          <span className="rounded bg-zinc-800/60 px-1.5 py-0.5 text-zinc-400">
                            +{hit.alsoIn.length} also in
                          </span>
                        )}
                      </div>
                    </button>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="py-6 text-center text-xs text-zinc-500">
              No memory hits matched “{trimmedQuery}”.
            </p>
          )
        ) : groupedNotes.length > 0 ? (
          <div className="flex flex-col gap-3 pb-2">
            {groupedNotes.map((group) => (
              <div key={group.kind} className="flex flex-col gap-1">
                <div className="px-1 text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                  {group.label} ({group.items.length})
                </div>
                <ul className="flex flex-col gap-1">
                  {group.items.map((note) => {
                    const isSelected = selectedNoteId === note.id;
                    return (
                      <li key={note.id}>
                        <button
                          type="button"
                          onClick={() => {
                            onOpenBrainNote(note.id, note.relativePath);
                            if (typeof window !== "undefined" && window.innerWidth < 1024) {
                              onCloseMobile();
                            }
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
                            {note.status === "superseded" && (
                              <span className="rounded bg-amber-500/20 px-1.5 py-0.5 font-medium text-amber-200">
                                Superseded
                              </span>
                            )}
                            {note.repos.map((r) => (
                              <span
                                key={r}
                                className="rounded bg-zinc-800 px-1.5 py-0.5 font-mono text-zinc-300"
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
              </div>
            ))}
          </div>
        ) : (
          <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed border-zinc-800 p-4 text-center">
            <BrainIcon className="h-5 w-5 text-zinc-500" />
            <p className="text-xs text-zinc-400">
              No Brain notes yet. Capture decisions, postmortems, or ask Brain across your workspace.
            </p>
            <button
              type="button"
              onClick={handleOpenNewCapture}
              className="min-h-9 rounded-lg bg-zinc-100 px-3 py-1 text-xs font-semibold text-zinc-950 hover:bg-white"
            >
              + Create first Brain note
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
