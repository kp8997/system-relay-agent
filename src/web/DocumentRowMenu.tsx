import {
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState
} from "react";
import { createPortal } from "react-dom";
import { type DocumentSearchItem, isTaskLocked } from "../shared/chat.js";
import {
  ArchiveIcon,
  BrainIcon,
  ClockIcon,
  CopyIcon,
  DownloadIcon,
  ExternalLinkIcon,
  EyeIcon,
  MoreVerticalIcon,
  PaperclipIcon,
  PencilIcon,
  PlayIcon,
  SquareIcon,
  TrashIcon
} from "./icons.js";
import { useEscapeLayer } from "./keyboardLayers.js";

export interface DocumentRowMenuProps {
  doc: DocumentSearchItem;
  hasActiveSession: boolean;
  busy?: boolean;
  onExecuteTask: () => void;
  onStopTask: () => void;
  onOpenSession?: (sessionId: string) => void;
  onOpenEdit: () => void;
  onPromoteNoteToTask: () => void;
  onOpenHistory: () => void;
  onDuplicateTask: () => void;
  onAttachToChat: () => void;
  onDistillToBrain?: () => void;
  /** Plan 48 D5: include this library note in the Brain, or stop including it. */
  onToggleInBrain?: () => void;
  onSupersedeBrainNote?: () => void;
  onDownload: () => void;
  onToggleArchive: () => void;
  onRequestDelete: () => void;
}

interface MenuEntry {
  id: string;
  label: string;
  icon: ReactNode;
  tone?: "default" | "accent" | "danger";
  disabled?: boolean;
  title?: string;
  dividerBefore?: boolean;
  onSelect: () => void;
}

function isMarkdownDoc(doc: { extension?: string; relativePath: string }): boolean {
  return (doc.extension ?? "").toLowerCase() === ".md" || doc.relativePath.toLowerCase().endsWith(".md");
}

/**
 * Portaled per-row action menu (`⋮`) for Document Library rows.
 * Renders via `createPortal` into `document.body` so scrollable list containers never clip it.
 */
