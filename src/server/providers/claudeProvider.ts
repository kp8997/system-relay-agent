import { CLAUDE_ALLOWED_PROXY_HOSTS } from "../../proxy/allowlist.js";
import {
  ClaudeUsageApiError,
  fetchClaudeOAuthUsage,
  parseClaudeUsageMarkdown,
  runClaudeUsageProbe,
  otherKnownWindows,
  rateLimitBuckets
} from "./claudeUsage.js";
import type {
  AgentRateLimitInfo,
  ProviderSettingFieldSchema,
  ProviderSettingValue
} from "../../shared/chat.js";
import {
  ProviderSettingsError,
  type AgentProviderAdapter,
  type ProviderCredentialResolution,
  type ProviderLaunchContext,
  type ProviderLaunchSpec,
  type ProviderQuotaContext,
  type RememberedPlanStore,
  type ProviderQuotaSnapshot,
  type ProviderSettingsContext,
  type ProviderSettingsStore,
  type ProviderStatusContext,
  type ProviderStatusSnapshot
} from "./types.js";

/**
 * Claude Code over ACP, through the pinned `@agentclientprotocol/claude-agent-acp` adapter
 * (installed in the sandbox image). Wire protocol probed against v0.107.0:
 *  - initialize advertises no authMethods; sign-in comes from the environment;
 *  - session/new returns `mode`, `model` and `effort` (category thought_level) config options;
 *    the default mode is `auto` (Claude decides permissions), which the relay overrides to
 *    `default` so every permission reaches the user's approval cards;
 *  - permission requests use `session/request_permission`;
 *  - AskUserQuestion arrives as an `elicitation/create` form when the client declares
 *    `elicitation.form` (the relay does);
 *  - extra folders are passed as `additionalDirectories` on session/new.
 */

export const CLAUDE_PROVIDER_ID = "claude";
export const CLAUDE_DEFAULT_CONFIG_VOLUME = "system-relay-claude-config";
export const CLAUDE_CONTAINER_CONFIG_DIR = "/home/relay-agent/.claude";
export const CLAUDE_LIMITS_PENDING_NOTE =
  "Press Refresh to read Claude's 5-hour and weekly limits. It runs one short Claude turn on the cheapest model, which counts a little against your limits.";
export const CLAUDE_WARM_UP_NO_LIMITS_NOTE =
  "Claude Code didn't report plan limits, even after a short turn.";
/** A plan reading stays on screen this long without another Refresh (unless a window resets). */
const LAST_PLAN_MAX_AGE_MS = 12 * 3_600_000;
export const CLAUDE_SKILLS_CONTAINER_DIR = `${CLAUDE_CONTAINER_CONFIG_DIR}/skills`;
/** Subscription token from `claude setup-token` (Pro/Max plan). Preferred. */
export const CLAUDE_OAUTH_TOKEN_ENV_KEY = "CLAUDE_CODE_OAUTH_TOKEN";
/** Pay-per-use API key. Used when no subscription token is set. */
export const CLAUDE_API_KEY_ENV_KEY = "ANTHROPIC_API_KEY";

export const CLAUDE_SETTINGS_STORE_KEY = "provider_settings:claude";

export const CLAUDE_ALLOWED_SETTINGS_SCHEMA: readonly ProviderSettingFieldSchema[] = [
  {
    key: "thinkingMode",
    label: "Thinking Mode",
    description:
      "Controls Claude adaptive thinking or fixed thinking token budgets (MAX_THINKING_TOKENS).",
    type: "select",
    defaultValue: "adaptive",
    options: [
      { value: "adaptive", label: "Adaptive (Default)" },
      { value: "disabled", label: "Disabled" },
      { value: "16000", label: "Fixed 16k tokens" },
      { value: "32000", label: "Fixed 32k tokens" }
    ]
  },
  {
    key: "thinkingDisplay",
    label: "Thinking Display",
    description: "Whether thinking traces are summarized or omitted in Claude Code responses.",
    type: "select",
    defaultValue: "summarized",
    options: [
      { value: "summarized", label: "Summarized (Default)" },
      { value: "omitted", label: "Omitted" }
    ]
  },
  {
    key: "autoCompact",
    label: "Auto-Compact Context",
    description:
      "Automatically compact long conversations before hitting the context window ceiling.",
    type: "boolean",
    defaultValue: true
  }
];

