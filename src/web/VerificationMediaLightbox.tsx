import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { IconButton } from "./IconButton.js";
import { DownloadIcon, XIcon } from "./icons.js";
import { useEscapeLayer } from "./keyboardLayers.js";

export type VerificationLightboxMedia =
  | { kind: "image"; src: string; alt: string }
  | { kind: "video"; src: string; filename: string };

export interface VerificationMediaLightboxProps {
  open: boolean;
  onClose: () => void;
  title: string;
  ariaLabel?: string;
  media: VerificationLightboxMedia;
  driveUrl?: string | null;
  onDownload?: () => void;
  downloadLabel?: string;
}

/**
 * Dedicated lightbox for verification captures (images and screen recordings) served from
 * local cache or streamed from Google Drive via `/api/verification/media/:id`.
 */
export function VerificationMediaLightbox({
  open,
  onClose,
  title,
  ariaLabel,
  media,
  driveUrl = null,
  onDownload,
  downloadLabel
}: VerificationMediaLightboxProps) {
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);

  useEscapeLayer(open, onClose, 300);

  useEffect(() => {
    if (!open) {
      return;
    }
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    closeButtonRef.current?.focus();
    return () => {
      document.body.style.overflow = previousOverflow;
    };
  }, [open]);

  if (!open || typeof document === "undefined") {
    return null;
  }

  const defaultAriaLabel =
    media.kind === "video" ? `Video preview: ${title}` : `Image preview: ${title}`;

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label={ariaLabel ?? defaultAriaLabel}
      data-testid="verification-media-lightbox"
      className="fixed inset-0 z-50 flex items-center justify-center bg-zinc-950/85 p-3 backdrop-blur-md sm:p-6"
      onClick={onClose}
    >
      {/* Top bar: title + actions */}
      <div
        className="pointer-events-none fixed inset-x-0 top-0 z-30 flex items-center justify-between gap-2 bg-gradient-to-b from-zinc-950/80 to-transparent px-4 py-3 sm:px-6"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="pointer-events-auto flex min-w-0 items-center gap-2 rounded-full border border-zinc-700/80 bg-zinc-900/90 px-3 py-1.5 text-xs font-medium text-zinc-100 shadow-xl backdrop-blur-md">
          <span className="truncate max-w-[50vw]">{title}</span>
        </div>

        <div className="pointer-events-auto flex items-center gap-1.5 rounded-full border border-zinc-700/80 bg-zinc-900/90 p-1 shadow-xl backdrop-blur-md">
          {driveUrl && (
            <a
              href={driveUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="rounded-full px-2.5 py-1 text-xs font-medium text-sky-300 transition hover:bg-zinc-800 hover:text-sky-200"
            >
              Open in Drive
            </a>
          )}
          {onDownload && (
            <IconButton
              label={downloadLabel ?? (media.kind === "video" ? "Download video" : "Download image")}
              tooltip={downloadLabel ?? (media.kind === "video" ? "Download video" : "Download image")}
              onClick={onDownload}
            >
              <DownloadIcon />
            </IconButton>
          )}
          <IconButton
            ref={closeButtonRef}
            label="Close"
            tooltip="Close (Esc)"
            onClick={onClose}
          >
            <XIcon />
          </IconButton>
        </div>
      </div>

      {/* Media card */}
      <div
        data-testid="verification-media-card"
        className="relative flex max-h-[84vh] max-w-[92vw] items-center justify-center overflow-hidden rounded-2xl border border-zinc-700/80 bg-[#121216]/95 p-2 shadow-2xl sm:p-4"
        onClick={(event) => event.stopPropagation()}
      >
        {media.kind === "video" ? (
          <video
            src={media.src}
            controls
            autoPlay
            playsInline
            aria-label={media.filename}
            className="block max-h-[78vh] max-w-[88vw] rounded-xl bg-black"
          />
        ) : (
          <img
            src={media.src}
            alt={media.alt}
            className="block max-h-[78vh] max-w-[88vw] h-auto w-auto rounded-xl bg-[#121216] object-contain"
          />
        )}
      </div>
    </div>,
    document.body
  );
}
