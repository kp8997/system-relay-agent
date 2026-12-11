import { execFile } from "node:child_process";
import net from "node:net";
import { promisify } from "node:util";
import type {
  AgentRateLimitInfo,
  ProviderAuthStatus,
  ProviderCapabilitiesResponse,
  ProviderImageStatus,
  ProviderProxyStatus,
  ProviderQuotaResponse,
  ProviderSettingsResponse,
  ProviderStatusResponse,
  ProviderWarmPoolStatus,
  RecyclePoolRequest,
  RecyclePoolResponse,
  WarmPoolEntryStatus
} from "../shared/chat.js";
import {
  extractSupportsImagePrompt,
  LiveAcpConnection,
  resolveFakeAcpScriptPath,
  type AcpCapabilitiesSnapshot,
  type AcpProcessSpec,
  type AgentRuntime
} from "./acpRuntime.js";
import { loadSandboxConfig, type ServerConfig } from "./config.js";
import type { ProviderCredentialState } from "./credentialSeeder.js";
import type { RelayDatabase } from "./db.js";
import {
  ProviderRegistryError,
  ProviderSettingsError,
  type AgentProviderAdapter,
  type ProviderQuotaContext,
  type ProviderQuotaSnapshot,
  type RememberedPlanStore,
  type ProviderRegistry,
  type ProviderStatusSnapshot
} from "./providers/index.js";
import { rateLimitStatusLabel } from "./providers/claudeUsage.js";
import { buildDockerSandboxArgs, type SandboxConfig } from "./sandboxLauncher.js";
import { listAllSkills, resolveProviderSkillsDir } from "./skillsManager.js";

const execFileAsync = promisify(execFile);

export type ProviderControlErrorCode =
  | "not_found"
  | "probe_failed"
  | "bad_request"
  | "config_rejected";

export class ProviderControlError extends Error {
  readonly code: ProviderControlErrorCode;
  readonly status: 400 | 404 | 422 | 502;

  constructor(
    code: ProviderControlErrorCode,
    message: string,
    status: 400 | 404 | 422 | 502
  ) {
    super(message);
    this.name = "ProviderControlError";
    this.code = code;
    this.status = status;
  }
}

export interface CreateProviderControlOptions {
  config: ServerConfig;
  providerRegistry: ProviderRegistry;
  runtime?: AgentRuntime;
  db?: RelayDatabase;
  /** `.env` sign-in state per provider (from the credential seeder). */
  getCredentialState?: (providerId: string) => ProviderCredentialState | null;
  probeProcessSpecBuilder?: (provider: AgentProviderAdapter | { id: string }) => AcpProcessSpec;
  probeTimeoutMs?: number;
  proxyProbe?: (proxyUrl: string) => Promise<ProviderProxyStatus>;
  imageInspector?: (dockerBin: string, image: string) => Promise<ProviderImageStatus>;
  quotaFetcher?: (
    adapter: AgentProviderAdapter,
    ctx: ProviderQuotaContext
  ) => Promise<ProviderQuotaSnapshot>;
  quotaCacheTtlMs?: number;
}

export interface ProviderControl {
  recordCapabilities(providerId: string, snapshot: AcpCapabilitiesSnapshot): void;
  /** Plan window status an agent reported during a live turn (used when no probe answer). */
  noteRateLimit?(providerId: string, info: AgentRateLimitInfo): void;
  /** When the agent's exhausted usage window resets (latest live report), if known. */
  latestRateLimitReset?(providerId: string): string | null;
  invalidateCapabilities?(providerId?: string): void;
  getCachedCapabilities(providerId: string): ProviderCapabilitiesResponse | null;
  getCapabilities(
    providerId: string,
    options?: { refresh?: boolean }
  ): Promise<ProviderCapabilitiesResponse>;
  getStatus(providerId: string): Promise<ProviderStatusResponse>;
  getQuota(
    providerId: string,
    options?: { refresh?: boolean }
  ): Promise<ProviderQuotaResponse>;
  invalidateQuota?(providerId?: string): void;
  recyclePool(providerId: string, request?: RecyclePoolRequest): Promise<RecyclePoolResponse>;
  getSettings(providerId: string): Promise<ProviderSettingsResponse>;
  updateSettings(
    providerId: string,
    patch: Record<string, unknown>
  ): Promise<ProviderSettingsResponse>;
}

