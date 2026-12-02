import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { DEFAULT_ALLOWED_PROXY_HOSTS } from "../../proxy/allowlist.js";
import {
  DEFAULT_PROVIDER_ID,
  type ProviderMeta,
  type ProviderQuotaBucket,
  type ProviderQuotaGroup,
  type ProviderSettingFieldSchema,
  type QuotaWindowKind
} from "../../shared/chat.js";
import {
  ProviderSettingsError,
  type AgentProviderAdapter,
  type ProviderAuthFileStat,
  type ProviderLaunchContext,
  type ProviderLaunchSpec,
  type ProviderQuotaContext,
  type ProviderQuotaSnapshot,
  type ProviderSettingsContext,
  type ProviderStatusContext,
  type ProviderStatusSnapshot
} from "./types.js";

const execFileAsync = promisify(execFile);

export const AGY_PROVIDER_ID = DEFAULT_PROVIDER_ID;
export const AGY_DEFAULT_OAUTH_VOLUME = "system-relay-gemini-oauth";
export const AGY_CONTAINER_HOME_DIR = "/home/relay-agent";
export const AGY_CONTAINER_CONFIG_DIR = `${AGY_CONTAINER_HOME_DIR}/.gemini`;
export const AGY_SKILLS_CONTAINER_DIR = `${AGY_CONTAINER_CONFIG_DIR}/config/skills`;
export const AGY_ALLOWED_EGRESS_HOSTS: readonly string[] = DEFAULT_ALLOWED_PROXY_HOSTS;
/** `.env` key: base64 of `antigravity-cli/antigravity-oauth-token` from an existing login. */
export const AGY_OAUTH_TOKEN_ENV_KEY = "AGY_OAUTH_TOKEN_B64";

/** Decode a base64 credential; null when it isn't base64 or decodes to nothing. */
export function decodeBase64Credential(raw: string): string | null {
  const compact = raw.replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(compact)) {
    return null;
  }
  const decoded = Buffer.from(compact.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
  return decoded.trim().length > 0 ? decoded : null;
}

export const AGY_CREDENTIAL_STAT_FILES = [
  "antigravity-cli/antigravity-oauth-token",
  "gemini-credentials.json"
] as const;

export const AGY_ALLOWED_SETTINGS_SCHEMA: readonly ProviderSettingFieldSchema[] = [
  {
    key: "agentMode",
    label: "Default Agent Mode",
    description: "Default execution permission mode configured in settings.json.",
    type: "select",
    options: [
      { value: "default", label: "Default" },
      { value: "plan", label: "Plan" },
      { value: "accept-edits", label: "Accept Edits" },
      { value: "auto", label: "Auto" }
    ]
  },
  {
    key: "toolPermission",
    label: "Tool Permission",
    description: "Approval strictness for workspace and tool calls.",
    type: "select",
    options: [
      { value: "prompt", label: "Prompt before risky tools" },
      { value: "workspace", label: "Auto-approve workspace edits" },
      { value: "strict", label: "Strict (read-only)" }
    ]
  },
  {
    key: "enableTerminalSandbox",
    label: "Terminal Sandbox",
    description: "Keep shell commands isolated inside the provider sandbox.",
    type: "boolean"
  },
  {
    key: "modelProvider",
    label: "Auth / Model Provider",
    description: "Non-secret authentication backend identifier.",
    type: "select",
    options: [
      { value: "oauth-personal", label: "Google AI (Personal OAuth)" },
      { value: "oauth-business", label: "Gemini Enterprise" },
      { value: "gemini-api-key", label: "Gemini API Key" },
      { value: "agent-platform", label: "Agent Platform (Vertex AI)" }
    ]
  }
];

export const AGY_ALLOWED_SETTING_KEYS: readonly string[] = AGY_ALLOWED_SETTINGS_SCHEMA.map(
  (field) => field.key
);

const AGY_SETTINGS_SCHEMA_MAP = new Map(
  AGY_ALLOWED_SETTINGS_SCHEMA.map((field) => [field.key, field])
);

