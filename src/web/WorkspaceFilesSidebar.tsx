import { useVirtualizer } from "@tanstack/react-virtual";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  AttachedResource,
  ExplorerTreeEntry,
  ResourceEntry,
  ResourceZone
} from "../shared/chat.js";
import { fetchRepoTree, fetchResources } from "./chatClient.js";
import { FileTypeIcon } from "./FileTypeIcon.js";
import { IconButton } from "./IconButton.js";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  CollapseAllIcon,
  CrosshairIcon,
  FolderIcon,
  FolderOpenIcon,
  RefreshCwIcon,
  XIcon
} from "./icons.js";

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

type FlatTreeRow =
  | { id: string; kind: "section"; label: string }
  | { id: string; kind: "loading"; depth: number; label: string }
  | {
      id: string;
      kind: "directory";
      zone: ResourceZone;
      depth: number;
      name: string;
      path: string;
      expanded: boolean;
      repoName?: string;
      monoLabel?: boolean;
    }
  | {
      id: string;
      kind: "file";
      zone: ResourceZone;
      depth: number;
      name: string;
      path: string;
      fileKey: string;
      isActive: boolean;
      repoName?: string;
      monoLabel?: boolean;
    };

function parseActiveFileKey(fileKey: string): {
  zone: ResourceZone;
  repoName?: string;
  filePath: string;
} | null {
  const firstColon = fileKey.indexOf(":");
  if (firstColon <= 0) {
    return null;
  }
  const secondColon = fileKey.indexOf(":", firstColon + 1);
  if (secondColon <= firstColon) {
    return null;
  }
  const rawZone = fileKey.slice(0, firstColon);
  if (rawZone !== "repos" && rawZone !== "context" && rawZone !== "uploaded_documents") {
    return null;
  }
  const targetRepo = fileKey.slice(firstColon + 1, secondColon) || undefined;
  const filePath = fileKey.slice(secondColon + 1);
  if (!filePath) {
    return null;
  }
  return {
    zone: rawZone,
    ...(targetRepo ? { repoName: targetRepo } : {}),
    filePath
  };
}

function collectAncestorPaths(filePath: string): string[] {
  const clean = filePath.replace(/^\/+|\/+$/g, "");
  const parts = clean.split("/").filter(Boolean);
  if (parts.length <= 1) {
    return [];
  }
  const dirs: string[] = [];
  for (let i = 1; i < parts.length; i += 1) {
    dirs.push(parts.slice(0, i).join("/"));
  }
  return dirs;
}

