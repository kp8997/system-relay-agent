import fs from "node:fs";
import path from "node:path";
import type { ApprovalTier, AttachedResource } from "../shared/chat.js";
import { assertValidRepoName } from "./repos.js";
import {
  resolveAttachedResource,
  ResourcePathError,
  type WorkspaceRoots
} from "./resources.js";
import { AGENT_WORKTREES_DIR } from "./gitExclude.js";

export class PathGuardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PathGuardError";
  }
}

export type PathAccessMode = "read" | "write";

export interface SessionPathScope {
  roots: WorkspaceRoots;
  repoName: string | null;
  attachedResources: readonly AttachedResource[];
  /**
   * Plan 34: host folder mounted at `/workspace/outputs` for this session. Readable and writable
   * (even in sessions without a repo); absent = no outputs folder.
   */
  sessionOutputsDir?: string;
}

/** Container path of the session outputs folder (Plan 34). */
const CONTAINER_OUTPUTS_PREFIX = "/workspace/outputs";

export interface NoteDiffProposalInput {
  noteRelPath: string;
  docRelativePath: string;
  proposedContent?: string;
  oldText?: string;
  newText?: string;
}

export interface PermissionClassification {
  action: "allow" | "prompt" | "auto_deny";
  tier: ApprovalTier;
  toolName: string;
  accessMode: PathAccessMode;
  targetPaths: string[];
  resolvedPaths: string[];
  command?: string;
  denyReason?: string;
  noteProposal?: NoteDiffProposalInput;
}

interface AllowedTarget {
  kind: "directory" | "file";
  realPath: string;
  /**
   * The active repo: its agent worktrees folder (`.worktrees/<name>/...`) and verification captures
   * folder (`.relay/verify-output/...`) are allowed despite the dot.
   */
  allowAgentWorktrees?: boolean;
  /** The session outputs folder: `.scratch/...` and `.verify/...` are allowed despite the dot. */
  allowOutputsScratch?: boolean;
  /**
   * Reads: hidden paths are allowed unless a segment names secrets or agent config
   * (`isSecretPathSegment`), so `.github/`, `.gitignore`, `.env.example` and `.relay/` are readable
   * while `.env`, `.git/` and `.gemini/` are not.
   */
  allowNonSecretHidden?: boolean;
}

/** Hidden names that hold credentials, or agent/MCP config that often embeds API keys. */
const SECRET_PATH_SEGMENTS = new Set([
  // git internals (config can hold tokens; hooks run on the host)
  ".git",
  ".git-credentials",
  // environment files and other secret stores
  ".env",
  ".envrc",
  ".dev.vars",
  ".secret",
  ".secrets",
  ".vault-token",
  // package-manager and tool credentials
  ".npmrc",
  ".yarnrc",
  ".yarnrc.yml",
  ".pypirc",
  ".netrc",
  ".pgpass",
  ".htpasswd",
  ".boto",
  ".s3cfg",
  // credential and cloud folders
  ".ssh",
  ".aws",
  ".azure",
  ".gnupg",
  ".kube",
  ".docker",
  ".config",
  ".terraform",
  // coding agents' config (agy keeps its settings, MCP servers and keys under .gemini/)
  ".claude",
  ".gemini",
  ".agy",
  ".antigravity",
  ".agents",
  ".cursor",
  ".codex",
  ".windsurf",
  ".codeium",
  ".continue",
  ".copilot",
  ".mcp.json",
  "mcp.json"
]);

/** `.env.*` files that are templates, not secrets. */
const ENV_TEMPLATE_SUFFIXES = new Set(["example", "sample", "template", "dist", "defaults"]);

/** True when a path segment names secrets or agent config, so it must never be read. */
export function isSecretPathSegment(segment: string): boolean {
  const name = segment.toLowerCase();
  if (SECRET_PATH_SEGMENTS.has(name) || name.startsWith(".aider")) {
    return true;
  }
  if (name.startsWith(".env.")) {
    return !ENV_TEMPLATE_SUFFIXES.has(name.slice(".env.".length));
  }
  return false;
}

function hasSecretRelativeSegment(relative: string): boolean {
  return relative.split(path.sep).some((segment) => isSecretPathSegment(segment));
}

/**
 * Scratch space inside the session outputs folder for working files the user doesn't need, such as
 * PNG previews of a PDF's pages. The artifact library skips dot-folders, so nothing here is listed.
 */
export const OUTPUTS_SCRATCH_DIR = ".scratch";
/** The session's verification captures (`/workspace/outputs/.verify/`), collected after each turn. */
export const OUTPUTS_VERIFY_DIR = ".verify";

const CONTAINER_ZONE_PREFIXES: ReadonlyArray<{
  prefix: string;
  zone: "reposRoot" | "contextRoot" | "uploadedDocsRoot";
}> = [
  { prefix: "/workspace/repos", zone: "reposRoot" },
  { prefix: "/workspace/context", zone: "contextRoot" },
  { prefix: "/workspace/uploaded_documents", zone: "uploadedDocsRoot" }
];

const READ_ONLY_TOOL_NAMES = new Set([
  "read_file",
  "view_file",
  "view_file_outline",
  "view_code_item",
  "list_dir",
  "grep_search",
  "grep",
  "ripgrep",
  "find_by_name",
  "glob",
  "search",
  "read",
  "ls",
  "cat"
]);

const WRITE_TOOL_NAMES = new Set([
  "write_file",
  "write_to_file",
  "edit_file",
  "edit",
  "patch_file",
  "apply_diff",
  "create_file",
  "replace_file_content",
  "multi_replace_file_content",
  "write"
]);

