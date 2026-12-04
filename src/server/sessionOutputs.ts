import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { ArtifactLocation, ArtifactRecord } from "../shared/chat.js";
import { resolveSafeRepoFilePath } from "./gitInspector.js";

const execFileAsync = promisify(execFile);

/**
 * Plan 34: each session gets a writable folder for files meant for the user (a CV PDF, an
 * export, a chart). The relay mounts it into the sandbox here and lists what lands in it as
 * downloadable `output` artifacts after every turn.
 */
export const CONTAINER_SESSION_OUTPUTS_DIR = "/workspace/outputs";

/** Limits for the after-turn scan, so a huge or runaway folder can't stall a turn's end. */
const MAX_SCAN_ENTRIES = 2_000;
const MAX_SCAN_DEPTH = 6;
const MAX_CAPTURED_PER_TURN = 50;
/** Files written slightly before the turn clock started still count (clock skew, fs mtime granularity). */
const MTIME_SLACK_MS = 2_000;

/**
 * Deliverable types picked up when the agent writes them into the session repo (code and Markdown
 * are already covered by the repo itself and by `file` artifacts).
 */
const REPO_DELIVERABLE_EXTENSIONS = new Set([
  ".pdf",
  ".docx",
  ".doc",
  ".odt",
  ".rtf",
  ".xlsx",
  ".xls",
  ".ods",
  ".csv",
  ".pptx",
  ".ppt",
  ".odp",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".svg",
  ".mp3",
  ".wav",
  ".mp4",
  ".webm",
  ".mov",
  ".zip",
  ".tar",
  ".gz",
  ".tgz",
  ".epub"
]);

const MIME_BY_EXTENSION: Record<string, string> = {
  ".pdf": "application/pdf",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".odt": "application/vnd.oasis.opendocument.text",
  ".rtf": "application/rtf",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ods": "application/vnd.oasis.opendocument.spreadsheet",
  ".csv": "text/csv",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".odp": "application/vnd.oasis.opendocument.presentation",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".zip": "application/zip",
  ".tar": "application/x-tar",
  ".gz": "application/gzip",
  ".tgz": "application/gzip",
  ".epub": "application/epub+zip",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".json": "application/json",
  ".html": "text/html",
  ".htm": "text/html",
  ".xml": "application/xml",
  ".yaml": "text/yaml",
  ".yml": "text/yaml"
};

/** Types safe to show inline in the browser (no script can run in them). */
const INLINE_SAFE_MIME_TYPES = new Set([
  "application/pdf",
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "audio/mpeg",
  "audio/wav",
  "video/mp4",
  "video/webm",
  "text/plain",
  "text/csv"
]);

export class SessionOutputsError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 410 = 400
  ) {
    super(message);
    this.name = "SessionOutputsError";
  }
}

export function guessMimeType(fileName: string): string {
  return MIME_BY_EXTENSION[path.extname(fileName).toLowerCase()] ?? "application/octet-stream";
}

export function isInlineSafeMimeType(mimeType: string): boolean {
  return INLINE_SAFE_MIME_TYPES.has(mimeType);
}

function assertSafeSessionId(sessionId: string): void {
  if (
    !sessionId ||
    sessionId.includes("/") ||
    sessionId.includes("\\") ||
    sessionId.includes("..") ||
    sessionId.includes("\0") ||
    sessionId.startsWith("-") ||
    sessionId.startsWith(".")
  ) {
    throw new SessionOutputsError("Invalid sessionId for session outputs");
  }
}

/** Host folder for one session's outputs (not created). */
export function sessionOutputsDirFor(outputsRoot: string, sessionId: string): string {
  assertSafeSessionId(sessionId);
  return path.join(path.resolve(outputsRoot), sessionId);
}

/** Host folder for one session's outputs, created if missing. */
export function ensureSessionOutputsDir(outputsRoot: string, sessionId: string): string {
  const dir = sessionOutputsDirFor(outputsRoot, sessionId);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function removeSessionOutputsDir(outputsRoot: string, sessionId: string): void {
  try {
    fs.rmSync(sessionOutputsDirFor(outputsRoot, sessionId), { recursive: true, force: true });
  } catch {
    // Best effort: a leftover folder is harmless.
  }
}

export interface ChangedOutputFile {
  location: ArtifactLocation;
  /** POSIX path relative to the outputs folder or the repo root. */
  relPath: string;
  hostPath: string;
  sizeBytes: number;
  mtimeMs: number;
}

/**
 * Files under the outputs folder modified since `sinceMs` (no symlinks, no hidden entries),
 * newest first. Pass 0 to list everything; callers de-duplicate by `sourceHash`.
 */
export function findChangedOutputs(outputsDir: string, sinceMs: number): ChangedOutputFile[] {
  const found: ChangedOutputFile[] = [];
  if (!fs.existsSync(outputsDir)) {
    return found;
  }
  let visited = 0;
  const walk = (dir: string, relDir: string, depth: number) => {
    if (depth > MAX_SCAN_DEPTH || visited >= MAX_SCAN_ENTRIES) {
      return;
    }
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      visited += 1;
      if (visited > MAX_SCAN_ENTRIES) {
        return;
      }
      if (entry.name.startsWith(".")) {
        continue;
      }
      const hostPath = path.join(dir, entry.name);
      const relPath = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(hostPath, relPath, depth + 1);
        continue;
      }
      if (!entry.isFile()) {
        continue;
      }
      try {
        const stat = fs.statSync(hostPath);
        if (stat.size > 0 && stat.mtimeMs >= sinceMs - MTIME_SLACK_MS) {
          found.push({
            location: "outputs",
            relPath,
            hostPath,
            sizeBytes: stat.size,
            mtimeMs: stat.mtimeMs
          });
        }
      } catch {
        // Vanished between readdir and stat.
      }
    }
  };
  walk(outputsDir, "", 0);
  return found.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, MAX_CAPTURED_PER_TURN);
}

