import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import type { GitRepoStatusResponse } from "../shared/chat.js";
import { fetchGitStatus, fetchRepoRemote, pullRepoFastForward } from "./chatClient.js";
import { KIND_BADGE_STYLE } from "./gitDiffUtils.js";
import { IconButton } from "./IconButton.js";
import { RefreshCwIcon, XIcon } from "./icons.js";

const GitHubActionSheet = lazy(() =>
  import("./GitHubActionSheet.js").then((mod) => ({ default: mod.GitHubActionSheet }))
);

export interface SourceControlSidebarProps {
  repoName: string | null;
  isTurnActive: boolean;
  refreshToken?: number;
  selectedDiffPath?: string | null;
  onSelectChangedFile: (filePath: string) => void;
  onAutoSelectFirstFile?: (filePath: string) => void;
  onStatusLoaded?: (status: GitRepoStatusResponse) => void;
  onCloseMobile?: () => void;
}

/**
 * Left-rail Source Control panel listing branch/sync state, dirty files clickable
 * straight into WorkspaceEditorView Diff mode, and inline Commit/Push/PR actions.
 */
export function SourceControlSidebar({
  repoName,
  isTurnActive,
  refreshToken = 0,
  selectedDiffPath = null,
  onSelectChangedFile,
  onAutoSelectFirstFile,
  onStatusLoaded,
  onCloseMobile
}: SourceControlSidebarProps) {
  const [status, setStatus] = useState<GitRepoStatusResponse | null>(null);
  const [subTab, setSubTab] = useState<"changes" | "github">("changes");
  const [loadingStatus, setLoadingStatus] = useState<boolean>(false);
  const [isSyncing, setIsSyncing] = useState<boolean>(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const selectedDiffPathRef = useRef(selectedDiffPath);
  selectedDiffPathRef.current = selectedDiffPath;
  const onAutoSelectFirstFileRef = useRef(onAutoSelectFirstFile);
  onAutoSelectFirstFileRef.current = onAutoSelectFirstFile;
  const onStatusLoadedRef = useRef(onStatusLoaded);
  onStatusLoadedRef.current = onStatusLoaded;

  const loadStatus = useCallback(
    async (signal?: AbortSignal) => {
      if (!repoName) {
        setStatus(null);
        return;
      }
      setLoadingStatus(true);
      setErrorMessage(null);
      try {
        const nextStatus = await fetchGitStatus(repoName, signal);
        if (signal?.aborted) {
          return;
        }
        setStatus(nextStatus);
        onStatusLoadedRef.current?.(nextStatus);
        if (!selectedDiffPathRef.current && nextStatus.files.length > 0) {
          onAutoSelectFirstFileRef.current?.(nextStatus.files[0]!.path);
        }
      } catch (err) {
        if (!signal?.aborted && !(err instanceof DOMException && err.name === "AbortError")) {
          setErrorMessage(err instanceof Error ? err.message : "Failed to load Git status");
        }
      } finally {
        if (!signal?.aborted) {
          setLoadingStatus(false);
        }
      }
    },
    [repoName]
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadStatus(controller.signal);
    return () => {
      controller.abort();
    };
  }, [repoName, refreshToken, loadStatus]);

  const handleSync = async () => {
    if (!repoName || isSyncing) {
      return;
    }
    setIsSyncing(true);
    setErrorMessage(null);
    setNotice(null);
    try {
      const fetchRes = await fetchRepoRemote(repoName, { force: true });
      let nextStatus = fetchRes.status;
      if (!isTurnActive && nextStatus.clean && nextStatus.behind > 0 && nextStatus.upstream) {
        const pullRes = await pullRepoFastForward(repoName);
        nextStatus = pullRes.status;
        setNotice(
          pullRes.updated
            ? `Pulled ${nextStatus.branch ?? "branch"} (ff-only).`
            : "Repository is up to date."
        );
      } else if (nextStatus.behind > 0 && !nextStatus.clean) {
        setNotice(`Fetched remote: ↓${nextStatus.behind} behind (dirty tree).`);
      } else if (nextStatus.behind > 0 && nextStatus.ahead > 0) {
        setNotice(`Diverged (↑${nextStatus.ahead} ↓${nextStatus.behind}).`);
      } else {
        setNotice("Remote status fetched.");
      }
      setStatus(nextStatus);
      onStatusLoaded?.(nextStatus);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Failed to sync repository");
    } finally {
      setIsSyncing(false);
    }
  };

  return (
    <section
      aria-label="Source Control"
      className="flex min-h-0 flex-1 flex-col gap-2.5 text-xs text-zinc-100"
    >
      <div className="flex items-center justify-between gap-2 px-1">
        <div className="min-w-0">
          <h2 className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
            Source Control
          </h2>
          {repoName && status && (
            <div className="mt-0.5 flex flex-wrap items-center gap-1.5 font-mono text-[11px] text-zinc-300">
              <span className="truncate text-emerald-300">{status.branch ?? "Detached"}</span>
              {status.ahead > 0 && <span className="text-sky-300 tabular-nums">↑{status.ahead}</span>}
              {status.behind > 0 && (
                <span className="text-amber-300 tabular-nums">↓{status.behind}</span>
              )}
            </div>
          )}
        </div>

        <div className="flex items-center gap-1">
          {repoName && (
            <>
              <IconButton
                label="Sync"
                tooltip={isSyncing ? "Syncing repository…" : "Sync repository"}
                size="sm"
                disabled={isSyncing}
                onClick={() => void handleSync()}
              >
                <RefreshCwIcon
                  className={`h-3.5 w-3.5 shrink-0 ${isSyncing ? "motion-safe:animate-spin" : ""}`}
                />
              </IconButton>
              <IconButton
                label={loadingStatus ? "Refreshing" : "Refresh"}
                tooltip="Refresh Git status"
                size="sm"
                disabled={loadingStatus}
                onClick={() => void loadStatus()}
              >
                <RefreshCwIcon
                  className={`h-3.5 w-3.5 shrink-0 ${loadingStatus ? "motion-safe:animate-spin" : ""}`}
                />
              </IconButton>
            </>
          )}
          {onCloseMobile && (
            <IconButton
              label="Close sidebar"
              tooltip="Close sidebar"
              size="sm"
              onClick={onCloseMobile}
              className="lg:hidden"
            >
              <XIcon />
            </IconButton>
          )}
        </div>
      </div>

      {!repoName ? (
        <p className="px-1 text-xs text-zinc-400">
          Read-only context sessions have no writable Git repository.
        </p>
      ) : (
        <>
          <div
            role="group"
            aria-label="Source Control view"
            className="grid grid-cols-2 rounded-lg border border-zinc-800 bg-zinc-900/90 p-0.5"
          >
            <button
              type="button"
              aria-pressed={subTab === "changes"}
              onClick={() => setSubTab("changes")}
              className={`min-h-8 cursor-pointer rounded-md px-2 py-1 text-[11px] font-medium transition ${
                subTab === "changes"
                  ? "bg-zinc-800 text-zinc-100"
                  : "text-zinc-400 hover:text-zinc-200"
              }`}
            >
              Changes ({status?.files.length ?? 0})
            </button>
            <button
              type="button"
              aria-pressed={subTab === "github"}
              onClick={() => setSubTab("github")}
              className={`min-h-8 cursor-pointer rounded-md px-2 py-1 text-[11px] font-medium transition ${
                subTab === "github"
                  ? "bg-zinc-800 text-zinc-100"
                  : "text-zinc-400 hover:text-zinc-200"
              }`}
            >
              Commit / Push / PR
            </button>
          </div>

          {errorMessage && (
            <div
              role="alert"
              className="rounded-lg border border-rose-500/40 bg-rose-950/30 px-2.5 py-1.5 text-[11px] text-rose-200"
            >
              {errorMessage}
            </div>
          )}

          {notice && (
            <div
              role="status"
              className="rounded-lg border border-emerald-500/40 bg-emerald-950/30 px-2.5 py-1.5 text-[11px] text-emerald-200"
            >
              {notice}
            </div>
          )}

          <div className="min-h-0 flex-1 overflow-y-auto pr-0.5">
            {subTab === "github" ? (
              <Suspense
                fallback={
                  <p className="p-2 text-xs text-zinc-400">Loading Commit / Push / PR tools…</p>
                }
              >
                <GitHubActionSheet
                  repoName={repoName}
                  isTurnActive={isTurnActive}
                  hasLocalChanges={Boolean(status && status.files.length > 0)}
                  changedFiles={status?.files ?? []}
                  onStatusUpdated={(nextStatus) => {
                    setStatus(nextStatus);
                    onStatusLoaded?.(nextStatus);
                  }}
                />
              </Suspense>
            ) : loadingStatus && !status ? (
              <p className="px-1 py-2 text-xs text-zinc-400">Loading repository status…</p>
            ) : !status || status.files.length === 0 ? (
              <p className="px-1 py-2 text-xs text-zinc-400">Working tree clean.</p>
            ) : (
              <div className="flex flex-col gap-1">
                {status.files.map((file) => {
                  const isSelected = file.path === selectedDiffPath;
                  return (
                    <button
                      key={file.path}
                      type="button"
                      aria-pressed={isSelected}
                      onClick={() => onSelectChangedFile(file.path)}
                      className={`flex min-h-10 w-full cursor-pointer items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-left text-xs transition focus-visible:ring-2 focus-visible:ring-sky-400 ${
                        isSelected
                          ? "border-sky-500/50 bg-sky-500/15 text-sky-100"
                          : "border-transparent bg-zinc-900/70 text-zinc-300 hover:border-zinc-700"
                      }`}
                    >
                      <span className="truncate font-mono text-[11px]">{file.path}</span>
                      <span
                        className={`shrink-0 rounded border px-1.5 py-0.5 text-[10px] uppercase ${KIND_BADGE_STYLE[file.kind]}`}
                      >
                        {file.kind}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </>
      )}
    </section>
  );
}
