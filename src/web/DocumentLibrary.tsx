import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { saveFile } from "./fileSave.js";
import {
  isTaskLocked,
  MAX_IMAGES_PER_MESSAGE,
  type AttachedResource,
  type DocumentArchiveFilter,
  type DocumentSearchItem,
  type DocumentZone,
  type ProviderSummary,
  type RepoSummary,
  type TaskState
} from "../shared/chat.js";
import {
  deleteLivingNoteByPath,
  deleteOriginalDocumentById,
  fetchDocumentContent,
  fetchDocuments,
  fetchLivingNote,
  rawDocumentUrl,
  runTaskAgain,
  searchMemory,
  setDocumentArchived,
  setDocumentInBrain,
  stopTask,
  uploadNoteImage,
  uploadOriginalDocumentFile,
  uploadTaskImage
} from "./chatClient.js";
import { DocumentEditorView, type DocumentEditorTarget } from "./DocumentEditorView.js";
import { DocumentRowMenu } from "./DocumentRowMenu.js";
import { DrawerSheet } from "./DrawerSheet.js";
import { FileTypeIcon } from "./FileTypeIcon.js";
import { IconButton } from "./IconButton.js";
import { BrainIcon, LockIcon, PlusIcon, SearchIcon, UploadIcon, XIcon, ZapIcon } from "./icons.js";
import { formatFullTimestamp, formatRelativeTimeShort } from "./relativeTime.js";
import { TASK_STATE_LABELS, TaskStateChip } from "./TasksPanel.js";

export interface DocumentLibraryProps {
  open: boolean;
  hasActiveSession: boolean;
  /** Repository and agent pickers when authoring/editing agent tasks. */
  repos?: readonly RepoSummary[];
  providers?: readonly ProviderSummary[];
  initialFilter?: LibraryFilter;
  /** Open a session (e.g. a task's auto session) and close the Library. */
  onOpenSession?: (sessionId: string) => void;
  onDistillToBrain?: (doc: DocumentSearchItem, content: string) => void;
  onOpenBrainNote?: (id: string) => void;
  onClose: () => void;
  onAttachToChat: (resource: AttachedResource) => void;
}

type LibraryFilter = "all" | "notes" | "brain" | "tasks" | "archived";

/** Brain notes are stored under notes/brain/ and shown in the Brain tab, not Notes. */
function isBrainDocument(doc: { isBrainNote?: boolean; relativePath: string }): boolean {
  return Boolean(doc.isBrainNote || doc.relativePath.startsWith("notes/brain/"));
}

const ACTIVE_TASK_STATES: readonly TaskState[] = [
  "queued",
  "running",
  "blocked",
  "retrying",
  "waiting_quota"
];

