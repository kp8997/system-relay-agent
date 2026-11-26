import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { DEFAULT_ALLOWED_PROXY_HOSTS } from "../../proxy/allowlist.js";
import {
  DEFAULT_PROVIDER_ID,
  type ProviderMeta,
  type ProviderSettingFieldSchema
} from "../../shared/chat.js";
import {
  ProviderSettingsError,
  type AgentProviderAdapter,
  type ProviderAuthFileStat,
  type ProviderLaunchContext,
  type ProviderLaunchSpec,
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

export interface CreateAgyProviderOptions {
  defaultImage?: string;
  defaultOAuthVolume?: string;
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

  return {
    id: AGY_PROVIDER_ID,
    displayName: "Antigravity CLI (agy)",
    transport: "acp",
    supportsSettings: true,
    supportsSlashCommands: true,
    allowedEgressHosts: AGY_ALLOWED_EGRESS_HOSTS,
    settingsSchema: AGY_ALLOWED_SETTINGS_SCHEMA,
    settingsPathLabel: `${AGY_CONTAINER_CONFIG_DIR}/settings.json`,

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
