import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type {
  DeleteNoteResponse,
  GitDiffHunk,
  NoteCommitEntry,
  NoteDiffResponse,
  NoteHistoryResponse,
  NoteRecordResponse,
  RevertNoteResponse,
  SaveNoteResponse
} from "../shared/chat.js";
import type { RelayDatabase } from "./db.js";
import { isBrainNotePath, parseBrainNote } from "./brainNotes.js";
import { parseUnifiedDiff } from "./gitInspector.js";

const execFileAsync = promisify(execFile);

const NOTES_GIT_TIMEOUT_MS = 15_000;
const NOTES_GIT_MAX_BUFFER = 4 * 1024 * 1024;
const COMMIT_HASH_REGEX = /^[0-9a-f]{7,40}$/i;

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

interface GitResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

async function runNotesGit(notesReal: string, args: string[]): Promise<GitResult> {
  try {
    const { stdout, stderr } = await execFileAsync("git", args, {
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
}

export async function saveLivingNote({
  db,
  uploadedDocsRoot,
  notePath,
  content,
  title,
  commitMessage
}: SaveLivingNoteInput): Promise<SaveNoteResponse> {
  if (typeof content !== "string" || content.includes("\0")) {
    throw new NoteError("bad_request", "Note content must be valid UTF-8 Markdown text", 400);
  }

  const notesReal = await ensureNotesGitRepo(uploadedDocsRoot);
  const safe = resolveSafeNotePath(notesReal, notePath);

  fs.mkdirSync(path.dirname(safe.hostPath), { recursive: true });
  fs.writeFileSync(safe.hostPath, content, { encoding: "utf8", mode: 0o644 });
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
  const buffer = Buffer.from(content, "utf8");
  const sha256 = createHash("sha256").update(buffer).digest("hex");
  const filename = path.basename(safe.noteRelPath);
  const isBrain = isBrainNotePath(safe.docRelativePath);
  const parsedBrain = isBrain
    ? parseBrainNote(content, { fallbackTitle: title?.trim() || filename })
    : null;
  const effectiveTitle = parsedBrain
    ? title?.trim() || parsedBrain.frontmatter.title || filename
    : title?.trim() || filename;
  const extractedText = parsedBrain ? parsedBrain.cleanBody : content;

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

  return {
    document,
    content,
    commitHash,
    changed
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

  const content = fs.readFileSync(safe.hostPath, "utf8");
  const commits = await readNoteCommits(notesReal, safe.noteRelPath);
  const commitHash = commits[0]?.hash ?? (await readNotesHeadHash(notesReal));

  let stored = db.getDocumentByRelativePath(safe.docRelativePath);
  if (!stored) {
    const buf = Buffer.from(content, "utf8");
    const isBrain = isBrainNotePath(safe.docRelativePath);
    const parsedBrain = isBrain
      ? parseBrainNote(content, { fallbackTitle: path.basename(safe.noteRelPath) })
      : null;
    const extracted = parsedBrain ? parsedBrain.cleanBody : content;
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
    content,
    commitHash,
    commits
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
    commits
  };
}

export async function deleteLivingNote({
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