function formatBytes(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function isMarkdownDocument(doc: { extension?: string; relativePath: string }): boolean {
  return (doc.extension ?? "").toLowerCase() === ".md" || doc.relativePath.toLowerCase().endsWith(".md");
}

function isMarkdownUploadFile(file: File): boolean {
  return file.name.toLowerCase().endsWith(".md");
}

function isImageUploadFile(file: File): boolean {
  return file.type.startsWith("image/") || /\.(png|jpe?g|webp|gif|heic|avif)$/i.test(file.name);
}

export function DocumentLibrary({
  open,
  hasActiveSession,
  repos = [],
  providers = [],
  initialFilter,
  onOpenSession,
  onDistillToBrain,
  onOpenBrainNote,
  onClose,
  onAttachToChat
}: DocumentLibraryProps) {
  const [documents, setDocuments] = useState<DocumentSearchItem[]>([]);
  const [semanticRankOrder, setSemanticRankOrder] = useState<Map<string, number>>(() => new Map());
  const [totalBytes, setTotalBytes] = useState<number>(0);
  const [maxFileBytes, setMaxFileBytes] = useState<number>(25 * 1024 * 1024);
  const [maxTotalBytes, setMaxTotalBytes] = useState<number>(500 * 1024 * 1024);

  const [searchQuery, setSearchQuery] = useState<string>("");
  const [filter, setFilter] = useState<LibraryFilter>(initialFilter ?? "all");
  const [taskStateFilter, setTaskStateFilter] = useState<TaskState | "all">("all");
  const [loadingList, setLoadingList] = useState<boolean>(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const [showUploadForm, setShowUploadForm] = useState<boolean>(false);
  const [selectedFiles, setSelectedFiles] = useState<File[]>([]);
  const [uploadTitle, setUploadTitle] = useState<string>("");
  const [uploadCaption, setUploadCaption] = useState<string>("");
  const [uploadFolder, setUploadFolder] = useState<string>("");
  const [uploadAsTask, setUploadAsTask] = useState<boolean>(false);
  const [isUploading, setIsUploading] = useState<boolean>(false);
  const [dragOverUpload, setDragOverUpload] = useState<boolean>(false);

  const [view, setView] = useState<{ kind: "list" } | { kind: "editor"; target: DocumentEditorTarget }>({
    kind: "list"
  });
  const [editorDirty, setEditorDirty] = useState<boolean>(false);
  const [confirmCloseWithUnsaved, setConfirmCloseWithUnsaved] = useState<boolean>(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [busyDocId, setBusyDocId] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const queryParams = useMemo<{ zone?: DocumentZone; archived: DocumentArchiveFilter }>(() => {
    if (filter === "archived") {
      return { archived: "archived" };
    }
    if (filter === "notes" || filter === "brain") {
      return { zone: "notes", archived: "active" };
    }
    if (filter === "tasks") {
      return { zone: "tasks", archived: "active" };
    }
    return { archived: "active" };
  }, [filter]);

  useEffect(() => {
    if (open && initialFilter) {
      setFilter(initialFilter);
    }
  }, [open, initialFilter]);

  const loadDocuments = useCallback(
    async (signal?: AbortSignal, options: { silent?: boolean } = {}) => {
      if (!options.silent) {
        setLoadingList(true);
      }
      setErrorMessage(null);
      try {
        const trimmedSearch = searchQuery.trim();
        const [res, memRes] = await Promise.all([
          fetchDocuments(
            {
              query: searchQuery,
              zone: queryParams.zone,
              archived: queryParams.archived
            },
            signal
          ),
          trimmedSearch.length > 0
            ? searchMemory(
                { query: trimmedSearch, scope: filter === "brain" ? "brain" : "docs", limit: 20 },
                signal
              ).catch(() => null)
            : Promise.resolve(null)
        ]);
        if (signal?.aborted) {
          return;
        }
        const rankMap = new Map<string, number>();
        if (memRes && memRes.state === "ok" && !memRes.fallback) {
          memRes.hits.forEach((hit, idx) => {
            if (hit.filePath && !rankMap.has(hit.filePath)) {
              rankMap.set(hit.filePath, idx);
            }
          });
        }
        setSemanticRankOrder(rankMap);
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
        if (!signal?.aborted && !options.silent) {
          setLoadingList(false);
        }
      }
    },
    [searchQuery, queryParams, filter]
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

  // Reset transient close confirmation when drawer closes or editor clears.
  useEffect(() => {
    if (!open) {
      setConfirmCloseWithUnsaved(false);
    }
  }, [open]);

  const hasActiveTasks = useMemo(
    () =>
      documents.some(
        (doc) => doc.task && ACTIVE_TASK_STATES.includes(doc.task.state)
      ),
    [documents]
  );

  useEffect(() => {
    if (!open || view.kind !== "list" || !hasActiveTasks) {
      return;
    }
    const timer = window.setInterval(() => {
      void loadDocuments(undefined, { silent: true });
    }, 5_000);
    return () => window.clearInterval(timer);
  }, [open, view.kind, hasActiveTasks, loadDocuments]);

  const visibleDocuments = useMemo(() => {
    let list = documents;
    if (filter === "brain") {
      // Plan 48 D5: library notes included in the Brain show here too.
      list = list.filter((doc) => isBrainDocument(doc) || Boolean(doc.inBrainAt));
    } else if (filter === "notes") {
      // Brain notes live in the notes folder too, but they have their own tab.
      list = list.filter((doc) => !isBrainDocument(doc));
    } else if (filter === "tasks" && taskStateFilter !== "all") {
      list = list.filter((doc) => doc.task?.state === taskStateFilter);
    }
    if (semanticRankOrder.size > 0) {
      return [...list].sort((a, b) => {
        const rankA = semanticRankOrder.get(a.relativePath);
        const rankB = semanticRankOrder.get(b.relativePath);
        if (rankA !== undefined && rankB !== undefined) return rankA - rankB;
        if (rankA !== undefined) return -1;
        if (rankB !== undefined) return 1;
        return 0;
      });
    }
    return list;
  }, [documents, filter, taskStateFilter, semanticRankOrder]);

  const existingPaths = useMemo(
    () => documents.map((doc) => doc.relativePath),
    [documents]
  );

  const requestCloseDrawer = () => {
    if (view.kind === "editor" && editorDirty) {
      setConfirmCloseWithUnsaved(true);
      return;
    }
    setConfirmCloseWithUnsaved(false);
    onClose();
  };

  const openEditorForDoc = (doc: DocumentSearchItem, options?: { startAsTask?: boolean; initialTab?: "write" | "rendered" | "history" }) => {
    setErrorMessage(null);
    setStatusMessage(null);
    setConfirmDeleteId(null);
    if (doc.task) {
      setView({
        kind: "editor",
        target: { kind: "edit-task", doc, taskId: doc.task.id }
      });
      return;
    }
    if (doc.zone === "notes" && isMarkdownDocument(doc)) {
      setView({
        kind: "editor",
        target: {
          kind: "edit-note",
          doc,
          initialTab: options?.initialTab,
          startAsTask: options?.startAsTask
        }
      });
      return;
    }
    setView({ kind: "editor", target: { kind: "preview-file", doc } });
  };

  const handleUploadSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (selectedFiles.length === 0 || isUploading) {
      return;
    }
    setIsUploading(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const markdownFiles = selectedFiles.filter(isMarkdownUploadFile);
      const imageFiles = selectedFiles.filter(isImageUploadFile);
      const otherFiles = selectedFiles.filter(
        (file) => !isMarkdownUploadFile(file) && !isImageUploadFile(file)
      );

      let nextStatus: string;
      if (selectedFiles.length > 1 && markdownFiles.length === 1 && imageFiles.length > 0 && otherFiles.length === 0) {
        if (imageFiles.length > MAX_IMAGES_PER_MESSAGE) {
          setErrorMessage(`Up to ${MAX_IMAGES_PER_MESSAGE} images can be attached to one document.`);
          return;
        }
        const imageNames: string[] = [];
        for (const imageFile of imageFiles) {
          const uploaded = uploadAsTask
            ? await uploadTaskImage(imageFile, imageFile.name || "image.png")
            : await uploadNoteImage(imageFile, imageFile.name || "image.png");
          imageNames.push(uploaded.name);
        }
        const res = await uploadOriginalDocumentFile({
          file: markdownFiles[0]!,
          folder: uploadFolder,
          title: uploadTitle,
          kind: uploadAsTask ? "task" : "note",
          images: imageNames
        });
        nextStatus = `Uploaded "${res.document.title}" with ${imageNames.length} image${imageNames.length === 1 ? "" : "s"}.`;
      } else {
        let lastTitle = "";
        for (const file of selectedFiles) {
          const res = await uploadOriginalDocumentFile({
            file,
            folder: uploadFolder,
            title: selectedFiles.length === 1 ? uploadTitle : undefined,
            caption: selectedFiles.length === 1 ? uploadCaption : undefined,
            kind: uploadAsTask ? "task" : "note"
          });
          lastTitle = res.document.title;
        }
        nextStatus =
          selectedFiles.length === 1
            ? `Uploaded "${lastTitle}".`
            : `Uploaded ${selectedFiles.length} files.`;
      }

      setSelectedFiles([]);
      setUploadTitle("");
      setUploadCaption("");
      setUploadFolder("");
      setUploadAsTask(false);
      setShowUploadForm(false);
      if (fileInputRef.current) {
        fileInputRef.current.value = "";
      }
      setStatusMessage(nextStatus);
      await loadDocuments();
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "Failed to upload document");
    } finally {
      setIsUploading(false);
    }
  };

  const handleDistillDoc = async (doc: DocumentSearchItem) => {
    if (!onDistillToBrain) return;
    setBusyDocId(doc.id);
    try {
      let text = doc.snippet ?? "";
      if (doc.zone === "notes" && isMarkdownDocument(doc)) {
        const note = await fetchLivingNote(doc.relativePath);
        text = note.content;
      } else {
        const preview = await fetchDocumentContent(doc.id);
        text = preview.previewText ?? doc.snippet ?? "";
      }
      onDistillToBrain(doc, text);
    } catch {
      onDistillToBrain(doc, doc.snippet ?? doc.title);
    } finally {
      setBusyDocId(null);
    }
  };

  const handleExecuteTask = async (doc: DocumentSearchItem) => {
    if (!doc.task) {
      return;
    }
    if (!doc.task.repo) {
      openEditorForDoc(doc);
      setStatusMessage("Choose a repository before running this task.");
      return;
    }
    setBusyDocId(doc.id);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      await runTaskAgain(doc.task.id);
      setStatusMessage(`Queued "${doc.title}" to run.`);
      await loadDocuments();
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "Failed to execute task");
    } finally {
      setBusyDocId(null);
    }
  };

  const handleStopTask = async (doc: DocumentSearchItem) => {
    if (!doc.task) {
      return;
    }
    setBusyDocId(doc.id);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      await stopTask(doc.task.id);
      setStatusMessage(`Stopped "${doc.title}".`);
      await loadDocuments();
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "Failed to stop task");
    } finally {
      setBusyDocId(null);
    }
  };

  const handleToggleArchive = async (doc: DocumentSearchItem) => {
    setBusyDocId(doc.id);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const nextArchived = !doc.archivedAt;
      await setDocumentArchived(doc.id, nextArchived);
      setStatusMessage(nextArchived ? `Archived "${doc.title}".` : `Restored "${doc.title}".`);
      await loadDocuments();
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "Failed to update archive status");
    } finally {
      setBusyDocId(null);
    }
  };

  const handleToggleInBrain = async (doc: DocumentSearchItem) => {
    setBusyDocId(doc.id);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const nextInBrain = !doc.inBrainAt;
      await setDocumentInBrain(doc.id, nextInBrain);
      setStatusMessage(
        nextInBrain ? `Added "${doc.title}" to the Brain.` : `Removed "${doc.title}" from the Brain.`
      );
      await loadDocuments();
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "Failed to update the Brain");
    } finally {
      setBusyDocId(null);
    }
  };

  const handleConfirmDelete = async (doc: DocumentSearchItem) => {
    setBusyDocId(doc.id);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      if (doc.zone === "notes" && isMarkdownDocument(doc)) {
        await deleteLivingNoteByPath(doc.relativePath);
      } else {
        await deleteOriginalDocumentById(doc.id);
      }
      setConfirmDeleteId(null);
      setStatusMessage(`Deleted "${doc.title}".`);
      await loadDocuments();
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "Failed to delete item");
    } finally {
      setBusyDocId(null);
    }
  };

  const renderSubtitle = (doc: DocumentSearchItem): string => {
    if (doc.task) {
      const agentLabel = doc.task.agent
        ? (providers.find((p) => p.id === doc.task!.agent)?.displayName ?? doc.task.agent).replace(
            /\s*\(.*\)$/,
            ""
          )
        : "Default agent";
      const meta = [
        doc.task.repo ?? "no repo",
        agentLabel,
        ...doc.task.labels.slice(0, 2)
      ]
        .filter(Boolean)
        .join(" · ");
      return doc.snippet ? `${meta} — ${doc.snippet}` : meta;
    }
    return doc.snippet || doc.relativePath;
  };

  return (
    <DrawerSheet
      open={open}
      onClose={requestCloseDrawer}
      ariaLabel="Document Library"
      maxWidthClass="lg:max-w-4xl"
    >
      {/* Drawer Header */}
      <header className="flex items-center justify-between gap-2 border-b border-zinc-800 pb-3">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-sm font-semibold text-zinc-100">Document Library</h2>
          <span className="rounded-full border border-zinc-800 bg-zinc-950 px-2.5 py-0.5 font-mono text-[11px] text-zinc-400 tabular-nums">
            {formatBytes(totalBytes)} / {formatBytes(maxTotalBytes)}
          </span>
        </div>
        <IconButton
          label="Close"
          tooltip="Close Document Library"
          onClick={requestCloseDrawer}
        >
          <XIcon />
        </IconButton>
      </header>

      {confirmCloseWithUnsaved && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/40 bg-amber-950/30 px-3 py-2 text-xs text-amber-200"
        >
          <span>You have unsaved edits. Discard them and close Document Library?</span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                setConfirmCloseWithUnsaved(false);
                setEditorDirty(false);
                setView({ kind: "list" });
                onClose();
              }}
              className="min-h-8 rounded-lg bg-amber-500 px-3 text-xs font-semibold text-zinc-950 hover:bg-amber-400"
            >
              Discard & Close
            </button>
            <button
              type="button"
              onClick={() => setConfirmCloseWithUnsaved(false)}
              className="min-h-8 rounded-lg border border-zinc-700 px-2.5 text-xs text-zinc-200 hover:border-zinc-500"
            >
              Keep Editing
            </button>
          </div>
        </div>
      )}

      {view.kind === "editor" ? (
        <DocumentEditorView
          target={view.target}
          existingPaths={existingPaths}
          repos={repos}
          providers={providers}
          hasActiveSession={hasActiveSession}
          onBack={() => {
            setConfirmCloseWithUnsaved(false);
            setView({ kind: "list" });
          }}
          onSaved={(msg) => {
            setConfirmCloseWithUnsaved(false);
            setStatusMessage(msg);
            setView({ kind: "list" });
            void loadDocuments();
          }}
          onOpenSession={onOpenSession}
          onAttachToChat={onAttachToChat}
          onDuplicateTask={(doc, taskId) => {
            setView({
              kind: "editor",
              target: { kind: "duplicate-task", doc, taskId }
            });
          }}
          onDirtyChange={setEditorDirty}
        />
      ) : (
        <div className="flex min-h-0 flex-1 flex-col gap-2.5">
          {/* Top Control Bar */}
          <div className="flex flex-wrap items-center gap-2">
            <div className="order-1 relative min-w-0 flex-1 sm:w-52 sm:flex-none">
              <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-zinc-400" />
              <input
                type="search"
                aria-label="Search documents"
                placeholder="Search…"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="min-h-10 w-full rounded-xl border border-zinc-700 bg-zinc-950 py-1 pr-7 pl-8 text-base text-zinc-100 placeholder:text-zinc-400 focus:border-sky-500 focus:outline-none sm:min-h-9 sm:text-xs"
              />
              {searchQuery && (
                <button
                  type="button"
                  aria-label="Clear search"
                  onClick={() => setSearchQuery("")}
                  className="absolute top-1/2 right-1.5 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-md text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
                >
                  <XIcon className="h-3 w-3" />
                </button>
              )}
            </div>

            <div className="order-3 flex w-full flex-wrap items-center gap-2 sm:order-2 sm:w-auto">
              <div
                className="inline-flex rounded-xl border border-zinc-700 bg-zinc-950 p-0.5"
                role="group"
                aria-label="Document filter"
              >
                {(
                  [
                    { id: "all", label: "All" },
                    { id: "notes", label: "Notes" },
                    { id: "brain", label: "Brain" },
                    { id: "tasks", label: "Tasks" },
                    { id: "archived", label: "Archived" }
                  ] as const
                ).map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    aria-pressed={filter === item.id}
                    onClick={() => {
                      setFilter(item.id);
                      if (item.id !== "tasks") {
                        setTaskStateFilter("all");
                      }
                    }}
                    className={`min-h-8 rounded-lg px-2.5 text-xs font-medium transition focus-visible:ring-2 focus-visible:ring-sky-400 sm:min-h-7 ${
                      filter === item.id
                        ? "bg-zinc-800 text-zinc-100"
                        : "text-zinc-400 hover:text-zinc-200"
                    }`}
                  >
                    {item.label}
                  </button>
                ))}
              </div>

              {filter === "tasks" && (
                <select
                  aria-label="Filter by task status"
                  value={taskStateFilter}
                  onChange={(e) => setTaskStateFilter(e.target.value as TaskState | "all")}
                  className="min-h-9 rounded-xl border border-zinc-700 bg-zinc-950 px-2.5 text-xs text-zinc-200 focus:border-sky-500 focus:outline-none sm:min-h-9"
                >
                  <option value="all">All statuses</option>
                  {(Object.keys(TASK_STATE_LABELS) as TaskState[]).map((state) => (
                    <option key={state} value={state}>
                      {TASK_STATE_LABELS[state]}
                    </option>
                  ))}
                </select>
              )}
            </div>

            <div className="order-2 ml-auto flex shrink-0 items-center gap-1.5 sm:order-3">
              <IconButton
                label="New note"
                tooltip="New note or task"
                tone="accent"
                onClick={() => {
                  setErrorMessage(null);
                  setStatusMessage(null);
                  setView({ kind: "editor", target: { kind: "create" } });
                }}
              >
                <PlusIcon />
              </IconButton>
              <IconButton
                label="Upload file"
                tooltip={showUploadForm ? "Hide upload" : "Upload file"}
                active={showUploadForm}
                aria-expanded={showUploadForm}
                onClick={() => setShowUploadForm((prev) => !prev)}
              >
                <UploadIcon />
              </IconButton>
            </div>
          </div>

          {errorMessage && (
            <div
              role="alert"
              className="rounded-xl border border-rose-500/40 bg-rose-950/40 px-3 py-2 text-xs text-rose-200"
            >
              {errorMessage}
            </div>
          )}

          {statusMessage && (
            <div
              role="status"
              className="flex items-center justify-between gap-2 rounded-xl border border-emerald-500/35 bg-emerald-950/35 px-3 py-1.5 text-xs text-emerald-200"
            >
              <span>{statusMessage}</span>
              <button
                type="button"
                aria-label="Dismiss status"
                onClick={() => setStatusMessage(null)}
                className="text-emerald-300/70 hover:text-emerald-100"
              >
                <XIcon className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          {/* Collapsible Upload Strip */}
          {showUploadForm && (
            <form
              onSubmit={(e) => void handleUploadSubmit(e)}
              onDragOver={(e) => {
                e.preventDefault();
                setDragOverUpload(true);
              }}
              onDragLeave={() => setDragOverUpload(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragOverUpload(false);
                const dropped = Array.from(e.dataTransfer.files ?? []);
                if (dropped.length > 0) {
                  setSelectedFiles(dropped);
                }
              }}
              className={`flex flex-col gap-2 rounded-xl border p-3 transition animate-[panel-view-in_150ms_cubic-bezier(0.16,1,0.3,1)] ${
                dragOverUpload
                  ? "border-sky-400 bg-sky-950/25"
                  : "border-zinc-800 bg-zinc-950/80"
              }`}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-xs text-zinc-300">
                  Upload to{" "}
                  <span className="font-mono text-zinc-100">
                    {uploadAsTask ? "tasks/" : "notes/"}
                  </span>{" "}
                  <span className="text-zinc-500">(max {formatBytes(maxFileBytes)}/file)</span>
                </div>
                <label className="inline-flex min-h-8 cursor-pointer items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 text-xs text-zinc-200">
                  <input
                    type="checkbox"
                    checked={uploadAsTask}
                    onChange={(e) => setUploadAsTask(e.target.checked)}
                    className="h-3.5 w-3.5 accent-sky-400"
                  />
                  This is a task for an agent
                </label>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  aria-label="Upload document"
                  onChange={(e) => setSelectedFiles(Array.from(e.target.files ?? []))}
                  className="min-w-0 flex-1 text-xs text-zinc-300 file:mr-2 file:rounded-lg file:border file:border-zinc-700 file:bg-zinc-800 file:px-2.5 file:py-1.5 file:text-xs file:font-medium file:text-zinc-100"
                />
                <input
                  type="text"
                  aria-label="Document title"
                  placeholder="Optional title"
                  value={uploadTitle}
                  onChange={(e) => setUploadTitle(e.target.value)}
                  className="min-h-10 w-full rounded-lg border border-zinc-700 bg-zinc-950 px-2.5 py-1 text-base text-zinc-100 placeholder:text-zinc-500 focus:border-sky-500 focus:outline-none sm:min-h-9 sm:w-36 sm:text-xs"
                />
                <input
                  type="text"
                  aria-label="Target subfolder"
                  placeholder="Subfolder (optional)"
                  value={uploadFolder}
                  onChange={(e) => setUploadFolder(e.target.value)}
                  className="min-h-10 w-full rounded-lg border border-zinc-700 bg-zinc-950 px-2.5 py-1 text-base text-zinc-100 placeholder:text-zinc-500 focus:border-sky-500 focus:outline-none sm:min-h-9 sm:w-36 sm:text-xs"
                />
                <button
                  type="submit"
                  disabled={selectedFiles.length === 0 || isUploading}
                  className="min-h-10 rounded-lg bg-sky-500 px-3.5 py-1.5 text-xs font-semibold text-zinc-950 transition hover:bg-sky-400 disabled:cursor-not-allowed disabled:opacity-40 sm:min-h-9"
                >
                  {isUploading ? "Uploading…" : "Upload"}
                </button>
              </div>
              {selectedFiles.length === 1 && selectedFiles[0]!.type.startsWith("image/") && (
                <input
                  type="text"
                  aria-label="Image caption"
                  placeholder="Caption / description for search & Brain indexing (optional)"
                  value={uploadCaption}
                  onChange={(e) => setUploadCaption(e.target.value)}
                  className="min-h-10 w-full rounded-lg border border-zinc-700 bg-zinc-950 px-2.5 py-1 text-base text-zinc-100 placeholder:text-zinc-500 focus:border-sky-500 focus:outline-none sm:min-h-9 sm:text-xs"
                />
              )}
              {selectedFiles.length > 1 && (
                <p className="text-[11px] text-zinc-400">
                  {selectedFiles.length} files selected
                  {selectedFiles.filter(isMarkdownUploadFile).length === 1 &&
                  selectedFiles.some(isImageUploadFile) &&
                  selectedFiles.every((f) => isMarkdownUploadFile(f) || isImageUploadFile(f))
                    ? ` (${selectedFiles.find(isMarkdownUploadFile)?.name} + ${selectedFiles.filter(isImageUploadFile).length} image${selectedFiles.filter(isImageUploadFile).length === 1 ? "" : "s"})`
                    : ""}
                </p>
              )}
            </form>
          )}

          {/* Full-Panel Table / Row List */}
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-zinc-800/90 bg-zinc-950/60">
            <div
              aria-hidden="true"
              className="hidden border-b border-zinc-800/80 bg-zinc-900/60 px-3 py-1.5 text-[11px] font-medium uppercase tracking-wider text-zinc-500 sm:grid sm:grid-cols-[minmax(0,1fr)_8.5rem_4rem_4.5rem_2.25rem] sm:items-center sm:gap-2"
            >
              <span>Item</span>
              <span>Status</span>
              <span className="text-right">Updated</span>
              <span className="text-right">Size</span>
              <span />
            </div>

            <div
              role="list"
              aria-label="Documents and tasks"
              className="min-h-0 flex-1 divide-y divide-zinc-800/60 overflow-y-auto"
            >
              {loadingList && visibleDocuments.length === 0 ? (
                <div className="flex flex-col gap-2 p-3" aria-label="Loading documents">
                  {[0, 1, 2].map((idx) => (
                    <div
                      key={idx}
                      className="h-12 rounded-lg bg-zinc-900/70 motion-safe:animate-pulse"
                    />
                  ))}
                </div>
              ) : visibleDocuments.length === 0 ? (
                <div className="flex h-full flex-col items-center justify-center gap-2.5 px-4 py-12 text-center">
                  <p className="text-xs text-zinc-400">
                    {searchQuery || taskStateFilter !== "all"
                      ? "No items match this search or filter."
                      : filter === "archived"
                        ? "No archived notes or tasks."
                        : "Your backlog is empty. Add a note or task to get started."}
                  </p>
                  {!searchQuery && filter !== "archived" && (
                    <button
                      type="button"
                      onClick={() => setView({ kind: "editor", target: { kind: "create" } })}
                      className="inline-flex min-h-9 items-center gap-1.5 rounded-lg border border-sky-500/40 bg-sky-500/15 px-3 text-xs font-medium text-sky-200 hover:bg-sky-500/25"
                    >
                      <PlusIcon className="h-3.5 w-3.5" />
                      Add first note
                    </button>
                  )}
                </div>
              ) : (
                visibleDocuments.map((doc) => {
                  const task = doc.task ?? null;
                  const locked = task ? isTaskLocked(task.state) : false;
                  const isBusy = busyDocId === doc.id;
                  const isMd = isMarkdownDocument(doc);
                  const subtitle = renderSubtitle(doc);

                  return (
                    <div key={doc.id} role="listitem" className="group flex flex-col">
                      <div className="flex items-center gap-2 px-3 py-2.5 transition hover:bg-zinc-900/75 sm:grid sm:grid-cols-[minmax(0,1fr)_8.5rem_4rem_4.5rem_2.25rem]">
                        <button
                          type="button"
                          aria-label={`Open ${doc.title}`}
                          onClick={() => openEditorForDoc(doc)}
                          className="flex min-w-0 flex-1 items-center gap-2.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 sm:col-span-4 sm:grid sm:grid-cols-[minmax(0,1fr)_8.5rem_4rem_4.5rem] sm:items-center sm:gap-2"
                        >
                          <div className="flex min-w-0 flex-1 items-center gap-2.5">
                            {task ? (
                              <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-violet-500/30 bg-violet-500/15 text-violet-200">
                                <ZapIcon className="h-3.5 w-3.5" />
                              </span>
                            ) : isBrainDocument(doc) ? (
                              <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-sky-500/35 bg-sky-500/15 text-sky-300">
                                <BrainIcon className="h-3.5 w-3.5" />
                              </span>
                            ) : (
                              <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-zinc-800 bg-zinc-900">
                                <FileTypeIcon filename={doc.filename} />
                              </span>
                            )}
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1.5">
                                <span className="truncate text-xs font-medium text-zinc-100 group-hover:text-white">
                                  {doc.title}
                                </span>
                                {locked && (
                                  <LockIcon
                                    aria-label="Read-only"
                                    className="h-3 w-3 shrink-0 text-zinc-400"
                                  />
                                )}
                              </div>
                              <p className="truncate text-[11px] text-zinc-400">{subtitle}</p>
                            </div>
                          </div>

                          <div className="flex shrink-0 items-center gap-1">
                            {task ? (
                              <TaskStateChip state={task.state} />
                            ) : isBrainDocument(doc) ? (
                              <>
                                <span className="inline-flex shrink-0 items-center rounded-full border border-sky-500/40 bg-sky-500/15 px-2 py-0.5 text-[10px] font-medium text-sky-200">
                                  Brain{doc.brainKind ? ` · ${doc.brainKind}` : ""}
                                </span>
                                {doc.brainStatus === "superseded" && (
                                  <span className="inline-flex shrink-0 items-center rounded-full border border-amber-500/40 bg-amber-500/15 px-1.5 py-0.5 text-[10px] text-amber-200">
                                    Superseded
                                  </span>
                                )}
                              </>
                            ) : doc.zone === "notes" && isMd ? (
                              <span className="inline-flex shrink-0 items-center rounded-full border border-sky-500/35 bg-sky-500/10 px-2 py-0.5 text-[10px] font-medium text-sky-200">
                                Note
                              </span>
                            ) : (
                              <span className="inline-flex shrink-0 items-center rounded-full border border-zinc-700 bg-zinc-900 px-2 py-0.5 font-mono text-[10px] uppercase text-zinc-300">
                                {doc.extension.replace(/^\./, "") || "File"}
                              </span>
                            )}
                            {doc.inBrainAt && !isBrainDocument(doc) && (
                              <span
                                title="Included in the Brain"
                                className="inline-flex shrink-0 items-center gap-0.5 rounded-full border border-sky-500/40 bg-sky-500/15 px-1.5 py-0.5 text-[10px] font-medium text-sky-200"
                              >
                                <BrainIcon className="h-2.5 w-2.5" />
                                In Brain
                              </span>
                            )}
                            {doc.archivedAt && (
                              <span className="hidden shrink-0 items-center rounded-full border border-zinc-700 bg-zinc-900 px-1.5 py-0.5 text-[10px] text-zinc-400 sm:inline-flex">
                                Archived
                              </span>
                            )}
                          </div>

                          <span
                            title={formatFullTimestamp(doc.updatedAt)}
                            className="hidden text-right font-mono text-[11px] text-zinc-400 tabular-nums sm:block"
                          >
                            {formatRelativeTimeShort(doc.updatedAt)}
                          </span>

                          <span className="hidden text-right font-mono text-[11px] text-zinc-500 tabular-nums sm:block">
                            {formatBytes(doc.sizeBytes)}
                          </span>
                        </button>

                        <div className="flex shrink-0 items-center justify-end">
                          <DocumentRowMenu
                            doc={doc}
                            hasActiveSession={hasActiveSession}
                            busy={isBusy}
                            onExecuteTask={() => void handleExecuteTask(doc)}
                            onStopTask={() => void handleStopTask(doc)}
                            onOpenSession={onOpenSession}
                            onOpenEdit={() => openEditorForDoc(doc)}
                            onPromoteNoteToTask={() => openEditorForDoc(doc, { startAsTask: true })}
                            onOpenHistory={() => openEditorForDoc(doc, { initialTab: "history" })}
                            onDuplicateTask={() => {
                              if (doc.task) {
                                setView({
                                  kind: "editor",
                                  target: { kind: "duplicate-task", doc, taskId: doc.task.id }
                                });
                              }
                            }}
                            onAttachToChat={() =>
                              onAttachToChat({
                                zone: "uploaded_documents",
                                path: doc.relativePath,
                                kind: "file"
                              })
                            }
                            onDistillToBrain={
                              onDistillToBrain ? () => void handleDistillDoc(doc) : undefined
                            }
                            onToggleInBrain={() => void handleToggleInBrain(doc)}
                            onSupersedeBrainNote={
                              onOpenBrainNote ? () => onOpenBrainNote(doc.id) : undefined
                            }
                            onDownload={() => saveFile({ url: rawDocumentUrl(doc.id) }, doc.filename)}
                            onToggleArchive={() => void handleToggleArchive(doc)}
                            onRequestDelete={() => setConfirmDeleteId(doc.id)}
                          />
                        </div>
                      </div>

                      {confirmDeleteId === doc.id && (
                        <div
                          role="alertdialog"
                          aria-label={`Delete ${doc.title}?`}
                          className="mx-3 mb-2.5 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-rose-500/40 bg-rose-950/30 px-3 py-2 text-xs text-rose-200"
                        >
                          <span>Delete &ldquo;{doc.title}&rdquo;?</span>
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => void handleConfirmDelete(doc)}
                              className="min-h-8 rounded-lg bg-rose-600 px-2.5 text-xs font-semibold text-white hover:bg-rose-500 disabled:opacity-50"
                            >
                              {isBusy ? "Deleting…" : "Confirm Delete"}
                            </button>
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => setConfirmDeleteId(null)}
                              className="min-h-8 rounded-lg border border-zinc-700 px-2.5 text-xs text-zinc-200 hover:border-zinc-500"
                            >
                              Cancel
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </div>
      )}
    </DrawerSheet>
  );
}
