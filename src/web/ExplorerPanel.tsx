import { lazy, type ReactElement, Suspense, useCallback, useEffect, useState } from "react";
import type {
  AttachedResource,
  ExplorerFileResponse,
  ExplorerTreeEntry,
  ResourceEntry,
  ResourceZone
} from "../shared/chat.js";
import {
  fetchRepoFile,
  fetchRepoTree,
  fetchResourceFile,
  fetchResources
} from "./chatClient.js";
import { MarkdownContent } from "./MarkdownContent.js";

const CodeMirrorViewer = lazy(() =>
  import("./CodeMirrorViewer.js").then((mod) => ({ default: mod.CodeMirrorViewer }))
);

export interface ExplorerTargetRequest {
  zone: ResourceZone;
  repoName?: string;
  path: string;
  lineStart?: number;
  lineEnd?: number;
  requestId?: number;
}

export interface ExplorerPanelProps {
  open: boolean;
  repoName: string | null;
  attachedResources: AttachedResource[];
  initialTarget?: ExplorerTargetRequest | null;
  onClose: () => void;
  onAttachToChat?: (resource: AttachedResource) => void;
  onFileNotFound?: (message: string) => void;
}

interface OpenExplorerTab {
  key: string;
  file: ExplorerFileResponse;
  highlightLines: { start: number; end?: number } | null;
  mdMode: "code" | "preview";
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

function ancestorDirsForPath(relPath: string): string[] {
  const parts = relPath.split("/").filter(Boolean);
  const dirs: string[] = [];
  for (let i = 1; i < parts.length; i += 1) {
    dirs.push(parts.slice(0, i).join("/"));
  }
  return dirs;
}

/**
 * Antigravity/IDE-style Workspace Explorer drawer: lazy 1-level directory tree
 * across the active repo and attached context/document resources, plus a
 * read-only CodeMirror 6 code viewer with Markdown preview toggle.
 */
export function ExplorerPanel({
  open,
  repoName,
  attachedResources,
  initialTarget = null,
  onClose,
  onAttachToChat,
  onFileNotFound
}: ExplorerPanelProps) {
  const [sidebarVisible, setSidebarVisible] = useState<boolean>(true);
  const [filterQuery, setFilterQuery] = useState<string>("");
  const [repoTreeByDir, setRepoTreeByDir] = useState<Record<string, ExplorerTreeEntry[]>>({});
  const [expandedRepoDirs, setExpandedRepoDirs] = useState<Set<string>>(() => new Set([""]));
  const [resourceTreeByKey, setResourceTreeByKey] = useState<Record<string, ResourceEntry[]>>({});
  const [expandedResourceKeys, setExpandedResourceKeys] = useState<Set<string>>(() => new Set());
  const [loadingKeys, setLoadingKeys] = useState<Set<string>>(() => new Set());
  const [tabs, setTabs] = useState<OpenExplorerTab[]>([]);
  const [activeTabKey, setActiveTabKey] = useState<string | null>(null);
  const [loadingFile, setLoadingFile] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  const loadRepoDir = useCallback(
    async (dirPath: string, signal?: AbortSignal) => {
      if (!repoName) {
        return;
      }
      const key = `repo:${dirPath}`;
      setLoadingKeys((prev) => new Set(prev).add(key));
      try {
        const res = await fetchRepoTree(repoName, dirPath, signal);
        if (signal?.aborted) {
          return;
        }
        setRepoTreeByDir((prev) => ({
          ...prev,
          [dirPath]: res.entries
        }));
      } catch (err) {
        if (!signal?.aborted) {
          setError(err instanceof Error ? err.message : "Failed to load directory");
        }
      } finally {
        if (!signal?.aborted) {
          setLoadingKeys((prev) => {
            const next = new Set(prev);
            next.delete(key);
            return next;
          });
        }
      }
    },
    [repoName]
  );

  const loadResourceDir = useCallback(async (zone: ResourceZone, dirPath: string) => {
    const key = `${zone}:${dirPath}`;
    setLoadingKeys((prev) => new Set(prev).add(key));
    try {
      const res = await fetchResources(zone, dirPath);
      setResourceTreeByKey((prev) => ({
        ...prev,
        [key]: res.entries
      }));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load attached folder");
    } finally {
      setLoadingKeys((prev) => {
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
    }
  }, []);

  const openFileTab = useCallback(
    async (
      target: {
        zone: ResourceZone;
        repoName?: string;
        path: string;
        lineStart?: number;
        lineEnd?: number;
      },
      notifyNotFound = false
    ) => {
      setLoadingFile(true);
      setError(null);
      try {
        const isPrimaryRepo =
          target.zone === "repos" &&
          repoName !== null &&
          (!target.repoName || target.repoName === repoName);

        const file = isPrimaryRepo
          ? await fetchRepoFile(repoName, target.path)
          : await fetchResourceFile(
              target.zone,
              target.zone === "repos" &&
                target.repoName &&
                !target.path.startsWith(`${target.repoName}/`)
                ? `${target.repoName}/${target.path}`
                : target.path
            );

        const tabKey = buildTabKey(file.zone, file.repoName, file.path);
        const highlightLines = target.lineStart
          ? {
              start: target.lineStart,
              ...(target.lineEnd ? { end: target.lineEnd } : {})
            }
          : null;

        if (isPrimaryRepo) {
          const ancestors = ancestorDirsForPath(file.path);
          if (ancestors.length > 0) {
            setExpandedRepoDirs((prev) => {
              const next = new Set(prev);
              for (const dir of ancestors) {
                next.add(dir);
              }
              return next;
            });
            for (const dir of ancestors) {
              if (!repoTreeByDir[dir]) {
                void loadRepoDir(dir);
              }
            }
          }
        }

        setTabs((prev) => {
          const existingIndex = prev.findIndex((t) => t.key === tabKey);
          if (existingIndex !== -1) {
            const next = [...prev];
            const existing = next[existingIndex]!;
            next[existingIndex] = {
              ...existing,
              file,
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
              mdMode: "code"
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
    [repoName, repoTreeByDir, loadRepoDir, onFileNotFound]
  );

  // Reset tree caches when repository changes
  useEffect(() => {
    setRepoTreeByDir({});
    setExpandedRepoDirs(new Set([""]));
    setTabs([]);
    setActiveTabKey(null);
  }, [repoName]);

  // Load initial repo root when opened
  useEffect(() => {
    if (!open || !repoName) {
      return;
    }
    const controller = new AbortController();
    void loadRepoDir("", controller.signal);
    return () => controller.abort();
  }, [open, repoName, loadRepoDir]);

  // Auto-open attached resource folders for context-only sessions on open
  useEffect(() => {
    if (!open || repoName !== null || attachedResources.length === 0) {
      return;
    }
    const first = attachedResources[0];
    if (!first) {
      return;
    }
    if (first.kind === "file") {
      if (tabs.length === 0) {
        void openFileTab({ zone: first.zone, path: first.path });
      }
      return;
    }
    const key = `${first.zone}:${first.path}`;
    setExpandedResourceKeys((prev) => {
      const next = new Set(prev);
      next.add(key);
      return next;
    });
    if (!resourceTreeByKey[key]) {
      void loadResourceDir(first.zone, first.path);
    }
  }, [open, repoName, attachedResources, tabs.length, openFileTab, resourceTreeByKey, loadResourceDir]);

  // Open explicit requested target (from ArtifactsDrawer or clickable workspace links)
  useEffect(() => {
    if (!open || !initialTarget) {
      return;
    }
    void openFileTab(initialTarget, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initialTarget]);

  // Escape key closes drawer
  useEffect(() => {
    if (!open) {
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open) {
    return null;
  }

  const toggleRepoDir = (dirPath: string) => {
    setExpandedRepoDirs((prev) => {
      const next = new Set(prev);
      if (next.has(dirPath)) {
        next.delete(dirPath);
      } else {
        next.add(dirPath);
        if (!repoTreeByDir[dirPath]) {
          void loadRepoDir(dirPath);
        }
      }
      return next;
    });
  };

  const toggleResourceDir = (zone: ResourceZone, dirPath: string) => {
    const key = `${zone}:${dirPath}`;
    setExpandedResourceKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
        if (!resourceTreeByKey[key]) {
          void loadResourceDir(zone, dirPath);
        }
      }
      return next;
    });
  };

  const normalizedFilter = filterQuery.trim().toLowerCase();

  const renderRepoEntries = (dirPath: string, depth: number): ReactElement[] => {
    const entries = repoTreeByDir[dirPath] ?? [];
    const nodes: ReactElement[] = [];

    for (const entry of entries) {
      const matchesFilter =
        !normalizedFilter || entry.path.toLowerCase().includes(normalizedFilter);
      if (entry.kind === "directory") {
        const isExpanded = expandedRepoDirs.has(entry.path);
        const children = isExpanded ? renderRepoEntries(entry.path, depth + 1) : [];
        if (normalizedFilter && !matchesFilter && children.length === 0) {
          continue;
        }
        nodes.push(
          <div key={`repo-dir:${entry.path}`}>
            <button
              type="button"
              onClick={() => toggleRepoDir(entry.path)}
              style={{ paddingLeft: `${8 + depth * 12}px` }}
              className="flex min-h-8 w-full cursor-pointer items-center gap-1.5 rounded-md pr-2 text-left text-xs text-zinc-300 hover:bg-zinc-900 hover:text-zinc-100"
            >
              <span className="font-mono text-[10px] text-zinc-500">
                {isExpanded ? "▾" : "▸"}
              </span>
              <span className="truncate font-medium">{entry.name}</span>
            </button>
            {isExpanded && loadingKeys.has(`repo:${entry.path}`) && children.length === 0 ? (
              <div
                style={{ paddingLeft: `${20 + depth * 12}px` }}
                className="py-1 text-[11px] text-zinc-500"
              >
                Loading…
              </div>
            ) : null}
            {children}
          </div>
        );
      } else {
        if (!matchesFilter) {
          continue;
        }
        const tabKey = buildTabKey("repos", repoName ?? undefined, entry.path);
        const isActive = activeTabKey === tabKey;
        nodes.push(
          <button
            key={`repo-file:${entry.path}`}
            type="button"
            onClick={() => void openFileTab({ zone: "repos", repoName: repoName ?? undefined, path: entry.path })}
            style={{ paddingLeft: `${20 + depth * 12}px` }}
            className={`flex min-h-8 w-full cursor-pointer items-center justify-between gap-2 rounded-md pr-2 text-left text-xs transition ${
              isActive
                ? "bg-zinc-800 text-zinc-100"
                : "text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200"
            }`}
          >
            <span className="truncate">{entry.name}</span>
          </button>
        );
      }
    }

    return nodes;
  };

  const renderResourceChildren = (
    zone: ResourceZone,
    dirPath: string,
    depth: number
  ): ReactElement[] => {
    const entries = resourceTreeByKey[`${zone}:${dirPath}`] ?? [];
    return entries.map((entry) => {
      const key = `${zone}:${entry.path}`;
      if (entry.kind === "directory") {
        const isExpanded = expandedResourceKeys.has(key);
        return (
          <div key={`res-dir:${key}`}>
            <button
              type="button"
              onClick={() => toggleResourceDir(zone, entry.path)}
              style={{ paddingLeft: `${8 + depth * 12}px` }}
              className="flex min-h-8 w-full cursor-pointer items-center gap-1.5 rounded-md pr-2 text-left text-xs text-zinc-300 hover:bg-zinc-900 hover:text-zinc-100"
            >
              <span className="font-mono text-[10px] text-zinc-500">
                {isExpanded ? "▾" : "▸"}
              </span>
              <span className="truncate font-medium">{entry.name}</span>
            </button>
            {isExpanded ? renderResourceChildren(zone, entry.path, depth + 1) : null}
          </div>
        );
      }
      const isActive =
        activeTabKey ===
        buildTabKey(
          zone,
          zone === "repos" ? entry.path.split("/")[0] : undefined,
          entry.path
        );
      return (
        <button
          key={`res-file:${key}`}
          type="button"
          onClick={() => void openFileTab({ zone, path: entry.path })}
          style={{ paddingLeft: `${20 + depth * 12}px` }}
          className={`flex min-h-8 w-full cursor-pointer items-center gap-2 rounded-md pr-2 text-left text-xs transition ${
            isActive
              ? "bg-zinc-800 text-zinc-100"
              : "text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200"
          }`}
        >
          <span className="truncate">{entry.name}</span>
        </button>
      );
    });
  };

  const activeTab = tabs.find((t) => t.key === activeTabKey) ?? tabs[0] ?? null;

  const handleCloseTab = (keyToClose: string) => {
    setTabs((prev) => {
      const next = prev.filter((item) => item.key !== keyToClose);
      if (activeTabKey === keyToClose) {
        setActiveTabKey(next.at(-1)?.key ?? null);
      }
      return next;
    });
  };

  const setActiveTabMarkdownMode = (mode: "code" | "preview") => {
    if (!activeTab) {
      return;
    }
    setTabs((prev) =>
      prev.map((item) => (item.key === activeTab.key ? { ...item, mdMode: mode } : item))
    );
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Workspace Explorer"
      className="fixed inset-0 z-50 flex items-center justify-end bg-black/75 backdrop-blur-xs"
      onClick={onClose}
    >
      <div
        className="flex h-full w-full max-w-6xl flex-col border-l border-zinc-800 bg-[#141416] text-zinc-100 shadow-2xl"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 px-4 py-2.5">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setSidebarVisible((prev) => !prev)}
              className="min-h-8 cursor-pointer rounded-md border border-zinc-800 bg-zinc-900 px-2 py-1 text-xs text-zinc-300 hover:border-zinc-700"
            >
              {sidebarVisible ? "Hide Tree" : "Show Tree"}
            </button>
            <h2 className="text-sm font-semibold text-zinc-100">Explorer</h2>
            <span className="rounded-full border border-zinc-800 bg-zinc-900 px-2 py-0.5 font-mono text-[11px] text-zinc-300">
              {repoName ?? "read-only context"}
            </span>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="min-h-8 cursor-pointer rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-1 text-xs font-medium text-zinc-300 hover:border-zinc-700 hover:text-zinc-100"
          >
            Close
          </button>
        </div>

        <div className="flex min-h-0 flex-1 flex-col md:flex-row">
          {sidebarVisible && (
            <aside
              aria-label="Workspace file tree"
              className="flex max-h-64 shrink-0 flex-col border-b border-zinc-800 bg-zinc-950/60 md:max-h-none md:w-72 md:border-r md:border-b-0"
            >
              <div className="border-b border-zinc-800/80 p-2">
                <input
                  type="search"
                  aria-label="Filter files"
                  value={filterQuery}
                  onChange={(event) => setFilterQuery(event.target.value)}
                  placeholder="Filter loaded files…"
                  className="min-h-8 w-full rounded-md border border-zinc-800 bg-zinc-900 px-2.5 py-1 text-xs text-zinc-100 placeholder:text-zinc-500 focus:border-sky-500 focus:outline-none"
                />
              </div>
              <div className="min-h-0 flex-1 overflow-y-auto p-2">
                {repoName ? (
                  <div className="mb-3">
                    <div className="mb-1 px-1.5 text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
                      {repoName}
                    </div>
                    {loadingKeys.has("repo:") && !repoTreeByDir[""] ? (
                      <p className="px-2 py-1 text-xs text-zinc-500">Loading repository tree…</p>
                    ) : (
                      renderRepoEntries("", 0)
                    )}
                  </div>
                ) : null}

                {attachedResources.length > 0 ? (
                  <div>
                    <div className="mb-1 px-1.5 text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
                      Attached Resources (Read-Only)
                    </div>
                    {attachedResources.map((resource) => {
                      const key = `${resource.zone}:${resource.path}`;
                      const label = resource.path
                        ? `${resource.zone}/${resource.path}`
                        : resource.zone;
                      if (resource.kind === "file") {
                        return (
                          <button
                            key={key}
                            type="button"
                            onClick={() =>
                              void openFileTab({ zone: resource.zone, path: resource.path })
                            }
                            className="flex min-h-8 w-full cursor-pointer items-center rounded-md px-2 text-left text-xs text-zinc-300 hover:bg-zinc-900 hover:text-zinc-100"
                          >
                            <span className="truncate font-mono text-[11px]">{label}</span>
                          </button>
                        );
                      }
                      const isExpanded = expandedResourceKeys.has(key);
                      return (
                        <div key={key}>
                          <button
                            type="button"
                            onClick={() => toggleResourceDir(resource.zone, resource.path)}
                            className="flex min-h-8 w-full cursor-pointer items-center gap-1.5 rounded-md px-1.5 text-left text-xs text-zinc-300 hover:bg-zinc-900 hover:text-zinc-100"
                          >
                            <span className="font-mono text-[10px] text-zinc-500">
                              {isExpanded ? "▾" : "▸"}
                            </span>
                            <span className="truncate font-mono text-[11px]">{label}</span>
                          </button>
                          {isExpanded ? renderResourceChildren(resource.zone, resource.path, 1) : null}
                        </div>
                      );
                    })}
                  </div>
                ) : !repoName ? (
                  <p className="p-2 text-xs text-zinc-500">
                    No repository or attached folders selected for this session.
                  </p>
                ) : null}
              </div>
            </aside>
          )}

          <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-[#111114]">
            {tabs.length > 0 && (
              <div className="flex items-center gap-1 overflow-x-auto border-b border-zinc-800 bg-zinc-950/70 px-2 py-1.5">
                {tabs.map((tab) => {
                  const isActive = activeTab?.key === tab.key;
                  const baseName = tab.file.path.split("/").pop() ?? tab.file.path;
                  return (
                    <div
                      key={tab.key}
                      className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs ${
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
                      </button>
                      <button
                        type="button"
                        aria-label={`Close ${baseName}`}
                        onClick={() => handleCloseTab(tab.key)}
                        className="cursor-pointer text-zinc-500 hover:text-zinc-200"
                      >
                        ×
                      </button>
                    </div>
                  );
                })}
              </div>
            )}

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
                      Read-only
                    </span>
                    <span className="text-[10px] text-zinc-500">
                      {formatBytes(activeTab.file.sizeBytes)}
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    {activeTab.file.language === "markdown" && !activeTab.file.isBinary && (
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

                {activeTab.file.truncated && (
                  <div className="border-b border-amber-500/30 bg-amber-950/30 px-3 py-1.5 text-[11px] text-amber-200">
                    File exceeds 512 KiB; showing the first 512 KiB read-only.
                  </div>
                )}

                {activeTab.file.isBinary ? (
                  <div className="flex flex-1 items-center justify-center p-8 text-xs text-zinc-400">
                    Binary file preview is not supported ({formatBytes(activeTab.file.sizeBytes)}).
                  </div>
                ) : activeTab.file.language === "markdown" && activeTab.mdMode === "preview" ? (
                  <div className="min-h-0 flex-1 overflow-y-auto p-4 text-sm text-zinc-200">
                    <MarkdownContent content={activeTab.file.content} isStreaming={false} />
                  </div>
                ) : (
                  <div className="min-h-0 flex-1 overflow-hidden">
                    <Suspense
                      fallback={
                        <pre className="h-full overflow-auto p-4 font-mono text-xs text-zinc-300">
                          {activeTab.file.content}
                        </pre>
                      }
                    >
                      <CodeMirrorViewer
                        value={activeTab.file.content}
                        language={activeTab.file.language}
                        editable={false}
                        highlightLines={activeTab.highlightLines}
                      />
                    </Suspense>
                  </div>
                )}
              </div>
            ) : (
              <div className="flex flex-1 items-center justify-center p-8 text-xs text-zinc-500">
                {loadingFile ? "Loading file…" : "Select a file from the Explorer tree to inspect it."}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

export default ExplorerPanel;
