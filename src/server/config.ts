import { randomBytes } from "node:crypto";
import fs from "node:fs";
import type { RuntimeMode } from "../shared/health.js";
import type { StorageBackend } from "../shared/storage.js";
import { DEFAULT_STORAGE_MAX_BYTES } from "./storage/storageService.js";
import { DEFAULT_SANDBOX_BROKER_VOLUME } from "./relayBroker.js";
import { assertValidRepoName } from "./repos.js";
import {
  DEFAULT_DEV_AUTH_USER,
  normalizeTailscaleUser,
  type TailscaleAuthOptions
} from "./auth.js";
import {
  assertNonNegativeInt,
  assertPositiveInt,
  assertValidCpus,
  assertValidMemoryLimit,
  assertValidProxyUrl,
  DEFAULT_CONTEXT_ROOT,
  DEFAULT_DOCKER_BIN,
  DEFAULT_SANDBOX_CPUS,
  DEFAULT_SANDBOX_GID,
  DEFAULT_SANDBOX_IMAGE,
  DEFAULT_SANDBOX_MAX_WARM_SESSIONS,
  DEFAULT_SANDBOX_MEMORY,
  DEFAULT_SANDBOX_NETWORK,
  DEFAULT_SANDBOX_OAUTH_VOLUME,
  DEFAULT_SANDBOX_PACKAGE_STORE_VOLUME,
  DEFAULT_SANDBOX_PIDS_LIMIT,
  DEFAULT_SANDBOX_PROXY_URL,
  DEFAULT_SANDBOX_UID,
  DEFAULT_SANDBOX_WARM_IDLE_MS,
  DEFAULT_UPLOADED_DOCS_ROOT,
  type SandboxConfig
} from "./sandboxLauncher.js";

export { DEFAULT_CONTEXT_ROOT, DEFAULT_UPLOADED_DOCS_ROOT, type SandboxConfig };

export const DEFAULT_DOC_MAX_FILE_BYTES = 25 * 1024 * 1024;
export const DEFAULT_DOC_MAX_TOTAL_BYTES = 500 * 1024 * 1024;
export const DEFAULT_SESSION_ATTACHMENTS_ROOT = "./workspace/session_attachments";

export interface AgentStorageConfig {
  /** Delete an agent's saved session after this many idle days; 0 = keep forever. */
  retentionDays: number;
  /** Orphan sweep: "on", "dry-run" (log only) or "off". */
  sweep: "on" | "dry-run" | "off";
}

export const DEFAULT_AGENT_SESSION_RETENTION_DAYS = 30;

function parseSweepMode(raw: string | undefined): AgentStorageConfig["sweep"] {
  const value = raw?.trim().toLowerCase();
  if (!value) {
    return "on";
  }
  if (value === "on" || value === "dry-run" || value === "off") {
    return value;
  }
  throw new Error(`Invalid AGENT_SESSION_SWEEP value: "${raw}" (use on, dry-run or off)`);
}

/** Plan 21: backups and archives in object storage. */
export interface StorageConfig {
  /** off = every storage job is a no-op (the default). */
  backend: StorageBackend;
  /** fs backend: the folder that plays the bucket. */
  fsRoot: string;
  /** oci backend. */
  ociBucket: string;
  ociNamespace: string | null;
  ociRegion: string | null;
  /** Hour of the day (0–23) for the nightly backup, in `backupTimeZone`. */
  backupHour: number;
  /** IANA time zone for `backupHour` (e.g. "Asia/Singapore"); null = server time. */
  backupTimeZone: string | null;
  /** Plan 26: hours between database backups besides the nightly one (0 = nightly only). */
  databaseEveryHours: number;
  /** Largest folder or volume one backup job archives; larger ones are skipped with an alert. */
  partMaxBytes: number;
  /**
   * The Docker volume holding the relay's data folder, so a backup helper container can write
   * archives the relay then uploads. Null = archive inside the relay (no helper).
   */
  workVolume: string | null;
  /** Bucket size cap; an upload that would pass it is skipped with an alert. */
  maxBytes: number;
}

