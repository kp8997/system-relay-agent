import type {
  AgentRateLimitInfo,
  ProviderMeta,
  ProviderQuotaResponse,
  ProviderSettingFieldSchema,
  ProviderSettingValue,
  ProviderTransport
} from "../../shared/chat.js";

export interface ProviderLaunchContext {
  image?: string;
  oauthVolume?: string;
  skillsRoot?: string;
  workdir: string;
  addDirs: readonly string[];
}

/**
 * Where an agent keeps its saved sessions on its home volume (plan 20), so the relay can delete
 * one with its relay session, expire old ones and sweep orphans. Paths are relative to the
 * volume root and may use shell globs; `{id}` stands for the agent's session ID.
 */
export interface AgentSessionStorage {
  /** Docker volume mounted as the agent's home. */
  volume: string;
  /** Everything that belongs to one session. */
  sessionPaths: string[];
  /** Matches exactly one file per session; the ID is its file name minus `indexSuffix`. */
  indexGlob: string;
  indexSuffix: string;
  /** Plan 26: paths (relative to the volume) left out of nightly backups, e.g. the agent's logs. */
  backupExclude?: string[];
}

export interface ProviderLaunchSpec {
  image?: string;
  command: string[];
  volumeMounts: string[];
  env?: Record<string, string>;
  skillsContainerDir?: string;
  /**
   * Extra folders to grant the agent via ACP `session/new` `additionalDirectories`, for agents
   * that take them in the protocol rather than as CLI flags.
   */
  additionalDirectories?: string[];
}

export interface ProviderAuthFileStat {
  path: string;
  exists: boolean;
  sizeBytes?: number;
  modifiedAt?: string;
}

export interface ProviderAuthHealth {
  authenticated: boolean;
  accountLabel?: string;
  files: ProviderAuthFileStat[];
}

export interface ProviderStatusSnapshot {
  providerId: string;
  version: string | null;
  auth: ProviderAuthHealth;
  tier?: ProviderMeta["tier"] | null;
  details?: Record<string, unknown>;
}

export interface ProviderStatusContext {
  dockerBin?: string;
  image?: string;
  oauthVolume?: string;
  configHostDir?: string;
  proxyUrl?: string;
  runtimeMode?: "fake-acp" | "docker-acp";
  cachedAgentVersion?: string | null;
  cachedTier?: ProviderMeta["tier"] | null;
}

export interface ProviderSettingsStore {
  get(key: string): string | null;
  set(key: string, value: string): void;
}

export interface ProviderSettingsContext {
  configHostDir?: string;
  oauthVolume?: string;
  dockerBin?: string;
  settingsStore?: ProviderSettingsStore;
}

export interface ProviderQuotaContext {
  dockerBin?: string;
  image?: string;
  network?: string;
  proxyUrl?: string;
  oauthVolume?: string;
  configHostDir?: string;
  uid?: number;
  gid?: number;
  runtimeMode?: "fake-acp" | "docker-acp";
  cachedTier?: ProviderMeta["tier"] | null;
  signal?: AbortSignal;
  /** The user pressed Refresh (an adapter may then do costlier work, e.g. Claude's warm-up turn). */
  refresh?: boolean;
  /**
   * Limits the agent reported while answering this request (Claude's Refresh turn). The relay
   * stores them like limits from real turns, so later loads don't fall back to older ones.
   */
  onRateLimit?: (info: AgentRateLimitInfo) => void;
  /** Limits reported before this request (by real turns or earlier Refreshes), with when. */
  knownRateLimits?: ReadonlyArray<AgentRateLimitInfo & { seenAt: number }>;
  /** The last full plan reading, kept by the relay across restarts. */
  rememberedPlan?: RememberedPlanStore;
}

export interface RememberedPlanStore {
  get(): { snapshot: ProviderQuotaSnapshot; at: number } | null;
  set(value: { snapshot: ProviderQuotaSnapshot; at: number }): void;
}

export type ProviderQuotaSnapshot = Omit<
  ProviderQuotaResponse,
  "providerId" | "displayName" | "cached"
>;

export type ProviderSettingsErrorCode =
  | "unsupported"
  | "config_unavailable"
  | "invalid_setting";

export class ProviderSettingsError extends Error {
  readonly code: ProviderSettingsErrorCode;
  readonly status: 400 | 422;

  constructor(code: ProviderSettingsErrorCode, message: string, status: 400 | 422 = 400) {
    super(message);
    this.name = "ProviderSettingsError";
    this.code = code;
    this.status = status;
  }
}

/** A file written into a provider's credential volume from `.env` (relative to the volume root). */
export interface ProviderSeedFile {
  relativePath: string;
  contents: string;
  /** Octal file mode, e.g. 0o600. */
  mode: number;
}

export interface ProviderCredentialResolution {
  /** Credential volume the seed files go into (Docker named volume). */
  volume?: string;
  /** Where the provider mounts that volume in its sandbox (seeding mounts it at the same path). */
  mountPath?: string;
  seedFiles: ProviderSeedFile[];
  /**
   * Secrets passed only to this provider's sandbox containers. They're forwarded by name
   * (`-e KEY`) with the value in the docker process env, so values never appear in argv.
   */
  containerSecrets: Record<string, string>;
  /** The `.env` keys that were used. */
  usedEnvKeys: string[];
  warnings: string[];
}

/**
 * How a provider signs in from `.env` instead of an interactive login on the server.
 * `resolve` returns null when none of its keys are set.
 */
export interface ProviderCredentialSpec {
  /** Every `.env` key the provider understands, in order of preference. */
  envKeys: readonly string[];
  resolve(
    env: NodeJS.ProcessEnv,
    ctx: { oauthVolume?: string }
  ): ProviderCredentialResolution | null;
}

export interface AgentProviderAdapter {
  readonly id: string;
  readonly displayName: string;
  readonly transport: ProviderTransport;
  readonly supportsSettings: boolean;
  readonly supportsSlashCommands: boolean;
  readonly supportsQuota?: boolean;
  readonly allowedEgressHosts: readonly string[];
  readonly settingsSchema?: readonly ProviderSettingFieldSchema[];
  readonly settingsPathLabel?: string;

  /** Sign-in from `.env` (optional; providers without it rely on their credential volume). */
  readonly credentials?: ProviderCredentialSpec;

  /** Where this agent keeps saved sessions, for cleanup. Omit if it keeps none. */
  sessionStorage?(ctx: { oauthVolume?: string }): AgentSessionStorage | null;
  buildLaunchSpec(ctx: ProviderLaunchContext): ProviderLaunchSpec;
  extractProviderMeta(initResult: unknown, newSessionResult: unknown): ProviderMeta | null;
  getStatusSnapshot?(ctx: ProviderStatusContext): Promise<ProviderStatusSnapshot>;
  getQuotaSnapshot?(ctx: ProviderQuotaContext): Promise<ProviderQuotaSnapshot>;
  getAllowlistedSettings?(
    ctx: ProviderSettingsContext
  ): Promise<Record<string, ProviderSettingValue>>;
  updateAllowlistedSettings?(
    ctx: ProviderSettingsContext,
    patch: Record<string, unknown>
  ): Promise<Record<string, ProviderSettingValue>>;
}
