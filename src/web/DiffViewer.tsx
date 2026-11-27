import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  GitFileDiffResponse,
  GitFileEntry,
  GitRepoStatusResponse
} from "../shared/chat.js";
import {
  fetchGitFileDiff,
  fetchGitStatus,
  fetchRepoRemote,
  pullRepoFastForward,
  revertGitFile
} from "./chatClient.js";
import { DrawerSheet } from "./DrawerSheet.js";
import {
  type DiffLayoutMode,
  GitDiffBody,
  KIND_BADGE_STYLE
} from "./gitDiffUtils.js";
import { GitHubActionSheet } from "./GitHubActionSheet.js";
import { IconButton } from "./IconButton.js";
import { RefreshCwIcon, XIcon } from "./icons.js";

export interface DiffViewerProps {
  repoName: string;
  open: boolean;
  isTurnActive: boolean;
  refreshToken?: number;
  onClose: () => void;
}

export function DiffViewer({
  repoName,
  open,
  isTurnActive,
  refreshToken = 0,
  onClose
}: DiffViewerProps) {
  const [status, setStatus] = useState<GitRepoStatusResponse | null>(null);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [diff, setDiff] = useState<GitFileDiffResponse | null>(null);
  const [layoutMode, setLayoutMode] = useState<DiffLayoutMode>("unified");
  const [activeTab, setActiveTab] = useState<"diffs" | "github">("diffs");
  const [loadingStatus, setLoadingStatus] = useState<boolean>(false);
  const [isSyncing, setIsSyncing] = useState<boolean>(false);
  const [loadingDiff, setLoadingDiff] = useState<boolean>(false);
  const [confirmingRevertPath, setConfirmingRevertPath] = useState<string | null>(null);
  const [isReverting, setIsReverting] = useState<boolean>(false);
  const [revertNotice, setRevertNotice] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const loadStatus = useCallback(
    async (signal?: AbortSignal) => {
      setLoadingStatus(true);
      setErrorMessage(null);
      try {
        const nextStatus = await fetchGitStatus(repoName, signal);
        if (signal?.aborted) {
          return;
        }
        setStatus(nextStatus);
        setSelectedPath((prev) => {
          if (prev && nextStatus.files.some((item) => item.path === prev)) {
            return prev;
          }
          return nextStatus.files[0]?.path ?? null;
        });
        if (nextStatus.files.length === 0) {
          setDiff(null);
        }
      } catch (error) {
        if (signal?.aborted || (error instanceof DOMException && error.name === "AbortError")) {
          return;
        }
        setErrorMessage(error instanceof Error ? error.message : "Failed to load Git status");
      } finally {
        if (!signal?.aborted) {
          setLoadingStatus(false);
        }
      }
    },
    [repoName]
  );

  useEffect(() => {
    if (!open) {
      return;
    }
    setConfirmingRevertPath(null);
    setRevertNotice(null);
    const controller = new AbortController();
    void loadStatus(controller.signal);
    return () => {
      controller.abort();
    };
  }, [open, refreshToken, loadStatus]);

  useEffect(() => {
    if (!open || !selectedPath) {
      return;
    }
    const controller = new AbortController();
    setLoadingDiff(true);
    setErrorMessage(null);
    void (async () => {
      try {
        const nextDiff = await fetchGitFileDiff(repoName, selectedPath, controller.signal);
        if (!controller.signal.aborted) {
          setDiff(nextDiff);
        }
      } catch (error) {
        if (
          controller.signal.aborted ||
          (error instanceof DOMException && error.name === "AbortError")
        ) {
          return;
        }
        setErrorMessage(error instanceof Error ? error.message : "Failed to load file diff");
      } finally {
        if (!controller.signal.aborted) {
          setLoadingDiff(false);
        }
      }
    })();

    return () => {
      controller.abort();
    };
  }, [open, repoName, selectedPath, refreshToken]);

  const selectedFile: GitFileEntry | null = useMemo(() => {
    if (!status || !selectedPath) {
      return null;
    }
    return status.files.find((item) => item.path === selectedPath) ?? null;
  }, [status, selectedPath]);

  const handleConfirmRevert = async (targetPath: string) => {
    if (isTurnActive || isReverting) {
      return;
    }
    setIsReverting(true);
    setErrorMessage(null);
    setRevertNotice(null);
    try {
      const res = await revertGitFile(repoName, targetPath);
      setStatus(res.status);
      setConfirmingRevertPath(null);
      setRevertNotice(`Reverted ${targetPath}.`);
      const nextSelected = res.status.files[0]?.path ?? null;
      setSelectedPath(nextSelected);
      if (!nextSelected) {
        setDiff(null);
      }
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "Failed to revert file");
    } finally {
      setIsReverting(false);
    }
  };

  const handleSyncRepo = async () => {
    if (isSyncing) {
      return;
    }
    setIsSyncing(true);
    setErrorMessage(null);
    setRevertNotice(null);
    try {
      const fetchRes = await fetchRepoRemote(repoName, { force: true });
      let nextStatus = fetchRes.status;
      if (!isTurnActive && nextStatus.clean && nextStatus.behind > 0 && nextStatus.upstream) {
        const pullRes = await pullRepoFastForward(repoName);
        nextStatus = pullRes.status;
        setRevertNotice(
          pullRes.updated
            ? `Pulled ${nextStatus.branch ?? "branch"} cleanly (fast-forward).`
            : "Repository is up to date."
        );
      } else if (nextStatus.behind > 0 && !nextStatus.clean) {
        setRevertNotice(`Fetched remote: ↓${nextStatus.behind} behind (working tree has local edits).`);
      } else if (nextStatus.behind > 0 && nextStatus.ahead > 0) {
        setRevertNotice(`Branches diverged (↑${nextStatus.ahead} ↓${nextStatus.behind}).`);
      } else {
        setRevertNotice("Remote status fetched.");
      }
      setStatus(nextStatus);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "Failed to sync repository");
    } finally {
      setIsSyncing(false);
    }
  };

  return (
    <DrawerSheet open={open} onClose={onClose} ariaLabel="Git Inspector" maxWidthClass="lg:max-w-4xl">
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 pb-3">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-sm font-semibold text-zinc-100">Git Inspector</h2>
          <span className="rounded-full border border-zinc-700 bg-zinc-950 px-2.5 py-0.5 font-mono text-xs text-zinc-300">
            {repoName}
          </span>
          {status && (
            <span className="rounded-full border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-0.5 font-mono text-xs text-emerald-200">
              {status.branch ?? "Detached HEAD"}
            </span>
          )}
          {status && status.ahead > 0 && (
            <span className="font-mono text-xs text-sky-300 tabular-nums">↑{status.ahead}</span>
          )}
          {status && status.behind > 0 && (
            <span className="font-mono text-xs text-amber-300 tabular-nums">↓{status.behind}</span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={isSyncing}
            onClick={() => void handleSyncRepo()}
            className="min-h-11 rounded-xl border border-zinc-700 bg-zinc-950 px-3 py-1.5 text-xs font-medium text-zinc-200 transition hover:border-zinc-500 focus-visible:ring-2 focus-visible:ring-sky-400 disabled:opacity-50 sm:min-h-9"
          >
            {isSyncing ? "Syncing…" : "Sync"}
          </button>
          <div
            className="inline-flex rounded-xl border border-zinc-700 bg-zinc-950 p-0.5"
            role="group"
            aria-label="Git inspector section"
          >
            <button
              type="button"
              aria-pressed={activeTab === "diffs"}
              onClick={() => setActiveTab("diffs")}
              className={`min-h-10 rounded-lg px-2.5 py-1 text-xs font-medium transition focus-visible:ring-2 focus-visible:ring-sky-400 sm:min-h-8 ${
                activeTab === "diffs"
                  ? "bg-zinc-800 text-zinc-100"
                  : "text-zinc-400 hover:text-zinc-200"
              }`}
            >
              Diffs
            </button>
            <button
              type="button"
              aria-pressed={activeTab === "github"}
              onClick={() => setActiveTab("github")}
              className={`min-h-10 rounded-lg px-2.5 py-1 text-xs font-medium transition focus-visible:ring-2 focus-visible:ring-sky-400 sm:min-h-8 ${
                activeTab === "github"
                  ? "bg-zinc-800 text-zinc-100"
                  : "text-zinc-400 hover:text-zinc-200"
              }`}
            >
              Commit / Push / PR
            </button>
          </div>
          <IconButton
            label={loadingStatus ? "Refreshing" : "Refresh"}
            tooltip="Refresh Git status"
            onClick={() => void loadStatus()}
            disabled={loadingStatus}
          >
            <RefreshCwIcon className={`h-4 w-4 shrink-0 ${loadingStatus ? "motion-safe:animate-spin" : ""}`} />
          </IconButton>
          <IconButton label="Close" tooltip="Close Git Inspector" onClick={onClose}>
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

      {revertNotice && (
        <div
          role="status"
          className="rounded-xl border border-emerald-500/40 bg-emerald-950/35 px-3 py-2 text-xs text-emerald-200"
        >
          {revertNotice}
        </div>
      )}

      {activeTab === "github" ? (
        <GitHubActionSheet
          repoName={repoName}
          isTurnActive={isTurnActive}
          hasLocalChanges={Boolean(status && status.files.length > 0)}
          changedFiles={status?.files ?? []}
          onStatusUpdated={(nextStatus) => {
            setStatus(nextStatus);
            const nextSelected = nextStatus.files[0]?.path ?? null;
            setSelectedPath(nextSelected);
            if (!nextSelected) {
              setDiff(null);
            }
          }}
        />
      ) : (
        <div className="grid min-h-0 flex-1 grid-cols-1 gap-3 lg:grid-cols-[15rem_1fr]">
          <div className="flex max-h-44 flex-col gap-2 overflow-y-auto rounded-xl border border-zinc-800 bg-zinc-950/60 p-2 lg:max-h-none">
            <div className="px-1 text-[11px] font-semibold uppercase tracking-wider text-zinc-400 tabular-nums">
              Changed Files ({status?.files.length ?? 0})
            </div>
            {loadingStatus && !status ? (
              <p className="px-1 py-2 text-xs text-zinc-400">Loading repository status…</p>
            ) : !status || status.files.length === 0 ? (
              <p className="px-1 py-2 text-xs text-zinc-400">Working tree clean.</p>
            ) : (
              status.files.map((file) => {
                const isSelected = file.path === selectedPath;
                return (
                  <button
                    key={file.path}
                    type="button"
                    aria-pressed={isSelected}
                    onClick={() => {
                      setConfirmingRevertPath(null);
                      setRevertNotice(null);
                      setSelectedPath(file.path);
                    }}
                    className={`flex min-h-11 w-full items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-left text-xs transition focus-visible:ring-2 focus-visible:ring-sky-400 sm:min-h-10 ${
                      isSelected
                        ? "border-sky-500/50 bg-sky-500/15 text-sky-100"
                        : "border-transparent bg-zinc-900/70 text-zinc-300 hover:border-zinc-700"
                    }`}
                  >
                    <span className="truncate font-mono">{file.path}</span>
                    <span
                      className={`shrink-0 rounded border px-1.5 py-0.5 text-[10px] uppercase ${KIND_BADGE_STYLE[file.kind]}`}
                    >
                      {file.kind}
                    </span>
                  </button>
                );
              })
            )}
          </div>

          <div className="flex min-h-0 flex-col gap-2 rounded-xl border border-zinc-800 bg-zinc-950 p-3">
            {selectedFile ? (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 pb-2">
                  <div className="min-w-0">
                    <div className="truncate font-mono text-xs text-zinc-100">
                      {selectedFile.path}
                    </div>
                    {selectedFile.oldPath && (
                      <div className="truncate font-mono text-[11px] text-zinc-400">
                        from {selectedFile.oldPath}
                      </div>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <div
                      className="inline-flex rounded-lg border border-zinc-700 bg-zinc-900 p-0.5"
                      role="group"
                      aria-label="Diff view layout"
                    >
                      <button
                        type="button"
                        aria-pressed={layoutMode === "unified"}
                        onClick={() => setLayoutMode("unified")}
                        className={`min-h-10 rounded-md px-2.5 py-1 text-xs font-medium transition focus-visible:ring-2 focus-visible:ring-sky-400 sm:min-h-8 ${
                          layoutMode === "unified"
                            ? "bg-zinc-800 text-zinc-100"
                            : "text-zinc-400 hover:text-zinc-200"
                        }`}
                      >
                        Unified View
                      </button>
                      <button
                        type="button"
                        aria-pressed={layoutMode === "split"}
                        onClick={() => setLayoutMode("split")}
                        className={`min-h-10 rounded-md px-2.5 py-1 text-xs font-medium transition focus-visible:ring-2 focus-visible:ring-sky-400 sm:min-h-8 ${
                          layoutMode === "split"
                            ? "bg-zinc-800 text-zinc-100"
                            : "text-zinc-400 hover:text-zinc-200"
                        }`}
                      >
                        Split View
                      </button>
                    </div>

                    {confirmingRevertPath === selectedFile.path ? (
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          disabled={isTurnActive || isReverting}
                          onClick={() => void handleConfirmRevert(selectedFile.path)}
                          className="min-h-11 rounded-lg bg-rose-500 px-3 py-1 text-xs font-semibold text-zinc-950 transition hover:bg-rose-400 focus-visible:ring-2 focus-visible:ring-sky-400 disabled:opacity-50 sm:min-h-9"
                        >
                          {isReverting ? "Reverting…" : "Confirm Revert"}
                        </button>
                        <button
                          type="button"
                          disabled={isReverting}
                          onClick={() => setConfirmingRevertPath(null)}
                          className="min-h-11 rounded-lg border border-zinc-700 px-2.5 py-1 text-xs text-zinc-300 hover:border-zinc-500 focus-visible:ring-2 focus-visible:ring-sky-400 sm:min-h-9"
                        >
                          Cancel
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        disabled={isTurnActive || isReverting}
                        onClick={() => setConfirmingRevertPath(selectedFile.path)}
                        className="min-h-11 rounded-lg border border-rose-500/40 bg-rose-500/15 px-3 py-1 text-xs font-medium text-rose-200 transition hover:bg-rose-500/25 focus-visible:ring-2 focus-visible:ring-sky-400 disabled:cursor-not-allowed disabled:opacity-40 sm:min-h-9"
                      >
                        Revert File
                      </button>
                    )}
                  </div>
                </div>

                {isTurnActive && (
                  <p className="text-[11px] text-zinc-400">
                    Revert disabled while a turn is running.
                  </p>
                )}

                {confirmingRevertPath === selectedFile.path && (
                  <p className="rounded-lg border border-amber-500/30 bg-amber-950/30 px-2.5 py-1.5 text-xs text-amber-200">
                    {selectedFile.untracked
                      ? `Delete untracked file "${selectedFile.path}"? This cannot be undone.`
                      : `Discard local changes to "${selectedFile.path}" and restore HEAD?`}
                  </p>
                )}

                <div className="min-h-0 flex-1 overflow-auto font-mono text-xs">
                  {loadingDiff ? (
                    <p className="py-4 text-zinc-400">Loading diff…</p>
                  ) : !diff ? (
                    <p className="py-4 text-zinc-400">Select a file to inspect its diff.</p>
                  ) : (
                    <GitDiffBody diff={diff} layoutMode={layoutMode} />
                  )}
                </div>
              </>
            ) : (
              <p className="py-6 text-center text-xs text-zinc-400">
                No pending file changes in this repository.
              </p>
            )}
          </div>
        </div>
      )}
    </DrawerSheet>
  );
}