const DELETE_OR_MOVE_TOOL_NAMES = new Set([
  "delete_file",
  "delete",
  "remove_file",
  "remove",
  "unlink",
  "rmdir"
]);

const SHELL_TOOL_NAMES = new Set([
  "run_command",
  "execute",
  "bash",
  "sh",
  "shell",
  "terminal",
  "exec"
]);

const PATH_INPUT_KEYS = [
  "path",
  "filePath",
  "file_path",
  "targetPath",
  "target_path",
  "file",
  "directory",
  "dir",
  "cwd",
  "destination",
  "to"
] as const;

const READ_INPUT_KEYS = ["source", "from"] as const;

const PATH_ARRAY_INPUT_KEYS = ["paths", "files", "targets"] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function assertCleanPathString(rawPath: string): void {
  if (typeof rawPath !== "string" || rawPath.trim().length === 0) {
    throw new PathGuardError("Path must be a non-empty string");
  }
  if (rawPath.includes("\0") || rawPath.includes("\r") || rawPath.includes("\n")) {
    throw new PathGuardError("Path contains illegal control characters");
  }
  if (rawPath.includes("\\")) {
    throw new PathGuardError("Path must use POSIX forward slashes");
  }
  if (rawPath.split("/").some((segment) => segment === "..")) {
    throw new PathGuardError(`Parent directory traversal is not permitted: "${rawPath}"`);
  }
}

function hasHiddenRelativeSegment(relative: string): boolean {
  if (!relative) {
    return false;
  }
  return relative
    .split(path.sep)
    .some((segment) => segment.length > 0 && segment !== "." && segment.startsWith("."));
}

/**
 * `.worktrees`, `.worktrees/<name>` or a path under it with no other hidden segment, so a worktree's
 * own `.git`, `.env` or `.claude/` stay blocked like the main checkout's.
 */
function isAgentWorktreePath(relative: string): boolean {
  return isUnderTopLevelDir(relative, AGENT_WORKTREES_DIR);
}

/**
 * `.relay/verify-output` or a path under it with no other hidden segment: where the verify skill
 * saves screenshots, video, `manifest.json` and its runner scripts. The rest of `.relay/`
 * (services.json, the repo's sandbox Dockerfile) stays blocked.
 */
function isVerifyOutputPath(relative: string): boolean {
  const [first, second, ...rest] = relative.split(path.sep);
  return first === ".relay" && second === "verify-output" && !hasHiddenRelativeSegment(rest.join(path.sep));
}

/**
 * Folders where agents keep skills and rules: plain Markdown (plus a skill's own scripts) that the
 * agent loads on demand. The rest of `.agents/`, `.agent/` and `.claude/` (settings, hooks, MCP
 * config with keys) stays blocked.
 */
const AGENT_SKILL_DIRS = new Set([
  ".agents/skills",
  ".agents/rules",
  ".agent/skills",
  ".agent/rules",
  ".claude/skills"
]);

/**
 * A skills or rules folder (or a path under it with no other hidden segment), in the checkout or in
 * an agent worktree (`.worktrees/<name>/.agents/skills/...`), so agents can read and save skills.
 */
function isAgentSkillPath(relative: string): boolean {
  let segments = relative.split(path.sep);
  if (segments[0] === AGENT_WORKTREES_DIR && segments.length > 2 && !segments[1]!.startsWith(".")) {
    segments = segments.slice(2);
  }
  const [first, second, ...rest] = segments;
  return AGENT_SKILL_DIRS.has(`${first}/${second}`) && !hasHiddenRelativeSegment(rest.join(path.sep));
}

/** `dir`, or a path under it with no other hidden segment. */
function isUnderTopLevelDir(relative: string, dir: string): boolean {
  const [first, ...rest] = relative.split(path.sep);
  return first === dir && !hasHiddenRelativeSegment(rest.join(path.sep));
}

function isSameOrWithin(allowed: AllowedTarget, candidateRealPath: string): boolean {
  const relative = path.relative(allowed.realPath, candidateRealPath);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    return false;
  }
  if (allowed.kind === "file") {
    return relative === "";
  }
  if (allowed.allowAgentWorktrees && (isAgentWorktreePath(relative) || isVerifyOutputPath(relative))) {
    return true;
  }
  if ((allowed.allowAgentWorktrees || allowed.allowNonSecretHidden) && isAgentSkillPath(relative)) {
    return true;
  }
  if (
    allowed.allowOutputsScratch &&
    (isUnderTopLevelDir(relative, OUTPUTS_SCRATCH_DIR) || isUnderTopLevelDir(relative, OUTPUTS_VERIFY_DIR))
  ) {
    return true;
  }
  if (allowed.allowNonSecretHidden) {
    return !hasSecretRelativeSegment(relative);
  }
  return !hasHiddenRelativeSegment(relative);
}

/** True when the path is inside the session outputs folder (no hidden segments except `.scratch/`). */
function isWithinSessionOutputs(scope: SessionPathScope, candidateRealPath: string): boolean {
  if (!scope.sessionOutputsDir) {
    return false;
  }
  let outputsReal: string;
  try {
    outputsReal = fs.realpathSync(scope.sessionOutputsDir);
  } catch {
    return false;
  }
  return isSameOrWithin(
    { kind: "directory", realPath: outputsReal, allowOutputsScratch: true },
    candidateRealPath
  );
}

