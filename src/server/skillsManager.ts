import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type {
  ExternalSkillRecord,
  InstallGitHubSkillsResponse,
  PreviewGitHubSkillsResponse,
  SkillPreviewItem,
  SkillPreviewStatus,
  SkillRecord,
  SkillSourceType,
  SyncSkillsResponse
} from "../shared/chat.js";
import { computeLineUnifiedDiff } from "./notes.js";
import { discoverSkills, extractSkillDescription, extractSkillName } from "./skills.js";

const execFileAsync = promisify(execFile);

export const SKILLS_MANIFEST_FILENAME = ".relay-skills.json";
export const SKILLS_DISABLED_DIRNAME = ".disabled";
export const SKILLS_PROVIDERS_DIRNAME = ".providers";
export const MAX_SKILL_BYTES = 10 * 1024 * 1024;
export const MAX_TOTAL_SKILLS_BYTES = 100 * 1024 * 1024;

const REPO_SLUG_REGEX = /^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/;
const GIT_REF_REGEX = /^[a-zA-Z0-9._/-]{1,128}$/;
const SKILL_NAME_REGEX = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const PROVIDER_ID_REGEX = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export type SkillsManagerErrorCode =
  | "skills_unconfigured"
  | "bad_request"
  | "not_found"
  | "quota_exceeded"
  | "git_clone_failed";

export class SkillsManagerError extends Error {
  readonly code: SkillsManagerErrorCode;
  readonly status: 400 | 404 | 413 | 422 | 502;

  constructor(
    code: SkillsManagerErrorCode,
    message: string,
    status: 400 | 404 | 413 | 422 | 502 = 400
  ) {
    super(message);
    this.name = "SkillsManagerError";
    this.code = code;
    this.status = status;
  }
}

export interface InstalledSkillMeta {
  name: string;
  sourceType: SkillSourceType;
  sourceRepo?: string;
  ref?: string;
  commitSha?: string;
  installedAt: string;
  updatedAt: string;
  enabled: boolean;
  providers: string[];
}

export interface SkillsManifest {
  skills: Record<string, InstalledSkillMeta>;
}

export type GitCloneImpl = (options: {
  repoSlug: string;
  url: string;
  ref?: string;
  targetDir: string;
  authHeader?: string;
}) => Promise<string>;

function redactSecret(text: string, secret?: string): string {
  const trimmed = secret?.trim();
  if (!trimmed) {
    return text;
  }
  const encodedBasic = Buffer.from(`x-access-token:${trimmed}`, "utf8").toString("base64");
  return text
    .split(trimmed)
    .join("[REDACTED]")
    .split(encodedBasic)
    .join("[REDACTED]");
}

/**
 * Accepts either a full GitHub URL (`https://github.com/owner/repo`) or a slug (`owner/repo`)
 * and normalizes strictly to canonical `owner/repo`.
 */
export function normalizeGitHubRepoInput(raw: string): string {
  if (typeof raw !== "string") {
    throw new SkillsManagerError("bad_request", "GitHub repository or URL is required", 400);
  }
  const trimmed = raw.trim();
  if (!trimmed || /[\0\r\n\s?#]/.test(trimmed) || trimmed.includes("..")) {
    throw new SkillsManagerError("bad_request", "Invalid GitHub repository or URL", 400);
  }

  let candidate = trimmed;
  if (/^https?:\/\//i.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new SkillsManagerError("bad_request", "Invalid GitHub URL", 400);
    }
    if (
      (parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
      parsed.hostname.toLowerCase() !== "github.com" ||
      parsed.username ||
      parsed.password
    ) {
      throw new SkillsManagerError(
        "bad_request",
        "Only github.com repository URLs are supported",
        400
      );
    }
    candidate = parsed.pathname.replace(/^\/+/, "").replace(/\/+$/, "");
  } else if (trimmed.includes("://") || trimmed.startsWith("git@")) {
    throw new SkillsManagerError(
      "bad_request",
      "Use owner/repo or an https://github.com/owner/repo URL",
      400
    );
  }

  candidate = candidate.replace(/\/+$/, "").replace(/\.git$/i, "");
  if (!REPO_SLUG_REGEX.test(candidate)) {
    throw new SkillsManagerError(
      "bad_request",
      'Repository must match "owner/repo" or "https://github.com/owner/repo"',
      400
    );
  }

  const [owner, repo] = candidate.split("/");
  if (
    !owner ||
    !repo ||
    owner === "." ||
    repo === "." ||
    owner.startsWith("-") ||
    repo.startsWith("-")
  ) {
    throw new SkillsManagerError("bad_request", "Invalid GitHub repository owner or name", 400);
  }

  return `${owner}/${repo}`;
}

export function validateGitRef(rawRef?: string): string | undefined {
  if (rawRef === undefined) {
    return undefined;
  }
  const trimmed = rawRef.trim();
  if (!trimmed) {
    return undefined;
  }
  if (!GIT_REF_REGEX.test(trimmed) || trimmed.includes("..") || trimmed.startsWith("-")) {
    throw new SkillsManagerError("bad_request", `Invalid git ref "${rawRef}"`, 400);
  }
  return trimmed;
}

export function validateSkillName(name: string): string {
  const trimmed = name.trim();
  if (!SKILL_NAME_REGEX.test(trimmed) || trimmed.includes("..")) {
    throw new SkillsManagerError("bad_request", `Invalid skill name "${name}"`, 400);
  }
  return trimmed;
}

export function normalizeSkillProviders(rawProviders?: readonly string[]): string[] {
  if (!rawProviders || rawProviders.length === 0) {
    return ["*"];
  }
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const item of rawProviders) {
    if (typeof item !== "string") {
      throw new SkillsManagerError("bad_request", "Provider ID must be a string", 400);
    }
    const trimmed = item.trim();
    if (trimmed === "*") {
      return ["*"];
    }
    if (!PROVIDER_ID_REGEX.test(trimmed)) {
      throw new SkillsManagerError("bad_request", `Invalid provider ID "${item}"`, 400);
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      deduped.push(trimmed);
    }
  }
  return deduped.length > 0 ? deduped : ["*"];
}

function assertSkillsRootConfigured(skillsRoot: string | undefined): string {
  const trimmed = skillsRoot?.trim();
  if (!trimmed) {
    throw new SkillsManagerError(
      "skills_unconfigured",
      "SANDBOX_SKILLS_ROOT is not configured on the Relay server",
      422
    );
  }
  return path.resolve(trimmed);
}

