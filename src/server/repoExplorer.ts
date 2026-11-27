import fs from "node:fs";
import path from "node:path";
import type {
  ExplorerFileResponse,
  ExplorerTreeEntry,
  RepoTreeResponse,
  ResourceZone,
  SaveRepoFileResponse
} from "../shared/chat.js";
import { resolveSafeRepoFilePath } from "./gitInspector.js";
import { resolveRepoPath } from "./repos.js";
import {
  normalizeRelativeResourcePath,
  resolveAttachedResource,
  ResourcePathError,
  type WorkspaceRoots
} from "./resources.js";

export const MAX_EXPLORER_FILE_BYTES = 512 * 1024;
export const MAX_TREE_ENTRIES = 500;
const BINARY_CHECK_BYTES = 8 * 1024;

export type RepoExplorerErrorCode =
  | "invalid_repo"
  | "invalid_path"
  | "forbidden_path"
  | "not_found"
  | "payload_too_large"
  | "explorer_error";

export class RepoExplorerError extends Error {
  readonly code: RepoExplorerErrorCode;
  readonly status: 400 | 403 | 404 | 413 | 500;

  constructor(
    code: RepoExplorerErrorCode,
    message: string,
    status: 400 | 403 | 404 | 413 | 500
  ) {
    super(message);
    this.name = "RepoExplorerError";
    this.code = code;
    this.status = status;
  }
}

const ALWAYS_BLOCKED_SEGMENTS = new Set([".git", ".ssh", ".gnupg", ".npmrc", ".netrc"]);
const TREE_SKIPPED_SEGMENTS = new Set(["node_modules", ".git", ".ssh", ".gnupg", ".npmrc", ".netrc"]);

export function isBlockedSecretSegment(segment: string): boolean {
  const lower = segment.toLowerCase();
  return ALWAYS_BLOCKED_SEGMENTS.has(lower) || lower === ".env" || lower.startsWith(".env.");
}

export function isBlockedWriteSegment(segment: string): boolean {
  return segment.startsWith(".") || isBlockedSecretSegment(segment);
}

function validateAndNormalizeSegments(rawPath: string, allowEmpty: boolean): string[] {
  if (rawPath.includes("\0")) {
    throw new RepoExplorerError("invalid_path", "Path contains invalid NUL byte", 400);
  }
  const normalized = path.posix.normalize(rawPath.replaceAll("\\", "/")).replace(/^\/+|\/+$/g, "");
  if (!normalized || normalized === ".") {
    if (allowEmpty) {
      return [];
    }
    throw new RepoExplorerError("invalid_path", "File path is required", 400);
  }
  const segments = normalized.split("/").filter(Boolean);
  for (const segment of segments) {
    if (segment === ".." || segment === ".") {
      throw new RepoExplorerError("invalid_path", "Path traversal is not allowed", 400);
    }
    if (isBlockedSecretSegment(segment)) {
      throw new RepoExplorerError(
        "forbidden_path",
        `Access to protected path "${segment}" is forbidden`,
        403
      );
    }
  }
  return segments;
}

function isInsideRoot(rootReal: string, candidateReal: string): boolean {
  return candidateReal === rootReal || candidateReal.startsWith(`${rootReal}${path.sep}`);
}

export function inferLanguageFromPath(relPath: string): string {
  const lowerBase = path.posix.basename(relPath).toLowerCase();
  if (lowerBase === "dockerfile" || lowerBase.startsWith("dockerfile.")) {
    return "dockerfile";
  }
  if (lowerBase === "gemfile" || lowerBase === "rakefile" || lowerBase === "config.ru") {
    return "ruby";
  }
  const ext = path.posix.extname(lowerBase);
  switch (ext) {
    case ".ts":
    case ".mts":
    case ".cts":
      return "typescript";
    case ".tsx":
      return "tsx";
    case ".js":
    case ".mjs":
    case ".cjs":
      return "javascript";
    case ".jsx":
      return "jsx";
    case ".json":
    case ".jsonc":
      return "json";
    case ".md":
    case ".mdx":
      return "markdown";
    case ".py":
      return "python";
    case ".rb":
    case ".rake":
    case ".gemspec":
      return "ruby";
    case ".yml":
    case ".yaml":
      return "yaml";
    case ".sql":
      return "sql";
    case ".sh":
    case ".bash":
    case ".zsh":
      return "shell";
    case ".go":
      return "go";
    case ".rs":
      return "rust";
    case ".toml":
      return "toml";
    case ".diff":
    case ".patch":
      return "diff";
    case ".css":
    case ".scss":
      return "css";
    case ".html":
    case ".htm":
    case ".svg":
      return "html";
    default:
      return "text";
  }
}

