import { lazy, type ReactNode, Suspense, useCallback, useEffect, useState } from "react";
import type { ArtifactKind, ArtifactRecord } from "../shared/chat.js";
import {
  artifactDownloadUrl,
  canPreviewArtifactInline,
  deleteArtifact,
  fetchArtifacts,
  formatArtifactSize
} from "./chatClient.js";
import { FileTypeIcon } from "./FileTypeIcon.js";
import { IconButton } from "./IconButton.js";
import { XIcon } from "./icons.js";
import { useEscapeLayer } from "./keyboardLayers.js";
import { MarkdownContent } from "./MarkdownContent.js";
import type { ExplorerFileTarget } from "./workspaceLinks.js";

const LazyMediaLightbox = lazy(async () => {
  const mod = await import("./MediaLightbox.js");
  return { default: mod.MediaLightbox };
});

/** Images open in the in-app lightbox; leaving the PWA for a raw image page in Safari is worse. */
export function isLightboxImage(mimeType: string | undefined): boolean {
  return Boolean(mimeType?.startsWith("image/")) && mimeType !== "image/svg+xml";
}

function triggerDownload(url: string, filename: string): void {
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
}

export interface ArtifactsDrawerProps {
  open: boolean;
  sessionId: string;
  activeRepoName?: string | null;
  onClose: () => void;
  onJumpToMessage: (sessionId: string, messageId: string | null) => void;
  onOpenRepoFile?: (filePath: string) => void;
  onOpenExplorerFile?: (target: ExplorerFileTarget) => void;
  onArtifactDeleted?: (artifact: ArtifactRecord) => void;
}

type ArtifactScope = "session" | "all";

const KIND_LABELS: Record<ArtifactKind, string> = {
  plan: "Plan",
  file: "Doc",
  mermaid: "Diagram",
  output: "File"
};

/** Plan 34: preview for a downloadable file — images and PDFs inline, otherwise a summary. */
function OutputFilePreview({ artifact, onOpenImage }: { artifact: ArtifactRecord; onOpenImage: () => void }) {
  const name = artifact.filePath?.split("/").pop() ?? artifact.title;
  const mime = artifact.mimeType ?? "application/octet-stream";
  const inlineUrl = artifactDownloadUrl(artifact.id, { inline: true });
  const where =
    artifact.location === "repo"
      ? `Repository · ${artifact.filePath}`
      : `Session outputs · ${artifact.filePath}`;
  let preview: ReactNode = null;
  if (isLightboxImage(mime)) {
    preview = (
      <button
        type="button"
        onClick={onOpenImage}
        aria-label={`Open ${name} full screen`}
        className="w-fit cursor-zoom-in rounded-lg focus-visible:ring-2 focus-visible:ring-sky-400"
      >
        <img
          src={inlineUrl}
          alt={name}
          className="max-h-[60vh] max-w-full rounded-lg border border-zinc-800 bg-zinc-950 object-contain"
        />
      </button>
    );
  } else if (mime === "application/pdf") {
    preview = (
      <iframe
        src={inlineUrl}
        title={`Preview of ${name}`}
        className="h-[70vh] w-full rounded-lg border border-zinc-800 bg-white"
      />
    );
  }
  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center gap-3 rounded-lg border border-zinc-800 bg-zinc-900/70 px-3 py-2.5">
        <FileTypeIcon filename={name} />
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium text-zinc-100">{name}</p>
          <p className="truncate font-mono text-[11px] text-zinc-400">
            {[mime, formatArtifactSize(artifact.sizeBytes)].filter(Boolean).join(" · ")}
          </p>
          <p className="truncate text-[11px] text-zinc-500">{where}</p>
        </div>
      </div>
      {preview ?? (
        <p className="text-xs text-zinc-400">
          No in-app preview for this file type. Use Download to save it.
        </p>
      )}
    </div>
  );
}

function formatArtifactTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return "";
  }
  return date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit"
  });
}

function buildDownloadFilename(artifact: ArtifactRecord): string {
  if (artifact.filePath) {
    const base = artifact.filePath.split("/").pop();
    if (base) {
      return base;
    }
  }
  const slug = artifact.title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  return `${slug || "artifact"}.md`;
}

/**
 * Antigravity-style slide-over drawer displaying auto-captured conversation
 * artifacts (created/edited `.md` specs, Mermaid diagrams, and Plan outputs).
 */
