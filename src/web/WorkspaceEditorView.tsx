import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import type {
  AttachedResource,
  ExplorerFileResponse,
  GitFileDiffResponse,
  GitRepoStatusResponse,
  ResourceZone
} from "../shared/chat.js";
import {
  fetchGitFileDiff,
  fetchRepoFile,
  fetchResourceFile,
  revertGitFile,
  saveRepoFile
} from "./chatClient.js";
import { type DiffLayoutMode, GitDiffBody } from "./gitDiffUtils.js";
import { IconButton } from "./IconButton.js";
import { TerminalIcon, XIcon } from "./icons.js";
import { MarkdownContent } from "./MarkdownContent.js";
import { attachedResourceFallbacks, type ExplorerFileTarget } from "./workspaceLinks.js";

const CodeMirrorViewer = lazy(() =>
  import("./CodeMirrorViewer.js").then((mod) => ({ default: mod.CodeMirrorViewer }))
);
const RepoTerminal = lazy(() =>
  import("./RepoTerminal.js").then((mod) => ({ default: mod.RepoTerminal }))
);

export type EditorTabMode = "code" | "diff";

export interface WorkspaceEditorTarget {
  zone: ResourceZone;
  repoName?: string;
  path: string;
  lineStart?: number;
  lineEnd?: number;
  mode?: EditorTabMode;
  requestId?: number;
}

export interface WorkspaceEditorViewProps {
  repoName: string | null;
  attachedResources?: AttachedResource[];
  isTurnActive?: boolean;
  refreshToken?: number;
  target: WorkspaceEditorTarget | null;
  terminalOpen: boolean;
  onToggleTerminal: (open: boolean) => void;
  onBackToChat: () => void;
  onAttachToChat?: (resource: AttachedResource) => void;
  onFileSaved?: (savedPath: string) => void;
  onFileReverted?: (status: GitRepoStatusResponse) => void;
  onFileNotFound?: (message: string) => void;
  onActiveFileChange?: (fileKey: string | null, diffPath: string | null) => void;
}

interface OpenWorkspaceTab {
  key: string;
  file: ExplorerFileResponse;
  highlightLines: { start: number; end?: number } | null;
  viewMode: EditorTabMode;
  mdMode: "code" | "preview";
  editing: boolean;
  draftContent: string;
}

function isBlockedWritePath(relPath: string): boolean {
  return relPath
    .split("/")
    .some(
      (segment) =>
        segment.startsWith(".") ||
        segment.toLowerCase() === ".git" ||
        segment.toLowerCase().startsWith(".env")
    );
}