function readSafeTextSlice(hostPath: string): {
  content: string;
  sizeBytes: number;
  truncated: boolean;
  isBinary: boolean;
} {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(hostPath);
  } catch {
    throw new RepoExplorerError("not_found", "File not found", 404);
  }
  if (!stat.isFile()) {
    throw new RepoExplorerError("invalid_path", "Requested path is not a regular file", 400);
  }

  const sizeBytes = stat.size;
  const readLength = Math.min(sizeBytes, MAX_EXPLORER_FILE_BYTES);
  const buffer = Buffer.alloc(readLength);
  if (readLength > 0) {
    const fd = fs.openSync(hostPath, "r");
    try {
      fs.readSync(fd, buffer, 0, readLength, 0);
    } finally {
      fs.closeSync(fd);
    }
  }

  const binaryProbeLen = Math.min(readLength, BINARY_CHECK_BYTES);
  for (let i = 0; i < binaryProbeLen; i += 1) {
    if (buffer[i] === 0) {
      return {
        content: "",
        sizeBytes,
        truncated: false,
        isBinary: true
      };
    }
  }

  return {
    content: buffer.toString("utf8"),
    sizeBytes,
    truncated: sizeBytes > MAX_EXPLORER_FILE_BYTES,
    isBinary: false
  };
}

function resolveVerifiedRepoRoot(reposRoot: string, repoName: string): string {
  try {
    const repoPath = resolveRepoPath(reposRoot, repoName);
    return fs.realpathSync(repoPath);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Invalid repository";
    const status = message.toLowerCase().includes("not found") ? 404 : 400;
    throw new RepoExplorerError(
      status === 404 ? "not_found" : "invalid_repo",
      message,
      status
    );
  }
}

/**
 * Lists one directory level inside an allowed repository, sorting directories first
 * and filtering protected `.git`/`.env*`/`node_modules` entries and symlink escapes.
 */
export function listRepoTree(
  reposRoot: string,
  repoName: string,
  rawDirPath = ""
): RepoTreeResponse {
  const repoReal = resolveVerifiedRepoRoot(reposRoot, repoName);
  const segments = validateAndNormalizeSegments(rawDirPath, true);
  const relDir = segments.join("/");
  const candidateDir = relDir ? path.resolve(repoReal, relDir) : repoReal;

  if (!fs.existsSync(candidateDir)) {
    throw new RepoExplorerError("not_found", `Directory "${relDir || "."}" not found`, 404);
  }

  let dirReal: string;
  try {
    dirReal = fs.realpathSync(candidateDir);
  } catch {
    throw new RepoExplorerError("not_found", `Directory "${relDir || "."}" not found`, 404);
  }
  if (!isInsideRoot(repoReal, dirReal)) {
    throw new RepoExplorerError("forbidden_path", "Directory symlink escapes repository root", 403);
  }
  if (!fs.statSync(dirReal).isDirectory()) {
    throw new RepoExplorerError("invalid_path", "Requested path is not a directory", 400);
  }

  const dirents = fs.readdirSync(dirReal, { withFileTypes: true });
  const entries: ExplorerTreeEntry[] = [];

  for (const dirent of dirents) {
    const lowerName = dirent.name.toLowerCase();
    if (TREE_SKIPPED_SEGMENTS.has(lowerName) || isBlockedSecretSegment(dirent.name)) {
      continue;
    }

    const childPath = path.join(dirReal, dirent.name);
    let childReal: string;
    let stat: fs.Stats;
    try {
      childReal = fs.realpathSync(childPath);
      if (!isInsideRoot(repoReal, childReal)) {
        continue;
      }
      stat = fs.statSync(childReal);
    } catch {
      continue;
    }

    const entryRel = relDir ? `${relDir}/${dirent.name}` : dirent.name;
    if (stat.isDirectory()) {
      entries.push({
        name: dirent.name,
        path: entryRel,
        kind: "directory"
      });
    } else if (stat.isFile()) {
      entries.push({
        name: dirent.name,
        path: entryRel,
        kind: "file",
        sizeBytes: stat.size
      });
    }
  }

  entries.sort((a, b) => {
    if (a.kind !== b.kind) {
      return a.kind === "directory" ? -1 : 1;
    }
    return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
  });

  const truncated = entries.length > MAX_TREE_ENTRIES;
  return {
    repoName,
    path: relDir,
    entries: truncated ? entries.slice(0, MAX_TREE_ENTRIES) : entries,
    truncated
  };
}

/**
 * Reads a bounded UTF-8 text slice (<= 512 KiB) of a repository file inside the root.
 */
export function readRepoFile(
  reposRoot: string,
  repoName: string,
  rawFilePath: string
): ExplorerFileResponse {
  const repoReal = resolveVerifiedRepoRoot(reposRoot, repoName);
  const segments = validateAndNormalizeSegments(rawFilePath, false);
  const cleanRel = segments.join("/");

  let safeFile: { relPath: string; hostPath: string };
  try {
    safeFile = resolveSafeRepoFilePath(repoReal, cleanRel);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Invalid repository file path";
    const status = message.toLowerCase().includes("escap") || message.toLowerCase().includes("forbidden")
      ? 403
      : 400;
    throw new RepoExplorerError(status === 403 ? "forbidden_path" : "invalid_path", message, status);
  }

  if (!fs.existsSync(safeFile.hostPath)) {
    throw new RepoExplorerError("not_found", `File "${safeFile.relPath}" not found`, 404);
  }
  const fileReal = fs.realpathSync(safeFile.hostPath);
  if (!isInsideRoot(repoReal, fileReal)) {
    throw new RepoExplorerError("forbidden_path", "File symlink escapes repository root", 403);
  }

  const slice = readSafeTextSlice(fileReal);
  return {
    zone: "repos",
    repoName,
    path: safeFile.relPath,
    language: inferLanguageFromPath(safeFile.relPath),
    ...slice
  };
}