/** True when every path maps inside the session outputs folder (Plan 34). */
function allPathsInSessionOutputs(paths: ReadonlySet<string>, scope: SessionPathScope): boolean {
  if (!scope.sessionOutputsDir || paths.size === 0) {
    return false;
  }
  for (const rawPath of paths) {
    try {
      const real = resolveDeepestRealPath(mapWorkspacePathToHost(rawPath, scope));
      if (!isWithinSessionOutputs(scope, real)) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

function resolveActiveRepoRealPath(scope: {
  roots: WorkspaceRoots;
  repoName: string | null;
}): string {
  if (!scope.repoName) {
    throw new PathGuardError("No active repository is configured for this session");
  }
  try {
    assertValidRepoName(scope.repoName);
  } catch (error) {
    throw new PathGuardError(error instanceof Error ? error.message : "Invalid repository name");
  }

  let reposRootReal: string;
  try {
    reposRootReal = fs.realpathSync(scope.roots.reposRoot);
  } catch {
    throw new PathGuardError(`Repository root is unavailable: "${scope.roots.reposRoot}"`);
  }

  const candidateRepo = path.join(reposRootReal, scope.repoName);
  let repoReal: string;
  try {
    repoReal = fs.realpathSync(candidateRepo);
  } catch {
    throw new PathGuardError(`Active repository not found on disk: "${scope.repoName}"`);
  }

  const relative = path.relative(reposRootReal, repoReal);
  if (!relative || relative === "." || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new PathGuardError(`Active repository escapes reposRoot: "${scope.repoName}"`);
  }
  if (hasHiddenRelativeSegment(relative)) {
    throw new PathGuardError(`Active repository uses a hidden path: "${scope.repoName}"`);
  }
  return repoReal;
}

function resolveSessionWorkingDirHost(scope: {
  roots: WorkspaceRoots;
  repoName: string | null;
  attachedResources?: readonly AttachedResource[];
}): string {
  if (scope.repoName !== null) {
    return path.join(path.resolve(scope.roots.reposRoot), scope.repoName);
  }
  const firstResource = scope.attachedResources?.[0];
  if (!firstResource) {
    throw new PathGuardError("Session has no active working directory");
  }
  try {
    const resolved = resolveAttachedResource(scope.roots, firstResource);
    return resolved.resource.kind === "file" ? path.dirname(resolved.hostPath) : resolved.hostPath;
  } catch (error) {
    throw new PathGuardError(
      error instanceof Error ? error.message : "Primary attached resource is unavailable"
    );
  }
}

/**
 * Resolves a host path through its deepest existing ancestor via `realpathSync`
 * so non-existent new leaf files are verified without permitting dangling or escaping symlinks.
 */
export function resolveDeepestRealPath(targetPath: string): string {
  assertCleanPathString(targetPath);
  const resolvedInput = path.resolve(targetPath);
  const trailingSegments: string[] = [];
  let cursor = resolvedInput;

  while (true) {
    let lstat: fs.Stats | null = null;
    try {
      lstat = fs.lstatSync(cursor);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") {
        throw new PathGuardError(`Cannot inspect path "${targetPath}": ${String(code ?? error)}`);
      }
    }

    if (lstat) {
      let realAncestor: string;
      try {
        realAncestor = fs.realpathSync(cursor);
      } catch {
        throw new PathGuardError(`Unresolvable or dangling symlink in path: "${targetPath}"`);
      }
      if (trailingSegments.length === 0) {
        return realAncestor;
      }
      const combined = path.join(realAncestor, ...trailingSegments.reverse());
      if (combined.split(path.sep).some((seg) => seg === "..")) {
        throw new PathGuardError(`Parent directory traversal is not permitted: "${targetPath}"`);
      }
      return combined;
    }

    const parent = path.dirname(cursor);
    if (parent === cursor) {
      throw new PathGuardError(`Unable to find an existing ancestor for "${targetPath}"`);
    }
    const base = path.basename(cursor);
    if (base === "..") {
      throw new PathGuardError(`Parent directory traversal is not permitted: "${targetPath}"`);
    }
    trailingSegments.push(base);
    cursor = parent;
  }
}

/**
 * Translates container `/workspace/<zone>/...`, relative, or host paths into an uncanonicalized host path.
 */
export function mapWorkspacePathToHost(
  rawPath: string,
  scope: {
    roots: WorkspaceRoots;
    repoName: string | null;
    attachedResources?: readonly AttachedResource[];
    sessionOutputsDir?: string;
  }
): string {
  const cleaned = rawPath.startsWith("file://") ? rawPath.slice("file://".length) : rawPath;
  assertCleanPathString(cleaned);

  if (cleaned.startsWith("/")) {
    const posixNormalized = path.posix.normalize(cleaned);
    if (scope.sessionOutputsDir) {
      if (posixNormalized === CONTAINER_OUTPUTS_PREFIX) {
        return path.resolve(scope.sessionOutputsDir);
      }
      if (posixNormalized.startsWith(`${CONTAINER_OUTPUTS_PREFIX}/`)) {
        const subPath = posixNormalized.slice(CONTAINER_OUTPUTS_PREFIX.length + 1);
        return path.resolve(scope.sessionOutputsDir, subPath);
      }
    }
    for (const entry of CONTAINER_ZONE_PREFIXES) {
      if (posixNormalized === entry.prefix) {
        return path.resolve(scope.roots[entry.zone]);
      }
      if (posixNormalized.startsWith(`${entry.prefix}/`)) {
        const subPath = posixNormalized.slice(entry.prefix.length + 1);
        return path.resolve(scope.roots[entry.zone], subPath);
      }
    }

    if (posixNormalized === "/workspace" || posixNormalized.startsWith("/workspace/")) {
      throw new PathGuardError(`Workspace path is outside permitted zones: "${rawPath}"`);
    }

    return path.resolve(posixNormalized);
  }

  const baseHostDir = resolveSessionWorkingDirHost(scope);
  return path.resolve(baseHostDir, cleaned);
}

/**
 * Verifies canonical host resolution stays strictly inside the session's permitted read or write boundaries.
 */
export function assertPathWithinScope(
  rawPath: string,
  mode: PathAccessMode,
  scope: SessionPathScope
): string {
  const hostPath = mapWorkspacePathToHost(rawPath, scope);
  const candidateRealPath = resolveDeepestRealPath(hostPath);

  if (isWithinSessionOutputs(scope, candidateRealPath)) {
    return candidateRealPath;
  }

  if (mode === "write") {
    if (scope.repoName === null) {
      throw new PathGuardError("Write operations are not permitted in read-only sessions");
    }
    const activeRepoReal = resolveActiveRepoRealPath(scope);
    if (
      !isSameOrWithin(
        { kind: "directory", realPath: activeRepoReal, allowAgentWorktrees: true },
        candidateRealPath
      )
    ) {
      const relative = path.relative(activeRepoReal, candidateRealPath);
      const inside = !relative.startsWith("..") && !path.isAbsolute(relative);
      throw new PathGuardError(
        inside
          ? `Writes to hidden paths are not permitted (except ${AGENT_WORKTREES_DIR}/<name>/, .relay/verify-output/, .agents/skills/ and .agents/rules/): "${rawPath}"`
          : `Write path escapes active repository "${scope.repoName}": "${rawPath}"`
      );
    }
    return candidateRealPath;
  }

  const allowedTargets: AllowedTarget[] = [];
  if (scope.repoName !== null) {
    allowedTargets.push({
      kind: "directory",
      realPath: resolveActiveRepoRealPath(scope),
      allowNonSecretHidden: true
    });
  }
  for (const resource of scope.attachedResources) {
    try {
      const resolved = resolveAttachedResource(scope.roots, resource);
      allowedTargets.push({
        kind: resolved.resource.kind ?? "directory",
        realPath: resolved.hostPath,
        allowNonSecretHidden: true
      });
    } catch (error) {
      if (!(error instanceof ResourcePathError)) {
        throw error;
      }
    }
  }

  for (const target of allowedTargets) {
    if (isSameOrWithin(target, candidateRealPath)) {
      return candidateRealPath;
    }
  }

  throw new PathGuardError(`Read path is outside session workspace scope: "${rawPath}"`);
}

/**
 * True when a path lies outside the active repo and the session outputs folder, the only folders
 * the sandbox mounts read-write; everything else under /workspace is mounted read-only.
 */
function isInReadOnlyMount(rawPath: string, scope: SessionPathScope): boolean {
  let real: string;
  try {
    real = resolveDeepestRealPath(mapWorkspacePathToHost(rawPath, scope));
  } catch {
    return false;
  }
  if (isWithinSessionOutputs(scope, real)) {
    return false;
  }
  if (scope.repoName !== null) {
    const relative = path.relative(resolveActiveRepoRealPath(scope), real);
    if (!relative.startsWith("..") && !path.isAbsolute(relative)) {
      return false;
    }
  }
  return true;
}

function collectLocationStrings(value: unknown, dest: Set<string>): void {
  if (!Array.isArray(value)) {
    return;
  }
  for (const entry of value) {
    if (!isRecord(entry)) {
      continue;
    }
    if (typeof entry.path === "string" && entry.path.trim().length > 0) {
      dest.add(entry.path.trim());
    }
    if (typeof entry.uri === "string" && entry.uri.trim().length > 0) {
      dest.add(entry.uri.trim());
    }
  }
}

function collectInputPaths(
  obj: Record<string, unknown> | undefined,
  keys: readonly string[],
  dest: Set<string>
): void {
  if (!obj) {
    return;
  }
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "string" && val.trim().length > 0) {
      dest.add(val.trim());
    }
  }
}

