import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";
import {
  MAX_IMAGES_PER_MESSAGE,
  type MessageAttachmentMimeType,
  type MessageAttachmentRecord
} from "../shared/chat.js";

export const MAX_RAW_UPLOAD_BYTES = 15 * 1024 * 1024;
export const MAX_STORED_IMAGE_BYTES = 4 * 1024 * 1024;
export const MAX_ATTACHMENTS_PER_MESSAGE = MAX_IMAGES_PER_MESSAGE;
export const PASSTHROUGH_MAX_BYTES = 512 * 1024;
export const MAX_IMAGE_EDGE_PX = 2560;
export const CONTAINER_SESSION_ATTACHMENTS_DIR = "/workspace/session_attachments";

const WEBP_QUALITY_LADDER: ReadonlyArray<{ maxEdge: number; quality: number }> = [
  { maxEdge: 2560, quality: 90 },
  { maxEdge: 2560, quality: 85 },
  { maxEdge: 2560, quality: 80 },
  { maxEdge: 2560, quality: 72 },
  { maxEdge: 2048, quality: 80 },
  { maxEdge: 2048, quality: 72 }
];

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);

export type DetectedImageMime =
  | MessageAttachmentMimeType
  | "image/gif"
  | "image/avif"
  | "image/heic"
  | "image/heif";

const ALLOWED_UPLOAD_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".heic",
  ".heif",
  ".avif",
  ".gif"
]);

const ALLOWED_DECLARED_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/heic",
  "image/heif",
  "image/heic-sequence",
  "image/heif-sequence",
  "image/avif",
  "image/gif"
]);

const AVIF_BRANDS = new Set(["avif", "avis"]);
const HEIC_BRANDS = new Set(["heic", "heix", "hevc", "hevx", "heim", "heis"]);
const HEIF_BRANDS = new Set(["mif1", "msf1"]);

export type SessionAttachmentErrorCode =
  | "bad_request"
  | "not_found"
  | "conflict"
  | "payload_too_large"
  | "unsupported_media_type"
  | "storage_error";

export class SessionAttachmentError extends Error {
  readonly code: SessionAttachmentErrorCode;
  readonly status: 400 | 404 | 409 | 413 | 415 | 500;

  constructor(
    code: SessionAttachmentErrorCode,
    message: string,
    status: 400 | 404 | 409 | 413 | 415 | 500
  ) {
    super(message);
    this.name = "SessionAttachmentError";
    this.code = code;
    this.status = status;
  }
}

export interface StoredMessageAttachmentRow {
  record: MessageAttachmentRecord;
  storedName: string;
  sha256: string;
}

export interface TurnImagePayload {
  mimeType: MessageAttachmentMimeType;
  dataBase64: string;
  filename: string;
  containerPath: string;
}

export interface OptimizedServerImage {
  buffer: Buffer;
  mimeType: MessageAttachmentMimeType;
  extension: string;
  wasOptimized: boolean;
}

function isDirectAcpMime(mimeType: DetectedImageMime): mimeType is MessageAttachmentMimeType {
  return mimeType === "image/png" || mimeType === "image/jpeg" || mimeType === "image/webp";
}

function extensionForMime(mimeType: MessageAttachmentMimeType): string {
  switch (mimeType) {
    case "image/png":
      return ".png";
    case "image/jpeg":
      return ".jpg";
    case "image/webp":
      return ".webp";
  }
}

export function detectActualImageMime(buffer: Buffer): DetectedImageMime | null {
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(PNG_MAGIC)) {
    return "image/png";
  }
  if (buffer.length >= 3 && buffer.subarray(0, 3).equals(JPEG_MAGIC)) {
    return "image/jpeg";
  }
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
    buffer.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  if (buffer.length >= 6) {
    const gifHeader = buffer.subarray(0, 6).toString("ascii");
    if (gifHeader === "GIF87a" || gifHeader === "GIF89a") {
      return "image/gif";
    }
  }
  if (buffer.length >= 12 && buffer.subarray(4, 8).toString("ascii") === "ftyp") {
    const brands: string[] = [buffer.subarray(8, 12).toString("ascii").toLowerCase()];
    const scanLimit = Math.min(64, buffer.length);
    for (let offset = 16; offset + 4 <= scanLimit; offset += 4) {
      brands.push(buffer.subarray(offset, offset + 4).toString("ascii").toLowerCase());
    }
    if (brands.some((brand) => AVIF_BRANDS.has(brand))) {
      return "image/avif";
    }
    if (brands.some((brand) => HEIC_BRANDS.has(brand))) {
      return "image/heic";
    }
    if (brands.some((brand) => HEIF_BRANDS.has(brand))) {
      return "image/heif";
    }
  }
  return null;
}

