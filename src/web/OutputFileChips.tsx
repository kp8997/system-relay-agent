import { useState } from "react";
import type { ArtifactRecord } from "../shared/chat.js";
import { ArtifactImageLightbox, isLightboxImage } from "./ArtifactImageLightbox.js";
import { artifactDownloadUrl, canPreviewArtifactInline, formatArtifactSize } from "./chatClient.js";
import { saveFile } from "./fileSave.js";
import { FileTypeIcon } from "./FileTypeIcon.js";

export interface OutputFileChipsProps {
  files: readonly ArtifactRecord[];
  onOpenLibrary?: () => void;
}

/**
 * Plan 34: files the agent made during a turn, shown under its reply with one-tap download
 * Images open in the in-app lightbox (stepping through this reply's images); PDFs and other safe
 * types open inline in a new tab.
 */
export function OutputFileChips({ files, onOpenLibrary }: OutputFileChipsProps) {
  const [openImage, setOpenImage] = useState<number | null>(null);
  const images = files.filter((file) => isLightboxImage(file.mimeType));
  if (files.length === 0) {
    return null;
  }
  return (
    <div
      className="mx-auto flex w-full max-w-3xl flex-col gap-1.5 px-1 pb-2"
      aria-label="Files from this reply"
    >
      <div className="flex items-center justify-between gap-2 text-[11px] text-zinc-500">
        <span>
          {files.length === 1 ? "1 file ready" : `${files.length} files ready`}
        </span>
        {onOpenLibrary ? (
          <button
            type="button"
            onClick={onOpenLibrary}
            className="cursor-pointer rounded px-1 text-[11px] text-zinc-400 underline-offset-2 hover:text-zinc-200 hover:underline focus-visible:ring-2 focus-visible:ring-zinc-400"
          >
            All files
          </button>
        ) : null}
      </div>
      <ul className="flex flex-wrap gap-1.5">
        {files.map((file) => {
          const name = file.filePath?.split("/").pop() ?? file.title;
          const previewable = canPreviewArtifactInline(file.mimeType);
          const imageIndex = images.indexOf(file);
          return (
            <li
              key={file.id}
              className="flex min-w-0 max-w-full items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-900/80 py-1.5 pr-1.5 pl-2.5"
            >
              <FileTypeIcon filename={name} />
              {imageIndex >= 0 ? (
                <button
                  type="button"
                  onClick={() => setOpenImage(imageIndex)}
                  title={`View ${name}`}
                  className="min-w-0 cursor-zoom-in truncate text-left text-xs font-medium text-zinc-100 hover:underline focus-visible:ring-2 focus-visible:ring-sky-400"
                >
                  {name}
                </button>
              ) : previewable ? (
                <a
                  href={artifactDownloadUrl(file.id, { inline: true })}
                  target="_blank"
                  rel="noopener noreferrer"
                  title={`Preview ${name}`}
                  className="min-w-0 truncate text-xs font-medium text-zinc-100 hover:underline"
                >
                  {name}
                </a>
              ) : (
                <span className="min-w-0 truncate text-xs font-medium text-zinc-100" title={name}>
                  {name}
                </span>
              )}
              <span className="shrink-0 text-[10px] text-zinc-500">
                {formatArtifactSize(file.sizeBytes)}
              </span>
              <a
                href={artifactDownloadUrl(file.id)}
                download={name}
                onClick={(event) => {
                  event.preventDefault();
                  saveFile({ url: artifactDownloadUrl(file.id) }, name);
                }}
                aria-label={`Download ${name}`}
                className="min-h-7 shrink-0 rounded-md border border-sky-500/40 bg-sky-500/15 px-2 py-0.5 text-[11px] font-medium text-sky-200 hover:bg-sky-500/25 focus-visible:ring-2 focus-visible:ring-sky-400"
              >
                Download
              </a>
            </li>
          );
        })}
      </ul>
      <ArtifactImageLightbox images={images} index={openImage} onIndexChange={setOpenImage} />
    </div>
  );
}