function collectInputPathArrays(
  obj: Record<string, unknown> | undefined,
  dest: Set<string>
): void {
  if (!obj) {
    return;
  }
  for (const key of PATH_ARRAY_INPUT_KEYS) {
    const val = obj[key];
    if (!Array.isArray(val)) {
      continue;
    }
    for (const item of val) {
      if (typeof item === "string" && item.trim().length > 0) {
        dest.add(item.trim());
      }
    }
  }
}

function isReadOnlyGitCommand(command: string): boolean {
  const trimmed = command.trim();
  if (!/^git\s+(status|diff|log|show|branch)(\s|$)/i.test(trimmed)) {
    return false;
  }
  if (/[;&|><`$]/.test(trimmed) || /\.\.(?:\/|\s|$)/.test(trimmed)) {
    return false;
  }
  return true;
}

/**
 * Plan 28: single-command read-only `relay-ctl` calls classify as Tier 0 (`read`), while
 * mutating subcommands (`verify run`, `task run|stop`) and chained shell expressions stay Tier 1+.
 */
export function isReadOnlyRelayCtlCommand(command: string): boolean {
  const trimmed = command.trim();
  if (/[;&|><`$\n\r()]/.test(trimmed) || /\.\.(?:\/|\s|$)/.test(trimmed)) {
    return false;
  }
  if (/^relay-ctl\s+(?:--help|-h)$/.test(trimmed)) {
    return true;
  }
  if (
    /^relay-ctl\s+(?:status|tasks|verifications|verification|sessions|session|logs|monitor|backups|providers)(?:\s|$)/.test(
      trimmed
    )
  ) {
    return true;
  }
  if (/^relay-ctl\s+memory\s+(?:search|get|related)(?:\s|$)/.test(trimmed)) {
    return true;
  }
  // Only reads the folder here; the relay itself asks the user before saving the skill.
  if (/^relay-ctl\s+skill\s+save\s+[A-Za-z0-9_./-]+(?:\s+--name\s+[a-z0-9][a-z0-9._-]*)?(?:\s+--json)?$/.test(trimmed)) {
    return true;
  }
  return /^relay-ctl\s+task\s+(?!(?:run|stop)(?:\s|$))[A-Za-z0-9._-]+(?:\s+--json)?$/.test(trimmed);
}

