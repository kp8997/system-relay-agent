import { MAX_IMAGES_PER_MESSAGE } from "../shared/chat.js";

export const CLIENT_MAX_RAW_IMAGE_BYTES = 15 * 1024 * 1024;
export const CLIENT_MAX_UPLOAD_IMAGE_BYTES = 4 * 1024 * 1024;
export const CLIENT_PASSTHROUGH_MAX_BYTES = 512 * 1024;
export const CLIENT_MAX_IMAGE_EDGE_PX = 2560;
export const CLIENT_MAX_IMAGES_PER_MESSAGE = MAX_IMAGES_PER_MESSAGE;

const DIRECT_ACP_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp"]);
const DIRECT_ACP_IMAGE_EXTENSIONS = /\.(png|jpe?g|webp)$/i;

const ACCEPTED_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/heic",
  "image/heif",
  "image/heic-sequence",
  "image/heif-sequence",
  "image/avif",
  "image/gif"
]);
const ACCEPTED_IMAGE_EXTENSIONS = /\.(png|jpe?g|webp|heic|heif|avif|gif)$/i;

function normalizeClientMime(rawMime: string): string {
  const mime = rawMime.trim().toLowerCase();
  return mime === "image/jpg" ? "image/jpeg" : mime;
}

export function formatBytesCompact(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${Math.round(bytes / 1024)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function isSupportedImageFile(file: Pick<File, "type" | "name">): boolean {
  const mime = normalizeClientMime(file.type);
  if (mime && mime !== "application/octet-stream") {
    return ACCEPTED_IMAGE_MIMES.has(mime);
  }
  return ACCEPTED_IMAGE_EXTENSIONS.test(file.name.trim());
}

export function isDirectAcpImageFile(file: Pick<File, "type" | "name">): boolean {
  const mime = normalizeClientMime(file.type);
  if (mime && mime !== "application/octet-stream") {
    return DIRECT_ACP_IMAGE_MIMES.has(mime);
  }
  return DIRECT_ACP_IMAGE_EXTENSIONS.test(file.name.trim());
}

const CLIPBOARD_MIME_EXTENSIONS: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/heic": "heic",
  "image/heic-sequence": "heic",
  "image/heif": "heif",
  "image/heif-sequence": "heif",
  "image/avif": "avif",
  "image/gif": "gif"
};

export function clipboardMimeToExtension(mimeType: string): string {
  return CLIPBOARD_MIME_EXTENSIONS[normalizeClientMime(mimeType)] ?? "png";
}

/**
 * Extracts supported image files from a DOM `paste` event's `clipboardData`,
 * normalizing unnamed clipboard blobs to sequential filenames.
 */
export function extractPastedImageFiles(clipboardData: DataTransfer | null | undefined): File[] {
  const rawFiles: File[] = [];
  for (const item of Array.from(clipboardData?.items ?? [])) {
    if (item.kind === "file") {
      const file = item.getAsFile();
      if (file && isSupportedImageFile(file)) {
        rawFiles.push(file);
      }
    }
  }
  if (rawFiles.length === 0) {
    for (const file of Array.from(clipboardData?.files ?? [])) {
      if (isSupportedImageFile(file)) {
        rawFiles.push(file);
      }
    }
  }
  return rawFiles.map((file, index) => {
    if (file.name.trim()) {
      return file;
    }
    const ext = clipboardMimeToExtension(file.type);
    return new File([file], `pasted-image-${index + 1}.${ext}`, {
      type: file.type || "image/png"
    });
  });
}
