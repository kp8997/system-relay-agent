import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from "react";
import type {
  AttachedResource,
  GitRepoStatusResponse,
  RepoSummary,
  ResourceZone
} from "../shared/chat.js";
import { IconButton } from "./IconButton.js";
import { ChevronDownIcon, FolderGitIcon, RefreshCwIcon, XIcon } from "./icons.js";
import { useEscapeLayer } from "./keyboardLayers.js";

const ResourcePicker = lazy(() =>
  import("./ResourcePicker.js").then((mod) => ({ default: mod.ResourcePicker }))
);

export interface WorkspaceScopePopoverProps {
  repoName: string | null;
  repos: readonly RepoSummary[];
  attachedResources: readonly AttachedResource[];
  repoSyncStatus: GitRepoStatusResponse | null;
  isSyncingRepo: boolean;
  syncNotice?: string | null;
  disabled?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  showPicker?: boolean;
  onShowPickerChange?: (show: boolean) => void;
  onChangeRepo: (nextRepo: string | null) => void;
  onSyncRepo: () => void;
  onAttachResource: (resource: AttachedResource) => void;
  onRemoveResource: (resource: AttachedResource) => void;
  onOpenResource?: (resource: AttachedResource) => void;
}

const ZONE_LABELS: Record<ResourceZone, string> = {
  repos: "repo",
  context: "context",
  uploaded_documents: "docs"
};

function formatTriggerSummary(
  repoName: string | null,
  attachedResources: readonly AttachedResource[]
): string {
  if (repoName) {
    return repoName;
  }
  const first = attachedResources[0];
  if (first) {
    return `${first.zone}/${first.path || "(root)"}`;
  }
  return "read-only";
}

/**
 * Header working-scope selector displaying the primary writable repository (or read-only),
 * Git branch/sync status, and all attached `repos/`, `context/`, and `uploaded_documents/`
 * paths with 1-click add/remove controls.
 */
