import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import {
  MAX_IMAGES_PER_MESSAGE,
  type DeleteNoteResponse,
  type GitDiffHunk,
  type NoteCommitEntry,
  type NoteDiffResponse,
  type NoteHistoryResponse,
  type NoteImageRef,
  type NoteRecordResponse,
  type RevertNoteResponse,
  type SaveNoteResponse
} from "../shared/chat.js";
import type { RelayDatabase } from "./db.js";
import { isBrainNotePath, parseBrainNote } from "./brainNotes.js";
import { parseUnifiedDiff } from "./gitInspector.js";

const execFileAsync = promisify(execFile);

const NOTES_GIT_TIMEOUT_MS = 15_000;
const NOTES_GIT_MAX_BUFFER = 4 * 1024 * 1024;
const COMMIT_HASH_REGEX = /^[0-9a-f]{7,40}$/i;

/** Attached note images live in notes/_images/ under content-hash names; nothing else is accepted. */
export const NOTE_IMAGE_NAME = /^[a-f0-9]{16}\.(png|jpg|jpeg|webp|gif)$/;
export const MAX_NOTE_IMAGES = MAX_IMAGES_PER_MESSAGE;
const NOTE_IMAGES_DIR = "_images";

const NOTE_IMAGES_FRONT_MATTER =
  /^---\r?\nimages:\s*(?:\[([^\r\n\]]*)\]|((?:\r?\n[ \t]+-[ \t]+[^\r\n]+)+))\r?\n---\r?\n(?:\r?\n)?/;