export const DEFAULT_STORAGE_BACKUP_HOUR = 3;
/** 0 = the database is backed up only with the nightly set (the owner's choice: free-tier bucket). */
export const DEFAULT_STORAGE_DB_BACKUP_HOURS = 0;
/** 1 GiB: every backed-up folder and volume is far below this (plan 26). */
export const DEFAULT_STORAGE_PART_MAX_BYTES = 1024 ** 3;
export const DEFAULT_OCI_BUCKET = "relay-backups";

/** "15GB", "500MB", "1.5G", or plain bytes. Units are binary (1 GB = 1024³ bytes). */
export function parseByteSize(raw: string, name: string): number {
  const match = /^(\d+(?:\.\d+)?)\s*(B|K|KB|KIB|M|MB|MIB|G|GB|GIB|T|TB|TIB)?$/i.exec(raw.trim());
  if (!match) {
    throw new Error(`Invalid ${name} value: "${raw}" (use bytes or a size like 15GB)`);
  }
  const unit = (match[2] ?? "B").toUpperCase()[0]!;
  const power = { B: 0, K: 1, M: 2, G: 3, T: 4 }[unit as "B" | "K" | "M" | "G" | "T"];
  const bytes = Math.floor(Number(match[1]) * 1024 ** power);
  if (bytes <= 0) {
    throw new Error(`Invalid ${name} value: "${raw}" (must be above 0)`);
  }
  return bytes;
}

export function loadStorageConfig(env: NodeJS.ProcessEnv): StorageConfig {
  const rawBackend = env.STORAGE_BACKEND?.trim().toLowerCase() || "off";
  if (rawBackend !== "off" && rawBackend !== "fs" && rawBackend !== "oci") {
    throw new Error(`Invalid STORAGE_BACKEND value: "${env.STORAGE_BACKEND}" (use off, fs or oci)`);
  }
  const backupHour = parseNonNegativeIntEnv(
    env.STORAGE_BACKUP_HOUR,
    DEFAULT_STORAGE_BACKUP_HOUR,
    "STORAGE_BACKUP_HOUR"
  );
  if (backupHour > 23) {
    throw new Error(`Invalid STORAGE_BACKUP_HOUR value: "${env.STORAGE_BACKUP_HOUR}" (use 0–23)`);
  }
  const backupTimeZone = env.STORAGE_BACKUP_TIMEZONE?.trim() || null;
  if (backupTimeZone) {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: backupTimeZone });
    } catch {
      throw new Error(`Invalid STORAGE_BACKUP_TIMEZONE value: "${backupTimeZone}" (use a name like Asia/Singapore)`);
    }
  }
  return {
    backend: rawBackend,
    fsRoot: env.STORAGE_FS_ROOT?.trim() || "./data/object-store",
    ociBucket: env.OCI_BUCKET?.trim() || DEFAULT_OCI_BUCKET,
    ociNamespace: env.OCI_NAMESPACE?.trim() || null,
    ociRegion: env.OCI_REGION?.trim() || null,
    backupHour,
    backupTimeZone,
    databaseEveryHours: parseNonNegativeIntEnv(
      env.STORAGE_DB_BACKUP_HOURS,
      DEFAULT_STORAGE_DB_BACKUP_HOURS,
      "STORAGE_DB_BACKUP_HOURS"
    ),
    partMaxBytes: env.STORAGE_PART_MAX_BYTES?.trim()
      ? parseByteSize(env.STORAGE_PART_MAX_BYTES, "STORAGE_PART_MAX_BYTES")
      : DEFAULT_STORAGE_PART_MAX_BYTES,
    workVolume: env.STORAGE_WORK_VOLUME?.trim() || null,
    maxBytes: env.STORAGE_MAX_BYTES?.trim()
      ? parseByteSize(env.STORAGE_MAX_BYTES, "STORAGE_MAX_BYTES")
      : DEFAULT_STORAGE_MAX_BYTES
  };
}

export interface DocumentStorageConfig {
  maxFileBytes: number;
  maxTotalBytes: number;
}

export interface GitHubBrokerConfig {
  pat?: string;
  apiBaseUrl: string;
  authorName: string;
  authorEmail: string;
}

