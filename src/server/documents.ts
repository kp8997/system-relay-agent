import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import type {
  DocumentExtractionStatus,
  DocumentRecord
} from "../shared/chat.js";
import { DEFAULT_DOC_MAX_FILE_BYTES, DEFAULT_DOC_MAX_TOTAL_BYTES } from "./config.js";
import type { RelayDatabase } from "./db.js";

export type DocumentErrorCode =
  | "bad_request"
  | "forbidden_path"
  | "not_found"
  | "conflict"
  | "payload_too_large"
  | "unsupported_media_type";

export class DocumentLibraryError extends Error {
  readonly code: DocumentErrorCode;
  readonly status: 400 | 403 | 404 | 409 | 413 | 415;

  constructor(
    code: DocumentErrorCode,
    message: string,
    status: 400 | 403 | 404 | 409 | 413 | 415
  ) {
    super(message);
    this.name = "DocumentLibraryError";
    this.code = code;
    this.status = status;
  }
}

export interface AllowedDocumentType {
  extension: string;
  canonicalMimeType: string;
  kind: "text" | "pdf" | "docx" | "image";
  acceptedDeclaredMimes: ReadonlySet<string>;
}

const ALLOWED_DOCUMENT_TYPES: Record<string, AllowedDocumentType> = {
  ".md": {
    extension: ".md",
    canonicalMimeType: "text/markdown",
    kind: "text",
    acceptedDeclaredMimes: new Set(["text/markdown", "text/x-markdown", "text/plain"])
  },
  ".txt": {
    extension: ".txt",
    canonicalMimeType: "text/plain",
    kind: "text",
    acceptedDeclaredMimes: new Set(["text/plain"])
  },
  ".json": {
    extension: ".json",
    canonicalMimeType: "application/json",
    kind: "text",
    acceptedDeclaredMimes: new Set(["application/json", "text/json", "text/plain"])
  },
  ".yaml": {
    extension: ".yaml",
    canonicalMimeType: "application/yaml",
    kind: "text",
    acceptedDeclaredMimes: new Set(["application/yaml", "text/yaml", "application/x-yaml", "text/plain"])
  },
  ".yml": {
    extension: ".yml",
    canonicalMimeType: "application/yaml",
    kind: "text",
    acceptedDeclaredMimes: new Set(["application/yaml", "text/yaml", "application/x-yaml", "text/plain"])
  },
  ".csv": {
    extension: ".csv",
    canonicalMimeType: "text/csv",
    kind: "text",
    acceptedDeclaredMimes: new Set(["text/csv", "application/csv", "text/plain"])
  },
  ".pdf": {
    extension: ".pdf",
    canonicalMimeType: "application/pdf",
    kind: "pdf",
    acceptedDeclaredMimes: new Set(["application/pdf", "application/x-pdf"])
  },
  ".docx": {
    extension: ".docx",
    canonicalMimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    kind: "docx",
    acceptedDeclaredMimes: new Set([
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "application/zip"
    ])
  },
  ".png": {
    extension: ".png",
    canonicalMimeType: "image/png",
    kind: "image",
    acceptedDeclaredMimes: new Set(["image/png"])
  },
  ".jpg": {
    extension: ".jpg",
    canonicalMimeType: "image/jpeg",
    kind: "image",
    acceptedDeclaredMimes: new Set(["image/jpeg", "image/jpg"])
  },
  ".jpeg": {
    extension: ".jpeg",
    canonicalMimeType: "image/jpeg",
    kind: "image",
    acceptedDeclaredMimes: new Set(["image/jpeg", "image/jpg"])
  },
  ".webp": {
    extension: ".webp",
    canonicalMimeType: "image/webp",
    kind: "image",
    acceptedDeclaredMimes: new Set(["image/webp"])
  }
};

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);
const ZIP_LOCAL_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
const ELF_MAGIC = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);
const GZIP_MAGIC = Buffer.from([0x1f, 0x8b]);
const MAX_DECOMPRESSED_STREAM_BYTES = 20 * 1024 * 1024;
const MAX_DOC_TEXT_PREVIEW_CHARS = 64 * 1024;

function isPng(buffer: Buffer): boolean {
  return buffer.length >= 8 && buffer.subarray(0, 8).equals(PNG_MAGIC);
}

function isJpeg(buffer: Buffer): boolean {
  return buffer.length >= 3 && buffer.subarray(0, 3).equals(JPEG_MAGIC);
}

