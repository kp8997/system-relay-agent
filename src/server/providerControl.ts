import type { ProviderCapabilitiesResponse } from "../shared/chat.js";
import {
  LiveAcpConnection,
  resolveFakeAcpScriptPath,
  type AcpCapabilitiesSnapshot,
  type AcpProcessSpec,
  type AgentRuntime
} from "./acpRuntime.js";
import { loadSandboxConfig, type ServerConfig } from "./config.js";
import {
  ProviderRegistryError,
  type AgentProviderAdapter,
  type ProviderRegistry
} from "./providers/index.js";
import { buildDockerSandboxArgs } from "./sandboxLauncher.js";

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
  probeProcessSpecBuilder?: (provider: AgentProviderAdapter | { id: string }) => AcpProcessSpec;
  probeTimeoutMs?: number;
}

export interface ProviderControl {
  recordCapabilities(providerId: string, snapshot: AcpCapabilitiesSnapshot): void;
  getCachedCapabilities(providerId: string): ProviderCapabilitiesResponse | null;
  getCapabilities(
    providerId: string,
    options?: { refresh?: boolean }
  ): Promise<ProviderCapabilitiesResponse>;
}

const DEFAULT_PROBE_TIMEOUT_MS = 20_000;

export function createProviderControl(options: CreateProviderControlOptions): ProviderControl {
  const { config, providerRegistry, runtime, probeProcessSpecBuilder } = options;
  const probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const cache = new Map<string, Omit<ProviderCapabilitiesResponse, "cached">>();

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
      cache.set(providerId, {
        providerId,
        agentInfo: snapshot.agentInfo,
        agentCapabilities: snapshot.agentCapabilities,
        authMethods: snapshot.authMethods,
        configOptions: snapshot.configOptions,
        modes: snapshot.modes,
        currentModeId: snapshot.currentModeId,
        availableCommands: mergedCommands,
        providerMeta: snapshot.providerMeta ?? existing?.providerMeta ?? null,
        fetchedAt: snapshot.fetchedAt
      });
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
        const args = buildDockerSandboxArgs(
          {
            ...sandbox,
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
    }
  };
}
