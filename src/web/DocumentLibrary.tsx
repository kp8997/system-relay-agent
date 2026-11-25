import { type FormEvent, useCallback, useEffect, useState } from "react";
import type {
  AttachedResource,
  DocumentRecord,
  DocumentSearchItem,
  DocumentZone,
  GetDocumentContentResponse
} from "../shared/chat.js";
import {
  deleteOriginalDocumentById,
  fetchDocumentContent,
  fetchDocuments,
  uploadOriginalDocumentFile
} from "./chatClient.js";

export interface DocumentLibraryProps {
  open: boolean;
  hasActiveSession: boolean;
  onClose: () => void;
  onAttachToChat: (resource: AttachedResource) => void;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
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

  const [selectedPreview, setSelectedPreview] = useState<GetDocumentContentResponse | null>(null);
  const [loadingPreviewId, setLoadingPreviewId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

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
    try {
      const content = await fetchDocumentContent(doc.id);
      setSelectedPreview(content);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "Failed to load preview");
    } finally {
      setLoadingPreviewId(null);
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
        className="flex h-[88vh] w-full flex-col gap-3 rounded-t-2xl border border-slate-700 bg-slate-900 p-4 text-slate-100 shadow-2xl lg:h-full lg:max-w-3xl lg:rounded-l-2xl lg:rounded-tr-none lg:p-5"
      >
        <header className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-3">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-sm font-semibold text-slate-100">Document Library</h2>
            <span className="rounded-full border border-slate-700 bg-slate-950 px-2.5 py-0.5 font-mono text-[11px] text-slate-300">
              {formatBytes(totalBytes)} / {formatBytes(maxTotalBytes)} (max {formatBytes(maxFileBytes)}/file)
            </span>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="min-h-9 rounded-xl border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs font-medium text-slate-200 transition hover:border-slate-500"
          >
            Close
          </button>
        </header>

        {errorMessage && (
          <div
            role="alert"
            className="rounded-xl border border-rose-500/40 bg-rose-950/40 px-3 py-2 text-xs text-rose-200"
          >
            {errorMessage}
          </div>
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
            {selectedPreview ? (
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
                Select a document and click Preview to inspect indexed text.
              </p>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}
