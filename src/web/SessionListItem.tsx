import { useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import type { SessionFootprint, SessionRecord, TaskState } from "../shared/chat.js";
import {
  MessageSquareIcon,
  MoreVerticalIcon,
  PencilIcon,
  PinIcon,
  TrashIcon,
  ZapIcon
} from "./icons.js";
import { useEscapeLayer } from "./keyboardLayers.js";

export interface SessionListItemProps {
  session: SessionRecord;
  isSelected: boolean;
  relativeLabel: string | null;
  timestamp: string;
  fullTimestamp: string;
  hasPendingAlert: boolean;
  hasUnreadResult: boolean;
  /** Set while a turn runs in this session: delete is blocked by the server then. */
  isBusy?: boolean;
  /** Auto sessions: state of the linked task. */
  taskState?: TaskState | null;
  onSelect: () => void;
  onRename: (title: string) => Promise<void>;
  onTogglePin: () => Promise<void>;
  onDelete: () => Promise<void>;
  loadFootprint: () => Promise<SessionFootprint>;
}

type Mode = "idle" | "menu" | "rename" | "confirm-delete";

const TASK_STATE_LABELS: Record<TaskState, string> = {
  draft: "Draft",
  queued: "Queued",
  running: "Running",
  blocked: "Blocked",
  retrying: "Retrying",
  waiting_quota: "Waiting for quota",
  done: "Done",
  failed: "Failed",
  cancelled: "Cancelled"
};

const TASK_STATE_DOT: Record<TaskState, string> = {
  draft: "bg-zinc-500",
  queued: "bg-sky-400",
  running: "bg-emerald-400 motion-safe:animate-pulse",
  blocked: "bg-amber-400 motion-safe:animate-pulse",
  retrying: "bg-amber-300",
  waiting_quota: "bg-violet-400",
  done: "bg-emerald-500",
  failed: "bg-rose-400",
  cancelled: "bg-zinc-600"
};

const TASK_STATE_TEXT: Record<TaskState, string> = {
  draft: "text-violet-300/65",
  queued: "text-sky-300",
  running: "text-emerald-300",
  blocked: "text-amber-300",
  retrying: "text-amber-200",
  waiting_quota: "text-violet-300",
  done: "text-violet-200/80",
  failed: "text-rose-300",
  cancelled: "text-violet-300/60"
};

export function formatBytes(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatFootprint(footprint: SessionFootprint): string {
  const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
  return [
    plural(footprint.messageCount, "message"),
    plural(footprint.imageCount, "image"),
    plural(footprint.artifactCount, "artifact"),
    formatBytes(footprint.totalBytes)
  ].join(" · ");
}

/**
 * One row of the session list with a ⋮ menu (Rename, Pin/Unpin, Delete).
 * The ⋮ button shows on hover/focus with a pointer, always on touch screens and on the selected row.
 */
export function SessionListItem({
  session,
  isSelected,
  relativeLabel,
  timestamp,
  fullTimestamp,
  hasPendingAlert,
  hasUnreadResult,
  isBusy = false,
  taskState = null,
  onSelect,
  onRename,
  onTogglePin,
  onDelete,
  loadFootprint
}: SessionListItemProps) {
  const menuId = useId();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  // Enter, Escape and blur can all end a rename; only the first one counts.
  const renameSettledRef = useRef(false);
  const [mode, setMode] = useState<Mode>("idle");
  const [draftTitle, setDraftTitle] = useState(session.title);
  const [footprint, setFootprint] = useState<SessionFootprint | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const isPinned = Boolean(session.pinnedAt);
  const isAuto = session.origin === "auto";

  const close = () => {
    setMode("idle");
    setError(null);
  };

  useEscapeLayer(mode !== "idle", () => {
    close();
    triggerRef.current?.focus();
  }, 250);

  // Close the menu on outside pointer down.
  useEffect(() => {
    if (mode !== "menu") {
      return;
    }
    const handlePointerDown = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setMode("idle");
      }
    };
    document.addEventListener("mousedown", handlePointerDown);
    return () => document.removeEventListener("mousedown", handlePointerDown);
  }, [mode]);

  // Focus the first menu item when the menu opens; select the title when renaming.
  useEffect(() => {
    if (mode === "menu") {
      menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
    } else if (mode === "rename") {
      renameSettledRef.current = false;
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    }
  }, [mode]);

  useEffect(() => {
    if (mode !== "confirm-delete") {
      return;
    }
    let cancelled = false;
    setFootprint(null);
    loadFootprint()
      .then((result) => {
        if (!cancelled) {
          setFootprint(result);
        }
      })
      .catch(() => {
        // The confirmation still works without the size summary.
      });
    return () => {
      cancelled = true;
    };
  }, [mode, loadFootprint]);

  const run = async (action: () => Promise<void>, onDone: () => void) => {
    setWorking(true);
    setError(null);
    try {
      await action();
      onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Something went wrong");
    } finally {
      setWorking(false);
    }
  };

  const commitRename = () => {
    if (renameSettledRef.current) {
      return;
    }
    renameSettledRef.current = true;
    const next = draftTitle.trim();
    if (!next || next === session.title) {
      close();
      return;
    }
    void run(() => onRename(next), close).then(() => {
      // Allow another attempt if the rename failed and the field is still open.
      renameSettledRef.current = false;
    });
  };

  const handleMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") {
      return;
    }
    event.preventDefault();
    const items = Array.from(
      menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not([aria-disabled="true"])') ?? []
    );
    const index = items.indexOf(document.activeElement as HTMLElement);
    const nextIndex =
      event.key === "ArrowDown"
        ? (index + 1) % items.length
        : (index - 1 + items.length) % items.length;
    items[nextIndex]?.focus();
  };

  const menuButtonVisible = isSelected || mode !== "idle";

  return (
    <div
      ref={rootRef}
      className="group relative"
      data-testid={`session-row-${session.id}`}
      data-session-origin={isAuto ? "auto" : "manual"}
    >
      {mode === "rename" ? (
        <div className="flex min-h-11 w-full flex-col gap-1 rounded-xl border border-sky-500/60 bg-zinc-900 px-2 py-1.5">
          <label htmlFor={`${menuId}-rename`} className="sr-only">
            Session name
          </label>
          <input
            id={`${menuId}-rename`}
            ref={renameInputRef}
            value={draftTitle}
            maxLength={120}
            disabled={working}
            onChange={(event) => setDraftTitle(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                commitRename();
              } else if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                renameSettledRef.current = true;
                close();
              }
            }}
            onBlur={commitRename}
            className="min-h-8 w-full rounded-md bg-transparent px-1 text-base font-medium text-zinc-50 outline-none sm:text-xs"
          />
          {error && <p className="px-1 text-[11px] text-rose-300">{error}</p>}
        </div>
      ) : (
        <button
          type="button"
          aria-pressed={isSelected}
          onClick={onSelect}
          className={`flex min-h-12 w-full items-center gap-2.5 rounded-xl border py-2 pr-8 pl-2.5 text-left text-xs transition duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 ${
            isAuto
              ? isSelected
                ? "border-violet-400/50 bg-violet-500/[0.15] text-zinc-50 shadow-[0_2px_10px_-4px_rgba(139,92,246,0.45)]"
                : "border-violet-500/20 bg-violet-500/[0.06] text-violet-100/90 hover:border-violet-400/35 hover:bg-violet-500/[0.11] hover:text-zinc-50"
              : isSelected
                ? "border-zinc-700/90 bg-zinc-800/85 text-zinc-50 shadow-[0_1px_6px_-2px_rgba(0,0,0,0.45)]"
                : "border-transparent bg-transparent text-zinc-300 hover:border-zinc-800/90 hover:bg-zinc-900/80 hover:text-zinc-100"
          }`}
        >
          <span
            className={`relative flex h-6 w-6 shrink-0 items-center justify-center rounded-lg border transition-colors ${
              isAuto
                ? isSelected
                  ? "border-violet-400/50 bg-violet-500/25 text-violet-200"
                  : "border-violet-500/30 bg-violet-500/15 text-violet-300 group-hover:border-violet-400/45 group-hover:text-violet-200"
                : isSelected
                  ? "border-zinc-600/80 bg-zinc-700/80 text-zinc-100"
                  : "border-zinc-800 bg-zinc-900/90 text-zinc-400 group-hover:border-zinc-700 group-hover:text-zinc-200"
            }`}
          >
            {isAuto ? (
              <ZapIcon className="h-3.5 w-3.5" />
            ) : (
              <MessageSquareIcon className="h-3.5 w-3.5" />
            )}
            {hasPendingAlert ? (
              <span
                aria-label="Session awaiting approval"
                className="absolute -top-0.5 -right-0.5 h-2 w-2 rounded-full bg-amber-400 ring-2 ring-[#18181b] motion-safe:animate-pulse"
              />
            ) : hasUnreadResult ? (
              <span
                aria-label="Session has unread result"
                className="absolute -top-0.5 -right-0.5 h-2 w-2 rounded-full bg-emerald-400 ring-2 ring-[#18181b]"
              />
            ) : null}
          </span>

          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="flex w-full items-center justify-between gap-1.5">
              <span className="flex min-w-0 flex-1 items-center gap-1">
                {isPinned && (
                  <PinIcon aria-label="Pinned" className="h-3 w-3 shrink-0 text-sky-300" />
                )}
                <span className="min-w-0 flex-1 truncate font-medium leading-snug">
                  {session.title}
                </span>
              </span>
              {relativeLabel && (
                <time
                  dateTime={timestamp}
                  title={fullTimestamp}
                  className={`shrink-0 font-mono text-[10px] tabular-nums ${
                    isAuto ? "text-violet-200/75" : "text-zinc-400"
                  }`}
                >
                  {relativeLabel}
                </time>
              )}
            </span>

            <span className="flex min-w-0 items-center gap-1.5">
              {isAuto ? (
                <>
                  <span
                    aria-label="Auto session"
                    className={`inline-flex shrink-0 items-center rounded border px-1 py-[1px] text-[9px] font-semibold uppercase tracking-wider leading-tight ${
                      isSelected
                        ? "border-violet-300/45 bg-violet-400/20 text-violet-100"
                        : "border-violet-400/30 bg-violet-500/15 text-violet-200"
                    }`}
                  >
                    Auto
                  </span>
                  <span className="flex min-w-0 flex-1 items-center gap-1 font-mono text-[10px] text-violet-200/75">
                    <span className="min-w-0 truncate">{session.repoName ?? "read-only"}</span>
                    <span aria-hidden="true" className="shrink-0 opacity-60">
                      ·
                    </span>
                    <span
                      className={`inline-flex shrink-0 items-center gap-1 ${
                        taskState ? TASK_STATE_TEXT[taskState] : "text-violet-200/75"
                      }`}
                    >
                      {taskState && (
                        <span
                          aria-label={`Task ${TASK_STATE_LABELS[taskState]}`}
                          className={`h-1.5 w-1.5 shrink-0 rounded-full ${TASK_STATE_DOT[taskState]}`}
                        />
                      )}
                      {taskState ? TASK_STATE_LABELS[taskState].toLowerCase() : session.mode}
                    </span>
                  </span>
                </>
              ) : (
                <span
                  className={`flex min-w-0 flex-1 items-center gap-1 font-mono text-[10px] ${
                    isSelected ? "text-zinc-300" : "text-zinc-400"
                  }`}
                >
                  <span className="min-w-0 truncate">{session.repoName ?? "read-only"}</span>
                  <span aria-hidden="true" className="shrink-0 opacity-60">
                    ·
                  </span>
                  <span className="shrink-0">{session.mode}</span>
                </span>
              )}
            </span>
          </span>
        </button>
      )}

      {mode !== "rename" && (
        <button
          ref={triggerRef}
          type="button"
          aria-label="More session actions"
          title={`Rename, pin or delete “${session.title}”`}
          aria-haspopup="menu"
          aria-expanded={mode === "menu"}
          aria-controls={mode === "menu" ? `${menuId}-menu` : undefined}
          onClick={() => setMode((prev) => (prev === "menu" ? "idle" : "menu"))}
          className={`absolute top-1/2 right-1 flex h-8 w-7 -translate-y-1/2 items-center justify-center rounded-md transition focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-sky-400 [@media(hover:none)]:opacity-100 ${
            isAuto
              ? "text-violet-200/70 hover:bg-violet-500/20 hover:text-violet-50"
              : "text-zinc-400 hover:bg-zinc-700/60 hover:text-zinc-100"
          } ${
            menuButtonVisible ? "opacity-100" : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100"
          }`}
        >
          <MoreVerticalIcon className="h-4 w-4" />
        </button>
      )}

      {mode === "menu" && (
        <div
          id={`${menuId}-menu`}
          ref={menuRef}
          role="menu"
          aria-label={`Actions for ${session.title}`}
          onKeyDown={handleMenuKeyDown}
          className="absolute top-full right-1 z-30 mt-1 flex w-44 flex-col rounded-xl border border-zinc-700 bg-zinc-900 p-1 text-xs shadow-xl"
        >
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setDraftTitle(session.title);
              setMode("rename");
            }}
            className="flex min-h-9 items-center gap-2 rounded-lg px-2.5 text-left text-zinc-200 hover:bg-zinc-800 focus-visible:bg-zinc-800 focus-visible:outline-none"
          >
            <PencilIcon className="h-3.5 w-3.5" />
            Rename
          </button>
          <button
            type="button"
            role="menuitem"
            disabled={working}
            onClick={() => void run(onTogglePin, close)}
            className="flex min-h-9 items-center gap-2 rounded-lg px-2.5 text-left text-zinc-200 hover:bg-zinc-800 focus-visible:bg-zinc-800 focus-visible:outline-none"
          >
            <PinIcon className="h-3.5 w-3.5" />
            {isPinned ? "Unpin" : "Pin"}
          </button>
          <button
            type="button"
            role="menuitem"
            aria-disabled={isBusy}
            title={isBusy ? "Wait for the running turn to finish before deleting" : undefined}
            onClick={() => {
              if (!isBusy) {
                setMode("confirm-delete");
              }
            }}
            className="flex min-h-9 items-center gap-2 rounded-lg px-2.5 text-left text-rose-300 hover:bg-rose-500/10 focus-visible:bg-rose-500/10 focus-visible:outline-none aria-disabled:opacity-50"
          >
            <TrashIcon className="h-3.5 w-3.5" />
            Delete
          </button>
          {error && <p className="px-2.5 py-1 text-[11px] text-rose-300">{error}</p>}
        </div>
      )}

      {mode === "confirm-delete" && (
        <div
          role="alertdialog"
          aria-label={`Delete ${session.title}?`}
          className="mt-1 flex flex-col gap-2 rounded-xl border border-rose-500/40 bg-rose-950/30 p-2.5 text-xs text-zinc-200"
        >
          <p className="font-medium text-zinc-100">Delete “{session.title}”?</p>
          <p className="text-[11px] text-zinc-400">
            {footprint
              ? `Frees ${formatFootprint(footprint)}. This can't be undone.`
              : "Removes its messages, images and artifacts. This can't be undone."}
          </p>
          {error && <p className="text-[11px] text-rose-300">{error}</p>}
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={close}
              disabled={working}
              className="min-h-8 rounded-lg px-3 text-zinc-300 hover:bg-zinc-800"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={() => void run(onDelete, close)}
              disabled={working}
              className="min-h-8 rounded-lg bg-rose-600 px-3 font-semibold text-white hover:bg-rose-500 disabled:opacity-60"
            >
              {working ? "Deleting…" : "Delete"}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
