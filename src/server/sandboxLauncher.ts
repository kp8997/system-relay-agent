import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AttachedResource, SessionMode } from "../shared/chat.js";
import { proxyUrlWithIdentity } from "./egressGate.js";
import { CONTAINER_BROKER_DIR, CONTAINER_BROKER_SOCKET } from "./relayBroker.js";
import { StdioAcpRuntime, type AgentRuntime, type BuildAcpProcessSpec } from "./acpRuntime.js";
import {
  createAgyProviderAdapter,
  createDefaultProviderRegistry,
  type AgentProviderAdapter,
  type ProviderLaunchSpec,
  type ProviderRegistry
} from "./providers/index.js";
import { assertValidRepoName } from "./repos.js";
import {
  buildContainerResourcePath,
  isValidResourceZone,
  normalizeRelativeResourcePath
} from "./resources.js";
import { CONTAINER_SESSION_OUTPUTS_DIR, ensureSessionOutputsDir } from "./sessionOutputs.js";
import { WarmAcpSessionPool } from "./sessionPool.js";
import { computeSkillsFingerprint, resolveProviderSkillsDir } from "./skillsManager.js";

export const DEFAULT_SANDBOX_IMAGE = "system-relay-sandbox:latest";
export const DEFAULT_SANDBOX_NETWORK = "system-relay-internal";
export const DEFAULT_SANDBOX_PROXY_URL = "http://relay-proxy:3128";
export const DEFAULT_SANDBOX_OAUTH_VOLUME = "system-relay-gemini-oauth";
export const DEFAULT_SANDBOX_UID = 1001;
export const DEFAULT_SANDBOX_GID = 1001;
// Plan 23: room for real builds and test runners (Playwright, vitest workers, native compiles).
export const DEFAULT_SANDBOX_MEMORY = "4g";
export const DEFAULT_SANDBOX_CPUS = "2";
export const DEFAULT_SANDBOX_PIDS_LIMIT = 1024;
/** Plan 23: /tmp may run programs (npx, build tools, native compiles); it counts toward memory. */
export const DEFAULT_SANDBOX_TMP_SIZE = "1g";
export const DEFAULT_SANDBOX_WARM_IDLE_MS = 1_800_000;
export const DEFAULT_SANDBOX_MAX_WARM_SESSIONS = 4;
export const DEFAULT_DOCKER_BIN = "docker";
export const DEFAULT_CONTEXT_ROOT = "./workspace/context";
export const DEFAULT_UPLOADED_DOCS_ROOT = "./workspace/uploaded_documents";
export const CONTAINER_WORKSPACE_ROOT = "/workspace";
export const CONTAINER_HOME_DIR = "/home/relay-agent";

export interface SandboxConfig {
  dockerBin: string;
  image: string;
  network: string;
  proxyUrl: string;
  /** Proxy for verification jobs (adds package registries). */
  verifyProxyUrl?: string;
  oauthVolume: string;
  contextRoot: string;
  uploadedDocsRoot: string;
  skillsRoot?: string;
  extraSkillRoots?: string[];
  agyConfigDir?: string;
  ghToken?: string;
  uid: number;
  gid: number;
  memoryLimit: string;
  cpus: string;
  pidsLimit: number;
  warmIdleMs: number;
  maxWarmSessions: number;
  /** Plan 23: size of the /tmp RAM disk (e.g. "1g"). */
  tmpSize?: string;
  /** Plan 23: false = no per-repo toolbox volume (caches go to /tmp, as before). */
  toolbox?: boolean;
  /** Plan 23 C: false = ignore repos' `.relay/sandbox.Dockerfile` (SANDBOX_REPO_IMAGES=off). */
  repoImages?: boolean;
  /**
   * Plan 22: Docker volume for the shared pnpm store at /pnpm-store (the root filesystem is
   * read-only), so installs in any session reuse downloaded packages. Unset = no store volume.
   */
  packageStoreVolume?: string;
  /**
   * Plan 23 B2: signs each session's proxy identity (`<sessionId>:<token>` in the proxy URL),
   * so the proxy can ask the relay about hosts for that session. Unset = anonymous proxy URL.
   */
  proxyIdentity?: { tokenFor(sessionId: string): string };
  /** Plan 23 C: the repo's approved, built image (`.relay/sandbox.Dockerfile`), or null for the base. */
  imageForRepo?: (repoName: string | null) => string | null;
  /** Plan 23 D: the session's services network(s), joined in addition to the proxy network. */
  extraNetworksFor?: (sessionId: string) => string[];
  /** Plan 23 D: false = ignore repos' `.relay/services.json` (SANDBOX_REPO_SERVICES=off). */
  repoServices?: boolean;
  /** Plan 28: Docker volume for the relay broker socket mounted read-only; null = disabled. */
  brokerVolume?: string | null;
  /** Plan 28: signs each sandbox's broker bearer token (`<sessionId>:<hmac>`). */
  brokerIdentity?: { bearerFor(sessionId: string): string };
}