function sanitizeFilename(rawName: string | undefined, fallbackExt: string): string {
  const base = path.basename((rawName ?? "").replaceAll("\\", "/")).trim();
  const cleaned = base.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^\.+/, "");
  if (!cleaned) {
    return `image${fallbackExt}`;
  }
  return cleaned.slice(0, 120);
}

function assertSafeIdSegment(value: string, label: string): string {
  const trimmed = value.trim();
  if (
    !trimmed ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("..") ||
    trimmed.includes("\0")
  ) {
    throw new SessionAttachmentError("bad_request", `Invalid ${label}`, 400);
  }
  return trimmed;
}

function validateDeclaredType(
  rawFilename?: string,
  declaredMime?: string
): void {
  const ext = path.extname((rawFilename ?? "").trim()).toLowerCase();
  if (ext && !ALLOWED_UPLOAD_EXTENSIONS.has(ext)) {
    throw new SessionAttachmentError(
      "unsupported_media_type",
      `Unsupported image file extension "${ext}". Only PNG, JPEG, WebP, HEIC, AVIF, and GIF are allowed`,
      415
    );
  }

  const normalizedDeclared = declaredMime?.trim().toLowerCase();
  if (normalizedDeclared && normalizedDeclared !== "application/octet-stream") {
    if (!ALLOWED_DECLARED_IMAGE_MIMES.has(normalizedDeclared)) {
      throw new SessionAttachmentError(
        "unsupported_media_type",
        `Unsupported declared MIME type "${declaredMime}". Only PNG, JPEG, WebP, HEIC, AVIF, and GIF are allowed`,
        415
      );
    }
  }
}

function throwIfSharpImageDecodeError(actualMime: DetectedImageMime, error: unknown): never {
  const message = error instanceof Error ? error.message : String(error);
  if (
    (actualMime === "image/heic" || actualMime === "image/heif") &&
    /heif|hevc|codec|compression format|unsupported/i.test(message)
  ) {
    throw new SessionAttachmentError(
      "unsupported_media_type",
      "Server image decoder could not read this HEIC/HEIF stream; upload from the web app or convert to PNG/JPEG/WebP.",
      415
    );
  }
  throw new SessionAttachmentError(
    "unsupported_media_type",
    "Corrupted or unreadable image binary",
    415
  );
}

/**
 * Adaptive high-quality WebP image optimizer matching Phase 9 & Phase 10 policy:
 * - Rejects raw inputs > 15 MB (413) and unknown/spoofed binary formats (415)
 * - Accepts PNG, JPEG, WebP, HEIC/HEIF, AVIF, and GIF; trusts verified binary signatures
 *   over benign raster extension quirks (e.g. Safari Canvas PNG fallback)
 * - Passes through small direct-ACP screenshots (PNG/JPEG/WebP <= 512 KiB & <= 2560px) untouched
 * - Always transcodes HEIC/HEIF/AVIF/GIF and oversized images via WebP quality ladder
 * - Strips EXIF/GPS metadata while honoring EXIF orientation on re-encoded outputs
 */
