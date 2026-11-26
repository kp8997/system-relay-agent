import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type {
  InstallGitHubSkillsResponse,
  PreviewGitHubSkillsResponse,
  SkillPreviewItem,
  SkillPreviewStatus,
  SkillRecord,
  SkillSourceType,
  SyncSkillsResponse
} from "../shared/chat.js";
import { discoverSkills, extractSkillDescription } from "./skills.js";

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

function copyDirectoryValidated(srcDir: string, destDir: string): void {
  fs.mkdirSync(destDir, { recursive: true });
  const entries = fs.readdirSync(srcDir, { withFileTypes: true });
  for (const entry of entries) {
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
      copyDirectoryValidated(srcPath, destPath);
    } else if (lstat.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

function measureDirectoryBytes(dirPath: string): number {
  let total = 0;
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  for (const entry of entries) {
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
      total += measureDirectoryBytes(fullPath);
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

interface DiscoveredCloneSkill {
  name: string;
  description?: string;
  sourceDir: string;
  sizeBytes: number;
}

function discoverClonedSkills(cloneDir: string): DiscoveredCloneSkill[] {
  const realCloneDir = fs.realpathSync(cloneDir);
  const candidates: string[] = [realCloneDir];
  const nestedSkillsDir = path.join(realCloneDir, "skills");
  if (fs.existsSync(nestedSkillsDir)) {
    try {
      const nestedLstat = fs.lstatSync(nestedSkillsDir);
      if (!nestedLstat.isSymbolicLink() && nestedLstat.isDirectory()) {
        candidates.push(fs.realpathSync(nestedSkillsDir));
      }
    } catch {
      // Ignore unreadable nested skills directory
    }
  }

  const byName = new Map<string, DiscoveredCloneSkill>();
  for (const baseDir of candidates) {
    const entries = fs.readdirSync(baseDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith(".")) {
        continue;
      }
      if (!SKILL_NAME_REGEX.test(entry.name)) {
        continue;
      }
      const candidateDir = path.join(baseDir, entry.name);
      const lstat = fs.lstatSync(candidateDir);
      if (lstat.isSymbolicLink() || !lstat.isDirectory()) {
        continue;
      }
      const skillFile = path.join(candidateDir, "SKILL.md");
      if (!fs.existsSync(skillFile)) {
        continue;
      }
      const fileLstat = fs.lstatSync(skillFile);
      if (fileLstat.isSymbolicLink() || !fileLstat.isFile()) {
        continue;
      }
      const realSkillDir = fs.realpathSync(candidateDir);
      const rel = path.relative(realCloneDir, realSkillDir);
      if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
        continue;
      }

      const sizeBytes = measureDirectoryBytes(realSkillDir);
      if (sizeBytes > MAX_SKILL_BYTES) {
        throw new SkillsManagerError(
          "quota_exceeded",
          `Skill "${entry.name}" exceeds max size (${MAX_SKILL_BYTES} bytes)`,
          413
        );
      }
      const description = extractSkillDescription(fs.readFileSync(skillFile, "utf8"));
      if (!byName.has(entry.name)) {
        byName.set(entry.name, {
          name: entry.name,
          ...(description ? { description } : {}),
          sourceDir: realSkillDir,
          sizeBytes
        });
      }
    }
  }

  return Array.from(byName.values()).sort((a, b) => a.name.localeCompare(b.name));
}

function installSingleSkillDir(
  skillsRoot: string,
  name: string,
  sourceDir: string,
  targetEnabled: boolean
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
    copyDirectoryValidated(sourceDir, stagingDir);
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
    const discovered = discoverClonedSkills(cloneDir);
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
    const discovered = discoverClonedSkills(cloneDir);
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
      installSingleSkillDir(skillsRoot, item.name, item.sourceDir, true);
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
    const discovered = discoverClonedSkills(cloneDir);
    const byName = new Map(discovered.map((item) => [item.name, item]));
    const now = new Date().toISOString();
    const updatedNames = new Set<string>();

    for (const tracked of trackedForRepo) {
      const upstream = byName.get(tracked.name);
      if (!upstream) {
        continue;
      }
      installSingleSkillDir(skillsRoot, tracked.name, upstream.sourceDir, tracked.enabled);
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
