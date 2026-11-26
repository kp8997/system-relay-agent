import { useEffect, useRef, useState } from "react";
import type { AttachedResource, ResourceEntry, ResourceZone } from "../shared/chat.js";
import { fetchResources } from "./chatClient.js";

const ZONE_OPTIONS: ReadonlyArray<{ zone: ResourceZone; label: string }> = [
  { zone: "context", label: "Context" },
  { zone: "uploaded_documents", label: "Uploaded Docs" },
  { zone: "repos", label: "Repos" }
];

export function isSameResource(a: AttachedResource, b: AttachedResource): boolean {
  return a.zone === b.zone && a.path === b.path;
}

export interface ResourceChipsProps {
  resources: readonly AttachedResource[];
  onRemove: (resource: AttachedResource) => void;
  disabled?: boolean;
}

export function ResourceChips({ resources, onRemove, disabled = false }: ResourceChipsProps) {
  if (resources.length === 0) {
    return null;
  }

  return (
    <div className="flex flex-wrap gap-1.5">
      {resources.map((resource) => {
        const displayPath = `${resource.zone}/${resource.path || "(root)"}`;
        return (
          <span
            key={`${resource.zone}:${resource.path}`}
            className="inline-flex items-center gap-1 rounded-full border border-zinc-700 bg-zinc-900/90 py-0.5 pr-1 pl-2.5 font-mono text-xs text-zinc-200"
          >
            <span className="max-w-64 truncate">{displayPath}</span>
            <button
              type="button"
              aria-label={`Remove ${displayPath}`}
              disabled={disabled}
              onClick={() => onRemove(resource)}
              className="inline-flex min-h-8 min-w-8 items-center justify-center rounded-full text-zinc-300 transition hover:bg-zinc-800 hover:text-rose-300 focus-visible:ring-2 focus-visible:ring-sky-400 disabled:cursor-not-allowed disabled:opacity-40 sm:min-h-6 sm:min-w-6"
            >
              ×
            </button>
          </span>
        );
      })}
    </div>
  );
}

export interface ResourcePickerProps {
  attachedResources: readonly AttachedResource[];
  onAttach: (resource: AttachedResource) => void;
  onClose: () => void;
  disabled?: boolean;
}