export interface ServerConfig {
  host: string;
  port: number;
  dbPath: string;
  reposRoot: string;
  sessionAttachmentsRoot?: string;
  /** Plan 20: cleanup of the agents' saved sessions. Absent = defaults. */
  agentStorage?: AgentStorageConfig;
  /** Plan 21: backups and archives. Absent = off. */
  storage?: StorageConfig;
  /**
   * Plan 23 B2: host prompts. The relay listens on `socketPath` for the proxy's questions and
   * signs each sandbox's proxy identity with `secret` (random per start). Absent = off.
   */
  egress?: { socketPath: string; secret: string };
  /**
   * Plan 28: brokered diagnostics and safe actions. The relay listens on `socketPath` and signs
   * each sandbox's bearer token with `secret` (random per start). Absent = off.
   */
  broker?: { socketPath: string; secret: string; adminRepos: string[] };
  auth: TailscaleAuthOptions;
  runtimeMode: RuntimeMode;
  staticDir?: string;
  sandbox?: SandboxConfig;
  documents?: DocumentStorageConfig;
  github?: GitHubBrokerConfig;
}

export interface LoadedServerConfig extends ServerConfig {
  sessionAttachmentsRoot: string;
  sandbox: SandboxConfig;
  documents: DocumentStorageConfig;
  github: GitHubBrokerConfig;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);

function parseLoopbackHost(rawHost: string | undefined): string {
  const host = rawHost?.trim() || "127.0.0.1";
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new Error(`HOST must be a loopback address (127.0.0.1, ::1, or localhost), got "${host}"`);
  }
  return host;
}

function parsePort(rawPort: string | undefined): number {
  if (!rawPort) {
    return 8787;
  }
  const parsed = Number(rawPort);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(`Invalid PORT value: "${rawPort}"`);
  }
  return parsed;
}

function parseRuntimeMode(rawMode: string | undefined): RuntimeMode {
  if (!rawMode || rawMode === "fake-acp") {
    return "fake-acp";
  }
  if (rawMode === "docker-acp") {
    return "docker-acp";
  }
  throw new Error(`Invalid RUNTIME_MODE value: "${rawMode}"`);
}

function parsePositiveIntEnv(
  rawValue: string | undefined,
  defaultValue: number,
  envName: string
): number {
  const trimmed = rawValue?.trim();
  if (!trimmed) {
    return defaultValue;
  }
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid ${envName} value: "${rawValue}"`);
  }
  return assertPositiveInt(Number(trimmed), envName);
}

function parseNonNegativeIntEnv(
  rawValue: string | undefined,
  defaultValue: number,
  envName: string
): number {
  const trimmed = rawValue?.trim();
  if (!trimmed) {
    return defaultValue;
  }
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid ${envName} value: "${rawValue}"`);
  }
  return assertNonNegativeInt(Number(trimmed), envName);
}

/** Builds default sandbox settings merged with any provided environment overrides. */
/** SANDBOX_PACKAGE_STORE_VOLUME: a volume name, "off" for none, unset for the default. */
function packageStoreVolumeFrom(env: NodeJS.ProcessEnv): { packageStoreVolume?: string } {
  const raw = env.SANDBOX_PACKAGE_STORE_VOLUME?.trim();
  if (raw?.toLowerCase() === "off") {
    return {};
  }
  return { packageStoreVolume: raw || DEFAULT_SANDBOX_PACKAGE_STORE_VOLUME };
}

/** SANDBOX_BROKER_VOLUME: a volume name, "off" for disabled (null), or default when RELAY_BROKER_SOCKET is set. */
function brokerVolumeFrom(env: NodeJS.ProcessEnv): { brokerVolume?: string | null } {
  const raw = env.SANDBOX_BROKER_VOLUME?.trim();
  if (raw?.toLowerCase() === "off") {
    return { brokerVolume: null };
  }
  if (raw) {
    return { brokerVolume: raw };
  }
  if (env.RELAY_BROKER_SOCKET?.trim()) {
    return { brokerVolume: DEFAULT_SANDBOX_BROKER_VOLUME };
  }
  return {};
}

/** Validates comma-separated repository names from RELAY_BROKER_ADMIN_REPOS. */
export function parseBrokerAdminRepos(raw: string | undefined): string[] {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return [];
  }
  const unique = new Set<string>();
  for (const part of trimmed.split(",")) {
    const repo = part.trim();
    if (!repo) continue;
    assertValidRepoName(repo);
    unique.add(repo);
  }
  return [...unique];
}