export function DocumentRowMenu({
  doc,
  hasActiveSession,
  busy = false,
  onExecuteTask,
  onStopTask,
  onOpenSession,
  onOpenEdit,
  onPromoteNoteToTask,
  onOpenHistory,
  onDuplicateTask,
  onAttachToChat,
  onDistillToBrain,
  onToggleInBrain,
  onSupersedeBrainNote,
  onDownload,
  onToggleArchive,
  onRequestDelete
}: DocumentRowMenuProps) {
  const menuId = useId();
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [open, setOpen] = useState(false);
  const [coords, setCoords] = useState<{ left: number; top?: number; bottom?: number }>({
    left: 8,
    top: 8
  });

  const close = useCallback((restoreFocus = false) => {
    setOpen(false);
    if (restoreFocus) {
      triggerRef.current?.focus();
    }
  }, []);

  useEscapeLayer(open, () => close(true), 260);

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) {
      return;
    }
    const rect = trigger.getBoundingClientRect();
    const menuWidth = 196;
    const approxHeight = 296;
    const viewportW = window.innerWidth || 1024;
    const viewportH = window.innerHeight || 768;
    const left = Math.max(8, Math.min(rect.right - menuWidth, viewportW - menuWidth - 8));
    const spaceBelow = viewportH - rect.bottom;
    const openUpward = spaceBelow < approxHeight && rect.top > spaceBelow;
    setCoords(
      openUpward
        ? { left, bottom: Math.max(8, viewportH - rect.top + 4) }
        : { left, top: Math.min(rect.bottom + 4, Math.max(8, viewportH - 48)) }
    );
  }, []);

  useLayoutEffect(() => {
    if (!open) {
      return;
    }
    updatePosition();
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    return () => {
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
    };
  }, [open, updatePosition]);

  useEffect(() => {
    if (!open) {
      return;
    }
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (
        target &&
        !menuRef.current?.contains(target) &&
        !triggerRef.current?.contains(target)
      ) {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", handlePointerDown);
    return () => document.removeEventListener("mousedown", handlePointerDown);
  }, [open]);

  useEffect(() => {
    if (open) {
      menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]:not(:disabled)')?.focus();
    }
  }, [open]);

  const task = doc.task ?? null;
  const isArchived = Boolean(doc.archivedAt);
  const isMd = isMarkdownDoc(doc);
  const isRunningOrBlocked = task ? task.state === "running" || task.state === "blocked" : false;
  const isActiveTask = task
    ? ["queued", "running", "blocked", "retrying", "waiting_quota"].includes(task.state)
    : false;
  const lockedTask = task ? isTaskLocked(task.state) : false;

  const entries: MenuEntry[] = [];

  if (task) {
    if (isActiveTask) {
      entries.push({
        id: "stop",
        label: "Stop task",
        icon: <SquareIcon className="h-3.5 w-3.5" />,
        tone: "danger",
        disabled: busy,
        onSelect: onStopTask
      });
    } else if (!lockedTask) {
      entries.push({
        id: "execute",
        label: task.state === "failed" || task.state === "cancelled" ? "Retry task" : "Execute",
        icon: <PlayIcon className="h-3.5 w-3.5" />,
        tone: "accent",
        disabled: busy,
        onSelect: onExecuteTask
      });
    }

    if (task.latestSessionId && onOpenSession) {
      entries.push({
        id: "session",
        label: "Open session",
        icon: <ExternalLinkIcon className="h-3.5 w-3.5" />,
        onSelect: () => onOpenSession(task.latestSessionId!)
      });
    }

    entries.push({
      id: "edit",
      label: lockedTask ? "View" : "Edit",
      icon: lockedTask ? <EyeIcon className="h-3.5 w-3.5" /> : <PencilIcon className="h-3.5 w-3.5" />,
      onSelect: onOpenEdit
    });

    entries.push({
      id: "duplicate",
      label: "Duplicate",
      icon: <CopyIcon className="h-3.5 w-3.5" />,
      onSelect: onDuplicateTask
    });
  } else if (doc.zone === "notes" && isMd) {
    entries.push({
      id: "execute-as-task",
      label: "Execute as task",
      icon: <PlayIcon className="h-3.5 w-3.5" />,
      tone: "accent",
      onSelect: onPromoteNoteToTask
    });
    entries.push({
      id: "edit",
      label: "Edit",
      icon: <PencilIcon className="h-3.5 w-3.5" />,
      onSelect: onOpenEdit
    });
    entries.push({
      id: "history",
      label: "History",
      icon: <ClockIcon className="h-3.5 w-3.5" />,
      onSelect: onOpenHistory
    });
  } else {
    entries.push({
      id: "preview",
      label: "Preview",
      icon: <EyeIcon className="h-3.5 w-3.5" />,
      onSelect: onOpenEdit
    });
  }

  entries.push({
    id: "attach",
    label: hasActiveSession ? "Attach to Chat" : "Attach to Draft",
    icon: <PaperclipIcon className="h-3.5 w-3.5" />,
    onSelect: onAttachToChat
  });

  const isBrainDoc = Boolean(doc.isBrainNote || doc.relativePath.startsWith("notes/brain/"));
  if (!isBrainDoc && doc.zone === "notes" && onToggleInBrain) {
    entries.push({
      id: "toggle-in-brain",
      label: doc.inBrainAt ? "Remove from Brain" : "Add to Brain",
      icon: <BrainIcon className="h-3.5 w-3.5" />,
      tone: doc.inBrainAt ? "default" : "accent",
      disabled: busy,
      title: doc.inBrainAt
        ? "Stop using this note as Brain knowledge (the file stays in your library)"
        : "Use this note as Brain knowledge: Ask Brain and agents rank it first",
      onSelect: onToggleInBrain
    });
  }
  if (!isBrainDoc && onDistillToBrain) {
    entries.push({
      id: "distill-to-brain",
      label: "Distill to Brain",
      icon: <BrainIcon className="h-3.5 w-3.5" />,
      onSelect: onDistillToBrain
    });
  }
  if (isBrainDoc && doc.brainStatus !== "superseded" && onSupersedeBrainNote) {
    entries.push({
      id: "supersede-brain",
      label: "Supersede",
      icon: <BrainIcon className="h-3.5 w-3.5" />,
      onSelect: onSupersedeBrainNote
    });
  }

  entries.push({
    id: "download",
    label: "Download",
    icon: <DownloadIcon className="h-3.5 w-3.5" />,
    onSelect: onDownload
  });

  entries.push({
    id: "archive",
    label: isArchived ? "Unarchive" : "Archive",
    icon: <ArchiveIcon className="h-3.5 w-3.5" />,
    dividerBefore: true,
    disabled: busy || (!isArchived && isRunningOrBlocked),
    title: !isArchived && isRunningOrBlocked ? "Stop the task before archiving it" : undefined,
    onSelect: onToggleArchive
  });

  entries.push({
    id: "delete",
    label: "Delete",
    icon: <TrashIcon className="h-3.5 w-3.5" />,
    tone: "danger",
    disabled: busy || isRunningOrBlocked,
    title: isRunningOrBlocked ? "Stop the task before deleting it" : undefined,
    onSelect: onRequestDelete
  });

  const handleMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (
      event.key !== "ArrowDown" &&
      event.key !== "ArrowUp" &&
      event.key !== "Home" &&
      event.key !== "End"
    ) {
      return;
    }
    const items = Array.from(
      menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? []
    );
    if (items.length === 0) {
      return;
    }
    event.preventDefault();
    if (event.key === "Home") {
      items[0]?.focus();
      return;
    }
    if (event.key === "End") {
      items[items.length - 1]?.focus();
      return;
    }
    const idx = items.indexOf(document.activeElement as HTMLButtonElement);
    const nextIdx =
      event.key === "ArrowDown"
        ? (idx + 1 + items.length) % items.length
        : (idx - 1 + items.length) % items.length;
    items[nextIdx]?.focus();
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        aria-label={`Actions for ${doc.title}`}
        title={`Actions for ${doc.title}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? `${menuId}-menu` : undefined}
        onClick={(event) => {
          event.stopPropagation();
          setOpen((prev) => !prev);
        }}
        className="inline-flex min-h-9 min-w-9 items-center justify-center rounded-lg text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-100 focus-visible:ring-2 focus-visible:ring-sky-400 sm:min-h-8 sm:min-w-8"
      >
        <MoreVerticalIcon className="h-4 w-4" />
      </button>

      {open &&
        createPortal(
          <div
            id={`${menuId}-menu`}
            ref={menuRef}
            role="menu"
            aria-label={`Actions for ${doc.title}`}
            onKeyDown={handleMenuKeyDown}
            onClick={(event) => event.stopPropagation()}
            style={coords}
            className="fixed z-[70] flex w-48 flex-col rounded-xl border border-zinc-700/90 bg-zinc-900 p-1 text-xs shadow-2xl animate-[menu-pop-in_130ms_cubic-bezier(0.16,1,0.3,1)]"
          >
            {entries.map((entry) => {
              const toneClass =
                entry.tone === "danger"
                  ? "text-rose-300 hover:bg-rose-500/15 focus-visible:bg-rose-500/15"
                  : entry.tone === "accent"
                    ? "text-sky-200 hover:bg-sky-500/15 focus-visible:bg-sky-500/15"
                    : "text-zinc-200 hover:bg-zinc-800 focus-visible:bg-zinc-800";
              return (
                <div key={entry.id}>
                  {entry.dividerBefore && <div role="separator" className="my-1 border-t border-zinc-800" />}
                  <button
                    type="button"
                    role="menuitem"
                    disabled={entry.disabled}
                    title={entry.title}
                    onClick={() => {
                      close(false);
                      entry.onSelect();
                    }}
                    className={`flex min-h-9 w-full items-center gap-2 rounded-lg px-2.5 text-left transition focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-45 sm:min-h-8 ${toneClass}`}
                  >
                    {entry.icon}
                    <span className="truncate">{entry.label}</span>
                  </button>
                </div>
              );
            })}
          </div>,
          document.body
        )}
    </>
  );
}
