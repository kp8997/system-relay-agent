import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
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
import { DrawerSheet } from "./DrawerSheet.js";

export type ProviderInspectorTab = "overview" | "pool" | "usage" | "settings";

const INSPECTOR_TABS: ReadonlyArray<{ id: ProviderInspectorTab; label: string }> = [
  { id: "overview", label: "Overview" },
  { id: "pool", label: "Warm Pool" },
  { id: "usage", label: "Usage" },
  { id: "settings", label: "Settings" }
];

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

function areSettingsEqual(
  a: Record<string, string | boolean>,
  b: Record<string, string | boolean>
): boolean {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) {
    return false;
  }
  return keysA.every((key) => Object.prototype.hasOwnProperty.call(b, key) && a[key] === b[key]);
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
  const [confirmingRecycleAll, setConfirmingRecycleAll] = useState<boolean>(false);
  const [isSavingSettings, setIsSavingSettings] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const tabButtonRefs = useRef<Partial<Record<ProviderInspectorTab, HTMLButtonElement | null>>>({});

  useEffect(() => {
    if (open) {
      setSelectedProviderId(initialProviderId);
      setConfirmingRecycleAll(false);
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

  const isSettingsDirty = useMemo(() => {
    if (!settingsData) {
      return false;
    }
    return !areSettingsEqual(draftSettings, settingsData.settings);
  }, [draftSettings, settingsData]);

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
      setConfirmingRecycleAll(false);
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

  const hasBusyWarmEntries = Boolean(status?.warmPool.entries.some((entry) => entry.busy));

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
    <DrawerSheet open={open} onClose={onClose} ariaLabel="Provider Inspector" maxWidthClass="lg:max-w-3xl">
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-zinc-800 pb-3">
        <div className="flex flex-wrap items-center gap-3">
          <h2 className="text-sm font-semibold text-zinc-50">Provider Inspector</h2>
          {providers.length > 0 && (
            <select
              aria-label="Inspector provider"
              value={selectedProviderId}
              onChange={(e) => {
                setSelectedProviderId(e.target.value);
                setConfirmingRecycleAll(false);
                setNotice(null);
              }}
              className="min-h-11 rounded-lg border border-zinc-700 bg-zinc-950 px-2.5 py-1 text-base text-zinc-100 focus:border-sky-500 focus-visible:ring-2 focus-visible:ring-sky-400 sm:min-h-9 sm:text-xs"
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
            className="min-h-11 rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-1 text-xs font-medium text-zinc-200 transition hover:border-zinc-500 focus-visible:ring-2 focus-visible:ring-sky-400 disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-9"
          >
            {isRefreshingProbe ? "Refreshing…" : "Refresh Status"}
          </button>
          <button
            type="button"
            aria-label="Close Provider Inspector"
            onClick={onClose}
            className="min-h-11 rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-1 text-xs font-medium text-zinc-200 transition hover:border-zinc-500 focus-visible:ring-2 focus-visible:ring-sky-400 sm:min-h-9"
          >
            Close
          </button>
        </div>
      </header>

      <nav
        role="tablist"
        aria-label="Inspector sections"
        className="-mx-4 flex overflow-x-auto border-b border-zinc-800 bg-zinc-950/60 px-4 lg:-mx-5 lg:px-5"
      >
        {INSPECTOR_TABS.map((tab, idx) => {
          const selected = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              ref={(el) => {
                tabButtonRefs.current[tab.id] = el;
              }}
              id={`provider-tab-${tab.id}`}
              type="button"
              role="tab"
              aria-selected={selected}
              aria-controls={`provider-panel-${tab.id}`}
              tabIndex={selected ? 0 : -1}
              onClick={() => setActiveTab(tab.id)}
              onKeyDown={(event) => {
                let nextIdx: number | null = null;
                if (event.key === "ArrowRight") {
                  nextIdx = (idx + 1) % INSPECTOR_TABS.length;
                } else if (event.key === "ArrowLeft") {
                  nextIdx = (idx - 1 + INSPECTOR_TABS.length) % INSPECTOR_TABS.length;
                } else if (event.key === "Home") {
                  nextIdx = 0;
                } else if (event.key === "End") {
                  nextIdx = INSPECTOR_TABS.length - 1;
                }
                if (nextIdx !== null) {
                  event.preventDefault();
                  const nextTab = INSPECTOR_TABS[nextIdx]!;
                  setActiveTab(nextTab.id);
                  tabButtonRefs.current[nextTab.id]?.focus();
                }
              }}
              className={`min-h-11 shrink-0 border-b-2 px-3 py-2 text-xs font-medium transition focus-visible:ring-2 focus-visible:ring-sky-400 ${
                selected
                  ? "border-sky-400 text-sky-300"
                  : "border-transparent text-zinc-400 hover:text-zinc-200"
              }`}
            >
              {tab.label}
            </button>
          );
        })}
      </nav>

      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto pt-1 text-xs">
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

        {isLoading && !status && <p className="text-zinc-400">Loading provider status…</p>}

        <div
          role="tabpanel"
          id={`provider-panel-${activeTab}`}
          aria-labelledby={`provider-tab-${activeTab}`}
        >
          {activeTab === "overview" && status && (
            <div className="space-y-3">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="rounded-xl border border-zinc-800 bg-zinc-950/60 p-3">
                  <div className="text-[11px] uppercase tracking-wider text-zinc-400">Runtime</div>
                  <div className="mt-1 font-medium text-zinc-100">{status.displayName}</div>
                  <div className="mt-1 text-zinc-300">
                    CLI version: <span className="font-mono">{status.cliVersion ?? "Unknown"}</span>
                  </div>
                  <div className="mt-0.5 text-zinc-300">
                    Tier: {status.auth.tier?.name ?? "Unknown"}
                  </div>
                </div>

                <div className="rounded-xl border border-zinc-800 bg-zinc-950/60 p-3">
                  <div className="text-[11px] uppercase tracking-wider text-zinc-400">
                    Egress Proxy & Image
                  </div>
                  <div className="mt-1 text-zinc-200">
                    Proxy ({status.proxy.proxyUrl}):{" "}
                    <span
                      className={`tabular-nums ${
                        status.proxy.healthy ? "text-emerald-300" : "text-amber-300"
                      }`}
                    >
                      {status.proxy.healthy
                        ? `Healthy (${status.proxy.latencyMs ?? 0}ms)`
                        : status.proxy.error ?? "Unavailable"}
                    </span>
                  </div>
                  <div className="mt-0.5 text-zinc-300">
                    Sandbox image (<span className="font-mono">{status.image.image}</span>):{" "}
                    {status.image.available ? "Available" : status.image.error ?? "Missing"}
                  </div>
                  <div className="mt-0.5 text-zinc-300 tabular-nums">
                    Skills (read-only): {status.skillsCount} loaded
                  </div>
                </div>
              </div>

              <div className="rounded-xl border border-zinc-800 bg-zinc-950/60 p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[11px] uppercase tracking-wider text-zinc-400">
                    Auth Status (Metadata Only)
                  </span>
                  <span
                    className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
                      status.auth.configured
                        ? "bg-emerald-500/20 text-emerald-300"
                        : "bg-zinc-800 text-zinc-300"
                    }`}
                  >
                    {status.auth.configured ? "Credentials Present" : "Not Configured"}
                  </span>
                </div>
                {status.auth.activeAccount && (
                  <p className="mt-1.5 text-zinc-200">
                    Active account: <span className="font-mono">{status.auth.activeAccount}</span>
                  </p>
                )}
                {!status.auth.configDirConfigured && (
                  <p className="mt-1.5 text-amber-300">
                    Host provider config directory is not mounted on the Relay server.
                  </p>
                )}
                {status.auth.credentialFiles.length > 0 && (
                  <ul className="mt-2 space-y-1">
                    {status.auth.credentialFiles.map((file) => (
                      <li
                        key={file.name}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-zinc-800/80 bg-zinc-900/70 px-2.5 py-1.5 font-mono text-[11px]"
                      >
                        <span className="text-zinc-200">{file.name}</span>
                        <span
                          className={`tabular-nums ${
                            file.exists ? "text-emerald-300" : "text-zinc-400"
                          }`}
                        >
                          {file.exists ? `present (${file.sizeBytes ?? 0} B)` : "missing"}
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
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-zinc-800 bg-zinc-950/60 p-3">
                <div>
                  <div className="font-medium text-zinc-100 tabular-nums">
                    Warm Pool: {status.warmPool.activeCount} / {status.warmPool.maxWarmSessions} active
                  </div>
                  <div className="mt-0.5 text-zinc-400 tabular-nums">
                    Idle TTL: {Math.round(status.warmPool.warmIdleMs / 1_000)}s
                  </div>
                </div>
                {confirmingRecycleAll ? (
                  <div className="flex flex-wrap items-center gap-2 rounded-lg border border-rose-500/40 bg-rose-950/30 px-2.5 py-1.5">
                    <span className="text-rose-200">
                      Active sessions are running. Confirm Recycle All?
                    </span>
                    <button
                      type="button"
                      disabled={isRecycling}
                      onClick={() => void handleRecycle({ all: true })}
                      className="min-h-10 rounded-lg bg-rose-500 px-3 py-1 font-semibold text-zinc-950 hover:bg-rose-400 focus-visible:ring-2 focus-visible:ring-sky-400 disabled:opacity-50 sm:min-h-8"
                    >
                      Confirm Recycle All
                    </button>
                    <button
                      type="button"
                      disabled={isRecycling}
                      onClick={() => setConfirmingRecycleAll(false)}
                      className="min-h-10 rounded-lg border border-zinc-700 px-2.5 py-1 text-zinc-200 hover:border-zinc-500 focus-visible:ring-2 focus-visible:ring-sky-400 sm:min-h-8"
                    >
                      Cancel
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    disabled={isRecycling || status.warmPool.activeCount === 0}
                    onClick={() => {
                      if (hasBusyWarmEntries) {
                        setConfirmingRecycleAll(true);
                      } else {
                        void handleRecycle({ all: true });
                      }
                    }}
                    className="min-h-11 rounded-lg border border-amber-500/40 bg-amber-500/15 px-3 py-1 font-medium text-amber-200 transition hover:bg-amber-500/25 focus-visible:ring-2 focus-visible:ring-sky-400 disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-9"
                  >
                    Recycle All
                  </button>
                )}
              </div>

              {status.warmPool.entries.length === 0 ? (
                <p className="rounded-xl border border-zinc-800 bg-zinc-950/40 p-4 text-center text-zinc-400">
                  No warm containers running for {status.displayName}.
                </p>
              ) : (
                <ul className="space-y-2">
                  {status.warmPool.entries.map((entry) => (
                    <li
                      key={entry.sessionId}
                      className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-zinc-800 bg-zinc-950/60 p-3"
                    >
                      <div>
                        <div className="font-medium text-zinc-100">
                          {entry.sessionTitle || entry.sessionId}
                        </div>
                        <div className="mt-0.5 font-mono text-[11px] text-zinc-400 tabular-nums">
                          {entry.sessionId} · turns: {entry.turnCount} · idle:{" "}
                          {formatDurationMs(entry.idleMs)} · {entry.busy ? "busy" : "idle"}
                        </div>
                      </div>
                      <button
                        type="button"
                        disabled={isRecycling}
                        onClick={() => void handleRecycle({ sessionId: entry.sessionId })}
                        className="min-h-11 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1 font-medium text-zinc-200 transition hover:border-zinc-500 focus-visible:ring-2 focus-visible:ring-sky-400 disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-9"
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
                <p className="rounded-xl border border-zinc-800 bg-zinc-950/40 p-4 text-center text-zinc-400">
                  Select an active session to inspect token usage and context window fill.
                </p>
              ) : (
                <>
                  <div className="rounded-xl border border-zinc-800 bg-zinc-950/60 p-3">
                    <div className="text-[11px] uppercase tracking-wider text-zinc-400">
                      Session Context ({activeSessionTitle || activeSessionId})
                    </div>
                    {displayedUsage ? (
                      <div className="mt-1.5 text-zinc-200">
                        Window fill:{" "}
                        <span className="font-mono tabular-nums">
                          {displayedUsage.used.toLocaleString()} /{" "}
                          {displayedUsage.size.toLocaleString()} ({displayedUsage.percent}%)
                        </span>
                      </div>
                    ) : (
                      <div className="mt-1.5 text-zinc-400">
                        No context telemetry reported yet.
                      </div>
                    )}
                    <div className="mt-2 grid grid-cols-2 gap-2 font-mono text-[11px] text-zinc-300 tabular-nums sm:grid-cols-4">
                      <div>Input: {displayedTotals.inputTokens.toLocaleString()}</div>
                      <div>Thought: {displayedTotals.thoughtTokens.toLocaleString()}</div>
                      <div>Output: {displayedTotals.outputTokens.toLocaleString()}</div>
                      <div>Total: {displayedTotals.totalTokens.toLocaleString()}</div>
                    </div>
                  </div>

                  {displayedRecentTurns.length === 0 ? (
                    <p className="rounded-xl border border-zinc-800 bg-zinc-950/40 p-4 text-center text-zinc-400">
                      No per-turn usage metrics recorded yet.
                    </p>
                  ) : (
                    <ul className="space-y-1.5">
                      {displayedRecentTurns.map((turn, index) => (
                        <li
                          key={turn.id}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-zinc-800 bg-zinc-950/60 px-3 py-2 font-mono text-[11px] tabular-nums"
                        >
                          <span className="text-zinc-200">
                            Turn #{index + 1} · {turn.totalTokens.toLocaleString()} tok
                          </span>
                          <span className="text-zinc-400">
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
                <p className="text-zinc-400">Loading settings…</p>
              ) : !settingsData.supportsSettings ? (
                <p className="rounded-xl border border-zinc-800 bg-zinc-950/40 p-4 text-zinc-400">
                  Allowlisted settings editing is not supported for {selectedProviderId}.
                </p>
              ) : (
                <form onSubmit={(e) => void handleSaveSettings(e)} className="space-y-3">
                  <div className="rounded-xl border border-zinc-800 bg-zinc-950/60 p-3 text-zinc-300">
                    <div>
                      Target file:{" "}
                      <span className="font-mono text-zinc-100">
                        {settingsData.settingsPath ?? "Not mounted"}
                      </span>
                    </div>
                    <div className="mt-0.5 text-zinc-400">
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
                            className="flex min-h-11 items-start gap-3 rounded-xl border border-zinc-800 bg-zinc-950/60 p-3"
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
                              className="mt-0.5 h-4 w-4 accent-sky-500"
                            />
                            <div>
                              <div className="font-medium text-zinc-100">{field.label}</div>
                              <div className="text-zinc-400">{field.description}</div>
                            </div>
                          </label>
                        );
                      }

                      if (field.type === "select") {
                        return (
                          <div
                            key={field.key}
                            className="flex flex-col gap-1.5 rounded-xl border border-zinc-800 bg-zinc-950/60 p-3"
                          >
                            <label
                              htmlFor={`setting-${field.key}`}
                              className="font-medium text-zinc-100"
                            >
                              {field.label}
                            </label>
                            <span className="text-zinc-400">{field.description}</span>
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
                              className="min-h-11 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-base text-zinc-100 focus:border-sky-500 focus-visible:ring-2 focus-visible:ring-sky-400 sm:min-h-10 sm:text-xs"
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
                          className="flex flex-col gap-1.5 rounded-xl border border-zinc-800 bg-zinc-950/60 p-3"
                        >
                          <label
                            htmlFor={`setting-${field.key}`}
                            className="font-medium text-zinc-100"
                          >
                            {field.label}
                          </label>
                          <span className="text-zinc-400">{field.description}</span>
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
                            className="min-h-11 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-base text-zinc-100 focus:border-sky-500 focus-visible:ring-2 focus-visible:ring-sky-400 sm:min-h-10 sm:text-xs"
                          />
                        </div>
                      );
                    })}
                  </div>

                  <div className="flex justify-end">
                    <button
                      type="submit"
                      disabled={isSavingSettings || !isSettingsDirty}
                      className="min-h-11 rounded-xl bg-sky-500 px-4 py-2 text-xs font-semibold text-zinc-950 transition hover:bg-sky-400 focus-visible:ring-2 focus-visible:ring-sky-400 disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-10"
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
    </DrawerSheet>
  );
}
