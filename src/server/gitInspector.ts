import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type {
  GitDiffHunk,
  GitDiffLine,
  GitFileDiffResponse,
  GitFileEntry,
  GitFileStatusKind,
  GitRepoStatusResponse,
  GitRevertAllResponse,
  GitRevertResponse,
  GitStageResponse
} from "../shared/chat.js";
import { RepoPathError, resolveRepoPath } from "./repos.js";

const execFileAsync = promisify(execFile);

const DEFAULT_GIT_TIMEOUT_MS = 15_000;
const DEFAULT_GIT_MAX_BUFFER = 4 * 1024 * 1024;
const DEFAULT_DIFF_MAX_BYTES = 256 * 1024;

export type GitInspectorErrorCode =
  | "invalid_repo"
  | "not_found"
  | "invalid_path"
  | "forbidden_path"
  | "git_error";

export class GitInspectorError extends Error {
  readonly code: GitInspectorErrorCode;
  readonly status: 400 | 403 | 404 | 500;

  constructor(code: GitInspectorErrorCode, message: string, status: 400 | 403 | 404 | 500) {
    super(message);
    this.name = "GitInspectorError";
    this.code = code;
    this.status = status;
  }
}

interface GitExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

async function runGit(repoReal: string, args: string[]): Promise<GitExecResult> {
  try {
    const { stdout, stderr } = await execFileAsync("git", args, {
      cwd: repoReal,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        LC_ALL: "C"
      },
      encoding: "utf8",
      timeout: DEFAULT_GIT_TIMEOUT_MS,
      maxBuffer: DEFAULT_GIT_MAX_BUFFER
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
    throw new GitInspectorError(
      "git_error",
      `Failed to execute git ${args[0] ?? ""}: ${err.message}`,
      500
    );
  }
}

function resolveValidatedRepo(reposRoot: string, repoName: string): string {
  try {
    return resolveRepoPath(reposRoot, repoName);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Invalid repository";
    if (error instanceof RepoPathError && message.startsWith("Repository not found:")) {
      throw new GitInspectorError("not_found", message, 404);
    }
    throw new GitInspectorError("invalid_repo", message, 400);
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
        throw new GitInspectorError("forbidden_path", `Cannot inspect path "${targetPath}"`, 403);
      }
    }

    if (lstat) {
      let realAncestor: string;
      try {
        realAncestor = fs.realpathSync(cursor);
      } catch {
        throw new GitInspectorError("forbidden_path", "Unresolvable symlink in repository path", 403);
      }
      return trailing.length === 0
        ? realAncestor
        : path.join(realAncestor, ...trailing.reverse());
    }

    const parent = path.dirname(cursor);
    if (parent === cursor) {
      throw new GitInspectorError("forbidden_path", "Unable to resolve repository path ancestor", 403);
    }
    trailing.push(path.basename(cursor));
    cursor = parent;
  }
}

export interface SafeRepoFile {
  relPath: string;
  hostPath: string;
}

export function resolveSafeRepoFilePath(repoReal: string, rawPath: string): SafeRepoFile {
  if (typeof rawPath !== "string" || rawPath.trim().length === 0 || rawPath.trim() !== rawPath) {
    throw new GitInspectorError("invalid_path", "File path must not be empty", 400);
  }
  if (rawPath.includes("\0") || rawPath.includes("\\")) {
    throw new GitInspectorError("invalid_path", `File path contains illegal characters: "${rawPath}"`, 400);
  }
  if (rawPath.startsWith("/") || rawPath.endsWith("/")) {
    throw new GitInspectorError("invalid_path", `File path must be repo-relative: "${rawPath}"`, 400);
  }

  const segments = rawPath.split("/");
  for (const segment of segments) {
    if (!segment || segment === "." || segment === "..") {
      throw new GitInspectorError("invalid_path", `Illegal path segment in "${rawPath}"`, 400);
    }
    if (segment.startsWith(".")) {
      throw new GitInspectorError(
        "forbidden_path",
        `Hidden or dotfile paths cannot be inspected: "${rawPath}"`,
        403
      );
    }
  }

  const normalizedRel = segments.join("/");
  const candidateHost = path.resolve(repoReal, normalizedRel);
  const candidateReal = resolveDeepestAncestorRealPath(candidateHost);
  const relativeFromRepo = path.relative(repoReal, candidateReal);

  if (
    !relativeFromRepo ||
    relativeFromRepo === "." ||
    relativeFromRepo.startsWith("..") ||
    path.isAbsolute(relativeFromRepo)
  ) {
    throw new GitInspectorError(
      "forbidden_path",
      `Path escapes repository root: "${rawPath}"`,
      403
    );
  }

  if (
    relativeFromRepo.split(path.sep).some((seg) => seg.length > 0 && seg.startsWith("."))
  ) {
    throw new GitInspectorError(
      "forbidden_path",
      `Hidden or dotfile paths cannot be inspected: "${rawPath}"`,
      403
    );
  }

  return {
    relPath: normalizedRel,
    hostPath: candidateHost
  };
}