export function loadSandboxConfig(env: NodeJS.ProcessEnv = process.env): SandboxConfig {
  const configuredSkillsRoot = env.SANDBOX_SKILLS_ROOT?.trim();
  const localSkillsFallback =
    !configuredSkillsRoot &&
    fs.existsSync("./workspace/skills") &&
    fs.statSync("./workspace/skills").isDirectory()
      ? "./workspace/skills"
      : undefined;
  const skillsRoot = configuredSkillsRoot || localSkillsFallback;
  const rawExtraSkillsDirs = env.EXTRA_SKILLS_DIRS?.trim();
  const extraSkillRoots = rawExtraSkillsDirs
    ? Array.from(
        new Set(
          rawExtraSkillsDirs
            .split(/[,:]/)
            .map((item) => item.trim())
            .filter(Boolean)
        )
      )
    : undefined;
  const agyConfigDir = env.AGY_CONFIG_DIR?.trim();
  const ghToken = env.SANDBOX_GH_TOKEN?.trim();

  return {
    dockerBin: env.DOCKER_BIN?.trim() || DEFAULT_DOCKER_BIN,
    image: env.SANDBOX_IMAGE?.trim() || DEFAULT_SANDBOX_IMAGE,
    network: env.SANDBOX_NETWORK?.trim() || DEFAULT_SANDBOX_NETWORK,
    proxyUrl: assertValidProxyUrl(
      env.SANDBOX_PROXY_URL?.trim() || DEFAULT_SANDBOX_PROXY_URL,
      "SANDBOX_PROXY_URL"
    ),
    // Verification jobs only: the proxy port that also allows package registries.
    verifyProxyUrl: assertValidProxyUrl(
      env.SANDBOX_VERIFY_PROXY_URL?.trim() || "http://relay-proxy:3129",
      "SANDBOX_VERIFY_PROXY_URL"
    ),
    oauthVolume: env.SANDBOX_OAUTH_VOLUME?.trim() || DEFAULT_SANDBOX_OAUTH_VOLUME,
    ...packageStoreVolumeFrom(env),
    ...brokerVolumeFrom(env),
    ...(env.SANDBOX_TMP_SIZE?.trim()
      ? { tmpSize: assertValidMemoryLimit(env.SANDBOX_TMP_SIZE.trim(), "SANDBOX_TMP_SIZE") }
      : {}),
    ...(env.SANDBOX_TOOLBOX?.trim().toLowerCase() === "off" ? { toolbox: false } : {}),
    ...(env.SANDBOX_REPO_IMAGES?.trim().toLowerCase() === "off" ? { repoImages: false } : {}),
    ...(env.SANDBOX_REPO_SERVICES?.trim().toLowerCase() === "off" ? { repoServices: false } : {}),
    contextRoot: env.CONTEXT_ROOT?.trim() || DEFAULT_CONTEXT_ROOT,
    uploadedDocsRoot: env.UPLOADED_DOCS_ROOT?.trim() || DEFAULT_UPLOADED_DOCS_ROOT,
    ...(skillsRoot ? { skillsRoot } : {}),
    ...(extraSkillRoots && extraSkillRoots.length > 0 ? { extraSkillRoots } : {}),
    ...(agyConfigDir ? { agyConfigDir } : {}),
    ...(ghToken ? { ghToken } : {}),
    uid: parsePositiveIntEnv(env.SANDBOX_UID, DEFAULT_SANDBOX_UID, "SANDBOX_UID"),
    gid: parsePositiveIntEnv(env.SANDBOX_GID, DEFAULT_SANDBOX_GID, "SANDBOX_GID"),
    memoryLimit: assertValidMemoryLimit(
      env.SANDBOX_MEMORY?.trim() || DEFAULT_SANDBOX_MEMORY,
      "SANDBOX_MEMORY"
    ),
    cpus: assertValidCpus(env.SANDBOX_CPUS?.trim() || DEFAULT_SANDBOX_CPUS, "SANDBOX_CPUS"),
    pidsLimit: parsePositiveIntEnv(
      env.SANDBOX_PIDS_LIMIT,
      DEFAULT_SANDBOX_PIDS_LIMIT,
      "SANDBOX_PIDS_LIMIT"
    ),
    warmIdleMs: parseNonNegativeIntEnv(
      env.SANDBOX_WARM_IDLE_MS,
      DEFAULT_SANDBOX_WARM_IDLE_MS,
      "SANDBOX_WARM_IDLE_MS"
    ),
    maxWarmSessions: parsePositiveIntEnv(
      env.SANDBOX_MAX_WARM_SESSIONS,
      DEFAULT_SANDBOX_MAX_WARM_SESSIONS,
      "SANDBOX_MAX_WARM_SESSIONS"
    )
  };
}