function normalizeNoteImageName(raw: string): string | null {
  const unquoted = raw.trim().replace(/^["']|["']$/g, "").trim().replace(/^_images\//, "");
  return NOTE_IMAGE_NAME.test(unquoted) ? unquoted : null;
}

/** Host path of an attached note image, or null for an invalid filename. */
export function resolveNoteImage(uploadedDocsRoot: string, name: string): string | null {
  if (!NOTE_IMAGE_NAME.test(name)) {
    return null;
  }
  return path.join(path.resolve(uploadedDocsRoot), "notes", NOTE_IMAGES_DIR, name);
}

export function noteImageExists(uploadedDocsRoot: string, name: string): boolean {
  const file = resolveNoteImage(uploadedDocsRoot, name);
  return Boolean(file && fs.existsSync(file));
}

export function buildNoteImageRef(uploadedDocsRoot: string, name: string): NoteImageRef {
  const file = resolveNoteImage(uploadedDocsRoot, name);
  const sizeBytes = file && fs.existsSync(file) ? fs.statSync(file).size : undefined;
  return {
    name,
    url: `/api/documents/notes/images/${name}`,
    sizeBytes
  };
}

/** Store an (already optimized) note image under its content hash; duplicates are stored once. */
export function saveNoteImage(uploadedDocsRoot: string, buffer: Buffer, extension: string): string {
  const ext = extension.replace(/^\./, "").toLowerCase();
  const name = `${createHash("sha256").update(buffer).digest("hex").slice(0, 16)}.${ext}`;
  const file = resolveNoteImage(uploadedDocsRoot, name);
  if (!file) {
    throw new NoteError("bad_request", "Unsupported image type", 400);
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (!fs.existsSync(file)) {
    fs.writeFileSync(file, buffer, { mode: 0o644 });
  }
  return name;
}

function ensureNoteImageAvailable(uploadedDocsRoot: string, name: string): boolean {
  if (noteImageExists(uploadedDocsRoot, name)) {
    return true;
  }
  const noteDest = resolveNoteImage(uploadedDocsRoot, name);
  if (!noteDest) {
    return false;
  }
  const taskSrc = path.join(path.resolve(uploadedDocsRoot), "tasks", NOTE_IMAGES_DIR, name);
  if (!fs.existsSync(taskSrc)) {
    return false;
  }
  fs.mkdirSync(path.dirname(noteDest), { recursive: true });
  if (!fs.existsSync(noteDest)) {
    fs.copyFileSync(taskSrc, noteDest);
    fs.chmodSync(noteDest, 0o644);
  }
  return true;
}

function cleanNoteImageList(uploadedDocsRoot: string, images: readonly string[]): string[] {
  return Array.from(
    new Set(images.map((item) => normalizeNoteImageName(item)).filter((name): name is string => name !== null))
  )
    .filter((name) => ensureNoteImageAvailable(uploadedDocsRoot, name))
    .slice(0, MAX_NOTE_IMAGES);
}

/** Extract `images` front matter created for living notes without altering unrelated Markdown. */
export function parseNoteFrontMatterImages(rawContent: string): { body: string; images: string[] } {
  const match = NOTE_IMAGES_FRONT_MATTER.exec(rawContent);
  if (!match) {
    return { body: rawContent, images: [] };
  }
  const rawItems: string[] = [];
  if (match[1] !== undefined) {
    rawItems.push(...match[1].split(","));
  } else if (match[2] !== undefined) {
    for (const line of match[2].split(/\r?\n/)) {
      const item = /^\s+-\s+(.*)$/.exec(line);
      if (item?.[1]) {
        rawItems.push(item[1]);
      }
    }
  }
  const images = Array.from(
    new Set(rawItems.map((item) => normalizeNoteImageName(item)).filter((name): name is string => name !== null))
  ).slice(0, MAX_NOTE_IMAGES);
  return {
    body: rawContent.slice(match[0].length),
    images
  };
}

/** Write canonical image front matter when a note has images; plain notes stay untouched. */
export function serializeNoteWithImages(body: string, images: readonly string[] = []): string {
  const cleanBody = parseNoteFrontMatterImages(body).body;
  if (images.length === 0) {
    return cleanBody;
  }
  const list = `[${images.map((name) => `${NOTE_IMAGES_DIR}/${name}`).join(", ")}]`;
  return `---\nimages: ${list}\n---\n\n${cleanBody.replace(/^\n+/, "")}`;
}

export type NoteErrorCode =
  | "bad_request"
  | "forbidden_path"
  | "not_found"
  | "unsupported_media_type"
  | "git_error";

export class NoteError extends Error {
  readonly code: NoteErrorCode;
  readonly status: 400 | 403 | 404 | 415 | 500;

  constructor(code: NoteErrorCode, message: string, status: 400 | 403 | 404 | 415 | 500) {
    super(message);
    this.name = "NoteError";
    this.code = code;
    this.status = status;
  }
}

/**
 * Writers share one git index per notes repo. Concurrent `add`/`commit` calls collide on
 * `.git/index.lock`, so note writes run one at a time per notes root.
 */
const notesWriteQueues = new Map<string, Promise<unknown>>();

function withNotesWriteLock<T>(uploadedDocsRoot: string, task: () => Promise<T>): Promise<T> {
  const key = path.resolve(uploadedDocsRoot);
  const previous = notesWriteQueues.get(key) ?? Promise.resolve();
  const run = previous.then(task, task);
  const tail = run.catch(() => undefined);
  notesWriteQueues.set(key, tail);
  void tail.then(() => {
    if (notesWriteQueues.get(key) === tail) {
      notesWriteQueues.delete(key);
    }
  });
  return run;
}

interface GitResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

async function runNotesGit(notesReal: string, args: string[]): Promise<GitResult> {
  try {
    const { stdout, stderr } = await execFileAsync("git", ["--no-optional-locks", ...args], {
      cwd: notesReal,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        LC_ALL: "C"
      },
      encoding: "utf8",
      timeout: NOTES_GIT_TIMEOUT_MS,
      maxBuffer: NOTES_GIT_MAX_BUFFER
    });
    return { stdout, stderr, exitCode: 0 };
  } catch (error) {
    const err = error as NodeJS.ErrnoException & {
      stdout?: string;
      stderr?: string;
      status?: number;
      code?: number | string;
    };
    const exitCode =
      typeof err.code === "number"
        ? err.code
        : typeof err.status === "number"
          ? err.status
          : 1;
    if (typeof err.stdout === "string" || typeof err.stderr === "string") {
      return {
        stdout: err.stdout ?? "",
        stderr: err.stderr ?? "",
        exitCode
      };
    }
    throw new NoteError("git_error", `Git command failed: ${err.message}`, 500);
  }
}

function resolveDeepestAncestorRealPath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  const trailing: string[] = [];
  let cursor = resolved;

  while (true) {
    let lstat: fs.Stats | null = null;
    try {
      lstat = fs.lstatSync(cursor);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") {
        throw new NoteError("forbidden_path", `Cannot inspect note path "${targetPath}"`, 403);
      }
    }

    if (lstat) {
      let realAncestor: string;
      try {
        realAncestor = fs.realpathSync(cursor);
      } catch {
        throw new NoteError("forbidden_path", "Unresolvable symlink in notes path", 403);
      }
      return trailing.length === 0
        ? realAncestor
        : path.join(realAncestor, ...trailing.reverse());
    }

    const parent = path.dirname(cursor);
    if (parent === cursor) {
      throw new NoteError("forbidden_path", "Unable to resolve notes ancestor", 403);
    }
    trailing.push(path.basename(cursor));
    cursor = parent;
  }
}

