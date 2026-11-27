import { type PointerEvent as ReactPointerEvent, type WheelEvent as ReactWheelEvent, useCallback, useEffect, useRef, useState } from "react";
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

const MIN_ZOOM = 0.5;
const MAX_ZOOM = 4;
const ZOOM_STEP = 0.25;

function clampZoom(next: number): number {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Number(next.toFixed(2))));
}

/**
 * Full-viewport Antigravity-style zoomable and pointer-pannable media lightbox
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
    }
  }, [open, media, resetView]);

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

  if (!open) {
    return null;
  }

  const percent = Math.round(zoom * 100);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={ariaLabel ?? title}
      className="fixed inset-0 z-50 flex flex-col bg-black/85 p-3 backdrop-blur-sm sm:p-5"
      onClick={onClose}
    >
      <div
        className="relative mx-auto flex h-full w-full max-w-6xl flex-col overflow-hidden rounded-2xl border border-zinc-700/80 bg-[#121215] shadow-2xl"
        onClick={(event) => event.stopPropagation()}
      >
        {/* Top chrome */}
        <div className="pointer-events-none absolute inset-x-0 top-0 z-20 flex items-center justify-between gap-2 p-3 sm:p-4">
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

        {/* Pan & Zoom viewport */}
        <div
          data-testid="media-lightbox-stage"
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={endPan}
          onPointerCancel={endPan}
          onWheel={handleWheel}
          onDoubleClick={handleDoubleClick}
          className={`flex flex-1 select-none items-center justify-center overflow-hidden p-8 touch-none ${
            isPanning ? "cursor-grabbing" : "cursor-grab"
          }`}
        >
          <div
            data-testid="media-lightbox-transform"
            style={{
              transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom})`,
              transformOrigin: "center center"
            }}
            className="flex max-h-full max-w-full items-center justify-center transition-transform duration-75 ease-out"
          >
            {media.kind === "svg" ? (
              <div
                className="[&_svg]:max-h-[78vh] [&_svg]:max-w-full [&_svg]:pointer-events-none"
                dangerouslySetInnerHTML={{ __html: media.svg }}
              />
            ) : (
              <img
                src={media.src}
                alt={media.alt}
                draggable={false}
                className="max-h-[80vh] max-w-full rounded-lg object-contain shadow-xl pointer-events-none"
              />
            )}
          </div>
        </div>

        {/* Bottom floating zoom pill */}
        <div className="pointer-events-none absolute inset-x-0 bottom-4 z-20 flex justify-center">
          <div className="pointer-events-auto inline-flex items-center gap-1 rounded-full border border-zinc-700/80 bg-zinc-900/95 px-2 py-1 text-xs text-zinc-200 shadow-xl backdrop-blur">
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
    </div>
  );
}