export const CLAUDE_ALLOWED_SETTING_KEYS: readonly string[] = CLAUDE_ALLOWED_SETTINGS_SCHEMA.map(
  (field) => field.key
);

const CLAUDE_SETTINGS_SCHEMA_MAP = new Map(
  CLAUDE_ALLOWED_SETTINGS_SCHEMA.map((field) => [field.key, field])
);

const FORBIDDEN_SETTING_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isValidClaudeSettingValue(
  field: ProviderSettingFieldSchema,
  value: unknown
): value is string | boolean {
  if (field.type === "boolean") {
    return typeof value === "boolean";
  }
  if (typeof value !== "string") {
    return false;
  }
  return field.options ? field.options.some((opt) => opt.value === value) : value.trim().length > 0;
}

function filterClaudeSettings(raw: Record<string, unknown>): Record<string, ProviderSettingValue> {
  const result: Record<string, ProviderSettingValue> = {};
  for (const field of CLAUDE_ALLOWED_SETTINGS_SCHEMA) {
    if (!Object.prototype.hasOwnProperty.call(raw, field.key)) {
      continue;
    }
    const candidate = raw[field.key];
    if (isValidClaudeSettingValue(field, candidate)) {
      result[field.key] = candidate;
    }
  }
  return result;
}

export interface CreateClaudeProviderOptions {
  defaultImage?: string;
  configVolume?: string;
  /** Durable key/value store (relay_settings) so Claude runtime settings survive restarts and reach sandbox launches. */
  settingsStore?: ProviderSettingsStore;
  /** Override the `/usage` probe (tests). */
  usageProbe?: typeof runClaudeUsageProbe;
  /** Override the OAuth usage endpoint call (tests). */
  usageApi?: typeof fetchClaudeOAuthUsage;
}