function isWebp(buffer: Buffer): boolean {
  return (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
    buffer.subarray(8, 12).toString("ascii") === "WEBP"
  );
}

function isPdf(buffer: Buffer): boolean {
  return buffer.length >= 5 && buffer.subarray(0, 5).toString("ascii") === "%PDF-";
}

function isZip(buffer: Buffer): boolean {
  return buffer.length >= 4 && buffer.subarray(0, 4).equals(ZIP_LOCAL_MAGIC);
}

function hasDisallowedBinaryHeader(buffer: Buffer): boolean {
  if (buffer.includes(0)) {
    return true;
  }
  if (isPdf(buffer) || isPng(buffer) || isJpeg(buffer) || isWebp(buffer) || isZip(buffer)) {
    return true;
  }
  if (buffer.length >= 4 && buffer.subarray(0, 4).equals(ELF_MAGIC)) {
    return true;
  }
  if (buffer.length >= 2 && buffer.subarray(0, 2).equals(GZIP_MAGIC)) {
    return true;
  }
  if (buffer.length >= 2 && buffer[0] === 0x4d && buffer[1] === 0x5a) {
    return true;
  }
  return false;
}

interface ZipCentralEntry {
  name: string;
  compressionMethod: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

function readZipCentralEntries(buffer: Buffer): ZipCentralEntry[] {
  const minEocdOffset = Math.max(0, buffer.length - 65_557);
  let eocdOffset = -1;
  for (let i = buffer.length - 22; i >= minEocdOffset; i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new DocumentLibraryError(
      "unsupported_media_type",
      "Invalid DOCX container (missing ZIP End of Central Directory)",
      415
    );
  }

  const totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  const centralSize = buffer.readUInt32LE(eocdOffset + 12);
  const centralOffset = buffer.readUInt32LE(eocdOffset + 16);
  if (centralOffset + centralSize > eocdOffset) {
    throw new DocumentLibraryError("unsupported_media_type", "Corrupted DOCX central directory", 415);
  }

  const entries: ZipCentralEntry[] = [];
  let cursor = centralOffset;
  for (let i = 0; i < totalEntries && cursor + 46 <= centralOffset + centralSize; i += 1) {
    if (buffer.readUInt32LE(cursor) !== 0x02014b50) {
      break;
    }
    const compressionMethod = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const fileNameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const localHeaderOffset = buffer.readUInt32LE(cursor + 42);
    const nameStart = cursor + 46;
    const name = buffer.subarray(nameStart, nameStart + fileNameLength).toString("utf8");

    entries.push({
      name,
      compressionMethod,
      compressedSize,
      uncompressedSize,
      localHeaderOffset
    });
    cursor = nameStart + fileNameLength + extraLength + commentLength;
  }

  return entries;
}

function readZipEntryBuffer(zipBuffer: Buffer, entry: ZipCentralEntry): Buffer {
  if (entry.uncompressedSize > MAX_DECOMPRESSED_STREAM_BYTES) {
    throw new DocumentLibraryError(
      "unsupported_media_type",
      "DOCX XML entry exceeds maximum safe extraction limit",
      415
    );
  }
  const lh = entry.localHeaderOffset;
  if (lh + 30 > zipBuffer.length || zipBuffer.readUInt32LE(lh) !== 0x04034b50) {
    throw new DocumentLibraryError("unsupported_media_type", "Corrupted DOCX local entry header", 415);
  }
  const fileNameLen = zipBuffer.readUInt16LE(lh + 26);
  const extraLen = zipBuffer.readUInt16LE(lh + 28);
  const dataStart = lh + 30 + fileNameLen + extraLen;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > zipBuffer.length) {
    throw new DocumentLibraryError("unsupported_media_type", "Truncated DOCX entry payload", 415);
  }
  const payload = zipBuffer.subarray(dataStart, dataEnd);
  if (entry.compressionMethod === 0) {
    return payload;
  }
  if (entry.compressionMethod === 8) {
    return zlib.inflateRawSync(payload, { maxOutputLength: MAX_DECOMPRESSED_STREAM_BYTES });
  }
  throw new DocumentLibraryError(
    "unsupported_media_type",
    `Unsupported ZIP compression method ${entry.compressionMethod} in DOCX`,
    415
  );
}

