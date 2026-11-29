import { type FormEvent, useCallback, useEffect, useState } from "react";
import type {
  AttachedResource,
  DocumentRecord,
  DocumentSearchItem,
  DocumentZone,
  GetDocumentContentResponse,
  NoteCommitEntry,
  NoteDiffResponse,
  ProviderSummary,
  RepoSummary
} from "../shared/chat.js";
import {
  deleteOriginalDocumentById,
  fetchDocumentContent,
  fetchDocuments,
  fetchLivingNote,
  fetchNoteDiff,
  fetchNoteHistory,
  revertLivingNote,
  saveLivingNote,
  uploadOriginalDocumentFile
} from "./chatClient.js";
import { DrawerSheet } from "./DrawerSheet.js";
import { IconButton } from "./IconButton.js";
import { XIcon } from "./icons.js";
import { MarkdownContent } from "./MarkdownContent.js";
import { TasksPanel } from "./TasksPanel.js";

export interface DocumentLibraryProps {
  open: boolean;
  hasActiveSession: boolean;
  /** For the Tasks view (repository and agent pickers). */
  repos?: readonly RepoSummary[];
  providers?: readonly ProviderSummary[];
  /** Open a session (e.g. a task's auto session) and close the Library. */
  onOpenSession?: (sessionId: string) => void;
  onClose: () => void;
  onAttachToChat: (resource: AttachedResource) => void;
}

type RightPaneMode = "preview" | "editor" | "history";