export function readSkillsManifest(skillsRoot: string | undefined): SkillsManifest {
  const trimmed = skillsRoot?.trim();
  if (!trimmed) {
    return { skills: {} };
  }
  const manifestPath = path.join(path.resolve(trimmed), SKILLS_MANIFEST_FILENAME);
  if (!fs.existsSync(manifestPath)) {
    return { skills: {} };
  }
  try {
    const raw = fs.readFileSync(manifestPath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { skills: {} };
    }
    const rawSkills = (parsed as { skills?: unknown }).skills;
    if (!rawSkills || typeof rawSkills !== "object" || Array.isArray(rawSkills)) {
      return { skills: {} };
    }
    const sanitized: Record<string, InstalledSkillMeta> = {};
    for (const [key, val] of Object.entries(rawSkills)) {
      if (!val || typeof val !== "object" || Array.isArray(val)) {
        continue;
      }
      const entry = val as Partial<InstalledSkillMeta>;
      if (typeof entry.name !== "string" || !SKILL_NAME_REGEX.test(entry.name)) {
        continue;
      }
      const providers = Array.isArray(entry.providers)
        ? entry.providers.filter(
            (p): p is string => typeof p === "string" && (p === "*" || PROVIDER_ID_REGEX.test(p))
          )
        : ["*"];
      sanitized[key] = {
        name: entry.name,
        sourceType: entry.sourceType === "github" ? "github" : "local",
        ...(typeof entry.sourceRepo === "string" ? { sourceRepo: entry.sourceRepo } : {}),
        ...(typeof entry.ref === "string" ? { ref: entry.ref } : {}),
        ...(typeof entry.commitSha === "string" ? { commitSha: entry.commitSha } : {}),
        installedAt:
          typeof entry.installedAt === "string" ? entry.installedAt : new Date().toISOString(),
        updatedAt:
          typeof entry.updatedAt === "string" ? entry.updatedAt : new Date().toISOString(),
        enabled: entry.enabled !== false,
        providers: providers.length > 0 ? providers : ["*"]
      };
    }
    return { skills: sanitized };
  } catch {
    return { skills: {} };
  }
}

function writeSkillsManifest(skillsRoot: string, manifest: SkillsManifest): void {
  fs.mkdirSync(skillsRoot, { recursive: true });
  const manifestPath = path.join(skillsRoot, SKILLS_MANIFEST_FILENAME);
  const tempPath = path.join(
    skillsRoot,
    `${SKILLS_MANIFEST_FILENAME}.tmp.${process.pid}.${Date.now()}`
  );
  fs.writeFileSync(tempPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  fs.renameSync(tempPath, manifestPath);
}

function skillMatchesProvider(providers: readonly string[], providerId: string): boolean {
  return providers.includes("*") || providers.includes(providerId);
}

/**
 * Lists both enabled (`<skillsRoot>/<name>`) and disabled (`<skillsRoot>/.disabled/<name>`)
 * skills merged with `.relay-skills.json` provenance and provider scopes.
 */
export function listAllSkills(
  skillsRoot: string | undefined,
  options: { providerId?: string } = {}
): SkillRecord[] {
  const trimmed = skillsRoot?.trim();
  if (!trimmed || !fs.existsSync(trimmed)) {
    return [];
  }
  const resolvedRoot = path.resolve(trimmed);
  const manifest = readSkillsManifest(resolvedRoot);
  const activeSummaries = discoverSkills(resolvedRoot);
  const disabledSummaries = discoverSkills(path.join(resolvedRoot, SKILLS_DISABLED_DIRNAME));

  const byName = new Map<string, SkillRecord>();

  for (const item of activeSummaries) {
    const meta = manifest.skills[item.name];
    const providers = meta?.providers && meta.providers.length > 0 ? meta.providers : ["*"];
    byName.set(item.name, {
      name: item.name,
      ...(item.description ? { description: item.description } : {}),
      enabled: true,
      providers,
      sourceType: meta?.sourceType ?? "local",
      ...(meta?.sourceRepo ? { sourceRepo: meta.sourceRepo } : {}),
      ...(meta?.ref ? { ref: meta.ref } : {}),
      ...(meta?.commitSha ? { commitSha: meta.commitSha } : {}),
      ...(meta?.installedAt ? { installedAt: meta.installedAt } : {}),
      ...(meta?.updatedAt ? { updatedAt: meta.updatedAt } : {})
    });
  }

  for (const item of disabledSummaries) {
    if (byName.has(item.name)) {
      continue;
    }
    const meta = manifest.skills[item.name];
    const providers = meta?.providers && meta.providers.length > 0 ? meta.providers : ["*"];
    byName.set(item.name, {
      name: item.name,
      ...(item.description ? { description: item.description } : {}),
      enabled: false,
      providers,
      sourceType: meta?.sourceType ?? "local",
      ...(meta?.sourceRepo ? { sourceRepo: meta.sourceRepo } : {}),
      ...(meta?.ref ? { ref: meta.ref } : {}),
      ...(meta?.commitSha ? { commitSha: meta.commitSha } : {}),
      ...(meta?.installedAt ? { installedAt: meta.installedAt } : {}),
      ...(meta?.updatedAt ? { updatedAt: meta.updatedAt } : {})
    });
  }

  let results = Array.from(byName.values()).sort((a, b) => a.name.localeCompare(b.name));
  if (options.providerId?.trim()) {
    const targetProvider = options.providerId.trim();
    results = results.filter(
      (skill) => skill.enabled && skillMatchesProvider(skill.providers, targetProvider)
    );
  }
  return results;
}

function linkOrCopyFile(srcPath: string, destPath: string): void {
  try {
    fs.linkSync(srcPath, destPath);
  } catch {
    fs.copyFileSync(srcPath, destPath);
  }
}

function copyTreeHardlinkSafe(srcDir: string, destDir: string): void {
  fs.mkdirSync(destDir, { recursive: true });
  const entries = fs.readdirSync(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name.startsWith(".")) {
      continue;
    }
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    const lstat = fs.lstatSync(srcPath);
    if (lstat.isSymbolicLink()) {
      continue;
    }
    if (lstat.isDirectory()) {
      copyTreeHardlinkSafe(srcPath, destPath);
    } else if (lstat.isFile()) {
      linkOrCopyFile(srcPath, destPath);
    }
  }
}