export function WorkspaceScopePopover({
  repoName,
  repos,
  attachedResources,
  repoSyncStatus,
  isSyncingRepo,
  syncNotice = null,
  disabled = false,
  open: controlledOpen,
  onOpenChange,
  showPicker: controlledShowPicker,
  onShowPickerChange,
  onChangeRepo,
  onSyncRepo,
  onAttachResource,
  onRemoveResource,
  onOpenResource
}: WorkspaceScopePopoverProps) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const [uncontrolledShowPicker, setUncontrolledShowPicker] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const [panelPos, setPanelPos] = useState<{
    left: number;
    top: number;
    width: number;
    maxHeight: number;
  } | null>(null);

  const isOpen = controlledOpen ?? uncontrolledOpen;
  const setOpen = (next: boolean) => {
    if (controlledOpen === undefined) {
      setUncontrolledOpen(next);
    }
    onOpenChange?.(next);
    if (!next) {
      if (controlledShowPicker === undefined) {
        setUncontrolledShowPicker(false);
      }
      onShowPickerChange?.(false);
    }
  };

  const isPickerVisible = controlledShowPicker ?? uncontrolledShowPicker;
  const setPickerVisible = (next: boolean) => {
    if (controlledShowPicker === undefined) {
      setUncontrolledShowPicker(next);
    }
    onShowPickerChange?.(next);
  };

  const closePopover = () => {
    setOpen(false);
  };

  useEscapeLayer(isOpen, closePopover, 200);

  // Anchor to the trigger but clamp inside the viewport, so the panel never runs off-screen.
  useLayoutEffect(() => {
    if (!isOpen) {
      setPanelPos(null);
      return;
    }
    const place = () => {
      const rect = triggerRef.current?.getBoundingClientRect();
      if (!rect) {
        return;
      }
      const margin = 12;
      const width = Math.min(416, window.innerWidth - margin * 2);
      const left = Math.max(margin, Math.min(rect.left, window.innerWidth - width - margin));
      const top = rect.bottom + 8;
      setPanelPos({
        left,
        top,
        width,
        maxHeight: Math.max(160, window.innerHeight - top - margin)
      });
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) {
      return;
    }
    const handlePointerDown = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        if (controlledOpen === undefined) {
          setUncontrolledOpen(false);
        }
        onOpenChange?.(false);
      }
    };
    document.addEventListener("mousedown", handlePointerDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
    };
  }, [isOpen, controlledOpen, onOpenChange]);

  const extraAttachedCount = repoName
    ? attachedResources.length
    : Math.max(0, attachedResources.length - 1);
  const matchingSync = repoName && repoSyncStatus?.repoName === repoName ? repoSyncStatus : null;
  const summaryLabel = formatTriggerSummary(repoName, attachedResources);
  const canRemoveAttachment = !(repoName === null && attachedResources.length <= 1);

  return (
    <div ref={containerRef} className="relative min-w-0">
      <button
        ref={triggerRef}
        type="button"
        aria-label="Workspace scope"
        aria-expanded={isOpen}
        aria-haspopup="dialog"
        onClick={() => setOpen(!isOpen)}
        className="inline-flex min-h-9 min-w-0 max-w-[18rem] cursor-pointer items-center gap-1.5 rounded-full border border-zinc-800 bg-zinc-900 px-2.5 py-1 text-xs text-zinc-200 transition hover:border-zinc-700 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 sm:min-h-8"
      >
        <FolderGitIcon className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
        <span className="min-w-0 shrink truncate whitespace-nowrap font-mono text-[11px]">
          {summaryLabel}
        </span>
        {matchingSync && (
          <span className="hidden min-w-0 shrink items-center gap-1 whitespace-nowrap font-mono text-[10px] text-zinc-400 sm:inline-flex">
            <span
              data-testid="scope-branch-label"
              title={matchingSync.branch ?? "detached"}
              className="min-w-0 max-w-[11rem] truncate whitespace-nowrap"
            >
              {matchingSync.branch ?? "detached"}
            </span>
            {matchingSync.ahead > 0 && (
              <span className="text-sky-300 tabular-nums">↑{matchingSync.ahead}</span>
            )}
            {matchingSync.behind > 0 && (
              <span className="text-amber-300 tabular-nums">↓{matchingSync.behind}</span>
            )}
            {!matchingSync.clean && <span className="text-amber-300">·</span>}
          </span>
        )}
        {extraAttachedCount > 0 && (
          <span className="shrink-0 rounded-full bg-zinc-800 px-1.5 py-0.2 font-mono text-[10px] text-zinc-300 tabular-nums">
            +{extraAttachedCount}
          </span>
        )}
        <ChevronDownIcon className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
      </button>

      {isOpen && (
        <section
          role="dialog"
          aria-label="Workspace scope"
          style={panelPos ?? undefined}
          className="fixed z-50 flex flex-col gap-3 overflow-y-auto rounded-2xl border border-zinc-700/80 bg-[#18181b] p-3.5 text-xs text-zinc-100 shadow-2xl"
        >
          <div className="flex items-center justify-between gap-2 border-b border-zinc-800 pb-2">
            <div>
              <h3 className="text-xs font-semibold text-zinc-100">Working Folder &amp; Scope</h3>
              <p className="text-[11px] text-zinc-400">
                Primary writable repo plus attached read-only folders and docs.
              </p>
            </div>
            <IconButton label="Close workspace scope" tooltip="Close" size="sm" onClick={() => setOpen(false)}>
              <XIcon />
            </IconButton>
          </div>

          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2">
              <label htmlFor="workspace-scope-repo-select" className="text-[11px] font-medium text-zinc-300">
                Primary Repository
              </label>
              {repoName && (
                <div className="flex items-center gap-1.5">
                  {matchingSync && (
                    <span className="font-mono text-[10px] text-zinc-400">
                      {matchingSync.branch ?? "detached"}
                      {matchingSync.ahead > 0 ? ` ↑${matchingSync.ahead}` : ""}
                      {matchingSync.behind > 0 ? ` ↓${matchingSync.behind}` : ""}
                      {!matchingSync.clean ? " · dirty" : ""}
                    </span>
                  )}
                  <IconButton
                    label="Sync repository"
                    tooltip={isSyncingRepo ? "Syncing repository…" : "Sync repository"}
                    size="sm"
                    disabled={isSyncingRepo || disabled}
                    onClick={onSyncRepo}
                  >
                    <RefreshCwIcon
                      className={`h-3.5 w-3.5 shrink-0 ${
                        isSyncingRepo ? "motion-safe:animate-spin" : ""
                      }`}
                    />
                  </IconButton>
                </div>
              )}
            </div>

            <select
              id="workspace-scope-repo-select"
              aria-label="Switch target repo"
              value={repoName ?? ""}
              disabled={disabled}
              onChange={(e) => {
                const nextRepo = e.target.value || null;
                if (nextRepo !== repoName) {
                  onChangeRepo(nextRepo);
                }
              }}
              className="min-h-10 w-full rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 font-mono text-xs text-zinc-100 focus:border-sky-500 focus-visible:ring-2 focus-visible:ring-sky-400 disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-8"
            >
              <option value="" disabled={attachedResources.length === 0}>
                read-only
              </option>
              {repos.map((repo) => (
                <option key={repo.name} value={repo.name}>
                  {repo.name}
                </option>
              ))}
            </select>

            {syncNotice && (
              <p role="status" className="text-[11px] text-zinc-400">
                {syncNotice}
              </p>
            )}
          </div>

          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-medium text-zinc-300">
                Attached Scope Paths ({attachedResources.length})
              </span>
              <button
                type="button"
                disabled={disabled}
                onClick={() => setPickerVisible(!isPickerVisible)}
                className="min-h-8 cursor-pointer rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-[11px] font-medium text-zinc-200 transition hover:border-zinc-500 hover:text-white focus-visible:ring-2 focus-visible:ring-sky-400 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {isPickerVisible ? "Hide Browser" : "+ Add Folder / File"}
              </button>
            </div>

            {attachedResources.length === 0 ? (
              <p className="rounded-lg border border-dashed border-zinc-800 px-3 py-2 text-[11px] text-zinc-400">
                No extra read-only repos, context folders, or documents attached.
              </p>
            ) : (
              <ul className="flex max-h-40 flex-col gap-1 overflow-y-auto pr-0.5">
                {attachedResources.map((resource) => {
                  const displayPath = `${resource.zone}/${resource.path || "(root)"}`;
                  return (
                    <li
                      key={`${resource.zone}:${resource.path}`}
                      className="flex items-center justify-between gap-2 rounded-lg border border-zinc-800/90 bg-zinc-900/70 px-2.5 py-1.5"
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="shrink-0 rounded border border-zinc-700/80 bg-zinc-950 px-1.5 py-0.5 font-mono text-[10px] text-zinc-400">
                          {ZONE_LABELS[resource.zone]}
                        </span>
                        {onOpenResource ? (
                          <button
                            type="button"
                            onClick={() => {
                              onOpenResource(resource);
                              setOpen(false);
                            }}
                            className="truncate text-left font-mono text-[11px] text-sky-300 hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-sky-400"
                            title={`Inspect ${displayPath}`}
                          >
                            {displayPath}
                          </button>
                        ) : (
                          <span className="truncate font-mono text-[11px] text-zinc-200">
                            {displayPath}
                          </span>
                        )}
                      </div>

                      <IconButton
                        label={`Remove ${displayPath}`}
                        tooltip={
                          canRemoveAttachment
                            ? `Remove ${displayPath}`
                            : "Read-only sessions require at least one attached path"
                        }
                        size="sm"
                        disabled={disabled || !canRemoveAttachment}
                        onClick={() => onRemoveResource(resource)}
                        className="border-transparent bg-transparent hover:text-rose-300"
                      >
                        <XIcon className="h-3.5 w-3.5" />
                      </IconButton>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          {isPickerVisible && (
            <Suspense fallback={null}>
              <ResourcePicker
                attachedResources={attachedResources}
                disabled={disabled}
                onAttach={onAttachResource}
                onClose={() => setPickerVisible(false)}
              />
            </Suspense>
          )}
        </section>
      )}
    </div>
  );
}