export function createClaudeProviderAdapter(
  options: CreateClaudeProviderOptions = {}
): AgentProviderAdapter {
  const configVolume = options.configVolume?.trim() || CLAUDE_DEFAULT_CONFIG_VOLUME;
  const fallbackMap = new Map<string, string>();
  const defaultStore: ProviderSettingsStore = options.settingsStore ?? {
    get: (key) => fallbackMap.get(key) ?? null,
    set: (key, value) => {
      fallbackMap.set(key, value);
    }
  };
  const readStoredSettings = (store: ProviderSettingsStore): Record<string, ProviderSettingValue> => {
    const raw = store.get(CLAUDE_SETTINGS_STORE_KEY);
    if (!raw || !raw.trim()) {
      return {};
    }
    try {
      const parsed = JSON.parse(raw) as unknown;
      return isPlainRecord(parsed) ? filterClaudeSettings(parsed) : {};
    } catch {
      return {};
    }
  };
  /** The last real plan reading (from a Refresh), shown on normal loads so they cost nothing. */
  // In memory unless the relay passes a store that survives restarts (ctx.rememberedPlan).
  let memoryPlan: { snapshot: ProviderQuotaSnapshot; at: number } | null = null;
  const memoryStore: RememberedPlanStore = {
    get: () => memoryPlan,
    set: (value) => {
      memoryPlan = value;
    }
  };
  const lastPlanIfCurrent = (plans: RememberedPlanStore): ProviderQuotaSnapshot | null => {
    const lastPlan = plans.get();
    if (!lastPlan || Date.now() - lastPlan.at > LAST_PLAN_MAX_AGE_MS) {
      return null;
    }
    // Once a window has reset, its percentage is wrong: ask for a new Refresh instead.
    const now = Date.now();
    const reset = lastPlan.snapshot.groups.some((group) =>
      group.buckets.some((bucket) => bucket.resetAt && Date.parse(bucket.resetAt) <= now)
    );
    return reset ? null : lastPlan.snapshot;
  };

  return {
    id: CLAUDE_PROVIDER_ID,
    displayName: "Claude Code",
    transport: "acp",
    supportsSettings: true,
    supportsSlashCommands: true,
    supportsQuota: true,
    allowedEgressHosts: CLAUDE_ALLOWED_PROXY_HOSTS,
    settingsSchema: CLAUDE_ALLOWED_SETTINGS_SCHEMA,
    settingsPathLabel: "Relay database (applied via Claude sandbox environment)",

    credentials: {
      envKeys: [CLAUDE_OAUTH_TOKEN_ENV_KEY, CLAUDE_API_KEY_ENV_KEY],
      resolve(env): ProviderCredentialResolution | null {
        const oauthToken = env[CLAUDE_OAUTH_TOKEN_ENV_KEY]?.trim();
        const apiKey = env[CLAUDE_API_KEY_ENV_KEY]?.trim();
        if (oauthToken) {
          return {
            seedFiles: [],
            // Only one credential reaches the sandbox, so Claude Code never sees a conflict.
            containerSecrets: { [CLAUDE_OAUTH_TOKEN_ENV_KEY]: oauthToken },
            usedEnvKeys: [CLAUDE_OAUTH_TOKEN_ENV_KEY],
            warnings: apiKey
              ? [
                  `Both ${CLAUDE_OAUTH_TOKEN_ENV_KEY} and ${CLAUDE_API_KEY_ENV_KEY} are set; using the subscription token.`
                ]
              : []
          };
        }
        if (apiKey) {
          return {
            seedFiles: [],
            containerSecrets: { [CLAUDE_API_KEY_ENV_KEY]: apiKey },
            usedEnvKeys: [CLAUDE_API_KEY_ENV_KEY],
            warnings: []
          };
        }
        return null;
      }
    },

    // Claude Code files transcripts by working directory: projects/<cwd as -path->/<id>.jsonl,
    // plus a <id>/ folder for subagent transcripts.
    sessionStorage: () => ({
      volume: configVolume,
      sessionPaths: ["projects/*/{id}.jsonl", "projects/*/{id}"],
      indexGlob: "projects/*/*.jsonl",
      indexSuffix: ".jsonl"
    }),

    buildLaunchSpec(ctx: ProviderLaunchContext): ProviderLaunchSpec {
      const image = ctx.image?.trim() || options.defaultImage?.trim();
      const savedSettings = readStoredSettings(defaultStore);
      const thinkingMode =
        typeof savedSettings.thinkingMode === "string" ? savedSettings.thinkingMode : undefined;
      const thinkingDisplay =
        typeof savedSettings.thinkingDisplay === "string" ? savedSettings.thinkingDisplay : undefined;
      const autoCompact =
        typeof savedSettings.autoCompact === "boolean" ? savedSettings.autoCompact : undefined;

      const env: Record<string, string> = {
        // The sandbox root is read-only: keep ~/.claude.json inside the config volume.
        CLAUDE_CONFIG_DIR: CLAUDE_CONTAINER_CONFIG_DIR,
        CLAUDE_AGENT_ACP_PROTOCOL: "v1",
        DISABLE_TELEMETRY: "1",
        DISABLE_ERROR_REPORTING: "1",
        DISABLE_AUTOUPDATER: "1",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1"
      };
      if (thinkingMode === "disabled") {
        env.MAX_THINKING_TOKENS = "0";
      } else if (thinkingMode === "16000" || thinkingMode === "32000") {
        env.MAX_THINKING_TOKENS = thinkingMode;
      }
      if (thinkingDisplay === "summarized" || thinkingDisplay === "omitted") {
        env.CLAUDE_CODE_THINKING_DISPLAY = thinkingDisplay;
      }
      if (autoCompact === false) {
        env.DISABLE_COMPACT = "1";
      }

      return {
        ...(image ? { image } : {}),
        command: ["claude-agent-acp"],
        volumeMounts: [`${configVolume}:${CLAUDE_CONTAINER_CONFIG_DIR}:rw`],
        env,
        skillsContainerDir: CLAUDE_SKILLS_CONTAINER_DIR,
        ...(ctx.addDirs.length > 0 ? { additionalDirectories: [...ctx.addDirs] } : {})
      };
    },

    extractProviderMeta: () => null,

    async getQuotaSnapshot(ctx: ProviderQuotaContext): Promise<ProviderQuotaSnapshot> {
      const fetchedAt = new Date().toISOString();
      const plans = ctx.rememberedPlan ?? memoryStore;
      if (ctx.runtimeMode !== "docker-acp") {
        return {
          status: "unsupported",
          groups: [],
          source: "none",
          fetchedAt,
          summaryNote: "Claude usage is read from the sandbox in docker-acp mode."
        };
      }
      const credentials = this.credentials?.resolve(process.env, {}) ?? null;
      if (!credentials || Object.keys(credentials.containerSecrets).length === 0) {
        return {
          status: "unauthenticated",
          groups: [],
          source: "none",
          fetchedAt,
          error: `Add ${CLAUDE_OAUTH_TOKEN_ENV_KEY} or ${CLAUDE_API_KEY_ENV_KEY} to the relay's .env.`
        };
      }
      if (!credentials.containerSecrets[CLAUDE_OAUTH_TOKEN_ENV_KEY]) {
        return {
          status: "unsupported",
          groups: [],
          source: "none",
          fetchedAt,
          summaryNote: "API keys bill per use: there are no 5-hour or weekly plan limits to show."
        };
      }
      // Preferred: Anthropic's usage endpoint answers the 5-hour and weekly windows together,
      // without a sandbox or model tokens. Live turns only report the window nearest its limit.
      const oauthToken = credentials.containerSecrets[CLAUDE_OAUTH_TOKEN_ENV_KEY];
      let apiFailure: string | null = null;
      try {
        const buckets = await (options.usageApi ?? fetchClaudeOAuthUsage)({
          token: oauthToken,
          ...(ctx.signal ? { signal: ctx.signal } : {})
        });
        if (buckets.length > 0) {
          return {
            status: "available",
            tier: ctx.cachedTier ?? null,
            groups: [{ id: "claude-plan", name: "Claude plan", models: [], buckets }],
            source: "api",
            fetchedAt,
            summaryNote: "From Anthropic's plan usage endpoint (no model tokens used)."
          };
        }
        apiFailure = "Anthropic's usage endpoint returned no plan windows.";
      } catch (error) {
        apiFailure =
          error instanceof ClaudeUsageApiError && (error.httpStatus === 401 || error.httpStatus === 403)
            ? `Anthropic's usage endpoint refused this token (${error.httpStatus}).`
            : error instanceof Error
              ? error.message.slice(0, 200)
              : "Anthropic's usage endpoint failed.";
      }
      if (!ctx.refresh) {
        const remembered = lastPlanIfCurrent(plans);
        if (remembered) {
          return {
            ...remembered,
            summaryNote: "From your last Refresh (one short Claude turn). Press Refresh for current numbers."
          };
        }
      }
      const image = ctx.image?.trim() || options.defaultImage?.trim() || "system-relay-sandbox:latest";
      const secretNames = Object.keys(credentials.containerSecrets);
      const args = [
        "run", "--rm", "-i", "--init",
        "--user", `${ctx.uid ?? 1001}:${ctx.gid ?? 1001}`,
        "--read-only", "--tmpfs", "/tmp:rw,noexec,nosuid,size=64m",
        "--memory", "512m", "--memory-swap", "512m", "--cpus", "1", "--pids-limit", "128",
        "--cap-drop=ALL", "--security-opt=no-new-privileges:true",
        "--network", ctx.network ?? "system-relay-internal",
        "-e", `HOME=/home/relay-agent`,
        "-e", `CLAUDE_CONFIG_DIR=${CLAUDE_CONTAINER_CONFIG_DIR}`,
        "-e", "CLAUDE_AGENT_ACP_PROTOCOL=v1",
        "-e", "DISABLE_TELEMETRY=1", "-e", "DISABLE_ERROR_REPORTING=1", "-e", "DISABLE_AUTOUPDATER=1",
        ...(ctx.proxyUrl
          ? ["-e", `HTTP_PROXY=${ctx.proxyUrl}`, "-e", `HTTPS_PROXY=${ctx.proxyUrl}`, "-e", `https_proxy=${ctx.proxyUrl}`]
          : []),
        ...secretNames.flatMap((name) => ["-e", name]),
        "-v", `${configVolume}:${CLAUDE_CONTAINER_CONFIG_DIR}:rw`,
        "-w", "/tmp",
        image,
        "claude-agent-acp"
      ];
      try {
        const reported: AgentRateLimitInfo[] = [];
        const markdown = await (options.usageProbe ?? runClaudeUsageProbe)({
          command: ctx.dockerBin ?? "docker",
          args,
          env: { ...process.env, ...credentials.containerSecrets },
          // Only on Refresh: one short turn first, so Claude Code has plan limits to report.
          warmUp: Boolean(ctx.refresh),
          timeoutMs: ctx.refresh ? 120_000 : 30_000,
          onRateLimit: (info) => {
            reported.push(info);
            ctx.onRateLimit?.(info);
          }
        });
        const parsed = parseClaudeUsageMarkdown(markdown);
        if (parsed.groups.length === 0 && reported.length > 0) {
          // Plan 26: /usage had nothing, but the warm-up turn itself reported the limit nearest
          // to running out. Those are current numbers: show them as the plan reading.
          const buckets = [...rateLimitBuckets(reported), ...otherKnownWindows(reported, ctx.knownRateLimits ?? [])];
          const snapshot: ProviderQuotaSnapshot = {
            status: "available",
            tier: parsed.subscription
              ? { id: `claude-${parsed.subscription}`, name: `Claude ${parsed.subscription}` }
              : (ctx.cachedTier ?? null),
            groups: [{ id: "claude-plan", name: "Claude plan", models: [], buckets }],
            source: "cli_usage",
            fetchedAt,
            summaryNote: `From one short Claude turn just now. Claude reports only the window closest to its limit (${rateLimitBuckets(
              reported
            )
              .map((bucket) => bucket.label)
              .join(", ")}).`
          };
          plans.set({ snapshot, at: Date.now() });
          return snapshot;
        }
        if (parsed.groups.length === 0) {
          // Claude Code learns plan limits from its own API responses, so a fresh probe session
          // (no requests yet) answers /usage without them. Limits reported during real turns
          // are filled in by the relay's usage fallback.
          return {
            status: "unsupported",
            tier: parsed.subscription ? { id: `claude-${parsed.subscription}`, name: `Claude ${parsed.subscription}` } : null,
            groups: [],
            source: "cli_usage",
            fetchedAt,
            summaryNote: ctx.refresh ? CLAUDE_WARM_UP_NO_LIMITS_NOTE : CLAUDE_LIMITS_PENDING_NOTE,
            // Shown on the relay's fallback card (limits from turns): what to do, or why it failed.
            // The endpoint's refusal of setup tokens is expected, so it isn't the headline.
            error: ctx.refresh
              ? `${CLAUDE_WARM_UP_NO_LIMITS_NOTE}${apiFailure ? ` (${apiFailure})` : ""}`
              : "press Refresh to read it (one short Claude turn on the cheapest model)."
          };
        }
        const snapshot: ProviderQuotaSnapshot = {
          status: "available",
          tier: parsed.subscription ? { id: `claude-${parsed.subscription}`, name: `Claude ${parsed.subscription}` } : null,
          groups: parsed.groups,
          source: "cli_usage",
          fetchedAt,
          summaryNote: ctx.refresh
            ? "From Claude Code's /usage after one short turn on the cheapest model (it counts a little against your limits)."
            : "From Claude Code's /usage (no model tokens used)."
        };
        plans.set({ snapshot, at: Date.now() });
        return snapshot;
      } catch (error) {
        return {
          status: "error",
          groups: [],
          source: "cli_usage",
          fetchedAt,
          error: `${apiFailure ? `${apiFailure} ` : ""}${
            error instanceof Error ? error.message.slice(0, 300) : "Claude usage probe failed"
          }`
        };
      }
    },

    async getAllowlistedSettings(
      ctx: ProviderSettingsContext
    ): Promise<Record<string, ProviderSettingValue>> {
      return readStoredSettings(ctx.settingsStore ?? defaultStore);
    },

    async updateAllowlistedSettings(
      ctx: ProviderSettingsContext,
      patch: Record<string, unknown>
    ): Promise<Record<string, ProviderSettingValue>> {
      if (!isPlainRecord(patch)) {
        throw new ProviderSettingsError("invalid_setting", "Settings payload must be an object", 400);
      }
      const keys = Object.getOwnPropertyNames(patch);
      if (keys.length === 0) {
        throw new ProviderSettingsError(
          "invalid_setting",
          "At least one setting must be provided",
          400
        );
      }
      for (const key of keys) {
        if (FORBIDDEN_SETTING_KEYS.has(key)) {
          throw new ProviderSettingsError(
            "invalid_setting",
            `Setting key "${key}" is forbidden`,
            400
          );
        }
        const field = CLAUDE_SETTINGS_SCHEMA_MAP.get(key);
        if (!field) {
          throw new ProviderSettingsError(
            "invalid_setting",
            `Setting key "${key}" is not in the allowlist (${CLAUDE_ALLOWED_SETTING_KEYS.join(", ")})`,
            400
          );
        }
        const value = patch[key];
        if (value !== null && !isValidClaudeSettingValue(field, value)) {
          throw new ProviderSettingsError(
            "invalid_setting",
            `Invalid value for setting "${key}"`,
            400
          );
        }
      }

      const store = ctx.settingsStore ?? defaultStore;
      const merged: Record<string, unknown> = { ...readStoredSettings(store) };
      for (const key of keys) {
        if (patch[key] === null) {
          delete merged[key];
        } else {
          merged[key] = patch[key];
        }
      }
      const filtered = filterClaudeSettings(merged);
      store.set(CLAUDE_SETTINGS_STORE_KEY, JSON.stringify(filtered));
      return filtered;
    },

    async getStatusSnapshot(ctx: ProviderStatusContext): Promise<ProviderStatusSnapshot> {
      const hasCredential = Boolean(
        process.env[CLAUDE_OAUTH_TOKEN_ENV_KEY]?.trim() || process.env[CLAUDE_API_KEY_ENV_KEY]?.trim()
      );
      return {
        providerId: CLAUDE_PROVIDER_ID,
        version: ctx.cachedAgentVersion ?? null,
        auth: {
          authenticated: hasCredential,
          accountLabel: process.env[CLAUDE_OAUTH_TOKEN_ENV_KEY]?.trim()
            ? "Subscription (Pro/Max)"
            : hasCredential
              ? "API key"
              : undefined,
          files: []
        },
        details: {
          configDirConfigured: true
        }
      };
    }
  };
}
