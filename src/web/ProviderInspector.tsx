import { type FormEvent, useCallback, useEffect, useState } from "react";
import type {
  GetSessionUsageResponse,
  ProviderCapabilitiesResponse,
  ProviderSettingsResponse,
  ProviderStatusResponse,
  ProviderSummary,
  SessionUsageContext,
  TurnUsageRecord
} from "../shared/chat.js";
import {
  fetchProviderCapabilities,
  fetchProviderSettings,
  fetchProviderStatus,
  fetchSessionUsage,
  recycleProviderPool,
  updateProviderSettings
} from "./chatClient.js";

export type ProviderInspectorTab = "overview" | "pool" | "usage" | "settings";

export interface ProviderInspectorProps {
  open: boolean;
  providers: ProviderSummary[];
  initialProviderId: string;
  activeSessionId: string | null;
  activeSessionTitle?: string | null;
  contextUsage?: SessionUsageContext | null;
  turnUsages?: TurnUsageRecord[];
  onClose: () => void;
  onCapabilitiesUpdated?: (capabilities: ProviderCapabilitiesResponse) => void;
}

function formatDurationMs(ms: number): string {
  if (ms >= 60_000) {
    return `${Math.round(ms / 1_000)}s`;
  }
  if (ms >= 1_000) {
    return `${(ms / 1_000).toFixed(1)}s`;
  }
  return `${Math.round(ms)}ms`;
}

