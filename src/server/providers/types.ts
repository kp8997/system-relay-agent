import type { ProviderMeta, ProviderTransport } from "../../shared/chat.js";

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
  cachedAgentVersion?: string | null;
  cachedTier?: ProviderMeta["tier"] | null;
}

export interface ProviderSettingsContext {
  configHostDir?: string;
  oauthVolume?: string;
  dockerBin?: string;
}

export interface AgentProviderAdapter {
  readonly id: string;
  readonly displayName: string;
  readonly transport: ProviderTransport;
  readonly supportsSettings: boolean;
  readonly supportsSlashCommands: boolean;
  readonly allowedEgressHosts: readonly string[];

  buildLaunchSpec(ctx: ProviderLaunchContext): ProviderLaunchSpec;
  extractProviderMeta(initResult: unknown, newSessionResult: unknown): ProviderMeta | null;
  getStatusSnapshot?(ctx: ProviderStatusContext): Promise<ProviderStatusSnapshot>;
  getAllowlistedSettings?(ctx: ProviderSettingsContext): Promise<Record<string, unknown>>;
  updateAllowlistedSettings?(
    ctx: ProviderSettingsContext,
    patch: Record<string, unknown>
  ): Promise<Record<string, unknown>>;
}
