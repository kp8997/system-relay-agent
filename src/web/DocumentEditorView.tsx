import type { EditorView } from "@codemirror/view";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  isTaskLocked,
  MAX_IMAGES_PER_MESSAGE as MAX_LIBRARY_IMAGES,
  type AttachedResource,
  type DocumentSearchItem,
  type GetDocumentContentResponse,
  type NoteCommitEntry,
  type NoteDiffResponse,
  type NoteImageRef,
  type ProviderSummary,
  type RepoSummary,
  type TaskAutonomy,
  type TaskFields,
  type TaskImageRef,
  type TaskRunRecord,
  type TaskState,
  type TaskVerify,
  type VerificationJobRecord
} from "../shared/chat.js";
import { parseLeadingSlashCommand, setLeadingSlashCommand } from "../shared/slashCommand.js";
import type { BrainNoteRecord, MemoryRelatedItem } from "../shared/memory.js";
import { suggestTaskAutonomy } from "../shared/taskAutonomy.js";
import { modelChoices } from "./AgentDefaultsPanel.js";
import {
  createTask,
  deleteLivingNoteByPath,
  deleteOriginalDocumentById,
  fetchAgentSettings,
  fetchBrainNote,
  fetchDocumentContent,
  fetchLivingNote,
  fetchNoteDiff,
  fetchNoteHistory,
  fetchProviderCapabilities,
  fetchRelatedMemory,
  fetchSkills,
  fetchTask,
  rawDocumentUrl,
  retryVerificationDriveUpload,
  revertLivingNote,
  saveLivingNote,
  saveTask,
  setDocumentArchived,
  setTaskAutoRun,
  stopTask,
  uploadNoteImage,
  uploadTaskImage
} from "./chatClient.js";
import { IconButton } from "./IconButton.js";
import {
  ArchiveIcon,
  ArrowLeftIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  ClockIcon,
  CopyIcon,
  DownloadIcon,
  ExternalLinkIcon,
  ImageIcon,
  LockIcon,
  PaperclipIcon,
  SquareIcon,
  TrashIcon,
  XIcon
} from "./icons.js";
import { formatBytesCompact } from "./imageMeta.js";
import { MarkdownContent } from "./MarkdownContent.js";
import { defaultChoiceLabel, groupModelChoices, selectValue, withoutAgentDefault } from "./modelLabels.js";
import { formatRelativeTimeShort } from "./relativeTime.js";
import { TaskStateChip } from "./TasksPanel.js";

const LazyCodeMirrorViewer = lazy(async () => {
  const mod = await import("./CodeMirrorViewer.js");
  return { default: mod.CodeMirrorViewer };
});

const LazyMediaLightbox = lazy(async () => {
  const mod = await import("./MediaLightbox.js");
  return { default: mod.MediaLightbox };
});

const LazyVerificationMediaLightbox = lazy(async () => {
  const mod = await import("./VerificationMediaLightbox.js");
  return { default: mod.VerificationMediaLightbox };
});

export type DocumentEditorTarget =
  | { kind: "create" }
  | {
      kind: "edit-note";
      doc: DocumentSearchItem;
      initialTab?: "write" | "rendered" | "history";
      startAsTask?: boolean;
    }
  | { kind: "edit-task"; doc: DocumentSearchItem; taskId: string }
  | { kind: "duplicate-task"; doc: DocumentSearchItem; taskId: string }
  | { kind: "preview-file"; doc: DocumentSearchItem };

export interface DocumentEditorViewProps {
  target: DocumentEditorTarget;
  existingPaths: readonly string[];
  repos: readonly RepoSummary[];
  providers: readonly ProviderSummary[];
  hasActiveSession: boolean;
  onBack: () => void;
  onSaved: (message: string) => void;
  onOpenSession?: (sessionId: string) => void;
  onAttachToChat: (resource: AttachedResource) => void;
  onDuplicateTask?: (doc: DocumentSearchItem, taskId: string) => void;
  onDirtyChange?: (dirty: boolean) => void;
}

const EMPTY_FIELDS: TaskFields = {
  title: "",
  agent: null,
  model: null,
  repo: null,
  branch: null,
  context: [],
  labels: [],
  verify: "none",
  autonomy: "ask"
};

function splitList(text: string): string[] {
  return Array.from(
    new Set(
      text
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean)
    )
  );
}

function slugifyTitle(raw: string): string {
  const slug = raw
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return slug || "note";
}