function copyDirectoryValidated(
  srcDir: string,
  destDir: string,
  options: { skipGitDir?: boolean } = {}
): void {
  fs.mkdirSync(destDir, { recursive: true });
  const entries = fs.readdirSync(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    if (options.skipGitDir && entry.name === ".git") {
      continue;
    }
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    const lstat = fs.lstatSync(srcPath);
    if (lstat.isSymbolicLink()) {
      throw new SkillsManagerError(
        "bad_request",
        `Symbolic link "${entry.name}" is not allowed inside skill directories`,
        400
      );
    }
    if (lstat.isDirectory()) {
      copyDirectoryValidated(srcPath, destPath, options);
    } else if (lstat.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

function measureDirectoryBytes(
  dirPath: string,
  options: { skipGitDir?: boolean } = {}
): number {
  let total = 0;
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    if (options.skipGitDir && entry.name === ".git") {
      continue;
    }
    const fullPath = path.join(dirPath, entry.name);
    const lstat = fs.lstatSync(fullPath);
    if (lstat.isSymbolicLink()) {
      throw new SkillsManagerError(
        "bad_request",
        `Symbolic link "${entry.name}" is not allowed inside skill directories`,
        400
      );
    }
    if (lstat.isDirectory()) {
      total += measureDirectoryBytes(fullPath, options);
    } else if (lstat.isFile()) {
      total += lstat.size;
    }
  }
  return total;
}

function measureTotalSkillsBytes(skillsRoot: string): number {
  let total = 0;
  for (const base of [skillsRoot, path.join(skillsRoot, SKILLS_DISABLED_DIRNAME)]) {
    if (!fs.existsSync(base)) {
      continue;
    }
    const entries = fs.readdirSync(base, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith(".")) {
        continue;
      }
      const dir = path.join(base, entry.name);
      try {
        if (fs.statSync(dir).isDirectory()) {
          total += measureDirectoryBytes(dir);
        }
      } catch {
        // Ignore invalid entries
      }
    }
  }
  return total;
}

/**
 * Rebuilds `.providers/<providerId>` hardlinked views when any enabled skill is scoped to
 * specific providers rather than `["*"]`. Cleans up `.providers/` when all enabled skills
 * apply globally so standard direct `:ro` mounting works unchanged.
 */
export function reconcileProviderSkillViews(
  skillsRoot: string | undefined,
  knownProviderIds: readonly string[] = []
): void {
  const trimmed = skillsRoot?.trim();
  if (!trimmed || !fs.existsSync(trimmed)) {
    return;
  }
  const resolvedRoot = path.resolve(trimmed);
  const allSkills = listAllSkills(resolvedRoot);
  const enabledSkills = allSkills.filter((skill) => skill.enabled);
  const providersBaseDir = path.join(resolvedRoot, SKILLS_PROVIDERS_DIRNAME);

  const hasScopedSkill = enabledSkills.some((skill) => !skill.providers.includes("*"));
  if (!hasScopedSkill) {
    if (fs.existsSync(providersBaseDir)) {
      fs.rmSync(providersBaseDir, { recursive: true, force: true });
    }
    return;
  }

  const targetProviders = new Set<string>(knownProviderIds.filter((id) => PROVIDER_ID_REGEX.test(id)));
  for (const skill of enabledSkills) {
    for (const pid of skill.providers) {
      if (pid !== "*" && PROVIDER_ID_REGEX.test(pid)) {
        targetProviders.add(pid);
      }
    }
  }

  fs.mkdirSync(providersBaseDir, { recursive: true });
  const existingChildren = fs.readdirSync(providersBaseDir, { withFileTypes: true });
  for (const child of existingChildren) {
    if (!targetProviders.has(child.name)) {
      fs.rmSync(path.join(providersBaseDir, child.name), { recursive: true, force: true });
    }
  }

  for (const providerId of targetProviders) {
    const targetDir = path.join(providersBaseDir, providerId);
    const stagingDir = path.join(
      providersBaseDir,
      `.tmp-${providerId}-${process.pid}-${Date.now()}`
    );
    fs.rmSync(stagingDir, { recursive: true, force: true });
    fs.mkdirSync(stagingDir, { recursive: true });

    for (const skill of enabledSkills) {
      if (!skillMatchesProvider(skill.providers, providerId)) {
        continue;
      }
      const sourceSkillDir = path.join(resolvedRoot, skill.name);
      if (fs.existsSync(sourceSkillDir)) {
        copyTreeHardlinkSafe(sourceSkillDir, path.join(stagingDir, skill.name));
      }
    }

    fs.rmSync(targetDir, { recursive: true, force: true });
    fs.renameSync(stagingDir, targetDir);
  }
}

/**
 * Resolves the effective host skills directory to bind-mount `:ro` for `providerId`,
 * returning either `${skillsRoot}` (when all enabled skills target `"*"`) or
 * `${skillsRoot}/.providers/<providerId>` (when any enabled skill is provider-scoped).
 */
export function resolveProviderSkillsDir(
  skillsRoot: string | undefined,
  providerId: string,
  knownProviderIds: readonly string[] = []
): string | undefined {
  const trimmed = skillsRoot?.trim();
  if (!trimmed || !fs.existsSync(trimmed)) {
    return undefined;
  }
  const resolvedRoot = path.resolve(trimmed);
  try {
    if (!fs.statSync(resolvedRoot).isDirectory()) {
      return undefined;
    }
  } catch {
    return undefined;
  }

  const enabledSkills = listAllSkills(resolvedRoot).filter((skill) => skill.enabled);
  const hasScopedSkill = enabledSkills.some((skill) => !skill.providers.includes("*"));
  if (!hasScopedSkill) {
    return resolvedRoot;
  }

  const cleanProviderId = PROVIDER_ID_REGEX.test(providerId) ? providerId : "default";
  const allKnown = Array.from(new Set([...knownProviderIds, cleanProviderId]));
  reconcileProviderSkillViews(resolvedRoot, allKnown);
  const providerDir = path.join(resolvedRoot, SKILLS_PROVIDERS_DIRNAME, cleanProviderId);
  return fs.existsSync(providerDir) ? providerDir : resolvedRoot;
}

/**
 * Computes a deterministic fingerprint of active skills visible to `providerId` so warm
 * sandbox containers automatically recycle on next turn whenever skills change.
 */
export function computeSkillsFingerprint(
  skillsRoot: string | undefined,
  providerId: string
): string {
  const trimmed = skillsRoot?.trim();
  if (!trimmed || !fs.existsSync(trimmed)) {
    return "none";
  }
  const resolvedRoot = path.resolve(trimmed);
  const matching = listAllSkills(resolvedRoot, { providerId });
  const hash = createHash("sha256");
  hash.update(providerId);
  for (const skill of matching) {
    const skillMdPath = path.join(resolvedRoot, skill.name, "SKILL.md");
    let mtime = 0;
    let size = 0;
    try {
      const stat = fs.statSync(skillMdPath);
      mtime = stat.mtimeMs;
      size = stat.size;
    } catch {
      // Ignore stat error
    }
    hash.update(
      `|${skill.name}:${skill.commitSha ?? ""}:${skill.updatedAt ?? ""}:${skill.providers.join(",")}:${mtime}:${size}`
    );
  }
  return hash.digest("hex").slice(0, 16);
}

async function defaultGitCloneImpl(options: {
  repoSlug: string;
  url: string;
  ref?: string;
  targetDir: string;
  authHeader?: string;
}): Promise<string> {
  const cloneArgs: string[] = [];
  if (options.authHeader) {
    cloneArgs.push("-c", `http.extraHeader=Authorization: Basic ${options.authHeader}`);
  }
  cloneArgs.push("clone", "--depth", "1", "--single-branch");
  if (options.ref) {
    cloneArgs.push("--branch", options.ref);
  }
  cloneArgs.push(options.url, options.targetDir);

  await execFileAsync("git", cloneArgs, {
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    timeout: 60_000,
    maxBuffer: 2 * 1024 * 1024
  });

  const { stdout } = await execFileAsync("git", ["-C", options.targetDir, "rev-parse", "HEAD"], {
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    timeout: 15_000,
    maxBuffer: 256 * 1024
  });
  return stdout.trim() || "unknown";
}

async function cloneGitHubRepository(options: {
  repoSlug: string;
  ref?: string;
  githubPat?: string;
  gitCloneImpl?: GitCloneImpl;
}): Promise<{ cloneDir: string; commitSha: string }> {
  const cloneImpl = options.gitCloneImpl ?? defaultGitCloneImpl;
  const url = `https://github.com/${options.repoSlug}.git`;
  const tempParent = fs.mkdtempSync(path.join(os.tmpdir(), "relay-skill-clone-"));
  const targetDir = path.join(tempParent, "repo");

  const runClone = async (authHeader?: string): Promise<string> => {
    fs.rmSync(targetDir, { recursive: true, force: true });
    return await cloneImpl({
      repoSlug: options.repoSlug,
      url,
      ...(options.ref ? { ref: options.ref } : {}),
      targetDir,
      ...(authHeader ? { authHeader } : {})
    });
  };

  try {
    const commitSha = await runClone();
    return { cloneDir: targetDir, commitSha };
  } catch (unauthErr) {
    const pat = options.githubPat?.trim();
    if (!pat) {
      fs.rmSync(tempParent, { recursive: true, force: true });
      const rawMsg = unauthErr instanceof Error ? unauthErr.message : String(unauthErr);
      throw new SkillsManagerError(
        "git_clone_failed",
        `Failed to clone ${options.repoSlug}: ${redactSecret(rawMsg, options.githubPat)}`,
        502
      );
    }

    try {
      const encoded = Buffer.from(`x-access-token:${pat}`, "utf8").toString("base64");
      const commitSha = await runClone(encoded);
      return { cloneDir: targetDir, commitSha };
    } catch (authErr) {
      fs.rmSync(tempParent, { recursive: true, force: true });
      const rawMsg = authErr instanceof Error ? authErr.message : String(authErr);
      throw new SkillsManagerError(
        "git_clone_failed",
        `Failed to clone ${options.repoSlug}: ${redactSecret(rawMsg, pat)}`,
        502
      );
    }
  }
}

const MAX_DISCOVERY_DEPTH = 6;
const MAX_DISCOVERY_DIRS = 500;
const IGNORED_DISCOVERY_DIRS = new Set([
  ".git",
  ".github",
  ".vscode",
  ".idea",
  ".changeset",
  ".next",
  ".turbo",
  "node_modules",
  "dist",
  "build",
  "coverage",
  "vendor",
  "__pycache__"
]);
const ALLOWED_HIDDEN_SKILL_CONTAINERS = new Set([".agents", ".claude", ".gemini", ".cursor"]);

interface DiscoveredCloneSkill {
  name: string;
  description?: string;
  sourceDir: string;
  sizeBytes: number;
  skipGitDir?: boolean;
}

function resolveValidSkillName(content: string, fallbackDirName?: string): string | null {
  const fromFrontmatter = extractSkillName(content)?.toLowerCase();
  if (fromFrontmatter && SKILL_NAME_REGEX.test(fromFrontmatter)) {
    return fromFrontmatter;
  }
  if (fallbackDirName) {
    if (SKILL_NAME_REGEX.test(fallbackDirName)) {
      return fallbackDirName;
    }
    const lower = fallbackDirName.toLowerCase();
    if (SKILL_NAME_REGEX.test(lower)) {
      return lower;
    }
  }
  return null;
}

function isWithinRootReal(rootReal: string, candidateReal: string): boolean {
  const rel = path.relative(rootReal, candidateReal);
  return Boolean(rel && rel !== "." && !rel.startsWith("..") && !path.isAbsolute(rel));
}

function discoverClonedSkills(
  cloneDir: string,
  options: { fallbackRootName?: string } = {}
): DiscoveredCloneSkill[] {
  const realCloneDir = fs.realpathSync(cloneDir);
  const byName = new Map<string, DiscoveredCloneSkill>();

  const queue: Array<{ dir: string; entryName: string; depth: number }> = [
    { dir: realCloneDir, entryName: "", depth: 0 }
  ];
  let visitedDirs = 0;

  while (queue.length > 0 && visitedDirs < MAX_DISCOVERY_DIRS) {
    const current = queue.shift()!;
    visitedDirs += 1;

    if (current.depth >= 1) {
      const skillFile = path.join(current.dir, "SKILL.md");
      if (fs.existsSync(skillFile)) {
        try {
          const fileLstat = fs.lstatSync(skillFile);
          if (!fileLstat.isSymbolicLink() && fileLstat.isFile()) {
            const content = fs.readFileSync(skillFile, "utf8");
            const skillName = resolveValidSkillName(content, current.entryName);
            if (skillName) {
              const sizeBytes = measureDirectoryBytes(current.dir);
              if (sizeBytes > MAX_SKILL_BYTES) {
                throw new SkillsManagerError(
                  "quota_exceeded",
                  `Skill "${skillName}" exceeds max size (${MAX_SKILL_BYTES} bytes)`,
                  413
                );
              }
              if (!byName.has(skillName)) {
                const description = extractSkillDescription(content);
                byName.set(skillName, {
                  name: skillName,
                  ...(description ? { description } : {}),
                  sourceDir: current.dir,
                  sizeBytes
                });
              }
              // Treat a matched skill directory as a leaf so nested examples/references don't duplicate.
              continue;
            }
          }
        } catch (error) {
          if (error instanceof SkillsManagerError) {
            throw error;
          }
          // Skip unreadable SKILL.md entries
        }
      }
    }

    if (current.depth >= MAX_DISCOVERY_DEPTH) {
      continue;
    }

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }

    // Sort non-hidden entries before allowed hidden containers, then alphabetically.
    entries.sort((a, b) => {
      const aHidden = a.name.startsWith(".") ? 1 : 0;
      const bHidden = b.name.startsWith(".") ? 1 : 0;
      if (aHidden !== bHidden) {
        return aHidden - bHidden;
      }
      return a.name.localeCompare(b.name);
    });

    for (const entry of entries) {
      if (IGNORED_DISCOVERY_DIRS.has(entry.name)) {
        continue;
      }
      if (entry.name.startsWith(".") && !ALLOWED_HIDDEN_SKILL_CONTAINERS.has(entry.name)) {
        continue;
      }

      const childPath = path.join(current.dir, entry.name);
      try {
        const lstat = fs.lstatSync(childPath);
        if (lstat.isSymbolicLink() || !lstat.isDirectory()) {
          continue;
        }
        const realChild = fs.realpathSync(childPath);
        if (!isWithinRootReal(realCloneDir, realChild)) {
          continue;
        }
        queue.push({
          dir: realChild,
          entryName: entry.name,
          depth: current.depth + 1
        });
      } catch {
        // Skip unreadable entries
      }
    }
  }

  // Root single-skill repo fallback when no nested skill directories were discovered.
  if (byName.size === 0) {
    const rootSkillFile = path.join(realCloneDir, "SKILL.md");
    if (fs.existsSync(rootSkillFile)) {
      try {
        const fileLstat = fs.lstatSync(rootSkillFile);
        if (!fileLstat.isSymbolicLink() && fileLstat.isFile()) {
          const content = fs.readFileSync(rootSkillFile, "utf8");
          const skillName = resolveValidSkillName(content, options.fallbackRootName);
          if (skillName) {
            const sizeBytes = measureDirectoryBytes(realCloneDir, { skipGitDir: true });
            if (sizeBytes > MAX_SKILL_BYTES) {
              throw new SkillsManagerError(
                "quota_exceeded",
                `Skill "${skillName}" exceeds max size (${MAX_SKILL_BYTES} bytes)`,
                413
              );
            }
            const description = extractSkillDescription(content);
            byName.set(skillName, {
              name: skillName,
              ...(description ? { description } : {}),
              sourceDir: realCloneDir,
              sizeBytes,
              skipGitDir: true
            });
          }
        }
      } catch (error) {
        if (error instanceof SkillsManagerError) {
          throw error;
        }
      }
    }
  }

  return Array.from(byName.values()).sort((a, b) => a.name.localeCompare(b.name));
}

