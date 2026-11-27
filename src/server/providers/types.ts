import type {
  ProviderMeta,
  ProviderQuotaResponse,
  ProviderSettingFieldSchema,
  ProviderTransport
} from "../../shared/chat.js";

export interface ProviderLaunchContext {
  image?: string;
  oauthVolume?: string;
  skillsRoot?: string;
  workdir: string;
  addDirs: readonly string[];
}

export interface ProviderLaunchSpec {
  image?: string;
  command: string[];
  volumeMounts: string[];
  env?: Record<string, string>;
  skillsContainerDir?: string;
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

export interface ProviderSettingsContext {
  configHostDir?: string;
  oauthVolume?: string;
  dockerBin?: string;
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

  buildLaunchSpec(ctx: ProviderLaunchContext): ProviderLaunchSpec;
  extractProviderMeta(initResult: unknown, newSessionResult: unknown): ProviderMeta | null;
  getStatusSnapshot?(ctx: ProviderStatusContext): Promise<ProviderStatusSnapshot>;
  getQuotaSnapshot?(ctx: ProviderQuotaContext): Promise<ProviderQuotaSnapshot>;
  getAllowlistedSettings?(
    ctx: ProviderSettingsContext
  ): Promise<Record<string, string | boolean>>;
  updateAllowlistedSettings?(
    ctx: ProviderSettingsContext,
    patch: Record<string, unknown>
  ): Promise<Record<string, string | boolean>>;
}