function isHiddenPosixPath(relPath: string): boolean {
  return relPath.split("/").some((segment) => segment.length > 0 && segment.startsWith("."));
}

function stripTrailingSlashes(relPath: string): string {
  return relPath.replace(/\/+$/, "");
}

function isEmbeddedGitRepo(hostPath: string): boolean {
  try {
    return fs.existsSync(path.join(hostPath, ".git"));
  } catch {
    return false;
  }
}

function isDirectoryOnDisk(hostPath: string): boolean {
  try {
    return fs.lstatSync(hostPath).isDirectory();
  } catch {
    return false;
  }
}

function classifyEntryKind(indexStatus: string, workTreeStatus: string, isUnmerged = false): GitFileStatusKind {
  if (isUnmerged) {
    return "conflicted";
  }
  if (indexStatus === "?" || workTreeStatus === "?") {
    return "untracked";
  }
  if (indexStatus === "R" || workTreeStatus === "R") {
    return "renamed";
  }
  if (indexStatus === "C" || workTreeStatus === "C") {
    return "copied";
  }
  if (indexStatus === "A" || workTreeStatus === "A") {
    return "added";
  }
  if (indexStatus === "D" || workTreeStatus === "D") {
    return "deleted";
  }
  return "modified";
}

interface ParsedPorcelainV2 {
  branch: string | null;
  headCommit: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  files: GitFileEntry[];
}