export async function optimizeImageBuffer(
  buffer: Buffer,
  options: { filename?: string; declaredMime?: string } = {}
): Promise<OptimizedServerImage> {
  if (buffer.length === 0) {
    throw new SessionAttachmentError("bad_request", "Uploaded image file is empty", 400);
  }
  if (buffer.length > MAX_RAW_UPLOAD_BYTES) {
    throw new SessionAttachmentError(
      "payload_too_large",
      `Raw image (${buffer.length} bytes) exceeds 15 MB maximum upload ceiling`,
      413
    );
  }

  const actualMime = detectActualImageMime(buffer);
  if (!actualMime) {
    throw new SessionAttachmentError(
      "unsupported_media_type",
      "Only valid PNG, JPEG, WebP, HEIC, AVIF, and GIF images are supported",
      415
    );
  }
  validateDeclaredType(options.filename, options.declaredMime);

  const directAcp = isDirectAcpMime(actualMime);
  const originalExt = directAcp ? extensionForMime(actualMime) : ".webp";
  const sharpInputOptions = actualMime === "image/gif" ? { pages: 1 } : undefined;
  let width = 0;
  let height = 0;
  try {
    const meta = await sharp(buffer, sharpInputOptions).metadata();
    width = meta.width ?? 0;
    height = meta.height ?? 0;
  } catch (error) {
    throwIfSharpImageDecodeError(actualMime, error);
  }

  const longestEdge = Math.max(width, height);
  if (
    directAcp &&
    buffer.length <= PASSTHROUGH_MAX_BYTES &&
    longestEdge > 0 &&
    longestEdge <= MAX_IMAGE_EDGE_PX
  ) {
    return {
      buffer,
      mimeType: actualMime,
      extension: originalExt,
      wasOptimized: false
    };
  }

  let bestCandidate: Buffer | null = null;
  try {
    for (const step of WEBP_QUALITY_LADDER) {
      const encoded = await sharp(buffer, sharpInputOptions)
        .rotate()
        .resize(step.maxEdge, step.maxEdge, {
          fit: "inside",
          withoutEnlargement: true
        })
        .webp({ quality: step.quality, effort: 4 })
        .toBuffer();

      bestCandidate = encoded;
      if (encoded.length <= MAX_STORED_IMAGE_BYTES) {
        break;
      }
    }
  } catch (error) {
    throwIfSharpImageDecodeError(actualMime, error);
  }

  if (
    directAcp &&
    bestCandidate &&
    buffer.length <= MAX_STORED_IMAGE_BYTES &&
    bestCandidate.length > buffer.length * 0.9
  ) {
    return {
      buffer,
      mimeType: actualMime,
      extension: originalExt,
      wasOptimized: false
    };
  }

  if (bestCandidate && bestCandidate.length <= MAX_STORED_IMAGE_BYTES) {
    return {
      buffer: bestCandidate,
      mimeType: "image/webp",
      extension: ".webp",
      wasOptimized: true
    };
  }

  throw new SessionAttachmentError(
    "payload_too_large",
    "Image exceeds the 4 MB maximum stored size even after optimization",
    413
  );
}

export interface OptimizedAttachmentUpload {
  filename: string;
  extension: string;
  mimeType: MessageAttachmentMimeType;
  buffer: Buffer;
  sizeBytes: number;
  sha256: string;
}

export interface SessionAttachmentStore {
  readonly rootDir: string;
  optimizeAndHashUpload(input: {
    buffer: Buffer;
    filename?: string;
    declaredMime?: string;
  }): Promise<OptimizedAttachmentUpload>;
  writeOptimizedUpload(input: { sessionId: string; storedName: string; buffer: Buffer }): void;
  attachmentFileExists(sessionId: string, storedName: string): boolean;
  /** Where an attachment lives on disk (plan 26: uploaded to the bucket once). */
  attachmentFilePath(sessionId: string, storedName: string): string;
  prepareUpload(input: {
    sessionId: string;
    buffer: Buffer;
    filename?: string;
    declaredMime?: string;
  }): Promise<{
    id: string;
    sessionId: string;
    filename: string;
    storedName: string;
    mimeType: MessageAttachmentMimeType;
    sizeBytes: number;
    sha256: string;
    createdAt: string;
  }>;
  readAttachmentBytes(sessionId: string, storedName: string): Buffer;
  deleteAttachmentFile(sessionId: string, storedName: string): void;
  deleteSessionDirectory(sessionId: string): void;
  loadTurnImages(rows: readonly StoredMessageAttachmentRow[]): TurnImagePayload[];
}