export const CONTAINER_PACKAGE_STORE_DIR = "/pnpm-store";
export const CONTAINER_TOOLBOX_DIR = "/toolbox";
export const TOOLBOX_VOLUME_PREFIX = "system-relay-toolbox-";
const SYSTEM_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

/**
 * Plan 23: one persistent tools-and-cache volume per repo. Per repo (not shared) so a session
 * tricked into planting a tool can't affect other repos; the volume name is derived, never taken
 * from user input as-is.
 */
export function toolboxVolumeName(repoName: string | null): string {
  const key = repoName ?? "_no-repo";
  const slug = key.toLowerCase().replace(/[^a-z0-9_.-]+/g, "-").replace(/^[^a-z0-9]+/, "").slice(0, 40) || "repo";
  const hash = createHash("sha256").update(key).digest("hex").slice(0, 8);
  return `${TOOLBOX_VOLUME_PREFIX}${slug}-${hash}`;
}

/**
 * Caches and user-level installs live on the toolbox volume, so they survive the container and
 * agents can install tools without root (`npm -g`, `uv tool`, `pip --user`, `go install`, …).
 * System directories come first on PATH: nothing installed here can replace git, node or sh.
 */
export function toolboxEnv(dir: string): string[] {
  return [
    `XDG_CACHE_HOME=${dir}/cache`,
    `npm_config_cache=${dir}/cache/npm`,
    `npm_config_prefix=${dir}/npm-global`,
    `PIP_CACHE_DIR=${dir}/cache/pip`,
    `PYTHONUSERBASE=${dir}/local`,
    `UV_CACHE_DIR=${dir}/cache/uv`,
    `UV_TOOL_DIR=${dir}/uv-tools`,
    `UV_TOOL_BIN_DIR=${dir}/local/bin`,
    `GOPATH=${dir}/go`,
    `GOCACHE=${dir}/cache/go-build`,
    `CARGO_HOME=${dir}/cargo`,
    `RUSTUP_HOME=${dir}/rustup`,
    `GEM_HOME=${dir}/gems`,
    `PATH=${SYSTEM_PATH}:${dir}/local/bin:${dir}/npm-global/bin:${dir}/go/bin:${dir}/cargo/bin:${dir}/gems/bin`
  ];
}
export const DEFAULT_SANDBOX_PACKAGE_STORE_VOLUME = "system-relay-pnpm-store";

export interface DockerSandboxOptions extends Partial<SandboxConfig> {
  reposRoot: string;
  /** Names of provider secrets to forward into the container (values come from the spawn env). */
  secretEnvNames?: readonly string[];
  /** Receives the provider's launch spec (for ACP session parameters such as extra folders). */
  onLaunchSpec?: (spec: ProviderLaunchSpec) => void;
  sessionAttachmentsRoot?: string;
  /** Plan 34: per-session writable outputs folders, mounted at `/workspace/outputs`. */
  sessionOutputsRoot?: string;
  timeoutMs?: number;
  turnMaxMs?: number;
  quietNoticeMs?: number;
  autonomousSettleMs?: number;
  maxBackgroundHoldMs?: number;
  provider?: AgentProviderAdapter;
  providerRegistry?: ProviderRegistry;
}

export interface SandboxTarget {
  sessionId?: string;
  repoName: string | null;
  attachedResources?: AttachedResource[];
  mode?: SessionMode;
}

