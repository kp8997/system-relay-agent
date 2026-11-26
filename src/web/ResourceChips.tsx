import type { AttachedResource } from "../shared/chat.js";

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
