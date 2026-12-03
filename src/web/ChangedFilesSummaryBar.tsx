import { useEffect, useState } from "react";
import type { GitFileEntry } from "../shared/chat.js";
import { ChevronDownIcon, ChevronUpIcon, FileDiffIcon, XIcon } from "./icons.js";

export interface ChangedFilesSummaryBarProps {
  repoName: string;
  files: readonly GitFileEntry[];
  disabled?: boolean;
  /** Shown while disabled, e.g. another session on the repo is mid-turn. */
  disabledReason?: string;
  onOpenFileDiff: (filePath: string) => void;
  onAcceptAll: () => Promise<void>;
  onRejectAll: () => Promise<void>;
  onDismiss?: () => void;
}

/**
 * Antigravity-style docked summary bar listing unreviewed working-tree edits
 * above the chat composer, with diff inspection, 2-click Reject all, and Accept all staging.
 */
export function ChangedFilesSummaryBar({
  repoName,
  files,
  disabled = false,
  disabledReason,
  onOpenFileDiff,
  onAcceptAll,
  onRejectAll,
  onDismiss
}: ChangedFilesSummaryBarProps) {
  const [expanded, setExpanded] = useState<boolean>(false);
  const [confirmingReject, setConfirmingReject] = useState<boolean>(false);
  const [busyAction, setBusyAction] = useState<"accept" | "reject" | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  // A "turn is active" refusal is stale the moment the repo is free again.
  useEffect(() => {
    if (!disabled) {
      setActionError(null);
    }
  }, [disabled]);

  const reviewFiles = files.filter((file) => file.unstaged || file.untracked);
  if (reviewFiles.length === 0) {
    return null;
  }

  const totalAdded = reviewFiles.reduce((sum, f) => sum + (f.linesAdded ?? 0), 0);
  const totalRemoved = reviewFiles.reduce((sum, f) => sum + (f.linesRemoved ?? 0), 0);
  const hasStats = reviewFiles.some(
    (f) => f.linesAdded !== undefined || f.linesRemoved !== undefined
  );
  const controlsDisabled = disabled || busyAction !== null;

  const handleAcceptAll = async () => {
    setActionError(null);
    setConfirmingReject(false);
    setBusyAction("accept");
    try {
      await onAcceptAll();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Failed to accept changes");
    } finally {
      setBusyAction(null);
    }
  };

  const handleRejectAll = async () => {
    setActionError(null);
    setBusyAction("reject");
    try {
      await onRejectAll();
      setConfirmingReject(false);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Failed to reject changes");
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <section
      aria-label={`Changed files review bar for ${repoName}`}
      className="flex flex-col overflow-hidden rounded-xl border border-zinc-800/95 bg-[#17171b] text-xs text-zinc-200 shadow-lg"
    >
      {expanded && (
        <ul className="flex max-h-40 flex-col divide-y divide-zinc-800/70 overflow-y-auto border-b border-zinc-800/80">
          {reviewFiles.map((file) => {
            const baseName = file.path.split("/").pop() ?? file.path;
            return (
              <li key={file.path}>
                <button
                  type="button"
                  onClick={() => onOpenFileDiff(file.path)}
                  className="flex min-h-8 w-full items-center gap-2.5 px-3 py-1.5 text-left transition hover:bg-zinc-800/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
                >
                  {(file.linesAdded !== undefined || file.linesRemoved !== undefined) && (
                    <span className="flex shrink-0 items-center gap-1 font-mono text-[11px] tabular-nums">
                      <span className="text-emerald-400">+{file.linesAdded ?? 0}</span>
                      <span className="text-rose-400">-{file.linesRemoved ?? 0}</span>
                    </span>
                  )}
                  <span className="shrink-0 font-medium text-zinc-100">{baseName}</span>
                  <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-zinc-500">
                    {file.path}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}

      {disabled && disabledReason && (
        <div role="status" className="border-b border-amber-500/25 bg-amber-950/20 px-3 py-1.5 text-[11px] text-amber-200">
          {disabledReason}
        </div>
      )}

      {actionError && (
        <div
          role="alert"
          className="flex items-start justify-between gap-2 border-b border-rose-500/30 bg-rose-950/30 px-3 py-1.5 text-[11px] text-rose-200"
        >
          <span className="min-w-0 flex-1 break-words">{actionError}</span>
          <button
            type="button"
            aria-label="Dismiss error"
            title="Dismiss error"
            onClick={() => setActionError(null)}
            className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-rose-200/80 transition hover:bg-rose-500/20 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-400"
          >
            <XIcon className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-1.5 px-2.5 py-1.5 sm:gap-2 sm:px-3 sm:py-2">
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((prev) => !prev)}
          className="flex min-h-7 items-center gap-2 rounded-md px-1.5 py-0.5 text-left text-xs font-medium text-zinc-200 transition hover:bg-zinc-800/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
        >
          <FileDiffIcon className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
          <span>
            {reviewFiles.length} File{reviewFiles.length === 1 ? "" : "s"} With Changes
          </span>
          {hasStats && (
            <span className="flex items-center gap-1 font-mono text-[11px] tabular-nums">
              <span className="text-emerald-400">+{totalAdded}</span>
              <span className="text-rose-400">-{totalRemoved}</span>
            </span>
          )}
          {expanded ? (
            <ChevronDownIcon className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
          ) : (
            <ChevronUpIcon className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
          )}
        </button>

        <div className="flex items-center gap-1.5">
          {confirmingReject ? (
            <>
              <button
                type="button"
                disabled={controlsDisabled}
                onClick={() => void handleRejectAll()}
                className="min-h-7 rounded-md bg-rose-600 px-2.5 py-1 text-[11px] font-semibold text-white transition hover:bg-rose-500 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {busyAction === "reject" ? "Rejecting..." : "Confirm Reject All"}
              </button>
              <button
                type="button"
                disabled={controlsDisabled}
                onClick={() => setConfirmingReject(false)}
                className="min-h-7 rounded-md border border-zinc-700 px-2 py-1 text-[11px] text-zinc-300 transition hover:bg-zinc-800"
              >
                Cancel
              </button>
            </>
          ) : (
            <button
              type="button"
              disabled={controlsDisabled}
              onClick={() => setConfirmingReject(true)}
              className="min-h-7 rounded-md px-2.5 py-1 text-xs font-medium text-zinc-300 transition hover:bg-zinc-800 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 disabled:cursor-not-allowed disabled:opacity-50"
            >
              Reject all
            </button>
          )}

          <button
            type="button"
            disabled={controlsDisabled}
            onClick={() => void handleAcceptAll()}
            className="min-h-7 rounded-md bg-sky-600 px-2.5 py-1 text-xs font-semibold text-white transition hover:bg-sky-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {busyAction === "accept" ? "Accepting..." : "Accept all"}
          </button>

          {onDismiss && (
            <button
              type="button"
              aria-label="Dismiss changed files bar"
              title="Hide changed files bar"
              onClick={onDismiss}
              className="inline-flex min-h-7 min-w-7 items-center justify-center rounded-md text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"
            >
              <XIcon className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>
    </section>
  );
}