function parsePorcelainV2Output(stdout: string): ParsedPorcelainV2 {
  const tokens = stdout.split("\0");
  let branch: string | null = null;
  let headCommit: string | null = null;
  let upstream: string | null = null;
  let ahead = 0;
  let behind = 0;
  const files: GitFileEntry[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const record = tokens[i];
    if (!record) {
      continue;
    }

    if (record.startsWith("# branch.oid ")) {
      const oid = record.slice("# branch.oid ".length).trim();
      headCommit = oid && oid !== "(initial)" ? oid : null;
      continue;
    }
    if (record.startsWith("# branch.head ")) {
      const headName = record.slice("# branch.head ".length).trim();
      branch = headName && headName !== "(detached)" ? headName : null;
      continue;
    }
    if (record.startsWith("# branch.upstream ")) {
      const up = record.slice("# branch.upstream ".length).trim();
      upstream = up || null;
      continue;
    }
    if (record.startsWith("# branch.ab ")) {
      const match = /\+(\d+)\s+-(\d+)/.exec(record.slice("# branch.ab ".length));
      if (match) {
        ahead = Number(match[1]);
        behind = Number(match[2]);
      }
      continue;
    }

    if (record.startsWith("? ")) {
      const relPath = record.slice(2);
      if (relPath && !isHiddenPosixPath(relPath)) {
        files.push({
          path: relPath,
          indexStatus: "?",
          workTreeStatus: "?",
          kind: "untracked",
          staged: false,
          unstaged: false,
          untracked: true
        });
      }
      continue;
    }

    if (record.startsWith("1 ")) {
      // Format: 1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>
      const match = /^1 (.)(.) \S+ \S+ \S+ \S+ \S+ \S+ (.+)$/.exec(record);
      if (match) {
        const x = match[1] ?? ".";
        const y = match[2] ?? ".";
        const relPath = match[3] ?? "";
        if (relPath && !isHiddenPosixPath(relPath)) {
          files.push({
            path: relPath,
            indexStatus: x,
            workTreeStatus: y,
            kind: classifyEntryKind(x, y),
            staged: x !== ".",
            unstaged: y !== ".",
            untracked: false
          });
        }
      }
      continue;
    }

    if (record.startsWith("2 ")) {
      // Format: 2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <Xscore> <path>\0<origPath>
      const origPath = tokens[i + 1] ?? "";
      i += 1;
      const match = /^2 (.)(.) \S+ \S+ \S+ \S+ \S+ \S+ \S+ (.+)$/.exec(record);
      if (match) {
        const x = match[1] ?? ".";
        const y = match[2] ?? ".";
        const relPath = match[3] ?? "";
        if (relPath && !isHiddenPosixPath(relPath)) {
          files.push({
            path: relPath,
            ...(origPath ? { oldPath: origPath } : {}),
            indexStatus: x,
            workTreeStatus: y,
            kind: classifyEntryKind(x, y),
            staged: x !== ".",
            unstaged: y !== ".",
            untracked: false
          });
        }
      }
      continue;
    }

    if (record.startsWith("u ")) {
      // Format: u <XY> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>
      const match = /^u (.)(.) \S+ \S+ \S+ \S+ \S+ \S+ \S+ \S+ (.+)$/.exec(record);
      if (match) {
        const x = match[1] ?? ".";
        const y = match[2] ?? ".";
        const relPath = match[3] ?? "";
        if (relPath && !isHiddenPosixPath(relPath)) {
          files.push({
            path: relPath,
            indexStatus: x,
            workTreeStatus: y,
            kind: "conflicted",
            staged: true,
            unstaged: true,
            untracked: false
          });
        }
      }
    }
  }

  files.sort((a, b) => a.path.localeCompare(b.path));

  return {
    branch,
    headCommit,
    upstream,
    ahead,
    behind,
    files
  };
}

export function parseUnifiedDiff(unifiedDiff: string): GitDiffHunk[] {
  if (!unifiedDiff) {
    return [];
  }

  const lines = unifiedDiff.replace(/\r\n/g, "\n").split("\n");
  const hunks: GitDiffHunk[] = [];
  let currentHunk: GitDiffHunk | null = null;
  let oldLine = 0;
  let newLine = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line === undefined || (i === lines.length - 1 && line === "")) {
      continue;
    }

    const hunkMatch = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/.exec(line);
    if (hunkMatch) {
      const oldStart = Number(hunkMatch[1]);
      const oldLines = hunkMatch[2] !== undefined ? Number(hunkMatch[2]) : 1;
      const newStart = Number(hunkMatch[3]);
      const newLines = hunkMatch[4] !== undefined ? Number(hunkMatch[4]) : 1;
      const hunk: GitDiffHunk = {
        header: line,
        oldStart,
        oldLines,
        newStart,
        newLines,
        lines: []
      };
      currentHunk = hunk;
      hunks.push(hunk);
      oldLine = oldStart;
      newLine = newStart;
      continue;
    }

    if (!currentHunk) {
      continue;
    }

    let entry: GitDiffLine;
    if (line.startsWith("+")) {
      entry = {
        type: "add",
        oldLineNumber: null,
        newLineNumber: newLine,
        content: line.slice(1)
      };
      newLine += 1;
    } else if (line.startsWith("-")) {
      entry = {
        type: "del",
        oldLineNumber: oldLine,
        newLineNumber: null,
        content: line.slice(1)
      };
      oldLine += 1;
    } else if (line.startsWith("\\")) {
      entry = {
        type: "meta",
        oldLineNumber: null,
        newLineNumber: null,
        content: line
      };
    } else {
      const content = line.startsWith(" ") ? line.slice(1) : line;
      entry = {
        type: "context",
        oldLineNumber: oldLine,
        newLineNumber: newLine,
        content
      };
      oldLine += 1;
      newLine += 1;
    }

    currentHunk.lines.push(entry);
  }

  return hunks;
}

