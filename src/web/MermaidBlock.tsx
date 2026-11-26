import { useCallback, useEffect, useId, useState } from "react";

const MAX_MERMAID_CACHE_ENTRIES = 50;
const mermaidSvgCache = new Map<string, string>();

let mermaidInitialized = false;
let renderCounter = 0;

function getCachedSvg(source: string): string | null {
  const hit = mermaidSvgCache.get(source);
  if (!hit) {
    return null;
  }
  // Refresh LRU order on read.
  mermaidSvgCache.delete(source);
  mermaidSvgCache.set(source, hit);
  return hit;
}

function setCachedSvg(source: string, svg: string): void {
  if (mermaidSvgCache.has(source)) {
    mermaidSvgCache.delete(source);
  }
  mermaidSvgCache.set(source, svg);
  if (mermaidSvgCache.size > MAX_MERMAID_CACHE_ENTRIES) {
    const oldestKey = mermaidSvgCache.keys().next().value;
    if (typeof oldestKey === "string") {
      mermaidSvgCache.delete(oldestKey);
    }
  }
}

export function clearMermaidCacheForTests(): void {
  mermaidSvgCache.clear();
  mermaidInitialized = false;
}

export interface MermaidBlockProps {
  code: string;
  isStreaming?: boolean;
}

/**
 * Lazily renders `mermaid` fenced code blocks into strict dark-theme SVG diagrams
 * with bounded LRU caching, Diagram/Source toggle, zoom modal, and SVG export.
 */
