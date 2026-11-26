import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  GitDiffHunk,
  GitDiffLine,
  GitFileDiffResponse,
  GitFileEntry,
  GitFileStatusKind,
  GitRepoStatusResponse
} from "../shared/chat.js";
import { fetchGitFileDiff, fetchGitStatus, revertGitFile } from "./chatClient.js";
import { GitHubActionSheet } from "./GitHubActionSheet.js";

export interface DiffViewerProps {
  repoName: string;
  open: boolean;
  isTurnActive: boolean;
  refreshToken?: number;
  onClose: () => void;
}

type DiffLayoutMode = "unified" | "split";

interface SplitDiffRow {
  left: GitDiffLine | null;
  right: GitDiffLine | null;
}

const KIND_BADGE_STYLE: Record<GitFileStatusKind, string> = {
  modified: "border-amber-500/40 bg-amber-500/15 text-amber-200",
  added: "border-emerald-500/40 bg-emerald-500/15 text-emerald-200",
  deleted: "border-rose-500/40 bg-rose-500/15 text-rose-200",
  renamed: "border-sky-500/40 bg-sky-500/15 text-sky-200",
  copied: "border-sky-500/40 bg-sky-500/15 text-sky-200",
  untracked: "border-purple-500/40 bg-purple-500/15 text-purple-200",
  conflicted: "border-rose-500/60 bg-rose-500/25 text-rose-100"
};

function buildSplitRows(hunk: GitDiffHunk): SplitDiffRow[] {
  const rows: SplitDiffRow[] = [];
  const lines = hunk.lines;

  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (line.type === "context" || line.type === "meta") {
      rows.push({ left: line, right: line });
      i += 1;
      continue;
    }

    if (line.type === "del") {
      const deletions: GitDiffLine[] = [];
      const additions: GitDiffLine[] = [];
      while (i < lines.length && lines[i]!.type === "del") {
        deletions.push(lines[i]!);
        i += 1;
      }
      while (i < lines.length && lines[i]!.type === "add") {
        additions.push(lines[i]!);
        i += 1;
      }
      const pairCount = Math.max(deletions.length, additions.length);
      for (let j = 0; j < pairCount; j += 1) {
        rows.push({
          left: deletions[j] ?? null,
          right: additions[j] ?? null
        });
      }
      continue;
    }

    rows.push({ left: null, right: line });
    i += 1;
  }

  return rows;
}

