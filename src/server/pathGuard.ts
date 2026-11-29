import fs from "node:fs";
import path from "node:path";
import type { ApprovalTier, AttachedResource } from "../shared/chat.js";
import { assertValidRepoName } from "./repos.js";
import {
  resolveAttachedResource,
  ResourcePathError,
  type WorkspaceRoots
} from "./resources.js";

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
}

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
}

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

function isSameOrWithin(allowed: AllowedTarget, candidateRealPath: string): boolean {
  const relative = path.relative(allowed.realPath, candidateRealPath);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    return false;
  }
  if (allowed.kind === "file") {
    return relative === "";
  }
  return !hasHiddenRelativeSegment(relative);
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
  }
): string {
  const cleaned = rawPath.startsWith("file://") ? rawPath.slice("file://".length) : rawPath;
  assertCleanPathString(cleaned);

  if (cleaned.startsWith("/")) {
    const posixNormalized = path.posix.normalize(cleaned);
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

  if (mode === "write") {
    if (scope.repoName === null) {
      throw new PathGuardError("Write operations are not permitted in read-only sessions");
    }
    const activeRepoReal = resolveActiveRepoRealPath(scope);
    if (!isSameOrWithin({ kind: "directory", realPath: activeRepoReal }, candidateRealPath)) {
      throw new PathGuardError(`Write path escapes active repository "${scope.repoName}": "${rawPath}"`);
    }
    return candidateRealPath;
  }

  const allowedTargets: AllowedTarget[] = [];
  if (scope.repoName !== null) {
    allowedTargets.push({
      kind: "directory",
      realPath: resolveActiveRepoRealPath(scope)
    });
  }
  for (const resource of scope.attachedResources) {
    try {
      const resolved = resolveAttachedResource(scope.roots, resource);
      allowedTargets.push({
        kind: resolved.resource.kind ?? "directory",
        realPath: resolved.hostPath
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

function isMutatingShellCommand(command: string): boolean {
  return /(^|[;&|\s])(touch|mkdir|tee|cp|mv|chmod|chown|truncate|sed\s+-i|perl\s+-i)\s|[>]{1,2}/i.test(
    command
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

function extractCommandWorkspacePaths(command: string): string[] {
  const matches: string[] = [];
  const tokenRegex = /(?:^|[\s"'=])((?:\/workspace\/[^\s"'`;|&<>]+)|(?:\.\.\/[^\s"'`;|&<>]*)|\.\.(?=$|[\s"'`;|&<>]))/g;
  let match: RegExpExecArray | null = tokenRegex.exec(command);
  while (match !== null) {
    const token = match[1];
    if (token) {
      matches.push(token);
    }
    match = tokenRegex.exec(command);
  }
  return matches;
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

  const commandCandidate =
    typeof rawInput?.command === "string"
      ? rawInput.command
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
    for (const cmdPath of extractCommandWorkspacePaths(command)) {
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

  if (explicitDeleteTool || (command && isTier2Command(command)) || /uploaded_documents\/notes/i.test(title)) {
    tier = 2;
    accessMode = "write";
  } else if (explicitReadTool) {
    tier = 0;
    accessMode = "read";
  } else if (isShellTool && command && isReadOnlyGitCommand(command)) {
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
    if (accessMode === "write" && scope.repoName === null) {
      throw new PathGuardError("Write operations are not permitted in read-only context sessions");
    }
    if (command && /\.\.(?:\/|\s|$)/.test(command)) {
      throw new PathGuardError(`Parent directory traversal is not permitted in command: "${command}"`);
    }
    for (const rawTarget of primaryPaths) {
      resolvedPaths.push(assertPathWithinScope(rawTarget, accessMode, scope));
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