export async function ensureNotesGitRepo(uploadedDocsRoot: string): Promise<string> {
  const notesHost = path.join(path.resolve(uploadedDocsRoot), "notes");
  fs.mkdirSync(notesHost, { recursive: true });
  const notesReal = fs.realpathSync(notesHost);

  if (!fs.existsSync(path.join(notesReal, ".git"))) {
    const initRes = await runNotesGit(notesReal, ["init", "-b", "main"]);
    if (initRes.exitCode !== 0) {
      const fallbackRes = await runNotesGit(notesReal, ["init"]);
      if (fallbackRes.exitCode !== 0) {
        throw new NoteError(
          "git_error",
          fallbackRes.stderr.trim() || initRes.stderr.trim() || "Failed to initialize notes Git repository",
          500
        );
      }
    }
  }

  // Keep binary image blobs out of git status while versioning Markdown notes.
  const excludePath = path.join(notesReal, ".git", "info", "exclude");
  if (fs.existsSync(path.dirname(excludePath))) {
    const existingExclude = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, "utf8") : "";
    if (!existingExclude.split(/\r?\n/).some((line) => line.trim() === "_images/" || line.trim() === "_images")) {
      const suffix = existingExclude.length > 0 && !existingExclude.endsWith("\n") ? "\n" : "";
      fs.appendFileSync(excludePath, `${suffix}_images/\n`, "utf8");
    }
  }
  return notesReal;
}

export interface SafeNotePath {
  noteRelPath: string;
  docRelativePath: string;
  hostPath: string;
}

export function resolveSafeNotePath(notesReal: string, rawNotePath: string): SafeNotePath {
  if (typeof rawNotePath !== "string" || rawNotePath.trim().length === 0 || rawNotePath.trim() !== rawNotePath) {
    throw new NoteError("bad_request", "Note path must not be empty", 400);
  }
  if (rawNotePath.includes("\0") || rawNotePath.includes("\\")) {
    throw new NoteError("bad_request", `Illegal characters in note path: "${rawNotePath}"`, 400);
  }

  let normalized = rawNotePath;
  if (normalized.startsWith("notes/")) {
    normalized = normalized.slice("notes/".length);
  }
  if (!normalized || normalized.startsWith("/") || normalized.endsWith("/")) {
    throw new NoteError("bad_request", `Invalid note path: "${rawNotePath}"`, 400);
  }

  const segments = normalized.split("/");
  for (const segment of segments) {
    if (!segment || segment === "." || segment === "..") {
      throw new NoteError("bad_request", `Illegal path segment in "${rawNotePath}"`, 400);
    }
    if (segment.startsWith(".")) {
      throw new NoteError(
        "forbidden_path",
        `Hidden or dotfile paths are forbidden in notes/: "${rawNotePath}"`,
        403
      );
    }
    if (segment === NOTE_IMAGES_DIR) {
      throw new NoteError(
        "forbidden_path",
        `Reserved image asset directory cannot store notes: "${rawNotePath}"`,
        403
      );
    }
  }

  const noteRelPath = segments.join("/");
  if (path.extname(noteRelPath).toLowerCase() !== ".md") {
    throw new NoteError(
      "unsupported_media_type",
      `Living notes only allow Markdown (.md) files, got "${noteRelPath}"`,
      415
    );
  }

  const candidateHost = path.resolve(notesReal, noteRelPath);
  const candidateReal = resolveDeepestAncestorRealPath(candidateHost);
  const relFromNotes = path.relative(notesReal, candidateReal);

  if (
    !relFromNotes ||
    relFromNotes === "." ||
    relFromNotes.startsWith("..") ||
    path.isAbsolute(relFromNotes)
  ) {
    throw new NoteError("forbidden_path", `Note path escapes notes/ directory: "${rawNotePath}"`, 403);
  }
  if (relFromNotes.split(path.sep).some((seg) => seg.length > 0 && seg.startsWith("."))) {
    throw new NoteError("forbidden_path", `Hidden path rejected in notes/: "${rawNotePath}"`, 403);
  }

  return {
    noteRelPath,
    docRelativePath: `notes/${noteRelPath}`,
    hostPath: candidateHost
  };
}