/**
 * Plan 28 D: identifies clean single-command mutating `relay-ctl` actions (`verify run`,
 * `task run <id>`, `task stop <id>`) so ACP approval can avoid double-prompting `Ask first`
 * sessions without letting raw shell/socket calls bypass approval.
 */
export function parseMutatingRelayCtlAction(command: string): string | null {
  const trimmed = command.trim();
  if (/[;&|><`$\n\r()]/.test(trimmed) || /\.\.(?:\/|\s|$)/.test(trimmed)) {
    return null;
  }
  if (/^relay-ctl\s+verify\s+run(?:\s+(?:--video|--json))*$/.test(trimmed)) {
    return "verify:run";
  }
  const runMatch = /^relay-ctl\s+task\s+run\s+([A-Za-z0-9._-]+)(?:\s+--json)?$/.exec(trimmed);
  if (runMatch) {
    return `task:run:${runMatch[1]}`;
  }
  const stopMatch = /^relay-ctl\s+task\s+stop\s+([A-Za-z0-9._-]+)(?:\s+--json)?$/.exec(trimmed);
  if (stopMatch) {
    return `task:stop:${stopMatch[1]}`;
  }
  return null;
}

function isMutatingShellCommand(command: string): boolean {
  return (
    /(^|[;&|\s])(touch|mkdir|tee|cp|mv|chmod|chown|truncate|sed\s+-i|perl\s+-i)\s|[>]{1,2}/i.test(command) ||
    // `find` reads, unless it deletes or runs something on what it finds.
    /\bfind\b[^;&|]*\s-(delete|exec|execdir|ok|okdir|fprint\w*|fls)\b/i.test(command)
  );
}

function isTier2Command(command: string): boolean {
  return (
    /(^|[;&|\s])(rm\s|rm$|rmdir\s|unlink\s|shred\s|sudo\s)/i.test(command) ||
    /\bgit\s+(commit|push|merge|rebase|cherry-pick|tag|clean|reset\s+--hard)\b/i.test(command) ||
    /\bgh\s+(pr|issue|release|repo)\b/i.test(command) ||
    /\b(npm|pnpm|yarn|bun)\s+(install|add|i|remove|uninstall|update|up)\b/i.test(command) ||
    /\b(pip|pip3|uv|poetry|cargo|apt|apt-get)\s+(install|add|remove|purge)\b/i.test(command)
  );
}

/** `/workspace/...` paths a command names (traversal is checked separately, see below). */
function extractCommandWorkspacePaths(command: string): string[] {
  const matches: string[] = [];
  const tokenRegex = /(?:^|[\s"'=])(\/workspace\/[^\s"'`;|&<>]+)/g;
  let match: RegExpExecArray | null = tokenRegex.exec(command);
  while (match !== null) {
    const token = match[1];
    if (token && !token.split("/").includes("..")) {
      matches.push(token);
    }
    match = tokenRegex.exec(command);
  }
  return matches;
}

const HEREDOC_PATH_TOKEN = "[^\\s<>&|;'\"`$()]+";
/** `cat > file <<'EOF'`, `cat >> file <<'EOF'`, `cat <<'EOF' > file` (exactly one target). */
const CAT_HEREDOC_SINK = new RegExp(
  `^\\s*cat\\s*(?:>>?\\s*(${HEREDOC_PATH_TOKEN})\\s*)?<<(-?)\\s*(['"])([A-Za-z_][A-Za-z0-9_]*)\\3\\s*(?:>>?\\s*(${HEREDOC_PATH_TOKEN}))?\\s*$`
);
/** `tee [-a] file <<'EOF'` (optionally `> /dev/null`). */
const TEE_HEREDOC_SINK = new RegExp(
  `^\\s*tee\\s+(?:-a\\s+)?(${HEREDOC_PATH_TOKEN})\\s*<<(-?)\\s*(['"])([A-Za-z_][A-Za-z0-9_]*)\\3\\s*(?:>\\s*\\/dev\\/null)?\\s*$`
);

/**
 * A heredoc that only writes its body to a file: the body is file content (data), not paths the
 * command opens. Only with a quoted delimiter (no `$(...)` expansion inside the body) and with
 * nothing after it on the line (so its output can't be piped into a shell).
 */
function parseDataHeredoc(line: string): { delimiter: string; stripTabs: boolean } | null {
  if (line.split("<<").length !== 2) {
    return null;
  }
  const segments = line.split(/;|&&|\|\||\|/);
  const last = segments[segments.length - 1] ?? "";
  if (!last.includes("<<")) {
    return null;
  }
  const cat = CAT_HEREDOC_SINK.exec(last);
  if (cat) {
    const targets = [cat[1], cat[5]].filter(Boolean);
    return targets.length === 1 ? { delimiter: cat[4]!, stripTabs: cat[2] === "-" } : null;
  }
  const tee = TEE_HEREDOC_SINK.exec(last);
  if (tee && !tee[1]!.startsWith("-")) {
    return { delimiter: tee[4]!, stripTabs: tee[2] === "-" };
  }
  return null;
}

/**
 * The command without the bodies of heredocs that are only written to a file. An unterminated
 * heredoc keeps its body (it is checked like the rest of the command).
 */