export function ResourcePicker({
  attachedResources,
  onAttach,
  onClose,
  disabled = false
}: ResourcePickerProps) {
  const [zone, setZone] = useState<ResourceZone>("context");
  const [currentPath, setCurrentPath] = useState<string>("");
  const [entries, setEntries] = useState<ResourceEntry[]>([]);
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onCloseRef.current();
      }
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    setIsLoading(true);
    setError(null);

    void fetchResources(zone, currentPath, controller.signal)
      .then((res) => {
        if (!controller.signal.aborted) {
          setEntries(res.entries);
        }
      })
      .catch((err) => {
        if (controller.signal.aborted) {
          return;
        }
        setEntries([]);
        setError(err instanceof Error ? err.message : "Failed to load resources");
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setIsLoading(false);
        }
      });

    return () => {
      controller.abort();
    };
  }, [zone, currentPath]);

  const handleZoneChange = (nextZone: ResourceZone) => {
    setZone(nextZone);
    setCurrentPath("");
  };

  const handleNavigateUp = () => {
    if (!currentPath) {
      return;
    }
    const parts = currentPath.split("/");
    parts.pop();
    setCurrentPath(parts.join("/"));
  };

  const canAttachCurrentFolder = zone !== "repos" || currentPath.length > 0;
  const currentFolderResource: AttachedResource = {
    zone,
    path: currentPath,
    kind: "directory"
  };
  const isCurrentFolderAttached = attachedResources.some((item) =>
    isSameResource(item, currentFolderResource)
  );

  return (
    <div
      role="region"
      aria-label="Resource browser"
      className="flex flex-col gap-3 rounded-xl border border-zinc-700 bg-zinc-950/95 p-3.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap gap-1.5" role="group" aria-label="Workspace zones">
          {ZONE_OPTIONS.map((opt) => {
            const active = zone === opt.zone;
            return (
              <button
                key={opt.zone}
                type="button"
                aria-pressed={active}
                onClick={() => handleZoneChange(opt.zone)}
                className={`min-h-11 rounded-lg border px-2.5 py-1 text-xs font-medium transition focus-visible:ring-2 focus-visible:ring-sky-400 sm:min-h-9 ${
                  active
                    ? "border-sky-500/60 bg-sky-500/20 text-sky-200"
                    : "border-zinc-700 bg-zinc-900 text-zinc-300 hover:border-zinc-600"
                }`}
              >
                {opt.label}
              </button>
            );
          })}
        </div>

        <button
          type="button"
          onClick={onClose}
          className="min-h-11 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1 text-xs font-medium text-zinc-200 transition hover:bg-zinc-800 focus-visible:ring-2 focus-visible:ring-sky-400 sm:min-h-9"
        >
          Close
        </button>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 pb-2 text-xs">
        <div className="flex items-center gap-2 font-mono text-zinc-300">
          {currentPath.length > 0 && (
            <button
              type="button"
              onClick={handleNavigateUp}
              className="min-h-10 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1 font-sans text-zinc-200 transition hover:bg-zinc-800 focus-visible:ring-2 focus-visible:ring-sky-400 sm:min-h-8"
            >
              Up
            </button>
          )}
          <span className="break-all">/{zone}{currentPath ? `/${currentPath}` : ""}</span>
        </div>

        {canAttachCurrentFolder && (
          <button
            type="button"
            disabled={disabled || isCurrentFolderAttached}
            onClick={() => onAttach(currentFolderResource)}
            className="min-h-11 rounded-lg border border-sky-500/50 bg-sky-500/15 px-3 py-1 font-medium text-sky-200 transition hover:bg-sky-500/25 focus-visible:ring-2 focus-visible:ring-sky-400 disabled:cursor-not-allowed disabled:opacity-45 sm:min-h-9"
          >
            {isCurrentFolderAttached ? "Folder Attached" : "Attach Current Folder"}
          </button>
        )}
      </div>

      {error && (
        <div role="alert" className="rounded-lg border border-rose-500/40 bg-rose-950/30 p-2.5 text-xs text-rose-200">
          {error}
        </div>
      )}

      {isLoading ? (
        <p className="text-xs text-zinc-400">Loading workspace entries…</p>
      ) : entries.length === 0 ? (
        <p className="text-xs text-zinc-400">No folders or files found here.</p>
      ) : (
        <ul className="flex max-h-56 flex-col gap-1.5 overflow-y-auto">
          {entries.map((entry) => {
            const candidate: AttachedResource = {
              zone: entry.zone,
              path: entry.path,
              kind: entry.kind
            };
            const alreadyAttached = attachedResources.some((item) =>
              isSameResource(item, candidate)
            );
            return (
              <li
                key={`${entry.zone}:${entry.path}`}
                className="flex items-center justify-between gap-2 rounded-lg border border-zinc-800 bg-zinc-900/70 px-2.5 py-1.5 text-xs"
              >
                {entry.kind === "directory" ? (
                  <button
                    type="button"
                    onClick={() => setCurrentPath(entry.path)}
                    className="flex min-h-10 flex-1 items-center gap-1.5 text-left font-mono text-sky-300 hover:underline focus-visible:ring-2 focus-visible:ring-sky-400 sm:min-h-8"
                  >
                    <span>{entry.name}/</span>
                  </button>
                ) : (
                  <span className="flex-1 truncate font-mono text-zinc-300">{entry.name}</span>
                )}
                <button
                  type="button"
                  disabled={disabled || alreadyAttached}
                  onClick={() => onAttach(candidate)}
                  className="min-h-10 rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-1 font-medium text-zinc-200 transition hover:border-sky-500/60 hover:text-sky-200 focus-visible:ring-2 focus-visible:ring-sky-400 disabled:cursor-not-allowed disabled:opacity-45 sm:min-h-8"
                >
                  {alreadyAttached ? "Attached" : "Attach"}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