export function loadServerConfig(env: NodeJS.ProcessEnv = process.env): LoadedServerConfig {
  const isProduction = env.NODE_ENV === "production";
  const devAuthBypass = env.DEV_AUTH_BYPASS === "true";
  const allowedTailscaleUser = normalizeTailscaleUser(env.ALLOWED_TAILSCALE_USER);

  if (isProduction && devAuthBypass) {
    throw new Error("DEV_AUTH_BYPASS cannot be enabled when NODE_ENV=production");
  }

  if (isProduction && !allowedTailscaleUser) {
    throw new Error("ALLOWED_TAILSCALE_USER must be set when NODE_ENV=production");
  }

  const staticDir = env.STATIC_DIR?.trim();

  return {
    host: parseLoopbackHost(env.HOST),
    port: parsePort(env.PORT),
    dbPath: env.DB_PATH?.trim() || "./data/relay.db",
    reposRoot: env.REPOS_ROOT?.trim() || "./workspace/repos",
    sessionAttachmentsRoot:
      env.SESSION_ATTACHMENTS_ROOT?.trim() || DEFAULT_SESSION_ATTACHMENTS_ROOT,
    agentStorage: {
      retentionDays: parseNonNegativeIntEnv(
        env.AGENT_SESSION_RETENTION_DAYS,
        DEFAULT_AGENT_SESSION_RETENTION_DAYS,
        "AGENT_SESSION_RETENTION_DAYS"
      ),
      sweep: parseSweepMode(env.AGENT_SESSION_SWEEP)
    },
    storage: loadStorageConfig(env),
    ...(env.RELAY_EGRESS_SOCKET?.trim()
      ? { egress: { socketPath: env.RELAY_EGRESS_SOCKET.trim(), secret: randomBytes(32).toString("hex") } }
      : {}),
    ...(env.RELAY_BROKER_SOCKET?.trim()
      ? {
          broker: {
            socketPath: env.RELAY_BROKER_SOCKET.trim(),
            secret: randomBytes(32).toString("hex"),
            adminRepos: parseBrokerAdminRepos(env.RELAY_BROKER_ADMIN_REPOS)
          }
        }
      : {}),
    auth: {
      allowedTailscaleUser,
      isProduction,
      devAuthBypass,
      devAuthUser: normalizeTailscaleUser(env.DEV_AUTH_USER) || DEFAULT_DEV_AUTH_USER
    },
    runtimeMode: parseRuntimeMode(env.RUNTIME_MODE?.trim()),
    sandbox: loadSandboxConfig(env),
    documents: {
      maxFileBytes: parsePositiveIntEnv(
        env.DOC_MAX_FILE_BYTES,
        DEFAULT_DOC_MAX_FILE_BYTES,
        "DOC_MAX_FILE_BYTES"
      ),
      maxTotalBytes: parsePositiveIntEnv(
        env.DOC_MAX_TOTAL_BYTES,
        DEFAULT_DOC_MAX_TOTAL_BYTES,
        "DOC_MAX_TOTAL_BYTES"
      )
    },
    github: {
      ...(env.GITHUB_PAT?.trim() ? { pat: env.GITHUB_PAT.trim() } : {}),
      apiBaseUrl: (env.GITHUB_API_BASE_URL?.trim() || "https://api.github.com").replace(/\/+$/, ""),
      authorName: env.GIT_AUTHOR_NAME?.trim() || "System Relay Agent",
      authorEmail: env.GIT_AUTHOR_EMAIL?.trim() || "relay@local"
    },
    ...(staticDir ? { staticDir } : {})
  };
}
