import { type FormEvent, useCallback, useEffect, useState } from "react";
import type {
  AttachedResource,
  DocumentRecord,
  DocumentSearchItem,
  DocumentZone,
  GetDocumentContentResponse,
  NoteCommitEntry,
  NoteDiffResponse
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

export interface DocumentLibraryProps {
  open: boolean;
  hasActiveSession: boolean;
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

function renderMarkdownPreviewBlocks(markdown: string) {
  return markdown.split("\n").map((line, index) => {
    if (line.startsWith("### ")) {
      return (
        <h5 key={index} className="mt-2 text-xs font-semibold text-slate-100">
          {line.slice(4)}
        </h5>
      );
    }
    if (line.startsWith("## ")) {
      return (
        <h4 key={index} className="mt-2 text-sm font-semibold text-slate-100">
          {line.slice(3)}
        </h4>
      );
    }
    if (line.startsWith("# ")) {
      return (
        <h3 key={index} className="mt-1 text-base font-bold text-slate-50">
          {line.slice(2)}
        </h3>
      );
    }
    if (line.startsWith("- ") || line.startsWith("* ")) {
      return (
        <li key={index} className="ml-4 list-disc text-xs text-slate-200">
          {line.slice(2)}
        </li>
      );
    }
    if (line.trim().length === 0) {
      return <div key={index} className="h-2" />;
    }
    return (
      <p key={index} className="text-xs leading-relaxed text-slate-200">
        {line}
      </p>
    );
  });
}

export function DocumentLibrary({
  open,
  hasActiveSession,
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

  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [uploadTitle, setUploadTitle] = useState<string>("");
  const [uploadFolder, setUploadFolder] = useState<string>("");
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
  const [noteCommitMessage, setNoteCommitMessage] = useState<string>("");
  const [noteCommitHash, setNoteCommitHash] = useState<string>("");
  const [notePreviewTab, setNotePreviewTab] = useState<"write" | "rendered">("write");
  const [savingNote, setSavingNote] = useState<boolean>(false);

  const [historyNotePath, setHistoryNotePath] = useState<string | null>(null);
  const [noteCommits, setNoteCommits] = useState<NoteCommitEntry[]>([]);
  const [selectedCommitHash, setSelectedCommitHash] = useState<string | null>(null);
  const [noteDiff, setNoteDiff] = useState<NoteDiffResponse | null>(null);
  const [confirmRevertCommit, setConfirmRevertCommit] = useState<string | null>(null);
  const [revertingNote, setRevertingNote] = useState<boolean>(false);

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
        title: uploadTitle
      });
      setSelectedFile(null);
      setUploadTitle("");
      setUploadFolder("");
      await loadDocuments();
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "Failed to upload document");
    } finally {
      setIsUploading(false);
    }
  };

  const handlePreview = async (doc: DocumentRecord) => {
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

  const handleOpenNoteEditor = async (relativePath: string) => {
    setErrorMessage(null);
    setRightPaneMode("editor");
    setNotePreviewTab("write");
    setEditingNotePath(relativePath);
    setNoteCommitMessage("");
    try {
      const note = await fetchLivingNote(relativePath);
      setEditingNotePath(note.document.relativePath);
      setNoteContent(note.content);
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
    setEditingNotePath(normalizedPath);
    setNoteContent(`# ${trimmed.replace(/\.md$/i, "")}\n\n`);
    setNoteCommitMessage("");
    setNoteCommitHash("");
    setNotePreviewTab("write");
    setRightPaneMode("editor");
    setShowNewNoteForm(false);
    setNewNoteName("");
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
      setNoteCommitHash(res.commitHash);
      setNoteCommitMessage("");
      await loadDocuments();
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "Failed to save note snapshot");
    } finally {
      setSavingNote(false);
    }
  };

  const handleOpenNoteHistory = async (relativePath: string) => {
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

  if (!open) {
    return null;
  }

  return (
    <div
      className="fixed inset-0 z-40 flex items-end justify-center bg-slate-950/70 lg:items-stretch lg:justify-end"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <section
        role="dialog"
        aria-modal="true"
        aria-label="Document Library"
        className="flex h-[88vh] w-full flex-col gap-3 rounded-t-2xl border border-slate-700 bg-slate-900 p-4 text-slate-100 shadow-2xl lg:h-full lg:max-w-4xl lg:rounded-l-2xl lg:rounded-tr-none lg:p-5"
      >
        <header className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-3">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-sm font-semibold text-slate-100">Document Library</h2>
            <span className="rounded-full border border-slate-700 bg-slate-950 px-2.5 py-0.5 font-mono text-[11px] text-slate-300">
              {formatBytes(totalBytes)} / {formatBytes(maxTotalBytes)} (max {formatBytes(maxFileBytes)}/file)
            </span>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setShowNewNoteForm((prev) => !prev)}
              className="min-h-9 rounded-xl border border-sky-500/40 bg-sky-500/15 px-3 py-1.5 text-xs font-medium text-sky-200 transition hover:bg-sky-500/25"
            >
              + New Note
            </button>
            <button
              type="button"
              onClick={onClose}
              className="min-h-9 rounded-xl border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs font-medium text-slate-200 transition hover:border-slate-500"
            >
              Close
            </button>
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
              className="min-h-9 min-w-0 flex-1 rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1 text-xs text-slate-100 placeholder:text-slate-500 focus:border-sky-500 focus:outline-none"
            />
            <button
              type="submit"
              disabled={!newNoteName.trim()}
              className="min-h-9 rounded-lg bg-sky-500 px-3 py-1.5 text-xs font-semibold text-slate-950 hover:bg-sky-400 disabled:opacity-40"
            >
              Create Note
            </button>
          </form>
        )}

        <form
          onSubmit={(e) => void handleUploadSubmit(e)}
          className="flex flex-col gap-2 rounded-xl border border-slate-800 bg-slate-950/70 p-3"
        >
          <div className="text-xs font-medium text-slate-300">
            Upload Immutable Original (<span className="font-mono">originals/</span>)
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="file"
              aria-label="Upload document"
              onChange={(e) => setSelectedFile(e.target.files?.[0] ?? null)}
              className="min-w-0 flex-1 text-xs text-slate-300 file:mr-2 file:rounded-lg file:border file:border-slate-700 file:bg-slate-800 file:px-2.5 file:py-1.5 file:text-xs file:font-medium file:text-slate-100"
            />
            <input
              type="text"
              aria-label="Document title"
              placeholder="Optional title"
              value={uploadTitle}
              onChange={(e) => setUploadTitle(e.target.value)}
              className="min-h-9 w-36 rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1 text-xs text-slate-100 placeholder:text-slate-500 focus:border-emerald-500 focus:outline-none"
            />
            <input
              type="text"
              aria-label="Target subfolder"
              placeholder="Subfolder (optional)"
              value={uploadFolder}
              onChange={(e) => setUploadFolder(e.target.value)}
              className="min-h-9 w-36 rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1 text-xs text-slate-100 placeholder:text-slate-500 focus:border-emerald-500 focus:outline-none"
            />
            <button
              type="submit"
              disabled={!selectedFile || isUploading}
              className="min-h-9 rounded-lg bg-emerald-500 px-3 py-1.5 text-xs font-semibold text-slate-950 transition hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-40"
            >
              {isUploading ? "Uploading…" : "Upload"}
            </button>
          </div>
        </form>

        <div className="flex flex-wrap items-center gap-2">
          <input
            type="search"
            aria-label="Search documents"
            placeholder="Search indexed documents via FTS5…"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="min-h-10 min-w-0 flex-1 rounded-xl border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-slate-100 placeholder:text-slate-500 focus:border-emerald-500 focus:outline-none"
          />
          <div className="inline-flex rounded-xl border border-slate-700 bg-slate-950 p-0.5" role="group" aria-label="Document zone filter">
            {(["all", "originals", "notes"] as const).map((zoneOption) => (
              <button
                key={zoneOption}
                type="button"
                aria-pressed={zoneFilter === zoneOption}
                onClick={() => setZoneFilter(zoneOption)}
                className={`min-h-8 rounded-lg px-2.5 py-1 text-xs font-medium capitalize ${
                  zoneFilter === zoneOption
                    ? "bg-slate-700 text-slate-100"
                    : "text-slate-400 hover:text-slate-200"
                }`}
              >
                {zoneOption}
              </button>
            ))}
          </div>
        </div>

        <div className="grid min-h-0 flex-1 grid-cols-1 gap-3 lg:grid-cols-2">
          <div className="flex min-h-0 flex-col gap-2 overflow-y-auto rounded-xl border border-slate-800 bg-slate-950/60 p-2">
            {loadingList && documents.length === 0 ? (
              <p className="px-2 py-4 text-xs text-slate-400">Loading documents…</p>
            ) : documents.length === 0 ? (
              <p className="px-2 py-4 text-xs text-slate-400">No indexed documents match this view.</p>
            ) : (
              documents.map((doc) => (
                <article
                  key={doc.id}
                  className="flex flex-col gap-2 rounded-lg border border-slate-800 bg-slate-900/70 p-2.5 text-xs"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="truncate font-medium text-slate-100">{doc.title}</div>
                      <div className="truncate font-mono text-[11px] text-slate-400">
                        {doc.relativePath} · {formatBytes(doc.sizeBytes)}
                      </div>
                    </div>
                    <span
                      className={`shrink-0 rounded border px-1.5 py-0.5 text-[10px] uppercase ${
                        doc.zone === "originals"
                          ? "border-amber-500/40 bg-amber-500/15 text-amber-200"
                          : "border-sky-500/40 bg-sky-500/15 text-sky-200"
                      }`}
                    >
                      {doc.zone}
                    </span>
                  </div>

                  {doc.snippet && (
                    <p className="line-clamp-2 text-[11px] text-slate-300">{doc.snippet}</p>
                  )}

                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      disabled={loadingPreviewId === doc.id}
                      onClick={() => void handlePreview(doc)}
                      className="min-h-8 rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1 text-[11px] text-slate-200 hover:border-slate-500 disabled:opacity-50"
                    >
                      {loadingPreviewId === doc.id ? "Loading…" : "Preview"}
                    </button>
                    {doc.zone === "notes" && (
                      <>
                        <button
                          type="button"
                          onClick={() => void handleOpenNoteEditor(doc.relativePath)}
                          className="min-h-8 rounded-lg border border-sky-500/40 bg-sky-500/15 px-2.5 py-1 text-[11px] text-sky-200 hover:bg-sky-500/25"
                        >
                          Edit
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleOpenNoteHistory(doc.relativePath)}
                          className="min-h-8 rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1 text-[11px] text-slate-200 hover:border-slate-500"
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
                      className="min-h-8 rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-2.5 py-1 text-[11px] font-medium text-emerald-200 hover:bg-emerald-500/25"
                    >
                      {hasActiveSession ? "Attach to Chat" : "Attach to Draft"}
                    </button>
                    {doc.zone === "originals" &&
                      (confirmDeleteId === doc.id ? (
                        <>
                          <button
                            type="button"
                            disabled={deletingId === doc.id}
                            onClick={() => void handleConfirmDelete(doc.id)}
                            className="min-h-8 rounded-lg bg-rose-500 px-2.5 py-1 text-[11px] font-semibold text-slate-950 hover:bg-rose-400"
                          >
                            {deletingId === doc.id ? "Deleting…" : "Confirm Delete"}
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteId(null)}
                            className="min-h-8 rounded-lg border border-slate-700 px-2 py-1 text-[11px] text-slate-300"
                          >
                            Cancel
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(doc.id)}
                          className="min-h-8 rounded-lg border border-rose-500/40 bg-rose-500/10 px-2.5 py-1 text-[11px] text-rose-200 hover:bg-rose-500/20"
                        >
                          Delete
                        </button>
                      ))}
                  </div>
                </article>
              ))
            )}
          </div>

          <div className="flex min-h-0 flex-col gap-2 overflow-y-auto rounded-xl border border-slate-800 bg-slate-950 p-3 text-xs">
            {rightPaneMode === "editor" && editingNotePath ? (
              <form
                onSubmit={(e) => void handleSaveNoteSnapshot(e)}
                className="flex min-h-0 flex-1 flex-col gap-2.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-2">
                  <div>
                    <div className="font-mono text-xs font-medium text-sky-200">
                      {editingNotePath}
                    </div>
                    {noteCommitHash && (
                      <div className="font-mono text-[11px] text-slate-400">
                        HEAD: {noteCommitHash.slice(0, 7)}
                      </div>
                    )}
                  </div>
                  <div className="inline-flex rounded-lg border border-slate-700 bg-slate-900 p-0.5">
                    <button
                      type="button"
                      aria-pressed={notePreviewTab === "write"}
                      onClick={() => setNotePreviewTab("write")}
                      className={`rounded px-2 py-1 text-[11px] ${
                        notePreviewTab === "write" ? "bg-slate-700 text-slate-100" : "text-slate-400"
                      }`}
                    >
                      Edit Markdown
                    </button>
                    <button
                      type="button"
                      aria-pressed={notePreviewTab === "rendered"}
                      onClick={() => setNotePreviewTab("rendered")}
                      className={`rounded px-2 py-1 text-[11px] ${
                        notePreviewTab === "rendered"
                          ? "bg-slate-700 text-slate-100"
                          : "text-slate-400"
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
                    className="min-h-40 flex-1 rounded-lg border border-slate-700 bg-slate-900 p-2.5 font-mono text-xs text-slate-100 focus:border-sky-500 focus:outline-none"
                  />
                ) : (
                  <div
                    aria-label="Markdown note preview"
                    className="min-h-40 flex-1 overflow-y-auto rounded-lg border border-slate-800 bg-slate-900/70 p-3"
                  >
                    {renderMarkdownPreviewBlocks(noteContent)}
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-2">
                  <input
                    type="text"
                    aria-label="Snapshot commit message"
                    placeholder="Commit snapshot message (optional)"
                    value={noteCommitMessage}
                    onChange={(e) => setNoteCommitMessage(e.target.value)}
                    className="min-h-9 min-w-0 flex-1 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1 text-xs text-slate-100 placeholder:text-slate-500 focus:border-sky-500 focus:outline-none"
                  />
                  <button
                    type="submit"
                    disabled={savingNote}
                    className="min-h-9 rounded-lg bg-emerald-500 px-3 py-1.5 text-xs font-semibold text-slate-950 hover:bg-emerald-400 disabled:opacity-40"
                  >
                    {savingNote ? "Saving…" : "Save Snapshot"}
                  </button>
                </div>
              </form>
            ) : rightPaneMode === "history" && historyNotePath ? (
              <div className="flex min-h-0 flex-1 flex-col gap-2.5">
                <div className="border-b border-slate-800 pb-2">
                  <div className="font-mono text-xs font-medium text-sky-200">
                    Snapshot History · {historyNotePath}
                  </div>
                </div>

                <div className="flex max-h-36 flex-col gap-1 overflow-y-auto">
                  {noteCommits.length === 0 ? (
                    <p className="text-slate-400">No Git snapshots recorded yet.</p>
                  ) : (
                    noteCommits.map((commit) => {
                      const active = commit.hash === selectedCommitHash;
                      return (
                        <div
                          key={commit.hash}
                          className={`flex items-center justify-between gap-2 rounded-lg border px-2 py-1.5 ${
                            active
                              ? "border-sky-500/50 bg-sky-500/15 text-sky-100"
                              : "border-slate-800 bg-slate-900/60 text-slate-300"
                          }`}
                        >
                          <button
                            type="button"
                            onClick={() => void handleSelectCommitForDiff(commit.hash)}
                            className="min-w-0 flex-1 text-left"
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
                                className="rounded bg-rose-500 px-2 py-0.5 text-[11px] font-semibold text-slate-950"
                              >
                                {revertingNote ? "Reverting…" : "Confirm Revert"}
                              </button>
                              <button
                                type="button"
                                onClick={() => setConfirmRevertCommit(null)}
                                className="rounded border border-slate-700 px-1.5 py-0.5 text-[11px] text-slate-300"
                              >
                                Cancel
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              onClick={() => setConfirmRevertCommit(commit.hash)}
                              className="shrink-0 rounded border border-rose-500/40 bg-rose-500/15 px-2 py-0.5 text-[11px] text-rose-200 hover:bg-rose-500/25"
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
                  <div className="min-h-0 flex-1 overflow-auto rounded-lg border border-slate-800 bg-slate-900/70 p-2 font-mono text-[11px]">
                    {(noteDiff.unifiedDiff || "(empty diff)")
                      .split("\n")
                      .map((line, idx) => {
                        const tone = line.startsWith("+")
                          ? "bg-emerald-950/50 text-emerald-200"
                          : line.startsWith("-")
                            ? "bg-rose-950/50 text-rose-200"
                            : line.startsWith("@@")
                              ? "text-sky-300"
                              : "text-slate-300";
                        return (
                          <div key={idx} className={`whitespace-pre-wrap break-all px-1 ${tone}`}>
                            {line || " "}
                          </div>
                        );
                      })}
                  </div>
                )}
              </div>
            ) : selectedPreview ? (
              <>
                <div className="border-b border-slate-800 pb-2">
                  <div className="font-medium text-slate-100">{selectedPreview.document.title}</div>
                  <div className="font-mono text-[11px] text-slate-400">
                    {selectedPreview.document.relativePath} · {selectedPreview.document.mimeType} ·{" "}
                    {selectedPreview.document.extractionStatus}
                  </div>
                </div>
                {selectedPreview.isBinary ? (
                  <p className="text-slate-400">
                    Binary asset stored immutably ({formatBytes(selectedPreview.document.sizeBytes)}).
                  </p>
                ) : selectedPreview.previewText.length === 0 ? (
                  <p className="text-slate-400">No extracted plain text available.</p>
                ) : (
                  <pre className="whitespace-pre-wrap break-words font-mono text-[11px] text-slate-200">
                    {selectedPreview.previewText}
                  </pre>
                )}
              </>
            ) : (
              <p className="py-6 text-center text-slate-400">
                Select a document to preview, or click + New Note to author a living note.
              </p>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}