function formatBytes(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Markdown notes are versioned and edited in place; other note files are plain uploads. */
function isMarkdownDocument(doc: { extension?: string; relativePath: string }): boolean {
  return (doc.extension ?? "").toLowerCase() === ".md" || doc.relativePath.toLowerCase().endsWith(".md");
}

export function DocumentLibrary({
  open,
  hasActiveSession,
  repos = [],
  providers = [],
  onOpenSession,
  onClose,
  onAttachToChat
}: DocumentLibraryProps) {
  const [documents, setDocuments] = useState<DocumentSearchItem[]>([]);
  const [totalBytes, setTotalBytes] = useState<number>(0);
  const [maxFileBytes, setMaxFileBytes] = useState<number>(25 * 1024 * 1024);
  const [maxTotalBytes, setMaxTotalBytes] = useState<number>(500 * 1024 * 1024);

  const [searchQuery, setSearchQuery] = useState<string>("");
  const [zoneFilter, setZoneFilter] = useState<DocumentZone | "all">("all");
  const [loadingList, setLoadingList] = useState<boolean>(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const [showUploadForm, setShowUploadForm] = useState<boolean>(() =>
    typeof window === "undefined" ? true : window.innerWidth >= 1024
  );
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [uploadTitle, setUploadTitle] = useState<string>("");
  const [uploadFolder, setUploadFolder] = useState<string>("");
  const [uploadAsTask, setUploadAsTask] = useState<boolean>(false);
  const [isUploading, setIsUploading] = useState<boolean>(false);

  const [rightPaneMode, setRightPaneMode] = useState<RightPaneMode>("preview");
  const [selectedPreview, setSelectedPreview] = useState<GetDocumentContentResponse | null>(null);
  const [loadingPreviewId, setLoadingPreviewId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  // Living Markdown Note editor & history state
  const [showNewNoteForm, setShowNewNoteForm] = useState<boolean>(false);
  const [newNoteName, setNewNoteName] = useState<string>("");
  const [editingNotePath, setEditingNotePath] = useState<string | null>(null);
  const [noteContent, setNoteContent] = useState<string>("");
  const [savedNoteContent, setSavedNoteContent] = useState<string>("");
  const [noteCommitMessage, setNoteCommitMessage] = useState<string>("");
  const [noteCommitHash, setNoteCommitHash] = useState<string>("");
  const [notePreviewTab, setNotePreviewTab] = useState<"write" | "rendered">("write");
  const [savingNote, setSavingNote] = useState<boolean>(false);
  const [pendingSwitchAction, setPendingSwitchAction] = useState<(() => void) | null>(null);

  const [historyNotePath, setHistoryNotePath] = useState<string | null>(null);
  const [noteCommits, setNoteCommits] = useState<NoteCommitEntry[]>([]);
  const [selectedCommitHash, setSelectedCommitHash] = useState<string | null>(null);
  const [noteDiff, setNoteDiff] = useState<NoteDiffResponse | null>(null);
  const [confirmRevertCommit, setConfirmRevertCommit] = useState<string | null>(null);
  const [revertingNote, setRevertingNote] = useState<boolean>(false);

  const hasUnsavedNoteChanges =
    rightPaneMode === "editor" &&
    editingNotePath !== null &&
    !savingNote &&
    noteContent !== savedNoteContent;

  const runWithUnsavedGuard = (action: () => void) => {
    if (hasUnsavedNoteChanges) {
      setPendingSwitchAction(() => action);
      return;
    }
    setPendingSwitchAction(null);
    action();
  };

  const loadDocuments = useCallback(
    async (signal?: AbortSignal) => {
      setLoadingList(true);
      setErrorMessage(null);
      try {
        const res = await fetchDocuments(
          {
            query: searchQuery,
            zone: zoneFilter === "all" ? undefined : zoneFilter
          },
          signal
        );
        if (signal?.aborted) {
          return;
        }
        setDocuments(res.documents);
        setTotalBytes(res.totalBytes);
        setMaxFileBytes(res.maxFileBytes);
        setMaxTotalBytes(res.maxTotalBytes);
      } catch (error) {
        if (signal?.aborted || (error instanceof DOMException && error.name === "AbortError")) {
          return;
        }
        setErrorMessage(error instanceof Error ? error.message : "Failed to load documents");
      } finally {
        if (!signal?.aborted) {
          setLoadingList(false);
        }
      }
    },
    [searchQuery, zoneFilter]
  );

  useEffect(() => {
    if (!open) {
      return;
    }
    const controller = new AbortController();
    void loadDocuments(controller.signal);
    return () => {
      controller.abort();
    };
  }, [open, loadDocuments]);

  const handleUploadSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!selectedFile || isUploading) {
      return;
    }
    setIsUploading(true);
    setErrorMessage(null);
    try {
      await uploadOriginalDocumentFile({
        file: selectedFile,
        folder: uploadFolder,
        title: uploadTitle,
        kind: uploadAsTask ? "task" : "note"
      });
      setSelectedFile(null);
      setUploadTitle("");
      setUploadFolder("");
      setUploadAsTask(false);
      await loadDocuments();
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "Failed to upload document");
    } finally {
      setIsUploading(false);
    }
  };

  const openPreview = async (doc: DocumentRecord) => {
    setLoadingPreviewId(doc.id);
    setErrorMessage(null);
    setRightPaneMode("preview");
    try {
      const content = await fetchDocumentContent(doc.id);
      setSelectedPreview(content);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "Failed to load preview");
    } finally {
      setLoadingPreviewId(null);
    }
  };

  const openNoteEditor = async (relativePath: string) => {
    setErrorMessage(null);
    setRightPaneMode("editor");
    setNotePreviewTab("write");
    setEditingNotePath(relativePath);
    setNoteCommitMessage("");
    try {
      const note = await fetchLivingNote(relativePath);
      setEditingNotePath(note.document.relativePath);
      setNoteContent(note.content);
      setSavedNoteContent(note.content);
      setNoteCommitHash(note.commitHash);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "Failed to load note");
    }
  };

  const handleStartNewNote = (event: FormEvent) => {
    event.preventDefault();
    const trimmed = newNoteName.trim();
    if (!trimmed) {
      return;
    }
    const withExt = trimmed.toLowerCase().endsWith(".md") ? trimmed : `${trimmed}.md`;
    const normalizedPath = withExt.startsWith("notes/") ? withExt : `notes/${withExt}`;
    const initialContent = `# ${trimmed.replace(/\.md$/i, "")}\n\n`;
    runWithUnsavedGuard(() => {
      setEditingNotePath(normalizedPath);
      setNoteContent(initialContent);
      setSavedNoteContent(initialContent);
      setNoteCommitMessage("");
      setNoteCommitHash("");
      setNotePreviewTab("write");
      setRightPaneMode("editor");
      setShowNewNoteForm(false);
      setNewNoteName("");
    });
  };

  const handleSaveNoteSnapshot = async (event: FormEvent) => {
    event.preventDefault();
    if (!editingNotePath || savingNote) {
      return;
    }
    setSavingNote(true);
    setErrorMessage(null);
    try {
      const res = await saveLivingNote(editingNotePath, {
        content: noteContent,
        commitMessage: noteCommitMessage.trim() || undefined
      });
      setSavedNoteContent(noteContent);
      setNoteCommitHash(res.commitHash);
      setNoteCommitMessage("");
      await loadDocuments();
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "Failed to save note snapshot");
    } finally {
      setSavingNote(false);
    }
  };

  const openNoteHistory = async (relativePath: string) => {
    setErrorMessage(null);
    setRightPaneMode("history");
    setHistoryNotePath(relativePath);
    setConfirmRevertCommit(null);
    setNoteDiff(null);
    try {
      const history = await fetchNoteHistory(relativePath);
      setNoteCommits(history.commits);
      const firstCommit = history.commits[0]?.hash ?? null;
      setSelectedCommitHash(firstCommit);
      if (firstCommit) {
        const diff = await fetchNoteDiff(relativePath, firstCommit);
        setNoteDiff(diff);
      }
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "Failed to load note history");
    }
  };

  const handleSelectCommitForDiff = async (commitHash: string) => {
    if (!historyNotePath) {
      return;
    }
    setSelectedCommitHash(commitHash);
    setConfirmRevertCommit(null);
    setErrorMessage(null);
    try {
      const diff = await fetchNoteDiff(historyNotePath, commitHash);
      setNoteDiff(diff);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "Failed to load note diff");
    }
  };

  const handleConfirmRevertNote = async (commitHash: string) => {
    if (!historyNotePath || revertingNote) {
      return;
    }
    setRevertingNote(true);
    setErrorMessage(null);
    try {
      const reverted = await revertLivingNote(historyNotePath, commitHash);
      setNoteCommits(reverted.commits);
      setConfirmRevertCommit(null);
      setSelectedCommitHash(reverted.commitHash);
      const diff = await fetchNoteDiff(historyNotePath, reverted.commitHash);
      setNoteDiff(diff);
      if (editingNotePath === historyNotePath) {
        setNoteContent(reverted.content);
        setSavedNoteContent(reverted.content);
        setNoteCommitHash(reverted.commitHash);
      }
      await loadDocuments();
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "Failed to revert note snapshot");
    } finally {
      setRevertingNote(false);
    }
  };

  const handleConfirmDelete = async (docId: string) => {
    setDeletingId(docId);
    setErrorMessage(null);
    try {
      await deleteOriginalDocumentById(docId);
      setConfirmDeleteId(null);
      if (selectedPreview?.document.id === docId) {
        setSelectedPreview(null);
      }
      await loadDocuments();
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "Failed to delete document");
    } finally {
      setDeletingId(null);
    }
  };

  return (
    <DrawerSheet
      open={open}
      onClose={() => runWithUnsavedGuard(onClose)}
      ariaLabel="Document Library"
      maxWidthClass="lg:max-w-4xl"
    >
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 pb-3">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-sm font-semibold text-zinc-100">Document Library</h2>
          <span className="rounded-full border border-zinc-700 bg-zinc-950 px-2.5 py-0.5 font-mono text-[11px] text-zinc-300 tabular-nums">
            {formatBytes(totalBytes)} / {formatBytes(maxTotalBytes)} (max {formatBytes(maxFileBytes)}/file)
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            aria-expanded={showUploadForm}
            onClick={() => setShowUploadForm((prev) => !prev)}
            className="min-h-11 rounded-xl border border-zinc-700 bg-zinc-950 px-3 py-1.5 text-xs font-medium text-zinc-200 transition hover:border-zinc-500 focus-visible:ring-2 focus-visible:ring-sky-400 sm:min-h-9"
          >
            {showUploadForm ? "Hide Upload" : "+ Upload"}
          </button>
          <button
            type="button"
            onClick={() => setShowNewNoteForm((prev) => !prev)}
            className="min-h-11 rounded-xl border border-sky-500/40 bg-sky-500/15 px-3 py-1.5 text-xs font-medium text-sky-200 transition hover:bg-sky-500/25 focus-visible:ring-2 focus-visible:ring-sky-400 sm:min-h-9"
          >
            + New Note
          </button>
          <IconButton
            label="Close"
            tooltip="Close Document Library"
            onClick={() => runWithUnsavedGuard(onClose)}
          >
            <XIcon />
          </IconButton>
        </div>
      </header>

      {errorMessage && (
        <div
          role="alert"
          className="rounded-xl border border-rose-500/40 bg-rose-950/40 px-3 py-2 text-xs text-rose-200"
        >
          {errorMessage}
        </div>
      )}

      {pendingSwitchAction && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/40 bg-amber-950/30 px-3 py-2 text-xs text-amber-200"
        >
          <span>You have unsaved changes in {editingNotePath}. Discard them?</span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                const action = pendingSwitchAction;
                setPendingSwitchAction(null);
                setNoteContent(savedNoteContent);
                action();
              }}
              className="min-h-9 rounded-lg bg-amber-500 px-3 py-1 text-xs font-semibold text-zinc-950 hover:bg-amber-400"
            >
              Discard Edits
            </button>
            <button
              type="button"
              onClick={() => setPendingSwitchAction(null)}
              className="min-h-9 rounded-lg border border-zinc-700 px-2.5 py-1 text-xs text-zinc-200 hover:border-zinc-500"
            >
              Keep Editing
            </button>
          </div>
        </div>
      )}

      {showNewNoteForm && (
        <form
          onSubmit={handleStartNewNote}
          className="flex flex-wrap items-center gap-2 rounded-xl border border-sky-500/30 bg-sky-950/20 p-3 text-xs"
        >
          <input
            type="text"
            aria-label="New note filename"
            placeholder="e.g. career-log.md"
            value={newNoteName}
            onChange={(e) => setNewNoteName(e.target.value)}
            className="min-h-11 min-w-0 flex-1 rounded-lg border border-zinc-700 bg-zinc-950 px-2.5 py-1 text-base text-zinc-100 placeholder:text-zinc-400 focus:border-sky-500 focus-visible:ring-2 focus-visible:ring-sky-400 sm:min-h-9 sm:text-xs"
          />
          <button
            type="submit"
            disabled={!newNoteName.trim()}
            className="min-h-11 rounded-lg bg-sky-500 px-3 py-1.5 text-xs font-semibold text-zinc-950 hover:bg-sky-400 focus-visible:ring-2 focus-visible:ring-sky-400 disabled:opacity-40 sm:min-h-9"
          >
            Create Note
          </button>
        </form>
      )}

      {showUploadForm && (
        <form
          onSubmit={(e) => void handleUploadSubmit(e)}
          className="flex flex-col gap-2 rounded-xl border border-zinc-800 bg-zinc-950/70 p-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-xs font-medium text-zinc-300">
              Upload to{" "}
              <span className="font-mono">{uploadAsTask ? "tasks/" : "notes/"}</span>
            </div>
            <label className="inline-flex min-h-9 cursor-pointer items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 text-xs text-zinc-200">
              <input
                type="checkbox"
                checked={uploadAsTask}
                onChange={(e) => setUploadAsTask(e.target.checked)}
                className="h-4 w-4 accent-sky-400"
              />
              This is a task for an agent
            </label>
          </div>
          {uploadAsTask && (
            <p className="text-[11px] text-zinc-400">
              Tasks are Markdown PRDs. Agents can read them but never edit them.
            </p>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="file"
              aria-label="Upload document"
              onChange={(e) => setSelectedFile(e.target.files?.[0] ?? null)}
              className="min-w-0 flex-1 text-xs text-zinc-300 file:mr-2 file:rounded-lg file:border file:border-zinc-700 file:bg-zinc-800 file:px-2.5 file:py-1.5 file:text-xs file:font-medium file:text-zinc-100"
            />
            <input
              type="text"
              aria-label="Document title"
              placeholder="Optional title"
              value={uploadTitle}
              onChange={(e) => setUploadTitle(e.target.value)}
              className="min-h-11 w-full rounded-lg border border-zinc-700 bg-zinc-950 px-2.5 py-1 text-base text-zinc-100 placeholder:text-zinc-400 focus:border-sky-500 focus-visible:ring-2 focus-visible:ring-sky-400 sm:min-h-9 sm:w-36 sm:text-xs"
            />
            <input
              type="text"
              aria-label="Target subfolder"
              placeholder="Subfolder (optional)"
              value={uploadFolder}
              onChange={(e) => setUploadFolder(e.target.value)}
              className="min-h-11 w-full rounded-lg border border-zinc-700 bg-zinc-950 px-2.5 py-1 text-base text-zinc-100 placeholder:text-zinc-400 focus:border-sky-500 focus-visible:ring-2 focus-visible:ring-sky-400 sm:min-h-9 sm:w-36 sm:text-xs"
            />
            <button
              type="submit"
              disabled={!selectedFile || isUploading}
              className="min-h-11 rounded-lg bg-sky-500 px-3.5 py-1.5 text-xs font-semibold text-zinc-950 transition hover:bg-sky-400 focus-visible:ring-2 focus-visible:ring-sky-400 disabled:cursor-not-allowed disabled:opacity-40 sm:min-h-9"
            >
              {isUploading ? "Uploading…" : "Upload"}
            </button>
          </div>
        </form>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <input
          type="search"
          aria-label="Search documents"
          placeholder="Search documents and notes…"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          className="min-h-11 min-w-0 flex-1 rounded-xl border border-zinc-700 bg-zinc-950 px-3 py-1.5 text-base text-zinc-100 placeholder:text-zinc-400 focus:border-sky-500 focus-visible:ring-2 focus-visible:ring-sky-400 sm:min-h-10 sm:text-xs"
        />
        <div
          className="inline-flex rounded-xl border border-zinc-700 bg-zinc-950 p-0.5"
          role="group"
          aria-label="Document zone filter"
        >
          {(["all", "tasks", "notes"] as const).map((zoneOption) => (
            <button
              key={zoneOption}
              type="button"
              aria-pressed={zoneFilter === zoneOption}
              onClick={() => setZoneFilter(zoneOption)}
              className={`min-h-10 rounded-lg px-2.5 py-1 text-xs font-medium capitalize transition focus-visible:ring-2 focus-visible:ring-sky-400 sm:min-h-8 ${
                zoneFilter === zoneOption
                  ? "bg-zinc-800 text-zinc-100"
                  : "text-zinc-400 hover:text-zinc-200"
              }`}
            >
              {zoneOption}
            </button>
          ))}
        </div>
      </div>

      {zoneFilter === "tasks" ? (
        <TasksPanel repos={repos} providers={providers} onOpenSession={onOpenSession} />
      ) : (
      <div className="grid min-h-0 flex-1 grid-cols-1 gap-3 lg:grid-cols-2">
        <div className="flex min-h-0 flex-col gap-2 overflow-y-auto rounded-xl border border-zinc-800 bg-zinc-950/60 p-2">
          {loadingList && documents.length === 0 ? (
            <p className="px-2 py-4 text-xs text-zinc-400">Loading documents…</p>
          ) : documents.length === 0 ? (
            <p className="px-2 py-4 text-xs text-zinc-400">No documents match this filter.</p>
          ) : (
            documents.map((doc) => (
              <article
                key={doc.id}
                className="flex flex-col gap-2 rounded-lg border border-zinc-800 bg-zinc-900/70 p-2.5 text-xs"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="truncate font-medium text-zinc-100">{doc.title}</div>
                    <div className="truncate font-mono text-[11px] text-zinc-400 tabular-nums">
                      {doc.relativePath} · {formatBytes(doc.sizeBytes)}
                    </div>
                  </div>
                  <span
                    className={`shrink-0 rounded border px-1.5 py-0.5 text-[10px] uppercase ${
                      doc.zone === "tasks" || doc.zone === "originals"
                        ? "border-amber-500/40 bg-amber-500/15 text-amber-200"
                        : "border-sky-500/40 bg-sky-500/15 text-sky-200"
                    }`}
                  >
                    {doc.zone}
                  </span>
                </div>

                {doc.snippet && (
                  <p className="line-clamp-2 text-[11px] text-zinc-300">{doc.snippet}</p>
                )}

                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    disabled={loadingPreviewId === doc.id}
                    onClick={() => runWithUnsavedGuard(() => void openPreview(doc))}
                    className="min-h-10 rounded-lg border border-zinc-700 bg-zinc-950 px-2.5 py-1 text-[11px] text-zinc-200 hover:border-zinc-500 focus-visible:ring-2 focus-visible:ring-sky-400 disabled:opacity-50 sm:min-h-8"
                  >
                    {loadingPreviewId === doc.id ? "Loading…" : "Preview"}
                  </button>
                  {doc.zone === "notes" && isMarkdownDocument(doc) && (
                    <>
                      <button
                        type="button"
                        onClick={() => runWithUnsavedGuard(() => void openNoteEditor(doc.relativePath))}
                        className="min-h-10 rounded-lg border border-sky-500/40 bg-sky-500/15 px-2.5 py-1 text-[11px] text-sky-200 hover:bg-sky-500/25 focus-visible:ring-2 focus-visible:ring-sky-400 sm:min-h-8"
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        onClick={() => runWithUnsavedGuard(() => void openNoteHistory(doc.relativePath))}
                        className="min-h-10 rounded-lg border border-zinc-700 bg-zinc-950 px-2.5 py-1 text-[11px] text-zinc-200 hover:border-zinc-500 focus-visible:ring-2 focus-visible:ring-sky-400 sm:min-h-8"
                      >
                        History
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    onClick={() =>
                      onAttachToChat({
                        zone: "uploaded_documents",
                        path: doc.relativePath,
                        kind: "file"
                      })
                    }
                    className="min-h-10 rounded-lg border border-sky-500/40 bg-sky-500/15 px-2.5 py-1 text-[11px] font-medium text-sky-200 hover:bg-sky-500/25 focus-visible:ring-2 focus-visible:ring-sky-400 sm:min-h-8"
                  >
                    {hasActiveSession ? "Attach to Chat" : "Attach to Draft"}
                  </button>
                  {(doc.zone === "tasks" ||
                    doc.zone === "originals" ||
                    (doc.zone === "notes" && !isMarkdownDocument(doc))) &&
                    (confirmDeleteId === doc.id ? (
                      <>
                        <button
                          type="button"
                          disabled={deletingId === doc.id}
                          onClick={() => void handleConfirmDelete(doc.id)}
                          className="min-h-10 rounded-lg bg-rose-500 px-2.5 py-1 text-[11px] font-semibold text-zinc-950 hover:bg-rose-400 focus-visible:ring-2 focus-visible:ring-sky-400 sm:min-h-8"
                        >
                          {deletingId === doc.id ? "Deleting…" : "Confirm Delete"}
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(null)}
                          className="min-h-10 rounded-lg border border-zinc-700 px-2 py-1 text-[11px] text-zinc-300 focus-visible:ring-2 focus-visible:ring-sky-400 sm:min-h-8"
                        >
                          Cancel
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteId(doc.id)}
                        className="min-h-10 rounded-lg border border-rose-500/40 bg-rose-500/10 px-2.5 py-1 text-[11px] text-rose-200 hover:bg-rose-500/20 focus-visible:ring-2 focus-visible:ring-sky-400 sm:min-h-8"
                      >
                        Delete
                      </button>
                    ))}
                </div>
              </article>
            ))
          )}
        </div>

        <div className="flex min-h-0 flex-col gap-2 overflow-y-auto rounded-xl border border-zinc-800 bg-zinc-950 p-3 text-xs">
          {rightPaneMode === "editor" && editingNotePath ? (
            <form
              onSubmit={(e) => void handleSaveNoteSnapshot(e)}
              className="flex min-h-0 flex-1 flex-col gap-2.5"
            >
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 pb-2">
                <div className="flex flex-wrap items-center gap-2">
                  <div>
                    <div className="font-mono text-xs font-medium text-sky-200">
                      {editingNotePath}
                    </div>
                    {noteCommitHash && (
                      <div className="font-mono text-[11px] text-zinc-400">
                        HEAD: {noteCommitHash.slice(0, 7)}
                      </div>
                    )}
                  </div>
                  {hasUnsavedNoteChanges && (
                    <span className="rounded-full border border-amber-500/40 bg-amber-500/15 px-2 py-0.5 text-[10px] font-medium text-amber-200">
                      Unsaved changes
                    </span>
                  )}
                </div>
                <div className="inline-flex rounded-lg border border-zinc-700 bg-zinc-900 p-0.5">
                  <button
                    type="button"
                    aria-pressed={notePreviewTab === "write"}
                    onClick={() => setNotePreviewTab("write")}
                    className={`min-h-9 rounded px-2.5 py-1 text-[11px] focus-visible:ring-2 focus-visible:ring-sky-400 sm:min-h-7 ${
                      notePreviewTab === "write" ? "bg-zinc-800 text-zinc-100" : "text-zinc-400"
                    }`}
                  >
                    Edit Markdown
                  </button>
                  <button
                    type="button"
                    aria-pressed={notePreviewTab === "rendered"}
                    onClick={() => setNotePreviewTab("rendered")}
                    className={`min-h-9 rounded px-2.5 py-1 text-[11px] focus-visible:ring-2 focus-visible:ring-sky-400 sm:min-h-7 ${
                      notePreviewTab === "rendered" ? "bg-zinc-800 text-zinc-100" : "text-zinc-400"
                    }`}
                  >
                    Rendered Preview
                  </button>
                </div>
              </div>

              {notePreviewTab === "write" ? (
                <textarea
                  aria-label="Note markdown editor"
                  rows={10}
                  value={noteContent}
                  onChange={(e) => setNoteContent(e.target.value)}
                  className="min-h-40 flex-1 rounded-lg border border-zinc-700 bg-zinc-900 p-2.5 font-mono text-base text-zinc-100 focus:border-sky-500 focus-visible:ring-2 focus-visible:ring-sky-400 sm:text-xs"
                />
              ) : (
                <div
                  aria-label="Markdown note preview"
                  className="min-h-40 flex-1 overflow-y-auto rounded-lg border border-zinc-800 bg-zinc-900/70 p-3"
                >
                  <MarkdownContent content={noteContent} />
                </div>
              )}

              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="text"
                  aria-label="Snapshot commit message"
                  placeholder="Commit snapshot message (optional)"
                  value={noteCommitMessage}
                  onChange={(e) => setNoteCommitMessage(e.target.value)}
                  className="min-h-11 min-w-0 flex-1 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-base text-zinc-100 placeholder:text-zinc-400 focus:border-sky-500 focus-visible:ring-2 focus-visible:ring-sky-400 sm:min-h-9 sm:text-xs"
                />
                <button
                  type="submit"
                  disabled={savingNote}
                  className="min-h-11 rounded-lg bg-sky-500 px-3.5 py-1.5 text-xs font-semibold text-zinc-950 hover:bg-sky-400 focus-visible:ring-2 focus-visible:ring-sky-400 disabled:opacity-40 sm:min-h-9"
                >
                  {savingNote ? "Saving…" : "Save Snapshot"}
                </button>
              </div>
            </form>
          ) : rightPaneMode === "history" && historyNotePath ? (
            <div className="flex min-h-0 flex-1 flex-col gap-2.5">
              <div className="border-b border-zinc-800 pb-2">
                <div className="font-mono text-xs font-medium text-sky-200">
                  Snapshot History · {historyNotePath}
                </div>
              </div>

              <div className="flex max-h-36 flex-col gap-1 overflow-y-auto">
                {noteCommits.length === 0 ? (
                  <p className="text-zinc-400">No Git snapshots recorded yet.</p>
                ) : (
                  noteCommits.map((commit) => {
                    const active = commit.hash === selectedCommitHash;
                    return (
                      <div
                        key={commit.hash}
                        className={`flex items-center justify-between gap-2 rounded-lg border px-2 py-1.5 ${
                          active
                            ? "border-sky-500/50 bg-sky-500/15 text-sky-100"
                            : "border-zinc-800 bg-zinc-900/60 text-zinc-300"
                        }`}
                      >
                        <button
                          type="button"
                          onClick={() => void handleSelectCommitForDiff(commit.hash)}
                          className="min-h-8 min-w-0 flex-1 text-left focus-visible:ring-2 focus-visible:ring-sky-400"
                        >
                          <span className="font-mono text-[11px] text-sky-300">
                            {commit.shortHash}
                          </span>{" "}
                          <span className="truncate">{commit.message}</span>
                        </button>
                        {confirmRevertCommit === commit.hash ? (
                          <div className="flex items-center gap-1">
                            <button
                              type="button"
                              disabled={revertingNote}
                              onClick={() => void handleConfirmRevertNote(commit.hash)}
                              className="min-h-8 rounded bg-rose-500 px-2 py-0.5 text-[11px] font-semibold text-zinc-950"
                            >
                              {revertingNote ? "Reverting…" : "Confirm Revert"}
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmRevertCommit(null)}
                              className="min-h-8 rounded border border-zinc-700 px-1.5 py-0.5 text-[11px] text-zinc-300"
                            >
                              Cancel
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setConfirmRevertCommit(commit.hash)}
                            className="min-h-8 shrink-0 rounded border border-rose-500/40 bg-rose-500/15 px-2 py-0.5 text-[11px] text-rose-200 hover:bg-rose-500/25"
                          >
                            Revert to Snapshot
                          </button>
                        )}
                      </div>
                    );
                  })
                )}
              </div>

              {noteDiff && (
                <div className="min-h-0 flex-1 overflow-auto rounded-lg border border-zinc-800 bg-zinc-900/70 p-2 font-mono text-[11px]">
                  {(noteDiff.unifiedDiff || "(empty diff)")
                    .split("\n")
                    .map((line, idx) => {
                      const tone = line.startsWith("+")
                        ? "bg-emerald-950/50 text-emerald-200"
                        : line.startsWith("-")
                          ? "bg-rose-950/50 text-rose-200"
                          : line.startsWith("@@")
                            ? "text-sky-300"
                            : "text-zinc-300";
                      return (
                        <div key={idx} className={`whitespace-pre-wrap break-words px-1 ${tone}`}>
                          {line || " "}
                        </div>
                      );
                    })}
                </div>
              )}
            </div>
          ) : selectedPreview ? (
            <>
              <div className="border-b border-zinc-800 pb-2">
                <div className="font-medium text-zinc-100">{selectedPreview.document.title}</div>
                <div className="font-mono text-[11px] text-zinc-400">
                  {selectedPreview.document.relativePath} · {selectedPreview.document.mimeType} ·{" "}
                  {selectedPreview.document.extractionStatus}
                </div>
              </div>
              {selectedPreview.isBinary ? (
                <p className="text-zinc-400">
                  Binary asset stored immutably ({formatBytes(selectedPreview.document.sizeBytes)}).
                </p>
              ) : selectedPreview.previewText.length === 0 ? (
                <p className="text-zinc-400">No extracted plain text available.</p>
              ) : (
                <pre className="whitespace-pre-wrap break-words font-mono text-[11px] text-zinc-200">
                  {selectedPreview.previewText}
                </pre>
              )}
            </>
          ) : (
            <p className="py-6 text-center text-zinc-400">
              Select a document to preview, or click + New Note to author a living note.
            </p>
          )}
        </div>
      </div>
      )}
    </DrawerSheet>
  );
}