function deriveNotePath(rawTitle: string, existingPaths: readonly string[]): string {
  const trimmed = rawTitle.trim().replace(/^notes\//i, "");
  let baseName: string;
  if (/\.md$/i.test(trimmed)) {
    const cleaned = trimmed
      .slice(0, -3)
      .replace(/[\\/\0]+/g, "-")
      .replace(/^\.+/, "")
      .trim();
    baseName = cleaned || "note";
  } else {
    baseName = slugifyTitle(trimmed);
  }
  const taken = new Set(existingPaths.map((item) => item.toLowerCase()));
  let candidate = `notes/${baseName}.md`;
  let suffix = 2;
  while (taken.has(candidate.toLowerCase())) {
    candidate = `notes/${baseName}-${suffix}.md`;
    suffix += 1;
  }
  return candidate;
}

function triggerDownload(url: string, filename: string) {
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
}

function downloadMarkdownText(filename: string, text: string) {
  const blob = new Blob([text], { type: "text/markdown;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  triggerDownload(url, filename);
  URL.revokeObjectURL(url);
}

type LibraryImageRef = TaskImageRef | NoteImageRef;

function resolvePreviewMarkdown(
  markdown: string,
  attachedImages: readonly LibraryImageRef[],
  taskMode: boolean
): string {
  const byName = new Map(attachedImages.map((img) => [img.name.toLowerCase(), img.url]));
  const fallbackBase = taskMode ? "/api/tasks/images/" : "/api/documents/notes/images/";
  return markdown.replace(
    /(!\[[^\]]*\]\()(?:\.?\/)?_images\/([a-f0-9]{16}\.(?:png|jpg|jpeg|webp|gif))(\))/gi,
    (_match, open: string, rawName: string, close: string) =>
      `${open}${byName.get(rawName.toLowerCase()) ?? `${fallbackBase}${rawName}`}${close}`
  );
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

export function DocumentEditorView({
  target,
  existingPaths,
  repos,
  providers,
  hasActiveSession,
  onBack,
  onSaved,
  onOpenSession,
  onAttachToChat,
  onDuplicateTask,
  onDirtyChange
}: DocumentEditorViewProps) {
  const isCreate = target.kind === "create";
  const isDuplicate = target.kind === "duplicate-task";
  const isEditTask = target.kind === "edit-task";
  const isEditNote = target.kind === "edit-note";
  const isPreviewFile = target.kind === "preview-file";
  const currentDoc = target.kind === "create" ? null : target.doc;

  const [loading, setLoading] = useState(!isCreate);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const [title, setTitle] = useState("");
  const [savedTitle, setSavedTitle] = useState("");
  const [body, setBody] = useState("");
  const [savedBody, setSavedBody] = useState("");
  const [commitMessage, setCommitMessage] = useState("");
  const [commitHash, setCommitHash] = useState("");

  const [isTaskMode, setIsTaskMode] = useState(
    isEditTask || isDuplicate || (isEditNote && Boolean(target.startAsTask))
  );
  const [autoRun, setAutoRun] = useState(isEditNote && Boolean(target.startAsTask));
  const [savedAutoRun, setSavedAutoRun] = useState(false);

  const [fields, setFields] = useState<TaskFields>(() => ({
    ...EMPTY_FIELDS,
    repo: repos.length === 1 ? repos[0]!.name : null
  }));
  const [labelsText, setLabelsText] = useState("");
  const [contextText, setContextText] = useState("");
  const [taskState, setTaskState] = useState<TaskState>("draft");
  const [taskId, setTaskId] = useState<string | null>(isEditTask ? target.taskId : null);
  const [taskRuns, setTaskRuns] = useState<TaskRunRecord[]>([]);
  const [lastError, setLastError] = useState<string | null>(null);
  const [verifications, setVerifications] = useState<VerificationJobRecord[]>([]);
  const [images, setImages] = useState<LibraryImageRef[]>([]);
  const [savedImageNames, setSavedImageNames] = useState<string[]>([]);
  const [uploadingImages, setUploadingImages] = useState(0);
  const [imageError, setImageError] = useState<string | null>(null);

  const [showMoreOptions, setShowMoreOptions] = useState(false);
  const [fieldsDirty, setFieldsDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [busyAction, setBusyAction] = useState(false);
  const [confirmBackDiscard, setConfirmBackDiscard] = useState(false);
  const [confirmDeleteFile, setConfirmDeleteFile] = useState(false);

  const [tab, setTab] = useState<"write" | "rendered" | "history">(
    isEditNote && target.initialTab ? target.initialTab : "write"
  );
  const [noteCommits, setNoteCommits] = useState<NoteCommitEntry[]>([]);
  const [selectedCommitHash, setSelectedCommitHash] = useState<string | null>(null);
  const [noteDiff, setNoteDiff] = useState<NoteDiffResponse | null>(null);
  const [confirmRevertCommit, setConfirmRevertCommit] = useState<string | null>(null);
  const [revertingNote, setRevertingNote] = useState(false);

  const [filePreview, setFilePreview] = useState<GetDocumentContentResponse | null>(null);
  const [brainMeta, setBrainMeta] = useState<BrainNoteRecord | null>(null);
  const [brainRelated, setBrainRelated] = useState<MemoryRelatedItem[]>([]);

  useEffect(() => {
    const isBrainDoc =
      isEditNote &&
      Boolean(currentDoc && (currentDoc.isBrainNote || currentDoc.relativePath.startsWith("notes/brain/")));
    if (!isBrainDoc || !currentDoc) {
      setBrainMeta(null);
      setBrainRelated([]);
      return;
    }
    const controller = new AbortController();
    void fetchBrainNote(currentDoc.id, controller.signal)
      .then((res) => {
        if (controller.signal.aborted) return;
        setBrainMeta(res.note);
        return fetchRelatedMemory(res.memoryItemId, { includeSuperseded: true, limit: 8 }, controller.signal);
      })
      .then((rel) => {
        if (controller.signal.aborted || !rel) return;
        setBrainRelated(rel.related ?? []);
      })
      .catch(() => {});
    return () => controller.abort();
  }, [isEditNote, currentDoc]);

  const [defaultAgentId, setDefaultAgentId] = useState("");
  const [modelsByAgent, setModelsByAgent] = useState<
    Record<string, Array<{ value: string; name: string; description?: string }>>
  >({});
  const [skills, setSkills] = useState<Array<{ name: string; providers: string[]; enabled: boolean }>>([]);
  const [retryingDriveJobId, setRetryingDriveJobId] = useState<string | null>(null);
  const [lightboxImage, setLightboxImage] = useState<{ src: string; title: string; alt: string } | null>(null);
  const [lightboxVerifMedia, setLightboxVerifMedia] = useState<{
    kind: "image" | "video";
    src: string;
    title: string;
    driveUrl: string | null;
  } | null>(null);

  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const titleInputRef = useRef<HTMLInputElement | null>(null);
  const editorViewRef = useRef<EditorView | null>(null);

  const isLocked = isEditTask && isTaskLocked(taskState);
  const isExistingNote = isEditNote;
  const imagesDirty =
    images.length !== savedImageNames.length ||
    images.some((img, index) => img.name !== savedImageNames[index]);
  const isDirty =
    !loading &&
    !isPreviewFile &&
    !isLocked &&
    (isCreate
      ? title.trim().length > 0 || body.trim().length > 0 || images.length > 0 || fieldsDirty
      : body !== savedBody ||
        title !== savedTitle ||
        fieldsDirty ||
        imagesDirty ||
        (isEditTask && autoRun !== savedAutoRun) ||
        (isEditNote && isTaskMode !== Boolean(target.startAsTask)));

  useEffect(() => {
    onDirtyChange?.(isDirty);
  }, [isDirty, onDirtyChange]);

  useEffect(() => {
    return () => onDirtyChange?.(false);
  }, [onDirtyChange]);

  useEffect(() => {
    if (isCreate) {
      titleInputRef.current?.focus();
    }
  }, [isCreate]);

  // Load agent settings, model lists, and skills when Task configuration may be used.
  useEffect(() => {
    if (isPreviewFile) {
      return;
    }
    const controller = new AbortController();
    void fetchSkills(controller.signal)
      .then((list) => setSkills(list))
      .catch(() => {});
    void fetchAgentSettings(controller.signal)
      .then((settings) => setDefaultAgentId(settings.defaultProviderId))
      .catch(() => setDefaultAgentId(providers.find((provider) => provider.isDefault)?.id ?? ""));
    for (const provider of providers) {
      void fetchProviderCapabilities(provider.id, { signal: controller.signal })
        .then((caps) =>
          setModelsByAgent((prev) => ({ ...prev, [provider.id]: modelChoices(caps.configOptions) }))
        )
        .catch(() => {});
    }
    return () => controller.abort();
  }, [isPreviewFile, providers]);

  const loadNoteHistory = useCallback(async (relativePath: string) => {
    setErrorMessage(null);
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
  }, []);

  // Load initial content for existing items.
  useEffect(() => {
    let cancelled = false;
    setLoadError(null);
    setErrorMessage(null);
    setStatusMessage(null);
    setConfirmBackDiscard(false);
    setConfirmDeleteFile(false);

    if (target.kind === "create") {
      setImages([]);
      setSavedImageNames([]);
      setImageError(null);
      setLoading(false);
      return;
    }

    setLoading(true);

    if (target.kind === "edit-note") {
      void (async () => {
        try {
          const note = await fetchLivingNote(target.doc.relativePath);
          if (cancelled) {
            return;
          }
          const initialTitle =
            note.document.title && note.document.title !== note.document.filename
              ? note.document.title
              : target.doc.title;
          const loadedImages = note.images ?? [];
          setTitle(initialTitle);
          setSavedTitle(initialTitle);
          setBody(note.content);
          setSavedBody(note.content);
          setImages(loadedImages);
          setSavedImageNames(loadedImages.map((img) => img.name));
          setImageError(null);
          setCommitHash(note.commitHash);
          setNoteCommits(note.commits);
          setFieldsDirty(false);
          if (target.startAsTask) {
            setIsTaskMode(true);
            setAutoRun(true);
          }
          if (target.initialTab === "history") {
            setTab("history");
            await loadNoteHistory(target.doc.relativePath);
          } else {
            setTab(target.initialTab === "rendered" ? "rendered" : "write");
          }
        } catch (error) {
          if (!cancelled) {
            setLoadError(error instanceof Error ? error.message : "Failed to load note");
          }
        } finally {
          if (!cancelled) {
            setLoading(false);
          }
        }
      })();
    } else if (target.kind === "edit-task" || target.kind === "duplicate-task") {
      void (async () => {
        try {
          const loaded = await fetchTask(target.taskId);
          if (cancelled) {
            return;
          }
          const duplicate = target.kind === "duplicate-task";
          const nextTitle = duplicate ? `${loaded.task.title} (copy)` : loaded.task.title;
          const nextFields: TaskFields = {
            title: nextTitle,
            agent: loaded.task.agent,
            model: loaded.task.model,
            repo: loaded.task.repo,
            branch: duplicate ? null : loaded.task.branch,
            context: loaded.task.context,
            labels: loaded.task.labels,
            verify: loaded.task.verify,
            autonomy: loaded.task.autonomy
          };
          const locked = !duplicate && isTaskLocked(loaded.task.state);
          setIsTaskMode(true);
          setTaskId(duplicate ? null : loaded.task.id);
          setTaskState(duplicate ? "draft" : loaded.task.state);
          setTitle(nextTitle);
          setSavedTitle(duplicate ? "" : nextTitle);
          setBody(loaded.body);
          setSavedBody(duplicate ? "" : loaded.body);
          setFields(nextFields);
          setLabelsText(nextFields.labels.join(", "));
          setContextText(nextFields.context.join(", "));
          setAutoRun(duplicate ? false : loaded.task.autoRun);
          setSavedAutoRun(duplicate ? false : loaded.task.autoRun);
          setTaskRuns(duplicate ? [] : (loaded.runs ?? []));
          setLastError(duplicate ? null : loaded.task.lastError);
          setVerifications(duplicate ? [] : (loaded.verifications ?? []));
          const loadedImages = loaded.images ?? [];
          setImages(loadedImages);
          setSavedImageNames(duplicate ? [] : loadedImages.map((img) => img.name));
          setImageError(null);
          setFieldsDirty(duplicate);
          setTab(locked ? "rendered" : "write");
        } catch (error) {
          if (!cancelled) {
            setLoadError(error instanceof Error ? error.message : "Failed to load task");
          }
        } finally {
          if (!cancelled) {
            setLoading(false);
          }
        }
      })();
    } else if (target.kind === "preview-file") {
      void (async () => {
        try {
          const content = await fetchDocumentContent(target.doc.id);
          if (!cancelled) {
            setFilePreview(content);
          }
        } catch (error) {
          if (!cancelled) {
            setLoadError(error instanceof Error ? error.message : "Failed to load file preview");
          }
        } finally {
          if (!cancelled) {
            setLoading(false);
          }
        }
      })();
    }

    return () => {
      cancelled = true;
    };
  }, [target, loadNoteHistory]);

  const updateField = <K extends keyof TaskFields>(key: K, value: TaskFields[K]) => {
    setFields((prev) => ({ ...prev, [key]: value }));
    setFieldsDirty(true);
  };

  const handleToggleTaskMode = (checked: boolean) => {
    setIsTaskMode(checked);
    setErrorMessage(null);
    if (checked) {
      setAutoRun(true);
      setFields((prev) => ({
        ...prev,
        repo: prev.repo ?? (repos.length === 1 ? repos[0]!.name : null)
      }));
    } else {
      setAutoRun(false);
    }
  };

  const addImages = async (files: readonly File[]) => {
    const imgs = files.filter((file) => file.type.startsWith("image/"));
    if (imgs.length === 0 || isLocked) {
      return;
    }
    const room = MAX_LIBRARY_IMAGES - images.length - uploadingImages;
    if (room <= 0) {
      setImageError(`Up to ${MAX_LIBRARY_IMAGES} images can be attached.`);
      return;
    }
    setImageError(
      imgs.length > room
        ? `Only ${room} more image${room === 1 ? "" : "s"} fit (max ${MAX_LIBRARY_IMAGES}).`
        : null
    );
    for (const file of imgs.slice(0, room)) {
      setUploadingImages((count) => count + 1);
      try {
        const filename = file.name || "pasted-image.png";
        const uploaded = isTaskMode
          ? await uploadTaskImage(file, filename)
          : await uploadNoteImage(file, filename);
        setImages((prev) =>
          prev.some((item) => item.name === uploaded.name) ? prev : [...prev, uploaded]
        );
      } catch (error) {
        setImageError(error instanceof Error ? error.message : "Couldn't upload the image");
      } finally {
        setUploadingImages((count) => count - 1);
      }
    }
  };

  const removeImage = (name: string) => {
    setImages((prev) => prev.filter((item) => item.name !== name));
    setImageError(null);
  };

  const insertImageIntoBody = (image: LibraryImageRef) => {
    if (isLocked) {
      return;
    }
    const snippet = `![${image.name}](${image.url})`;
    const view = editorViewRef.current;
    if (!view || tab !== "write") {
      setBody((prev) => (prev.trim().length > 0 ? `${prev.replace(/\n*$/, "\n\n")}${snippet}` : snippet));
      return;
    }
    const { from, to } = view.state.selection.main;
    const before = view.state.doc.sliceString(0, from);
    const after = view.state.doc.sliceString(to);
    const prefix = before.length > 0 && !before.endsWith("\n") ? "\n" : "";
    const suffix = after.length > 0 && !after.startsWith("\n") ? "\n" : "";
    const inserted = `${prefix}${snippet}${suffix}`;
    // The editor's change listener feeds the new text back into `body`.
    view.dispatch({
      changes: { from, to, insert: inserted },
      selection: { anchor: from + inserted.length }
    });
    view.focus();
  };

  const handleSubmit = async () => {
    if (saving || isLocked) {
      return;
    }
    const trimmedTitle = title.trim();
    const resolvedTitle =
      trimmedTitle ||
      (/^#\s+(.+)$/m.exec(body)?.[1]?.trim() ?? "") ||
      (isEditNote ? currentDoc?.title ?? "" : "");

    if (!resolvedTitle) {
      setErrorMessage("Please enter a title before saving.");
      titleInputRef.current?.focus();
      return;
    }

    if (isTaskMode && autoRun && !fields.repo) {
      setErrorMessage(
        "Choose a repository to run this task automatically, or uncheck Run automatically to save as a draft."
      );
      return;
    }

    setSaving(true);
    setErrorMessage(null);
    try {
      if (isTaskMode) {
        const nextFields: TaskFields = {
          ...fields,
          title: resolvedTitle,
          labels: splitList(labelsText),
          context: splitList(contextText)
        };
        const imageNames = images.map((img) => img.name);

        if (isEditTask && taskId) {
          const saved = await saveTask(taskId, {
            fields: nextFields,
            body,
            images: imageNames
          });
          if (autoRun !== savedAutoRun) {
            await setTaskAutoRun(saved.task.id, autoRun);
          }
          onDirtyChange?.(false);
          onSaved(
            autoRun
              ? `Saved "${resolvedTitle}" and queued to run.`
              : `Saved "${resolvedTitle}".`
          );
          return;
        }

        // Creating a new task (from Create, Duplicate, or promoting an existing Note).
        const created = await createTask({
          fields: nextFields,
          body,
          images: imageNames
        });
        if (autoRun) {
          await setTaskAutoRun(created.task.id, true);
        }
        if (isEditNote && currentDoc) {
          await deleteLivingNoteByPath(currentDoc.relativePath);
        }
        onDirtyChange?.(false);
        onSaved(
          autoRun
            ? `Queued task "${resolvedTitle}" to run automatically.`
            : `Created task "${resolvedTitle}".`
        );
        return;
      }

      // Living Markdown note mode.
      const notePath =
        isEditNote && currentDoc
          ? currentDoc.relativePath
          : deriveNotePath(resolvedTitle, existingPaths);

      await saveLivingNote(notePath, {
        content: body,
        title: resolvedTitle,
        commitMessage: commitMessage.trim() || undefined,
        images: images.map((img) => img.name)
      });
      onDirtyChange?.(false);
      onSaved(isEditNote ? `Saved snapshot for "${resolvedTitle}".` : `Created "${resolvedTitle}".`);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "Failed to save");
    } finally {
      setSaving(false);
    }
  };

  const handleStopLockedTask = async () => {
    if (!taskId || busyAction) {
      return;
    }
    setBusyAction(true);
    setErrorMessage(null);
    try {
      const updated = await stopTask(taskId);
      setTaskState(updated.state);
      setAutoRun(updated.autoRun);
      setSavedAutoRun(updated.autoRun);
      setStatusMessage("Task stopped. You can now edit and retry it.");
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "Failed to stop task");
    } finally {
      setBusyAction(false);
    }
  };

  const handleSelectCommitForDiff = async (hash: string) => {
    if (!currentDoc) {
      return;
    }
    setSelectedCommitHash(hash);
    setConfirmRevertCommit(null);
    setErrorMessage(null);
    try {
      setNoteDiff(await fetchNoteDiff(currentDoc.relativePath, hash));
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "Failed to load note diff");
    }
  };

  const handleConfirmRevert = async (hash: string) => {
    if (!currentDoc || revertingNote) {
      return;
    }
    setRevertingNote(true);
    setErrorMessage(null);
    try {
      const reverted = await revertLivingNote(currentDoc.relativePath, hash);
      const revertedImages = reverted.images ?? [];
      setNoteCommits(reverted.commits);
      setConfirmRevertCommit(null);
      setSelectedCommitHash(reverted.commitHash);
      setBody(reverted.content);
      setSavedBody(reverted.content);
      setImages(revertedImages);
      setSavedImageNames(revertedImages.map((img) => img.name));
      setCommitHash(reverted.commitHash);
      setNoteDiff(await fetchNoteDiff(currentDoc.relativePath, reverted.commitHash));
      setStatusMessage(`Reverted to snapshot ${hash.slice(0, 7)}.`);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "Failed to revert snapshot");
    } finally {
      setRevertingNote(false);
    }
  };

  const handleDownload = () => {
    if (isPreviewFile && currentDoc) {
      triggerDownload(rawDocumentUrl(currentDoc.id), currentDoc.filename);
      return;
    }
    const base = slugifyTitle(title.trim() || currentDoc?.title || "note");
    const filename = currentDoc?.filename?.toLowerCase().endsWith(".md")
      ? currentDoc.filename
      : `${base}.md`;
    downloadMarkdownText(filename, body);
  };

  const handleArchivePreviewFile = async () => {
    if (!currentDoc || busyAction) {
      return;
    }
    setBusyAction(true);
    setErrorMessage(null);
    try {
      const nextArchived = !currentDoc.archivedAt;
      await setDocumentArchived(currentDoc.id, nextArchived);
      onSaved(nextArchived ? `Archived "${currentDoc.title}".` : `Restored "${currentDoc.title}".`);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "Failed to update archive status");
    } finally {
      setBusyAction(false);
    }
  };

  const handleDeletePreviewFile = async () => {
    if (!currentDoc || busyAction) {
      return;
    }
    setBusyAction(true);
    setErrorMessage(null);
    try {
      await deleteOriginalDocumentById(currentDoc.id);
      onSaved(`Deleted "${currentDoc.title}".`);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "Failed to delete document");
    } finally {
      setBusyAction(false);
    }
  };

  const retryDriveUpload = async (jobId: string) => {
    setRetryingDriveJobId(jobId);
    setErrorMessage(null);
    try {
      const updatedJob = await retryVerificationDriveUpload(jobId);
      setVerifications((prev) => prev.map((item) => (item.id === updatedJob.id ? updatedJob : item)));
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : "Couldn't retry Google Drive upload"
      );
    } finally {
      setRetryingDriveJobId(null);
    }
  };

  const requestBack = () => {
    if (isDirty) {
      setConfirmBackDiscard(true);
      return;
    }
    onBack();
  };

  const modelOptions = useMemo(() => {
    const options = modelsByAgent[fields.agent ?? defaultAgentId] ?? [];
    const current = fields.model;
    return current && !options.some((option) => option.value === current)
      ? [...options, { value: current, name: current }]
      : options;
  }, [modelsByAgent, fields.agent, defaultAgentId, fields.model]);

  const taskSkill = parseLeadingSlashCommand(body)?.name ?? "";
  const skillOptions = useMemo(() => {
    const agent = fields.agent ?? defaultAgentId;
    const names = skills
      .filter(
        (skill) => skill.enabled && (skill.providers.includes("*") || skill.providers.includes(agent))
      )
      .map((skill) => skill.name)
      .sort((a, b) => a.localeCompare(b));
    return taskSkill && !names.includes(taskSkill) ? [...names, taskSkill] : names;
  }, [skills, fields.agent, defaultAgentId, taskSkill]);

  const suggestedAutonomy = isTaskMode
    ? suggestTaskAutonomy({ repo: fields.repo, context: splitList(contextText) }, body)
    : "ask";

  const advancedSummary = [
    taskSkill ? `/${taskSkill}` : null,
    fields.verify !== "none" ? `verify: ${fields.verify}` : null,
    fields.autonomy !== "ask" ? fields.autonomy.replace("_", " ") : null,
    fields.branch ? fields.branch : null,
    splitList(labelsText).length > 0 ? `${splitList(labelsText).length} labels` : null
  ]
    .filter(Boolean)
    .join(" · ");

  const selectClass =
    "min-h-9 w-full rounded-lg border border-zinc-700 bg-zinc-950 px-2 text-xs text-zinc-100 focus:border-sky-500 focus:outline-none";
  const inputClass =
    "min-h-9 w-full rounded-lg border border-zinc-700 bg-zinc-950 px-2.5 text-base text-zinc-100 placeholder:text-zinc-500 focus:border-sky-500 focus:outline-none sm:text-xs";

  const latestSessionId = useMemo(
    () => taskRuns.find((run) => Boolean(run.sessionId))?.sessionId ?? null,
    [taskRuns]
  );

  if (loading) {
    return (
      <div className="flex min-h-0 flex-1 flex-col gap-3 rounded-xl border border-zinc-800 bg-zinc-950/70 p-4 animate-[panel-view-in_160ms_cubic-bezier(0.16,1,0.3,1)]">
        <div className="flex items-center gap-2">
          <IconButton label="Back to list" tooltip="Back to list" onClick={onBack}>
            <ArrowLeftIcon />
          </IconButton>
          <span className="text-xs text-zinc-400">Loading…</span>
        </div>
        <div className="h-9 w-2/3 rounded-lg bg-zinc-900 motion-safe:animate-pulse" />
        <div className="min-h-48 flex-1 rounded-lg bg-zinc-900/70 motion-safe:animate-pulse" />
      </div>
    );
  }

  if (loadError) {
    return (
      <div className="flex min-h-0 flex-1 flex-col gap-3 rounded-xl border border-zinc-800 bg-zinc-950/70 p-4 animate-[panel-view-in_160ms_cubic-bezier(0.16,1,0.3,1)]">
        <div className="flex items-center gap-2">
          <IconButton label="Back to list" tooltip="Back to list" onClick={onBack}>
            <ArrowLeftIcon />
          </IconButton>
          <span className="text-xs font-medium text-zinc-200">Unable to open item</span>
        </div>
        <div role="alert" className="rounded-xl border border-rose-500/40 bg-rose-950/40 px-3 py-2 text-xs text-rose-200">
          {loadError}
        </div>
      </div>
    );
  }

  // ---- Non-Markdown file preview ------------------------------------------------------------
  if (isPreviewFile && currentDoc) {
    const isImage = currentDoc.mimeType.startsWith("image/");
    return (
      <div className="flex min-h-0 flex-1 flex-col gap-3 rounded-xl border border-zinc-800 bg-zinc-950/70 p-3 sm:p-4 animate-[panel-view-in_160ms_cubic-bezier(0.16,1,0.3,1)]">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 pb-2.5">
          <div className="flex min-w-0 items-center gap-2">
            <IconButton label="Back to list" tooltip="Back to list" onClick={onBack}>
              <ArrowLeftIcon />
            </IconButton>
            <div className="min-w-0">
              <div className="truncate text-sm font-medium text-zinc-100">{currentDoc.title}</div>
              <div className="truncate font-mono text-[11px] text-zinc-400">
                {currentDoc.relativePath} · {formatBytes(currentDoc.sizeBytes)}
              </div>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <IconButton
              label={hasActiveSession ? "Attach to Chat" : "Attach to Draft"}
              tooltip={hasActiveSession ? "Attach to Chat" : "Attach to Draft"}
              onClick={() =>
                onAttachToChat({
                  zone: "uploaded_documents",
                  path: currentDoc.relativePath,
                  kind: "file"
                })
              }
            >
              <PaperclipIcon />
            </IconButton>
            <IconButton label="Download" tooltip="Download file" onClick={handleDownload}>
              <DownloadIcon />
            </IconButton>
            <IconButton
              label={currentDoc.archivedAt ? "Unarchive" : "Archive"}
              tooltip={currentDoc.archivedAt ? "Unarchive" : "Archive"}
              disabled={busyAction}
              onClick={() => void handleArchivePreviewFile()}
            >
              <ArchiveIcon />
            </IconButton>
            {confirmDeleteFile ? (
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={busyAction}
                  onClick={() => void handleDeletePreviewFile()}
                  className="min-h-8 rounded-lg bg-rose-600 px-2.5 text-xs font-semibold text-white hover:bg-rose-500"
                >
                  {busyAction ? "Deleting…" : "Confirm Delete"}
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmDeleteFile(false)}
                  className="min-h-8 rounded-lg border border-zinc-700 px-2 text-xs text-zinc-300"
                >
                  Cancel
                </button>
              </div>
            ) : (
              <IconButton
                label="Delete"
                tooltip="Delete file"
                tone="danger"
                onClick={() => setConfirmDeleteFile(true)}
              >
                <TrashIcon />
              </IconButton>
            )}
          </div>
        </div>

        {errorMessage && (
          <div role="alert" className="rounded-xl border border-rose-500/40 bg-rose-950/40 px-3 py-2 text-xs text-rose-200">
            {errorMessage}
          </div>
        )}

        <div className="min-h-0 flex-1 overflow-y-auto rounded-xl border border-zinc-800/80 bg-[#121215] p-3">
          {isImage ? (
            <div className="flex h-full items-center justify-center">
              <img
                src={rawDocumentUrl(currentDoc.id)}
                alt={currentDoc.title}
                className="max-h-full max-w-full rounded-lg border border-zinc-800 object-contain"
              />
            </div>
          ) : filePreview?.isBinary ? (
            <div className="flex h-full flex-col items-center justify-center gap-2 text-center text-xs text-zinc-400">
              <p>Binary file ({currentDoc.mimeType} · {formatBytes(currentDoc.sizeBytes)}).</p>
              <button
                type="button"
                onClick={handleDownload}
                className="min-h-9 rounded-lg border border-zinc-700 bg-zinc-900 px-3 text-xs text-zinc-100 hover:border-zinc-500"
              >
                Download file
              </button>
            </div>
          ) : filePreview && filePreview.previewText.length > 0 ? (
            <pre className="whitespace-pre-wrap break-words font-mono text-xs leading-relaxed text-zinc-200">
              {filePreview.previewText}
            </pre>
          ) : (
            <p className="py-8 text-center text-xs text-zinc-400">No extracted text available.</p>
          )}
        </div>
      </div>
    );
  }

  // ---- Note & Task Editor / Read-only Locked Task Viewer -------------------------------------
  return (
    <form
      aria-label={isLocked ? "Task details" : isTaskMode ? "Task editor" : "Note editor"}
      onSubmit={(event) => {
        event.preventDefault();
        void handleSubmit();
      }}
      className="flex min-h-0 flex-1 flex-col gap-2.5 rounded-xl border border-zinc-800 bg-zinc-950/70 p-3 sm:p-4 animate-[panel-view-in_160ms_cubic-bezier(0.16,1,0.3,1)]"
    >
      {/* Compact Editor Control Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 pb-2.5">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <IconButton label="Back to list" tooltip="Back to list" onClick={requestBack}>
            <ArrowLeftIcon />
          </IconButton>

          {isEditTask ? (
            <TaskStateChip state={taskState} />
          ) : (
            <span className="rounded-full border border-sky-500/35 bg-sky-500/15 px-2.5 py-0.5 text-[11px] font-medium text-sky-200">
              {isDuplicate ? "Duplicate Task" : isTaskMode ? "Agent Task" : isCreate ? "New Note" : "Note"}
            </span>
          )}

          {isLocked && (
            <span className="inline-flex items-center gap-1 rounded-full border border-zinc-700 bg-zinc-900 px-2 py-0.5 text-[11px] text-zinc-300">
              <LockIcon className="h-3 w-3" />
              Read-only
            </span>
          )}

          {currentDoc && !isDuplicate && (
            <span
              title={currentDoc.relativePath}
              className="hidden max-w-44 truncate font-mono text-[11px] text-zinc-500 md:inline"
            >
              {currentDoc.relativePath}
              {commitHash ? ` · ${commitHash.slice(0, 7)}` : ""}
            </span>
          )}

          {isDirty && (
            <span className="rounded-full border border-amber-500/40 bg-amber-500/15 px-2 py-0.5 text-[10px] font-medium text-amber-200">
              Unsaved changes
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <div
            className="inline-flex rounded-lg border border-zinc-700 bg-zinc-900 p-0.5"
            role="group"
            aria-label="Editor mode"
          >
            <button
              type="button"
              aria-pressed={tab === "write"}
              onClick={() => setTab("write")}
              className={`min-h-8 rounded px-2.5 text-[11px] font-medium transition sm:min-h-7 ${
                tab === "write" ? "bg-zinc-800 text-zinc-100" : "text-zinc-400 hover:text-zinc-200"
              }`}
            >
              {isLocked ? "Raw" : "Write"}
            </button>
            <button
              type="button"
              aria-pressed={tab === "rendered"}
              onClick={() => setTab("rendered")}
              className={`min-h-8 rounded px-2.5 text-[11px] font-medium transition sm:min-h-7 ${
                tab === "rendered" ? "bg-zinc-800 text-zinc-100" : "text-zinc-400 hover:text-zinc-200"
              }`}
            >
              Preview
            </button>
          </div>

          {!isLocked && !isEditTask && !isDuplicate && (
            <label className="inline-flex min-h-8 cursor-pointer items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 text-[11px] text-zinc-200 transition hover:border-zinc-500 sm:min-h-7">
              <input
                type="checkbox"
                checked={isTaskMode}
                onChange={(e) => handleToggleTaskMode(e.target.checked)}
                className="h-3.5 w-3.5 accent-sky-400"
              />
              Agent task
            </label>
          )}

          {isExistingNote && currentDoc && (
            <IconButton
              label="History"
              tooltip="Snapshot history"
              size="sm"
              active={tab === "history"}
              onClick={() => {
                if (tab === "history") {
                  setTab("write");
                } else {
                  setTab("history");
                  void loadNoteHistory(currentDoc.relativePath);
                }
              }}
            >
              <ClockIcon />
            </IconButton>
          )}

          <IconButton
            label="Download"
            tooltip="Download Markdown"
            size="sm"
            onClick={handleDownload}
          >
            <DownloadIcon />
          </IconButton>

          {!isLocked && (
            <>
              <button
                type="button"
                onClick={() => imageInputRef.current?.click()}
                disabled={images.length + uploadingImages >= MAX_LIBRARY_IMAGES}
                title={
                  images.length + uploadingImages >= MAX_LIBRARY_IMAGES
                    ? `Maximum ${MAX_LIBRARY_IMAGES} images reached`
                    : "Attach image (paste, drop, or pick file)"
                }
                className="inline-flex min-h-8 items-center gap-1 rounded-lg border border-zinc-700 bg-zinc-900 px-2 text-[11px] text-zinc-200 transition hover:border-zinc-500 disabled:opacity-50 sm:min-h-7"
              >
                <ImageIcon className="h-3.5 w-3.5" />
                Add image
              </button>
              <input
                ref={imageInputRef}
                type="file"
                accept="image/*"
                multiple
                hidden
                aria-label={isTaskMode ? "Add images to task" : "Add images to note"}
                onChange={(e) => {
                  void addImages(Array.from(e.target.files ?? []));
                  e.target.value = "";
                }}
              />
            </>
          )}

          {currentDoc && !isDuplicate && (
            <IconButton
              label={hasActiveSession ? "Attach to Chat" : "Attach to Draft"}
              tooltip={hasActiveSession ? "Attach to Chat" : "Attach to Draft"}
              size="sm"
              onClick={() =>
                onAttachToChat({
                  zone: "uploaded_documents",
                  path: currentDoc.relativePath,
                  kind: "file"
                })
              }
            >
              <PaperclipIcon />
            </IconButton>
          )}

          {isLocked ? (
            <div className="flex items-center gap-1.5">
              {["queued", "running", "blocked", "retrying", "waiting_quota"].includes(taskState) && (
                <button
                  type="button"
                  disabled={busyAction}
                  onClick={() => void handleStopLockedTask()}
                  className="inline-flex min-h-8 items-center gap-1.5 rounded-lg border border-rose-500/40 bg-rose-500/15 px-2.5 text-xs font-medium text-rose-200 hover:bg-rose-500/25 disabled:opacity-50 sm:min-h-7"
                >
                  <SquareIcon className="h-3.5 w-3.5" />
                  Stop
                </button>
              )}
              {latestSessionId && onOpenSession && (
                <button
                  type="button"
                  onClick={() => onOpenSession(latestSessionId)}
                  className="inline-flex min-h-8 items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 text-xs font-medium text-zinc-200 hover:border-zinc-500 sm:min-h-7"
                >
                  <ExternalLinkIcon className="h-3.5 w-3.5" />
                  Open session
                </button>
              )}
              {currentDoc && taskId && onDuplicateTask && (
                <button
                  type="button"
                  onClick={() => onDuplicateTask(currentDoc, taskId)}
                  className="inline-flex min-h-8 items-center gap-1.5 rounded-lg bg-sky-500 px-3 text-xs font-semibold text-zinc-950 hover:bg-sky-400 sm:min-h-7"
                >
                  <CopyIcon className="h-3.5 w-3.5" />
                  Duplicate
                </button>
              )}
            </div>
          ) : (
            <button
              type="submit"
              disabled={saving}
              className="min-h-8 rounded-lg bg-sky-500 px-3 text-xs font-semibold text-zinc-950 transition hover:bg-sky-400 focus-visible:ring-2 focus-visible:ring-sky-400 disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-7"
            >
              {saving
                ? "Saving…"
                : isTaskMode && autoRun
                  ? isEditTask
                    ? "Save & Run"
                    : "Create & Run"
                  : isCreate || isDuplicate
                    ? "Create"
                    : "Save"}
            </button>
          )}
        </div>
      </div>

      {/* Inline unsaved-edits confirmation */}
      {confirmBackDiscard && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/40 bg-amber-950/30 px-3 py-2 text-xs text-amber-200"
        >
          <span>You have unsaved changes. Discard them and return to the list?</span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                onDirtyChange?.(false);
                onBack();
              }}
              className="min-h-8 rounded-lg bg-amber-500 px-3 text-xs font-semibold text-zinc-950 hover:bg-amber-400"
            >
              Discard Edits
            </button>
            <button
              type="button"
              onClick={() => setConfirmBackDiscard(false)}
              className="min-h-8 rounded-lg border border-zinc-700 px-2.5 text-xs text-zinc-200 hover:border-zinc-500"
            >
              Keep Editing
            </button>
          </div>
        </div>
      )}

      {isLocked && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-zinc-700/80 bg-zinc-900/70 px-3 py-2 text-xs text-zinc-300">
          <span className="flex items-center gap-2">
            <LockIcon className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
            {taskState === "done"
              ? "Completed tasks are locked from further edits. Duplicate this task to iterate."
              : "Active tasks are locked while running. Stop the task to edit, or duplicate it."}
          </span>
        </div>
      )}

      {errorMessage && (
        <div role="alert" className="rounded-xl border border-rose-500/40 bg-rose-950/40 px-3 py-2 text-xs text-rose-200">
          {errorMessage}
        </div>
      )}

      {statusMessage && (
        <div role="status" className="rounded-xl border border-emerald-500/35 bg-emerald-950/35 px-3 py-2 text-xs text-emerald-200">
          {statusMessage}
        </div>
      )}

      {lastError && taskState === "failed" && (
        <p role="alert" className="rounded-lg border border-rose-500/30 bg-rose-500/5 px-3 py-1.5 text-xs text-rose-200">
          <span className="font-semibold">Last run failed:</span> {lastError}
        </p>
      )}
      {lastError && (taskState === "retrying" || taskState === "waiting_quota") && (
        <p role="status" className="rounded-lg border border-amber-500/30 bg-amber-500/5 px-3 py-1.5 text-xs text-amber-200">
          {lastError}
        </p>
      )}

      {/* History Tab (existing .md living notes only) */}
      {tab === "history" && isExistingNote && currentDoc ? (
        <div className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto">
          <div className="flex max-h-40 flex-col gap-1 overflow-y-auto">
            {noteCommits.length === 0 ? (
              <p className="py-4 text-center text-xs text-zinc-400">
                No Git snapshots recorded yet.
              </p>
            ) : (
              noteCommits.map((commit) => {
                const active = commit.hash === selectedCommitHash;
                return (
                  <div
                    key={commit.hash}
                    className={`flex items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-xs ${
                      active
                        ? "border-sky-500/50 bg-sky-500/15 text-sky-100"
                        : "border-zinc-800 bg-zinc-900/60 text-zinc-300"
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => void handleSelectCommitForDiff(commit.hash)}
                      className="flex min-h-8 min-w-0 flex-1 items-center gap-2 text-left focus-visible:ring-2 focus-visible:ring-sky-400"
                    >
                      <span className="shrink-0 font-mono text-[11px] text-sky-300">
                        {commit.shortHash}
                      </span>
                      <span className="min-w-0 flex-1 truncate">{commit.message}</span>
                      {commit.date && (
                        <span className="shrink-0 font-mono text-[10px] text-zinc-400 tabular-nums">
                          {formatRelativeTimeShort(commit.date)}
                        </span>
                      )}
                    </button>
                    {confirmRevertCommit === commit.hash ? (
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          disabled={revertingNote}
                          onClick={() => void handleConfirmRevert(commit.hash)}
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
      ) : (
        <div className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto pr-0.5">
          {/* Title */}
          {isLocked ? (
            <h3 className="text-base font-semibold text-zinc-100">{title}</h3>
          ) : (
            <input
              ref={titleInputRef}
              type="text"
              aria-label="Title"
              placeholder={isTaskMode ? "What should the agent do?" : "Note title…"}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              className="min-h-10 w-full rounded-lg border border-zinc-700 bg-zinc-900 px-3 text-base font-medium text-zinc-100 placeholder:text-zinc-500 focus:border-sky-500 focus:outline-none sm:text-sm"
            />
          )}

          {/* Task configuration strip */}
          {isTaskMode &&
            (isLocked ? (
              <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                <span className="rounded-md border border-zinc-800 bg-zinc-900 px-2 py-0.5 font-mono text-zinc-300">
                  {fields.repo ?? "no repo"}
                </span>
                <span className="rounded-md border border-zinc-800 bg-zinc-900 px-2 py-0.5 font-mono text-zinc-300">
                  {providers.find((p) => p.id === fields.agent)?.displayName ?? "Default agent"}
                  {fields.model ? ` · ${fields.model}` : ""}
                </span>
                {fields.branch && (
                  <span className="rounded-md border border-zinc-800 bg-zinc-900 px-2 py-0.5 font-mono text-zinc-400">
                    {fields.branch}
                  </span>
                )}
                {fields.verify !== "none" && (
                  <span className="rounded-md border border-zinc-800 bg-zinc-900 px-2 py-0.5 text-zinc-300">
                    verify: {fields.verify}
                  </span>
                )}
                {fields.labels.map((label) => (
                  <span
                    key={label}
                    className="rounded-md border border-zinc-700 bg-zinc-950 px-2 py-0.5 text-zinc-300"
                  >
                    {label}
                  </span>
                ))}
              </div>
            ) : (
              <div className="flex flex-col gap-2 rounded-xl border border-zinc-800 bg-zinc-900/50 p-2.5 text-xs">
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)_minmax(0,1fr)_auto]">
                  <label className="flex flex-col gap-1 text-[11px] text-zinc-400">
                    Repository
                    <select
                      aria-label="Task repository"
                      value={fields.repo ?? ""}
                      onChange={(e) => updateField("repo", e.target.value || null)}
                      className={selectClass}
                    >
                      <option value="">Choose a repository</option>
                      {repos.map((repo) => (
                        <option key={repo.name} value={repo.name}>
                          {repo.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="flex flex-col gap-1 text-[11px] text-zinc-400">
                    Agent
                    <select
                      aria-label="Task agent"
                      value={fields.agent ?? ""}
                      onChange={(e) => {
                        const agent = e.target.value || null;
                        const choices = modelsByAgent[agent ?? defaultAgentId] ?? [];
                        setFields((prev) => ({
                          ...prev,
                          agent,
                          model:
                            prev.model && choices.some((choice) => choice.value === prev.model)
                              ? prev.model
                              : null
                        }));
                        setFieldsDirty(true);
                      }}
                      className={selectClass}
                    >
                      <option value="">
                        Default agent
                        {defaultAgentId
                          ? ` (${(providers.find((p) => p.id === defaultAgentId)?.displayName ?? defaultAgentId).replace(/\s*\(.*\)$/, "")})`
                          : ""}
                      </option>
                      {providers.map((provider) => (
                        <option key={provider.id} value={provider.id}>
                          {provider.displayName}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="flex flex-col gap-1 text-[11px] text-zinc-400">
                    Model
                    {modelOptions.length > 0 ? (
                      <select
                        aria-label="Task model"
                        value={selectValue(fields.model)}
                        onChange={(e) => updateField("model", e.target.value || null)}
                        className={selectClass}
                      >
                        <option value="">{defaultChoiceLabel(modelOptions, "Agent default")}</option>
                        {groupModelChoices(withoutAgentDefault(modelOptions)).map((group) => (
                          <optgroup key={group.label} label={group.label}>
                            {group.choices.map((option) => (
                              <option key={option.value} value={option.value}>
                                {option.name}
                              </option>
                            ))}
                          </optgroup>
                        ))}
                      </select>
                    ) : (
                      <input
                        aria-label="Task model"
                        value={fields.model ?? ""}
                        onChange={(e) => updateField("model", e.target.value.trim() || null)}
                        placeholder="Agent default"
                        className={inputClass}
                      />
                    )}
                  </label>
                  <div className="flex flex-col justify-end">
                    <label className="inline-flex min-h-9 cursor-pointer items-center gap-2 rounded-lg border border-zinc-700 bg-zinc-950 px-2.5 text-xs text-zinc-200 hover:border-zinc-500">
                      <input
                        type="checkbox"
                        checked={autoRun}
                        onChange={(e) => {
                          setAutoRun(e.target.checked);
                          setFieldsDirty(true);
                        }}
                        className="h-4 w-4 accent-sky-400"
                      />
                      Run automatically
                    </label>
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2">
                  <button
                    type="button"
                    aria-expanded={showMoreOptions}
                    onClick={() => setShowMoreOptions((prev) => !prev)}
                    className="inline-flex items-center gap-1 text-[11px] text-zinc-400 hover:text-zinc-200"
                  >
                    {showMoreOptions ? (
                      <ChevronUpIcon className="h-3.5 w-3.5" />
                    ) : (
                      <ChevronDownIcon className="h-3.5 w-3.5" />
                    )}
                    <span>Task options</span>
                    {!showMoreOptions && advancedSummary && (
                      <span className="ml-1 font-mono text-[10px] text-zinc-500">
                        · {advancedSummary}
                      </span>
                    )}
                  </button>
                </div>

                {showMoreOptions && (
                  <div className="grid grid-cols-1 gap-2 border-t border-zinc-800/80 pt-2 sm:grid-cols-3">
                    <label className="flex flex-col gap-1 text-[11px] text-zinc-400">
                      Branch (optional)
                      <input
                        aria-label="Task branch"
                        value={fields.branch ?? ""}
                        onChange={(e) => updateField("branch", e.target.value.trim() || null)}
                        placeholder="task/<name>"
                        className={inputClass}
                      />
                    </label>
                    <label className="flex flex-col gap-1 text-[11px] text-zinc-400">
                      Run with skill
                      <select
                        aria-label="Task skill"
                        value={taskSkill}
                        onChange={(e) => {
                          setBody((prev) => setLeadingSlashCommand(prev, e.target.value || null));
                          setFieldsDirty(true);
                        }}
                        className={selectClass}
                      >
                        <option value="">No skill</option>
                        {skillOptions.map((name) => (
                          <option key={name} value={name}>
                            /{name}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="flex flex-col gap-1 text-[11px] text-zinc-400">
                      Verify when done
                      <select
                        aria-label="Task verification"
                        value={fields.verify}
                        onChange={(e) => updateField("verify", e.target.value as TaskVerify)}
                        className={selectClass}
                      >
                        <option value="none">No verification</option>
                        <option value="screenshots">Tests + screenshots</option>
                        <option value="video">Tests + screenshots + video</option>
                      </select>
                    </label>
                    <label className="flex flex-col gap-1 text-[11px] text-zinc-400">
                      Approvals while away
                      <select
                        aria-label="Task autonomy"
                        value={fields.autonomy}
                        onChange={(e) => updateField("autonomy", e.target.value as TaskAutonomy)}
                        className={selectClass}
                      >
                        <option value="ask">Ask me (push notification)</option>
                        <option value="auto_edits">Auto-approve file edits</option>
                        <option value="full">Full auto</option>
                      </select>
                      {suggestedAutonomy !== fields.autonomy && fields.autonomy !== "full" && (
                        <button
                          type="button"
                          onClick={() => updateField("autonomy", suggestedAutonomy)}
                          className="w-fit text-left text-[10px] text-sky-300 hover:underline"
                        >
                          Suggested: {suggestedAutonomy === "auto_edits" ? "Auto-approve file edits" : "Ask me"}
                        </button>
                      )}
                    </label>
                    <label className="flex flex-col gap-1 text-[11px] text-zinc-400">
                      Labels (comma separated)
                      <input
                        aria-label="Task labels"
                        value={labelsText}
                        onChange={(e) => {
                          setLabelsText(e.target.value);
                          setFieldsDirty(true);
                        }}
                        placeholder="frontend, bug"
                        className={inputClass}
                      />
                    </label>
                    <label className="flex flex-col gap-1 text-[11px] text-zinc-400">
                      Read-only context
                      <input
                        aria-label="Task context"
                        value={contextText}
                        onChange={(e) => {
                          setContextText(e.target.value);
                          setFieldsDirty(true);
                        }}
                        placeholder="context/notes"
                        className={inputClass}
                      />
                    </label>
                  </div>
                )}
              </div>
            ))}

          {/* Pasted / attached images (notes and tasks) */}
          {(images.length > 0 || uploadingImages > 0) && (
            <div aria-label={isTaskMode ? "Task images" : "Note images"} className="flex flex-wrap gap-2">
              {images.map((image) => (
                <div
                  key={image.name}
                  className="relative flex items-center gap-2 rounded-xl border border-zinc-700/80 bg-zinc-900/90 p-1.5 pr-7 text-[11px]"
                >
                  <button
                    type="button"
                    aria-label={`Inspect image ${image.name}`}
                    onClick={() =>
                      setLightboxImage({
                        src: image.url,
                        title: image.name,
                        alt: `Attached image ${image.name}`
                      })
                    }
                    className="h-10 w-10 shrink-0 cursor-zoom-in overflow-hidden rounded-lg border border-zinc-800 bg-zinc-950 hover:border-sky-400/70"
                  >
                    <img src={image.url} alt={`Attached image ${image.name}`} className="h-full w-full object-cover" />
                  </button>
                  <div className="flex min-w-0 max-w-36 flex-col gap-0.5">
                    <span className="truncate font-medium text-zinc-200">{image.name}</span>
                    <div className="flex items-center gap-2">
                      {image.sizeBytes !== undefined && (
                        <span className="font-mono text-[10px] text-zinc-400">
                          {formatBytesCompact(image.sizeBytes)}
                        </span>
                      )}
                      {!isLocked && (
                        <button
                          type="button"
                          aria-label={`Insert ${image.name}`}
                          onClick={() => insertImageIntoBody(image)}
                          className="text-[10px] font-medium text-sky-400 hover:text-sky-300"
                        >
                          Insert
                        </button>
                      )}
                    </div>
                  </div>
                  {!isLocked && (
                    <button
                      type="button"
                      aria-label={`Remove ${image.name}`}
                      onClick={() => removeImage(image.name)}
                      className="absolute top-1 right-1 flex h-5 w-5 items-center justify-center rounded-full bg-zinc-800 text-zinc-300 hover:bg-zinc-700 hover:text-white"
                    >
                      <XIcon className="h-3 w-3" />
                    </button>
                  )}
                </div>
              ))}
              {uploadingImages > 0 && (
                <div className="flex items-center rounded-xl border border-dashed border-zinc-700 px-3 py-1.5 text-[10px] text-sky-300">
                  Uploading {uploadingImages}…
                </div>
              )}
            </div>
          )}
          {imageError && (
            <p role="status" className="text-[11px] text-amber-300">
              {imageError}
            </p>
          )}

          {!isTaskMode && brainMeta && (
            <details className="rounded-xl border border-sky-500/30 bg-sky-950/20 px-3 py-2 text-xs text-zinc-200">
              <summary className="cursor-pointer select-none font-medium text-sky-200">
                Brain metadata ({brainMeta.kind} · {brainMeta.status})
              </summary>
              <div className="mt-2 flex flex-wrap gap-1.5 text-[11px]">
                <span className="rounded border border-zinc-700 bg-zinc-900 px-2 py-0.5 font-mono">
                  id:{brainMeta.id}
                </span>
                {brainMeta.repos.map((r) => (
                  <span key={r} className="rounded border border-zinc-700 bg-zinc-900 px-2 py-0.5 font-mono">
                    repo:{r}
                  </span>
                ))}
                {brainMeta.tags.map((t) => (
                  <span key={t} className="rounded border border-zinc-800 bg-zinc-950 px-2 py-0.5 text-zinc-400">
                    #{t}
                  </span>
                ))}
                {brainMeta.derivedFrom.map((ref) => (
                  <span key={ref} className="rounded border border-sky-500/30 bg-sky-950/30 px-2 py-0.5 font-mono text-sky-200">
                    from:{ref}
                  </span>
                ))}
                {brainMeta.supersedes.map((oldId) => (
                  <span key={oldId} className="rounded border border-amber-500/30 bg-amber-950/30 px-2 py-0.5 font-mono text-amber-200">
                    supersedes:{oldId}
                  </span>
                ))}
              </div>
            </details>
          )}

          {/* Markdown Editor or Rendered Preview */}
          {tab === "write" && !isLocked ? (
            // Same CodeMirror editor as the workspace file editor: Tab indents (Ctrl-m toggles tab-focus),
            // Enter continues Markdown lists, Cmd/Ctrl-S saves.
            <Suspense
              fallback={
                <textarea
                  aria-label="Markdown editor"
                  value={body}
                  onChange={(e) => setBody(e.target.value)}
                  className="min-h-56 flex-1 rounded-xl border border-zinc-700 bg-[#0c0c0e] p-3 font-mono text-base text-zinc-100 sm:text-xs"
                />
              }
            >
              <LazyCodeMirrorViewer
                value={body}
                language="markdown"
                editable
                ariaLabel="Markdown editor"
                placeholder={
                  isTaskMode
                    ? "Describe the goal, requirements, and acceptance criteria in Markdown… (paste or drop images here)"
                    : "Write Markdown notes, backlog ideas, or specs… (paste or drop images here)"
                }
                lineWrapping
                showLineNumbers={false}
                editorRef={editorViewRef}
                onChange={setBody}
                onImageFiles={(files) => void addImages(files)}
                onSaveShortcut={() => void handleSubmit()}
                className="min-h-56 flex-1 !rounded-xl !border-zinc-700 focus-within:!border-sky-500 [&_.cm-editor]:!text-base sm:[&_.cm-editor]:!text-xs [&_.cm-content]:px-3"
              />
            </Suspense>
          ) : tab === "write" && isLocked ? (
            <pre className="min-h-48 flex-1 overflow-y-auto whitespace-pre-wrap break-words rounded-xl border border-zinc-800 bg-[#0c0c0e] p-3 font-mono text-xs leading-relaxed text-zinc-200">
              {body || "(empty)"}
            </pre>
          ) : (
            <div
              aria-label="Markdown preview"
              className="min-h-56 flex-1 overflow-y-auto rounded-xl border border-zinc-800 bg-zinc-900/60 p-3.5"
            >
              {body.trim() ? (
                <MarkdownContent content={resolvePreviewMarkdown(body, images, isTaskMode)} />
              ) : (
                <p className="text-xs text-zinc-500">Nothing to preview yet.</p>
              )}
            </div>
          )}

          {/* Optional snapshot message when saving an existing living note */}
          {!isTaskMode && isExistingNote && !isLocked && (
            <input
              type="text"
              aria-label="Snapshot commit message"
              placeholder="Snapshot message (optional)"
              value={commitMessage}
              onChange={(e) => setCommitMessage(e.target.value)}
              className="min-h-9 w-full rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 text-base text-zinc-100 placeholder:text-zinc-500 focus:border-sky-500 focus:outline-none sm:text-xs"
            />
          )}

          {!isTaskMode && brainMeta && brainRelated.length > 0 && (
            <section
              aria-label="Related Memory"
              className="flex flex-col gap-1.5 border-t border-zinc-800 pt-2.5 text-xs"
            >
              <h4 className="text-[11px] font-medium uppercase tracking-wider text-zinc-400">
                Related Memory ({brainRelated.length})
              </h4>
              <ul className="flex flex-wrap gap-1.5">
                {brainRelated.map((entry) => (
                  <li
                    key={`${entry.relation}:${entry.item.id}`}
                    className="rounded-lg border border-zinc-800 bg-zinc-900/70 px-2 py-1 text-[11px] text-zinc-300"
                  >
                    <span className="font-medium text-zinc-100">{entry.item.title}</span>{" "}
                    <span className="font-mono text-[10px] text-sky-300">({entry.relation})</span>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {/* Verification jobs (when editing/viewing a task with verification runs) */}
          {verifications.length > 0 && (
            <section aria-label="Verification" className="flex flex-col gap-2 border-t border-zinc-800 pt-2.5">
              <h4 className="text-[11px] font-medium uppercase tracking-wider text-zinc-400">
                Verification
              </h4>
              {verifications.slice(0, 3).map((job) => (
                <div
                  key={job.id}
                  className="flex flex-col gap-1.5 rounded-lg border border-zinc-800 bg-[#111113] p-2.5 text-[11px]"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span
                      className={
                        job.state === "passed"
                          ? "text-emerald-300"
                          : job.state === "queued" || job.state === "running"
                            ? "text-sky-300"
                            : "text-rose-300"
                      }
                    >
                      {job.state === "passed"
                        ? "Passed"
                        : job.state === "failed"
                          ? "Failed"
                          : job.state === "error"
                            ? "Couldn't run"
                            : job.state === "running"
                              ? "Running…"
                              : "Queued"}
                      {job.commitSha ? ` · ${job.commitSha.slice(0, 7)}` : ""}
                    </span>
                    <span className="font-mono text-zinc-500">
                      {new Date(job.createdAt).toLocaleString()}
                    </span>
                  </div>
                  {job.error && <p className="text-rose-300">{job.error}</p>}
                  {job.media.length > 0 && (
                    <div className="flex flex-wrap gap-1.5">
                      {job.media.map((media) =>
                        media.kind === "screenshot" ? (
                          <button
                            key={media.id}
                            type="button"
                            aria-label={`Inspect screenshot ${media.filename}`}
                            onClick={() =>
                              setLightboxVerifMedia({
                                kind: "image",
                                src: media.url,
                                title: media.filename,
                                driveUrl: media.driveUrl
                              })
                            }
                            className="cursor-zoom-in overflow-hidden rounded border border-zinc-800 bg-zinc-950 hover:border-sky-400/70"
                          >
                            <img
                              src={media.url}
                              alt={media.filename}
                              loading="lazy"
                              className="h-14 w-22 object-cover object-top"
                            />
                          </button>
                        ) : (
                          <button
                            key={media.id}
                            type="button"
                            aria-label={`Play recording ${media.filename}`}
                            onClick={() =>
                              setLightboxVerifMedia({
                                kind: "video",
                                src: media.url,
                                title: media.filename,
                                driveUrl: media.driveUrl
                              })
                            }
                            className="inline-flex h-14 items-center rounded border border-zinc-800 bg-zinc-950 px-2 text-sky-300 hover:border-sky-400/70"
                          >
                            ▶ {media.filename}
                          </button>
                        )
                      )}
                    </div>
                  )}
                  {(job.driveFolderUrl ||
                    job.driveStatus === "failed" ||
                    job.driveStatus === "partial") && (
                    <div className="flex items-center justify-between gap-2 border-t border-zinc-800/70 pt-1 text-[10px]">
                      {job.driveFolderUrl ? (
                        <a
                          href={job.driveFolderUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="text-sky-300 hover:underline"
                        >
                          Google Drive folder
                        </a>
                      ) : (
                        <span className="text-amber-300">
                          {job.driveError ?? "Google Drive upload failed"}
                        </span>
                      )}
                      {(job.driveStatus === "failed" || job.driveStatus === "partial") && (
                        <button
                          type="button"
                          disabled={retryingDriveJobId === job.id}
                          onClick={() => void retryDriveUpload(job.id)}
                          className="rounded border border-zinc-700 px-2 py-0.5 text-zinc-200 hover:bg-zinc-800 disabled:opacity-50"
                        >
                          {retryingDriveJobId === job.id ? "Retrying…" : "Retry Drive upload"}
                        </button>
                      )}
                    </div>
                  )}
                </div>
              ))}
            </section>
          )}

          {/* Run history */}
          {taskRuns.length > 0 && (
            <section aria-label="Run history" className="flex flex-col gap-1.5 border-t border-zinc-800 pt-2.5">
              <h4 className="text-[11px] font-medium uppercase tracking-wider text-zinc-400">
                Run history
              </h4>
              {taskRuns.map((run) => (
                <div
                  key={run.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-zinc-800 bg-[#111113] px-2.5 py-1.5 text-[11px]"
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <span className="font-mono text-zinc-500">#{run.attempt}</span>
                    <TaskStateChip state={run.state} />
                    <span className="min-w-0 truncate text-zinc-300">
                      {run.summary ?? run.error ?? new Date(run.startedAt).toLocaleString()}
                    </span>
                  </span>
                  {run.sessionId && onOpenSession && (
                    <button
                      type="button"
                      onClick={() => onOpenSession(run.sessionId!)}
                      className="shrink-0 text-sky-300 hover:underline"
                    >
                      Open session
                    </button>
                  )}
                </div>
              ))}
            </section>
          )}
        </div>
      )}

      {lightboxImage && (
        <Suspense fallback={null}>
          <LazyMediaLightbox
            open
            onClose={() => setLightboxImage(null)}
            title={lightboxImage.title}
            ariaLabel={`Image preview: ${lightboxImage.title}`}
            media={{ kind: "image", src: lightboxImage.src, alt: lightboxImage.alt }}
            onDownload={() => triggerDownload(lightboxImage.src, lightboxImage.title)}
            downloadLabel="Download image"
          />
        </Suspense>
      )}

      {lightboxVerifMedia && (
        <Suspense fallback={null}>
          <LazyVerificationMediaLightbox
            open
            onClose={() => setLightboxVerifMedia(null)}
            title={lightboxVerifMedia.title}
            driveUrl={lightboxVerifMedia.driveUrl}
            media={
              lightboxVerifMedia.kind === "video"
                ? { kind: "video", src: lightboxVerifMedia.src, filename: lightboxVerifMedia.title }
                : { kind: "image", src: lightboxVerifMedia.src, alt: lightboxVerifMedia.title }
            }
            onDownload={() => triggerDownload(lightboxVerifMedia.src, lightboxVerifMedia.title)}
          />
        </Suspense>
      )}
    </form>
  );
}
