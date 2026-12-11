import { createClaudeProviderAdapter } from "./claudeProvider.js";
import { DEFAULT_PROVIDER_ID, type ProviderSummary } from "../../shared/chat.js";
import { createAgyProviderAdapter, type CreateAgyProviderOptions } from "./agyProvider.js";
import type { AgentProviderAdapter, ProviderSettingsStore } from "./types.js";

export const PROVIDER_ID_REGEX = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export type ProviderRegistryErrorCode = "invalid_provider" | "duplicate_provider" | "not_found";

export class ProviderRegistryError extends Error {
  readonly code: ProviderRegistryErrorCode;

  constructor(code: ProviderRegistryErrorCode, message: string) {
    super(message);
    this.name = "ProviderRegistryError";
    this.code = code;
  }
}

export interface ProviderRegistryOptions {
  defaultProviderId?: string;
}

/**
 * In-memory registry of pluggable ACP agent CLI providers (`agy`, and future CLIs
 * such as Claude Code, Codex CLI, Gemini CLI, or OpenCode).
 */
export class ProviderRegistry {
  private readonly adapters = new Map<string, AgentProviderAdapter>();
  private defaultProviderId: string | null = null;

  constructor(options: ProviderRegistryOptions = {}) {
    if (options.defaultProviderId !== undefined) {
      const normalized = options.defaultProviderId.trim();
      if (!PROVIDER_ID_REGEX.test(normalized)) {
        throw new ProviderRegistryError(
          "invalid_provider",
          `Invalid default provider id: "${options.defaultProviderId}"`
        );
      }
      this.defaultProviderId = normalized;
    }
  }

  register(adapter: AgentProviderAdapter): void {
    const id = adapter.id?.trim();
    if (!id || !PROVIDER_ID_REGEX.test(id)) {
      throw new ProviderRegistryError("invalid_provider", `Invalid provider id: "${adapter.id}"`);
    }
    if (this.adapters.has(id)) {
      throw new ProviderRegistryError(
        "duplicate_provider",
        `Provider "${id}" is already registered`
      );
    }
    this.adapters.set(id, adapter);
    if (!this.defaultProviderId) {
      this.defaultProviderId = id;
    }
  }

  get(id: string): AgentProviderAdapter | undefined {
    return this.adapters.get(id.trim());
  }

  require(id: string): AgentProviderAdapter {
    const trimmed = id.trim();
    const adapter = this.adapters.get(trimmed);
    if (!adapter) {
      throw new ProviderRegistryError("not_found", `Unknown provider "${id}"`);
    }
    return adapter;
  }

  has(id: string): boolean {
    return this.adapters.has(id.trim());
  }

  getDefaultId(): string {
    if (this.defaultProviderId && this.adapters.has(this.defaultProviderId)) {
      return this.defaultProviderId;
    }
    const first = this.adapters.keys().next();
    if (!first.done) {
      return first.value;
    }
    throw new ProviderRegistryError("not_found", "No agent providers are registered");
  }

  getDefault(): AgentProviderAdapter {
    return this.require(this.getDefaultId());
  }

  list(): ProviderSummary[] {
    const defaultId = this.defaultProviderId && this.adapters.has(this.defaultProviderId)
      ? this.defaultProviderId
      : this.adapters.keys().next().value;
    return [...this.adapters.values()].map((adapter) => ({
      id: adapter.id,
      displayName: adapter.displayName,
      transport: adapter.transport,
      isDefault: adapter.id === defaultId,
      supportsSettings: adapter.supportsSettings,
      supportsSlashCommands: adapter.supportsSlashCommands,
      supportsQuota: Boolean(adapter.supportsQuota)
    }));
  }
}

export interface CreateDefaultProviderRegistryOptions extends CreateAgyProviderOptions {
  settingsStore?: ProviderSettingsStore;
}

/**
 * Builds the default server `ProviderRegistry` preloaded with the built-in `agy` and `claude` adapters.
 */
export function createDefaultProviderRegistry(
  options: CreateDefaultProviderRegistryOptions = {}
): ProviderRegistry {
  const registry = new ProviderRegistry({ defaultProviderId: DEFAULT_PROVIDER_ID });
  registry.register(createAgyProviderAdapter(options));
  registry.register(
    createClaudeProviderAdapter({
      defaultImage: options.defaultImage,
      settingsStore: options.settingsStore
    })
  );
  return registry;
}