const DEFAULT_PROBE_TIMEOUT_MS = 20_000;
const DEFAULT_PROXY_PROBE_TIMEOUT_MS = 1_500;
const DEFAULT_IMAGE_INSPECT_TIMEOUT_MS = 3_000;
const DEFAULT_QUOTA_CACHE_TTL_MS = 60_000;

async function defaultProbeTcpProxy(proxyUrl: string): Promise<ProviderProxyStatus> {
  let host: string;
  let port: number;
  try {
    const parsed = new URL(proxyUrl);
    host = parsed.hostname;
    port = parsed.port ? Number.parseInt(parsed.port, 10) : parsed.protocol === "https:" ? 443 : 80;
  } catch (error) {
    return {
      proxyUrl,
      healthy: false,
      latencyMs: null,
      error: error instanceof Error ? error.message : "Invalid proxy URL"
    };
  }

  const startedAt = Date.now();
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    let settled = false;

    const finish = (result: ProviderProxyStatus) => {
      if (settled) {
        return;
      }
      settled = true;
      socket.destroy();
      resolve(result);
    };

    socket.setTimeout(DEFAULT_PROXY_PROBE_TIMEOUT_MS);
    socket.once("connect", () => {
      finish({
        proxyUrl,
        healthy: true,
        latencyMs: Math.max(0, Date.now() - startedAt),
        error: null
      });
    });
    socket.once("timeout", () => {
      finish({
        proxyUrl,
        healthy: false,
        latencyMs: null,
        error: "Proxy connection timed out"
      });
    });
    socket.once("error", (err) => {
      finish({
        proxyUrl,
        healthy: false,
        latencyMs: null,
        error: err.message
      });
    });
  });
}

async function defaultInspectDockerImage(
  dockerBin: string,
  image: string
): Promise<ProviderImageStatus> {
  try {
    const { stdout } = await execFileAsync(
      dockerBin,
      ["image", "inspect", image, "--format", "{{.Id}}|{{.Created}}"],
      { timeout: DEFAULT_IMAGE_INSPECT_TIMEOUT_MS, maxBuffer: 64 * 1024 }
    );
    const line = stdout.trim();
    const [imageId, createdAt] = line.split("|");
    return {
      image,
      available: true,
      imageId: imageId?.trim() || null,
      createdAt: createdAt?.trim() || null,
      error: null
    };
  } catch (error) {
    return {
      image,
      available: false,
      imageId: null,
      createdAt: null,
      error: error instanceof Error ? error.message : "Docker image inspect failed"
    };
  }
}

function describeCredentialSource(
  state: ProviderCredentialState | null,
  authenticated: boolean
): Pick<
  ProviderAuthStatus,
  "source" | "envKeys" | "usedEnvKeys" | "credentialError" | "credentialWarnings"
> {
  const source: ProviderAuthStatus["source"] =
    state?.source === "env" && !state.error ? "env" : authenticated ? "volume" : "none";
  return {
    source,
    envKeys: state?.envKeys ?? [],
    usedEnvKeys: state?.usedEnvKeys ?? [],
    credentialError: state?.error ?? null,
    credentialWarnings: state?.warnings ?? []
  };
}