function decodeXmlEntities(input: string): string {
  return input.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_match, entity: string) => {
    switch (entity) {
      case "amp":
        return "&";
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "quot":
        return '"';
      case "apos":
        return "'";
      default: {
        const codePoint = entity.startsWith("#x")
          ? Number.parseInt(entity.slice(2), 16)
          : Number.parseInt(entity.slice(1), 10);
        return Number.isFinite(codePoint) ? String.fromCodePoint(codePoint) : "";
      }
    }
  });
}

function extractDocxText(buffer: Buffer): { extractedText: string; extractionStatus: DocumentExtractionStatus } {
  const entries = readZipCentralEntries(buffer);
  const documentEntry = entries.find((entry) => entry.name === "word/document.xml");
  if (!documentEntry) {
    throw new DocumentLibraryError(
      "unsupported_media_type",
      "Uploaded .docx archive does not contain word/document.xml",
      415
    );
  }

  const xmlBuffer = readZipEntryBuffer(buffer, documentEntry);
  const xml = xmlBuffer.toString("utf8");
  const withBreaks = xml
    .replace(/<\/w:p>/g, "\n")
    .replace(/<w:br[^>]*\/>/g, "\n")
    .replace(/<w:tab[^>]*\/>/g, "\t")
    .replace(/<[^>]+>/g, "");
  const decoded = decodeXmlEntities(withBreaks)
    .replace(/\r\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return {
    extractedText: decoded,
    extractionStatus: decoded.length > 0 ? "indexed" : "empty"
  };
}

function decodePdfLiteralString(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    const next = raw[i + 1];
    if (next === undefined) {
      break;
    }
    i += 1;
    switch (next) {
      case "n":
        out += "\n";
        break;
      case "r":
        out += "\r";
        break;
      case "t":
        out += "\t";
        break;
      case "b":
        out += "\b";
        break;
      case "f":
        out += "\f";
        break;
      case "(":
      case ")":
      case "\\":
        out += next;
        break;
      case "\r":
        if (raw[i + 1] === "\n") {
          i += 1;
        }
        break;
      case "\n":
        break;
      default: {
        if (next >= "0" && next <= "7") {
          let oct = next;
          for (let k = 0; k < 2 && i + 1 < raw.length; k += 1) {
            const d = raw[i + 1]!;
            if (d >= "0" && d <= "7") {
              oct += d;
              i += 1;
            } else {
              break;
            }
          }
          out += String.fromCharCode(Number.parseInt(oct, 8));
        } else {
          out += next;
        }
      }
    }
  }
  return out;
}

function decodePdfHexString(hex: string): string {
  const clean = hex.replace(/\s+/g, "");
  if (clean.length === 0) {
    return "";
  }
  const padded = clean.length % 2 === 1 ? `${clean}0` : clean;
  const bytes = Buffer.from(padded, "hex");
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    let out = "";
    for (let i = 2; i + 1 < bytes.length; i += 2) {
      out += String.fromCharCode((bytes[i]! << 8) | bytes[i + 1]!);
    }
    return out;
  }
  return bytes.toString("latin1");
}

function extractPdfOperatorsText(content: string): string[] {
  const chunks: string[] = [];
  let i = 0;

  while (i < content.length) {
    const btIndex = content.indexOf("BT", i);
    if (btIndex === -1) {
      break;
    }
    const prev = btIndex > 0 ? content[btIndex - 1] : " ";
    const next = btIndex + 2 < content.length ? content[btIndex + 2] : " ";
    if (prev && !/\s/.test(prev) && next && !/\s/.test(next)) {
      i = btIndex + 2;
      continue;
    }
    const etIndex = content.indexOf("ET", btIndex + 2);
    const blockEnd = etIndex === -1 ? content.length : etIndex;
    const block = content.slice(btIndex + 2, blockEnd);
    i = etIndex === -1 ? content.length : etIndex + 2;

    let j = 0;
    const blockParts: string[] = [];
    while (j < block.length) {
      const ch = block[j]!;
      if (ch === "(") {
        j += 1;
        let depth = 1;
        let raw = "";
        while (j < block.length && depth > 0) {
          const cur = block[j]!;
          if (cur === "\\") {
            raw += cur;
            if (j + 1 < block.length) {
              raw += block[j + 1]!;
              j += 2;
              continue;
            }
          } else if (cur === "(") {
            depth += 1;
          } else if (cur === ")") {
            depth -= 1;
            if (depth === 0) {
              j += 1;
              break;
            }
          }
          raw += cur;
          j += 1;
        }
        const decoded = decodePdfLiteralString(raw).trim();
        if (decoded) {
          blockParts.push(decoded);
        }
        continue;
      }

      if (ch === "<" && block[j + 1] !== "<") {
        const closeIdx = block.indexOf(">", j + 1);
        if (closeIdx !== -1) {
          const hexContent = block.slice(j + 1, closeIdx);
          if (/^[0-9a-fA-F\s]+$/.test(hexContent)) {
            const decoded = decodePdfHexString(hexContent).trim();
            if (decoded) {
              blockParts.push(decoded);
            }
          }
          j = closeIdx + 1;
          continue;
        }
      }
      j += 1;
    }

    if (blockParts.length > 0) {
      chunks.push(blockParts.join(" "));
    }
  }

  return chunks;
}