interface NormalizedSandboxAttachment {
  zone: AttachedResource["zone"];
  containerPath: string;
  containerDir: string;
}

export function assertNonEmptyOption(value: string | undefined, name: string): string {
  const trimmed = value?.trim();
  if (!trimmed || trimmed.includes("\0") || trimmed.includes("\n") || trimmed.includes("\r")) {
    throw new Error(`Invalid ${name} sandbox option`);
  }
  return trimmed;
}

function assertNonFlagOption(value: string | undefined, name: string): string {
  const trimmed = assertNonEmptyOption(value, name);
  if (trimmed.startsWith("-")) {
    throw new Error(`Invalid ${name} sandbox option: must not start with "-"`);
  }
  return trimmed;
}

export function assertPositiveInt(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`Invalid ${name} value: ${value}`);
  }
  return value;
}

export function assertNonNegativeInt(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`Invalid ${name} value: ${value}`);
  }
  return value;
}

export function assertValidCpus(value: string | number, name = "cpus"): string {
  const raw = String(value).trim();
  const parsed = Number(raw);
  if (!raw || !Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`Invalid ${name} value: "${value}"`);
  }
  return raw;
}

export function assertValidMemoryLimit(value: string, name = "memoryLimit"): string {
  const trimmed = value.trim();
  if (!/^\d+(?:\.\d+)?[bkmgBKMG]?$/.test(trimmed)) {
    throw new Error(`Invalid ${name} value: "${value}"`);
  }
  return trimmed;
}

export function assertValidProxyUrl(value: string, name = "proxyUrl"): string {
  const trimmed = assertNonEmptyOption(value, name);
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid ${name}: "${value}"`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Invalid ${name} protocol: "${parsed.protocol}"`);
  }
  return trimmed;
}

function normalizeSandboxTarget(targetOrRepoName: string | SandboxTarget): {
  repoName: string | null;
  attachments: NormalizedSandboxAttachment[];
  workdir: string;
} {
  const raw: SandboxTarget =
    typeof targetOrRepoName === "string"
      ? { repoName: targetOrRepoName, mode: "execute", attachedResources: [] }
      : targetOrRepoName;

  if (raw.repoName !== null) {
    assertValidRepoName(raw.repoName);
  }

  const attachments: NormalizedSandboxAttachment[] = [];
  for (const item of raw.attachedResources ?? []) {
    if (!item || !isValidResourceZone(item.zone)) {
      throw new Error("Invalid attached resource zone");
    }
    const normalizedPath = normalizeRelativeResourcePath(item.path);
    if (item.zone === "repos" && !normalizedPath) {
      throw new Error("Repository attachment must specify a repository or subpath");
    }
    const containerPath = buildContainerResourcePath(item.zone, normalizedPath);
    const containerDir =
      item.kind === "file" ? path.posix.dirname(containerPath) : containerPath;
    attachments.push({
      zone: item.zone,
      containerPath,
      containerDir
    });
  }

  if (raw.repoName === null && attachments.length === 0) {
    throw new Error("Context-only sandbox requires at least one attached resource");
  }

  const workdir =
    raw.repoName !== null
      ? `${CONTAINER_WORKSPACE_ROOT}/repos/${raw.repoName}`
      : attachments[0]!.containerDir;

  return {
    repoName: raw.repoName,
    attachments,
    workdir
  };
}

export function resolveSandboxWorkdir(targetOrRepoName: string | SandboxTarget): string {
  return normalizeSandboxTarget(targetOrRepoName).workdir;
}

/**
 * Builds the hardened `docker run` argument array for launching a provider ACP server
 * inside an isolated, read-only, non-root, proxy-egress-only container.
 */