export function createProviderControl(options: CreateProviderControlOptions): ProviderControl {
  const {
    config,
    providerRegistry,
    runtime,
    db,
    probeProcessSpecBuilder,
    proxyProbe,
    imageInspector,
    quotaFetcher
  } = options;
  const probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const quotaCacheTtlMs = options.quotaCacheTtlMs ?? DEFAULT_QUOTA_CACHE_TTL_MS;
  const cache = new Map<string, Omit<ProviderCapabilitiesResponse, "cached">>();
  const quotaCache = new Map<string, { expiresAt: number; response: ProviderQuotaResponse }>();
  /** Refresh never joins a normal load already running: that one can't carry fresh numbers. */
  const inFlightQuotaByProvider = new Map<string, { promise: Promise<ProviderQuotaResponse>; refresh: boolean; token: object }>();
  /** Bumped on every Refresh, so a normal load that started earlier doesn't cache over it. */
  const quotaGeneration = new Map<string, number>();
  /** Plan 26: the last full plan reading per agent, in relay_settings so deploys don't lose it. */
  const rememberedPlanFor = (providerId: string): RememberedPlanStore => {
    const key = `last_plan:${providerId}`;
    let memory: ReturnType<RememberedPlanStore["get"]> = null;
    return {
      get: () => {
        if (memory) return memory;
        try {
          const stored = db?.getRelaySetting(key);
          const parsed = stored ? (JSON.parse(stored) as ReturnType<RememberedPlanStore["get"]>) : null;
          memory = parsed && typeof parsed.at === "number" && parsed.snapshot ? parsed : null;
        } catch {
          memory = null;
        }
        return memory;
      },
      set: (value) => {
        memory = value;
        try {
          db?.setRelaySetting(key, JSON.stringify(value));
        } catch {
          // Best effort: the in-memory copy still serves this process.
        }
      }
    };
  };
  const rememberedPlans = new Map<string, RememberedPlanStore>();
  const liveRateLimits = new Map<string, Map<string, AgentRateLimitInfo & { seenAt: number }>>();
  /** Plan windows reported during turns, kept in relay_settings so a restart doesn't lose them. */
  const liveRateLimitKey = (providerId: string) => `live_rate_limits:${providerId}`;
  const liveRateLimitsFor = (providerId: string): Map<string, AgentRateLimitInfo & { seenAt: number }> => {
    let byWindow = liveRateLimits.get(providerId);
    if (byWindow) {
      return byWindow;
    }
    byWindow = new Map();
    try {
      const stored = db?.getRelaySetting(liveRateLimitKey(providerId));
      const parsed = stored ? (JSON.parse(stored) as unknown) : null;
      if (Array.isArray(parsed)) {
        for (const entry of parsed as Array<AgentRateLimitInfo & { seenAt: number }>) {
          if (entry && typeof entry.label === "string" && typeof entry.seenAt === "number") {
            byWindow.set(entry.label, entry);
          }
        }
      }
    } catch {
      // Unreadable or closed: start empty.
    }
    liveRateLimits.set(providerId, byWindow);
    return byWindow;
  };

  /**
   * When the agent's own usage source can't answer, show what we do know: plan windows the agent
   * reported during recent turns, plus this relay's own token totals (clearly labelled estimates).
   */
  const formatAge = (ms: number): string => {
    const minutes = Math.max(1, Math.round(ms / 60_000));
    if (minutes < 60) return `${minutes} min`;
    const hours = Math.round(minutes / 60);
    return hours < 48 ? `${hours} h` : `${Math.round(hours / 24)} days`;
  };

  const withUsageFallback = (response: ProviderQuotaResponse): ProviderQuotaResponse => {
    if (response.status === "available") {
      return response;
    }
    const groups: ProviderQuotaResponse["groups"] = [];
    const now = Date.now();
    const live = [...liveRateLimitsFor(response.providerId).values()].filter(
      (info) => now - info.seenAt < 7 * 24 * 3_600_000 && (!info.resetsAt || Date.parse(info.resetsAt) > now)
    );
    if (live.length > 0) {
      groups.push({
        id: "live-rate-limits",
        name: "Reported during recent turns",
        // Each turn carries only the window closest to its limit, so one may be missing.
        ...(live.some((info) => info.window === "weekly")
          ? {}
          : {
              description:
                "Claude reports only the window closest to its limit during a turn; the weekly window shows here once Claude reports it."
            }),
        models: [],
        buckets: live.map((info) => ({
          id: `live-${info.label.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
          label: info.label,
          window: info.window,
          windowLabel: info.window === "5h" ? "5h" : "Weekly",
          remainingFraction:
            info.utilization === null ? null : Math.max(0, Math.round((100 - info.utilization) * 100) / 10_000),
          usedValue: info.utilization,
          limitValue: info.utilization === null ? null : 100,
          unit: "%",
          resetAt: info.resetsAt,
          ...(rateLimitStatusLabel(info) ? { statusLabel: rateLimitStatusLabel(info) } : {}),
          // Turns don't always carry a percentage, but they always carry a status. Plan 26: say
          // how old the report is; usage only grows until the reset, so an old one reads low.
          description: [
            info.status === "rejected"
              ? "Limit reached"
              : info.utilization !== null
                ? undefined
                : info.status === "allowed_warning"
                  ? "Close to the limit (no percentage reported)"
                  : info.status === "allowed"
                    ? "Within the limit (no percentage reported)"
                    : undefined,
            `As of ${formatAge(now - info.seenAt)} ago; press Refresh for now`
          ]
            .filter(Boolean)
            .join(". ")
        }))
      });
    }
    if (db) {
      const iso = (ms: number) => new Date(now - ms).toISOString();
      const fiveHours = db.sumTurnUsageSince(response.providerId, iso(5 * 3_600_000));
      const week = db.sumTurnUsageSince(response.providerId, iso(7 * 24 * 3_600_000));
      if (week.turns > 0) {
        groups.push({
          id: "relay-estimate",
          name: "Estimate from this relay's turns",
          description: "Tokens used by this relay only; not your plan's remaining quota.",
          models: [],
          buckets: [
            { id: "estimate-5h", label: "Last 5 hours", window: "5h", windowLabel: "5h", remainingFraction: null, usedValue: fiveHours.totalTokens, unit: "tokens" },
            { id: "estimate-7d", label: "Last 7 days", window: "weekly", windowLabel: "Weekly", remainingFraction: null, usedValue: week.totalTokens, unit: "tokens" }
          ]
        });
      }
    }
    if (groups.length === 0) {
      return response;
    }
    if (response.error) {
      // Visible on the card, not only in the collapsed note: why the full plan view is missing.
      const first = groups[0]!;
      first.description = [`Full plan usage unavailable: ${response.error}`, first.description].filter(Boolean).join(" ");
    }
    return {
      ...response,
      status: "available",
      source: live.length > 0 ? "api" : "estimate",
      groups,
      summaryNote: `${response.error ? `${response.error} ` : ""}Showing ${
        live.length > 0 ? "limits reported during recent turns" : "estimates"
      } instead.`,
      error: null
    };
  };

  const resolveSandbox = (): SandboxConfig => config.sandbox ?? loadSandboxConfig({});

  const buildWarmPoolStatus = (providerId: string, sandbox: SandboxConfig): ProviderWarmPoolStatus => {
    const now = Date.now();
    const entries: WarmPoolEntryStatus[] = (runtime?.getPoolSnapshot?.() ?? [])
      .filter((entry) => entry.providerId === providerId)
      .map((entry) => {
        const parsedLastUsed = Date.parse(entry.lastUsedAt);
        const idleMs = Number.isFinite(parsedLastUsed) ? Math.max(0, now - parsedLastUsed) : 0;
        const sessionTitle = db?.getSession(entry.sessionId)?.session.title ?? null;
        return {
          ...entry,
          sessionTitle,
          idleMs
        };
      });

    return {
      activeCount: entries.length,
      maxWarmSessions: sandbox.maxWarmSessions,
      warmIdleMs: sandbox.warmIdleMs,
      entries
    };
  };

  const rethrowSettingsError = (error: unknown): never => {
    if (error instanceof ProviderSettingsError) {
      throw new ProviderControlError(
        error.code === "unsupported" ? "bad_request" : "config_rejected",
        error.message,
        error.status
      );
    }
    throw error;
  };

  const toResponse = (
    snapshot: Omit<ProviderCapabilitiesResponse, "cached">,
    cached: boolean
  ): ProviderCapabilitiesResponse => ({
    ...snapshot,
    cached
  });

  const requireAdapter = (providerId: string) => {
    try {
      return providerRegistry.require(providerId);
    } catch (error) {
      if (error instanceof ProviderRegistryError && error.code === "not_found") {
        throw new ProviderControlError("not_found", `Unknown provider "${providerId}"`, 404);
      }
      throw error;
    }
  };

  return {
    recordCapabilities(providerId: string, snapshot: AcpCapabilitiesSnapshot): void {
      const existing = cache.get(providerId);
      const mergedCommands =
        snapshot.availableCommands.length > 0
          ? snapshot.availableCommands
          : (existing?.availableCommands ?? []);
      const mergedAvailableModels =
        (snapshot.availableModels?.length ?? 0) > 0
          ? snapshot.availableModels
          : existing?.availableModels;
      cache.set(providerId, {
        providerId,
        agentInfo: snapshot.agentInfo,
        agentCapabilities: snapshot.agentCapabilities,
        supportsImagePrompt: extractSupportsImagePrompt(snapshot.agentCapabilities),
        authMethods: snapshot.authMethods,
        configOptions: snapshot.configOptions,
        modes: snapshot.modes,
        currentModeId: snapshot.currentModeId,
        ...(mergedAvailableModels ? { availableModels: mergedAvailableModels } : {}),
        availableCommands: mergedCommands,
        providerMeta: snapshot.providerMeta ?? existing?.providerMeta ?? null,
        fetchedAt: snapshot.fetchedAt
      });
    },

    invalidateCapabilities(providerId?: string): void {
      if (providerId) {
        cache.delete(providerId);
      } else {
        cache.clear();
      }
    },

    getCachedCapabilities(providerId: string): ProviderCapabilitiesResponse | null {
      const fromCache = cache.get(providerId);
      if (fromCache) {
        return toResponse(fromCache, true);
      }
      const fromRuntime = runtime?.getCachedCapabilities?.(providerId);
      if (fromRuntime) {
        this.recordCapabilities(providerId, fromRuntime);
        const stored = cache.get(providerId);
        return stored ? toResponse(stored, true) : null;
      }
      return null;
    },

    async getCapabilities(
      providerId: string,
      opts: { refresh?: boolean } = {}
    ): Promise<ProviderCapabilitiesResponse> {
      const adapter = requireAdapter(providerId);

      if (!opts.refresh) {
        const cached = this.getCachedCapabilities(providerId);
        if (cached) {
          return cached;
        }
      }

      let spec: AcpProcessSpec;
      if (probeProcessSpecBuilder) {
        spec = probeProcessSpecBuilder(adapter);
      } else if (config.runtimeMode === "docker-acp") {
        const sandbox = config.sandbox ?? loadSandboxConfig({});
        const providerSkillsDir = resolveProviderSkillsDir(
          sandbox.skillsRoot,
          adapter.id,
          providerRegistry.list().map((p) => p.id)
        );
        const args = buildDockerSandboxArgs(
          {
            ...sandbox,
            skillsRoot: providerSkillsDir,
            ghToken: undefined,
            reposRoot: config.reposRoot,
            provider: adapter
          },
          {
            repoName: null,
            mode: "plan",
            attachedResources: [{ zone: "context", path: "", kind: "directory" }]
          }
        );
        spec = {
          command: sandbox.dockerBin,
          args,
          sessionCwd: "/workspace/context"
        };
      } else {
        spec = {
          command: process.execPath,
          args: [resolveFakeAcpScriptPath()],
          cwd: config.reposRoot
        };
      }

      const connection = new LiveAcpConnection({
        spec,
        providerId: adapter.id,
        defaultSessionId: `probe-${adapter.id}`,
        defaultRepoPath: spec.cwd ?? config.reposRoot,
        initialRepoName: null,
        extractProviderMeta: (initRes, newSessionRes) =>
          adapter.extractProviderMeta(initRes, newSessionRes),
        timeoutMs: probeTimeoutMs
      });

      try {
        const snapshot = await connection.probeCapabilities();
        this.recordCapabilities(adapter.id, snapshot);
        const stored = cache.get(adapter.id)!;
        return toResponse(stored, false);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new ProviderControlError(
          "probe_failed",
          `Failed to probe capabilities for provider "${adapter.id}": ${message}`,
          502
        );
      } finally {
        await connection.close().catch(() => {});
      }
    },

    async getStatus(providerId: string): Promise<ProviderStatusResponse> {
      const adapter = requireAdapter(providerId);
      const sandbox = resolveSandbox();
      const cachedCaps = this.getCachedCapabilities(adapter.id);

      const snapshotPromise = adapter.getStatusSnapshot
        ? adapter.getStatusSnapshot({
            dockerBin: sandbox.dockerBin,
            image: sandbox.image,
            oauthVolume: sandbox.oauthVolume,
            configHostDir: sandbox.agyConfigDir,
            proxyUrl: sandbox.proxyUrl,
            runtimeMode: config.runtimeMode,
            cachedAgentVersion: cachedCaps?.agentInfo?.version ?? null,
            cachedTier: cachedCaps?.providerMeta?.tier ?? null
          })
        : Promise.resolve<ProviderStatusSnapshot>({
            providerId: adapter.id,
            version: cachedCaps?.agentInfo?.version ?? null,
            auth: {
              authenticated: false,
              files: []
            },
            tier: cachedCaps?.providerMeta?.tier ?? null
          });

      const proxyPromise = (proxyProbe ?? defaultProbeTcpProxy)(sandbox.proxyUrl);
      const imagePromise = imageInspector
        ? imageInspector(sandbox.dockerBin, sandbox.image)
        : config.runtimeMode === "docker-acp"
          ? defaultInspectDockerImage(sandbox.dockerBin, sandbox.image)
          : Promise.resolve<ProviderImageStatus>({
              image: sandbox.image,
              available: false,
              imageId: null,
              createdAt: null,
              error: "Docker image inspection skipped outside docker-acp mode"
            });

      const [snapshot, proxy, image] = await Promise.all([
        snapshotPromise,
        proxyPromise,
        imagePromise
      ]);

      const skillsCount = sandbox.skillsRoot
        ? listAllSkills(sandbox.skillsRoot, { providerId: adapter.id }).length
        : 0;
      const warmPool = buildWarmPoolStatus(adapter.id, sandbox);

      return {
        providerId: adapter.id,
        displayName: adapter.displayName,
        cliVersion: snapshot.version ?? cachedCaps?.agentInfo?.version ?? null,
        supportsSettings: adapter.supportsSettings,
        checkedAt: new Date().toISOString(),
        auth: {
          configured: snapshot.auth.authenticated,
          activeAccount: snapshot.auth.accountLabel ?? null,
          tier: snapshot.tier ?? cachedCaps?.providerMeta?.tier ?? null,
          credentialFiles: snapshot.auth.files.map((file) => ({
            name: file.path,
            exists: file.exists,
            ...(file.sizeBytes !== undefined ? { sizeBytes: file.sizeBytes } : {}),
            ...(file.modifiedAt !== undefined ? { modifiedAt: file.modifiedAt } : {})
          })),
          configDirConfigured:
            typeof snapshot.details?.configDirConfigured === "boolean"
              ? snapshot.details.configDirConfigured
              : Boolean(sandbox.agyConfigDir),
          ...describeCredentialSource(
            options.getCredentialState?.(adapter.id) ?? null,
            snapshot.auth.authenticated
          )
        },
        proxy,
        image,
        skillsCount,
        warmPool,
        capabilitiesCachedAt: cachedCaps?.fetchedAt ?? null
      };
    },

    async recyclePool(
      providerId: string,
      request: RecyclePoolRequest = {}
    ): Promise<RecyclePoolResponse> {
      const adapter = requireAdapter(providerId);
      const sandbox = resolveSandbox();
      const targetSessionId =
        typeof request.sessionId === "string" ? request.sessionId.trim() : "";

      if (!targetSessionId && request.all !== true) {
        throw new ProviderControlError(
          "bad_request",
          "Specify either sessionId or all: true to recycle warm pool entries",
          400
        );
      }

      const allSnapshotsBefore = runtime?.getPoolSnapshot?.() ?? [];
      if (targetSessionId) {
        const foreignEntry = allSnapshotsBefore.find(
          (entry) => entry.sessionId === targetSessionId && entry.providerId !== adapter.id
        );
        if (foreignEntry) {
          throw new ProviderControlError(
            "bad_request",
            `Warm session "${targetSessionId}" belongs to provider "${foreignEntry.providerId}", not "${adapter.id}"`,
            400
          );
        }
      }

      const beforeEntries = buildWarmPoolStatus(adapter.id, sandbox).entries;

      if (targetSessionId) {
        await runtime?.invalidateSession?.(targetSessionId);
      } else {
        await runtime?.invalidateByProvider?.(adapter.id);
      }

      const warmPool = buildWarmPoolStatus(adapter.id, sandbox);
      const remainingIds = new Set(warmPool.entries.map((entry) => entry.sessionId));
      const recycledSessionIds = beforeEntries
        .map((entry) => entry.sessionId)
        .filter((id) => !remainingIds.has(id));

      return {
        providerId: adapter.id,
        recycledCount: recycledSessionIds.length,
        recycledSessionIds,
        warmPool
      };
    },

    async getSettings(providerId: string): Promise<ProviderSettingsResponse> {
      const adapter = requireAdapter(providerId);
      const sandbox = resolveSandbox();
      if (!adapter.supportsSettings || !adapter.getAllowlistedSettings) {
        return {
          providerId: adapter.id,
          supportsSettings: false,
          settingsPath: null,
          allowedKeys: [],
          schema: [],
          settings: {}
        };
      }

      const settingsStore = db
        ? {
            get: (key: string) => db.getRelaySetting(key),
            set: (key: string, value: string) => db.setRelaySetting(key, value)
          }
        : undefined;

      try {
        const settings = await adapter.getAllowlistedSettings({
          configHostDir: sandbox.agyConfigDir,
          oauthVolume: sandbox.oauthVolume,
          dockerBin: sandbox.dockerBin,
          ...(settingsStore ? { settingsStore } : {})
        });
        return {
          providerId: adapter.id,
          supportsSettings: true,
          settingsPath: adapter.settingsPathLabel ?? null,
          allowedKeys: (adapter.settingsSchema ?? []).map((field) => field.key),
          schema: [...(adapter.settingsSchema ?? [])],
          settings
        };
      } catch (error) {
        return rethrowSettingsError(error);
      }
    },

    async updateSettings(
      providerId: string,
      patch: Record<string, unknown>
    ): Promise<ProviderSettingsResponse> {
      const adapter = requireAdapter(providerId);
      const sandbox = resolveSandbox();
      if (!adapter.supportsSettings || !adapter.updateAllowlistedSettings) {
        throw new ProviderControlError(
          "bad_request",
          `Provider "${adapter.id}" does not support allowlisted settings editing`,
          400
        );
      }

      const settingsStore = db
        ? {
            get: (key: string) => db.getRelaySetting(key),
            set: (key: string, value: string) => db.setRelaySetting(key, value)
          }
        : undefined;

      try {
        const settings = await adapter.updateAllowlistedSettings(
          {
            configHostDir: sandbox.agyConfigDir,
            oauthVolume: sandbox.oauthVolume,
            dockerBin: sandbox.dockerBin,
            ...(settingsStore ? { settingsStore } : {})
          },
          patch
        );
        const recycledCount = (await runtime?.invalidateByProvider?.(adapter.id)) ?? 0;
        return {
          providerId: adapter.id,
          supportsSettings: true,
          settingsPath: adapter.settingsPathLabel ?? null,
          allowedKeys: (adapter.settingsSchema ?? []).map((field) => field.key),
          schema: [...(adapter.settingsSchema ?? [])],
          settings,
          recycledCount
        };
      } catch (error) {
        return rethrowSettingsError(error);
      }
    },

    invalidateQuota(providerId?: string): void {
      if (providerId) {
        quotaCache.delete(providerId);
      } else {
        quotaCache.clear();
      }
    },

    latestRateLimitReset(providerId: string): string | null {
      const now = Date.now();
      const windows = [...liveRateLimitsFor(providerId).values()].filter(
        (info) => info.resetsAt && Date.parse(info.resetsAt) > now
      );
      // The window that's exhausted decides; otherwise the latest reset we know of.
      const blocking = windows.filter((info) => info.status === "rejected" || (info.utilization ?? 0) >= 100);
      const pool = blocking.length > 0 ? blocking : windows;
      const latest = pool.map((info) => Date.parse(info.resetsAt!)).sort((a, b) => b - a)[0];
      return latest ? new Date(latest).toISOString() : null;
    },

    noteRateLimit(providerId: string, info: AgentRateLimitInfo) {
      const byWindow = liveRateLimitsFor(providerId);
      byWindow.set(info.label, { ...info, seenAt: Date.now() });
      try {
        db?.setRelaySetting(liveRateLimitKey(providerId), JSON.stringify([...byWindow.values()]));
      } catch {
        // Best effort: the in-memory copy still serves this process.
      }
      quotaCache.delete(providerId);
    },

    async getQuota(
      providerId: string,
      quotaOptions: { refresh?: boolean } = {}
    ): Promise<ProviderQuotaResponse> {
      const adapter = requireAdapter(providerId);
      const fetcher = quotaFetcher
        ? (ctx: ProviderQuotaContext) => quotaFetcher(adapter, ctx)
        : adapter.getQuotaSnapshot
          ? (ctx: ProviderQuotaContext) => adapter.getQuotaSnapshot!(ctx)
          : null;

      if (!adapter.supportsQuota || !fetcher) {
        return {
          providerId: adapter.id,
          displayName: adapter.displayName,
          status: "unsupported",
          groups: [],
          source: "none",
          fetchedAt: new Date().toISOString(),
          cached: false
        };
      }

      if (!quotaOptions.refresh) {
        const cachedEntry = quotaCache.get(adapter.id);
        if (cachedEntry && cachedEntry.expiresAt > Date.now()) {
          return {
            ...cachedEntry.response,
            cached: true
          };
        }
      } else {
        quotaCache.delete(adapter.id);
      }

      const refresh = Boolean(quotaOptions.refresh);
      const existingInFlight = inFlightQuotaByProvider.get(adapter.id);
      if (existingInFlight && (existingInFlight.refresh || !refresh)) {
        return existingInFlight.promise;
      }
      if (refresh) {
        quotaGeneration.set(adapter.id, (quotaGeneration.get(adapter.id) ?? 0) + 1);
      }
      const generation = quotaGeneration.get(adapter.id) ?? 0;
      const token = {};
      let rememberedPlan = rememberedPlans.get(adapter.id);
      if (!rememberedPlan) {
        rememberedPlan = rememberedPlanFor(adapter.id);
        rememberedPlans.set(adapter.id, rememberedPlan);
      }

      const sandbox = resolveSandbox();
      const cachedCaps = this.getCachedCapabilities(adapter.id);
      const quotaPromise = (async (): Promise<ProviderQuotaResponse> => {
        const snapshot = await fetcher({
          dockerBin: sandbox.dockerBin,
          image: sandbox.image,
          network: sandbox.network,
          proxyUrl: sandbox.proxyUrl,
          oauthVolume: sandbox.oauthVolume,
          configHostDir: sandbox.agyConfigDir,
          uid: sandbox.uid,
          gid: sandbox.gid,
          runtimeMode: config.runtimeMode,
          cachedTier: cachedCaps?.providerMeta?.tier ?? null,
          refresh,
          rememberedPlan,
          knownRateLimits: [...liveRateLimitsFor(adapter.id).values()],
          onRateLimit: (info) => this.noteRateLimit?.(adapter.id, info)
        });
        const response: ProviderQuotaResponse = withUsageFallback({
          ...snapshot,
          providerId: adapter.id,
          displayName: adapter.displayName,
          cached: false
        });
        const current = (quotaGeneration.get(adapter.id) ?? 0) === generation;
        if (current && response.status === "available" && quotaCacheTtlMs > 0) {
          quotaCache.set(adapter.id, {
            expiresAt: Date.now() + quotaCacheTtlMs,
            response
          });
        }
        return response;
      })();

      inFlightQuotaByProvider.set(adapter.id, { promise: quotaPromise, refresh, token });
      const settle = () => {
        if (inFlightQuotaByProvider.get(adapter.id)?.token === token) {
          inFlightQuotaByProvider.delete(adapter.id);
        }
      };
      quotaPromise.then(settle, settle);
      return quotaPromise;
    }
  };
}