export function stripDataHeredocs(command: string): string {
  const lines = command.split("\n");
  const kept: string[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    kept.push(line);
    const heredoc = parseDataHeredoc(line);
    if (!heredoc) {
      continue;
    }
    let end = -1;
    for (let next = index + 1; next < lines.length; next += 1) {
      const candidate = heredoc.stripTabs ? lines[next]!.replace(/^\t+/, "") : lines[next]!;
      if (candidate === heredoc.delimiter) {
        end = next;
        break;
      }
    }
    if (end === -1) {
      continue;
    }
    kept.push(lines[end]!);
    index = end;
  }
  return kept.join("\n");
}

/**
 * Where a path with `..` really leads, the way the kernel resolves it: `..` goes to the parent
 * of the real folder, so after a symlink it leaves the symlink's target, not the folder the link
 * sits in. To keep the check and the shell in agreement, `..` right after a symlink or a folder
 * that doesn't exist yet (the same command could create it as a symlink) is refused.
 */
function resolveParentPathOnHost(
  token: string,
  cwdHost: string | null,
  refuse: (detail: string) => never,
  scope: SessionPathScope
): string {
  const segments = token.split("/");
  let current: string;
  let rest: string[];
  if (token.startsWith("/")) {
    const firstParent = segments.indexOf("..");
    const prefix = segments.slice(0, firstParent).join("/");
    if (!prefix || prefix === "/") {
      refuse(`"${token}" leaves the filesystem root`);
    }
    current = mapWorkspacePathToHost(prefix, scope);
    rest = segments.slice(firstParent);
  } else {
    current = cwdHost!;
    rest = segments;
  }
  try {
    current = fs.realpathSync(current);
  } catch {
    refuse(`"${token}" starts in a folder that doesn't exist`);
  }
  for (const segment of rest) {
    if (segment === "" || segment === ".") {
      continue;
    }
    if (segment === "..") {
      let real: string;
      try {
        real = fs.realpathSync(current);
      } catch {
        refuse(`"${token}" goes up from a folder that doesn't exist yet`);
      }
      if (real! !== current) {
        refuse(`"${token}" goes up from a symlink`);
      }
      current = path.dirname(current);
      continue;
    }
    current = path.join(current, segment);
  }
  return current;
}

/** Path tokens with a `..` segment: `..`, `../x`, `src/../x`, `/workspace/repos/a/../b`. */
const PARENT_PATH_TOKEN = /(?:^|[\s"'=:(])((?:[^\s"'`;|&<>()=:]*\/)?\.\.(?:\/[^\s"'`;|&<>()]*)?)(?=$|[\s"'`;|&<>)])/g;
const SIMPLE_CD = /^\s*cd\s+(\/[^\s"'`;|&<>()$~*?]*)\s*$/;
const ANY_DIRECTORY_CHANGE = /(^|[\s(;{`&|])(cd|pushd|popd)(\s|$|;|\))/;

/**
 * Plan 26 follow-up: `..` in a command is resolved, not refused outright. A path with `..` must
 * end up inside the session's scope (same check as any other path). Relative ones are resolved
 * only against a folder the command itself set with `cd /absolute/path`; with no such `cd`, or
 * after a directory change the guard can't follow, they are refused as before. Tokens with
 * shell expansion (`$`, `~`, backticks, globs) are refused.
 */
function assertCommandParentPathsWithinScope(
  command: string,
  mode: PathAccessMode,
  scope: SessionPathScope
): void {
  const refuse = (detail: string): never => {
    throw new PathGuardError(`Parent directory traversal is not permitted in command (${detail}): "${command}"`);
  };
  /** Host path of the command's working folder, once a `cd /absolute` sets it. */
  let cwdHost: string | null = null;
  for (const segment of stripDataHeredocs(command).split(/;|&&|\|\||\||\n/)) {
    const cd = SIMPLE_CD.exec(segment);
    if (cd) {
      const target = cd[1]!;
      if (target.split("/").includes("..")) {
        cwdHost = resolveParentPathOnHost(target, null, refuse, scope);
        assertPathWithinScope(cwdHost, "read", scope);
        continue;
      }
      try {
        cwdHost = mapWorkspacePathToHost(target, scope);
      } catch {
        cwdHost = null;
      }
      continue;
    }
    if (ANY_DIRECTORY_CHANGE.test(segment)) {
      cwdHost = null;
    }
    PARENT_PATH_TOKEN.lastIndex = 0;
    let match: RegExpExecArray | null = PARENT_PATH_TOKEN.exec(segment);
    while (match !== null) {
      const token = match[1]!;
      if (/[$~`*?[\]{}\\]/.test(token)) {
        refuse(`"${token}" depends on shell expansion`);
      }
      if (!token.startsWith("/") && !cwdHost) {
        refuse(`"${token}" is relative to an unknown folder; start the command with cd /workspace/...`);
      }
      assertPathWithinScope(resolveParentPathOnHost(token, cwdHost, refuse, scope), mode, scope);
      match = PARENT_PATH_TOKEN.exec(segment);
    }
  }
}

function normalizeToolName(
  toolCall: Record<string, unknown> | undefined,
  params: Record<string, unknown> | undefined
): string {
  const candidates = [
    toolCall?.toolName,
    toolCall?.name,
    params?.toolName,
    params?.name,
    toolCall?.kind,
    toolCall?.title,
    params?.title
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      return candidate.trim();
    }
  }
  return "unknown_tool";
}

function readFirstStringKey(
  obj: Record<string, unknown> | undefined,
  keys: readonly string[]
): string | undefined {
  if (!obj) {
    return undefined;
  }
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "string") {
      return value;
    }
  }
  return undefined;
}