function extractPdfText(buffer: Buffer): { extractedText: string; extractionStatus: DocumentExtractionStatus } {
  const latin = buffer.toString("latin1");
  const allParts: string[] = [];
  let cursor = 0;

  while (cursor < latin.length) {
    const streamIdx = latin.indexOf("stream", cursor);
    if (streamIdx === -1) {
      break;
    }
    const headerSlice = latin.slice(Math.max(0, streamIdx - 256), streamIdx);
    let dataStart = streamIdx + "stream".length;
    if (latin[dataStart] === "\r" && latin[dataStart + 1] === "\n") {
      dataStart += 2;
    } else if (latin[dataStart] === "\n" || latin[dataStart] === "\r") {
      dataStart += 1;
    } else {
      cursor = streamIdx + 6;
      continue;
    }

    const endIdx = latin.indexOf("endstream", dataStart);
    if (endIdx === -1) {
      break;
    }
    cursor = endIdx + "endstream".length;

    let streamEnd = endIdx;
    while (streamEnd > dataStart && (latin[streamEnd - 1] === "\n" || latin[streamEnd - 1] === "\r")) {
      streamEnd -= 1;
    }

    const streamBuf = buffer.subarray(dataStart, streamEnd);
    let decodedStream = "";
    if (/FlateDecode/.test(headerSlice)) {
      try {
        const inflated = zlib.inflateSync(streamBuf, {
          maxOutputLength: MAX_DECOMPRESSED_STREAM_BYTES
        });
        decodedStream = inflated.toString("latin1");
      } catch {
        continue;
      }
    } else {
      decodedStream = streamBuf.toString("latin1");
    }

    allParts.push(...extractPdfOperatorsText(decodedStream));
  }

  if (allParts.length === 0) {
    allParts.push(...extractPdfOperatorsText(latin));
  }

  const normalized = allParts.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  return {
    extractedText: normalized,
    extractionStatus: normalized.length > 0 ? "indexed" : "empty"
  };
}

export function extractDocumentText(
  buffer: Buffer,
  extension: string
): { extractedText: string; extractionStatus: DocumentExtractionStatus } {
  const normalizedExt = extension.toLowerCase();
  const typeSpec = ALLOWED_DOCUMENT_TYPES[normalizedExt];
  if (!typeSpec) {
    return { extractedText: "", extractionStatus: "failed" };
  }

  if (typeSpec.kind === "text") {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(buffer).replace(/\r\n/g, "\n").trim();
    return {
      extractedText: text,
      extractionStatus: text.length > 0 ? "indexed" : "empty"
    };
  }

  if (typeSpec.kind === "docx") {
    return extractDocxText(buffer);
  }

  if (typeSpec.kind === "pdf") {
    return extractPdfText(buffer);
  }

  return {
    extractedText: "",
    extractionStatus: "binary"
  };
}