async function hasHeadCommit(repoReal: string): Promise<boolean> {
  const res = await runGit(repoReal, ["rev-parse", "--verify", "HEAD"]);
  return res.exitCode === 0;
}

async function isPathInHead(repoReal: string, relPath: string): Promise<boolean> {
  const res = await runGit(repoReal, ["cat-file", "-e", `HEAD:${relPath}`]);
  return res.exitCode === 0;
}

function buildUntrackedDiffResponse(
  repoName: string,
  relPath: string,
  hostPath: string,
  maxBytes: number
): GitFileDiffResponse {
  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(hostPath);
  } catch {
    throw new GitInspectorError("not_found", `File not found: "${relPath}"`, 404);
  }
  if (lstat.isSymbolicLink()) {
    throw new GitInspectorError("forbidden_path", `Symlinks cannot be inspected directly: "${relPath}"`, 403);
  }
  if (!lstat.isFile()) {
    throw new GitInspectorError("invalid_path", `Path is not a regular file: "${relPath}"`, 400);
  }

  const fd = fs.openSync(hostPath, "r");
  let rawBuffer: Buffer;
  let truncated = false;
  try {
    const readCap = maxBytes + 1;
    const buf = Buffer.allocUnsafe(Math.min(lstat.size, readCap));
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    if (bytesRead > maxBytes) {
      truncated = true;
      rawBuffer = buf.subarray(0, maxBytes);
    } else {
      rawBuffer = buf.subarray(0, bytesRead);
    }
  } finally {
    fs.closeSync(fd);
  }

  if (rawBuffer.includes(0)) {
    return {
      repoName,
      path: relPath,
      kind: "untracked",
      isBinary: true,
      truncated: false,
      unifiedDiff: `Binary untracked file ${relPath} (${lstat.size} bytes)`,
      hunks: []
    };
  }

  const text = rawBuffer.toString("utf8").replace(/\r\n/g, "\n");
  const rawLines = text.length === 0 ? [] : text.endsWith("\n") ? text.slice(0, -1).split("\n") : text.split("\n");
  const headerLines = [
    `diff --git a/${relPath} b/${relPath}`,
    "new file mode 100644",
    "--- /dev/null",
    `+++ b/${relPath}`
  ];

  const bodyLines =
    rawLines.length > 0
      ? [`@@ -0,0 +1,${rawLines.length} @@`, ...rawLines.map((line) => `+${line}`)]
      : [];
  const unifiedDiff = [...headerLines, ...bodyLines].join("\n");

  return {
    repoName,
    path: relPath,
    kind: "untracked",
    isBinary: false,
    truncated,
    unifiedDiff,
    hunks: parseUnifiedDiff(unifiedDiff)
  };
}

function parseNumstatZOutput(
  stdout: string,
  targetMap: Map<string, { linesAdded: number; linesRemoved: number }>
): void {
  const tokens = stdout.split("\0");
  let idx = 0;
  while (idx < tokens.length) {
    const record = tokens[idx];
    if (!record) {
      idx += 1;
      continue;
    }
    const firstTab = record.indexOf("\t");
    const secondTab = firstTab === -1 ? -1 : record.indexOf("\t", firstTab + 1);
    if (firstTab === -1 || secondTab === -1) {
      idx += 1;
      continue;
    }
    const addedStr = record.slice(0, firstTab);
    const removedStr = record.slice(firstTab + 1, secondTab);
    let filePath = record.slice(secondTab + 1);
    if (filePath === "") {
      // Rename/copy entry in `git diff --numstat -z`: next two tokens are oldPath, newPath
      const newPath = tokens[idx + 2];
      filePath = newPath ?? "";
      idx += 3;
    } else {
      idx += 1;
    }
    if (!filePath || addedStr === "-" || removedStr === "-") {
      continue;
    }
    const added = Number.parseInt(addedStr, 10);
    const removed = Number.parseInt(removedStr, 10);
    if (!Number.isFinite(added) || !Number.isFinite(removed)) {
      continue;
    }
    const existing = targetMap.get(filePath);
    if (existing) {
      existing.linesAdded += added;
      existing.linesRemoved += removed;
    } else {
      targetMap.set(filePath, { linesAdded: added, linesRemoved: removed });
    }
  }
}