function classifyUploadedNoteWriteProposal(
  primaryPaths: ReadonlySet<string>,
  rawInput: Record<string, unknown> | undefined,
  params: Record<string, unknown> | undefined,
  scope: SessionPathScope,
  toolName: string
): PermissionClassification | null {
  if (primaryPaths.size !== 1) {
    return null;
  }
  const [rawTarget] = [...primaryPaths];
  if (!rawTarget) {
    return null;
  }

  let mappedHostPath: string;
  try {
    mappedHostPath = mapWorkspacePathToHost(rawTarget, scope);
  } catch {
    return null;
  }

  const docsHostRoot = path.resolve(scope.roots.uploadedDocsRoot);
  const relFromDocs = path.relative(docsHostRoot, mappedHostPath);
  if (!relFromDocs || relFromDocs.startsWith("..") || path.isAbsolute(relFromDocs)) {
    return null;
  }

  const posixRel = relFromDocs.split(path.sep).join("/");
  const protectedZone = ["tasks", "originals"].find(
    (zone) => posixRel === zone || posixRel.startsWith(`${zone}/`)
  );
  if (protectedZone) {
    return {
      action: "auto_deny",
      tier: 2,
      toolName,
      accessMode: "write",
      targetPaths: [rawTarget],
      resolvedPaths: [],
      denyReason:
        protectedZone === "tasks"
          ? "Agents can't edit PRD tasks in tasks/; the user edits them in the Library"
          : "Direct writes to immutable originals/ are strictly prohibited"
    };
  }

  if (!posixRel.startsWith("notes/")) {
    return null;
  }

  const noteRelPath = posixRel.slice("notes/".length);
  if (
    !noteRelPath ||
    hasHiddenRelativeSegment(noteRelPath) ||
    noteRelPath.split("/").some((seg) => !seg || seg === "." || seg === "..") ||
    path.extname(noteRelPath).toLowerCase() !== ".md"
  ) {
    return {
      action: "auto_deny",
      tier: 2,
      toolName,
      accessMode: "write",
      targetPaths: [rawTarget],
      resolvedPaths: [],
      denyReason: `Living note proposals require a safe .md path under notes/: "${rawTarget}"`
    };
  }

  const docsReal = fs.existsSync(docsHostRoot) ? fs.realpathSync(docsHostRoot) : docsHostRoot;
  const notesHost = path.join(docsReal, "notes");
  const notesReal = fs.existsSync(notesHost) ? fs.realpathSync(notesHost) : notesHost;
  let candidateReal: string;
  try {
    candidateReal = resolveDeepestRealPath(path.resolve(notesReal, noteRelPath));
  } catch (error) {
    return {
      action: "auto_deny",
      tier: 2,
      toolName,
      accessMode: "write",
      targetPaths: [rawTarget],
      resolvedPaths: [],
      denyReason: error instanceof Error ? error.message : String(error)
    };
  }

  const safeCheck = path.relative(notesReal, candidateReal);
  if (!safeCheck || safeCheck.startsWith("..") || path.isAbsolute(safeCheck) || hasHiddenRelativeSegment(safeCheck)) {
    return {
      action: "auto_deny",
      tier: 2,
      toolName,
      accessMode: "write",
      targetPaths: [rawTarget],
      resolvedPaths: [],
      denyReason: `Proposed note path escapes notes/ boundary: "${rawTarget}"`
    };
  }

  const proposedContent =
    readFirstStringKey(rawInput, ["content", "new_content", "newContent", "text", "codeContent"]) ??
    readFirstStringKey(params, ["content", "new_content", "newContent"]);
  const oldText =
    readFirstStringKey(rawInput, ["old_text", "oldText", "target", "TargetContent"]) ??
    readFirstStringKey(params, ["old_text", "oldText", "target"]);
  const newText =
    readFirstStringKey(rawInput, ["new_text", "newText", "replacement", "ReplacementContent"]) ??
    readFirstStringKey(params, ["new_text", "newText", "replacement"]);

  return {
    action: "prompt",
    tier: 2,
    toolName,
    accessMode: "write",
    targetPaths: [rawTarget],
    resolvedPaths: [candidateReal],
    noteProposal: {
      noteRelPath,
      docRelativePath: `notes/${noteRelPath}`,
      ...(proposedContent !== undefined ? { proposedContent } : {}),
      ...(oldText !== undefined && newText !== undefined ? { oldText, newText } : {})
    }
  };
}

/**
 * Classifies an ACP `session/request_permission` payload against Layer 2 Path Guard
 * and Layer 3 permission tiers (`0` auto-allow, `1` prompt/session-approve, `2` always prompt).
 */
