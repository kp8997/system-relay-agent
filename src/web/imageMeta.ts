export const CLIENT_MAX_RAW_IMAGE_BYTES = 15 * 1024 * 1024;
export const CLIENT_MAX_UPLOAD_IMAGE_BYTES = 4 * 1024 * 1024;
export const CLIENT_PASSTHROUGH_MAX_BYTES = 512 * 1024;
export const CLIENT_MAX_IMAGE_EDGE_PX = 2560;
export const CLIENT_MAX_IMAGES_PER_MESSAGE = 4;

const ACCEPTED_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp"]);
const ACCEPTED_IMAGE_EXTENSIONS = /\.(png|jpe?g|webp)$/i;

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
  const mime = file.type.trim().toLowerCase();
  if (mime) {
    return ACCEPTED_IMAGE_MIMES.has(mime === "image/jpg" ? "image/jpeg" : mime);
  }
  return ACCEPTED_IMAGE_EXTENSIONS.test(file.name.trim());
}