/**
 * VS Code / Antigravity-style virtualized left-rail `Files` tree using `@tanstack/react-virtual`.
 * Automatically expands ancestor directories, fetches missing subtrees, and scrolls/focuses the
 * active file whenever `activeFileKey` changes or when "Reveal active file" is triggered.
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
  const [focusedRowKey, setFocusedRowKey] = useState<string | null>(null);

  const scrollParentRef = useRef<HTMLDivElement | null>(null);
  const pendingRevealKeyRef = useRef<string | null>(null);
  const repoTreeRef = useRef(repoTreeByDir);
  repoTreeRef.current = repoTreeByDir;
  const resourceTreeRef = useRef(resourceTreeByKey);
  resourceTreeRef.current = resourceTreeByKey;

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

  const loadResourceDir = useCallback(
    async (zone: ResourceZone, dirPath: string, signal?: AbortSignal) => {
      const key = `${zone}:${dirPath}`;
      setLoadingKeys((prev) => new Set(prev).add(key));
      try {
        const res = await fetchResources(zone, dirPath, signal);
        if (!signal?.aborted) {
          setResourceTreeByKey((prev) => ({
            ...prev,
            [key]: res.entries
          }));
          setError(null);
        }
      } catch (err) {
        if (!signal?.aborted) {
          setError(err instanceof Error ? err.message : "Failed to load attached folder");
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
    []
  );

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
      if (prev.has(key)) {
        return prev;
      }
      const next = new Set(prev);
      next.add(key);
      return next;
    });
    if (!resourceTreeRef.current[key]) {
      const controller = new AbortController();
      void loadResourceDir(first.zone, first.path, controller.signal);
      return () => controller.abort();
    }
  }, [repoName, attachedResources, loadResourceDir]);

  const revealTargetFile = useCallback(
    (fileKey: string, signal?: AbortSignal) => {
      const parsed = parseActiveFileKey(fileKey);
      if (!parsed) {
        return;
      }
      pendingRevealKeyRef.current = fileKey;
      setFocusedRowKey(fileKey);

      const isPrimaryRepo =
        parsed.zone === "repos" &&
        repoName !== null &&
        (!parsed.repoName || parsed.repoName === repoName);

      if (isPrimaryRepo) {
        const ancestors = ["", ...collectAncestorPaths(parsed.filePath)];
        setExpandedRepoDirs((prev) => {
          const next = new Set(prev);
          for (const dir of ancestors) {
            next.add(dir);
          }
          return next;
        });
        const missing = ancestors.filter((dir) => !repoTreeRef.current[dir]);
        if (missing.length > 0) {
          void Promise.all(missing.map((dir) => loadRepoDir(dir, signal)));
        }
        return;
      }

      // Attached resource reveal: match attached root directories containing `parsed.filePath`.
      const candidateDirs = collectAncestorPaths(parsed.filePath);
      const matchingRoots = attachedResources.filter((res) => {
        if (res.kind !== "directory" || res.zone !== parsed.zone) {
          return false;
        }
        const rootClean = res.path.replace(/^\/+|\/+$/g, "");
        if (!rootClean) {
          return true;
        }
        return (
          parsed.filePath === rootClean || parsed.filePath.startsWith(`${rootClean}/`)
        );
      });

      const dirPathsToExpand = new Set<string>();
      for (const root of matchingRoots) {
        const rootClean = root.path.replace(/^\/+|\/+$/g, "");
        dirPathsToExpand.add(rootClean);
        for (const ancestor of candidateDirs) {
          if (!rootClean || ancestor === rootClean || ancestor.startsWith(`${rootClean}/`)) {
            dirPathsToExpand.add(ancestor);
          }
        }
      }
      if (dirPathsToExpand.size === 0) {
        for (const ancestor of candidateDirs) {
          dirPathsToExpand.add(ancestor);
        }
      }

      const dirsToOpen = Array.from(dirPathsToExpand);
      if (dirsToOpen.length > 0) {
        setExpandedResourceKeys((prev) => {
          const next = new Set(prev);
          for (const dir of dirsToOpen) {
            next.add(`${parsed.zone}:${dir}`);
          }
          return next;
        });
        const missing = dirsToOpen.filter(
          (dir) => !resourceTreeRef.current[`${parsed.zone}:${dir}`]
        );
        if (missing.length > 0) {
          void Promise.all(missing.map((dir) => loadResourceDir(parsed.zone, dir, signal)));
        }
      }
    },
    [attachedResources, loadRepoDir, loadResourceDir, repoName]
  );

  useEffect(() => {
    if (!activeFileKey) {
      pendingRevealKeyRef.current = null;
      return;
    }
    const controller = new AbortController();
    revealTargetFile(activeFileKey, controller.signal);
    return () => controller.abort();
  }, [activeFileKey, revealTargetFile]);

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

  const handleCollapseAll = () => {
    setExpandedRepoDirs(new Set([""]));
    setExpandedResourceKeys(new Set());
  };

  const normalizedFilter = filterQuery.trim().toLowerCase();

  const flatRows = useMemo<FlatTreeRow[]>(() => {
    const rows: FlatTreeRow[] = [];

    const appendRepoEntries = (dirPath: string, depth: number): boolean => {
      const entries = repoTreeByDir[dirPath] ?? [];
      let addedAny = false;
      for (const entry of entries) {
        // Dotfiles (.claude/, .github/…) can't be opened in the viewer, and Source Control
        // already leaves them out: don't list what can't be inspected.
        if (entry.name.startsWith(".")) {
          continue;
        }
        const matchesFilter =
          !normalizedFilter || entry.path.toLowerCase().includes(normalizedFilter);
        if (entry.kind === "directory") {
          const isExpanded = expandedRepoDirs.has(entry.path);
          const dirRow: FlatTreeRow = {
            id: `repo-dir:${entry.path}`,
            kind: "directory",
            zone: "repos",
            depth,
            name: entry.name,
            path: entry.path,
            expanded: isExpanded,
            repoName: repoName ?? undefined
          };
          const childStartIdx = rows.length;
          rows.push(dirRow);
          let hasVisibleChildren = false;
          if (isExpanded) {
            if (loadingKeys.has(`repo:${entry.path}`) && !repoTreeByDir[entry.path]) {
              rows.push({
                id: `repo-loading:${entry.path}`,
                kind: "loading",
                depth: depth + 1,
                label: "Loading…"
              });
              hasVisibleChildren = true;
            } else {
              hasVisibleChildren = appendRepoEntries(entry.path, depth + 1);
            }
          }
          if (normalizedFilter && !matchesFilter && !hasVisibleChildren) {
            rows.splice(childStartIdx, rows.length - childStartIdx);
          } else {
            addedAny = true;
          }
        } else {
          if (!matchesFilter) {
            continue;
          }
          const key = `repos:${repoName ?? ""}:${entry.path}`;
          rows.push({
            id: `repo-file:${entry.path}`,
            kind: "file",
            zone: "repos",
            depth,
            name: entry.name,
            path: entry.path,
            fileKey: key,
            isActive: activeFileKey === key,
            repoName: repoName ?? undefined
          });
          addedAny = true;
        }
      }
      return addedAny;
    };

    const appendResourceChildren = (zone: ResourceZone, dirPath: string, depth: number): boolean => {
      const key = `${zone}:${dirPath}`;
      const entries = resourceTreeByKey[key] ?? [];
      let addedAny = false;
      for (const entry of entries) {
        const matchesFilter =
          !normalizedFilter || entry.path.toLowerCase().includes(normalizedFilter);
        if (entry.kind === "directory") {
          const childKey = `${zone}:${entry.path}`;
          const isExpanded = expandedResourceKeys.has(childKey);
          const startIdx = rows.length;
          rows.push({
            id: `res-dir:${childKey}`,
            kind: "directory",
            zone,
            depth,
            name: entry.name,
            path: entry.path,
            expanded: isExpanded
          });
          let hasChildren = false;
          if (isExpanded) {
            if (loadingKeys.has(childKey) && !resourceTreeByKey[childKey]) {
              rows.push({
                id: `res-loading:${childKey}`,
                kind: "loading",
                depth: depth + 1,
                label: "Loading…"
              });
              hasChildren = true;
            } else {
              hasChildren = appendResourceChildren(zone, entry.path, depth + 1);
            }
          }
          if (normalizedFilter && !matchesFilter && !hasChildren) {
            rows.splice(startIdx, rows.length - startIdx);
          } else {
            addedAny = true;
          }
        } else {
          if (!matchesFilter) {
            continue;
          }
          const targetRepo = zone === "repos" ? entry.path.split("/")[0] : undefined;
          const fileKey = `${zone}:${targetRepo ?? ""}:${entry.path}`;
          rows.push({
            id: `res-file:${zone}:${entry.path}`,
            kind: "file",
            zone,
            depth,
            name: entry.name,
            path: entry.path,
            fileKey,
            isActive: activeFileKey === fileKey,
            ...(targetRepo ? { repoName: targetRepo } : {})
          });
          addedAny = true;
        }
      }
      return addedAny;
    };

    if (repoName) {
      rows.push({ id: `section:repo:${repoName}`, kind: "section", label: repoName });
      if (loadingKeys.has("repo:") && !repoTreeByDir[""]) {
        rows.push({
          id: "repo-loading:root",
          kind: "loading",
          depth: 0,
          label: "Loading repository tree…"
        });
      } else {
        appendRepoEntries("", 0);
      }
    }

    if (attachedResources.length > 0) {
      rows.push({
        id: "section:attached",
        kind: "section",
        label: "Attached Resources (Read-Only)"
      });
      for (const resource of attachedResources) {
        const resKey = `${resource.zone}:${resource.path}`;
        const label = resource.path ? `${resource.zone}/${resource.path}` : resource.zone;
        if (resource.kind === "file") {
          if (normalizedFilter && !label.toLowerCase().includes(normalizedFilter)) {
            continue;
          }
          const targetRepo =
            resource.zone === "repos" ? resource.path.split("/")[0] : undefined;
          const fileKey = `${resource.zone}:${targetRepo ?? ""}:${resource.path}`;
          rows.push({
            id: `res-root-file:${resKey}`,
            kind: "file",
            zone: resource.zone,
            depth: 0,
            name: label,
            path: resource.path,
            fileKey,
            isActive: activeFileKey === fileKey,
            ...(targetRepo ? { repoName: targetRepo } : {}),
            monoLabel: true
          });
        } else {
          const isExpanded = expandedResourceKeys.has(resKey);
          rows.push({
            id: `res-root-dir:${resKey}`,
            kind: "directory",
            zone: resource.zone,
            depth: 0,
            name: label,
            path: resource.path,
            expanded: isExpanded,
            monoLabel: true
          });
          if (isExpanded) {
            if (loadingKeys.has(resKey) && !resourceTreeByKey[resKey]) {
              rows.push({
                id: `res-loading:${resKey}`,
                kind: "loading",
                depth: 1,
                label: "Loading…"
              });
            } else {
              appendResourceChildren(resource.zone, resource.path, 1);
            }
          }
        }
      }
    }

    return rows;
  }, [
    activeFileKey,
    attachedResources,
    expandedRepoDirs,
    expandedResourceKeys,
    loadingKeys,
    normalizedFilter,
    repoName,
    repoTreeByDir,
    resourceTreeByKey
  ]);

  const rowVirtualizer = useVirtualizer({
    count: flatRows.length,
    getScrollElement: () => scrollParentRef.current,
    estimateSize: () => 28,
    overscan: 12
  });

  useEffect(() => {
    const targetKey = pendingRevealKeyRef.current;
    if (!targetKey) {
      return;
    }
    const targetIndex = flatRows.findIndex(
      (row) => row.kind === "file" && row.fileKey === targetKey
    );
    if (targetIndex === -1) {
      return;
    }
    pendingRevealKeyRef.current = null;
    const rafId =
      typeof window !== "undefined" && typeof window.requestAnimationFrame === "function"
        ? window.requestAnimationFrame(() => {
            try {
              rowVirtualizer.scrollToIndex(targetIndex, { align: "center" });
            } catch {
              // Ignore in headless test environments without layout metrics.
            }
          })
        : null;
    return () => {
      if (rafId !== null && typeof window.cancelAnimationFrame === "function") {
        window.cancelAnimationFrame(rafId);
      }
    };
  }, [flatRows, rowVirtualizer]);

  const virtualItems = rowVirtualizer.getVirtualItems();
  const totalHeight = rowVirtualizer.getTotalSize();
  // In jsdom unit tests (0px scroll container), virtualItems may be empty even when rows exist;
  // render a bounded slice without absolute zero-height collapse so tests see real tree DOM nodes.
  const useUnvirtualizedFallback = virtualItems.length === 0 && flatRows.length > 0;

  const renderTreeRow = (row: FlatTreeRow) => {
    if (row.kind === "section") {
      return (
        <div className="flex h-7 items-center px-1.5 font-mono text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
          <span className="truncate">{row.label}</span>
        </div>
      );
    }

    if (row.kind === "loading") {
      return (
        <div
          style={{ paddingLeft: `${10 + row.depth * 14}px` }}
          className="flex h-7 items-center text-[11px] text-zinc-400"
        >
          {row.label}
        </div>
      );
    }

    const indentGuides = Array.from({ length: row.depth }, (_, idx) => (
      <span
        key={idx}
        aria-hidden="true"
        style={{ left: `${10 + idx * 14}px` }}
        className="pointer-events-none absolute top-0 bottom-0 w-px bg-zinc-800/80 group-hover/tree:bg-zinc-700/70"
      />
    ));

    if (row.kind === "directory") {
      return (
        <button
          type="button"
          role="treeitem"
          aria-expanded={row.expanded}
          aria-level={row.depth + 1}
          title={row.path || row.name}
          onClick={() =>
            row.zone === "repos" && repoName && !row.monoLabel
              ? toggleRepoDir(row.path)
              : toggleResourceDir(row.zone, row.path)
          }
          style={{ paddingLeft: `${6 + row.depth * 14}px` }}
          className="relative flex h-7 w-full cursor-pointer items-center gap-1.5 rounded-md pr-2 text-left text-xs text-zinc-100 transition hover:bg-zinc-800/75 hover:text-white focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-sky-400"
        >
          {indentGuides}
          {row.expanded ? (
            <ChevronDownIcon className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
          ) : (
            <ChevronRightIcon className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
          )}
          {row.expanded ? (
            <FolderOpenIcon className="h-3.5 w-3.5 shrink-0 text-amber-300/85" />
          ) : (
            <FolderIcon className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
          )}
          <span
            className={`truncate font-medium ${row.monoLabel ? "font-mono text-[11px]" : ""}`}
          >
            {row.name}
          </span>
        </button>
      );
    }

    const isFocusedHighlight = focusedRowKey === row.fileKey;
    return (
      <button
        type="button"
        role="treeitem"
        aria-selected={row.isActive}
        aria-level={row.depth + 1}
        data-active-file={row.isActive ? "true" : undefined}
        title={row.path}
        onClick={() => {
          setFocusedRowKey(row.fileKey);
          onSelectFile({
            zone: row.zone,
            ...(row.zone === "repos" && repoName ? { repoName } : {}),
            path: row.path
          });
        }}
        style={{ paddingLeft: `${20 + row.depth * 14}px` }}
        className={`relative flex h-7 w-full cursor-pointer items-center gap-1.5 rounded-md pr-2 text-left text-xs transition focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-sky-400 ${
          row.isActive
            ? "border-l-2 border-sky-400 bg-sky-500/20 font-medium text-white"
            : isFocusedHighlight
              ? "bg-zinc-800/80 text-zinc-50"
              : "text-zinc-200 hover:bg-zinc-800/75 hover:text-white"
        }`}
      >
        {indentGuides}
        <FileTypeIcon filename={row.name} />
        <span className={`truncate ${row.monoLabel ? "font-mono text-[11px]" : ""}`}>
          {row.name}
        </span>
      </button>
    );
  };

  return (
    <div aria-label="Workspace file tree" className="flex min-h-0 flex-1 flex-col gap-2">
      <div className="flex items-center justify-between gap-1 px-1">
        <h2 className="text-[11px] font-semibold uppercase tracking-wider text-zinc-300">
          Files
        </h2>
        <div className="flex items-center gap-1">
          <IconButton
            label="Reveal active file"
            tooltip="Reveal active file in explorer"
            size="sm"
            disabled={!activeFileKey}
            onClick={() => {
              if (activeFileKey) {
                revealTargetFile(activeFileKey);
              }
            }}
          >
            <CrosshairIcon className="h-3.5 w-3.5" />
          </IconButton>
          <IconButton
            label="Collapse all folders"
            tooltip="Collapse all folders"
            size="sm"
            onClick={handleCollapseAll}
          >
            <CollapseAllIcon className="h-3.5 w-3.5" />
          </IconButton>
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
        className="min-h-8 w-full rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1 text-xs text-zinc-100 placeholder:text-zinc-400 focus:border-sky-500 focus:outline-none"
      />

      {error && (
        <div
          role="alert"
          className="rounded-lg border border-rose-500/40 bg-rose-950/30 px-2.5 py-1.5 text-[11px] text-rose-200"
        >
          {error}
        </div>
      )}

      <div
        ref={scrollParentRef}
        role="tree"
        aria-label="Files explorer tree"
        className="group/tree min-h-0 flex-1 overflow-y-auto pr-0.5"
      >
        {!repoName && attachedResources.length === 0 ? (
          <p className="p-2 text-xs text-zinc-400">
            No repository or attached folders selected for this session.
          </p>
        ) : useUnvirtualizedFallback ? (
          <div className="flex flex-col">
            {flatRows.map((row) => (
              <div key={row.id}>{renderTreeRow(row)}</div>
            ))}
          </div>
        ) : (
          <div style={{ height: `${totalHeight}px`, position: "relative", width: "100%" }}>
            {virtualItems.map((vItem) => {
              const row = flatRows[vItem.index];
              if (!row) {
                return null;
              }
              return (
                <div
                  key={row.id}
                  style={{
                    position: "absolute",
                    top: 0,
                    left: 0,
                    width: "100%",
                    height: `${vItem.size}px`,
                    transform: `translateY(${vItem.start}px)`
                  }}
                >
                  {renderTreeRow(row)}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