export function classifyPermissionRequest(
  params: Record<string, unknown> | undefined,
  scope: SessionPathScope
): PermissionClassification {
  const toolCall = isRecord(params?.toolCall) ? params.toolCall : params;
  const rawInput = isRecord(toolCall?.rawInput)
    ? toolCall.rawInput
    : isRecord(params?.rawInput)
      ? params.rawInput
      : isRecord(params?.input)
        ? params.input
        : undefined;

  const toolName = normalizeToolName(toolCall, params);
  const lowerName = toolName.toLowerCase();
  const kind = typeof toolCall?.kind === "string" ? toolCall.kind.toLowerCase() : "";
  const title =
    typeof toolCall?.title === "string"
      ? toolCall.title
      : typeof params?.title === "string"
        ? params.title
        : "";

  // Antigravity's run_command sends `CommandLine` (the title is the command line too).
  const commandCandidate =
    typeof rawInput?.command === "string"
      ? rawInput.command
      : typeof rawInput?.CommandLine === "string"
        ? rawInput.CommandLine
        : typeof rawInput?.cmd === "string"
          ? rawInput.cmd
        : typeof toolCall?.command === "string"
          ? toolCall.command
          : typeof params?.command === "string"
            ? params.command
            : undefined;
  const command = commandCandidate?.trim() || undefined;

  const primaryPaths = new Set<string>();
  const readOnlySourcePaths = new Set<string>();

  collectLocationStrings(toolCall?.locations, primaryPaths);
  collectInputPaths(rawInput, PATH_INPUT_KEYS, primaryPaths);
  collectInputPaths(params, PATH_INPUT_KEYS, primaryPaths);
  collectInputPathArrays(rawInput, primaryPaths);
  collectInputPathArrays(params, primaryPaths);

  const isMoveOp = kind === "move" || /\b(move|rename)\b/i.test(lowerName);
  collectInputPaths(rawInput, READ_INPUT_KEYS, isMoveOp ? primaryPaths : readOnlySourcePaths);
  collectInputPaths(params, READ_INPUT_KEYS, isMoveOp ? primaryPaths : readOnlySourcePaths);

  if (command) {
    for (const cmdPath of extractCommandWorkspacePaths(stripDataHeredocs(command))) {
      primaryPaths.add(cmdPath);
    }
  }

  let tier: ApprovalTier = 1;
  let accessMode: PathAccessMode = "write";

  const explicitDeleteTool =
    kind === "delete" ||
    DELETE_OR_MOVE_TOOL_NAMES.has(lowerName) ||
    /(delete|remove|unlink|rmdir)/i.test(lowerName);
  const explicitWriteTool =
    isMoveOp ||
    kind === "edit" ||
    WRITE_TOOL_NAMES.has(lowerName) ||
    /^(write|edit|patch|create|update|replace|multi_replace|apply_diff)/i.test(lowerName);
  const isShellTool =
    kind === "execute" || SHELL_TOOL_NAMES.has(lowerName) || Boolean(command);
  const explicitReadTool =
    !explicitDeleteTool &&
    !explicitWriteTool &&
    !isShellTool &&
    (kind === "read" ||
      kind === "search" ||
      kind === "think" ||
      kind === "fetch" ||
      READ_ONLY_TOOL_NAMES.has(lowerName) ||
      /^(read|view|list|grep|find|search|glob|ls|cat)/i.test(lowerName));

  // A title naming the notes library marks a note edit (tier 2), but not a read of it: `ls` or `cat`
  // on notes is how a read-only session looks up your documents.
  const readsOnly =
    explicitReadTool || (isShellTool && Boolean(command) && !isMutatingShellCommand(command ?? ""));
  const touchesNotes = /uploaded_documents\/notes/i.test(title) && !readsOnly;
  if (explicitDeleteTool || (command && isTier2Command(command)) || touchesNotes) {
    tier = 2;
    accessMode = "write";
  } else if (explicitReadTool) {
    tier = 0;
    accessMode = "read";
  } else if (isShellTool && command && (isReadOnlyGitCommand(command) || isReadOnlyRelayCtlCommand(command))) {
    tier = 0;
    accessMode = "read";
  } else if (explicitWriteTool) {
    tier = 1;
    accessMode = "write";
  } else if (isShellTool) {
    tier = 1;
    accessMode =
      scope.repoName === null && (!command || !isMutatingShellCommand(command))
        ? "read"
        : "write";
  }

  const allTargets = [...primaryPaths];
  const resolvedPaths: string[] = [];

  if (!explicitDeleteTool && !isShellTool && explicitWriteTool) {
    const noteProposalResult = classifyUploadedNoteWriteProposal(
      primaryPaths,
      rawInput,
      params,
      scope,
      toolName
    );
    if (noteProposalResult) {
      return noteProposalResult;
    }
  }

  try {
    if (
      accessMode === "write" &&
      scope.repoName === null &&
      !allPathsInSessionOutputs(primaryPaths, scope)
    ) {
      throw new PathGuardError(
        scope.sessionOutputsDir
          ? `Write operations are not permitted in read-only context sessions (except under ${CONTAINER_OUTPUTS_PREFIX}/)`
          : "Write operations are not permitted in read-only context sessions"
      );
    }
    if (command) {
      assertCommandParentPathsWithinScope(command, accessMode, scope);
    }
    for (const rawTarget of primaryPaths) {
      try {
        resolvedPaths.push(assertPathWithinScope(rawTarget, accessMode, scope));
      } catch (error) {
        // A shell command counts as a write, but attached context, uploads and other attached
        // repos are mounted read-only in the sandbox: a write there fails anyway, so let the
        // command through when the path is in the session's read scope (`ls`, `grep`, `cat`).
        if (!(isShellTool && accessMode === "write" && isInReadOnlyMount(rawTarget, scope))) {
          throw error;
        }
        resolvedPaths.push(assertPathWithinScope(rawTarget, "read", scope));
      }
    }
    for (const sourceTarget of readOnlySourcePaths) {
      resolvedPaths.push(assertPathWithinScope(sourceTarget, "read", scope));
      allTargets.push(sourceTarget);
    }
  } catch (error) {
    return {
      action: "auto_deny",
      tier,
      toolName,
      accessMode,
      targetPaths: allTargets,
      resolvedPaths: [],
      command,
      denyReason: error instanceof Error ? error.message : String(error)
    };
  }

  return {
    action: tier === 0 ? "allow" : "prompt",
    tier,
    toolName,
    accessMode,
    targetPaths: allTargets,
    resolvedPaths,
    command
  };
}
