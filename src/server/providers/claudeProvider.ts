import { CLAUDE_ALLOWED_PROXY_HOSTS } from "../../proxy/allowlist.js";
import type {
  AgentProviderAdapter,
  ProviderCredentialResolution,
  ProviderLaunchContext,
  ProviderLaunchSpec,
  ProviderStatusContext,
  ProviderStatusSnapshot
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
export const CLAUDE_SKILLS_CONTAINER_DIR = `${CLAUDE_CONTAINER_CONFIG_DIR}/skills`;
/** Subscription token from `claude setup-token` (Pro/Max plan). Preferred. */
export const CLAUDE_OAUTH_TOKEN_ENV_KEY = "CLAUDE_CODE_OAUTH_TOKEN";
/** Pay-per-use API key. Used when no subscription token is set. */
export const CLAUDE_API_KEY_ENV_KEY = "ANTHROPIC_API_KEY";

export interface CreateClaudeProviderOptions {
  defaultImage?: string;
  configVolume?: string;
}

export function createClaudeProviderAdapter(
  options: CreateClaudeProviderOptions = {}
): AgentProviderAdapter {
  const configVolume = options.configVolume?.trim() || CLAUDE_DEFAULT_CONFIG_VOLUME;

  return {
    id: CLAUDE_PROVIDER_ID,
    displayName: "Claude Code",
    transport: "acp",
    supportsSettings: false,
    supportsSlashCommands: true,
    supportsQuota: false,
    allowedEgressHosts: CLAUDE_ALLOWED_PROXY_HOSTS,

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

    buildLaunchSpec(ctx: ProviderLaunchContext): ProviderLaunchSpec {
      const image = ctx.image?.trim() || options.defaultImage?.trim();
      return {
        ...(image ? { image } : {}),
        command: ["claude-agent-acp"],
        volumeMounts: [`${configVolume}:${CLAUDE_CONTAINER_CONFIG_DIR}:rw`],
        env: {
          // The sandbox root is read-only: keep ~/.claude.json inside the config volume.
          CLAUDE_CONFIG_DIR: CLAUDE_CONTAINER_CONFIG_DIR,
          CLAUDE_AGENT_ACP_PROTOCOL: "v1",
          DISABLE_TELEMETRY: "1",
          DISABLE_ERROR_REPORTING: "1",
          DISABLE_AUTOUPDATER: "1",
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1"
        },
        skillsContainerDir: CLAUDE_SKILLS_CONTAINER_DIR,
        ...(ctx.addDirs.length > 0 ? { additionalDirectories: [...ctx.addDirs] } : {})
      };
    },

    extractProviderMeta: () => null,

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
        }
      };
    }
  };
}