/**
 * Deliverable files (PDFs, images, office docs…) the turn created or changed inside the repo,
 * found via `git status` so ignored folders such as node_modules are never walked.
 */
export async function findChangedRepoDeliverables(
  repoPath: string,
  sinceMs: number
): Promise<ChangedOutputFile[]> {
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(
      "git",
      ["-C", repoPath, "status", "--porcelain=v1", "-z", "--untracked-files=all"],
      { timeout: 10_000, maxBuffer: 8 * 1024 * 1024 }
    ));
  } catch {
    return [];
  }
  const found: ChangedOutputFile[] = [];
  const records = stdout.split("\0");
  for (let i = 0; i < records.length; i += 1) {
    const record = records[i] ?? "";
    if (record.length < 4) {
      continue;
    }
    const status = record.slice(0, 2);
    const relPath = record.slice(3);
    if (status.startsWith("R") || status.startsWith("C")) {
      i += 1; // The original path follows a rename/copy record.
    }
    if (status.includes("D")) {
      continue;
    }
    if (!REPO_DELIVERABLE_EXTENSIONS.has(path.posix.extname(relPath).toLowerCase())) {
      continue;
    }
    try {
      const resolved = resolveSafeRepoFilePath(repoPath, relPath);
      const stat = fs.statSync(resolved.hostPath);
      if (stat.isFile() && stat.size > 0 && stat.mtimeMs >= sinceMs - MTIME_SLACK_MS) {
        found.push({
          location: "repo",
          relPath: resolved.relPath,
          hostPath: resolved.hostPath,
          sizeBytes: stat.size,
          mtimeMs: stat.mtimeMs
        });
      }
    } catch {
      // Outside the repo, a symlink, or gone.
    }
    if (found.length >= MAX_CAPTURED_PER_TURN) {
      break;
    }
  }
  return found;
}

/** `Content-Disposition` with an ASCII fallback and an RFC 5987 UTF-8 filename. */
export function contentDispositionHeader(disposition: "inline" | "attachment", fileName: string): string {
  const asciiFallback = fileName.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_") || "download";
  return `${disposition}; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(fileName).replace(/['()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`)}`;
}

export function formatByteSize(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export interface OutputArtifactCandidate {
  kind: "output";
  title: string;
  filePath: string;
  content: string;
  sourceHash: string;
  location: ArtifactLocation;
  sizeBytes: number;
  mimeType: string;
}

/**
 * Turns changed files into `output` artifact candidates. The source hash covers location, path,
 * size and mtime, so an unchanged file is recognised without reading it and a rewrite is new.
 */
export function buildOutputArtifactCandidates(
  files: readonly ChangedOutputFile[]
): OutputArtifactCandidate[] {
  const candidates: OutputArtifactCandidate[] = [];
  const seen = new Set<string>();
  for (const file of files) {
    const sourceHash = createHash("sha256")
      .update(
        `output:${file.location}:${file.relPath}:${file.sizeBytes}:${Math.trunc(file.mtimeMs)}`,
        "utf8"
      )
      .digest("hex")
      .slice(0, 24);
    if (seen.has(sourceHash)) {
      continue;
    }
    seen.add(sourceHash);
    const name = path.posix.basename(file.relPath);
    const mimeType = guessMimeType(name);
    const where = file.location === "outputs" ? "session outputs" : "repository";
    candidates.push({
      kind: "output",
      title: name,
      filePath: file.relPath,
      content: `${name} (${mimeType}, ${formatByteSize(file.sizeBytes)}) in ${where}: ${file.relPath}`,
      sourceHash,
      location: file.location,
      sizeBytes: file.sizeBytes,
      mimeType
    });
  }
  return candidates;
}

export interface ResolveOutputFileOptions {
  outputsRoot: string;
  /** Host path of the artifact's repo, when it has one. */
  repoPath: string | null;
}

/**
 * Host path of an `output` artifact's file, checked to stay inside its folder (symlinks
 * resolved). Throws 410 when the file has since been removed.
 */
export function resolveOutputArtifactFile(
  artifact: Pick<ArtifactRecord, "kind" | "sessionId" | "filePath" | "location">,
  options: ResolveOutputFileOptions
): string {
  if (artifact.kind !== "output" || !artifact.filePath || !artifact.location) {
    throw new SessionOutputsError("Artifact is not a downloadable file");
  }
  const relPath = artifact.filePath;
  if (
    relPath.startsWith("/") ||
    relPath.includes("\\") ||
    relPath.includes("\0") ||
    relPath.split("/").some((seg) => seg === "" || seg === "." || seg === "..")
  ) {
    throw new SessionOutputsError("Artifact file path is invalid");
  }

  let baseDir: string;
  if (artifact.location === "outputs") {
    baseDir = sessionOutputsDirFor(options.outputsRoot, artifact.sessionId);
  } else {
    if (!options.repoPath) {
      throw new SessionOutputsError("Artifact repository is unavailable", 410);
    }
    baseDir = options.repoPath;
  }

  let baseReal: string;
  let fileReal: string;
  try {
    baseReal = fs.realpathSync(baseDir);
    fileReal = fs.realpathSync(path.join(baseReal, ...relPath.split("/")));
  } catch {
    throw new SessionOutputsError("File no longer exists", 410);
  }
  const relative = path.relative(baseReal, fileReal);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new SessionOutputsError("Artifact file path escapes its folder");
  }
  const stat = fs.statSync(fileReal);
  if (!stat.isFile()) {
    throw new SessionOutputsError("File no longer exists", 410);
  }
  return fileReal;
}