function countUntrackedTextLines(repoReal: string, relPath: string): number | undefined {
  try {
    const { hostPath } = resolveSafeRepoFilePath(repoReal, relPath);
    const lstat = fs.lstatSync(hostPath);
    if (!lstat.isFile() || lstat.isSymbolicLink() || lstat.size > DEFAULT_DIFF_MAX_BYTES) {
      return undefined;
    }
    const buf = fs.readFileSync(hostPath);
    if (buf.includes(0)) {
      return undefined;
    }
    const text = buf.toString("utf8").replace(/\r\n/g, "\n");
    if (text.length === 0) {
      return 0;
    }
    const normalized = text.endsWith("\n") ? text.slice(0, -1) : text;
    return normalized.length === 0 ? 0 : normalized.split("\n").length;
  } catch {
    return undefined;
  }
}

export async function getGitStatus(
  reposRoot: string,
  repoName: string
): Promise<GitRepoStatusResponse> {
  const repoReal = resolveValidatedRepo(reposRoot, repoName);
  const res = await runGit(repoReal, [
    "status",
    "--porcelain=v2",
    "--branch",
    "--untracked-files=all",
    "-z"
  ]);
  if (res.exitCode !== 0) {
    throw new GitInspectorError("git_error", res.stderr.trim() || "git status failed", 500);
  }

  const parsed = parsePorcelainV2Output(res.stdout);
  const statsByPath = new Map<string, { linesAdded: number; linesRemoved: number }>();

  if (parsed.files.length > 0) {
    const headExists = await hasHeadCommit(repoReal);
    if (headExists) {
      const numstatRes = await runGit(repoReal, ["diff", "--numstat", "-z", "HEAD", "--"]);
      if (numstatRes.exitCode === 0) {
        parseNumstatZOutput(numstatRes.stdout, statsByPath);
      }
    } else {
      const cachedRes = await runGit(repoReal, ["diff", "--numstat", "-z", "--cached", "--"]);
      if (cachedRes.exitCode === 0) {
        parseNumstatZOutput(cachedRes.stdout, statsByPath);
      }
      const workTreeRes = await runGit(repoReal, ["diff", "--numstat", "-z", "--"]);
      if (workTreeRes.exitCode === 0) {
        parseNumstatZOutput(workTreeRes.stdout, statsByPath);
      }
    }
  }

  const enrichedFiles: GitFileEntry[] = parsed.files.map((entry) => {
    const numstat = statsByPath.get(entry.path);
    if (numstat) {
      return { ...entry, linesAdded: numstat.linesAdded, linesRemoved: numstat.linesRemoved };
    }
    if (entry.untracked && !isHiddenPosixPath(entry.path)) {
      const untrackedLines = countUntrackedTextLines(repoReal, entry.path);
      if (untrackedLines !== undefined) {
        return { ...entry, linesAdded: untrackedLines, linesRemoved: 0 };
      }
    }
    return entry;
  });

  return {
    repoName,
    branch: parsed.branch,
    headCommit: parsed.headCommit,
    upstream: parsed.upstream,
    ahead: parsed.ahead,
    behind: parsed.behind,
    clean: enrichedFiles.length === 0,
    files: enrichedFiles
  };
}