export function buildDockerSandboxArgs(
  options: DockerSandboxOptions,
  targetOrRepoName: string | SandboxTarget
): string[] {
  const { repoName, attachments, workdir } = normalizeSandboxTarget(targetOrRepoName);

  const requestedImage = options.imageForRepo?.(repoName) ?? options.image ?? DEFAULT_SANDBOX_IMAGE;
  const network = assertNonFlagOption(options.network ?? DEFAULT_SANDBOX_NETWORK, "network");
  const baseProxyUrl = assertValidProxyUrl(options.proxyUrl ?? DEFAULT_SANDBOX_PROXY_URL);
  const sessionId = typeof targetOrRepoName === "string" ? undefined : targetOrRepoName.sessionId;
  const extraNetworks = sessionId ? options.extraNetworksFor?.(sessionId) ?? [] : [];
  const proxyUrl =
    options.proxyIdentity && sessionId
      ? proxyUrlWithIdentity(baseProxyUrl, sessionId, options.proxyIdentity.tokenFor(sessionId))
      : baseProxyUrl;
  const oauthVolume = assertNonFlagOption(
    options.oauthVolume ?? DEFAULT_SANDBOX_OAUTH_VOLUME,
    "oauthVolume"
  );
  const reposRoot = path.resolve(assertNonEmptyOption(options.reposRoot, "reposRoot"));
  const contextRoot = path.resolve(
    assertNonEmptyOption(options.contextRoot ?? DEFAULT_CONTEXT_ROOT, "contextRoot")
  );
  const uploadedDocsRoot = path.resolve(
    assertNonEmptyOption(options.uploadedDocsRoot ?? DEFAULT_UPLOADED_DOCS_ROOT, "uploadedDocsRoot")
  );

  const uid = assertPositiveInt(options.uid ?? DEFAULT_SANDBOX_UID, "uid");
  const gid = assertPositiveInt(options.gid ?? DEFAULT_SANDBOX_GID, "gid");
  const memoryLimit = assertValidMemoryLimit(options.memoryLimit ?? DEFAULT_SANDBOX_MEMORY);
  const cpus = assertValidCpus(options.cpus ?? DEFAULT_SANDBOX_CPUS);
  const pidsLimit = assertPositiveInt(options.pidsLimit ?? DEFAULT_SANDBOX_PIDS_LIMIT, "pidsLimit");
  const tmpSize = assertValidMemoryLimit(options.tmpSize ?? DEFAULT_SANDBOX_TMP_SIZE);
  const cacheArgs =
    options.toolbox === false
      ? ["-e", "XDG_CACHE_HOME=/tmp/.cache", "-e", "npm_config_cache=/tmp/.npm"]
      : [
          "-v",
          `${toolboxVolumeName(repoName)}:${CONTAINER_TOOLBOX_DIR}`,
          ...toolboxEnv(CONTAINER_TOOLBOX_DIR).flatMap((entry) => ["-e", entry])
        ];
  const packageStoreVolume = options.packageStoreVolume
    ? assertNonFlagOption(options.packageStoreVolume, "packageStoreVolume")
    : null;
  const packageStoreArgs = packageStoreVolume
    ? [
        "-v",
        `${packageStoreVolume}:${CONTAINER_PACKAGE_STORE_DIR}`,
        "-e",
        `npm_config_store_dir=${CONTAINER_PACKAGE_STORE_DIR}`
      ]
    : [];

  const adapter =
    options.provider ??
    createAgyProviderAdapter({
      defaultImage: requestedImage,
      defaultOAuthVolume: oauthVolume
    });

  const addDirs: string[] = [];
  const seenAddDirs = new Set<string>();
  for (const attachment of attachments) {
    if (attachment.containerDir !== workdir && !seenAddDirs.has(attachment.containerDir)) {
      seenAddDirs.add(attachment.containerDir);
      addDirs.push(attachment.containerDir);
    }
  }
  const outputsSessionId =
    typeof targetOrRepoName === "object" && targetOrRepoName !== null
      ? targetOrRepoName.sessionId?.trim()
      : undefined;
  const sessionOutputsHostDir =
    outputsSessionId && options.sessionOutputsRoot
      ? ensureSessionOutputsDir(
          assertNonEmptyOption(options.sessionOutputsRoot, "sessionOutputsRoot"),
          outputsSessionId
        )
      : null;
  if (sessionOutputsHostDir && workdir !== CONTAINER_SESSION_OUTPUTS_DIR) {
    addDirs.push(CONTAINER_SESSION_OUTPUTS_DIR);
  }

  const launchSpec = adapter.buildLaunchSpec({
    image: requestedImage,
    oauthVolume,
    skillsRoot: options.skillsRoot,
    workdir,
    addDirs
  });

  options.onLaunchSpec?.(launchSpec);
  const image = assertNonFlagOption(launchSpec.image ?? requestedImage, "image");
  if (!Array.isArray(launchSpec.command) || launchSpec.command.length === 0) {
    throw new Error(`Provider "${adapter.id}" returned an empty launch command`);
  }
  const commandArgs = launchSpec.command.map((arg, index) =>
    assertNonEmptyOption(arg, `command[${index}]`)
  );

  const volumeArgs: string[] = [];
  for (const mount of launchSpec.volumeMounts) {
    const validatedMount = assertNonFlagOption(mount, "volumeMount");
    if (!validatedMount.includes(":")) {
      throw new Error(`Invalid volumeMount "${mount}" from provider "${adapter.id}"`);
    }
    volumeArgs.push("-v", validatedMount);
  }

  if (repoName !== null) {
    const activeRepoHost = path.join(reposRoot, repoName);
    volumeArgs.push("-v", `${activeRepoHost}:${CONTAINER_WORKSPACE_ROOT}/repos/${repoName}:rw`);
  }

  const mountedRoRepos = new Set<string>();
  const repoPrefix = `${CONTAINER_WORKSPACE_ROOT}/repos/`;
  for (const item of attachments) {
    if (item.zone !== "repos" || !item.containerPath.startsWith(repoPrefix)) {
      continue;
    }
    const attachedRepo = item.containerPath.slice(repoPrefix.length).split("/")[0];
    if (!attachedRepo) {
      continue;
    }
    assertValidRepoName(attachedRepo);
    if (attachedRepo === repoName || mountedRoRepos.has(attachedRepo)) {
      continue;
    }
    mountedRoRepos.add(attachedRepo);
    const attachedRepoHost = path.join(reposRoot, attachedRepo);
    volumeArgs.push(
      "-v",
      `${attachedRepoHost}:${CONTAINER_WORKSPACE_ROOT}/repos/${attachedRepo}:ro`
    );
  }

  volumeArgs.push(
    "-v",
    `${contextRoot}:${CONTAINER_WORKSPACE_ROOT}/context:ro`,
    "-v",
    `${uploadedDocsRoot}:${CONTAINER_WORKSPACE_ROOT}/uploaded_documents:ro`
  );

  const rawSessionId =
    typeof targetOrRepoName === "object" && targetOrRepoName !== null
      ? targetOrRepoName.sessionId?.trim()
      : undefined;
  if (rawSessionId && options.sessionAttachmentsRoot) {
    if (
      rawSessionId.includes("/") ||
      rawSessionId.includes("\\") ||
      rawSessionId.includes("..") ||
      rawSessionId.includes("\0") ||
      rawSessionId.startsWith("-")
    ) {
      throw new Error("Invalid sessionId for sandbox attachment mount");
    }
    const attachmentsRoot = path.resolve(
      assertNonEmptyOption(options.sessionAttachmentsRoot, "sessionAttachmentsRoot")
    );
    const sessionAttachmentsDir = path.join(attachmentsRoot, rawSessionId);
    fs.mkdirSync(sessionAttachmentsDir, { recursive: true });
    volumeArgs.push(
      "-v",
      `${sessionAttachmentsDir}:${CONTAINER_WORKSPACE_ROOT}/session_attachments:ro`
    );
  }

  if (sessionOutputsHostDir) {
    volumeArgs.push("-v", `${sessionOutputsHostDir}:${CONTAINER_SESSION_OUTPUTS_DIR}:rw`);
  }

  if (options.skillsRoot !== undefined && launchSpec.skillsContainerDir) {
    const trimmedSkills = options.skillsRoot.trim();
    if (trimmedSkills.length > 0) {
      const skillsRoot = path.resolve(assertNonEmptyOption(trimmedSkills, "skillsRoot"));
      const skillsTarget = assertNonEmptyOption(launchSpec.skillsContainerDir, "skillsContainerDir");
      volumeArgs.push("-v", `${skillsRoot}:${skillsTarget}:ro`);
    }
  }

  const adapterEnvArgs: string[] = [];
  if (launchSpec.env) {
    for (const [key, value] of Object.entries(launchSpec.env)) {
      const cleanKey = assertNonEmptyOption(key, "envKey");
      if (cleanKey.includes("=")) {
        throw new Error(`Invalid provider env key "${key}"`);
      }
      const cleanVal = assertNonEmptyOption(value, `env[${cleanKey}]`);
      adapterEnvArgs.push("-e", `${cleanKey}=${cleanVal}`);
    }
  }

  // Provider secrets from `.env` (e.g. CLAUDE_CODE_OAUTH_TOKEN): forwarded by name only; the
  // values travel in the docker process env (see createDockerAcpRuntime), never in argv.
  const secretEnvArgs: string[] = [];
  for (const name of options.secretEnvNames ?? []) {
    if (!/^[A-Z][A-Z0-9_]*$/.test(name)) {
      throw new Error(`Invalid provider secret name "${name}"`);
    }
    secretEnvArgs.push("-e", name);
  }

  const ghToken = options.ghToken?.trim();
  const ghEnvArgs = ghToken
    ? [
        "-e",
        "GH_TOKEN",
        "-e",
        "GH_PROMPT_DISABLED=1",
        "-e",
        "GH_NO_UPDATE_NOTIFIER=1",
        // Route plain `git push/fetch` for github.com through `gh`, which reads GH_TOKEN,
        // so agents never hit interactive username/password prompts. The token itself
        // stays out of argv and out of any on-disk git config.
        "-e",
        "GIT_TERMINAL_PROMPT=0",
        "-e",
        "GIT_CONFIG_COUNT=2",
        "-e",
        "GIT_CONFIG_KEY_0=credential.https://github.com.helper",
        "-e",
        "GIT_CONFIG_VALUE_0=",
        "-e",
        "GIT_CONFIG_KEY_1=credential.https://github.com.helper",
        "-e",
        "GIT_CONFIG_VALUE_1=!gh auth git-credential"
      ]
    : [];

  const brokerVolume = options.brokerVolume
    ? assertNonFlagOption(options.brokerVolume, "brokerVolume")
    : null;
  const brokerArgs =
    brokerVolume && options.brokerIdentity && sessionId
      ? [
          "-v",
          `${brokerVolume}:${CONTAINER_BROKER_DIR}:ro`,
          "-e",
          `RELAY_BROKER_SOCKET=${CONTAINER_BROKER_SOCKET}`,
          // Token travels via spawn env only, never in docker argv (same pattern as GH_TOKEN).
          "-e",
          "RELAY_BROKER_TOKEN"
        ]
      : [];

  return [
    "run",
    "--rm",
    "-i",
    "--init",
    "--user",
    `${uid}:${gid}`,
    "--read-only",
    "--tmpfs",
    `/tmp:rw,exec,nosuid,size=${tmpSize}`,
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges:true",
    `--memory=${memoryLimit}`,
    `--memory-swap=${memoryLimit}`,
    `--cpus=${cpus}`,
    `--pids-limit=${pidsLimit}`,
    `--network=${network}`,
    ...extraNetworks.map((name) => `--network=${assertNonFlagOption(name, "network")}`),
    "-e",
    `HTTP_PROXY=${proxyUrl}`,
    "-e",
    `HTTPS_PROXY=${proxyUrl}`,
    "-e",
    `http_proxy=${proxyUrl}`,
    "-e",
    `https_proxy=${proxyUrl}`,
    "-e",
    "NO_PROXY=",
    "-e",
    `HOME=${CONTAINER_HOME_DIR}`,
    "-e",
    "XDG_CONFIG_HOME=/tmp/.config",
    "-e",
    "XDG_STATE_HOME=/tmp/.local/state",
    ...cacheArgs,
    ...packageStoreArgs,
    ...brokerArgs,
    ...ghEnvArgs,
    ...secretEnvArgs,
    ...adapterEnvArgs,
    ...volumeArgs,
    "-w",
    workdir,
    image,
    ...commandArgs
  ];
}