const FORBIDDEN_SETTING_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export type QuotaExecImpl = (
  file: string,
  args: string[],
  options: { timeout: number; maxBuffer: number; signal?: AbortSignal }
) => Promise<{ stdout: string; stderr?: string }>;

export interface CreateAgyProviderOptions {
  defaultImage?: string;
  defaultOAuthVolume?: string;
  quotaExecImpl?: QuotaExecImpl;
}

const DEFAULT_QUOTA_IMAGE = "system-relay-sandbox:latest";
const DEFAULT_QUOTA_NETWORK = "system-relay-internal";
const DEFAULT_QUOTA_PROXY_URL = "http://relay-proxy:3128";
const DEFAULT_QUOTA_UID = 1001;
const DEFAULT_QUOTA_GID = 1001;
const DEFAULT_QUOTA_TIMEOUT_MS = 20_000;

function validateQuotaNonFlagOption(value: string, name: string): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith("-") || trimmed.includes("\0") || trimmed.includes("\n") || trimmed.includes("\r")) {
    throw new Error(`Invalid ${name} quota sandbox option`);
  }
  return trimmed;
}

function validateQuotaProxyUrl(value: string): string {
  const trimmed = validateQuotaNonFlagOption(value, "proxyUrl");
  const parsed = new URL(trimmed);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Invalid proxyUrl protocol: "${parsed.protocol}"`);
  }
  return trimmed;
}

function validateQuotaNonNegativeInt(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`Invalid ${name} value: ${value}`);
  }
  return value;
}

function slugifyGroupName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || "default";
}

function normalizeQuotaWindow(rawWindow: unknown, fallbackText = ""): QuotaWindowKind {
  const token = `${typeof rawWindow === "string" ? rawWindow : ""} ${fallbackText}`.toLowerCase();
  if (token.includes("5h") || token.includes("5-hour") || token.includes("5 hour")) {
    return "5h";
  }
  if (token.includes("weekly") || token.includes("week") || token.includes("7d")) {
    return "weekly";
  }
  if (token.includes("daily") || token.includes("day") || token.includes("24h")) {
    return "daily";
  }
  if (token.includes("monthly") || token.includes("month") || token.includes("30d")) {
    return "monthly";
  }
  if (token.includes("burst")) {
    return "burst";
  }
  if (token.includes("credit")) {
    return "credits";
  }
  return "custom";
}

function extractModelsFromGroupDescription(description?: string): string[] {
  if (!description) {
    return [];
  }
  const match = /models within this group:\s*([^\n]+)/i.exec(description);
  const rawList = match ? match[1]! : "";
  if (!rawList) {
    return [];
  }
  return rawList
    .split(/[,;]+/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

/**
 * Parses structured JSON output from `agy -p /usage --output-format json --print-timeout 15s`.
 */
export function parseAgyUsageCommandJson(
  stdout: string,
  cachedTier?: ProviderMeta["tier"] | null,
  fetchedAt = new Date().toISOString()
): ProviderQuotaSnapshot | null {
  const trimmed = stdout.trim();
  if (!trimmed) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    const startIdx = trimmed.indexOf("{");
    const endIdx = trimmed.lastIndexOf("}");
    if (startIdx === -1 || endIdx <= startIdx) {
      return null;
    }
    try {
      parsed = JSON.parse(trimmed.slice(startIdx, endIdx + 1));
    } catch {
      return null;
    }
  }

  if (!isPlainRecord(parsed)) {
    return null;
  }

  const commandObj = isPlainRecord(parsed.command) ? parsed.command : null;
  const dataObj =
    (commandObj && isPlainRecord(commandObj.data) ? commandObj.data : null) ??
    (isPlainRecord(parsed.data) ? parsed.data : null) ??
    (Array.isArray(parsed.groups) ? parsed : null);

  if (!dataObj || !Array.isArray(dataObj.groups)) {
    return null;
  }

  const summaryNote =
    typeof dataObj.description === "string" && dataObj.description.trim().length > 0
      ? dataObj.description.trim()
      : null;

  const groups: ProviderQuotaGroup[] = [];
  for (const rawGroup of dataObj.groups) {
    if (!isPlainRecord(rawGroup)) {
      continue;
    }
    const name =
      typeof rawGroup.name === "string" && rawGroup.name.trim().length > 0
        ? rawGroup.name.trim()
        : "Model Group";
    const description =
      typeof rawGroup.description === "string" && rawGroup.description.trim().length > 0
        ? rawGroup.description.trim()
        : undefined;
    const explicitModels = Array.isArray(rawGroup.models)
      ? rawGroup.models.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      : [];
    const models =
      explicitModels.length > 0 ? explicitModels : extractModelsFromGroupDescription(description);

    const rawBuckets = Array.isArray(rawGroup.buckets) ? rawGroup.buckets : [];
    const buckets: ProviderQuotaBucket[] = [];
    for (let idx = 0; idx < rawBuckets.length; idx += 1) {
      const rawBucket = rawBuckets[idx];
      if (!isPlainRecord(rawBucket)) {
        continue;
      }
      const label =
        typeof rawBucket.name === "string" && rawBucket.name.trim().length > 0
          ? rawBucket.name.trim()
          : typeof rawBucket.label === "string" && rawBucket.label.trim().length > 0
            ? rawBucket.label.trim()
            : `Quota ${idx + 1}`;
      const bucketDesc =
        typeof rawBucket.description === "string" && rawBucket.description.trim().length > 0
          ? rawBucket.description.trim()
          : undefined;
      const windowKind = normalizeQuotaWindow(
        rawBucket.window,
        `${label} ${typeof rawBucket.id === "string" ? rawBucket.id : ""}`
      );
      const rawFrac = rawBucket.remaining_fraction ?? rawBucket.remainingFraction;
      const remainingFraction =
        typeof rawFrac === "number" && Number.isFinite(rawFrac)
          ? Math.max(0, Math.min(1, rawFrac))
          : null;
      const resetAt =
        typeof rawBucket.reset_time === "string" && rawBucket.reset_time.trim().length > 0
          ? rawBucket.reset_time.trim()
          : typeof rawBucket.resetAt === "string" && rawBucket.resetAt.trim().length > 0
            ? rawBucket.resetAt.trim()
            : null;
      const id =
        typeof rawBucket.id === "string" && rawBucket.id.trim().length > 0
          ? rawBucket.id.trim()
          : `${slugifyGroupName(name)}-${windowKind}-${idx}`;

      buckets.push({
        id,
        label,
        window: windowKind,
        ...(typeof rawBucket.window === "string" && rawBucket.window.trim().length > 0
          ? { windowLabel: rawBucket.window.trim() }
          : {}),
        remainingFraction,
        resetAt,
        ...(bucketDesc ? { description: bucketDesc } : {})
      });
    }

    groups.push({
      id:
        typeof rawGroup.id === "string" && rawGroup.id.trim().length > 0
          ? rawGroup.id.trim()
          : slugifyGroupName(name),
      name,
      ...(description ? { description } : {}),
      models,
      buckets
    });
  }

  return {
    status: "available",
    tier: cachedTier ?? null,
    summaryNote,
    groups,
    source: "cli_usage",
    fetchedAt,
    error: null
  };
}

/**
 * Fallback TSV/text parser in case an `agy` version emits tab-separated quota lines.
 */
export function parseAgyUsageTextFallback(
  stdout: string,
  cachedTier?: ProviderMeta["tier"] | null,
  fetchedAt = new Date().toISOString()
): ProviderQuotaSnapshot | null {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const groupMap = new Map<string, ProviderQuotaGroup>();

  for (const line of lines) {
    const parts = line.split("\t").map((part) => part.trim());
    if (parts.length < 3) {
      continue;
    }
    const groupName = parts[0]!;
    const windowToken = parts[1]!;
    const percentToken = parts[2]!;
    const resetAt = parts[3] && parts[3].length > 0 ? parts[3] : null;
    const pctMatch = /(\d+(?:\.\d+)?)\s*%/.exec(percentToken);
    if (!pctMatch) {
      continue;
    }
    const frac = Math.max(0, Math.min(1, Number.parseFloat(pctMatch[1]!) / 100));
    const windowKind = normalizeQuotaWindow(windowToken, windowToken);
    const groupId = slugifyGroupName(groupName);
    let group = groupMap.get(groupId);
    if (!group) {
      group = {
        id: groupId,
        name: groupName,
        models: [],
        buckets: []
      };
      groupMap.set(groupId, group);
    }
    group.buckets.push({
      id: `${groupId}-${windowKind}-${group.buckets.length}`,
      label: windowToken,
      window: windowKind,
      windowLabel: windowToken,
      remainingFraction: frac,
      resetAt
    });
  }

  if (groupMap.size === 0) {
    return null;
  }

  return {
    status: "available",
    tier: cachedTier ?? null,
    summaryNote: null,
    groups: [...groupMap.values()],
    source: "cli_usage",
    fetchedAt,
    error: null
  };
}

function isAuthErrorText(text: string): boolean {
  return /(unauthenticated|unauthorized|not logged in|oauth|credentials|sign in|login required|401)/i.test(
    text
  );
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Extracts Antigravity subscription tier metadata (`_meta.antigravity.tier`) from
 * ACP `session/new` responses into a normalized `ProviderMeta` payload.
 */
export function extractAgyProviderMeta(
  _initResult: unknown,
  newSessionResult: unknown
): ProviderMeta | null {
  if (!isPlainRecord(newSessionResult) || !isPlainRecord(newSessionResult._meta)) {
    return null;
  }
  const antigravity = newSessionResult._meta.antigravity;
  if (!isPlainRecord(antigravity) || !isPlainRecord(antigravity.tier)) {
    return null;
  }
  const rawTier = antigravity.tier;
  const id = typeof rawTier.id === "string" ? rawTier.id.trim() : "";
  const name = typeof rawTier.name === "string" ? rawTier.name.trim() : "";
  if (!id || !name) {
    return null;
  }
  const upgradeUri =
    typeof rawTier.upgradeUri === "string" && rawTier.upgradeUri.trim().length > 0
      ? rawTier.upgradeUri.trim()
      : undefined;

  return {
    tier: {
      id,
      name,
      ...(upgradeUri ? { upgradeUri } : {})
    }
  };
}

function statCredentialFile(configDir: string, relativePath: string): ProviderAuthFileStat {
  const fullPath = path.join(configDir, relativePath);
  try {
    const stat = fs.statSync(fullPath);
    if (!stat.isFile()) {
      return { path: relativePath, exists: false };
    }
    return {
      path: relativePath,
      exists: true,
      sizeBytes: stat.size,
      modifiedAt: stat.mtime.toISOString()
    };
  } catch {
    return { path: relativePath, exists: false };
  }
}

function readActiveGoogleAccount(configDir: string): string | undefined {
  const accountsPath = path.join(configDir, "google_accounts.json");
  try {
    const raw = fs.readFileSync(accountsPath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (isPlainRecord(parsed) && typeof parsed.active === "string") {
      const trimmed = parsed.active.trim();
      return trimmed.length > 0 ? trimmed : undefined;
    }
  } catch {
    // Non-critical optional metadata file.
  }
  return undefined;
}

function isValidFieldValue(field: ProviderSettingFieldSchema, value: unknown): value is string | boolean {
  if (field.type === "boolean") {
    return typeof value === "boolean";
  }
  if (typeof value !== "string") {
    return false;
  }
  if (field.options && field.options.length > 0) {
    return field.options.some((opt) => opt.value === value);
  }
  return value.trim().length > 0;
}

function filterAllowlistedSettings(raw: Record<string, unknown>): Record<string, string | boolean> {
  const result: Record<string, string | boolean> = {};
  for (const field of AGY_ALLOWED_SETTINGS_SCHEMA) {
    if (!Object.prototype.hasOwnProperty.call(raw, field.key)) {
      continue;
    }
    const candidate = raw[field.key];
    if (isValidFieldValue(field, candidate)) {
      result[field.key] = candidate;
    }
  }
  return result;
}

function readSettingsJsonObject(settingsFilePath: string): Record<string, unknown> {
  if (!fs.existsSync(settingsFilePath)) {
    return {};
  }
  const rawText = fs.readFileSync(settingsFilePath, "utf8");
  const trimmed = rawText.trim();
  if (!trimmed) {
    return {};
  }
  const parsed = JSON.parse(trimmed) as unknown;
  if (!isPlainRecord(parsed)) {
    throw new Error("settings.json root must be a JSON object");
  }
  return parsed;
}

async function resolveAgyCliVersion(ctx: ProviderStatusContext): Promise<string | null> {
  const cached = ctx.cachedAgentVersion?.trim();
  if (cached) {
    return cached;
  }
  if (ctx.runtimeMode === "fake-acp") {
    return null;
  }
  const dockerBin = ctx.dockerBin?.trim();
  const image = ctx.image?.trim();
  if (!dockerBin || !image) {
    return null;
  }
  try {
    const { stdout } = await execFileAsync(
      dockerBin,
      ["run", "--rm", "--network", "none", image, "agy", "--version"],
      { timeout: 5_000, maxBuffer: 64 * 1024 }
    );
    const firstLine = stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean);
    return firstLine ?? null;
  } catch {
    return null;
  }
}

/**
 * Creates the built-in `agy` CLI provider adapter (`agy acp --stdio --disable-telemetry`).
 */
export function createAgyProviderAdapter(
  options: CreateAgyProviderOptions = {}
): AgentProviderAdapter {
  const fallbackOAuthVolume = options.defaultOAuthVolume?.trim() || AGY_DEFAULT_OAUTH_VOLUME;
  const runQuotaExec: QuotaExecImpl =
    options.quotaExecImpl ??
    (async (file, args, execOpts) => {
      const result = execOpts.signal
        ? await execFileAsync(file, args, {
            encoding: "utf8",
            timeout: execOpts.timeout,
            maxBuffer: execOpts.maxBuffer,
            signal: execOpts.signal
          })
        : await execFileAsync(file, args, {
            encoding: "utf8",
            timeout: execOpts.timeout,
            maxBuffer: execOpts.maxBuffer
          });
      return {
        stdout: String(result.stdout),
        stderr: String(result.stderr)
      };
    });

  return {
    id: AGY_PROVIDER_ID,
    displayName: "Antigravity CLI (agy)",
    transport: "acp",
    supportsSettings: true,
    supportsSlashCommands: true,
    supportsQuota: true,
    allowedEgressHosts: AGY_ALLOWED_EGRESS_HOSTS,
    settingsSchema: AGY_ALLOWED_SETTINGS_SCHEMA,
    settingsPathLabel: `${AGY_CONTAINER_CONFIG_DIR}/settings.json`,

    credentials: {
      envKeys: [AGY_OAUTH_TOKEN_ENV_KEY],
      resolve(env, ctx) {
        const raw = env[AGY_OAUTH_TOKEN_ENV_KEY]?.trim();
        if (!raw) {
          return null;
        }
        const decoded = decodeBase64Credential(raw);
        if (!decoded) {
          return {
            seedFiles: [],
            containerSecrets: {},
            usedEnvKeys: [AGY_OAUTH_TOKEN_ENV_KEY],
            warnings: [`${AGY_OAUTH_TOKEN_ENV_KEY} is not valid base64 of the token file`]
          };
        }
        return {
          volume: ctx.oauthVolume?.trim() || fallbackOAuthVolume,
          mountPath: AGY_CONTAINER_CONFIG_DIR,
          seedFiles: [
            { relativePath: AGY_CREDENTIAL_STAT_FILES[0], contents: decoded, mode: 0o600 }
          ],
          containerSecrets: {},
          usedEnvKeys: [AGY_OAUTH_TOKEN_ENV_KEY],
          warnings: []
        };
      }
    },

    // Antigravity keeps one SQLite file per conversation plus a "brain" folder (plans, generated
    // files, screenshots) under the same ID.
    sessionStorage: (ctx) => ({
      volume: ctx.oauthVolume?.trim() || fallbackOAuthVolume,
      sessionPaths: [
        "antigravity-cli/conversations/{id}.db",
        "antigravity-cli/conversations/{id}.db-*",
        "antigravity-cli/brain/{id}"
      ],
      indexGlob: "antigravity-cli/conversations/*.db",
      indexSuffix: ".db",
      // Debug logs (11 MB of 60 MB) and scratch files: nothing a restore needs.
      backupExclude: ["antigravity-cli/log", "tmp"]
    }),

    buildLaunchSpec(ctx: ProviderLaunchContext): ProviderLaunchSpec {
      const oauthVolume = ctx.oauthVolume?.trim() || fallbackOAuthVolume;
      const image = ctx.image?.trim() || options.defaultImage?.trim();
      const command = ["agy", "acp", "--stdio", "--disable-telemetry"];
      for (const dir of ctx.addDirs) {
        command.push("--add-dir", dir);
      }

      return {
        ...(image ? { image } : {}),
        command,
        volumeMounts: [`${oauthVolume}:${AGY_CONTAINER_CONFIG_DIR}:rw`],
        env: {
          AGY_CLI_DISABLE_AUTO_UPDATE: "true"
        },
        skillsContainerDir: AGY_SKILLS_CONTAINER_DIR
      };
    },

    extractProviderMeta: extractAgyProviderMeta,

    async getStatusSnapshot(ctx: ProviderStatusContext): Promise<ProviderStatusSnapshot> {
      const configDir = ctx.configHostDir?.trim();
      const configDirExists = Boolean(configDir && fs.existsSync(configDir));
      const files: ProviderAuthFileStat[] = configDirExists && configDir
        ? AGY_CREDENTIAL_STAT_FILES.map((relPath) => statCredentialFile(configDir, relPath))
        : AGY_CREDENTIAL_STAT_FILES.map((relPath) => ({ path: relPath, exists: false }));
      const accountLabel =
        configDirExists && configDir ? readActiveGoogleAccount(configDir) : undefined;
      const version = await resolveAgyCliVersion(ctx);
      const authenticated = files.some((entry) => entry.exists);

      return {
        providerId: AGY_PROVIDER_ID,
        version,
        auth: {
          authenticated,
          ...(accountLabel ? { accountLabel } : {}),
          files
        },
        tier: ctx.cachedTier ?? null,
        details: {
          configDirConfigured: Boolean(configDir),
          configDirExists
        }
      };
    },

    async getQuotaSnapshot(ctx: ProviderQuotaContext): Promise<ProviderQuotaSnapshot> {
      const fetchedAt = new Date().toISOString();
      if (ctx.runtimeMode === "fake-acp") {
        const fiveHourReset = new Date(Date.now() + 4 * 3_600_000 + 13 * 60_000).toISOString();
        const weeklyReset = new Date(Date.now() + (5 * 24 + 23) * 3_600_000).toISOString();
        return {
          status: "available",
          tier: ctx.cachedTier ?? { id: "g1-pro-tier", name: "Google AI Pro" },
          summaryNote:
            "Quotas are shared across model pools with rolling 5-hour and weekly reset windows (fake-acp mock).",
          groups: [
            {
              id: "gemini-models",
              name: "Gemini Models",
              models: ["gemini-2.5-pro", "gemini-2.5-flash", "gemini-3-pro"],
              buckets: [
                {
                  id: "gemini-5h",
                  label: "5h",
                  window: "5h",
                  windowLabel: "5h",
                  remainingFraction: 0.86,
                  resetAt: fiveHourReset
                },
                {
                  id: "gemini-weekly",
                  label: "weekly",
                  window: "weekly",
                  windowLabel: "weekly",
                  remainingFraction: 0.94,
                  resetAt: weeklyReset
                }
              ]
            },
            {
              id: "claude-and-gpt-models",
              name: "Claude and GPT models",
              models: ["claude-sonnet-4.5", "claude-opus-4.5", "gpt-oss-120b"],
              buckets: [
                {
                  id: "claude-gpt-5h",
                  label: "5h",
                  window: "5h",
                  windowLabel: "5h",
                  remainingFraction: 0.72,
                  resetAt: fiveHourReset
                },
                {
                  id: "claude-gpt-weekly",
                  label: "weekly",
                  window: "weekly",
                  windowLabel: "weekly",
                  remainingFraction: 0.68,
                  resetAt: weeklyReset
                }
              ]
            }
          ],
          source: "mock",
          fetchedAt,
          error: null
        };
      }

      let dockerBin: string;
      let image: string;
      let network: string;
      let proxyUrl: string;
      let oauthVolume: string;
      let uid: number;
      let gid: number;
      try {
        dockerBin = validateQuotaNonFlagOption(ctx.dockerBin?.trim() || "docker", "dockerBin");
        image = validateQuotaNonFlagOption(
          ctx.image?.trim() || options.defaultImage?.trim() || DEFAULT_QUOTA_IMAGE,
          "image"
        );
        network = validateQuotaNonFlagOption(
          ctx.network?.trim() || DEFAULT_QUOTA_NETWORK,
          "network"
        );
        proxyUrl = validateQuotaProxyUrl(ctx.proxyUrl?.trim() || DEFAULT_QUOTA_PROXY_URL);
        oauthVolume = validateQuotaNonFlagOption(
          ctx.oauthVolume?.trim() || fallbackOAuthVolume,
          "oauthVolume"
        );
        uid = validateQuotaNonNegativeInt(ctx.uid ?? DEFAULT_QUOTA_UID, "uid");
        gid = validateQuotaNonNegativeInt(ctx.gid ?? DEFAULT_QUOTA_GID, "gid");
      } catch (err) {
        return {
          status: "error",
          tier: ctx.cachedTier ?? null,
          summaryNote: null,
          groups: [],
          source: "cli_usage",
          fetchedAt,
          error: err instanceof Error ? err.message : "Invalid quota sandbox configuration."
        };
      }

      const args = [
        "run",
        "--rm",
        "--init",
        "--user",
        `${uid}:${gid}`,
        "--read-only",
        "--tmpfs",
        "/tmp:rw,noexec,nosuid,size=64m",
        "--memory",
        "512m",
        "--memory-swap",
        "512m",
        "--cpus",
        "1",
        "--pids-limit",
        "128",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges:true",
        "--network",
        network,
        "-e",
        `HOME=${AGY_CONTAINER_HOME_DIR}`,
        "-e",
        "XDG_CONFIG_HOME=/tmp/.config",
        "-e",
        "XDG_CACHE_HOME=/tmp/.cache",
        "-e",
        "XDG_STATE_HOME=/tmp/.local/state",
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
        "no_proxy=",
        "-e",
        "AGY_CLI_DISABLE_AUTO_UPDATE=true",
        "-v",
        `${oauthVolume}:${AGY_CONTAINER_CONFIG_DIR}:rw`,
        image,
        "agy",
        "-p",
        "/usage",
        "--output-format",
        "json",
        "--print-timeout",
        "15s"
      ];

      try {
        const { stdout, stderr } = await runQuotaExec(dockerBin, args, {
          timeout: DEFAULT_QUOTA_TIMEOUT_MS,
          maxBuffer: 512 * 1024,
          signal: ctx.signal
        });
        const combined = `${stdout}\n${stderr ?? ""}`;
        const parsed =
          parseAgyUsageCommandJson(stdout, ctx.cachedTier, fetchedAt) ??
          parseAgyUsageTextFallback(stdout, ctx.cachedTier, fetchedAt);
        if (parsed) {
          return parsed;
        }
        if (isAuthErrorText(combined)) {
          return {
            status: "unauthenticated",
            tier: ctx.cachedTier ?? null,
            summaryNote: null,
            groups: [],
            source: "cli_usage",
            fetchedAt,
            error: "Antigravity OAuth credentials are missing or expired."
          };
        }
        return {
          status: "error",
          tier: ctx.cachedTier ?? null,
          summaryNote: null,
          groups: [],
          source: "cli_usage",
          fetchedAt,
          error: "Unable to parse quota output from `agy -p /usage`."
        };
      } catch (err) {
        const errObj =
          typeof err === "object" && err !== null
            ? (err as { message?: unknown; stderr?: unknown; stdout?: unknown })
            : null;
        const errMessage =
          typeof errObj?.message === "string"
            ? errObj.message
            : typeof err === "string"
              ? err
              : "";
        const errStderr = typeof errObj?.stderr === "string" ? errObj.stderr : "";
        const errStdout = typeof errObj?.stdout === "string" ? errObj.stdout : "";
        const details = `${errMessage} ${errStderr} ${errStdout}`;
        if (isAuthErrorText(details)) {
          return {
            status: "unauthenticated",
            tier: ctx.cachedTier ?? null,
            summaryNote: null,
            groups: [],
            source: "cli_usage",
            fetchedAt,
            error: "Antigravity OAuth credentials are missing or expired."
          };
        }
        return {
          status: "error",
          tier: ctx.cachedTier ?? null,
          summaryNote: null,
          groups: [],
          source: "cli_usage",
          fetchedAt,
          error: errMessage || "Quota query failed."
        };
      }
    },

    async getAllowlistedSettings(
      ctx: ProviderSettingsContext
    ): Promise<Record<string, string | boolean>> {
      const configDir = ctx.configHostDir?.trim();
      if (!configDir || !fs.existsSync(configDir)) {
        return {};
      }
      const settingsPath = path.join(configDir, "settings.json");
      try {
        const parsed = readSettingsJsonObject(settingsPath);
        return filterAllowlistedSettings(parsed);
      } catch (error) {
        const message = error instanceof Error ? error.message : "Failed to read settings.json";
        throw new ProviderSettingsError("config_unavailable", message, 422);
      }
    },

    async updateAllowlistedSettings(
      ctx: ProviderSettingsContext,
      patch: Record<string, unknown>
    ): Promise<Record<string, string | boolean>> {
      if (!isPlainRecord(patch)) {
        throw new ProviderSettingsError("invalid_setting", "Settings payload must be an object", 400);
      }
      const keys = Object.getOwnPropertyNames(patch);
      if (keys.length === 0) {
        throw new ProviderSettingsError("invalid_setting", "At least one setting must be provided", 400);
      }

      for (const key of keys) {
        if (FORBIDDEN_SETTING_KEYS.has(key)) {
          throw new ProviderSettingsError(
            "invalid_setting",
            `Setting key "${key}" is forbidden`,
            400
          );
        }
        const field = AGY_SETTINGS_SCHEMA_MAP.get(key);
        if (!field) {
          throw new ProviderSettingsError(
            "invalid_setting",
            `Setting key "${key}" is not in the allowlist (${AGY_ALLOWED_SETTING_KEYS.join(", ")})`,
            400
          );
        }
        const value = patch[key];
        if (!isValidFieldValue(field, value)) {
          throw new ProviderSettingsError(
            "invalid_setting",
            `Invalid value for setting "${key}"`,
            400
          );
        }
      }

      const configDir = ctx.configHostDir?.trim();
      if (!configDir || !fs.existsSync(configDir)) {
        throw new ProviderSettingsError(
          "config_unavailable",
          "Provider config directory (AGY_CONFIG_DIR) is not mounted on host",
          422
        );
      }

      const settingsPath = path.join(configDir, "settings.json");
      let existingRaw: Record<string, unknown> = {};
      try {
        existingRaw = readSettingsJsonObject(settingsPath);
      } catch (error) {
        const message = error instanceof Error ? error.message : "Invalid existing settings.json";
        throw new ProviderSettingsError("config_unavailable", message, 422);
      }

      const merged: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(existingRaw)) {
        if (!FORBIDDEN_SETTING_KEYS.has(k)) {
          merged[k] = v;
        }
      }
      for (const key of keys) {
        merged[key] = patch[key];
      }

      const tempPath = path.join(configDir, `.settings.json.tmp.${process.pid}.${Date.now()}`);
      fs.writeFileSync(tempPath, `${JSON.stringify(merged, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o644
      });
      fs.renameSync(tempPath, settingsPath);

      return filterAllowlistedSettings(merged);
    }
  };
}