function buildTabKey(zone: ResourceZone, repoName: string | undefined, filePath: string): string {
  return `${zone}:${repoName ?? ""}:${filePath}`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KiB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

/**
 * Unified main-area Workspace Editor & Diff view paired with the bottom jailed
 * Docker Terminal. Activated by clicking Files, Source Control, or file links.
 */
export function WorkspaceEditorView({
  repoName,
  attachedResources = [],
  isTurnActive = false,
  refreshToken = 0,
  target,
  terminalOpen,
  onToggleTerminal,
  onBackToChat,
  onAttachToChat,
  onFileSaved,
  onFileReverted,
  onFileNotFound,
  onActiveFileChange
}: WorkspaceEditorViewProps) {
  const [tabs, setTabs] = useState<OpenWorkspaceTab[]>([]);
  const [activeTabKey, setActiveTabKey] = useState<string | null>(null);
  const [loadingFile, setLoadingFile] = useState<boolean>(false);
  const [savingFile, setSavingFile] = useState<boolean>(false);
  const [saveNotice, setSaveNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [diffByPath, setDiffByPath] = useState<Record<string, GitFileDiffResponse>>({});
  const [loadingDiff, setLoadingDiff] = useState<boolean>(false);
  const [layoutMode, setLayoutMode] = useState<DiffLayoutMode>("unified");
  const [confirmingRevertPath, setConfirmingRevertPath] = useState<string | null>(null);
  const [isReverting, setIsReverting] = useState<boolean>(false);

  const openFileTab = useCallback(
    async (req: WorkspaceEditorTarget, notifyNotFound = false) => {
      const requestedMode: EditorTabMode = req.mode ?? "code";
      const isPrimaryRepo =
        req.zone === "repos" &&
        repoName !== null &&
        (!req.repoName || req.repoName === repoName);

      // Deleted files in git diff won't exist on disk; still open an empty synthetic tab in diff mode.
      setLoadingFile(true);
      setError(null);
      setConfirmingRevertPath(null);
      try {
        let file: ExplorerFileResponse;
        try {
          file = isPrimaryRepo
            ? await fetchRepoFile(repoName, req.path)
            : await fetchResourceFile(
                req.zone,
                req.zone === "repos" &&
                  req.repoName &&
                  !req.path.startsWith(`${req.repoName}/`)
                  ? `${req.repoName}/${req.path}`
                  : req.path
              );
        } catch (fileErr) {
          // Relative chat links may point into an attached read-only directory.
          let resolved: ExplorerFileResponse | null = null;
          if (requestedMode !== "diff" && (isPrimaryRepo || req.zone === "context")) {
            for (const cand of attachedResourceFallbacks(attachedResources, req.path)) {
              try {
                resolved = await fetchResourceFile(cand.zone, cand.path);
                break;
              } catch {
                // try next candidate
              }
            }
          }
          if (resolved) {
            file = resolved;
          } else if (requestedMode === "diff" && isPrimaryRepo) {
            file = {
              zone: "repos",
              repoName,
              path: req.path,
              language: "text",
              sizeBytes: 0,
              truncated: false,
              isBinary: false,
              content: ""
            };
          } else {
            throw fileErr;
          }
        }

        const tabKey = buildTabKey(file.zone, file.repoName, file.path);
        const highlightLines = req.lineStart
          ? {
              start: req.lineStart,
              ...(req.lineEnd ? { end: req.lineEnd } : {})
            }
          : null;

        setTabs((prev) => {
          const existingIndex = prev.findIndex((t) => t.key === tabKey);
          if (existingIndex !== -1) {
            const next = [...prev];
            const existing = next[existingIndex]!;
            next[existingIndex] = {
              ...existing,
              file: existing.editing ? existing.file : file,
              viewMode: req.mode ?? existing.viewMode,
              highlightLines
            };
            return next;
          }
          return [
            ...prev,
            {
              key: tabKey,
              file,
              highlightLines,
              viewMode: requestedMode,
              mdMode: "code",
              editing: false,
              draftContent: file.content
            }
          ];
        });
        setActiveTabKey(tabKey);
      } catch (err) {
        const message = err instanceof Error ? err.message : "Failed to open file";
        setError(message);
        if (notifyNotFound) {
          onFileNotFound?.("File not found in active repository or attached resources");
        }
      } finally {
        setLoadingFile(false);
      }
    },
    [repoName, attachedResources, onFileNotFound]
  );

  // Reset open tabs when switching session repositories
  useEffect(() => {
    setTabs([]);
    setActiveTabKey(null);
    setDiffByPath({});
    setConfirmingRevertPath(null);
  }, [repoName]);

  // Open explicit requested target
  useEffect(() => {
    if (!target) {
      return;
    }
    void openFileTab(target, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target]);

  const activeTab = tabs.find((t) => t.key === activeTabKey) ?? tabs[0] ?? null;
  const activeTabId = activeTab?.key ?? null;
  const activeTabViewMode = activeTab?.viewMode ?? null;
  const activeTabPath = activeTab?.file.path ?? null;

  const onActiveFileChangeRef = useRef(onActiveFileChange);
  onActiveFileChangeRef.current = onActiveFileChange;

  const isPrimaryRepoTab = Boolean(
    repoName &&
      activeTab &&
      activeTab.file.zone === "repos" &&
      activeTab.file.repoName === repoName
  );

  useEffect(() => {
    onActiveFileChangeRef.current?.(
      activeTabId,
      isPrimaryRepoTab && activeTabViewMode === "diff" ? activeTabPath : null
    );
  }, [activeTabId, activeTabViewMode, activeTabPath, isPrimaryRepoTab]);

  // Load diff whenever active tab is in Diff mode
  useEffect(() => {
    if (!repoName || !activeTabPath || !isPrimaryRepoTab || activeTabViewMode !== "diff") {
      return;
    }
    const targetPath = activeTabPath;
    const controller = new AbortController();
    setLoadingDiff(true);
    setError(null);
    void (async () => {
      try {
        const nextDiff = await fetchGitFileDiff(repoName, targetPath, controller.signal);
        if (!controller.signal.aborted) {
          setDiffByPath((prev) => ({ ...prev, [targetPath]: nextDiff }));
        }
      } catch (err) {
        if (
          !controller.signal.aborted &&
          !(err instanceof DOMException && err.name === "AbortError")
        ) {
          setError(err instanceof Error ? err.message : "Failed to load file diff");
        }
      } finally {
        if (!controller.signal.aborted) {
          setLoadingDiff(false);
        }
      }
    })();

    return () => controller.abort();
  }, [repoName, activeTabPath, activeTabViewMode, isPrimaryRepoTab, refreshToken]);

  const handleCloseTab = (keyToClose: string) => {
    setTabs((prev) => {
      const next = prev.filter((item) => item.key !== keyToClose);
      if (activeTabKey === keyToClose) {
        setActiveTabKey(next.at(-1)?.key ?? null);
      }
      return next;
    });
  };

  const setActiveViewMode = (mode: EditorTabMode) => {
    if (!activeTab) {
      return;
    }
    setConfirmingRevertPath(null);
    setTabs((prev) =>
      prev.map((item) =>
        item.key === activeTab.key
          ? {
              ...item,
              viewMode: mode,
              editing: mode === "diff" ? false : item.editing
            }
          : item
      )
    );
  };

  const setActiveTabMarkdownMode = (mode: "code" | "preview") => {
    if (!activeTab) {
      return;
    }
    setTabs((prev) =>
      prev.map((item) => (item.key === activeTab.key ? { ...item, mdMode: mode } : item))
    );
  };

  const canEditActiveTab = Boolean(
    isPrimaryRepoTab &&
      activeTab &&
      !activeTab.file.isBinary &&
      !activeTab.file.truncated &&
      !isBlockedWritePath(activeTab.file.path)
  );
  const isActiveTabDirty = Boolean(
    activeTab && activeTab.editing && activeTab.draftContent !== activeTab.file.content
  );

  const handleToggleEdit = (enable: boolean) => {
    if (!activeTab || !canEditActiveTab) {
      return;
    }
    setError(null);
    setSaveNotice(null);
    setTabs((prev) =>
      prev.map((item) =>
        item.key === activeTab.key
          ? {
              ...item,
              viewMode: "code",
              editing: enable,
              mdMode: enable ? "code" : item.mdMode,
              draftContent: item.file.content
            }
          : item
      )
    );
  };

  const handleDraftChange = (nextValue: string) => {
    if (!activeTab) {
      return;
    }
    setSaveNotice(null);
    setTabs((prev) =>
      prev.map((item) =>
        item.key === activeTab.key ? { ...item, draftContent: nextValue } : item
      )
    );
  };

  const handleSaveActiveTab = async () => {
    if (
      !activeTab ||
      !repoName ||
      !canEditActiveTab ||
      !activeTab.editing ||
      isTurnActive ||
      savingFile ||
      !isActiveTabDirty
    ) {
      return;
    }
    setSavingFile(true);
    setError(null);
    setSaveNotice(null);
    const targetKey = activeTab.key;
    const targetPath = activeTab.file.path;
    const nextContent = activeTab.draftContent;
    try {
      const saved = await saveRepoFile(repoName, {
        path: targetPath,
        content: nextContent
      });
      setTabs((prev) =>
        prev.map((item) =>
          item.key === targetKey
            ? {
                ...item,
                file: {
                  ...item.file,
                  content: nextContent,
                  sizeBytes: saved.sizeBytes
                }
              }
            : item
        )
      );
      setSaveNotice(`Saved ${saved.path}`);
      onFileSaved?.(saved.path);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save repository file");
    } finally {
      setSavingFile(false);
    }
  };

  const handleConfirmRevert = async (targetPath: string) => {
    if (!repoName || isTurnActive || isReverting) {
      return;
    }
    setIsReverting(true);
    setError(null);
    setSaveNotice(null);
    try {
      const res = await revertGitFile(repoName, targetPath);
      setConfirmingRevertPath(null);
      setSaveNotice(`Reverted ${targetPath}.`);
      setDiffByPath((prev) => {
        const next = { ...prev };
        delete next[targetPath];
        return next;
      });
      // Refresh open tab content if still on disk
      try {
        const fresh = await fetchRepoFile(repoName, targetPath);
        setTabs((prev) =>
          prev.map((item) =>
            item.file.zone === "repos" && item.file.path === targetPath
              ? { ...item, file: fresh, draftContent: fresh.content, editing: false }
              : item
          )
        );
      } catch {
        // Untracked file removed on revert
        setTabs((prev) =>
          prev.filter(
            (item) => !(item.file.zone === "repos" && item.file.path === targetPath)
          )
        );
      }
      onFileReverted?.(res.status);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to revert file");
    } finally {
      setIsReverting(false);
    }
  };

  const handleOpenInternalLink = (linkTarget: ExplorerFileTarget) => {
    void openFileTab({ ...linkTarget, mode: "code" }, true);
  };

  const activeDiff =
    activeTab && isPrimaryRepoTab ? (diffByPath[activeTab.file.path] ?? null) : null;

  return (
    <section
      aria-label="Workspace Editor"
      className="flex min-h-0 flex-1 flex-col overflow-hidden bg-[#111114]"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 bg-zinc-950/80 px-2.5 py-1.5">
        <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto">
          <button
            type="button"
            aria-label="Back to chat"
            onClick={onBackToChat}
            className="min-h-8 shrink-0 cursor-pointer rounded-md border border-zinc-800 bg-zinc-900 px-2.5 py-1 text-xs font-medium text-zinc-200 transition hover:border-zinc-700 hover:text-white focus-visible:ring-2 focus-visible:ring-sky-400"
          >
            ← Back to Chat
          </button>

          {tabs.map((tab) => {
            const isActive = activeTab?.key === tab.key;
            const baseName = tab.file.path.split("/").pop() ?? tab.file.path;
            return (
              <div
                key={tab.key}
                className={`inline-flex shrink-0 items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs ${
                  isActive
                    ? "border-zinc-700 bg-zinc-800 text-zinc-100"
                    : "border-zinc-800/70 bg-zinc-900/60 text-zinc-400 hover:text-zinc-200"
                }`}
              >
                <button
                  type="button"
                  onClick={() => setActiveTabKey(tab.key)}
                  className="cursor-pointer truncate font-mono text-[11px]"
                  title={tab.file.path}
                >
                  {baseName}
                  {tab.editing && tab.draftContent !== tab.file.content ? " •" : ""}
                </button>
                <button
                  type="button"
                  aria-label={`Close ${baseName}`}
                  onClick={() => handleCloseTab(tab.key)}
                  className="inline-flex cursor-pointer items-center text-zinc-500 hover:text-zinc-200"
                >
                  <XIcon className="h-3 w-3" />
                </button>
              </div>
            );
          })}
        </div>

        {repoName !== null && (
          <IconButton
            label="Terminal"
            tooltip={terminalOpen ? "Hide terminal" : "Open jailed terminal"}
            active={terminalOpen}
            aria-pressed={terminalOpen}
            size="sm"
            onClick={() => onToggleTerminal(!terminalOpen)}
          >
            <TerminalIcon />
          </IconButton>
        )}
      </div>

      {error && (
        <div
          role="alert"
          className="mx-3 mt-2 rounded-lg border border-rose-500/40 bg-rose-950/30 px-3 py-2 text-xs text-rose-200"
        >
          {error}
        </div>
      )}

      {activeTab ? (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 px-3 py-2 text-xs">
            <div className="flex min-w-0 items-center gap-2">
              <span className="truncate font-mono text-[11px] text-zinc-300">
                {activeTab.file.path}
              </span>
              <span className="rounded border border-zinc-700 bg-zinc-900 px-1.5 py-0.5 text-[10px] text-zinc-400">
                {activeTab.viewMode === "diff"
                  ? "Diff"
                  : activeTab.editing
                    ? "Editing"
                    : "Read-only"}
              </span>
              {isActiveTabDirty && (
                <span className="text-[11px] font-medium text-amber-300">• Modified</span>
              )}
              {saveNotice && (
                <span role="status" className="text-[11px] text-emerald-300">
                  {saveNotice}
                </span>
              )}
              <span className="text-[10px] text-zinc-500">
                {formatBytes(activeTab.file.sizeBytes)}
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              {isPrimaryRepoTab && (
                <div
                  role="group"
                  aria-label="Editor view mode"
                  className="inline-flex rounded-md border border-zinc-800 bg-zinc-900 p-0.5 text-[11px]"
                >
                  <button
                    type="button"
                    aria-pressed={activeTab.viewMode === "diff"}
                    onClick={() => setActiveViewMode("diff")}
                    className={`cursor-pointer rounded px-2 py-0.5 ${
                      activeTab.viewMode === "diff"
                        ? "bg-zinc-800 font-medium text-zinc-100"
                        : "text-zinc-400 hover:text-zinc-200"
                    }`}
                  >
                    Diff
                  </button>
                  <button
                    type="button"
                    aria-pressed={activeTab.viewMode === "code"}
                    onClick={() => setActiveViewMode("code")}
                    className={`cursor-pointer rounded px-2 py-0.5 ${
                      activeTab.viewMode === "code"
                        ? "bg-zinc-800 font-medium text-zinc-100"
                        : "text-zinc-400 hover:text-zinc-200"
                    }`}
                  >
                    Code
                  </button>
                </div>
              )}

              {activeTab.viewMode === "diff" && isPrimaryRepoTab ? (
                <>
                  <div
                    className="inline-flex rounded-md border border-zinc-800 bg-zinc-900 p-0.5 text-[11px]"
                    role="group"
                    aria-label="Diff view layout"
                  >
                    <button
                      type="button"
                      aria-pressed={layoutMode === "unified"}
                      onClick={() => setLayoutMode("unified")}
                      className={`cursor-pointer rounded px-2 py-0.5 ${
                        layoutMode === "unified"
                          ? "bg-zinc-800 font-medium text-zinc-100"
                          : "text-zinc-400 hover:text-zinc-200"
                      }`}
                    >
                      Unified View
                    </button>
                    <button
                      type="button"
                      aria-pressed={layoutMode === "split"}
                      onClick={() => setLayoutMode("split")}
                      className={`cursor-pointer rounded px-2 py-0.5 ${
                        layoutMode === "split"
                          ? "bg-zinc-800 font-medium text-zinc-100"
                          : "text-zinc-400 hover:text-zinc-200"
                      }`}
                    >
                      Split View
                    </button>
                  </div>

                  {confirmingRevertPath === activeTab.file.path ? (
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        disabled={isTurnActive || isReverting}
                        onClick={() => void handleConfirmRevert(activeTab.file.path)}
                        className="cursor-pointer rounded-md bg-rose-500 px-2.5 py-1 text-[11px] font-semibold text-zinc-950 hover:bg-rose-400 disabled:opacity-50"
                      >
                        {isReverting ? "Reverting…" : "Confirm Revert"}
                      </button>
                      <button
                        type="button"
                        disabled={isReverting}
                        onClick={() => setConfirmingRevertPath(null)}
                        className="cursor-pointer rounded-md border border-zinc-700 px-2 py-1 text-[11px] text-zinc-300 hover:border-zinc-500"
                      >
                        Cancel
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      disabled={isTurnActive || isReverting}
                      onClick={() => setConfirmingRevertPath(activeTab.file.path)}
                      className="cursor-pointer rounded-md border border-rose-500/40 bg-rose-500/15 px-2.5 py-1 text-[11px] font-medium text-rose-200 hover:bg-rose-500/25 disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      Revert File
                    </button>
                  )}
                </>
              ) : (
                <>
                  {canEditActiveTab && !activeTab.editing && (
                    <button
                      type="button"
                      disabled={isTurnActive}
                      onClick={() => handleToggleEdit(true)}
                      className="cursor-pointer rounded-md border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-[11px] font-medium text-zinc-200 hover:border-zinc-500 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      Edit
                    </button>
                  )}
                  {canEditActiveTab && activeTab.editing && (
                    <>
                      <button
                        type="button"
                        disabled={isTurnActive || savingFile || !isActiveTabDirty}
                        onClick={() => void handleSaveActiveTab()}
                        className="cursor-pointer rounded-md border border-sky-500/40 bg-sky-500/15 px-2.5 py-1 text-[11px] font-medium text-sky-200 hover:bg-sky-500/25 disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        {savingFile ? "Saving…" : "Save"}
                      </button>
                      <button
                        type="button"
                        disabled={savingFile}
                        onClick={() => handleToggleEdit(false)}
                        className="cursor-pointer rounded-md border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-[11px] text-zinc-300 hover:border-zinc-500 disabled:opacity-50"
                      >
                        Discard
                      </button>
                    </>
                  )}
                  {activeTab.file.language === "markdown" &&
                    !activeTab.file.isBinary &&
                    !activeTab.editing && (
                      <div className="inline-flex rounded-md border border-zinc-800 bg-zinc-900 p-0.5 text-[11px]">
                        <button
                          type="button"
                          onClick={() => setActiveTabMarkdownMode("code")}
                          className={`cursor-pointer rounded px-2 py-0.5 ${
                            activeTab.mdMode === "code"
                              ? "bg-zinc-800 font-medium text-zinc-100"
                              : "text-zinc-400"
                          }`}
                        >
                          Code
                        </button>
                        <button
                          type="button"
                          onClick={() => setActiveTabMarkdownMode("preview")}
                          className={`cursor-pointer rounded px-2 py-0.5 ${
                            activeTab.mdMode === "preview"
                              ? "bg-zinc-800 font-medium text-zinc-100"
                              : "text-zinc-400"
                          }`}
                        >
                          Preview
                        </button>
                      </div>
                    )}
                </>
              )}

              {onAttachToChat && (
                <button
                  type="button"
                  onClick={() =>
                    onAttachToChat({
                      zone: activeTab.file.zone,
                      path:
                        activeTab.file.zone === "repos" &&
                        activeTab.file.repoName &&
                        !activeTab.file.path.startsWith(`${activeTab.file.repoName}/`)
                          ? `${activeTab.file.repoName}/${activeTab.file.path}`
                          : activeTab.file.path,
                      kind: "file"
                    })
                  }
                  className="cursor-pointer rounded-md border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-[11px] text-zinc-200 hover:border-zinc-500"
                >
                  Attach to Chat
                </button>
              )}
            </div>
          </div>

          {activeTab.viewMode === "diff" ? (
            <div className="min-h-0 flex-1 overflow-auto p-3 font-mono text-xs">
              {loadingDiff && !activeDiff ? (
                <p className="py-4 text-zinc-400">Loading diff…</p>
              ) : !activeDiff ? (
                <p className="py-4 text-zinc-400">No diff available for this file.</p>
              ) : (
                <GitDiffBody diff={activeDiff} layoutMode={layoutMode} />
              )}
            </div>
          ) : (
            <>
              {activeTab.file.truncated && (
                <div className="border-b border-amber-500/30 bg-amber-950/30 px-3 py-1.5 text-[11px] text-amber-200">
                  File exceeds 512 KiB; showing the first 512 KiB read-only.
                </div>
              )}

              {activeTab.file.isBinary ? (
                <div className="flex flex-1 items-center justify-center p-8 text-xs text-zinc-400">
                  Binary file preview is not supported ({formatBytes(activeTab.file.sizeBytes)}).
                </div>
              ) : activeTab.file.language === "markdown" &&
                activeTab.mdMode === "preview" &&
                !activeTab.editing ? (
                <div className="min-h-0 flex-1 overflow-y-auto p-4 text-sm text-zinc-200">
                  <MarkdownContent
                    content={activeTab.file.content}
                    isStreaming={false}
                    activeRepoName={repoName}
                    onOpenExplorerFile={handleOpenInternalLink}
                  />
                </div>
              ) : (
                <div
                  className="min-h-0 flex-1 overflow-hidden"
                  title={
                    canEditActiveTab && !activeTab.editing && !isTurnActive
                      ? "Double-click to edit"
                      : undefined
                  }
                  onDoubleClick={() => {
                    if (canEditActiveTab && !activeTab.editing && !isTurnActive) {
                      handleToggleEdit(true);
                    }
                  }}
                >
                  <Suspense
                    fallback={
                      <pre className="h-full overflow-auto p-4 font-mono text-xs text-zinc-300">
                        {activeTab.editing ? activeTab.draftContent : activeTab.file.content}
                      </pre>
                    }
                  >
                    <CodeMirrorViewer
                      value={activeTab.editing ? activeTab.draftContent : activeTab.file.content}
                      language={activeTab.file.language}
                      editable={Boolean(canEditActiveTab && activeTab.editing && !isTurnActive)}
                      highlightLines={activeTab.highlightLines}
                      onChange={handleDraftChange}
                      onSaveShortcut={() => void handleSaveActiveTab()}
                    />
                  </Suspense>
                </div>
              )}
            </>
          )}
        </div>
      ) : (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center text-xs text-zinc-400">
          <p>
            {loadingFile
              ? "Loading file…"
              : "Select a file from Files or a changed file from Source Control to inspect code or diffs."}
          </p>
          {repoName !== null && !terminalOpen && (
            <button
              type="button"
              onClick={() => onToggleTerminal(true)}
              className="min-h-8 cursor-pointer rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1 text-xs font-medium text-zinc-200 hover:border-zinc-500 hover:text-white"
            >
              Open Terminal
            </button>
          )}
        </div>
      )}

      {repoName !== null && terminalOpen && (
        <div className="h-64 shrink-0 border-t border-zinc-800 sm:h-72">
          <Suspense
            fallback={
              <div className="flex h-full items-center justify-center bg-[#0d0d10] text-xs text-zinc-400">
                Starting jailed terminal…
              </div>
            }
          >
            <RepoTerminal repoName={repoName} onClose={() => onToggleTerminal(false)} />
          </Suspense>
        </div>
      )}
    </section>
  );
}

export default WorkspaceEditorView;