/**
 * Creates an AgentRuntime that launches the selected ACP provider inside the hardened Docker
 * sandbox and maps ACP `session/new` `cwd` to `/workspace/...`.
 */
export function createDockerAcpRuntime(options: DockerSandboxOptions): AgentRuntime {
  const dockerBin = assertNonEmptyOption(options.dockerBin ?? DEFAULT_DOCKER_BIN, "dockerBin");
  const warmIdleMs =
    options.warmIdleMs !== undefined
      ? assertNonNegativeInt(options.warmIdleMs, "warmIdleMs")
      : DEFAULT_SANDBOX_WARM_IDLE_MS;
  const maxWarmSessions =
    options.maxWarmSessions !== undefined
      ? assertPositiveInt(options.maxWarmSessions, "maxWarmSessions")
      : DEFAULT_SANDBOX_MAX_WARM_SESSIONS;

  const registry =
    options.providerRegistry ??
    createDefaultProviderRegistry({
      defaultImage: options.image,
      defaultOAuthVolume: options.oauthVolume
    });

  const normalizedGhToken = options.ghToken?.trim() || undefined;
  const rawSkillsRoot = options.skillsRoot?.trim() || undefined;
  const knownProviderIds = registry.list().map((p) => p.id);
  const effectiveOptions: DockerSandboxOptions = {
    ...options,
    ghToken: normalizedGhToken,
    skillsRoot: rawSkillsRoot
  };

  const buildProcessSpec: BuildAcpProcessSpec = (input) => {
    const providerId = input.providerId ?? registry.getDefaultId();
    const provider = registry.require(providerId);
    const resolvedSkillsRoot = resolveProviderSkillsDir(
      rawSkillsRoot,
      provider.id,
      knownProviderIds
    );
    const target: SandboxTarget = {
      sessionId: input.sessionId,
      repoName: input.repoName,
      attachedResources: input.attachedResources,
      mode: input.mode
    };
    const providerSecrets =
      provider.credentials?.resolve(process.env, { oauthVolume: options.oauthVolume })
        ?.containerSecrets ?? {};
    const secretNames = Object.keys(providerSecrets);
    let additionalDirectories: string[] | undefined;
    const args = buildDockerSandboxArgs(
      {
        ...effectiveOptions,
        ...(input.sandboxCpus ? { cpus: input.sandboxCpus } : {}),
        skillsRoot: resolvedSkillsRoot,
        provider,
        secretEnvNames: secretNames,
        onLaunchSpec: (spec) => {
          additionalDirectories = spec.additionalDirectories;
        }
      },
      target
    );
    const brokerToken =
      effectiveOptions.brokerVolume && effectiveOptions.brokerIdentity && input.sessionId
        ? effectiveOptions.brokerIdentity.bearerFor(input.sessionId)
        : undefined;
    const needsEnv = Boolean(normalizedGhToken) || Boolean(brokerToken) || secretNames.length > 0;
    return {
      command: dockerBin,
      args,
      ...(needsEnv
        ? {
            env: {
              ...process.env,
              ...(normalizedGhToken ? { GH_TOKEN: normalizedGhToken } : {}),
              ...(brokerToken ? { RELAY_BROKER_TOKEN: brokerToken } : {}),
              ...providerSecrets
            }
          }
        : {}),
      sessionCwd: resolveSandboxWorkdir(target),
      ...(additionalDirectories && additionalDirectories.length > 0
        ? { sessionNewExtras: { additionalDirectories } }
        : {})
    };
  };

  if (warmIdleMs === 0) {
    return new StdioAcpRuntime({
      timeoutMs: options.timeoutMs,
      turnMaxMs: options.turnMaxMs,
      quietNoticeMs: options.quietNoticeMs,
      autonomousSettleMs: options.autonomousSettleMs,
      maxBackgroundHoldMs: options.maxBackgroundHoldMs,
      buildProcessSpec
    });
  }

  return new WarmAcpSessionPool({
    buildProcessSpec,
    extractProviderMeta: (providerId, initResult, newSessionResult) =>
      registry.get(providerId)?.extractProviderMeta(initResult, newSessionResult) ?? null,
    getExtraFingerprint: (providerId) => computeSkillsFingerprint(rawSkillsRoot, providerId),
    timeoutMs: options.timeoutMs,
    turnMaxMs: options.turnMaxMs,
    quietNoticeMs: options.quietNoticeMs,
    autonomousSettleMs: options.autonomousSettleMs,
    maxBackgroundHoldMs: options.maxBackgroundHoldMs,
    warmIdleMs,
    maxWarmSessions
  });
}