export function validateUploadMagicAndMime(
  buffer: Buffer,
  filename: string,
  declaredMime?: string | null
): AllowedDocumentType {
  const baseName = path.basename(filename);
  const ext = path.extname(baseName).toLowerCase();
  const typeSpec = ALLOWED_DOCUMENT_TYPES[ext];
  if (!ext || !typeSpec) {
    throw new DocumentLibraryError(
      "unsupported_media_type",
      `Unsupported file extension "${ext || "(none)"}"`,
      415
    );
  }

  const normalizedDeclared = declaredMime?.split(";")[0]?.trim().toLowerCase() ?? "";
  if (
    normalizedDeclared &&
    normalizedDeclared !== "application/octet-stream" &&
    !typeSpec.acceptedDeclaredMimes.has(normalizedDeclared)
  ) {
    throw new DocumentLibraryError(
      "unsupported_media_type",
      `MIME type "${normalizedDeclared}" does not match extension "${ext}"`,
      415
    );
  }

  if (typeSpec.kind === "pdf") {
    if (!isPdf(buffer)) {
      throw new DocumentLibraryError(
        "unsupported_media_type",
        "File signature does not match PDF (%PDF-)",
        415
      );
    }
    return typeSpec;
  }

  if (typeSpec.kind === "docx") {
    if (!isZip(buffer)) {
      throw new DocumentLibraryError(
        "unsupported_media_type",
        "File signature does not match DOCX ZIP header",
        415
      );
    }
    const entries = readZipCentralEntries(buffer);
    if (!entries.some((entry) => entry.name === "word/document.xml")) {
      throw new DocumentLibraryError(
        "unsupported_media_type",
        "Archive is missing word/document.xml required for DOCX",
        415
      );
    }
    return typeSpec;
  }

  if (typeSpec.kind === "image") {
    const validImage =
      (ext === ".png" && isPng(buffer)) ||
      ((ext === ".jpg" || ext === ".jpeg") && isJpeg(buffer)) ||
      (ext === ".webp" && isWebp(buffer));
    if (!validImage) {
      throw new DocumentLibraryError(
        "unsupported_media_type",
        `Image magic bytes do not match "${ext}"`,
        415
      );
    }
    return typeSpec;
  }

  if (hasDisallowedBinaryHeader(buffer)) {
    throw new DocumentLibraryError(
      "unsupported_media_type",
      `Binary signature is not permitted for text extension "${ext}"`,
      415
    );
  }
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    throw new DocumentLibraryError(
      "unsupported_media_type",
      `File content is not valid UTF-8 for "${ext}"`,
      415
    );
  }

  return typeSpec;
}

function sanitizeSafeSegment(raw: string, label: string): string {
  if (!raw || raw.trim().length === 0 || raw.trim() !== raw) {
    throw new DocumentLibraryError("bad_request", `${label} must not be empty`, 400);
  }
  if (raw.includes("\0") || raw.includes("\\") || raw.includes("/")) {
    throw new DocumentLibraryError(
      "bad_request",
      `${label} contains illegal path characters: "${raw}"`,
      400
    );
  }
  if (raw === "." || raw === ".." || raw.startsWith(".")) {
    throw new DocumentLibraryError(
      "forbidden_path",
      `Hidden or dot-prefixed ${label} is not allowed: "${raw}"`,
      403
    );
  }
  return raw;
}

/** Folders a file can be uploaded into: PRD tasks or notes. */
export type UploadZone = "tasks" | "notes";

export function sanitizeOriginalsTargetPath(
  uploadedDocsRoot: string,
  rawFilename: string,
  rawFolder?: string | null,
  zone: UploadZone = "notes"
): {
  filename: string;
  relativePath: string;
  originalsRealRoot: string;
  targetPath: string;
} {
  if (!rawFilename || typeof rawFilename !== "string") {
    throw new DocumentLibraryError("bad_request", "Filename is required", 400);
  }
  if (rawFilename.includes("\0") || rawFilename.includes("\\")) {
    throw new DocumentLibraryError("bad_request", `Invalid filename: "${rawFilename}"`, 400);
  }
  if (rawFilename.includes("/")) {
    throw new DocumentLibraryError(
      "bad_request",
      `Filename must not contain directory separators: "${rawFilename}"`,
      400
    );
  }

  const filename = sanitizeSafeSegment(rawFilename, "filename");
  const folderSegments: string[] = [];
  if (rawFolder && rawFolder.trim().length > 0) {
    const trimmedFolder = rawFolder.trim();
    if (trimmedFolder.includes("\0") || trimmedFolder.includes("\\") || trimmedFolder.startsWith("/")) {
      throw new DocumentLibraryError("bad_request", `Invalid folder path: "${trimmedFolder}"`, 400);
    }
    for (const seg of trimmedFolder.split("/").filter((s) => s.length > 0)) {
      folderSegments.push(sanitizeSafeSegment(seg, "folder segment"));
    }
  }

  const originalsHostRoot = path.join(path.resolve(uploadedDocsRoot), zone);
  fs.mkdirSync(originalsHostRoot, { recursive: true });
  const originalsRealRoot = fs.realpathSync(originalsHostRoot);

  const relativeInsideOriginals = [...folderSegments, filename].join("/");
  const targetParent = path.resolve(originalsRealRoot, ...folderSegments);
  if (folderSegments.length > 0) {
    fs.mkdirSync(targetParent, { recursive: true });
  }
  const parentReal = fs.realpathSync(targetParent);
  const parentRel = path.relative(originalsRealRoot, parentReal);
  if (parentRel.startsWith("..") || path.isAbsolute(parentRel)) {
    throw new DocumentLibraryError("forbidden_path", `Upload target escapes ${zone} directory`, 403);
  }

  const targetPath = path.join(parentReal, filename);
  return {
    filename,
    relativePath: `${zone}/${relativeInsideOriginals}`,
    originalsRealRoot,
    targetPath
  };
}

