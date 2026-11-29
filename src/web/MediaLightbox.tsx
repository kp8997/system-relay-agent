import {
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState
} from "react";
import { createPortal } from "react-dom";
import { IconButton } from "./IconButton.js";
import { CheckIcon, CopyIcon, DownloadIcon, XIcon } from "./icons.js";
import { isEditableTarget, useEscapeLayer } from "./keyboardLayers.js";

export type MediaLightboxMedia =
  | { kind: "svg"; svg: string }
  | { kind: "image"; src: string; alt: string };

export interface MediaLightboxProps {
  open: boolean;
  onClose: () => void;
  title: string;
  ariaLabel?: string;
  media: MediaLightboxMedia;
  onCopy?: () => void;
  copied?: boolean;
  onDownload?: () => void;
  downloadLabel?: string;
}

const MIN_ZOOM = 0.25;
const MAX_ZOOM = 8;
const ZOOM_STEP = 0.25;

function clampZoom(next: number): number {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Number(next.toFixed(2))));
}

/**
 * Parse positive intrinsic SVG aspect dimensions from `viewBox` or fallback `width`/`height` attributes.
 */
export function parseSvgAspectRatio(svg: string): { width: number; height: number } | null {
  const svgTagMatch = svg.match(/<svg\b([^>]*)>/i);
  if (!svgTagMatch) {
    return null;
  }
  const attrs = svgTagMatch[1] ?? "";
  const viewBoxMatch = attrs.match(/\bviewBox\s*=\s*["']([^"']+)["']/i);
  if (viewBoxMatch?.[1]) {
    const parts = viewBoxMatch[1]
      .trim()
      .split(/[\s,]+/)
      .map((part) => Number.parseFloat(part));
    if (parts.length === 4 && Number.isFinite(parts[2]) && Number.isFinite(parts[3])) {
      const w = parts[2]!;
      const h = parts[3]!;
      if (w > 0 && h > 0) {
        return { width: w, height: h };
      }
    }
  }

  const widthMatch = attrs.match(/\bwidth\s*=\s*["'](\d+(?:\.\d+)?)(?:px)?["']/i);
  const heightMatch = attrs.match(/\bheight\s*=\s*["'](\d+(?:\.\d+)?)(?:px)?["']/i);
  if (widthMatch?.[1] && heightMatch?.[1]) {
    const w = Number.parseFloat(widthMatch[1]);
    const h = Number.parseFloat(heightMatch[1]);
    if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
      return { width: w, height: h };
    }
  }

  return null;
}

/**
 * Strip inline `width`, `height`, and `max-width` styles on the root `<svg>` tag so it scales
 * cleanly to its explicit fit-to-popup container while preserving `viewBox` and `preserveAspectRatio`.
 */
export function normalizeLightboxSvg(svg: string): string {
  return svg.replace(/<svg\b([^>]*)>/i, (_full, rawAttrs: string) => {
    let cleaned = rawAttrs
      .replace(/\s+\bwidth\s*=\s*["'][^"']*["']/gi, "")
      .replace(/\s+\bheight\s*=\s*["'][^"']*["']/gi, "")
      .replace(/\s+\bstyle\s*=\s*(["'])([\s\S]*?)\1/gi, (_styleMatch, quote: string, styleBody: string) => {
        const filteredDecls = styleBody
          .split(";")
          .map((decl) => decl.trim())
          .filter((decl) => {
            if (!decl) {
              return false;
            }
            const prop = decl.split(":")[0]?.trim().toLowerCase();
            return prop !== "max-width" && prop !== "width" && prop !== "height";
          });
        if (filteredDecls.length === 0) {
          return "";
        }
        return ` style=${quote}${filteredDecls.join("; ")}${quote}`;
      });

    if (!/\bpreserveAspectRatio\s*=/i.test(cleaned)) {
      cleaned += ' preserveAspectRatio="xMidYMid meet"';
    }
    return `<svg${cleaned}>`;
  });
}

function getViewportSize(): { width: number; height: number } {
  if (typeof window === "undefined") {
    return { width: 1280, height: 800 };
  }
  const width = window.innerWidth > 0 ? window.innerWidth : 1280;
  const height = window.innerHeight > 0 ? window.innerHeight : 800;
  return { width, height };
}

export function computeSvgFitDimensions(
  svg: string,
  viewportWidth: number,
  viewportHeight: number
): { width: number; height: number } {
  const maxW = Math.max(240, Math.min(viewportWidth * 0.88, 1280));
  const maxH = Math.max(200, viewportHeight * 0.74);
  const ratio = parseSvgAspectRatio(svg);
  if (!ratio) {
    return { width: Math.round(maxW), height: Math.round(maxH) };
  }
  const scale = Math.min(maxW / ratio.width, maxH / ratio.height);
  return {
    width: Math.max(120, Math.round(ratio.width * scale)),
    height: Math.max(120, Math.round(ratio.height * scale))
  };
}

/**
 * Global Antigravity-style translucent zoomable and pointer-pannable media lightbox
 * shared across Mermaid diagrams, chat image attachments, and draft previews.
 */
export function MediaLightbox({
  open,
  onClose,
  title,
  ariaLabel,
  media,
  onCopy,
  copied = false,
  onDownload,
  downloadLabel = "Download"
}: MediaLightboxProps) {
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [isPanning, setIsPanning] = useState(false);
  const [viewport, setViewport] = useState(getViewportSize);

  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
  } | null>(null);

  const resetView = useCallback(() => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
  }, []);

  const zoomIn = useCallback(() => {
    setZoom((prev) => clampZoom(prev + ZOOM_STEP));
  }, []);

  const zoomOut = useCallback(() => {
    setZoom((prev) => clampZoom(prev - ZOOM_STEP));
  }, []);

  // Reset zoom and pan cleanly each time the lightbox opens.
  useEffect(() => {
    if (open) {
      resetView();
      setIsPanning(false);
      dragRef.current = null;
      setViewport(getViewportSize());
    }
  }, [open, media, resetView]);

  // Keep fit-to-popup SVG box responsive on viewport resize while open.
  useEffect(() => {
    if (!open || typeof window === "undefined") {
      return;
    }
    const handleResize = () => setViewport(getViewportSize());
    window.addEventListener("resize", handleResize);
    return () => window.removeEventListener("resize", handleResize);
  }, [open]);

  useEscapeLayer(open, onClose, 300);

  useEffect(() => {
    if (!open) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (isEditableTarget(event.target) || event.metaKey || event.ctrlKey || event.altKey) {
        return;
      }
      if (event.key === "+" || event.key === "=") {
        event.preventDefault();
        zoomIn();
      } else if (event.key === "-" || event.key === "_") {
        event.preventDefault();
        zoomOut();
      } else if (event.key === "0") {
        event.preventDefault();
        resetView();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [open, zoomIn, zoomOut, resetView]);

  const handlePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      // Only initiate panning on primary mouse button or touch/pen.
      if (event.pointerType === "mouse" && event.button !== 0) {
        return;
      }
      if (!Number.isFinite(event.clientX) || !Number.isFinite(event.clientY)) {
        return;
      }
      const pointerId = Number.isFinite(event.pointerId) ? event.pointerId : 0;
      dragRef.current = {
        pointerId,
        startX: event.clientX,
        startY: event.clientY,
        originX: pan.x,
        originY: pan.y
      };
      setIsPanning(true);
      try {
        event.currentTarget.setPointerCapture?.(pointerId);
      } catch {
        // Synthetic pointer events in jsdom may not support pointer capture.
      }
    },
    [pan.x, pan.y]
  );

  const handlePointerMove = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    const pointerId = Number.isFinite(event.pointerId) ? event.pointerId : 0;
    if (!drag || drag.pointerId !== pointerId) {
      return;
    }
    if (!Number.isFinite(event.clientX) || !Number.isFinite(event.clientY)) {
      return;
    }
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    setPan({
      x: drag.originX + dx,
      y: drag.originY + dy
    });
  }, []);

  const endPan = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    const pointerId = Number.isFinite(event.pointerId) ? event.pointerId : 0;
    if (!drag || drag.pointerId !== pointerId) {
      return;
    }
    dragRef.current = null;
    setIsPanning(false);
    try {
      if (event.currentTarget.hasPointerCapture?.(pointerId)) {
        event.currentTarget.releasePointerCapture(pointerId);
      }
    } catch {
      // Ignore synthetic pointer release errors.
    }
  }, []);

  const handleWheel = useCallback((event: ReactWheelEvent<HTMLDivElement>) => {
    if (event.deltaY === 0) {
      return;
    }
    event.preventDefault();
    setZoom((prev) => clampZoom(prev + (event.deltaY < 0 ? ZOOM_STEP : -ZOOM_STEP)));
  }, []);

  const handleDoubleClick = useCallback(() => {
    setZoom((prev) => {
      if (prev > 1.05) {
        setPan({ x: 0, y: 0 });
        return 1;
      }
      return 2;
    });
  }, []);

  const normalizedSvg = useMemo(
    () => (media.kind === "svg" ? normalizeLightboxSvg(media.svg) : ""),
    [media]
  );

  const svgFitSize = useMemo(
    () =>
      media.kind === "svg"
        ? computeSvgFitDimensions(media.svg, viewport.width, viewport.height)
        : null,
    [media, viewport.width, viewport.height]
  );

  if (!open) {
    return null;
  }

  const percent = Math.round(zoom * 100);

  const dialog = (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={ariaLabel ?? title}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/35 p-4 backdrop-blur-[1px] sm:p-8 cursor-zoom-out"
      onClick={onClose}
    >
      {/* Floating top chrome over translucent backdrop */}
      <div
        className="pointer-events-none fixed inset-x-0 top-0 z-30 flex items-center justify-between gap-2 p-3 pt-[max(0.75rem,env(safe-area-inset-top))] pr-[max(0.75rem,env(safe-area-inset-right))] pl-[max(0.75rem,env(safe-area-inset-left))] sm:p-5 sm:pt-[max(1.25rem,env(safe-area-inset-top))]"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="pointer-events-auto max-w-[65%] truncate rounded-full border border-zinc-700/80 bg-zinc-900/90 px-3.5 py-1.5 font-mono text-xs text-zinc-200 shadow-lg backdrop-blur">
          {title} ({percent}%)
        </div>

        <div className="pointer-events-auto flex items-center gap-1.5 rounded-full border border-zinc-700/80 bg-zinc-900/90 p-1 shadow-lg backdrop-blur">
          {onCopy && (
            <IconButton
              label={copied ? "Copied" : "Copy"}
              tooltip={copied ? "Copied" : "Copy source"}
              size="sm"
              active={copied}
              onClick={onCopy}
              className="rounded-full border-transparent bg-transparent"
            >
              {copied ? <CheckIcon /> : <CopyIcon />}
            </IconButton>
          )}
          {onDownload && (
            <IconButton
              label={downloadLabel}
              tooltip={downloadLabel}
              size="sm"
              onClick={onDownload}
              className="rounded-full border-transparent bg-transparent"
            >
              <DownloadIcon />
            </IconButton>
          )}
          <IconButton
            label="Close"
            tooltip="Close (Esc)"
            size="sm"
            onClick={onClose}
            className="rounded-full border-transparent bg-transparent"
          >
            <XIcon />
          </IconButton>
        </div>
      </div>

      {/* Elevated fit-to-popup media card */}
      <div
        data-testid="media-lightbox-card"
        className="relative flex max-h-[82vh] max-w-[92vw] cursor-default items-center justify-center overflow-hidden rounded-2xl border border-zinc-700/75 bg-[#18181c]/95 shadow-2xl"
        onClick={(event) => event.stopPropagation()}
      >
        <div
          data-testid="media-lightbox-stage"
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={endPan}
          onPointerCancel={endPan}
          onWheel={handleWheel}
          onDoubleClick={handleDoubleClick}
          className={`flex select-none items-center justify-center overflow-hidden p-3 sm:p-5 touch-none ${
            isPanning ? "cursor-grabbing" : zoom > 1.05 ? "cursor-grab" : "cursor-zoom-in"
          }`}
        >
          <div
            data-testid="media-lightbox-transform"
            style={{
              transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom})`,
              transformOrigin: "center center"
            }}
            className="flex items-center justify-center transition-transform duration-75 ease-out"
          >
            {media.kind === "svg" && svgFitSize ? (
              <div
                data-testid="media-lightbox-svg-box"
                style={{
                  width: `${svgFitSize.width}px`,
                  height: `${svgFitSize.height}px`
                }}
                className="[&_svg]:block [&_svg]:h-full [&_svg]:w-full [&_svg]:max-h-none [&_svg]:max-w-none [&_svg]:pointer-events-none"
                dangerouslySetInnerHTML={{ __html: normalizedSvg }}
              />
            ) : media.kind === "image" ? (
              <img
                src={media.src}
                alt={media.alt}
                draggable={false}
                className="block max-h-[78vh] max-w-[88vw] w-auto h-auto rounded-xl object-contain pointer-events-none"
              />
            ) : null}
          </div>
        </div>
      </div>

      {/* Floating bottom zoom pill */}
      <div
        className="pointer-events-none fixed inset-x-0 bottom-[calc(1.25rem+env(safe-area-inset-bottom))] z-30 flex justify-center"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="pointer-events-auto inline-flex items-center gap-1 rounded-full border border-zinc-700/80 bg-zinc-900/90 px-2 py-1 text-xs text-zinc-200 shadow-xl backdrop-blur">
          <button
            type="button"
            aria-label="Zoom out"
            disabled={zoom <= MIN_ZOOM}
            onClick={zoomOut}
            className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-sm font-semibold text-zinc-200 transition hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-40"
          >
            −
          </button>
          <button
            type="button"
            aria-label="Reset zoom"
            title="Reset zoom and pan (0)"
            onClick={resetView}
            className="min-w-12 cursor-pointer rounded-full px-2 py-1 font-mono text-[11px] font-medium text-zinc-200 transition hover:bg-zinc-800"
          >
            {percent}%
          </button>
          <button
            type="button"
            aria-label="Zoom in"
            disabled={zoom >= MAX_ZOOM}
            onClick={zoomIn}
            className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-sm font-semibold text-zinc-200 transition hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-40"
          >
            +
          </button>
        </div>
      </div>
    </div>
  );

  return typeof document !== "undefined" ? createPortal(dialog, document.body) : dialog;
}
