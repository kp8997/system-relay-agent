import { type ReactElement, useCallback, useEffect, useState } from "react";
import type {
  AttachedResource,
  ExplorerTreeEntry,
  ResourceEntry,
  ResourceZone
} from "../shared/chat.js";
import { fetchRepoTree, fetchResources } from "./chatClient.js";
import { IconButton } from "./IconButton.js";
import { RefreshCwIcon, XIcon } from "./icons.js";

export interface WorkspaceFileSelection {
  zone: ResourceZone;
  repoName?: string;
  path: string;
}

export interface WorkspaceFilesSidebarProps {
  repoName: string | null;
  attachedResources: readonly AttachedResource[];
  activeFileKey?: string | null;
  refreshToken?: number;
  onSelectFile: (target: WorkspaceFileSelection) => void;
  onCloseMobile?: () => void;
}

/**
 * Left-rail `Files` tree listing the active repository and attached read-only
 * `context/` and `uploaded_documents/` resources.
 */
export function WorkspaceFilesSidebar({
  repoName,
  attachedResources,
  activeFileKey = null,
  refreshToken = 0,
  onSelectFile,
  onCloseMobile
}: WorkspaceFilesSidebarProps) {
  const [filterQuery, setFilterQuery] = useState<string>("");
  const [repoTreeByDir, setRepoTreeByDir] = useState<Record<string, ExplorerTreeEntry[]>>({});
  const [expandedRepoDirs, setExpandedRepoDirs] = useState<Set<string>>(() => new Set([""]));
  const [resourceTreeByKey, setResourceTreeByKey] = useState<Record<string, ResourceEntry[]>>({});
  const [expandedResourceKeys, setExpandedResourceKeys] = useState<Set<string>>(() => new Set());
  const [loadingKeys, setLoadingKeys] = useState<Set<string>>(() => new Set());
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
        if (!signal?.aborted) {
          setRepoTreeByDir((prev) => ({
            ...prev,
            [dirPath]: res.entries
          }));
          setError(null);
        }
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
      setError(null);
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

  useEffect(() => {
    setRepoTreeByDir({});
    setExpandedRepoDirs(new Set([""]));
  }, [repoName, refreshToken]);

  useEffect(() => {
    if (!repoName) {
      return;
    }
    const controller = new AbortController();
    void loadRepoDir("", controller.signal);
    return () => controller.abort();
  }, [repoName, refreshToken, loadRepoDir]);

  useEffect(() => {
    if (repoName !== null || attachedResources.length === 0) {
      return;
    }
    const first = attachedResources[0];
    if (!first || first.kind === "file") {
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
  }, [repoName, attachedResources, resourceTreeByKey, loadResourceDir]);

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
        const key = `repos:${repoName ?? ""}:${entry.path}`;
        const isActive = activeFileKey === key;
        nodes.push(
          <button
            key={`repo-file:${entry.path}`}
            type="button"
            onClick={() =>
              onSelectFile({ zone: "repos", repoName: repoName ?? undefined, path: entry.path })
            }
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
      const targetRepo = zone === "repos" ? entry.path.split("/")[0] : undefined;
      const itemKey = `${zone}:${targetRepo ?? ""}:${entry.path}`;
      const isActive = activeFileKey === itemKey;
      return (
        <button
          key={`res-file:${key}`}
          type="button"
          onClick={() => onSelectFile({ zone, path: entry.path })}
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

  return (
    <div aria-label="Workspace file tree" className="flex min-h-0 flex-1 flex-col gap-2">
      <div className="flex items-center justify-between gap-2 px-1">
        <h2 className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
          Files
        </h2>
        <div className="flex items-center gap-1">
          {repoName && (
            <IconButton
              label="Refresh files"
              tooltip="Refresh file tree"
              size="sm"
              onClick={() => void loadRepoDir("")}
            >
              <RefreshCwIcon className="h-3.5 w-3.5" />
            </IconButton>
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

      <input
        type="search"
        aria-label="Filter files"
        value={filterQuery}
        onChange={(event) => setFilterQuery(event.target.value)}
        placeholder="Filter loaded files…"
        className="min-h-8 w-full rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1 text-xs text-zinc-100 placeholder:text-zinc-500 focus:border-sky-500 focus:outline-none"
      />

      {error && (
        <div
          role="alert"
          className="rounded-lg border border-rose-500/40 bg-rose-950/30 px-2.5 py-1.5 text-[11px] text-rose-200"
        >
          {error}
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto pr-0.5">
        {repoName ? (
          <div className="mb-3">
            <div className="mb-1 px-1.5 font-mono text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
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
              const label = resource.path ? `${resource.zone}/${resource.path}` : resource.zone;
              if (resource.kind === "file") {
                return (
                  <button
                    key={key}
                    type="button"
                    onClick={() => onSelectFile({ zone: resource.zone, path: resource.path })}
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
    </div>
  );
}