export interface UploadOriginalDocumentInput {
  db: RelayDatabase;
  uploadedDocsRoot: string;
  /** "task": a PRD in tasks/ (Markdown only); "note" (default): anything, in notes/. */
  kind?: "task" | "note";
  filename: string;
  mimeType?: string | null;
  folder?: string | null;
  title?: string | null;
  caption?: string | null;
  buffer: Buffer;
  maxFileBytes?: number;
  maxTotalBytes?: number;
}

export interface UploadOriginalDocumentResult {
  document: DocumentRecord;
  totalBytes: number;
}

export function uploadOriginalDocument({
  db,
  uploadedDocsRoot,
  kind = "note",
  filename,
  mimeType,
  folder,
  title,
  caption,
  buffer,
  maxFileBytes = DEFAULT_DOC_MAX_FILE_BYTES,
  maxTotalBytes = DEFAULT_DOC_MAX_TOTAL_BYTES
}: UploadOriginalDocumentInput): UploadOriginalDocumentResult {
  if (buffer.length > maxFileBytes) {
    throw new DocumentLibraryError(
      "payload_too_large",
      `File size (${buffer.length} bytes) exceeds limit of ${maxFileBytes} bytes`,
      413
    );
  }

  const currentTotalBytes = db.getTotalDocumentBytes();
  if (currentTotalBytes + buffer.length > maxTotalBytes) {
    throw new DocumentLibraryError(
      "payload_too_large",
      `Library storage quota exceeded (${currentTotalBytes + buffer.length} > ${maxTotalBytes} bytes)`,
      413
    );
  }

  const zone: UploadZone = kind === "task" ? "tasks" : "notes";
  const safeTarget = sanitizeOriginalsTargetPath(uploadedDocsRoot, filename, folder, zone);
  const typeSpec = validateUploadMagicAndMime(buffer, safeTarget.filename, mimeType);
  if (zone === "tasks" && typeSpec.extension !== ".md") {
    throw new DocumentLibraryError(
      "unsupported_media_type",
      "Tasks must be Markdown (.md) PRD files. Upload other files as notes.",
      415
    );
  }

  if (fs.existsSync(safeTarget.targetPath) || db.getDocumentByRelativePath(safeTarget.relativePath)) {
    throw new DocumentLibraryError(
      "conflict",
      `A file already exists at "${safeTarget.relativePath}"`,
      409
    );
  }

  const extracted = extractDocumentText(buffer, typeSpec.extension);
  const cleanCaption = caption?.trim() ?? "";
  const extractedText =
    typeSpec.kind === "image" && cleanCaption.length > 0
      ? cleanCaption
      : extracted.extractedText;
  const extractionStatus =
    typeSpec.kind === "image" && cleanCaption.length > 0
      ? "indexed"
      : extracted.extractionStatus;
  const sha256 = createHash("sha256").update(buffer).digest("hex");
  const cleanTitle = title?.trim() || safeTarget.filename;

  fs.writeFileSync(safeTarget.targetPath, buffer, { flag: "wx", mode: 0o644 });
  fs.chmodSync(safeTarget.targetPath, 0o644);

  try {
    const document = db.upsertDocument({
      zone,
      relativePath: safeTarget.relativePath,
      title: cleanTitle,
      filename: safeTarget.filename,
      mimeType: typeSpec.canonicalMimeType,
      extension: typeSpec.extension,
      sizeBytes: buffer.length,
      sha256,
      extractedText,
      extractionStatus
    });
    return {
      document,
      totalBytes: db.getTotalDocumentBytes()
    };
  } catch (error) {
    try {
      fs.unlinkSync(safeTarget.targetPath);
    } catch {
      // Ignore cleanup errors after failed DB index insert
    }
    throw error;
  }
}