/**
 * Strictly read-only file reader for attached `context`, `uploaded_documents`, or `repos` resources.
 */
export function readWorkspaceResourceFile(
  roots: WorkspaceRoots,
  zone: ResourceZone,
  rawPath: string
): ExplorerFileResponse {
  const segments = validateAndNormalizeSegments(rawPath, false);
  const normalized = normalizeRelativeResourcePath(segments.join("/"));
  try {
    const resolved = resolveAttachedResource(roots, {
      zone,
      path: normalized,
      kind: "file"
    });
    const slice = readSafeTextSlice(resolved.hostPath);
    return {
      zone,
      ...(zone === "repos" && segments[0] ? { repoName: segments[0] } : {}),
      path: resolved.resource.path,
      language: inferLanguageFromPath(resolved.resource.path),
      ...slice
    };
  } catch (error) {
    if (error instanceof RepoExplorerError) {
      throw error;
    }
    if (error instanceof ResourcePathError) {
      const status = error.notFound
        ? 404
        : /escap|outside|forbidden/i.test(error.message)
          ? 403
          : 400;
      const code =
        status === 404 ? "not_found" : status === 403 ? "forbidden_path" : "invalid_path";
      throw new RepoExplorerError(code, error.message, status);
    }
    throw new RepoExplorerError(
      "explorer_error",
      error instanceof Error ? error.message : "Failed to read workspace resource",
      500
    );
  }
}

/**
 * Atomically writes UTF-8 text into a file within the repository root when explicitly
 * edited from Explorer. Rejects hidden dot-segments (`.env*`, `.git`, etc.), symlink
 * escapes, binary NUL payloads, and files exceeding 512 KiB.
 */
export function writeRepoFile(
  reposRoot: string,
  repoName: string,
  rawFilePath: string,
  content: string
): SaveRepoFileResponse {
  const repoReal = resolveVerifiedRepoRoot(reposRoot, repoName);
  const segments = validateAndNormalizeSegments(rawFilePath, false);
  for (const segment of segments) {
    if (isBlockedWriteSegment(segment)) {
      throw new RepoExplorerError(
        "forbidden_path",
        `Writing to hidden or protected path "${segment}" is forbidden`,
        403
      );
    }
  }
  if (content.includes("\0")) {
    throw new RepoExplorerError("invalid_path", "File content must be valid UTF-8 text without NUL bytes", 400);
  }
  const sizeBytes = Buffer.byteLength(content, "utf8");
  if (sizeBytes > MAX_EXPLORER_FILE_BYTES) {
    throw new RepoExplorerError(
      "payload_too_large",
      `File exceeds maximum editable size (${MAX_EXPLORER_FILE_BYTES} bytes)`,
      413
    );
  }

  const cleanRel = segments.join("/");
  let safeFile: { relPath: string; hostPath: string };
  try {
    safeFile = resolveSafeRepoFilePath(repoReal, cleanRel);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Invalid repository file path";
    const status = message.toLowerCase().includes("escap") || message.toLowerCase().includes("forbidden")
      ? 403
      : 400;
    throw new RepoExplorerError(status === 403 ? "forbidden_path" : "invalid_path", message, status);
  }

  const parentDir = path.dirname(safeFile.hostPath);
  if (!fs.existsSync(parentDir)) {
    throw new RepoExplorerError("not_found", `Parent directory for "${safeFile.relPath}" does not exist`, 404);
  }
  const parentReal = fs.realpathSync(parentDir);
  if (!isInsideRoot(repoReal, parentReal)) {
    throw new RepoExplorerError("forbidden_path", "Target directory symlink escapes repository root", 403);
  }
  if (fs.existsSync(safeFile.hostPath)) {
    const lstat = fs.lstatSync(safeFile.hostPath);
    if (lstat.isSymbolicLink()) {
      const targetReal = fs.realpathSync(safeFile.hostPath);
      if (!isInsideRoot(repoReal, targetReal)) {
        throw new RepoExplorerError("forbidden_path", "Target symlink escapes repository root", 403);
      }
    } else if (!lstat.isFile()) {
      throw new RepoExplorerError("invalid_path", "Target path is not a regular file", 400);
    }
  }

  const targetHostPath = path.join(parentReal, path.basename(safeFile.hostPath));
  const tmpPath = path.join(
    parentReal,
    `.relay-edit-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`
  );
  try {
    fs.writeFileSync(tmpPath, content, "utf8");
    fs.renameSync(tmpPath, targetHostPath);
  } catch (error) {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch {
      // ignore cleanup error
    }
    throw new RepoExplorerError(
      "explorer_error",
      error instanceof Error ? error.message : "Failed to save repository file",
      500
    );
  }

  return {
    repoName,
    path: safeFile.relPath,
    sizeBytes
  };
}