export function ArtifactsDrawer({
  open,
  sessionId,
  activeRepoName = null,
  onClose,
  onJumpToMessage,
  onOpenRepoFile,
  onOpenExplorerFile,
  onArtifactDeleted
}: ArtifactsDrawerProps) {
  const [scope, setScope] = useState<ArtifactScope>("session");
  const [kindFilter, setKindFilter] = useState<ArtifactKind | undefined>(undefined);
  const [searchInput, setSearchInput] = useState<string>("");
  const [artifacts, setArtifacts] = useState<ArtifactRecord[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [lightboxArtifact, setLightboxArtifact] = useState<ArtifactRecord | null>(null);

  const loadArtifacts = useCallback(
    async (signal?: AbortSignal) => {
      setLoading(true);
      setError(null);
      try {
        const res = await fetchArtifacts({
          ...(scope === "session" ? { sessionId } : {}),
          ...(kindFilter ? { kind: kindFilter } : {}),
          ...(searchInput.trim() ? { query: searchInput.trim() } : {}),
          signal
        });
        if (signal?.aborted) {
          return;
        }
        setArtifacts(res.artifacts);
        setSelectedId((prev) =>
          prev && res.artifacts.some((item) => item.id === prev)
            ? prev
            : (res.artifacts[0]?.id ?? null)
        );
      } catch (err) {
        if (signal?.aborted) {
          return;
        }
        setError(err instanceof Error ? err.message : "Failed to load artifacts");
      } finally {
        if (!signal?.aborted) {
          setLoading(false);
        }
      }
    },
    [scope, sessionId, kindFilter, searchInput]
  );

  useEffect(() => {
    if (!open) {
      return;
    }
    const controller = new AbortController();
    void loadArtifacts(controller.signal);
    return () => controller.abort();
  }, [open, loadArtifacts]);

  useEscapeLayer(open, onClose, 100);

  if (!open) {
    return null;
  }

  const selected = artifacts.find((item) => item.id === selectedId) ?? artifacts[0] ?? null;

  const handleDelete = async (artifact: ArtifactRecord) => {
    setDeletingId(artifact.id);
    setError(null);
    try {
      await deleteArtifact(artifact.id);
      setArtifacts((prev) => {
        const next = prev.filter((item) => item.id !== artifact.id);
        if (selectedId === artifact.id) {
          setSelectedId(next[0]?.id ?? null);
        }
        return next;
      });
      onArtifactDeleted?.(artifact);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to delete artifact");
    } finally {
      setDeletingId(null);
    }
  };

  const handleCopy = async (artifact: ArtifactRecord) => {
    try {
      await navigator.clipboard?.writeText(artifact.content);
      setCopiedId(artifact.id);
      window.setTimeout(() => {
        setCopiedId((cur) => (cur === artifact.id ? null : cur));
      }, 1500);
    } catch {
      setCopiedId(null);
    }
  };

  const handleDownload = (artifact: ArtifactRecord) => {
    if (typeof URL.createObjectURL !== "function") {
      return;
    }
    const blob = new Blob([artifact.content], { type: "text/markdown;charset=utf-8" });
    const objectUrl = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = objectUrl;
    link.download = buildDownloadFilename(artifact);
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(objectUrl);
  };

  return (
    <>
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Conversation artifacts"
        className="fixed inset-0 z-50 flex items-center justify-end bg-black/35"
        onClick={onClose}
      >
        <div
          className="flex h-full w-full max-w-5xl flex-col border-l border-zinc-800 bg-[#141416] pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)] pb-[env(safe-area-inset-bottom)] text-zinc-100 shadow-2xl"
          onClick={(event) => event.stopPropagation()}
        >
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 px-4 py-3">
            <div className="flex items-center gap-2.5">
              <h2 className="text-sm font-semibold text-zinc-100">Artifacts</h2>
              <div className="inline-flex rounded-lg border border-zinc-800 bg-zinc-900 p-0.5 text-xs">
                <button
                  type="button"
                  onClick={() => setScope("session")}
                  className={`cursor-pointer rounded-md px-2.5 py-1 transition ${
                    scope === "session"
                      ? "bg-zinc-800 font-medium text-zinc-100"
                      : "text-zinc-400 hover:text-zinc-200"
                  }`}
                >
                  This Conversation
                </button>
                <button
                  type="button"
                  onClick={() => setScope("all")}
                  className={`cursor-pointer rounded-md px-2.5 py-1 transition ${
                    scope === "all"
                      ? "bg-zinc-800 font-medium text-zinc-100"
                      : "text-zinc-400 hover:text-zinc-200"
                  }`}
                >
                  All History
                </button>
              </div>
            </div>

            <IconButton label="Close" tooltip="Close artifacts" size="sm" onClick={onClose}>
              <XIcon />
            </IconButton>
          </div>

          <div className="flex flex-wrap items-center gap-2 border-b border-zinc-800/80 bg-zinc-950/60 px-4 py-2.5">
            <input
              type="search"
              aria-label="Search artifacts"
              value={searchInput}
              onChange={(event) => setSearchInput(event.target.value)}
              placeholder="Search files, plans, docs, or diagrams…"
              className="min-h-9 min-w-[200px] flex-1 rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-1.5 text-xs text-zinc-100 placeholder:text-zinc-500 focus:border-sky-500 focus:outline-none"
            />
            <div className="flex flex-wrap items-center gap-1 text-xs">
              {(
                [
                  { value: undefined, label: "All" },
                  { value: "output", label: "Files" },
                  { value: "plan", label: "Plans" },
                  { value: "file", label: "Docs" },
                  { value: "mermaid", label: "Diagrams" }
                ] as const
              ).map((chip) => {
                const active = kindFilter === chip.value;
                return (
                  <button
                    key={chip.label}
                    type="button"
                    onClick={() => setKindFilter(chip.value)}
                    className={`min-h-8 cursor-pointer rounded-full border px-2.5 py-0.5 text-[11px] transition ${
                      active
                        ? "border-sky-500/50 bg-sky-500/15 font-medium text-sky-200"
                        : "border-zinc-800 bg-zinc-900 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200"
                    }`}
                  >
                    {chip.label}
                  </button>
                );
              })}
            </div>
          </div>

          {error && (
            <div
              role="alert"
              className="mx-4 mt-3 rounded-lg border border-rose-500/40 bg-rose-950/30 px-3 py-2 text-xs text-rose-200"
            >
              {error}
            </div>
          )}

          <div className="flex min-h-0 flex-1 flex-col md:flex-row">
            <aside className="max-h-60 shrink-0 overflow-y-auto border-b border-zinc-800 bg-zinc-950/50 p-2 md:max-h-none md:w-80 md:border-r md:border-b-0">
              {loading && artifacts.length === 0 ? (
                <p className="p-3 text-xs text-zinc-400">Loading artifacts…</p>
              ) : artifacts.length === 0 ? (
                <p className="p-3 text-xs text-zinc-400">
                  No artifacts captured yet for this filter.
                </p>
              ) : (
                <ul className="flex flex-col gap-1">
                  {artifacts.map((item) => {
                    const isSelected = selected?.id === item.id;
                    return (
                      <li key={item.id}>
                        <button
                          type="button"
                          onClick={() => setSelectedId(item.id)}
                          className={`flex w-full cursor-pointer flex-col gap-1 rounded-lg border px-3 py-2 text-left transition ${
                            isSelected
                              ? "border-zinc-700 bg-zinc-800/80 text-zinc-100"
                              : "border-transparent bg-transparent text-zinc-300 hover:bg-zinc-900"
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="rounded border border-zinc-700 bg-zinc-900 px-1.5 py-0.5 font-mono text-[10px] text-zinc-300">
                              {KIND_LABELS[item.kind]}
                            </span>
                            <span className="text-[10px] text-zinc-500">
                              {formatArtifactTime(item.createdAt)}
                            </span>
                          </div>
                          <span className="truncate text-xs font-medium text-zinc-100">
                            {item.title}
                          </span>
                          <span className="truncate font-mono text-[10px] text-zinc-400">
                            {item.kind === "output"
                              ? [formatArtifactSize(item.sizeBytes), item.filePath]
                                  .filter(Boolean)
                                  .join(" · ")
                              : (item.filePath ?? item.sessionTitle ?? item.repoName ?? "Chat turn")}
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </aside>

            <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
              {selected ? (
                <>
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 px-4 py-2.5">
                    <div className="min-w-0">
                      <h3 className="truncate text-sm font-semibold text-zinc-100">
                        {selected.title}
                      </h3>
                      <p className="truncate font-mono text-[11px] text-zinc-400">
                        {selected.filePath ??
                          selected.sessionTitle ??
                          KIND_LABELS[selected.kind]}
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5 text-xs">
                      {selected.filePath && onOpenRepoFile && selected.kind !== "output" ? (
                        <button
                          type="button"
                          onClick={() => {
                            onOpenRepoFile(selected.filePath!);
                            onClose();
                          }}
                          className="min-h-8 cursor-pointer rounded-md border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-[11px] font-medium text-zinc-200 hover:border-zinc-500"
                        >
                          Open in Explorer
                        </button>
                      ) : null}
                      <button
                        type="button"
                        onClick={() => {
                          onJumpToMessage(selected.sessionId, selected.messageId);
                          onClose();
                        }}
                        className="min-h-8 cursor-pointer rounded-md border border-sky-500/40 bg-sky-500/15 px-2.5 py-1 text-[11px] font-medium text-sky-200 hover:bg-sky-500/25"
                      >
                        Jump to Conversation
                      </button>
                      {selected.kind === "output" ? (
                        <>
                          {isLightboxImage(selected.mimeType) ? (
                            <button
                              type="button"
                              onClick={() => setLightboxArtifact(selected)}
                              className="min-h-8 cursor-pointer rounded-md border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-[11px] text-zinc-300 hover:border-zinc-500"
                            >
                              Open
                            </button>
                          ) : canPreviewArtifactInline(selected.mimeType) ? (
                            <a
                              href={artifactDownloadUrl(selected.id, { inline: true })}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="min-h-8 cursor-pointer rounded-md border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-[11px] text-zinc-300 hover:border-zinc-500"
                            >
                              Open
                            </a>
                          ) : null}
                          <a
                            href={artifactDownloadUrl(selected.id)}
                            download={buildDownloadFilename(selected)}
                            className="min-h-8 cursor-pointer rounded-md border border-sky-500/40 bg-sky-500/15 px-2.5 py-1 text-[11px] font-medium text-sky-200 hover:bg-sky-500/25"
                          >
                            Download
                          </a>
                        </>
                      ) : (
                        <>
                          <button
                            type="button"
                            onClick={() => void handleCopy(selected)}
                            className="min-h-8 cursor-pointer rounded-md border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-[11px] text-zinc-300 hover:border-zinc-500"
                          >
                            {copiedId === selected.id ? "Copied" : "Copy"}
                          </button>
                          <button
                            type="button"
                            onClick={() => handleDownload(selected)}
                            className="min-h-8 cursor-pointer rounded-md border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-[11px] text-zinc-300 hover:border-zinc-500"
                          >
                            Download .md
                          </button>
                        </>
                      )}
                      <button
                        type="button"
                        disabled={deletingId === selected.id}
                        onClick={() => void handleDelete(selected)}
                        className="min-h-8 cursor-pointer rounded-md border border-rose-500/40 bg-rose-950/30 px-2.5 py-1 text-[11px] text-rose-200 hover:bg-rose-500/20 disabled:opacity-50"
                      >
                        {deletingId === selected.id ? "Deleting…" : "Delete"}
                      </button>
                    </div>
                  </div>
                  <div className="min-h-0 flex-1 overflow-y-auto p-4 text-sm text-zinc-200">
                    {selected.kind === "output" ? (
                      <OutputFilePreview artifact={selected} onOpenImage={() => setLightboxArtifact(selected)} />
                    ) : (
                      <MarkdownContent
                        content={selected.content}
                        isStreaming={false}
                        activeRepoName={selected.repoName ?? activeRepoName}
                        onOpenExplorerFile={onOpenExplorerFile}
                      />
                    )}
                  </div>
                </>
              ) : (
                <div className="flex flex-1 items-center justify-center p-8 text-xs text-zinc-500">
                  Select an artifact to inspect its rendered Markdown or diagram preview.
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
      {/* A sibling, not a child: clicks in the lightbox must not reach the drawer's close-on-backdrop. */}
      {lightboxArtifact && (
          <Suspense fallback={null}>
            <LazyMediaLightbox
              open
              onClose={() => setLightboxArtifact(null)}
              title={buildDownloadFilename(lightboxArtifact)}
              ariaLabel={`Image preview: ${buildDownloadFilename(lightboxArtifact)}`}
              media={{
                kind: "image",
                src: artifactDownloadUrl(lightboxArtifact.id, { inline: true }),
                alt: buildDownloadFilename(lightboxArtifact)
              }}
              onDownload={() =>
                triggerDownload(artifactDownloadUrl(lightboxArtifact.id), buildDownloadFilename(lightboxArtifact))
              }
              downloadLabel="Download image"
            />
          </Suspense>
      )}
    </>
  );
}

export default ArtifactsDrawer;