export function resolveStoredDocumentHostPath(
  uploadedDocsRoot: string,
  record: DocumentRecord
): string {
  const rootReal = fs.realpathSync(path.resolve(uploadedDocsRoot));
  const candidate = path.resolve(rootReal, record.relativePath);
  const realTarget = fs.realpathSync(candidate);
  const rel = path.relative(rootReal, realTarget);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new DocumentLibraryError("forbidden_path", "Document path escapes uploaded documents root", 403);
  }
  return realTarget;
}

export function buildDocumentPreview(
  document: DocumentRecord,
  extractedText: string
): { previewText: string; isBinary: boolean; truncated: boolean } {
  if (document.extractionStatus === "binary") {
    return {
      previewText: "",
      isBinary: true,
      truncated: false
    };
  }
  if (extractedText.length > MAX_DOC_TEXT_PREVIEW_CHARS) {
    return {
      previewText: extractedText.slice(0, MAX_DOC_TEXT_PREVIEW_CHARS),
      isBinary: false,
      truncated: true
    };
  }
  return {
    previewText: extractedText,
    isBinary: false,
    truncated: false
  };
}

export function deleteOriginalDocument(
  db: RelayDatabase,
  uploadedDocsRoot: string,
  id: string
): { id: string; totalBytes: number } {
  const found = db.getDocumentById(id);
  if (!found) {
    throw new DocumentLibraryError("not_found", "Document not found", 404);
  }
  const zone = found.document.zone;
  const isUploadedNoteFile = zone === "notes" && found.document.extension !== ".md";
  if (zone !== "tasks" && zone !== "originals" && !isUploadedNoteFile) {
    throw new DocumentLibraryError(
      "forbidden_path",
      "Living notes are versioned; edit or revert them from the note editor instead",
      403
    );
  }

  const originalsRoot = path.join(path.resolve(uploadedDocsRoot), zone);
  if (fs.existsSync(originalsRoot)) {
    const originalsReal = fs.realpathSync(originalsRoot);
    const candidate = path.resolve(path.resolve(uploadedDocsRoot), found.document.relativePath);
    if (fs.existsSync(candidate)) {
      const targetReal = fs.realpathSync(candidate);
      const rel = path.relative(originalsReal, targetReal);
      if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
        throw new DocumentLibraryError("forbidden_path", `Document escapes ${zone} directory`, 403);
      }
      fs.unlinkSync(targetReal);
    }
  }

  db.deleteDocument(id);
  return {
    id,
    totalBytes: db.getTotalDocumentBytes()
  };
}

export interface ParsedMultipartUpload {
  file: { name: string; type: string; buffer: Buffer } | null;
  fields: Record<string, string>;
}

/**
 * Fallback multipart/form-data buffer parser used when runtime FormData polyfills reject cross-realm uploads.
 */
