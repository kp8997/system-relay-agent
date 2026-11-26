import { DEFAULT_ALLOWED_PROXY_HOSTS } from "../../proxy/allowlist.js";
import { DEFAULT_PROVIDER_ID, type ProviderMeta } from "../../shared/chat.js";
import type { AgentProviderAdapter, ProviderLaunchContext, ProviderLaunchSpec } from "./types.js";

export const AGY_PROVIDER_ID = DEFAULT_PROVIDER_ID;
export const AGY_DEFAULT_OAUTH_VOLUME = "system-relay-gemini-oauth";
export const AGY_CONTAINER_HOME_DIR = "/home/relay-agent";
export const AGY_CONTAINER_CONFIG_DIR = `${AGY_CONTAINER_HOME_DIR}/.gemini`;
export const AGY_SKILLS_CONTAINER_DIR = `${AGY_CONTAINER_CONFIG_DIR}/config/skills`;
export const AGY_ALLOWED_EGRESS_HOSTS: readonly string[] = DEFAULT_ALLOWED_PROXY_HOSTS;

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

    extractProviderMeta: extractAgyProviderMeta
  };
}