export async function getGitFileDiff(
  reposRoot: string,
  repoName: string,
  rawPath: string,
  options: { maxBytes?: number } = {}
): Promise<GitFileDiffResponse> {
  const maxBytes = options.maxBytes ?? DEFAULT_DIFF_MAX_BYTES;
  const repoReal = resolveValidatedRepo(reposRoot, repoName);
  const { relPath, hostPath } = resolveSafeRepoFilePath(repoReal, rawPath);

  const statusRes = await runGit(repoReal, [
    "status",
    "--porcelain=v2",
    "--untracked-files=all",
    "-z",
    "--",
    relPath
  ]);
  if (statusRes.exitCode !== 0) {
    throw new GitInspectorError("git_error", statusRes.stderr.trim() || "git status failed", 500);
  }

  const entry = parsePorcelainV2Output(statusRes.stdout).files.find(
    (item) => item.path === relPath
  );

  if (entry?.untracked) {
    return buildUntrackedDiffResponse(repoName, relPath, hostPath, maxBytes);
  }

  const headExists = await hasHeadCommit(repoReal);
  const diffArgs = headExists
    ? ["diff", "--no-color", "--unified=3", "HEAD", "--", relPath]
    : ["diff", "--no-color", "--unified=3", "--cached", "--", relPath];

  const diffRes = await runGit(repoReal, diffArgs);
  if (diffRes.exitCode !== 0) {
    throw new GitInspectorError("git_error", diffRes.stderr.trim() || "git diff failed", 500);
  }

  let unifiedDiff = diffRes.stdout;
  if (!entry && unifiedDiff.length === 0) {
    const existsOnDisk = fs.existsSync(hostPath);
    const inHead = headExists ? await isPathInHead(repoReal, relPath) : false;
    if (!existsOnDisk && !inHead) {
      throw new GitInspectorError("not_found", `File not found in repository: "${relPath}"`, 404);
    }
    return {
      repoName,
      path: relPath,
      kind: "clean",
      isBinary: false,
      truncated: false,
      unifiedDiff: "",
      hunks: []
    };
  }

  const isBinary =
    /^Binary files .+ differ$/m.test(unifiedDiff) || /^GIT binary patch$/m.test(unifiedDiff);

  let truncated = false;
  if (!isBinary && Buffer.byteLength(unifiedDiff, "utf8") > maxBytes) {
    truncated = true;
    unifiedDiff = Buffer.from(unifiedDiff, "utf8").subarray(0, maxBytes).toString("utf8");
  }

  return {
    repoName,
    path: relPath,
    kind: entry?.kind ?? "modified",
    isBinary,
    truncated,
    unifiedDiff,
    hunks: isBinary ? [] : parseUnifiedDiff(unifiedDiff)
  };
}

async function revertEntryInRepo(
  repoReal: string,
  entry: GitFileEntry,
  headExists: boolean
): Promise<void> {
  const { relPath, hostPath } = resolveSafeRepoFilePath(repoReal, entry.path);

  if (entry.untracked) {
    let lstat: fs.Stats;
    try {
      lstat = fs.lstatSync(hostPath);
    } catch {
      throw new GitInspectorError("not_found", `Untracked file not found: "${relPath}"`, 404);
    }
    if (lstat.isDirectory()) {
      throw new GitInspectorError("invalid_path", `Refusing to unlink directory: "${relPath}"`, 400);
    }
    fs.unlinkSync(hostPath);
    return;
  }

  const inHead = headExists ? await isPathInHead(repoReal, relPath) : false;
  if (inHead) {
    const resetRes = await runGit(repoReal, ["reset", "-q", "HEAD", "--", relPath]);
    if (resetRes.exitCode !== 0) {
      throw new GitInspectorError("git_error", resetRes.stderr.trim() || "git reset failed", 500);
    }
    const checkoutRes = await runGit(repoReal, ["checkout", "--", relPath]);
    if (checkoutRes.exitCode !== 0) {
      throw new GitInspectorError(
        "git_error",
        checkoutRes.stderr.trim() || "git checkout failed",
        500
      );
    }
  } else {
    const rmRes = await runGit(repoReal, ["rm", "-f", "-q", "--", relPath]);
    if (rmRes.exitCode !== 0) {
      throw new GitInspectorError("git_error", rmRes.stderr.trim() || "git rm failed", 500);
    }
    if (entry.oldPath) {
      const safeOld = resolveSafeRepoFilePath(repoReal, entry.oldPath);
      if (headExists && (await isPathInHead(repoReal, safeOld.relPath))) {
        await runGit(repoReal, ["reset", "-q", "HEAD", "--", safeOld.relPath]);
        await runGit(repoReal, ["checkout", "--", safeOld.relPath]);
      }
    }
  }
}