export function parseMultipartBuffer(body: Buffer, contentTypeHeader: string): ParsedMultipartUpload {
  const boundaryMatch = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentTypeHeader);
  const boundary = boundaryMatch?.[1] ?? boundaryMatch?.[2];
  if (!boundary) {
    throw new DocumentLibraryError("bad_request", "Expected multipart/form-data upload body", 400);
  }

  const delimiter = Buffer.from(`--${boundary}`, "latin1");
  const fields: Record<string, string> = {};
  let uploadedFile: { name: string; type: string; buffer: Buffer } | null = null;

  let cursor = body.indexOf(delimiter);
  if (cursor === -1) {
    throw new DocumentLibraryError("bad_request", "Expected multipart/form-data upload body", 400);
  }

  while (cursor !== -1) {
    const afterDelimiter = cursor + delimiter.length;
    if (body.subarray(afterDelimiter, afterDelimiter + 2).toString("latin1") === "--") {
      break;
    }
    const partStart =
      body[afterDelimiter] === 0x0d && body[afterDelimiter + 1] === 0x0a
        ? afterDelimiter + 2
        : body[afterDelimiter] === 0x0a
          ? afterDelimiter + 1
          : afterDelimiter;

    const nextDelimiter = body.indexOf(delimiter, partStart);
    if (nextDelimiter === -1) {
      break;
    }

    let headerEnd = body.indexOf(Buffer.from("\r\n\r\n", "latin1"), partStart);
    let sepLen = 4;
    if (headerEnd === -1 || headerEnd >= nextDelimiter) {
      headerEnd = body.indexOf(Buffer.from("\n\n", "latin1"), partStart);
      sepLen = 2;
    }
    if (headerEnd === -1 || headerEnd >= nextDelimiter) {
      cursor = nextDelimiter;
      continue;
    }

    const headerText = body.subarray(partStart, headerEnd).toString("utf8");
    let contentEnd = nextDelimiter;
    if (contentEnd >= 2 && body[contentEnd - 2] === 0x0d && body[contentEnd - 1] === 0x0a) {
      contentEnd -= 2;
    } else if (contentEnd >= 1 && body[contentEnd - 1] === 0x0a) {
      contentEnd -= 1;
    }
    const contentBuf = body.subarray(headerEnd + sepLen, contentEnd);

    const nameMatch = /Content-Disposition:\s*form-data;[^]*?\bname="([^"]+)"/i.exec(headerText);
    const filenameMatch = /\bfilename="([^"]*)"/i.exec(headerText);
    const typeMatch = /Content-Type:\s*([^\r\n;]+)/i.exec(headerText);
    const fieldName = nameMatch?.[1];

    if (fieldName) {
      if (filenameMatch) {
        if (fieldName === "file" && !uploadedFile) {
          uploadedFile = {
            name: filenameMatch[1] ?? "",
            type: typeMatch?.[1]?.trim() ?? "application/octet-stream",
            buffer: Buffer.from(contentBuf)
          };
        }
      } else {
        fields[fieldName] = contentBuf.toString("utf8");
      }
    }

    cursor = nextDelimiter;
  }

  return { file: uploadedFile, fields };
}


const PRD_FRONT_MATTER = /^---\r?\n([\s\S]*?)\r?\n---/;

/** A Markdown file whose front matter names an agent or repo is treated as a PRD task. */
export function looksLikePrd(filename: string, content: string): boolean {
  if (path.extname(filename).toLowerCase() !== ".md") {
    return false;
  }
  const match = PRD_FRONT_MATTER.exec(content);
  return Boolean(match && /^(agent|repo)\s*:/m.test(match[1] ?? ""));
}

function listFilesRecursive(dir: string, prefix = ""): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listFilesRecursive(full, rel));
    } else if (entry.isFile()) {
      out.push(rel);
    }
  }
  return out;
}

function removeEmptyDirs(dir: string): boolean {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      removeEmptyDirs(path.join(dir, entry.name));
    }
  }
  if (fs.readdirSync(dir).length === 0) {
    fs.rmdirSync(dir);
    return true;
  }
  return false;
}

export interface OriginalsMigrationResult {
  moved: Array<{ from: string; to: string }>;
  removedOriginalsDir: boolean;
}

/**
 * One-time move of the legacy `originals/` folder: PRD Markdown goes to `tasks/`, everything else
 * to `notes/`, keeping relative paths. Index rows and session attachments are rewritten. Safe to
 * run on every start (a missing or empty `originals/` is a no-op apart from removing it).
 */
export function migrateOriginalsFolder(
  db: RelayDatabase,
  uploadedDocsRoot: string
): OriginalsMigrationResult {
  const root = path.resolve(uploadedDocsRoot);
  const originalsDir = path.join(root, "originals");
  const result: OriginalsMigrationResult = { moved: [], removedOriginalsDir: false };
  if (!fs.existsSync(originalsDir) || !fs.statSync(originalsDir).isDirectory()) {
    db.relocateLegacyDocuments([]);
    return result;
  }

  for (const rel of listFilesRecursive(originalsDir)) {
    const source = path.join(originalsDir, rel);
    let content = "";
    try {
      content = path.extname(rel).toLowerCase() === ".md" ? fs.readFileSync(source, "utf8") : "";
    } catch {
      content = "";
    }
    const zone: UploadZone = looksLikePrd(rel, content) ? "tasks" : "notes";
    let destRel = rel;
    let dest = path.join(root, zone, destRel);
    if (fs.existsSync(dest)) {
      const ext = path.extname(rel);
      destRel = `${rel.slice(0, rel.length - ext.length)}-migrated${ext}`;
      dest = path.join(root, zone, destRel);
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.renameSync(source, dest);
    result.moved.push({ from: `originals/${rel}`, to: `${zone}/${destRel}` });
  }

  db.relocateLegacyDocuments(result.moved);
  result.removedOriginalsDir = removeEmptyDirs(originalsDir);
  return result;
}