export function MermaidBlock({ code, isStreaming = false }: MermaidBlockProps) {
  const reactId = useId();
  const normalizedCode = code.trim();
  const cachedInitial = getCachedSvg(normalizedCode);

  const [svg, setSvg] = useState<string | null>(cachedInitial);
  const [error, setError] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<"diagram" | "source">("diagram");
  const [copied, setCopied] = useState(false);
  const [zoomOpen, setZoomOpen] = useState(false);
  const [zoomLevel, setZoomLevel] = useState(1);

  useEffect(() => {
    if (isStreaming || !normalizedCode) {
      return;
    }

    const cached = getCachedSvg(normalizedCode);
    if (cached) {
      setSvg(cached);
      setError(null);
      return;
    }

    let cancelled = false;
    setError(null);

    const renderDiagram = async () => {
      try {
        const mermaidModule = await import("mermaid");
        const mermaid = mermaidModule.default;
        if (!mermaidInitialized) {
          mermaid.initialize({
            startOnLoad: false,
            securityLevel: "strict",
            theme: "dark",
            themeVariables: {
              background: "#18181b",
              primaryColor: "#27272a",
              primaryTextColor: "#f4f4f5",
              primaryBorderColor: "#52525b",
              lineColor: "#71717a",
              secondaryColor: "#1f1f23",
              tertiaryColor: "#18181b"
            }
          });
          mermaidInitialized = true;
        }

        renderCounter += 1;
        const safeDomId = `mermaid-${reactId.replace(/[^a-zA-Z0-9_-]/g, "")}-${renderCounter}`;
        const result = await mermaid.render(safeDomId, normalizedCode);
        if (cancelled) {
          return;
        }
        setCachedSvg(normalizedCode, result.svg);
        setSvg(result.svg);
      } catch (err) {
        if (cancelled) {
          return;
        }
        setSvg(null);
        setError(err instanceof Error ? err.message : "Failed to render Mermaid diagram.");
      }
    };

    void renderDiagram();

    return () => {
      cancelled = true;
    };
  }, [isStreaming, normalizedCode, reactId]);

  useEffect(() => {
    if (!zoomOpen) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setZoomOpen(false);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [zoomOpen]);

  const handleCopy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(normalizedCode);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      setCopied(false);
    }
  }, [normalizedCode]);

  const handleDownloadSvg = useCallback(() => {
    if (!svg || typeof URL.createObjectURL !== "function") {
      return;
    }
    const blob = new Blob([svg], { type: "image/svg+xml;charset=utf-8" });
    const objectUrl = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = objectUrl;
    link.download = "diagram.svg";
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(objectUrl);
  }, [svg]);

  const showSource = isStreaming || Boolean(error) || viewMode === "source" || !svg;

  return (
    <>
      <div className="my-2 overflow-hidden rounded-lg border border-zinc-800 bg-zinc-950/90">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 px-3 py-1.5 text-[11px] text-zinc-400">
          <div className="flex items-center gap-2">
            <span className="font-mono uppercase tracking-wider text-zinc-300">mermaid</span>
            {isStreaming ? (
              <span className="rounded border border-zinc-700 bg-zinc-900 px-1.5 py-0.5 text-[10px] text-zinc-400">
                Waiting for completion…
              </span>
            ) : !svg && !error && normalizedCode ? (
              <span className="rounded border border-zinc-700 bg-zinc-900 px-1.5 py-0.5 text-[10px] text-zinc-400">
                Rendering…
              </span>
            ) : null}
          </div>
          <div className="flex items-center gap-1.5">
            {svg && !isStreaming && !error ? (
              <>
                <button
                  type="button"
                  onClick={() => setViewMode("diagram")}
                  className={`cursor-pointer rounded border px-2 py-0.5 transition ${
                    viewMode === "diagram"
                      ? "border-sky-500/40 bg-sky-500/15 text-sky-200"
                      : "border-zinc-700 bg-zinc-900 text-zinc-300 hover:border-zinc-500"
                  }`}
                >
                  Diagram
                </button>
                <button
                  type="button"
                  onClick={() => setViewMode("source")}
                  className={`cursor-pointer rounded border px-2 py-0.5 transition ${
                    viewMode === "source"
                      ? "border-sky-500/40 bg-sky-500/15 text-sky-200"
                      : "border-zinc-700 bg-zinc-900 text-zinc-300 hover:border-zinc-500"
                  }`}
                >
                  Source
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setZoomLevel(1);
                    setZoomOpen(true);
                  }}
                  className="cursor-pointer rounded border border-zinc-700 bg-zinc-900 px-2 py-0.5 text-zinc-300 transition hover:border-zinc-500"
                >
                  Zoom
                </button>
                <button
                  type="button"
                  onClick={handleDownloadSvg}
                  className="cursor-pointer rounded border border-zinc-700 bg-zinc-900 px-2 py-0.5 text-zinc-300 transition hover:border-zinc-500"
                >
                  Download SVG
                </button>
              </>
            ) : null}
            <button
              type="button"
              onClick={handleCopy}
              className="cursor-pointer rounded border border-zinc-700 bg-zinc-900 px-2 py-0.5 text-zinc-300 transition hover:border-zinc-500"
            >
              {copied ? "Copied" : "Copy"}
            </button>
          </div>
        </div>

        {error ? (
          <div className="border-b border-amber-500/20 bg-amber-500/10 px-3 py-1.5 text-xs text-amber-200">
            Mermaid syntax error: {error}
          </div>
        ) : null}

        {showSource ? (
          <pre className="overflow-x-auto p-3 font-mono text-xs leading-relaxed text-zinc-200">
            <code>{normalizedCode}</code>
          </pre>
        ) : (
          <div
            className="mermaid-svg-container overflow-x-auto bg-zinc-950/60 p-3 text-center [&_svg]:mx-auto [&_svg]:max-w-full"
            dangerouslySetInnerHTML={{ __html: svg }}
          />
        )}
      </div>

      {zoomOpen && svg ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Expanded Mermaid diagram"
          className="fixed inset-0 z-50 flex flex-col bg-black/80 p-4 backdrop-blur-sm"
          onClick={() => setZoomOpen(false)}
        >
          <div
            className="mx-auto flex h-full w-full max-w-6xl flex-col overflow-hidden rounded-xl border border-zinc-700 bg-zinc-900"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-2 border-b border-zinc-800 px-4 py-2.5 text-xs text-zinc-300">
              <span className="font-mono uppercase tracking-wider text-zinc-200">
                Mermaid Diagram ({Math.round(zoomLevel * 100)}%)
              </span>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  aria-label="Zoom out"
                  onClick={() => setZoomLevel((prev) => Math.max(0.5, Number((prev - 0.25).toFixed(2))))}
                  className="cursor-pointer rounded border border-zinc-700 bg-zinc-800 px-2 py-1 text-zinc-200 hover:border-zinc-500"
                >
                  -
                </button>
                <button
                  type="button"
                  aria-label="Reset zoom"
                  onClick={() => setZoomLevel(1)}
                  className="cursor-pointer rounded border border-zinc-700 bg-zinc-800 px-2 py-1 text-zinc-200 hover:border-zinc-500"
                >
                  Reset
                </button>
                <button
                  type="button"
                  aria-label="Zoom in"
                  onClick={() => setZoomLevel((prev) => Math.min(2.5, Number((prev + 0.25).toFixed(2))))}
                  className="cursor-pointer rounded border border-zinc-700 bg-zinc-800 px-2 py-1 text-zinc-200 hover:border-zinc-500"
                >
                  +
                </button>
                <button
                  type="button"
                  onClick={() => setZoomOpen(false)}
                  className="ml-2 cursor-pointer rounded border border-zinc-700 bg-zinc-800 px-2.5 py-1 text-zinc-200 hover:border-zinc-500"
                >
                  Close
                </button>
              </div>
            </div>
            <div className="flex-1 overflow-auto p-6">
              <div
                className="inline-block min-w-full origin-top-left transition-transform"
                style={{ transform: `scale(${zoomLevel})` }}
                dangerouslySetInnerHTML={{ __html: svg }}
              />
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
}