/**
 * Host-side session attachment store managing validation, adaptive WebP optimization,
 * disk lifecycle, and ACP/sandbox payload hydration for session images.
 */
export function createSessionAttachmentStore(rootDirInput: string): SessionAttachmentStore {
  const rootDir = path.resolve(rootDirInput);

  const sessionDirFor = (sessionId: string): string => {
    const safeSession = assertSafeIdSegment(sessionId, "sessionId");
    return path.join(rootDir, safeSession);
  };

  const filePathFor = (sessionId: string, storedName: string): string => {
    const safeSessionDir = sessionDirFor(sessionId);
    const safeFile = assertSafeIdSegment(storedName, "storedName");
    const resolved = path.resolve(safeSessionDir, safeFile);
    if (!resolved.startsWith(`${safeSessionDir}${path.sep}`)) {
      throw new SessionAttachmentError("bad_request", "Invalid attachment file path", 400);
    }
    return resolved;
  };

  return {
    rootDir,
    async optimizeAndHashUpload(input) {
      const optimized = await optimizeImageBuffer(input.buffer, {
        filename: input.filename,
        declaredMime: input.declaredMime
      });
      const filename = sanitizeFilename(input.filename, optimized.extension);
      const sha256 = createHash("sha256").update(optimized.buffer).digest("hex");
      return {
        filename,
        extension: optimized.extension,
        mimeType: optimized.mimeType,
        buffer: optimized.buffer,
        sizeBytes: optimized.buffer.length,
        sha256
      };
    },
    writeOptimizedUpload(input) {
      const safeSessionDir = sessionDirFor(input.sessionId);
      fs.mkdirSync(safeSessionDir, { recursive: true });
      const targetPath = filePathFor(input.sessionId, input.storedName);
      fs.writeFileSync(targetPath, input.buffer);
    },
    attachmentFilePath(sessionId, storedName) {
      return filePathFor(sessionId, storedName);
    },
    attachmentFileExists(sessionId, storedName) {
      try {
        const hostPath = filePathFor(sessionId, storedName);
        return fs.existsSync(hostPath);
      } catch {
        return false;
      }
    },
    async prepareUpload(input) {
      const prepared = await this.optimizeAndHashUpload({
        buffer: input.buffer,
        filename: input.filename,
        declaredMime: input.declaredMime
      });
      const id = randomUUID();
      const storedName = `${id}${prepared.extension}`;
      const createdAt = new Date().toISOString();
      this.writeOptimizedUpload({
        sessionId: input.sessionId,
        storedName,
        buffer: prepared.buffer
      });

      return {
        id,
        sessionId: input.sessionId,
        filename: prepared.filename,
        storedName,
        mimeType: prepared.mimeType,
        sizeBytes: prepared.sizeBytes,
        sha256: prepared.sha256,
        createdAt
      };
    },
    readAttachmentBytes(sessionId, storedName) {
      const hostPath = filePathFor(sessionId, storedName);
      if (!fs.existsSync(hostPath)) {
        throw new SessionAttachmentError("not_found", "Attachment file not found on disk", 404);
      }
      return fs.readFileSync(hostPath);
    },
    deleteAttachmentFile(sessionId, storedName) {
      const hostPath = filePathFor(sessionId, storedName);
      fs.rmSync(hostPath, { force: true });
    },
    deleteSessionDirectory(sessionId) {
      const sessionDir = sessionDirFor(sessionId);
      fs.rmSync(sessionDir, { recursive: true, force: true });
    },
    loadTurnImages(rows) {
      return rows.map((row) => {
        const bytes = this.readAttachmentBytes(row.record.sessionId, row.storedName);
        return {
          mimeType: row.record.mimeType,
          dataBase64: bytes.toString("base64"),
          filename: row.record.filename,
          containerPath: `${CONTAINER_SESSION_ATTACHMENTS_DIR}/${row.storedName}`
        };
      });
    }
  };
}
