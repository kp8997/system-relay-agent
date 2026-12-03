import { useCallback, useEffect, useState } from "react";
import type { AttachedResource } from "../shared/chat.js";
import {
  BRAIN_NOTE_KINDS,
  type BrainNoteKind,
  type BrainNoteRecord,
  type MemoryRelatedItem
} from "../shared/memory.js";
import {
  fetchBrainNote,
  fetchRelatedMemory,
  supersedeBrainNote,
  updateBrainNote
} from "./chatClient.js";
import { ArrowLeftIcon, BrainIcon, LinkIcon, PaperclipIcon } from "./icons.js";
import { MarkdownContent } from "./MarkdownContent.js";
import { formatFullTimestamp } from "./relativeTime.js";

export interface BrainNoteViewProps {
  noteId: string;
  hasActiveSession: boolean;
  refreshToken?: number;
  onBack: () => void;
  onAttachToChat: (resource: AttachedResource) => void;
  onOpenBrainNote: (id: string, filePath?: string | null) => void;
  onOpenSessionMessage: (sessionId: string, messageId: string | null) => void;
  onOpenInLibrary: (relativePath: string) => void;
  onMutated?: () => void;
}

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

export function BrainNoteView({
  noteId,
  hasActiveSession,
  refreshToken = 0,
  onBack,
  onAttachToChat,
  onOpenBrainNote,
  onOpenSessionMessage,
  onOpenInLibrary,
  onMutated
}: BrainNoteViewProps) {
  const [note, setNote] = useState<BrainNoteRecord | null>(null);
  const [memoryItemId, setMemoryItemId] = useState<string | null>(null);
  const [related, setRelated] = useState<MemoryRelatedItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [mode, setMode] = useState<"view" | "edit" | "supersede">("view");
  const [formTitle, setFormTitle] = useState("");
  const [formKind, setFormKind] = useState<BrainNoteKind>("decision");
  const [formReposText, setFormReposText] = useState("");
  const [formTagsText, setFormTagsText] = useState("");
  const [formBody, setFormBody] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const loadNote = useCallback(
    async (signal?: AbortSignal) => {
      setLoading(true);
      setErrorMessage(null);
      try {
        const res = await fetchBrainNote(noteId, signal);
        setNote(res.note);
        setMemoryItemId(res.memoryItemId);
        const relRes = await fetchRelatedMemory(
          res.memoryItemId,
          { includeSuperseded: true, limit: 12 },
          signal
        ).catch(() => ({ related: [] as MemoryRelatedItem[] }));
        setRelated(relRes.related ?? []);
      } catch (err) {
        if (signal?.aborted) return;
        setErrorMessage(err instanceof Error ? err.message : "Failed to load brain note");
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [noteId]
  );

  useEffect(() => {
    const controller = new AbortController();
    setMode("view");
    setNotice(null);
    void loadNote(controller.signal);
    return () => controller.abort();
  }, [loadNote, refreshToken]);

  const enterEditMode = () => {
    if (!note) return;
    setFormTitle(note.title);
    setFormKind(note.kind);
    setFormReposText(note.repos.join(", "));
    setFormTagsText(note.tags.join(", "));
    setFormBody(note.body);
    setMode("edit");
    setNotice(null);
  };

  const enterSupersedeMode = () => {
    if (!note) return;
    setFormTitle(`${note.title} (Updated)`);
    setFormKind(note.kind);
    setFormReposText(note.repos.join(", "));
    setFormTagsText(note.tags.join(", "));
    setFormBody(note.body);
    setMode("supersede");
    setNotice(null);
  };

  const handleSaveEdit = async () => {
    if (!note) return;
    setSubmitting(true);
    setErrorMessage(null);
    try {
      await updateBrainNote(note.id, {
        title: formTitle.trim() || note.title,
        kind: formKind,
        repos: splitCommaList(formReposText),
        tags: splitCommaList(formTagsText),
        content: formBody
      });
      setMode("view");
      setNotice("Brain note saved and committed.");
      onMutated?.();
      await loadNote();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Failed to update brain note");
    } finally {
      setSubmitting(false);
    }
  };

  const handleConfirmSupersede = async () => {
    if (!note) return;
    setSubmitting(true);
    setErrorMessage(null);
    try {
      const created = await supersedeBrainNote(note.id, {
        title: formTitle.trim() || `${note.title} (Updated)`,
        kind: formKind,
        repos: splitCommaList(formReposText),
        tags: splitCommaList(formTagsText),
        content: formBody
      });
      setMode("view");
      onMutated?.();
      onOpenBrainNote(created.note.id, created.note.relativePath);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Failed to supersede brain note");
    } finally {
      setSubmitting(false);
    }
  };

  if (loading) {
    return (
      <div className="flex min-h-0 flex-1 flex-col gap-3 p-4">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={onBack}
            className="inline-flex min-h-9 items-center gap-1 rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1 text-xs text-zinc-200 hover:border-zinc-700"
          >
            <ArrowLeftIcon className="h-3.5 w-3.5" />
            <span>Back</span>
          </button>
          <span className="text-xs text-zinc-400">Loading Brain note…</span>
        </div>
        <div className="h-10 w-2/3 rounded-lg bg-zinc-900 motion-safe:animate-pulse" />
        <div className="min-h-48 flex-1 rounded-xl bg-zinc-900/70 motion-safe:animate-pulse" />
      </div>
    );
  }

  if (errorMessage && !note) {
    return (
      <div className="flex min-h-0 flex-1 flex-col gap-3 p-4">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={onBack}
            className="inline-flex min-h-9 items-center gap-1 rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1 text-xs text-zinc-200 hover:border-zinc-700"
          >
            <ArrowLeftIcon className="h-3.5 w-3.5" />
            <span>Back</span>
          </button>
        </div>
        <div
          role="alert"
          className="rounded-xl border border-rose-500/40 bg-rose-950/35 px-3 py-2 text-xs text-rose-200"
        >
          {errorMessage}
        </div>
      </div>
    );
  }

  if (!note) return null;

  return (
    <div
      data-testid="brain-note-view"
      className="mx-auto flex min-h-0 w-full max-w-4xl flex-1 flex-col gap-3 overflow-y-auto p-3 sm:p-5"
    >
      <header className="flex flex-wrap items-start justify-between gap-2 border-b border-zinc-800 pb-3">
        <div className="flex min-w-0 items-start gap-2.5">
          <button
            type="button"
            aria-label="Back from brain note"
            onClick={onBack}
            className="mt-0.5 inline-flex min-h-9 items-center gap-1 rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1 text-xs text-zinc-200 transition hover:border-zinc-600 sm:min-h-8"
          >
            <ArrowLeftIcon className="h-3.5 w-3.5" />
            <span>Back</span>
          </button>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <BrainIcon className="h-4 w-4 shrink-0 text-sky-400" />
              <h1 className="text-base font-semibold text-zinc-100">{note.title}</h1>
              <span className="rounded-full border border-zinc-700 bg-zinc-900 px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide text-zinc-300">
                {note.kind}
              </span>
              <span
                className={`rounded-full px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide ${
                  note.status === "superseded"
                    ? "border border-amber-500/40 bg-amber-500/15 text-amber-200"
                    : "border border-emerald-500/35 bg-emerald-500/15 text-emerald-200"
                }`}
              >
                {note.status}
              </span>
            </div>
            <p className="mt-1 truncate font-mono text-[11px] text-zinc-400">
              {note.relativePath} · Updated {formatFullTimestamp(note.updatedAt)}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() =>
              onAttachToChat({
                zone: "uploaded_documents",
                path: note.relativePath,
                kind: "file"
              })
            }
            className="inline-flex min-h-9 items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-xs font-medium text-zinc-200 transition hover:border-zinc-500 sm:min-h-8"
          >
            <PaperclipIcon className="h-3.5 w-3.5" />
            <span>{hasActiveSession ? "Attach to Chat" : "Attach to Draft"}</span>
          </button>
          <button
            type="button"
            onClick={enterEditMode}
            className="min-h-9 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-xs font-medium text-zinc-200 transition hover:border-zinc-500 sm:min-h-8"
          >
            Edit
          </button>
          {note.status === "active" && (
            <button
              type="button"
              onClick={enterSupersedeMode}
              className="min-h-9 rounded-lg border border-amber-500/45 bg-amber-500/15 px-2.5 py-1 text-xs font-medium text-amber-200 transition hover:bg-amber-500/25 sm:min-h-8"
            >
              Supersede
            </button>
          )}
          <button
            type="button"
            onClick={() => onOpenInLibrary(note.relativePath)}
            className="min-h-9 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-xs font-medium text-zinc-300 transition hover:border-zinc-500 sm:min-h-8"
          >
            Open in Library
          </button>
        </div>
      </header>

      {(note.repos.length > 0 ||
        note.tags.length > 0 ||
        note.derivedFrom.length > 0 ||
        note.supersedes.length > 0) && (
        <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
          {note.repos.map((r) => (
            <span
              key={r}
              className="rounded-md border border-zinc-800 bg-zinc-900 px-2 py-0.5 font-mono text-zinc-300"
            >
              repo:{r}
            </span>
          ))}
          {note.tags.map((t) => (
            <span
              key={t}
              className="rounded-md border border-zinc-800 bg-zinc-950 px-2 py-0.5 text-zinc-400"
            >
              #{t}
            </span>
          ))}
          {note.derivedFrom.map((ref) => (
            <span
              key={ref}
              className="rounded-md border border-sky-500/30 bg-sky-950/30 px-2 py-0.5 font-mono text-sky-200"
            >
              from:{ref}
            </span>
          ))}
          {note.supersedes.map((oldId) => (
            <button
              key={oldId}
              type="button"
              onClick={() => onOpenBrainNote(oldId)}
              className="rounded-md border border-amber-500/35 bg-amber-950/30 px-2 py-0.5 font-mono text-amber-200 hover:bg-amber-900/40"
            >
              supersedes:{oldId}
            </button>
          ))}
        </div>
      )}

      {notice && (
        <div
          role="status"
          className="rounded-lg border border-emerald-500/40 bg-emerald-950/30 px-3 py-2 text-xs text-emerald-200"
        >
          {notice}
        </div>
      )}

      {errorMessage && (
        <div
          role="alert"
          className="rounded-lg border border-rose-500/40 bg-rose-950/35 px-3 py-2 text-xs text-rose-200"
        >
          {errorMessage}
        </div>
      )}

      {mode === "view" ? (
        <article className="rounded-xl border border-zinc-800 bg-zinc-950/70 p-4 text-sm text-zinc-200">
          {note.cleanBody.trim() ? (
            <MarkdownContent
              content={note.cleanBody}
              isStreaming={false}
              activeRepoName={note.repos[0] ?? null}
            />
          ) : (
            <p className="text-xs text-zinc-500">This note has no body text yet.</p>
          )}
        </article>
      ) : (
        <section
          aria-label={mode === "supersede" ? "Supersede brain note" : "Edit brain note"}
          className="flex flex-col gap-2.5 rounded-xl border border-zinc-700 bg-zinc-900/70 p-4 text-xs"
        >
          <div className="font-semibold text-zinc-100">
            {mode === "supersede"
              ? "Create superseding replacement note (marks current note as superseded)"
              : "Edit Brain note"}
          </div>
          <input
            type="text"
            aria-label="Note title"
            value={formTitle}
            onChange={(e) => setFormTitle(e.target.value)}
            className="min-h-9 rounded-lg border border-zinc-700 bg-zinc-950 px-2.5 py-1 text-base text-zinc-100 sm:text-xs"
          />
          <div className="grid gap-2 sm:grid-cols-3">
            <select
              aria-label="Note kind"
              value={formKind}
              onChange={(e) => setFormKind(e.target.value as BrainNoteKind)}
              className="min-h-9 rounded-lg border border-zinc-700 bg-zinc-950 px-2 py-1 text-base text-zinc-100 sm:text-xs"
            >
              {BRAIN_NOTE_KINDS.map((k) => (
                <option key={k} value={k}>
                  {k}
                </option>
              ))}
            </select>
            <input
              type="text"
              aria-label="Repositories"
              placeholder="Repos (comma separated)"
              value={formReposText}
              onChange={(e) => setFormReposText(e.target.value)}
              className="min-h-9 rounded-lg border border-zinc-700 bg-zinc-950 px-2.5 py-1 text-base text-zinc-100 sm:text-xs"
            />
            <input
              type="text"
              aria-label="Tags"
              placeholder="Tags (comma separated)"
              value={formTagsText}
              onChange={(e) => setFormTagsText(e.target.value)}
              className="min-h-9 rounded-lg border border-zinc-700 bg-zinc-950 px-2.5 py-1 text-base text-zinc-100 sm:text-xs"
            />
          </div>
          <textarea
            aria-label="Markdown body"
            rows={10}
            value={formBody}
            onChange={(e) => setFormBody(e.target.value)}
            className="rounded-lg border border-zinc-700 bg-zinc-950 p-3 font-mono text-base text-zinc-100 sm:text-xs"
          />
          <div className="flex justify-end gap-2">
            <button
              type="button"
              disabled={submitting}
              onClick={() => setMode("view")}
              className="min-h-9 rounded-lg border border-zinc-700 px-3 py-1 text-xs text-zinc-300 hover:text-zinc-100"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={submitting}
              onClick={() =>
                void (mode === "supersede" ? handleConfirmSupersede() : handleSaveEdit())
              }
              className="min-h-9 rounded-lg bg-zinc-100 px-3.5 py-1 text-xs font-semibold text-zinc-950 hover:bg-white disabled:opacity-50"
            >
              {submitting
                ? "Saving…"
                : mode === "supersede"
                  ? "Publish Superseding Note"
                  : "Save Changes"}
            </button>
          </div>
        </section>
      )}

      <section
        aria-label="Related Memory"
        data-testid="brain-related-memory"
        className="flex flex-col gap-2 rounded-xl border border-zinc-800 bg-zinc-950/60 p-3.5"
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <LinkIcon className="h-3.5 w-3.5 text-sky-400" />
            <h2 className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
              Related Memory ({related.length})
            </h2>
          </div>
          {memoryItemId && (
            <span className="font-mono text-[10px] text-zinc-500">{memoryItemId}</span>
          )}
        </div>
        {related.length === 0 ? (
          <p className="text-xs text-zinc-500">
            No linked or semantically related items indexed yet. Add [[wikilinks]] or derived_from references to grow the graph.
          </p>
        ) : (
          <ul className="grid gap-2 sm:grid-cols-2">
            {related.map((entry) => {
              const relItem = entry.item;
              return (
                <li key={`${entry.relation}:${entry.direction}:${relItem.id}`}>
                  <button
                    type="button"
                    onClick={() => {
                      if (relItem.sourceKind === "brain_note") {
                        onOpenBrainNote(relItem.id, relItem.filePath);
                      } else if (relItem.sessionId) {
                        onOpenSessionMessage(relItem.sessionId, relItem.messageId);
                      } else if (relItem.filePath) {
                        onOpenInLibrary(relItem.filePath);
                      }
                    }}
                    className="w-full rounded-lg border border-zinc-800 bg-zinc-900/60 p-2.5 text-left transition hover:border-zinc-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate text-xs font-medium text-zinc-100">
                        {relItem.title}
                      </span>
                      <span className="shrink-0 rounded bg-sky-500/15 px-1.5 py-0.5 font-mono text-[10px] text-sky-200">
                        {entry.relation}
                      </span>
                    </div>
                    <div className="mt-1 flex items-center gap-1.5 text-[10px] text-zinc-400">
                      <span>{relItem.sourceKind}</span>
                      <span>·</span>
                      <span>{entry.direction}</span>
                      {entry.hops > 1 && <span>· {entry.hops}h</span>}
                      {relItem.status === "superseded" && (
                        <span className="rounded bg-amber-500/20 px-1 text-amber-200">
                          superseded
                        </span>
                      )}
                    </div>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}
