import { lazy, Suspense } from "react";
import type { ArtifactRecord } from "../shared/chat.js";
import { artifactDownloadUrl } from "./chatClient.js";

const LazyMediaLightbox = lazy(async () => {
  const mod = await import("./MediaLightbox.js");
  return { default: mod.MediaLightbox };
});

/**
 * Output images open in the in-app lightbox. Opening the raw file in a new tab leaves the PWA for
 * Safari's image page: white, stretched, with Safari's toolbar blurring the top of the image.
 */
export function isLightboxImage(mimeType: string | undefined): boolean {
  return Boolean(mimeType?.startsWith("image/")) && mimeType !== "image/svg+xml";
}

export function artifactFileName(artifact: ArtifactRecord): string {
  return artifact.filePath?.split("/").pop() || artifact.title;
}

function triggerDownload(url: string, filename: string): void {
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
}

export interface ArtifactImageLightboxProps {
  /** Images the viewer can step through, in display order. */
  images: readonly ArtifactRecord[];
  /** Index into `images` of the one shown, or null when closed. */
  index: number | null;
  onIndexChange: (index: number | null) => void;
  /** Download file name; defaults to the file's own name. */
  downloadName?: (artifact: ArtifactRecord) => string;
}

export function ArtifactImageLightbox({ images, index, onIndexChange, downloadName }: ArtifactImageLightboxProps) {
  const current = index === null ? null : images[index];
  if (index === null || !current) {
    return null;
  }
  const name = artifactFileName(current);
  const total = images.length;
  return (
    <Suspense fallback={null}>
      <LazyMediaLightbox
        open
        onClose={() => onIndexChange(null)}
        title={name}
        ariaLabel={`Image preview: ${name}`}
        media={{ kind: "image", src: artifactDownloadUrl(current.id, { inline: true }), alt: name }}
        onDownload={() => triggerDownload(artifactDownloadUrl(current.id), downloadName?.(current) ?? name)}
        downloadLabel="Download image"
        onPrev={index > 0 ? () => onIndexChange(index - 1) : undefined}
        onNext={index < total - 1 ? () => onIndexChange(index + 1) : undefined}
        position={total > 1 ? { index, total } : null}
      />
    </Suspense>
  );
}