function lineToneClass(line: GitDiffLine | null): string {
  if (!line) {
    return "bg-slate-950/60 text-slate-600";
  }
  switch (line.type) {
    case "add":
      return "bg-emerald-950/50 text-emerald-200";
    case "del":
      return "bg-rose-950/50 text-rose-200";
    case "meta":
      return "bg-slate-900/70 text-slate-400 italic";
    default:
      return "text-slate-300";
  }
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
  const [loadingDiff, setLoadingDiff] = useState<boolean>(false);
  const [confirmingRevertPath, setConfirmingRevertPath] = useState<string | null>(null);
  const [isReverting, setIsReverting] = useState<boolean>(false);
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
    try {
      const res = await revertGitFile(repoName, targetPath);
      setStatus(res.status);
      setConfirmingRevertPath(null);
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
        aria-label="Git Inspector"
        className="flex h-[85vh] w-full flex-col gap-3 rounded-t-2xl border border-slate-700 bg-slate-900 p-4 text-slate-100 shadow-2xl lg:h-full lg:max-w-3xl lg:rounded-l-2xl lg:rounded-tr-none lg:p-5"
      >
        <header className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-3">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-sm font-semibold text-slate-100">Git Inspector</h2>
            <span className="rounded-full border border-slate-700 bg-slate-950 px-2.5 py-0.5 font-mono text-xs text-slate-300">
              {repoName}
            </span>
            {status && (
              <span className="rounded-full border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-0.5 font-mono text-xs text-emerald-200">
                {status.branch ?? "Detached HEAD"}
              </span>
            )}
            {status && status.ahead > 0 && (
              <span className="font-mono text-xs text-sky-300">↑{status.ahead}</span>
            )}
            {status && status.behind > 0 && (
              <span className="font-mono text-xs text-amber-300">↓{status.behind}</span>
            )}
          </div>

          <div className="flex items-center gap-2">
            <div
              className="inline-flex rounded-xl border border-slate-700 bg-slate-950 p-0.5"
              role="group"
              aria-label="Git inspector section"
            >
              <button
                type="button"
                aria-pressed={activeTab === "diffs"}
                onClick={() => setActiveTab("diffs")}
                className={`min-h-8 rounded-lg px-2.5 py-1 text-xs font-medium ${
                  activeTab === "diffs"
                    ? "bg-slate-700 text-slate-100"
                    : "text-slate-400 hover:text-slate-200"
                }`}
              >
                Diffs
              </button>
              <button
                type="button"
                aria-pressed={activeTab === "github"}
                onClick={() => setActiveTab("github")}
                className={`min-h-8 rounded-lg px-2.5 py-1 text-xs font-medium ${
                  activeTab === "github"
                    ? "bg-slate-700 text-slate-100"
                    : "text-slate-400 hover:text-slate-200"
                }`}
              >
                Commit / Push / PR
              </button>
            </div>
            <button
              type="button"
              onClick={() => void loadStatus()}
              disabled={loadingStatus}
              className="min-h-9 rounded-xl border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs font-medium text-slate-200 transition hover:border-slate-500 disabled:opacity-50"
            >
              {loadingStatus ? "Refreshing…" : "Refresh"}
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

        {activeTab === "github" ? (
          <GitHubActionSheet
            repoName={repoName}
            isTurnActive={isTurnActive}
            hasLocalChanges={Boolean(status && status.files.length > 0)}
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
          <div className="flex max-h-44 flex-col gap-2 overflow-y-auto rounded-xl border border-slate-800 bg-slate-950/60 p-2 lg:max-h-none">
            <div className="px-1 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
              Changed Files ({status?.files.length ?? 0})
            </div>
            {loadingStatus && !status ? (
              <p className="px-1 py-2 text-xs text-slate-400">Loading repository status…</p>
            ) : !status || status.files.length === 0 ? (
              <p className="px-1 py-2 text-xs text-slate-400">Working tree clean.</p>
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
                      setSelectedPath(file.path);
                    }}
                    className={`flex min-h-10 w-full items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-left text-xs transition ${
                      isSelected
                        ? "border-emerald-500/60 bg-emerald-500/15 text-emerald-100"
                        : "border-transparent bg-slate-900/70 text-slate-300 hover:border-slate-700"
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

          <div className="flex min-h-0 flex-col gap-2 rounded-xl border border-slate-800 bg-slate-950 p-3">
            {selectedFile ? (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-2">
                  <div className="min-w-0">
                    <div className="truncate font-mono text-xs text-slate-100">
                      {selectedFile.path}
                    </div>
                    {selectedFile.oldPath && (
                      <div className="truncate font-mono text-[11px] text-slate-400">
                        from {selectedFile.oldPath}
                      </div>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <div
                      className="inline-flex rounded-lg border border-slate-700 bg-slate-900 p-0.5"
                      role="group"
                      aria-label="Diff view layout"
                    >
                      <button
                        type="button"
                        aria-pressed={layoutMode === "unified"}
                        onClick={() => setLayoutMode("unified")}
                        className={`min-h-8 rounded-md px-2.5 py-1 text-xs font-medium ${
                          layoutMode === "unified"
                            ? "bg-slate-700 text-slate-100"
                            : "text-slate-400 hover:text-slate-200"
                        }`}
                      >
                        Unified View
                      </button>
                      <button
                        type="button"
                        aria-pressed={layoutMode === "split"}
                        onClick={() => setLayoutMode("split")}
                        className={`min-h-8 rounded-md px-2.5 py-1 text-xs font-medium ${
                          layoutMode === "split"
                            ? "bg-slate-700 text-slate-100"
                            : "text-slate-400 hover:text-slate-200"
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
                          className="min-h-9 rounded-lg bg-rose-500 px-3 py-1 text-xs font-semibold text-slate-950 transition hover:bg-rose-400 disabled:opacity-50"
                        >
                          {isReverting ? "Reverting…" : "Confirm Revert"}
                        </button>
                        <button
                          type="button"
                          disabled={isReverting}
                          onClick={() => setConfirmingRevertPath(null)}
                          className="min-h-9 rounded-lg border border-slate-700 px-2.5 py-1 text-xs text-slate-300 hover:border-slate-500"
                        >
                          Cancel
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        disabled={isTurnActive || isReverting}
                        onClick={() => setConfirmingRevertPath(selectedFile.path)}
                        className="min-h-9 rounded-lg border border-rose-500/40 bg-rose-500/15 px-3 py-1 text-xs font-medium text-rose-200 transition hover:bg-rose-500/25 disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        Revert File
                      </button>
                    )}
                  </div>
                </div>

                {confirmingRevertPath === selectedFile.path && (
                  <p className="rounded-lg border border-amber-500/30 bg-amber-950/30 px-2.5 py-1.5 text-xs text-amber-200">
                    {selectedFile.untracked
                      ? `Delete untracked file "${selectedFile.path}"? This cannot be undone.`
                      : `Discard local changes to "${selectedFile.path}" and restore HEAD?`}
                  </p>
                )}

                <div className="min-h-0 flex-1 overflow-auto font-mono text-xs">
                  {loadingDiff ? (
                    <p className="py-4 text-slate-400">Loading diff…</p>
                  ) : !diff ? (
                    <p className="py-4 text-slate-400">Select a file to inspect its diff.</p>
                  ) : diff.isBinary ? (
                    <p className="py-4 text-slate-400">Binary file change ({diff.unifiedDiff || "no preview"}).</p>
                  ) : diff.hunks.length === 0 ? (
                    <p className="py-4 text-slate-400">No textual hunks to display.</p>
                  ) : (
                    <div className="flex flex-col gap-3">
                      {diff.truncated && (
                        <div className="rounded border border-amber-500/40 bg-amber-950/30 px-2.5 py-1 text-[11px] text-amber-200">
                          Diff output truncated cleanly for preview.
                        </div>
                      )}
                      {diff.hunks.map((hunk, hunkIdx) => (
                        <div
                          key={`${hunk.header}-${hunkIdx}`}
                          className="overflow-hidden rounded-lg border border-slate-800"
                        >
                          <div className="bg-slate-900 px-2.5 py-1 text-[11px] text-sky-300">
                            {hunk.header}
                          </div>

                          {layoutMode === "unified" ? (
                            <div className="divide-y divide-slate-900/60">
                              {hunk.lines.map((line, lineIdx) => {
                                const prefix =
                                  line.type === "add"
                                    ? "+"
                                    : line.type === "del"
                                      ? "-"
                                      : line.type === "meta"
                                        ? "\\"
                                        : " ";
                                return (
                                  <div
                                    key={lineIdx}
                                    className={`grid grid-cols-[2.5rem_2.5rem_1rem_1fr] items-baseline px-1.5 py-0.5 ${lineToneClass(line)}`}
                                  >
                                    <span className="select-none pr-1 text-right text-[11px] text-slate-500">
                                      {line.oldLineNumber ?? ""}
                                    </span>
                                    <span className="select-none pr-1 text-right text-[11px] text-slate-500">
                                      {line.newLineNumber ?? ""}
                                    </span>
                                    <span className="select-none">{prefix}</span>
                                    <span className="whitespace-pre-wrap break-all">
                                      {line.content}
                                    </span>
                                  </div>
                                );
                              })}
                            </div>
                          ) : (
                            <div className="divide-y divide-slate-900/60" data-testid="split-diff-view">
                              {buildSplitRows(hunk).map((row, rowIdx) => (
                                <div key={rowIdx} className="grid grid-cols-2 divide-x divide-slate-800">
                                  <div
                                    className={`grid grid-cols-[2.5rem_1fr] px-1.5 py-0.5 ${lineToneClass(row.left)}`}
                                  >
                                    <span className="select-none pr-1 text-right text-[11px] text-slate-500">
                                      {row.left?.oldLineNumber ?? ""}
                                    </span>
                                    <span className="whitespace-pre-wrap break-all">
                                      {row.left?.content ?? ""}
                                    </span>
                                  </div>
                                  <div
                                    className={`grid grid-cols-[2.5rem_1fr] px-1.5 py-0.5 ${lineToneClass(row.right)}`}
                                  >
                                    <span className="select-none pr-1 text-right text-[11px] text-slate-500">
                                      {row.right?.newLineNumber ?? ""}
                                    </span>
                                    <span className="whitespace-pre-wrap break-all">
                                      {row.right?.content ?? ""}
                                    </span>
                                  </div>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </>
            ) : (
              <p className="py-6 text-center text-xs text-slate-400">
                No pending file changes in this repository.
              </p>
            )}
          </div>
        </div>
        )}
      </section>
    </div>
  );
}