export function ProviderInspector({
  open,
  providers,
  initialProviderId,
  activeSessionId,
  activeSessionTitle,
  contextUsage,
  turnUsages = [],
  onClose,
  onCapabilitiesUpdated
}: ProviderInspectorProps) {
  const [selectedProviderId, setSelectedProviderId] = useState<string>(initialProviderId);
  const [activeTab, setActiveTab] = useState<ProviderInspectorTab>("overview");
  const [status, setStatus] = useState<ProviderStatusResponse | null>(null);
  const [settingsData, setSettingsData] = useState<ProviderSettingsResponse | null>(null);
  const [draftSettings, setDraftSettings] = useState<Record<string, string | boolean>>({});
  const [sessionUsage, setSessionUsage] = useState<GetSessionUsageResponse | null>(null);

  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [isRefreshingProbe, setIsRefreshingProbe] = useState<boolean>(false);
  const [isRecycling, setIsRecycling] = useState<boolean>(false);
  const [isSavingSettings, setIsSavingSettings] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setSelectedProviderId(initialProviderId);
      setError(null);
      setNotice(null);
    }
  }, [open, initialProviderId]);

  const loadProviderData = useCallback(
    async (providerId: string, signal?: AbortSignal) => {
      setIsLoading(true);
      setError(null);
      try {
        const [nextStatus, nextSettings] = await Promise.all([
          fetchProviderStatus(providerId, signal),
          fetchProviderSettings(providerId, signal)
        ]);
        setStatus(nextStatus);
        setSettingsData(nextSettings);
        setDraftSettings({ ...nextSettings.settings });
      } catch (err) {
        if (signal?.aborted) {
          return;
        }
        setError(err instanceof Error ? err.message : "Failed to load provider details");
      } finally {
        if (!signal?.aborted) {
          setIsLoading(false);
        }
      }
    },
    []
  );

  useEffect(() => {
    if (!open || !selectedProviderId) {
      return;
    }
    const controller = new AbortController();
    void loadProviderData(selectedProviderId, controller.signal);
    return () => {
      controller.abort();
    };
  }, [open, selectedProviderId, loadProviderData]);

  useEffect(() => {
    if (!open || !activeSessionId) {
      setSessionUsage(null);
      return;
    }
    const controller = new AbortController();
    void fetchSessionUsage(activeSessionId, controller.signal)
      .then((usage) => {
        if (!controller.signal.aborted) {
          setSessionUsage(usage);
        }
      })
      .catch(() => {
        // Fallback to props already hydrated in ChatWorkspace
      });
    return () => {
      controller.abort();
    };
  }, [open, activeSessionId, activeTab, turnUsages.length]);

  if (!open) {
    return null;
  }

  const handleRefreshProbe = async () => {
    setIsRefreshingProbe(true);
    setError(null);
    setNotice(null);
    try {
      const capabilities = await fetchProviderCapabilities(selectedProviderId, { refresh: true });
      onCapabilitiesUpdated?.(capabilities);
      await loadProviderData(selectedProviderId);
      setNotice("Capabilities and provider status refreshed.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Capability refresh failed");
    } finally {
      setIsRefreshingProbe(false);
    }
  };

  const handleRecycle = async (payload: { sessionId?: string; all?: boolean }) => {
    setIsRecycling(true);
    setError(null);
    setNotice(null);
    try {
      const result = await recycleProviderPool(selectedProviderId, payload);
      setStatus((prev) => (prev ? { ...prev, warmPool: result.warmPool } : prev));
      setNotice(`Recycled ${result.recycledCount} warm session(s).`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to recycle warm pool");
    } finally {
      setIsRecycling(false);
    }
  };

  const handleSaveSettings = async (event: FormEvent) => {
    event.preventDefault();
    if (!settingsData) {
      return;
    }
    setIsSavingSettings(true);
    setError(null);
    setNotice(null);
    try {
      const updated = await updateProviderSettings(selectedProviderId, draftSettings);
      setSettingsData(updated);
      setDraftSettings({ ...updated.settings });
      await loadProviderData(selectedProviderId);
      const recycledCount = updated.recycledCount ?? 0;
      setNotice(
        recycledCount > 0
          ? `Settings saved cleanly. Recycled ${recycledCount} warm sandbox(es).`
          : "Settings saved cleanly."
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save provider settings");
    } finally {
      setIsSavingSettings(false);
    }
  };

  const displayedUsage = sessionUsage?.latestContext ?? contextUsage ?? null;
  const displayedRecentTurns =
    sessionUsage && sessionUsage.turns.length > 0 ? sessionUsage.turns : turnUsages;
  const displayedTotals = sessionUsage?.totals ?? {
    inputTokens: displayedRecentTurns.reduce((sum, item) => sum + item.inputTokens, 0),
    outputTokens: displayedRecentTurns.reduce((sum, item) => sum + item.outputTokens, 0),
    thoughtTokens: displayedRecentTurns.reduce((sum, item) => sum + item.thoughtTokens, 0),
    cachedReadTokens: displayedRecentTurns.reduce((sum, item) => sum + item.cachedReadTokens, 0),
    cachedWriteTokens: displayedRecentTurns.reduce((sum, item) => sum + item.cachedWriteTokens, 0),
    totalTokens: displayedRecentTurns.reduce((sum, item) => sum + item.totalTokens, 0),
    turnCount: displayedRecentTurns.length
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Provider Inspector"
      className="fixed inset-0 z-50 flex items-end justify-center bg-slate-950/75 p-0 backdrop-blur-sm md:items-center md:p-4"
    >
      <div className="flex max-h-[90vh] w-full max-w-3xl flex-col overflow-hidden rounded-t-2xl border border-slate-700 bg-slate-900 text-slate-100 shadow-2xl md:rounded-2xl">
        <header className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 px-4 py-3">
          <div className="flex flex-wrap items-center gap-3">
            <h2 className="text-sm font-semibold text-white">Provider Inspector</h2>
            {providers.length > 0 && (
              <select
                aria-label="Inspector provider"
                value={selectedProviderId}
                onChange={(e) => {
                  setSelectedProviderId(e.target.value);
                  setNotice(null);
                }}
                className="min-h-9 rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1 text-xs text-slate-100 focus:border-emerald-500 focus:outline-none"
              >
                {providers.map((provider) => (
                  <option key={provider.id} value={provider.id}>
                    {provider.displayName}
                  </option>
                ))}
              </select>
            )}
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={isRefreshingProbe || isLoading}
              onClick={() => void handleRefreshProbe()}
              className="min-h-9 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1 text-xs font-medium text-slate-200 transition hover:border-slate-500 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {isRefreshingProbe ? "Refreshing…" : "Refresh Probe"}
            </button>
            <button
              type="button"
              aria-label="Close Provider Inspector"
              onClick={onClose}
              className="min-h-9 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1 text-xs font-medium text-slate-300 transition hover:border-slate-500"
            >
              Close
            </button>
          </div>
        </header>

        <nav
          role="tablist"
          aria-label="Inspector sections"
          className="flex border-b border-slate-800 bg-slate-950/60 px-4"
        >
          {(
            [
              { id: "overview", label: "Overview" },
              { id: "pool", label: "Warm Pool" },
              { id: "usage", label: "Usage" },
              { id: "settings", label: "Settings" }
            ] as const
          ).map((tab) => {
            const selected = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={selected}
                onClick={() => setActiveTab(tab.id)}
                className={`min-h-11 border-b-2 px-3 py-2 text-xs font-medium transition ${
                  selected
                    ? "border-emerald-400 text-emerald-300"
                    : "border-transparent text-slate-400 hover:text-slate-200"
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </nav>

        <div className="flex-1 space-y-4 overflow-y-auto p-4 text-xs">
          {error && (
            <div
              role="alert"
              className="rounded-xl border border-rose-500/40 bg-rose-950/40 px-3 py-2 text-rose-200"
            >
              {error}
            </div>
          )}

          {notice && (
            <div
              role="status"
              className="rounded-xl border border-emerald-500/40 bg-emerald-950/40 px-3 py-2 text-emerald-200"
            >
              {notice}
            </div>
          )}

          {isLoading && !status && <p className="text-slate-400">Loading provider status…</p>}

          {activeTab === "overview" && status && (
            <div className="space-y-3">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="rounded-xl border border-slate-800 bg-slate-950/60 p-3">
                  <div className="text-[11px] uppercase tracking-wider text-slate-400">Runtime</div>
                  <div className="mt-1 font-medium text-slate-100">{status.displayName}</div>
                  <div className="mt-1 text-slate-300">
                    CLI version: <span className="font-mono">{status.cliVersion ?? "Unknown"}</span>
                  </div>
                  <div className="mt-0.5 text-slate-300">
                    Tier: {status.auth.tier?.name ?? "Unknown"}
                  </div>
                </div>

                <div className="rounded-xl border border-slate-800 bg-slate-950/60 p-3">
                  <div className="text-[11px] uppercase tracking-wider text-slate-400">
                    Egress Proxy & Image
                  </div>
                  <div className="mt-1 text-slate-200">
                    Proxy ({status.proxy.proxyUrl}):{" "}
                    <span className={status.proxy.healthy ? "text-emerald-300" : "text-amber-300"}>
                      {status.proxy.healthy
                        ? `Healthy (${status.proxy.latencyMs ?? 0}ms)`
                        : status.proxy.error ?? "Unavailable"}
                    </span>
                  </div>
                  <div className="mt-0.5 text-slate-300">
                    Sandbox image (<span className="font-mono">{status.image.image}</span>):{" "}
                    {status.image.available ? "Available" : status.image.error ?? "Missing"}
                  </div>
                  <div className="mt-0.5 text-slate-300">
                    Skills (:ro): {status.skillsCount} loaded
                  </div>
                </div>
              </div>

              <div className="rounded-xl border border-slate-800 bg-slate-950/60 p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[11px] uppercase tracking-wider text-slate-400">
                    Auth Metadata (Zero-Secret Stat Only)
                  </span>
                  <span
                    className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
                      status.auth.configured
                        ? "bg-emerald-500/20 text-emerald-300"
                        : "bg-slate-800 text-slate-300"
                    }`}
                  >
                    {status.auth.configured ? "Credentials Present" : "Not Configured"}
                  </span>
                </div>
                {status.auth.activeAccount && (
                  <p className="mt-1.5 text-slate-200">
                    Active account: <span className="font-mono">{status.auth.activeAccount}</span>
                  </p>
                )}
                {!status.auth.configDirConfigured && (
                  <p className="mt-1.5 text-amber-300">
                    Host provider config dir (AGY_CONFIG_DIR) is not mounted on the Relay server.
                  </p>
                )}
                {status.auth.credentialFiles.length > 0 && (
                  <ul className="mt-2 space-y-1">
                    {status.auth.credentialFiles.map((file) => (
                      <li
                        key={file.name}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-800/80 bg-slate-900/70 px-2.5 py-1.5 font-mono text-[11px]"
                      >
                        <span className="text-slate-200">{file.name}</span>
                        <span className={file.exists ? "text-emerald-300" : "text-slate-400"}>
                          {file.exists
                            ? `present (${file.sizeBytes ?? 0} B)`
                            : "missing"}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          )}

          {activeTab === "pool" && status && (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-800 bg-slate-950/60 p-3">
                <div>
                  <div className="font-medium text-slate-100">
                    Warm Pool: {status.warmPool.activeCount} / {status.warmPool.maxWarmSessions} active
                  </div>
                  <div className="mt-0.5 text-slate-400">
                    Idle TTL: {Math.round(status.warmPool.warmIdleMs / 1_000)}s
                  </div>
                </div>
                <button
                  type="button"
                  disabled={isRecycling || status.warmPool.activeCount === 0}
                  onClick={() => void handleRecycle({ all: true })}
                  className="min-h-9 rounded-lg border border-amber-500/40 bg-amber-500/15 px-3 py-1 font-medium text-amber-200 transition hover:bg-amber-500/25 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  Recycle All
                </button>
              </div>

              {status.warmPool.entries.length === 0 ? (
                <p className="rounded-xl border border-slate-800 bg-slate-950/40 p-4 text-center text-slate-400">
                  No warm containers running for {status.displayName}.
                </p>
              ) : (
                <ul className="space-y-2">
                  {status.warmPool.entries.map((entry) => (
                    <li
                      key={entry.sessionId}
                      className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-800 bg-slate-950/60 p-3"
                    >
                      <div>
                        <div className="font-medium text-slate-100">
                          {entry.sessionTitle || entry.sessionId}
                        </div>
                        <div className="mt-0.5 font-mono text-[11px] text-slate-400">
                          {entry.sessionId} · turns: {entry.turnCount} · idle:{" "}
                          {formatDurationMs(entry.idleMs)} · {entry.busy ? "busy" : "idle"}
                        </div>
                      </div>
                      <button
                        type="button"
                        disabled={isRecycling}
                        onClick={() => void handleRecycle({ sessionId: entry.sessionId })}
                        className="min-h-9 rounded-lg border border-slate-700 bg-slate-900 px-3 py-1 font-medium text-slate-200 transition hover:border-slate-500 disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        Recycle
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {activeTab === "usage" && (
            <div className="space-y-3">
              {!activeSessionId ? (
                <p className="rounded-xl border border-slate-800 bg-slate-950/40 p-4 text-center text-slate-400">
                  Select an active session to inspect token usage and context window fill.
                </p>
              ) : (
                <>
                  <div className="rounded-xl border border-slate-800 bg-slate-950/60 p-3">
                    <div className="text-[11px] uppercase tracking-wider text-slate-400">
                      Session Context ({activeSessionTitle || activeSessionId})
                    </div>
                    {displayedUsage ? (
                      <div className="mt-1.5 text-slate-200">
                        Window fill:{" "}
                        <span className="font-mono">
                          {displayedUsage.used.toLocaleString()} /{" "}
                          {displayedUsage.size.toLocaleString()} ({displayedUsage.percent}%)
                        </span>
                      </div>
                    ) : (
                      <div className="mt-1.5 text-slate-400">
                        No context telemetry reported yet.
                      </div>
                    )}
                    <div className="mt-2 grid grid-cols-2 gap-2 font-mono text-[11px] text-slate-300 sm:grid-cols-4">
                      <div>Input: {displayedTotals.inputTokens.toLocaleString()}</div>
                      <div>Thought: {displayedTotals.thoughtTokens.toLocaleString()}</div>
                      <div>Output: {displayedTotals.outputTokens.toLocaleString()}</div>
                      <div>Total: {displayedTotals.totalTokens.toLocaleString()}</div>
                    </div>
                  </div>

                  {displayedRecentTurns.length === 0 ? (
                    <p className="rounded-xl border border-slate-800 bg-slate-950/40 p-4 text-center text-slate-400">
                      No per-turn usage metrics recorded yet.
                    </p>
                  ) : (
                    <ul className="space-y-1.5">
                      {displayedRecentTurns.map((turn, index) => (
                        <li
                          key={turn.id}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-800 bg-slate-950/60 px-3 py-2 font-mono text-[11px]"
                        >
                          <span className="text-slate-200">
                            Turn #{index + 1} · {turn.totalTokens.toLocaleString()} tok
                          </span>
                          <span className="text-slate-400">
                            in {turn.inputTokens.toLocaleString()} / thk{" "}
                            {turn.thoughtTokens.toLocaleString()} / out{" "}
                            {turn.outputTokens.toLocaleString()} · {turn.durationMs ?? 0}ms
                            {turn.stopReason ? ` · ${turn.stopReason}` : ""}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </>
              )}
            </div>
          )}

          {activeTab === "settings" && (
            <div className="space-y-3">
              {!settingsData ? (
                <p className="text-slate-400">Loading settings…</p>
              ) : !settingsData.supportsSettings ? (
                <p className="rounded-xl border border-slate-800 bg-slate-950/40 p-4 text-slate-400">
                  Allowlisted settings editing is not supported for {selectedProviderId}.
                </p>
              ) : (
                <form onSubmit={(e) => void handleSaveSettings(e)} className="space-y-3">
                  <div className="rounded-xl border border-slate-800 bg-slate-950/60 p-3 text-slate-300">
                    <div>
                      Target file:{" "}
                      <span className="font-mono text-slate-100">
                        {settingsData.settingsPath ?? "Not mounted"}
                      </span>
                    </div>
                    <div className="mt-0.5 text-slate-400">
                      Allowlisted keys only ({settingsData.allowedKeys.join(", ")}). Saving recycles
                      active warm sandboxes so new prompts read updated settings.
                    </div>
                  </div>

                  <div className="space-y-2.5">
                    {settingsData.schema.map((field) => {
                      const rawValue = draftSettings[field.key];
                      if (field.type === "boolean") {
                        return (
                          <label
                            key={field.key}
                            className="flex items-start gap-3 rounded-xl border border-slate-800 bg-slate-950/60 p-3"
                          >
                            <input
                              type="checkbox"
                              aria-label={field.label}
                              checked={Boolean(rawValue)}
                              onChange={(e) =>
                                setDraftSettings((prev) => ({
                                  ...prev,
                                  [field.key]: e.target.checked
                                }))
                              }
                              className="mt-0.5 h-4 w-4 accent-emerald-500"
                            />
                            <div>
                              <div className="font-medium text-slate-100">{field.label}</div>
                              <div className="text-slate-400">{field.description}</div>
                            </div>
                          </label>
                        );
                      }

                      if (field.type === "select") {
                        return (
                          <div
                            key={field.key}
                            className="flex flex-col gap-1.5 rounded-xl border border-slate-800 bg-slate-950/60 p-3"
                          >
                            <label
                              htmlFor={`setting-${field.key}`}
                              className="font-medium text-slate-100"
                            >
                              {field.label}
                            </label>
                            <span className="text-slate-400">{field.description}</span>
                            <select
                              id={`setting-${field.key}`}
                              aria-label={field.label}
                              value={typeof rawValue === "string" ? rawValue : ""}
                              onChange={(e) => {
                                const nextVal = e.target.value;
                                setDraftSettings((prev) => {
                                  if (!nextVal) {
                                    const copy = { ...prev };
                                    delete copy[field.key];
                                    return copy;
                                  }
                                  return { ...prev, [field.key]: nextVal };
                                });
                              }}
                              className="min-h-10 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs text-slate-100 focus:border-emerald-500 focus:outline-none"
                            >
                              <option value="">(Unset / CLI Default)</option>
                              {(field.options ?? []).map((opt) => (
                                <option key={opt.value} value={opt.value}>
                                  {opt.label}
                                </option>
                              ))}
                            </select>
                          </div>
                        );
                      }

                      return (
                        <div
                          key={field.key}
                          className="flex flex-col gap-1.5 rounded-xl border border-slate-800 bg-slate-950/60 p-3"
                        >
                          <label
                            htmlFor={`setting-${field.key}`}
                            className="font-medium text-slate-100"
                          >
                            {field.label}
                          </label>
                          <span className="text-slate-400">{field.description}</span>
                          <input
                            id={`setting-${field.key}`}
                            type="text"
                            aria-label={field.label}
                            value={typeof rawValue === "string" ? rawValue : ""}
                            onChange={(e) =>
                              setDraftSettings((prev) => ({
                                ...prev,
                                [field.key]: e.target.value
                              }))
                            }
                            className="min-h-10 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs text-slate-100 focus:border-emerald-500 focus:outline-none"
                          />
                        </div>
                      );
                    })}
                  </div>

                  <div className="flex justify-end">
                    <button
                      type="submit"
                      disabled={isSavingSettings || Object.keys(draftSettings).length === 0}
                      className="min-h-10 rounded-xl bg-emerald-500 px-4 py-2 text-xs font-semibold text-slate-950 transition hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {isSavingSettings ? "Saving…" : "Save Settings"}
                    </button>
                  </div>
                </form>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