function installSingleSkillDir(
  skillsRoot: string,
  name: string,
  sourceDir: string,
  targetEnabled: boolean,
  options: { skipGitDir?: boolean } = {}
): void {
  const activeDir = path.join(skillsRoot, name);
  const disabledBase = path.join(skillsRoot, SKILLS_DISABLED_DIRNAME);
  const disabledDir = path.join(disabledBase, name);
  const targetDir = targetEnabled ? activeDir : disabledDir;
  const otherDir = targetEnabled ? disabledDir : activeDir;

  fs.mkdirSync(path.dirname(targetDir), { recursive: true });
  const stagingDir = path.join(
    skillsRoot,
    `.tmp-install-${name}-${process.pid}-${Date.now()}`
  );
  fs.rmSync(stagingDir, { recursive: true, force: true });
  try {
    copyDirectoryValidated(sourceDir, stagingDir, options);
    fs.rmSync(targetDir, { recursive: true, force: true });
    fs.renameSync(stagingDir, targetDir);
    if (fs.existsSync(otherDir)) {
      fs.rmSync(otherDir, { recursive: true, force: true });
    }
  } catch (error) {
    fs.rmSync(stagingDir, { recursive: true, force: true });
    throw error;
  }
}

export async function previewSkillsFromGitHub(options: {
  skillsRoot: string | undefined;
  repo: string;
  ref?: string;
  githubPat?: string;
  gitCloneImpl?: GitCloneImpl;
}): Promise<PreviewGitHubSkillsResponse> {
  const repoSlug = normalizeGitHubRepoInput(options.repo);
  const cleanRef = validateGitRef(options.ref);
  const { cloneDir, commitSha } = await cloneGitHubRepository({
    repoSlug,
    ref: cleanRef,
    githubPat: options.githubPat,
    gitCloneImpl: options.gitCloneImpl
  });
  const tempRoot = path.dirname(cloneDir);

  try {
    const discovered = discoverClonedSkills(cloneDir, {
      fallbackRootName: repoSlug.split("/")[1]
    });
    const existing = new Map(
      listAllSkills(options.skillsRoot).map((item) => [item.name, item])
    );

    const availableSkills: SkillPreviewItem[] = discovered.map((item) => {
      const current = existing.get(item.name);
      let status: SkillPreviewStatus = "new";
      let existingSource: string | undefined;
      if (current) {
        if (current.sourceType === "github" && current.sourceRepo === repoSlug) {
          status = "update";
          existingSource = current.sourceRepo;
        } else {
          status = "conflict";
          existingSource = current.sourceRepo ?? "local";
        }
      }
      return {
        name: item.name,
        ...(item.description ? { description: item.description } : {}),
        status,
        ...(existingSource ? { existingSource } : {})
      };
    });

    return {
      repo: repoSlug,
      ref: cleanRef ?? null,
      commitSha,
      availableSkills
    };
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

export async function installSkillsFromGitHub(options: {
  skillsRoot: string | undefined;
  repo: string;
  ref?: string;
  skillNames?: readonly string[];
  providers?: readonly string[];
  knownProviderIds?: readonly string[];
  githubPat?: string;
  gitCloneImpl?: GitCloneImpl;
}): Promise<InstallGitHubSkillsResponse> {
  const skillsRoot = assertSkillsRootConfigured(options.skillsRoot);
  const repoSlug = normalizeGitHubRepoInput(options.repo);
  const cleanRef = validateGitRef(options.ref);
  const providers = normalizeSkillProviders(options.providers);
  const requestedNames = options.skillNames
    ? Array.from(new Set(options.skillNames.map((n) => validateSkillName(n))))
    : undefined;

  if (requestedNames && requestedNames.length === 0) {
    throw new SkillsManagerError("bad_request", "Select at least one skill to install", 400);
  }

  const { cloneDir, commitSha } = await cloneGitHubRepository({
    repoSlug,
    ref: cleanRef,
    githubPat: options.githubPat,
    gitCloneImpl: options.gitCloneImpl
  });
  const tempRoot = path.dirname(cloneDir);

  try {
    const discovered = discoverClonedSkills(cloneDir, {
      fallbackRootName: repoSlug.split("/")[1]
    });
    if (discovered.length === 0) {
      throw new SkillsManagerError(
        "not_found",
        `No valid <skill>/SKILL.md entries found in ${repoSlug}`,
        404
      );
    }

    const byName = new Map(discovered.map((item) => [item.name, item]));
    const toInstall = requestedNames
      ? requestedNames.map((name) => {
          const match = byName.get(name);
          if (!match) {
            throw new SkillsManagerError(
              "not_found",
              `Skill "${name}" was not found in ${repoSlug}`,
              404
            );
          }
          return match;
        })
      : discovered;

    fs.mkdirSync(skillsRoot, { recursive: true });
    const currentBytes = measureTotalSkillsBytes(skillsRoot);
    let addedBytes = 0;
    for (const item of toInstall) {
      addedBytes += item.sizeBytes;
    }
    if (currentBytes + addedBytes > MAX_TOTAL_SKILLS_BYTES) {
      throw new SkillsManagerError(
        "quota_exceeded",
        `Installing selected skills exceeds total workspace skills quota (${MAX_TOTAL_SKILLS_BYTES} bytes)`,
        413
      );
    }

    const manifest = readSkillsManifest(skillsRoot);
    const now = new Date().toISOString();

    for (const item of toInstall) {
      installSingleSkillDir(skillsRoot, item.name, item.sourceDir, true, {
        skipGitDir: item.skipGitDir
      });
      const prior = manifest.skills[item.name];
      manifest.skills[item.name] = {
        name: item.name,
        sourceType: "github",
        sourceRepo: repoSlug,
        ...(cleanRef ? { ref: cleanRef } : {}),
        commitSha,
        installedAt: prior?.installedAt ?? now,
        updatedAt: now,
        enabled: true,
        providers
      };
    }

    writeSkillsManifest(skillsRoot, manifest);
    reconcileProviderSkillViews(skillsRoot, options.knownProviderIds ?? []);

    const allAfter = listAllSkills(skillsRoot);
    const installedNames = new Set(toInstall.map((item) => item.name));
    return {
      installed: allAfter.filter((item) => installedNames.has(item.name)),
      commitSha,
      recycledCount: 0
    };
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

export async function syncSkillsFromSource(options: {
  skillsRoot: string | undefined;
  repo: string;
  ref?: string;
  knownProviderIds?: readonly string[];
  githubPat?: string;
  gitCloneImpl?: GitCloneImpl;
}): Promise<SyncSkillsResponse> {
  const skillsRoot = assertSkillsRootConfigured(options.skillsRoot);
  const repoSlug = normalizeGitHubRepoInput(options.repo);
  const cleanRef = validateGitRef(options.ref);
  const manifest = readSkillsManifest(skillsRoot);

  const trackedForRepo = Object.values(manifest.skills).filter(
    (meta) => meta.sourceType === "github" && meta.sourceRepo === repoSlug
  );
  if (trackedForRepo.length === 0) {
    throw new SkillsManagerError(
      "not_found",
      `No installed skills are tracked from ${repoSlug}`,
      404
    );
  }

  const effectiveRef = cleanRef ?? trackedForRepo.find((item) => item.ref)?.ref;
  const { cloneDir, commitSha } = await cloneGitHubRepository({
    repoSlug,
    ref: effectiveRef,
    githubPat: options.githubPat,
    gitCloneImpl: options.gitCloneImpl
  });
  const tempRoot = path.dirname(cloneDir);

  try {
    const discovered = discoverClonedSkills(cloneDir, {
      fallbackRootName: repoSlug.split("/")[1]
    });
    const byName = new Map(discovered.map((item) => [item.name, item]));
    const now = new Date().toISOString();
    const updatedNames = new Set<string>();

    for (const tracked of trackedForRepo) {
      const upstream = byName.get(tracked.name);
      if (!upstream) {
        continue;
      }
      installSingleSkillDir(skillsRoot, tracked.name, upstream.sourceDir, tracked.enabled, {
        skipGitDir: upstream.skipGitDir
      });
      manifest.skills[tracked.name] = {
        ...tracked,
        ...(effectiveRef ? { ref: effectiveRef } : {}),
        commitSha,
        updatedAt: now
      };
      updatedNames.add(tracked.name);
    }

    writeSkillsManifest(skillsRoot, manifest);
    reconcileProviderSkillViews(skillsRoot, options.knownProviderIds ?? []);

    const allAfter = listAllSkills(skillsRoot);
    return {
      repo: repoSlug,
      updated: allAfter.filter((item) => updatedNames.has(item.name)),
      commitSha,
      recycledCount: 0
    };
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

export function updateSkillSettings(options: {
  skillsRoot: string | undefined;
  name: string;
  enabled?: boolean;
  providers?: readonly string[];
  knownProviderIds?: readonly string[];
}): SkillRecord {
  const skillsRoot = assertSkillsRootConfigured(options.skillsRoot);
  const cleanName = validateSkillName(options.name);
  const allSkills = listAllSkills(skillsRoot);
  const existing = allSkills.find((item) => item.name === cleanName);
  if (!existing) {
    throw new SkillsManagerError("not_found", `Skill "${cleanName}" is not installed`, 404);
  }

  const nextEnabled = options.enabled !== undefined ? Boolean(options.enabled) : existing.enabled;
  const nextProviders =
    options.providers !== undefined ? normalizeSkillProviders(options.providers) : existing.providers;

  const activeDir = path.join(skillsRoot, cleanName);
  const disabledBase = path.join(skillsRoot, SKILLS_DISABLED_DIRNAME);
  const disabledDir = path.join(disabledBase, cleanName);

  if (nextEnabled && !fs.existsSync(activeDir) && fs.existsSync(disabledDir)) {
    fs.renameSync(disabledDir, activeDir);
  } else if (!nextEnabled && fs.existsSync(activeDir)) {
    fs.mkdirSync(disabledBase, { recursive: true });
    fs.rmSync(disabledDir, { recursive: true, force: true });
    fs.renameSync(activeDir, disabledDir);
  }

  const manifest = readSkillsManifest(skillsRoot);
  const now = new Date().toISOString();
  const prevMeta = manifest.skills[cleanName];
  manifest.skills[cleanName] = {
    name: cleanName,
    sourceType: prevMeta?.sourceType ?? existing.sourceType,
    ...(prevMeta?.sourceRepo ? { sourceRepo: prevMeta.sourceRepo } : {}),
    ...(prevMeta?.ref ? { ref: prevMeta.ref } : {}),
    ...(prevMeta?.commitSha ? { commitSha: prevMeta.commitSha } : {}),
    installedAt: prevMeta?.installedAt ?? now,
    updatedAt: now,
    enabled: nextEnabled,
    providers: nextProviders
  };
  writeSkillsManifest(skillsRoot, manifest);
  reconcileProviderSkillViews(skillsRoot, options.knownProviderIds ?? []);

  const refreshed = listAllSkills(skillsRoot).find((item) => item.name === cleanName);
  if (!refreshed) {
    throw new SkillsManagerError("not_found", `Skill "${cleanName}" missing after update`, 404);
  }
  return refreshed;
}

export function removeSkill(options: {
  skillsRoot: string | undefined;
  name: string;
  knownProviderIds?: readonly string[];
}): boolean {
  const skillsRoot = assertSkillsRootConfigured(options.skillsRoot);
  const cleanName = validateSkillName(options.name);
  const activeDir = path.join(skillsRoot, cleanName);
  const disabledDir = path.join(skillsRoot, SKILLS_DISABLED_DIRNAME, cleanName);
  const manifest = readSkillsManifest(skillsRoot);

  const existed =
    fs.existsSync(activeDir) ||
    fs.existsSync(disabledDir) ||
    Boolean(manifest.skills[cleanName]);

  if (!existed) {
    throw new SkillsManagerError("not_found", `Skill "${cleanName}" is not installed`, 404);
  }

  fs.rmSync(activeDir, { recursive: true, force: true });
  fs.rmSync(disabledDir, { recursive: true, force: true });
  delete manifest.skills[cleanName];
  writeSkillsManifest(skillsRoot, manifest);
  reconcileProviderSkillViews(skillsRoot, options.knownProviderIds ?? []);
  return true;
}

interface ExternalSkillCandidateRoot {
  sourceId: string;
  sourceLabel: string;
  dirPath: string;
}

interface DiscoveredExternalSkillEntry extends ExternalSkillRecord {
  skillDir: string;
}

function buildExternalSkillRoots(options: {
  skillsRoot?: string;
  agyConfigDir?: string;
  extraSkillRoots?: readonly string[];
}): ExternalSkillCandidateRoot[] {
  let workspaceReal: string | null = null;
  if (options.skillsRoot?.trim()) {
    try {
      workspaceReal = fs.realpathSync(path.resolve(options.skillsRoot.trim()));
    } catch {
      workspaceReal = path.resolve(options.skillsRoot.trim());
    }
  }

  const roots: ExternalSkillCandidateRoot[] = [];
  const seenRealPaths = new Set<string>();

  const tryAddRoot = (sourceId: string, sourceLabel: string, candidatePath: string) => {
    const trimmed = candidatePath.trim();
    if (!trimmed || !fs.existsSync(trimmed)) {
      return;
    }
    let realDir: string;
    try {
      realDir = fs.realpathSync(trimmed);
      if (!fs.statSync(realDir).isDirectory()) {
        return;
      }
    } catch {
      return;
    }
    if (workspaceReal && realDir === workspaceReal) {
      return;
    }
    if (seenRealPaths.has(realDir)) {
      return;
    }
    seenRealPaths.add(realDir);
    roots.push({ sourceId, sourceLabel, dirPath: realDir });
  };

  const agyDir = options.agyConfigDir?.trim();
  if (agyDir) {
    for (const sub of ["config/skills", "skills", "antigravity/skills"]) {
      tryAddRoot(`provider:agy/${sub}`, "Provider Volume (agy)", path.join(agyDir, sub));
    }
  }

  for (let idx = 0; idx < (options.extraSkillRoots?.length ?? 0); idx += 1) {
    const rawDir = options.extraSkillRoots![idx]!;
    const labelBase = path.basename(path.resolve(rawDir)) || rawDir;
    tryAddRoot(`host:${idx}`, `Host (${labelBase})`, rawDir);
  }

  return roots;
}

function scanExternalSkillRoot(
  root: ExternalSkillCandidateRoot,
  workspaceSkillNames: ReadonlySet<string>
): DiscoveredExternalSkillEntry[] {
  const MAX_EXT_DEPTH = 3;
  const MAX_EXT_DIRS = 250;
  const found: DiscoveredExternalSkillEntry[] = [];
  const seenNames = new Set<string>();
  const queue: Array<{ dir: string; entryName: string; depth: number }> = [
    { dir: root.dirPath, entryName: "", depth: 0 }
  ];
  let visited = 0;

  while (queue.length > 0 && visited < MAX_EXT_DIRS) {
    const current = queue.shift()!;
    visited += 1;

    if (current.depth >= 1) {
      const skillFile = path.join(current.dir, "SKILL.md");
      if (fs.existsSync(skillFile)) {
        try {
          const lstat = fs.lstatSync(skillFile);
          if (!lstat.isSymbolicLink() && lstat.isFile()) {
            const content = fs.readFileSync(skillFile, "utf8");
            const skillName = resolveValidSkillName(content, current.entryName);
            if (skillName && !seenNames.has(skillName)) {
              seenNames.add(skillName);
              const description = extractSkillDescription(content);
              found.push({
                name: skillName,
                ...(description ? { description } : {}),
                sourceId: root.sourceId,
                sourceLabel: root.sourceLabel,
                alreadyInWorkspace: workspaceSkillNames.has(skillName),
                skillDir: current.dir
              });
              continue;
            }
          }
        } catch {
          // Ignore unreadable external skill files
        }
      }
    }

    if (current.depth >= MAX_EXT_DEPTH) {
      continue;
    }

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name.startsWith(".") || IGNORED_DISCOVERY_DIRS.has(entry.name)) {
        continue;
      }
      const childPath = path.join(current.dir, entry.name);
      try {
        const lstat = fs.lstatSync(childPath);
        if (lstat.isSymbolicLink() || !lstat.isDirectory()) {
          continue;
        }
        const realChild = fs.realpathSync(childPath);
        if (!isWithinRootReal(root.dirPath, realChild)) {
          continue;
        }
        queue.push({
          dir: realChild,
          entryName: entry.name,
          depth: current.depth + 1
        });
      } catch {
        // Ignore unreadable entries or broken symlinks
      }
    }
  }

  return found;
}

/**
 * Discovers skills installed on the server (provider OAuth volume or configured host skill roots)
 * outside `SANDBOX_SKILLS_ROOT` so the UI can surface and import them into the workspace store.
 */
export function discoverExternalSkills(options: {
  skillsRoot?: string;
  agyConfigDir?: string;
  extraSkillRoots?: readonly string[];
}): ExternalSkillRecord[] {
  const roots = buildExternalSkillRoots(options);
  if (roots.length === 0) {
    return [];
  }
  const workspaceSkillNames = new Set(listAllSkills(options.skillsRoot).map((s) => s.name));
  const results: ExternalSkillRecord[] = [];
  const seenKeys = new Set<string>();

  for (const root of roots) {
    for (const entry of scanExternalSkillRoot(root, workspaceSkillNames)) {
      const key = `${entry.sourceId}:${entry.name}`;
      if (seenKeys.has(key)) {
        continue;
      }
      seenKeys.add(key);
      results.push({
        name: entry.name,
        ...(entry.description ? { description: entry.description } : {}),
        sourceId: entry.sourceId,
        sourceLabel: entry.sourceLabel,
        alreadyInWorkspace: entry.alreadyInWorkspace
      });
    }
  }

  results.sort((a, b) => a.name.localeCompare(b.name) || a.sourceId.localeCompare(b.sourceId));
  return results;
}

/**
 * Imports a discovered external skill by validated `(sourceId, skillName)` into `skillsRoot`.
 */
export function importExternalSkill(options: {
  skillsRoot: string | undefined;
  agyConfigDir?: string;
  extraSkillRoots?: readonly string[];
  sourceId: string;
  skillName: string;
  providers?: readonly string[];
  knownProviderIds?: readonly string[];
}): SkillRecord {
  const skillsRoot = assertSkillsRootConfigured(options.skillsRoot);
  const cleanName = validateSkillName(options.skillName);
  const sourceId = typeof options.sourceId === "string" ? options.sourceId.trim() : "";
  if (!sourceId) {
    throw new SkillsManagerError("bad_request", "Field 'sourceId' is required", 400);
  }
  const providers = normalizeSkillProviders(options.providers);

  const roots = buildExternalSkillRoots({
    skillsRoot,
    agyConfigDir: options.agyConfigDir,
    extraSkillRoots: options.extraSkillRoots
  });
  const matchingRoot = roots.find((root) => root.sourceId === sourceId);
  if (!matchingRoot) {
    throw new SkillsManagerError(
      "not_found",
      `External skill source "${sourceId}" was not found`,
      404
    );
  }

  const workspaceSkillNames = new Set(listAllSkills(skillsRoot).map((s) => s.name));
  const match = scanExternalSkillRoot(matchingRoot, workspaceSkillNames).find(
    (entry) => entry.name === cleanName
  );
  if (!match) {
    throw new SkillsManagerError(
      "not_found",
      `Skill "${cleanName}" was not found in "${matchingRoot.sourceLabel}"`,
      404
    );
  }

  const sizeBytes = measureDirectoryBytes(match.skillDir);
  if (sizeBytes > MAX_SKILL_BYTES) {
    throw new SkillsManagerError(
      "quota_exceeded",
      `Skill "${cleanName}" exceeds max size (${MAX_SKILL_BYTES} bytes)`,
      413
    );
  }

  fs.mkdirSync(skillsRoot, { recursive: true });
  const currentBytes = measureTotalSkillsBytes(skillsRoot);
  if (currentBytes + sizeBytes > MAX_TOTAL_SKILLS_BYTES) {
    throw new SkillsManagerError(
      "quota_exceeded",
      `Importing skill "${cleanName}" exceeds total workspace skills quota (${MAX_TOTAL_SKILLS_BYTES} bytes)`,
      413
    );
  }

  const manifest = readSkillsManifest(skillsRoot);
  const now = new Date().toISOString();
  installSingleSkillDir(skillsRoot, cleanName, match.skillDir, true);
  const prior = manifest.skills[cleanName];
  manifest.skills[cleanName] = {
    name: cleanName,
    sourceType: "local",
    installedAt: prior?.installedAt ?? now,
    updatedAt: now,
    enabled: true,
    providers
  };

  writeSkillsManifest(skillsRoot, manifest);
  reconcileProviderSkillViews(skillsRoot, options.knownProviderIds ?? []);

  const refreshed = listAllSkills(skillsRoot).find((item) => item.name === cleanName);
  if (!refreshed) {
    throw new SkillsManagerError("not_found", `Skill "${cleanName}" missing after import`, 404);
  }
  return refreshed;
}

/** Limits for a skill an agent saves through the broker (text files only). */
export const MAX_SAVED_SKILL_FILES = 20;
export const MAX_SAVED_SKILL_BYTES = 512 * 1024;

export interface SavedSkillFile {
  /** Path inside the skill folder, e.g. `SKILL.md` or `scripts/run.sh`. */
  path: string;
  content: string;
}

export interface LocalSkillSavePreview {
  name: string;
  /** True when a skill with this name is already installed (it will be replaced). */
  replaces: boolean;
  files: string[];
  /** SKILL.md as a diff against the installed copy (all `+` lines for a new skill). */
  unifiedDiff: string;
}

interface ValidatedLocalSkill {
  skillsRoot: string;
  name: string;
  files: SavedSkillFile[];
  activeDir: string;
  disabledDir: string;
}

function validateSavedSkillPath(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new SkillsManagerError("bad_request", "Each file needs a string 'path'", 400);
  }
  const cleaned = raw.trim().replace(/^\.\//, "");
  const segments = cleaned.split("/");
  if (
    !cleaned ||
    cleaned.startsWith("/") ||
    cleaned.includes("\\") ||
    cleaned.includes("\0") ||
    segments.some((seg) => seg === "" || seg === "." || seg === ".." || seg.startsWith("."))
  ) {
    throw new SkillsManagerError("bad_request", `Invalid skill file path "${raw}"`, 400);
  }
  return cleaned;
}

/**
 * Checks a skill an agent wants to save globally: a valid name matching SKILL.md's frontmatter,
 * plain relative paths, size limits, and no clash with a skill that came from GitHub or ships
 * with the relay (those are managed elsewhere and would overwrite it).
 */
function validateLocalSkill(options: {
  skillsRoot: string | undefined;
  name: string;
  files: readonly unknown[];
}): ValidatedLocalSkill {
  const skillsRoot = assertSkillsRootConfigured(options.skillsRoot);
  const name = validateSkillName(options.name);
  if (!Array.isArray(options.files) || options.files.length === 0) {
    throw new SkillsManagerError("bad_request", "A skill needs at least SKILL.md", 400);
  }
  if (options.files.length > MAX_SAVED_SKILL_FILES) {
    throw new SkillsManagerError(
      "quota_exceeded",
      `A saved skill can have at most ${MAX_SAVED_SKILL_FILES} files`,
      413
    );
  }
  const files: SavedSkillFile[] = [];
  const seen = new Set<string>();
  let totalBytes = 0;
  for (const raw of options.files) {
    const entry = (raw ?? {}) as Partial<SavedSkillFile>;
    const filePath = validateSavedSkillPath(entry.path);
    if (typeof entry.content !== "string") {
      throw new SkillsManagerError("bad_request", `File "${filePath}" needs string 'content'`, 400);
    }
    if (seen.has(filePath)) {
      throw new SkillsManagerError("bad_request", `File "${filePath}" is listed twice`, 400);
    }
    seen.add(filePath);
    totalBytes += Buffer.byteLength(entry.content, "utf8");
    files.push({ path: filePath, content: entry.content });
  }
  if (totalBytes > MAX_SAVED_SKILL_BYTES) {
    throw new SkillsManagerError(
      "quota_exceeded",
      `A saved skill can be at most ${MAX_SAVED_SKILL_BYTES} bytes`,
      413
    );
  }
  const skillFile = files.find((file) => file.path === "SKILL.md");
  if (!skillFile) {
    throw new SkillsManagerError("bad_request", "The skill folder must contain SKILL.md", 400);
  }
  const declared = extractSkillName(skillFile.content)?.trim();
  if (declared !== name) {
    throw new SkillsManagerError(
      "bad_request",
      `SKILL.md must start with frontmatter containing "name: ${name}" (found ${declared ? `"${declared}"` : "none"})`,
      400
    );
  }
  if (!extractSkillDescription(skillFile.content)) {
    throw new SkillsManagerError(
      "bad_request",
      "SKILL.md frontmatter needs a 'description' saying when to use the skill",
      400
    );
  }

  const activeDir = path.join(skillsRoot, name);
  const disabledDir = path.join(skillsRoot, SKILLS_DISABLED_DIRNAME, name);
  const exists = fs.existsSync(activeDir) || fs.existsSync(disabledDir);
  const prior = readSkillsManifest(skillsRoot).skills[name];
  if (exists && (!prior || prior.sourceType !== "local")) {
    throw new SkillsManagerError(
      "bad_request",
      `"${name}" is already installed from ${prior?.sourceRepo ?? "the relay"}; pick a different name`,
      400
    );
  }
  return { skillsRoot, name, files, activeDir, disabledDir };
}

/** What saving would change, for the approval card. Throws if the skill can't be saved. */
export function previewLocalSkillSave(options: {
  skillsRoot: string | undefined;
  name: string;
  files: readonly unknown[];
}): LocalSkillSavePreview {
  const skill = validateLocalSkill(options);
  const installedDir = fs.existsSync(skill.activeDir)
    ? skill.activeDir
    : fs.existsSync(skill.disabledDir)
      ? skill.disabledDir
      : null;
  const installedSkillFile = installedDir ? path.join(installedDir, "SKILL.md") : null;
  const oldText =
    installedSkillFile && fs.existsSync(installedSkillFile) ? fs.readFileSync(installedSkillFile, "utf8") : "";
  const newText = skill.files.find((file) => file.path === "SKILL.md")!.content;
  return {
    name: skill.name,
    replaces: installedDir !== null,
    files: skill.files.map((file) => file.path).sort(),
    unifiedDiff: computeLineUnifiedDiff(`skills/${skill.name}/SKILL.md`, oldText, newText).unifiedDiff
  };
}

/**
 * Installs (or replaces) a skill an agent wrote, for every provider, as a `local` skill the
 * Skills page can disable or delete. Callers must have the user's approval first.
 */
export function saveLocalSkill(options: {
  skillsRoot: string | undefined;
  name: string;
  files: readonly unknown[];
  knownProviderIds?: readonly string[];
}): SkillRecord {
  const skill = validateLocalSkill(options);
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), `relay-skill-${skill.name}-`));
  try {
    for (const file of skill.files) {
      const target = path.join(staging, ...file.path.split("/"));
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, file.content, { mode: 0o644 });
    }
    const replacedBytes = fs.existsSync(skill.activeDir) ? measureDirectoryBytes(skill.activeDir) : 0;
    const newBytes = measureDirectoryBytes(staging);
    if (measureTotalSkillsBytes(skill.skillsRoot) - replacedBytes + newBytes > MAX_TOTAL_SKILLS_BYTES) {
      throw new SkillsManagerError(
        "quota_exceeded",
        `Saving "${skill.name}" exceeds the total skills quota (${MAX_TOTAL_SKILLS_BYTES} bytes)`,
        413
      );
    }
    installSingleSkillDir(skill.skillsRoot, skill.name, staging, true);
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }

  const manifest = readSkillsManifest(skill.skillsRoot);
  const now = new Date().toISOString();
  const prior = manifest.skills[skill.name];
  manifest.skills[skill.name] = {
    name: skill.name,
    sourceType: "local",
    installedAt: prior?.installedAt ?? now,
    updatedAt: now,
    enabled: true,
    providers: prior?.providers ?? ["*"]
  };
  writeSkillsManifest(skill.skillsRoot, manifest);
  reconcileProviderSkillViews(skill.skillsRoot, options.knownProviderIds ?? []);

  const saved = listAllSkills(skill.skillsRoot).find((item) => item.name === skill.name);
  if (!saved) {
    throw new SkillsManagerError("not_found", `Skill "${skill.name}" missing after saving`, 404);
  }
  return saved;
}
