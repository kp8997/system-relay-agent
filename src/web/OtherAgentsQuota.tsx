import { useCallback, useEffect, useRef, useState } from "react";
import type { ProviderQuotaResponse, ProviderSummary } from "../shared/chat.js";
import { fetchProviderQuota } from "./chatClient.js";
import { ProviderQuotaPanel } from "./ProviderQuotaPanel.js";

interface QuotaState {
  quota: ProviderQuotaResponse | null;
  loading: boolean;
  refreshing: boolean;
  error: string | null;
}

const EMPTY: QuotaState = { quota: null, loading: false, refreshing: false, error: null };

export interface OtherAgentsQuotaProps {
  providers: readonly ProviderSummary[];
  /** The agent already shown above (the inspector's selected one). */
  excludeProviderId: string;
}

/** Usage tab: the plan limits of every other agent, so all agents are visible at once. */
export function OtherAgentsQuota({ providers, excludeProviderId }: OtherAgentsQuotaProps) {
  const others = providers.filter((provider) => provider.id !== excludeProviderId && provider.supportsQuota !== false);
  const [states, setStates] = useState<Record<string, QuotaState>>({});

  // Only each agent's newest request applies: a slow normal load can't overwrite a Refresh.
  const latestRequest = useRef<Record<string, number>>({});
  const load = useCallback(async (providerId: string, opts: { refresh?: boolean; signal?: AbortSignal } = {}) => {
    const seq = (latestRequest.current[providerId] ?? 0) + 1;
    latestRequest.current[providerId] = seq;
    const superseded = () => opts.signal?.aborted || latestRequest.current[providerId] !== seq;
    setStates((prev) => ({
      ...prev,
      [providerId]: { ...(prev[providerId] ?? EMPTY), loading: !opts.refresh, refreshing: Boolean(opts.refresh), error: null }
    }));
    try {
      const quota = await fetchProviderQuota(providerId, opts);
      if (superseded()) {
        return;
      }
      setStates((prev) => ({ ...prev, [providerId]: { quota, loading: false, refreshing: false, error: null } }));
    } catch (err) {
      if (superseded() || (err instanceof DOMException && err.name === "AbortError")) {
        return;
      }
      const message = err instanceof Error ? err.message : "Failed to load provider quota";
      setStates((prev) => ({
        ...prev,
        [providerId]: { ...(prev[providerId] ?? EMPTY), loading: false, refreshing: false, error: message }
      }));
    }
  }, []);

  const otherIds = others.map((provider) => provider.id).join(",");
  useEffect(() => {
    const controller = new AbortController();
    for (const id of otherIds ? otherIds.split(",") : []) {
      void load(id, { signal: controller.signal });
    }
    return () => controller.abort();
  }, [otherIds, load]);

  if (others.length === 0) {
    return null;
  }

  return (
    <>
      {others.map((provider) => {
        const state = states[provider.id] ?? { ...EMPTY, loading: true };
        return (
          <div key={provider.id} className="space-y-1.5" data-agent-quota={provider.id}>
            <h3 className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">{provider.displayName}</h3>
            <ProviderQuotaPanel
              providerId={provider.id}
              quota={state.quota}
              loading={state.loading}
              refreshing={state.refreshing}
              error={state.error}
              onRefresh={() => void load(provider.id, { refresh: true })}
            />
          </div>
        );
      })}
    </>
  );
}