function splitLinesForDiff(text: string): string[] {
  if (text.length === 0) {
    return [];
  }
  const norm = text.replace(/\r\n/g, "\n");
  return norm.endsWith("\n") ? norm.slice(0, -1).split("\n") : norm.split("\n");
}

interface RawDiffOp {
  type: " " | "-" | "+";
  text: string;
  oldLine: number | null;
  newLine: number | null;
}

/**
 * Pure-TypeScript LCS line diff producing standard unified diff text and parsed hunks.
 */
export function computeLineUnifiedDiff(
  relativePath: string,
  oldText: string,
  newText: string
): { unifiedDiff: string; hunks: GitDiffHunk[] } {
  const a = splitLinesForDiff(oldText);
  const b = splitLinesForDiff(newText);
  const m = a.length;
  const n = b.length;

  // Guard LCS DP table size on very large files by falling back to whole-file replacement hunk.
  const ops: RawDiffOp[] = [];
  if (m * n <= 2_000_000) {
    const dp: Int32Array[] = Array.from({ length: m + 1 }, () => new Int32Array(n + 1));
    for (let i = m - 1; i >= 0; i -= 1) {
      const row = dp[i]!;
      const nextRow = dp[i + 1]!;
      for (let j = n - 1; j >= 0; j -= 1) {
        if (a[i] === b[j]) {
          row[j] = nextRow[j + 1]! + 1;
        } else {
          row[j] = Math.max(nextRow[j]!, row[j + 1]!);
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (a[i] === b[j]) {
        ops.push({ type: " ", text: a[i]!, oldLine: i + 1, newLine: j + 1 });
        i += 1;
        j += 1;
      } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
        ops.push({ type: "-", text: a[i]!, oldLine: i + 1, newLine: null });
        i += 1;
      } else {
        ops.push({ type: "+", text: b[j]!, oldLine: null, newLine: j + 1 });
        j += 1;
      }
    }
    while (i < m) {
      ops.push({ type: "-", text: a[i]!, oldLine: i + 1, newLine: null });
      i += 1;
    }
    while (j < n) {
      ops.push({ type: "+", text: b[j]!, oldLine: null, newLine: j + 1 });
      j += 1;
    }
  } else {
    for (let i = 0; i < m; i += 1) {
      ops.push({ type: "-", text: a[i]!, oldLine: i + 1, newLine: null });
    }
    for (let j = 0; j < n; j += 1) {
      ops.push({ type: "+", text: b[j]!, oldLine: null, newLine: j + 1 });
    }
  }

  const changedIndices: number[] = [];
  for (let idx = 0; idx < ops.length; idx += 1) {
    if (ops[idx]!.type !== " ") {
      changedIndices.push(idx);
    }
  }
  if (changedIndices.length === 0) {
    return { unifiedDiff: "", hunks: [] };
  }

  const contextRadius = 3;
  const ranges: Array<[number, number]> = [];
  for (const idx of changedIndices) {
    const start = Math.max(0, idx - contextRadius);
    const end = Math.min(ops.length - 1, idx + contextRadius);
    const prev = ranges.at(-1);
    if (prev && start <= prev[1] + 1) {
      prev[1] = Math.max(prev[1], end);
    } else {
      ranges.push([start, end]);
    }
  }

  const outputLines: string[] = [
    `--- ${m === 0 ? "/dev/null" : `a/${relativePath}`}`,
    `+++ ${n === 0 ? "/dev/null" : `b/${relativePath}`}`
  ];

  for (const [start, end] of ranges) {
    const slice = ops.slice(start, end + 1);
    const oldLines = slice.filter((op) => op.type !== "+").length;
    const newLines = slice.filter((op) => op.type !== "-").length;
    const firstOld = slice.find((op) => op.oldLine !== null)?.oldLine ?? (oldLines === 0 ? 0 : 1);
    const firstNew = slice.find((op) => op.newLine !== null)?.newLine ?? (newLines === 0 ? 0 : 1);
    outputLines.push(`@@ -${firstOld},${oldLines} +${firstNew},${newLines} @@`);
    for (const op of slice) {
      outputLines.push(`${op.type}${op.text}`);
    }
  }

  const unifiedDiff = outputLines.join("\n");
  return {
    unifiedDiff,
    hunks: parseUnifiedDiff(unifiedDiff)
  };
}

export interface ProposedNoteDiffPreview {
  noteRelPath: string;
  docRelativePath: string;
  oldContent: string;
  proposedContent: string;
  unifiedDiff: string;
  hunks: GitDiffHunk[];
}

export function computeProposedNoteDiff(
  uploadedDocsRoot: string,
  rawNotePath: string,
  proposedContent: string
): ProposedNoteDiffPreview {
  const notesHost = path.join(path.resolve(uploadedDocsRoot), "notes");
  const notesReal = fs.existsSync(notesHost) ? fs.realpathSync(notesHost) : path.resolve(notesHost);
  const safe = resolveSafeNotePath(notesReal, rawNotePath);
  const oldContent = fs.existsSync(safe.hostPath) ? fs.readFileSync(safe.hostPath, "utf8") : "";
  const { unifiedDiff, hunks } = computeLineUnifiedDiff(
    safe.docRelativePath,
    oldContent,
    proposedContent
  );

  return {
    noteRelPath: safe.noteRelPath,
    docRelativePath: safe.docRelativePath,
    oldContent,
    proposedContent,
    unifiedDiff,
    hunks
  };
}

async function hasNotesHead(notesReal: string): Promise<boolean> {
  const res = await runNotesGit(notesReal, ["rev-parse", "--verify", "HEAD"]);
  return res.exitCode === 0;
}

async function readNotesHeadHash(notesReal: string): Promise<string> {
  const res = await runNotesGit(notesReal, ["rev-parse", "HEAD"]);
  return res.exitCode === 0 ? res.stdout.trim() : "";
}

async function readNoteCommits(
  notesReal: string,
  noteRelPath: string,
  limit = 25
): Promise<NoteCommitEntry[]> {
  if (!(await hasNotesHead(notesReal))) {
    return [];
  }
  const res = await runNotesGit(notesReal, [
    "log",
    `--max-count=${limit}`,
    "--format=%H%x1f%h%x1f%s%x1f%an%x1f%aI",
    "--",
    noteRelPath
  ]);
  if (res.exitCode !== 0 || !res.stdout.trim()) {
    return [];
  }

  const commits: NoteCommitEntry[] = [];
  for (const line of res.stdout.trim().split("\n")) {
    const [hash, shortHash, message, author, date] = line.split("\x1f");
    if (hash && shortHash) {
      commits.push({
        hash,
        shortHash,
        message: message ?? "",
        author: author ?? "System Relay Agent",
        date: date ?? ""
      });
    }
  }
  return commits;
}

export interface SaveLivingNoteInput {
  db: RelayDatabase;
  uploadedDocsRoot: string;
  notePath: string;
  content: string;
  title?: string;
  commitMessage?: string;
  images?: readonly string[];
}

export function saveLivingNote(input: SaveLivingNoteInput): Promise<SaveNoteResponse> {
  return withNotesWriteLock(input.uploadedDocsRoot, () => saveLivingNoteUnlocked(input));
}

async function saveLivingNoteUnlocked({
  db,
  uploadedDocsRoot,
  notePath,
  content,
  title,
  commitMessage,
  images
}: SaveLivingNoteInput): Promise<SaveNoteResponse> {
  if (typeof content !== "string" || content.includes("\0")) {
    throw new NoteError("bad_request", "Note content must be valid UTF-8 Markdown text", 400);
  }

  const notesReal = await ensureNotesGitRepo(uploadedDocsRoot);
  const safe = resolveSafeNotePath(notesReal, notePath);

  const parsed = parseNoteFrontMatterImages(content);
  const imageNames = cleanNoteImageList(
    uploadedDocsRoot,
    images !== undefined ? images : parsed.images
  );
  const diskContent = serializeNoteWithImages(parsed.body, imageNames);

  fs.mkdirSync(path.dirname(safe.hostPath), { recursive: true });
  fs.writeFileSync(safe.hostPath, diskContent, { encoding: "utf8", mode: 0o644 });
  fs.chmodSync(safe.hostPath, 0o644);

  const addRes = await runNotesGit(notesReal, ["add", "--", safe.noteRelPath]);
  if (addRes.exitCode !== 0) {
    throw new NoteError("git_error", addRes.stderr.trim() || "git add failed in notes/", 500);
  }

  const headExists = await hasNotesHead(notesReal);
  const diffCheck = headExists
    ? await runNotesGit(notesReal, ["diff", "--cached", "--quiet", "--", safe.noteRelPath])
    : { exitCode: 1, stdout: "", stderr: "" };

  let changed = !headExists || diffCheck.exitCode === 1;
  if (changed) {
    const msg = commitMessage?.trim() || `Update ${safe.noteRelPath}`;
    const commitRes = await runNotesGit(notesReal, [
      "-c",
      "user.name=System Relay Agent",
      "-c",
      "user.email=relay@local",
      "commit",
      "-m",
      msg,
      "--",
      safe.noteRelPath
    ]);
    if (commitRes.exitCode !== 0) {
      if (commitRes.stdout.includes("nothing to commit")) {
        changed = false;
      } else {
        throw new NoteError(
          "git_error",
          commitRes.stderr.trim() || "git commit failed in notes/",
          500
        );
      }
    }
  }

  const commitHash = await readNotesHeadHash(notesReal);
  const buffer = Buffer.from(diskContent, "utf8");
  const sha256 = createHash("sha256").update(buffer).digest("hex");
  const filename = path.basename(safe.noteRelPath);
  const isBrain = isBrainNotePath(safe.docRelativePath);
  const parsedBrain = isBrain
    ? parseBrainNote(parsed.body, { fallbackTitle: title?.trim() || filename })
    : null;
  const effectiveTitle = parsedBrain
    ? title?.trim() || parsedBrain.frontmatter.title || filename
    : title?.trim() || filename;
  const extractedText = parsedBrain ? parsedBrain.cleanBody : parsed.body;

  const document = db.upsertDocument({
    zone: "notes",
    relativePath: safe.docRelativePath,
    title: effectiveTitle,
    filename,
    mimeType: "text/markdown",
    extension: ".md",
    sizeBytes: buffer.length,
    sha256,
    extractedText,
    extractionStatus: extractedText.trim().length > 0 ? "indexed" : "empty",
    ...(parsedBrain
      ? {
          brainKind: parsedBrain.frontmatter.kind,
          brainStatus: parsedBrain.frontmatter.status
        }
      : {})
  });

  const imageRefs = imageNames.map((name) => buildNoteImageRef(uploadedDocsRoot, name));
  return {
    document,
    content: parsed.body,
    commitHash,
    changed,
    ...(imageRefs.length > 0 ? { images: imageRefs } : {})
  };
}

export async function getLivingNote(
  db: RelayDatabase,
  uploadedDocsRoot: string,
  notePath: string
): Promise<NoteRecordResponse> {
  const notesReal = await ensureNotesGitRepo(uploadedDocsRoot);
  const safe = resolveSafeNotePath(notesReal, notePath);

  if (!fs.existsSync(safe.hostPath)) {
    throw new NoteError("not_found", `Note not found: "${safe.docRelativePath}"`, 404);
  }
  const lstat = fs.lstatSync(safe.hostPath);
  if (!lstat.isFile()) {
    throw new NoteError("bad_request", `Note path is not a regular file: "${safe.docRelativePath}"`, 400);
  }

  const rawContent = fs.readFileSync(safe.hostPath, "utf8");
  const parsed = parseNoteFrontMatterImages(rawContent);
  const imageNames = cleanNoteImageList(uploadedDocsRoot, parsed.images);
  const imageRefs = imageNames.map((name) => buildNoteImageRef(uploadedDocsRoot, name));
  const commits = await readNoteCommits(notesReal, safe.noteRelPath);
  const commitHash = commits[0]?.hash ?? (await readNotesHeadHash(notesReal));

  let stored = db.getDocumentByRelativePath(safe.docRelativePath);
  if (!stored) {
    const buf = Buffer.from(rawContent, "utf8");
    const isBrain = isBrainNotePath(safe.docRelativePath);
    const parsedBrain = isBrain
      ? parseBrainNote(parsed.body, { fallbackTitle: path.basename(safe.noteRelPath) })
      : null;
    const extracted = parsedBrain ? parsedBrain.cleanBody : parsed.body;
    const doc = db.upsertDocument({
      zone: "notes",
      relativePath: safe.docRelativePath,
      title: parsedBrain ? parsedBrain.frontmatter.title : path.basename(safe.noteRelPath),
      filename: path.basename(safe.noteRelPath),
      mimeType: "text/markdown",
      extension: ".md",
      sizeBytes: buf.length,
      sha256: createHash("sha256").update(buf).digest("hex"),
      extractedText: extracted,
      extractionStatus: extracted.trim().length > 0 ? "indexed" : "empty",
      ...(parsedBrain
        ? {
            brainKind: parsedBrain.frontmatter.kind,
            brainStatus: parsedBrain.frontmatter.status
          }
        : {})
    });
    stored = { document: doc, extractedText: extracted };
  }

  return {
    document: stored.document,
    content: parsed.body,
    commitHash,
    commits,
    ...(imageRefs.length > 0 ? { images: imageRefs } : {})
  };
}

export async function getNoteHistory(
  uploadedDocsRoot: string,
  notePath: string
): Promise<NoteHistoryResponse> {
  const notesReal = await ensureNotesGitRepo(uploadedDocsRoot);
  const safe = resolveSafeNotePath(notesReal, notePath);
  const commits = await readNoteCommits(notesReal, safe.noteRelPath);

  if (commits.length === 0 && !fs.existsSync(safe.hostPath)) {
    throw new NoteError("not_found", `Note not found: "${safe.docRelativePath}"`, 404);
  }

  return {
    relativePath: safe.docRelativePath,
    commits
  };
}

export async function getNoteDiff(
  uploadedDocsRoot: string,
  notePath: string,
  commitHash?: string
): Promise<NoteDiffResponse> {
  const notesReal = await ensureNotesGitRepo(uploadedDocsRoot);
  const safe = resolveSafeNotePath(notesReal, notePath);

  if (commitHash !== undefined) {
    if (!COMMIT_HASH_REGEX.test(commitHash)) {
      throw new NoteError("bad_request", `Invalid commit hash "${commitHash}"`, 400);
    }
    const showRes = await runNotesGit(notesReal, [
      "show",
      "--no-color",
      "--unified=3",
      "--format=",
      commitHash,
      "--",
      safe.noteRelPath
    ]);
    if (showRes.exitCode !== 0) {
      throw new NoteError("not_found", `Commit "${commitHash}" not found for "${safe.docRelativePath}"`, 404);
    }
    return {
      relativePath: safe.docRelativePath,
      fromCommit: null,
      toCommit: commitHash,
      unifiedDiff: showRes.stdout,
      hunks: parseUnifiedDiff(showRes.stdout)
    };
  }

  const headExists = await hasNotesHead(notesReal);
  if (headExists) {
    const workingDiff = await runNotesGit(notesReal, [
      "diff",
      "--no-color",
      "--unified=3",
      "HEAD",
      "--",
      safe.noteRelPath
    ]);
    if (workingDiff.exitCode === 0 && workingDiff.stdout.length > 0) {
      const head = await readNotesHeadHash(notesReal);
      return {
        relativePath: safe.docRelativePath,
        fromCommit: head || null,
        toCommit: null,
        unifiedDiff: workingDiff.stdout,
        hunks: parseUnifiedDiff(workingDiff.stdout)
      };
    }

    const commits = await readNoteCommits(notesReal, safe.noteRelPath, 2);
    if (commits[0]) {
      const latestShow = await runNotesGit(notesReal, [
        "show",
        "--no-color",
        "--unified=3",
        "--format=",
        commits[0].hash,
        "--",
        safe.noteRelPath
      ]);
      if (latestShow.exitCode === 0) {
        return {
          relativePath: safe.docRelativePath,
          fromCommit: commits[1]?.hash ?? null,
          toCommit: commits[0].hash,
          unifiedDiff: latestShow.stdout,
          hunks: parseUnifiedDiff(latestShow.stdout)
        };
      }
    }
  }

  return {
    relativePath: safe.docRelativePath,
    fromCommit: null,
    toCommit: null,
    unifiedDiff: "",
    hunks: []
  };
}

export async function revertLivingNote({
  db,
  uploadedDocsRoot,
  notePath,
  commitHash
}: {
  db: RelayDatabase;
  uploadedDocsRoot: string;
  notePath: string;
  commitHash?: string;
}): Promise<RevertNoteResponse> {
  const notesReal = await ensureNotesGitRepo(uploadedDocsRoot);
  const safe = resolveSafeNotePath(notesReal, notePath);

  if (!(await hasNotesHead(notesReal))) {
    throw new NoteError("not_found", "No committed note snapshots exist yet", 404);
  }

  let targetCommit = commitHash;
  if (targetCommit !== undefined) {
    if (!COMMIT_HASH_REGEX.test(targetCommit)) {
      throw new NoteError("bad_request", `Invalid commit hash "${targetCommit}"`, 400);
    }
  } else {
    const workingDiff = await runNotesGit(notesReal, [
      "diff",
      "--quiet",
      "HEAD",
      "--",
      safe.noteRelPath
    ]);
    if (workingDiff.exitCode === 1) {
      targetCommit = await readNotesHeadHash(notesReal);
    } else {
      const commits = await readNoteCommits(notesReal, safe.noteRelPath, 2);
      if (commits.length < 2) {
        throw new NoteError(
          "not_found",
          `No previous commit snapshot available to revert "${safe.docRelativePath}"`,
          404
        );
      }
      targetCommit = commits[1]!.hash;
    }
  }

  const showContentRes = await runNotesGit(notesReal, [
    "show",
    `${targetCommit}:${safe.noteRelPath}`
  ]);
  if (showContentRes.exitCode !== 0) {
    throw new NoteError(
      "not_found",
      `Snapshot "${targetCommit}" does not contain "${safe.docRelativePath}"`,
      404
    );
  }

  const saved = await saveLivingNote({
    db,
    uploadedDocsRoot,
    notePath: safe.noteRelPath,
    content: showContentRes.stdout,
    commitMessage: `Revert ${safe.noteRelPath} to ${targetCommit.slice(0, 7)}`
  });

  const commits = await readNoteCommits(notesReal, safe.noteRelPath);
  return {
    document: saved.document,
    content: saved.content,
    commitHash: saved.commitHash,
    commits,
    ...(saved.images && saved.images.length > 0 ? { images: saved.images } : {})
  };
}

export function deleteLivingNote(input: {
  db: RelayDatabase;
  uploadedDocsRoot: string;
  notePath: string;
}): Promise<DeleteNoteResponse> {
  return withNotesWriteLock(input.uploadedDocsRoot, () => deleteLivingNoteUnlocked(input));
}

async function deleteLivingNoteUnlocked({
  db,
  uploadedDocsRoot,
  notePath
}: {
  db: RelayDatabase;
  uploadedDocsRoot: string;
  notePath: string;
}): Promise<DeleteNoteResponse> {
  const notesReal = await ensureNotesGitRepo(uploadedDocsRoot);
  const safe = resolveSafeNotePath(notesReal, notePath);
  const existingDoc = db.getDocumentByRelativePath(safe.docRelativePath);
  const existsOnDisk = fs.existsSync(safe.hostPath);

  if (!existingDoc && !existsOnDisk) {
    throw new NoteError("not_found", `Note not found: "${safe.docRelativePath}"`, 404);
  }

  if (existsOnDisk) {
    const lstat = fs.lstatSync(safe.hostPath);
    if (!lstat.isFile()) {
      throw new NoteError("bad_request", `Note path is not a regular file: "${safe.docRelativePath}"`, 400);
    }

    const headExists = await hasNotesHead(notesReal);
    await runNotesGit(notesReal, ["rm", "-f", "--", safe.noteRelPath]);
    if (fs.existsSync(safe.hostPath)) {
      fs.unlinkSync(safe.hostPath);
    }

    if (headExists) {
      const diffCheck = await runNotesGit(notesReal, ["diff", "--cached", "--quiet", "--", safe.noteRelPath]);
      if (diffCheck.exitCode === 1) {
        const commitRes = await runNotesGit(notesReal, [
          "-c",
          "user.name=System Relay Agent",
          "-c",
          "user.email=relay@local",
          "commit",
          "-m",
          `Delete ${safe.noteRelPath}`,
          "--",
          safe.noteRelPath
        ]);
        if (commitRes.exitCode !== 0 && !commitRes.stdout.includes("nothing to commit")) {
          throw new NoteError(
            "git_error",
            commitRes.stderr.trim() || "git commit failed while deleting note",
            500
          );
        }
      }
    }
  }

  if (existingDoc) {
    db.deleteDocument(existingDoc.document.id);
  }

  return {
    deleted: true,
    relativePath: safe.docRelativePath,
    totalBytes: db.getTotalDocumentBytes()
  };
}