export async function revertGitFile(
  reposRoot: string,
  repoName: string,
  rawPath: string
): Promise<GitRevertResponse> {
  const repoReal = resolveValidatedRepo(reposRoot, repoName);
  const { relPath, hostPath } = resolveSafeRepoFilePath(repoReal, rawPath);

  const statusRes = await runGit(repoReal, [
    "status",
    "--porcelain=v2",
    "--untracked-files=all",
    "-z",
    "--",
    relPath
  ]);
  if (statusRes.exitCode !== 0) {
    throw new GitInspectorError("git_error", statusRes.stderr.trim() || "git status failed", 500);
  }

  const entry = parsePorcelainV2Output(statusRes.stdout).files.find(
    (item) => item.path === relPath
  );
  const headExists = await hasHeadCommit(repoReal);

  if (!entry) {
    const existsOnDisk = fs.existsSync(hostPath);
    const inHead = headExists ? await isPathInHead(repoReal, relPath) : false;
    if (!existsOnDisk && !inHead) {
      throw new GitInspectorError("not_found", `File not found in repository: "${relPath}"`, 404);
    }
    return {
      repoName,
      path: relPath,
      reverted: true,
      status: await getGitStatus(reposRoot, repoName)
    };
  }

  await revertEntryInRepo(repoReal, entry, headExists);

  return {
    repoName,
    path: relPath,
    reverted: true,
    status: await getGitStatus(reposRoot, repoName)
  };
}

export async function stageGitFiles(
  reposRoot: string,
  repoName: string,
  rawPaths?: string[]
): Promise<GitStageResponse> {
  const repoReal = resolveValidatedRepo(reposRoot, repoName);
  const stagedSet = new Set<string>();

  if (Array.isArray(rawPaths) && rawPaths.length > 0) {
    for (const rawPath of rawPaths) {
      const { relPath } = resolveSafeRepoFilePath(repoReal, rawPath);
      stagedSet.add(relPath);
    }
  } else {
    const status = await getGitStatus(reposRoot, repoName);
    for (const file of status.files) {
      const candidatePath = stripTrailingSlashes(file.path);
      if (!candidatePath || isHiddenPosixPath(candidatePath)) {
        continue;
      }
      const { relPath, hostPath } = resolveSafeRepoFilePath(repoReal, candidatePath);
      if (file.path.endsWith("/") && isEmbeddedGitRepo(hostPath)) {
        continue;
      }
      stagedSet.add(relPath);
    }
  }

  const stagedPaths = Array.from(stagedSet);
  if (stagedPaths.length > 0) {
    const addRes = await runGit(repoReal, ["add", "--", ...stagedPaths]);
    if (addRes.exitCode !== 0) {
      throw new GitInspectorError("git_error", addRes.stderr.trim() || "git add failed", 500);
    }
  }

  return {
    repoName,
    stagedPaths,
    status: await getGitStatus(reposRoot, repoName)
  };
}

export async function revertAllGitFiles(
  reposRoot: string,
  repoName: string
): Promise<GitRevertAllResponse> {
  const repoReal = resolveValidatedRepo(reposRoot, repoName);
  const currentStatus = await getGitStatus(reposRoot, repoName);
  const headExists = await hasHeadCommit(repoReal);
  let revertedCount = 0;

  for (const entry of currentStatus.files) {
    const candidatePath = stripTrailingSlashes(entry.path);
    if (!candidatePath || isHiddenPosixPath(candidatePath)) {
      continue;
    }
    if (entry.untracked) {
      const { hostPath } = resolveSafeRepoFilePath(repoReal, candidatePath);
      if (entry.path.endsWith("/") || isDirectoryOnDisk(hostPath)) {
        continue;
      }
    }
    await revertEntryInRepo(repoReal, entry, headExists);
    revertedCount += 1;
  }

  return {
    repoName,
    revertedCount,
    status: await getGitStatus(reposRoot, repoName)
  };
}
