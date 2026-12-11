import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  ExternalSkillRecord,
  GetSessionUsageResponse,
  OrchestratorSettings,
  ProviderCapabilitiesResponse,
  ProviderQuotaResponse,
  ProviderSettingValue,
  ProviderSettingsResponse,
  ProviderStatusResponse,
  ProviderSummary,
  ReasoningEffort,
  SessionAutonomy,
  SessionUsageContext,
  SkillPreviewItem,
  SkillRecord,
  TurnUsageRecord
} from "../shared/chat.js";
import {
  deleteInstalledSkill,
  fetchProviderCapabilities,
  fetchProviderQuota,
  fetchProviderSettings,
  fetchProviderStatus,
  fetchSessionUsage,
  fetchSkillsWithMeta,
  importExternalSkill,
  installGitHubSkills,
  previewGitHubSkills,
  recycleProviderPool,
  syncGitHubSkills,
  updateProviderSettings,
  updateSkillSettings
} from "./chatClient.js";
import { DrawerSheet } from "./DrawerSheet.js";
import { IconButton } from "./IconButton.js";
import { AgentDefaultsPanel } from "./AgentDefaultsPanel.js";
import { RefreshCwIcon, XIcon } from "./icons.js";
import { OrchestratorSettingsCard } from "./OrchestratorSettingsCard.js";
import { formatConcreteModelLabel, resolveOrchestratorDisplay } from "./orchestratorModels.js";
import { OtherAgentsQuota } from "./OtherAgentsQuota.js";
import { formatQuotaWindowLabel, ProviderQuotaPanel } from "./ProviderQuotaPanel.js";
import {
  filterSkillPacks,
  groupSkillsByPack,
  shouldAutoExpandPacks,
  type SkillPackGroup
} from "./skillGroups.js";

export type ProviderInspectorTab = "overview" | "pool" | "usage" | "settings" | "skills" | "agents";

const INSPECTOR_TABS: ReadonlyArray<{ id: ProviderInspectorTab; label: string }> = [
  { id: "overview", label: "Overview" },
  { id: "pool", label: "Warm Pool" },
  { id: "usage", label: "Usage" },
  { id: "settings", label: "Settings" },
  { id: "skills", label: "Skills" },
  { id: "agents", label: "Agents" }
];

export interface ProviderInspectorProps {
  open: boolean;
  providers: ProviderSummary[];
  initialProviderId: string;
  initialTab?: ProviderInspectorTab;
  hideSkillsTab?: boolean;
  capabilitiesByProvider?: Record<string, ProviderCapabilitiesResponse>;
  activeSessionId: string | null;
  activeSessionTitle?: string | null;
  activeModelId?: string | null;
  contextUsage?: SessionUsageContext | null;
  turnUsages?: TurnUsageRecord[];
  onClose: () => void;
  onCapabilitiesUpdated?: (capabilities: ProviderCapabilitiesResponse) => void;
  onProviderSettingsUpdated?: (providerId: string, settings: ProviderSettingsResponse) => void;
  onSkillsChanged?: () => void;
  /** Settings → Agents saved new defaults. */
  onAgentDefaultsSaved?: (
    defaultProviderId: string,
    defaultModels: Record<string, string>,
    defaultEfforts?: Record<string, ReasoningEffort>,
    defaultAutonomy?: SessionAutonomy
  ) => void;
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

function formatIdleTtl(ms: number): string {
  const totalSeconds = Math.round(ms / 1_000);
  if (totalSeconds >= 60 && totalSeconds % 60 === 0) {
    return `${totalSeconds / 60}m`;
  }
  return `${totalSeconds}s`;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function normalizeSettingForCompare(
  value: ProviderSettingValue | undefined
): string | boolean | undefined {
  if (isPlainRecord(value)) {
    const planner = typeof value.planner === "string" ? value.planner.trim() : "";
    const executor = typeof value.executor === "string" ? value.executor.trim() : "";
    return planner || executor ? JSON.stringify({ planner, executor }) : undefined;
  }
  return value as string | boolean | undefined;
}

function areSettingsEqual(
  a: Record<string, ProviderSettingValue>,
  b: Record<string, ProviderSettingValue>
): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) {
    if (normalizeSettingForCompare(a[key]) !== normalizeSettingForCompare(b[key])) {
      return false;
    }
  }
  return true;
}

export function ProviderInspector({
  open,
  providers,
  initialProviderId,
  initialTab = "overview",
  hideSkillsTab = false,
  capabilitiesByProvider,
  activeSessionId,
  activeSessionTitle,
  activeModelId,
  contextUsage,
  turnUsages = [],
  onClose,
  onCapabilitiesUpdated,
  onProviderSettingsUpdated,
  onSkillsChanged,
  onAgentDefaultsSaved
}: ProviderInspectorProps) {
  const [selectedProviderId, setSelectedProviderId] = useState<string>(initialProviderId);
  const [activeTab, setActiveTab] = useState<ProviderInspectorTab>(initialTab);
  const [status, setStatus] = useState<ProviderStatusResponse | null>(null);
  const [settingsData, setSettingsData] = useState<ProviderSettingsResponse | null>(null);
  const [draftSettings, setDraftSettings] = useState<Record<string, ProviderSettingValue>>({});
  const [localCapabilitiesByProvider, setLocalCapabilitiesByProvider] = useState<
    Record<string, ProviderCapabilitiesResponse>
  >(() => capabilitiesByProvider ?? {});
  const [sessionUsage, setSessionUsage] = useState<GetSessionUsageResponse | null>(null);

  // Skills tab state
  const [skillsList, setSkillsList] = useState<SkillRecord[]>([]);
  const [externalSkills, setExternalSkills] = useState<ExternalSkillRecord[]>([]);
  const [skillsRootConfigured, setSkillsRootConfigured] = useState<boolean>(true);
  const [skillsLoading, setSkillsLoading] = useState<boolean>(false);
  const [importingExternalKey, setImportingExternalKey] = useState<string | null>(null);
  const [repoInput, setRepoInput] = useState<string>("");
  const [refInput, setRefInput] = useState<string>("");
  const [targetAllProviders, setTargetAllProviders] = useState<boolean>(true);
  const [targetProviderIds, setTargetProviderIds] = useState<string[]>([]);
  const [previewData, setPreviewData] = useState<{
    repo: string;
    ref: string | null;
    commitSha: string;
    availableSkills: SkillPreviewItem[];
  } | null>(null);
  const [selectedPreviewSkills, setSelectedPreviewSkills] = useState<Record<string, boolean>>({});
  const [isPreviewingSkills, setIsPreviewingSkills] = useState<boolean>(false);
  const [isInstallingSkills, setIsInstallingSkills] = useState<boolean>(false);
  const [syncingRepo, setSyncingRepo] = useState<string | null>(null);
  const [busySkillName, setBusySkillName] = useState<string | null>(null);
  const [bulkBusyPackId, setBulkBusyPackId] = useState<string | null>(null);
  const [confirmRemoveSkill, setConfirmRemoveSkill] = useState<string | null>(null);
  const [installedSkillsFilter, setInstalledSkillsFilter] = useState<string>("");
  const [expandedPackIds, setExpandedPackIds] = useState<Record<string, boolean>>({});

  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [isRefreshingProbe, setIsRefreshingProbe] = useState<boolean>(false);
  const [isRecycling, setIsRecycling] = useState<boolean>(false);
  const [confirmingRecycleAll, setConfirmingRecycleAll] = useState<boolean>(false);
  const [isSavingSettings, setIsSavingSettings] = useState<boolean>(false);
  const [quotaData, setQuotaData] = useState<ProviderQuotaResponse | null>(null);
  const [quotaLoading, setQuotaLoading] = useState<boolean>(false);
  const [quotaRefreshing, setQuotaRefreshing] = useState<boolean>(false);
  const [quotaError, setQuotaError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const visibleTabs = useMemo(
    () => (hideSkillsTab ? INSPECTOR_TABS.filter((tab) => tab.id !== "skills") : INSPECTOR_TABS),
    [hideSkillsTab]
  );
  const tabButtonRefs = useRef<Partial<Record<ProviderInspectorTab, HTMLButtonElement | null>>>({});

  useEffect(() => {
    if (open) {
      setSelectedProviderId(initialProviderId);
      setActiveTab(initialTab);
      setConfirmingRecycleAll(false);
      setConfirmRemoveSkill(null);
      setQuotaData(null);
      setQuotaError(null);
      setError(null);
      setNotice(null);
    }
  }, [open, initialProviderId, initialTab]);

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

  const loadSkillsData = useCallback(async (signal?: AbortSignal) => {
    setSkillsLoading(true);
    try {
      const response = await fetchSkillsWithMeta(signal);
      if (signal?.aborted) {
        return;
      }
      setSkillsList(response.skills);
      setExternalSkills(response.externalSkills ?? []);
      setSkillsRootConfigured(response.skillsRootConfigured ?? true);
    } catch (err) {
      if (signal?.aborted) {
        return;
      }
      setError(err instanceof Error ? err.message : "Failed to load workspace skills");
    } finally {
      if (!signal?.aborted) {
        setSkillsLoading(false);
      }
    }
  }, []);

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
    if (capabilitiesByProvider) {
      setLocalCapabilitiesByProvider((prev) => ({ ...capabilitiesByProvider, ...prev }));
    }
  }, [capabilitiesByProvider]);

  useEffect(() => {
    if (!open || !selectedProviderId) {
      return;
    }
    const needsCapabilities =
      activeTab === "overview" ||
      (activeTab === "settings" &&
        Boolean(settingsData?.schema.some((field) => field.type === "orchestrator")));
    if (!needsCapabilities || localCapabilitiesByProvider[selectedProviderId]) {
      return;
    }
    const controller = new AbortController();
    void fetchProviderCapabilities(selectedProviderId, { signal: controller.signal })
      .then((caps) => {
        if (!controller.signal.aborted) {
          setLocalCapabilitiesByProvider((prev) => ({ ...prev, [caps.providerId]: caps }));
          onCapabilitiesUpdated?.(caps);
        }
      })
      .catch(() => {
        // Fallback catalogs handle probe unavailability gracefully.
      });
    return () => controller.abort();
  }, [
    open,
    activeTab,
    selectedProviderId,
    settingsData,
    localCapabilitiesByProvider,
    onCapabilitiesUpdated
  ]);

  useEffect(() => {
    if (!open || activeTab !== "skills") {
      return;
    }
    const controller = new AbortController();
    void loadSkillsData(controller.signal);
    return () => {
      controller.abort();
    };
  }, [open, activeTab, loadSkillsData]);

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

  // A slow normal load must not overwrite a newer Refresh (or vice versa): only the newest applies.
  const quotaRequestSeq = useRef(0);
  const loadQuotaData = useCallback(
    async (providerId: string, opts: { refresh?: boolean; signal?: AbortSignal } = {}) => {
      const seq = ++quotaRequestSeq.current;
      const superseded = () => opts.signal?.aborted || seq !== quotaRequestSeq.current;
      if (opts.refresh) {
        setQuotaRefreshing(true);
      } else {
        setQuotaLoading(true);
      }
      setQuotaError(null);
      try {
        const nextQuota = await fetchProviderQuota(providerId, opts);
        if (superseded()) {
          return;
        }
        if (
          !nextQuota ||
          typeof nextQuota.status !== "string" ||
          !Array.isArray(nextQuota.groups)
        ) {
          setQuotaData(null);
          return;
        }
        setQuotaData(nextQuota);
      } catch (err) {
        if (superseded() || (err instanceof DOMException && err.name === "AbortError")) {
          return;
        }
        const message = err instanceof Error ? err.message : "Failed to load provider quota";
        if (/\(HTTP 404\)/i.test(message)) {
          setQuotaData(null);
          return;
        }
        setQuotaError(message);
      } finally {
        if (!superseded()) {
          setQuotaLoading(false);
          setQuotaRefreshing(false);
        }
      }
    },
    []
  );

  useEffect(() => {
    if (!open || !selectedProviderId || (activeTab !== "usage" && activeTab !== "overview")) {
      return;
    }
    const controller = new AbortController();
    void loadQuotaData(selectedProviderId, { signal: controller.signal });
    return () => {
      controller.abort();
    };
  }, [open, selectedProviderId, activeTab, loadQuotaData]);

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
      const [capabilities] = await Promise.all([
        fetchProviderCapabilities(selectedProviderId, { refresh: true }),
        loadProviderData(selectedProviderId),
        loadQuotaData(selectedProviderId, { refresh: true })
      ]);
      onCapabilitiesUpdated?.(capabilities);
      setNotice("Capabilities, quotas, and provider status refreshed.");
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
      const outgoing: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(draftSettings)) {
        if (isPlainRecord(value)) {
          const planner = typeof value.planner === "string" ? value.planner.trim() : "";
          const executor = typeof value.executor === "string" ? value.executor.trim() : "";
          if (planner || executor) {
            outgoing[key] = {
              ...(planner ? { planner } : {}),
              ...(executor ? { executor } : {})
            };
          } else if (settingsData.settings[key] !== undefined) {
            outgoing[key] = null;
          }
        } else {
          outgoing[key] = value;
        }
      }
      const updated = await updateProviderSettings(selectedProviderId, outgoing);
      setSettingsData(updated);
      setDraftSettings({ ...updated.settings });
      onProviderSettingsUpdated?.(selectedProviderId, updated);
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

  const handleResetSettings = async () => {
    if (!settingsData) {
      return;
    }
    const existingKeys = Object.keys(settingsData.settings);
    if (existingKeys.length === 0) {
      setDraftSettings({});
      return;
    }
    setIsSavingSettings(true);
    setError(null);
    setNotice(null);
    try {
      const resetPatch: Record<string, null> = {};
      for (const key of existingKeys) {
        resetPatch[key] = null;
      }
      const updated = await updateProviderSettings(selectedProviderId, resetPatch);
      setSettingsData(updated);
      setDraftSettings({ ...updated.settings });
      onProviderSettingsUpdated?.(selectedProviderId, updated);
      await loadProviderData(selectedProviderId);
      const recycledCount = updated.recycledCount ?? 0;
      setNotice(
        recycledCount > 0
          ? `Reset to defaults. Recycled ${recycledCount} warm sandbox(es).`
          : "Reset to defaults."
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to reset provider settings");
    } finally {
      setIsSavingSettings(false);
    }
  };

  const handlePreviewSkills = async (event: FormEvent) => {
    event.preventDefault();
    const repo = repoInput.trim();
    if (!repo) {
      setError("Enter a GitHub repository (owner/repo) or https://github.com/owner/repo URL.");
      return;
    }
    setIsPreviewingSkills(true);
    setError(null);
    setNotice(null);
    try {
      const preview = await previewGitHubSkills({
        repo,
        ...(refInput.trim() ? { ref: refInput.trim() } : {})
      });
      setPreviewData(preview);
      const defaults: Record<string, boolean> = {};
      for (const item of preview.availableSkills) {
        defaults[item.name] = item.status !== "conflict";
      }
      setSelectedPreviewSkills(defaults);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to preview GitHub skills");
    } finally {
      setIsPreviewingSkills(false);
    }
  };

  const handleInstallSelectedSkills = async () => {
    if (!previewData) {
      return;
    }
    const skillNames = previewData.availableSkills
      .filter((item) => Boolean(selectedPreviewSkills[item.name]))
      .map((item) => item.name);
    if (skillNames.length === 0) {
      setError("Select at least one skill to install.");
      return;
    }
    const providersScope = targetAllProviders
      ? ["*"]
      : targetProviderIds.length > 0
        ? targetProviderIds
        : ["*"];

    setIsInstallingSkills(true);
    setError(null);
    setNotice(null);
    try {
      const res = await installGitHubSkills({
        repo: previewData.repo,
        ...(previewData.ref ? { ref: previewData.ref } : {}),
        skillNames,
        providers: providersScope
      });
      setPreviewData(null);
      setSelectedPreviewSkills({});
      setExpandedPackIds((prev) => ({
        ...prev,
        [`github:${previewData.repo.toLowerCase()}`]: true
      }));
      setRepoInput("");
      setRefInput("");
      await Promise.all([loadSkillsData(), loadProviderData(selectedProviderId)]);
      onSkillsChanged?.();
      setNotice(
        `Installed ${res.installed.length} skill(s) from ${previewData.repo} @ ${res.commitSha.slice(
          0,
          7
        )}.${res.recycledCount > 0 ? ` Recycled ${res.recycledCount} warm sandbox(es).` : ""}`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to install selected skills");
    } finally {
      setIsInstallingSkills(false);
    }
  };

  const handleSyncPack = async (repo: string) => {
    setSyncingRepo(repo);
    setError(null);
    setNotice(null);
    try {
      const res = await syncGitHubSkills({ repo });
      await Promise.all([loadSkillsData(), loadProviderData(selectedProviderId)]);
      onSkillsChanged?.();
      setNotice(
        `Synced ${res.updated.length} skill(s) from ${repo} @ ${res.commitSha.slice(0, 7)}.`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : `Failed to sync ${repo}`);
    } finally {
      setSyncingRepo(null);
    }
  };

  const handleToggleSkillEnabled = async (skill: SkillRecord) => {
    setBusySkillName(skill.name);
    setError(null);
    setNotice(null);
    try {
      const currentlyEnabled = skill.enabled !== false;
      const res = await updateSkillSettings(skill.name, { enabled: !currentlyEnabled });
      setSkillsList((prev) => prev.map((item) => (item.name === skill.name ? res.skill : item)));
      onSkillsChanged?.();
      setNotice(
        `${res.skill.enabled ? "Enabled" : "Disabled"} skill "${skill.name}".`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to update skill");
    } finally {
      setBusySkillName(null);
    }
  };

  const handleToggleSkillProvider = async (skill: SkillRecord, providerId: string) => {
    setBusySkillName(skill.name);
    setError(null);
    setNotice(null);
    try {
      const current = skill.providers ?? ["*"];
      let nextProviders: string[];
      if (providerId === "*") {
        nextProviders = ["*"];
      } else if (current.includes("*")) {
        nextProviders = [providerId];
      } else if (current.includes(providerId)) {
        const filtered = current.filter((p) => p !== providerId);
        nextProviders = filtered.length > 0 ? filtered : ["*"];
      } else {
        nextProviders = [...current, providerId];
      }
      const res = await updateSkillSettings(skill.name, { providers: nextProviders });
      setSkillsList((prev) => prev.map((item) => (item.name === skill.name ? res.skill : item)));
      onSkillsChanged?.();
      setNotice(`Updated provider access for "${skill.name}".`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to update provider scope");
    } finally {
      setBusySkillName(null);
    }
  };

  const handleRemoveSkill = async (skillName: string) => {
    setBusySkillName(skillName);
    setError(null);
    setNotice(null);
    try {
      await deleteInstalledSkill(skillName);
      setConfirmRemoveSkill(null);
      setSkillsList((prev) => prev.filter((item) => item.name !== skillName));
      await Promise.all([loadSkillsData(), loadProviderData(selectedProviderId)]);
      onSkillsChanged?.();
      setNotice(`Removed skill "${skillName}".`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to remove skill");
    } finally {
      setBusySkillName(null);
    }
  };

  const handleImportExternalSkill = async (item: ExternalSkillRecord) => {
    const key = `${item.sourceId}:${item.name}`;
    setImportingExternalKey(key);
    setError(null);
    setNotice(null);
    try {
      const res = await importExternalSkill({
        sourceId: item.sourceId,
        skillName: item.name
      });
      await Promise.all([loadSkillsData(), loadProviderData(selectedProviderId)]);
      setExpandedPackIds((prev) => ({
        ...prev,
        local: true
      }));
      onSkillsChanged?.();
      setNotice(
        `Imported "${res.skill.name}" from ${item.sourceLabel}.${
          res.recycledCount > 0 ? ` Recycled ${res.recycledCount} warm sandbox(es).` : ""
        }`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : `Failed to import "${item.name}"`);
    } finally {
      setImportingExternalKey(null);
    }
  };

  const handleTogglePackEnabled = async (group: SkillPackGroup, nextEnabled: boolean) => {
    const targets = group.skills.filter((skill) => (skill.enabled !== false) !== nextEnabled);
    if (targets.length === 0) {
      return;
    }
    setBulkBusyPackId(group.id);
    setError(null);
    setNotice(null);
    try {
      const updatedMap = new Map<string, SkillRecord>();
      for (const skill of targets) {
        const res = await updateSkillSettings(skill.name, { enabled: nextEnabled });
        updatedMap.set(skill.name, res.skill);
      }
      setSkillsList((prev) => prev.map((item) => updatedMap.get(item.name) ?? item));
      onSkillsChanged?.();
      setNotice(
        `${nextEnabled ? "Enabled" : "Disabled"} ${updatedMap.size} skill(s) in ${group.label}.`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : `Failed to update ${group.label}`);
    } finally {
      setBulkBusyPackId(null);
    }
  };

  const groupedSkills = useMemo(() => groupSkillsByPack(skillsList), [skillsList]);
  const isFilteringInstalled = installedSkillsFilter.trim().length > 0;
  const filteredSkillGroups = useMemo(
    () => filterSkillPacks(groupedSkills, installedSkillsFilter),
    [groupedSkills, installedSkillsFilter]
  );
  const autoExpandPacks = useMemo(() => shouldAutoExpandPacks(groupedSkills), [groupedSkills]);
  const allPacksExpanded =
    filteredSkillGroups.length > 0 &&
    filteredSkillGroups.every((group) =>
      isFilteringInstalled ? true : (expandedPackIds[group.id] ?? autoExpandPacks)
    );

  const toggleAllPacks = () => {
    const nextExpanded = !allPacksExpanded;
    setExpandedPackIds((prev) => {
      const next = { ...prev };
      for (const group of filteredSkillGroups) {
        next[group.id] = nextExpanded;
      }
      return next;
    });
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

  const selectedPreviewCount = previewData
    ? previewData.availableSkills.filter((item) => Boolean(selectedPreviewSkills[item.name])).length
    : 0;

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
                setStatus(null);
                setSettingsData(null);
                setDraftSettings({});
                setQuotaData(null);
                setQuotaError(null);
                setConfirmingRecycleAll(false);
                setError(null);
                setNotice(null);
              }}
              className="min-h-11 rounded-lg border border-zinc-800 bg-[#111113] px-2.5 py-1 text-base text-zinc-100 focus:border-zinc-500 focus-visible:ring-2 focus-visible:ring-zinc-400 sm:min-h-9 sm:text-xs"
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
          <IconButton
            label="Refresh Status"
            tooltip={isRefreshingProbe ? "Refreshing…" : "Refresh Status"}
            disabled={isRefreshingProbe || isLoading}
            onClick={() => void handleRefreshProbe()}
          >
            <RefreshCwIcon
              className={`h-4 w-4 shrink-0 ${isRefreshingProbe ? "motion-safe:animate-spin" : ""}`}
            />
          </IconButton>
          <IconButton label="Close Provider Inspector" tooltip="Close" onClick={onClose}>
            <XIcon />
          </IconButton>
        </div>
      </header>

      <nav
        role="tablist"
        aria-label="Inspector sections"
        className="-mx-4 flex overflow-x-auto border-b border-zinc-800 bg-[#111113]/80 px-4 lg:-mx-5 lg:px-5"
      >
        {visibleTabs.map((tab, idx) => {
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
                  nextIdx = (idx + 1) % visibleTabs.length;
                } else if (event.key === "ArrowLeft") {
                  nextIdx = (idx - 1 + visibleTabs.length) % visibleTabs.length;
                } else if (event.key === "Home") {
                  nextIdx = 0;
                } else if (event.key === "End") {
                  nextIdx = visibleTabs.length - 1;
                }
                if (nextIdx !== null) {
                  event.preventDefault();
                  const nextTab = visibleTabs[nextIdx]!;
                  setActiveTab(nextTab.id);
                  tabButtonRefs.current[nextTab.id]?.focus();
                }
              }}
              className={`min-h-11 shrink-0 border-b-2 px-3 py-2 text-xs font-medium transition focus-visible:ring-2 focus-visible:ring-zinc-400 ${
                selected
                  ? "border-zinc-100 text-zinc-100"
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
            className="rounded-xl border border-rose-500/40 bg-rose-950/35 px-3 py-2 text-rose-200"
          >
            {error}
          </div>
        )}

        {notice && (
          <div
            role="status"
            className="rounded-xl border border-zinc-700 bg-[#1a1a1f] px-3 py-2 text-zinc-200"
          >
            {notice}
          </div>
        )}

        {isLoading && !status && activeTab !== "skills" && (
          <p className="text-zinc-400">Loading provider status…</p>
        )}

        <div
          role="tabpanel"
          id={`provider-panel-${activeTab}`}
          aria-labelledby={`provider-tab-${activeTab}`}
        >
          {activeTab === "overview" && status && (
            <div className="space-y-3">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="rounded-xl border border-zinc-800 bg-[#111113] p-3">
                  <div className="text-[11px] uppercase tracking-wider text-zinc-400">Runtime</div>
                  <div className="mt-1 font-medium text-zinc-100">{status.displayName}</div>
                  <div className="mt-1 text-zinc-300">
                    CLI version: <span className="font-mono">{status.cliVersion ?? "Unknown"}</span>
                  </div>
                  <div className="mt-0.5 text-zinc-300">
                    Tier: {status.auth.tier?.name ?? "Unknown"}
                  </div>
                  {selectedProviderId === "agy" && settingsData?.supportsSettings && (() => {
                    const orch = resolveOrchestratorDisplay(
                      isPlainRecord(settingsData.settings.orchestrator)
                        ? (settingsData.settings.orchestrator as OrchestratorSettings)
                        : undefined
                    );
                    const avail = localCapabilitiesByProvider[selectedProviderId]?.availableModels;
                    return (
                      <div className="mt-0.5 text-zinc-300">
                        Orchestrator:{" "}
                        <span className="text-zinc-200">
                          {formatConcreteModelLabel(orch.plannerId, avail, true)} →{" "}
                          {formatConcreteModelLabel(orch.executorId, avail, true)}
                        </span>
                      </div>
                    );
                  })()}
                </div>

                <div className="rounded-xl border border-zinc-800 bg-[#111113] p-3">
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

              {quotaData?.status === "available" && quotaData.groups.length > 0 && (
                <div className="rounded-xl border border-zinc-800 bg-[#111113] p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[11px] uppercase tracking-wider text-zinc-400">
                      Quota Summary
                    </span>
                    <button
                      type="button"
                      onClick={() => setActiveTab("usage")}
                      className="text-[11px] font-medium text-sky-300 transition hover:text-sky-200 focus-visible:underline"
                    >
                      View details in Usage →
                    </button>
                  </div>
                  <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2">
                    {quotaData.groups.map((group) => (
                      <div
                        key={group.id}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-zinc-800/80 bg-zinc-900/70 px-2.5 py-1.5 text-[11px]"
                      >
                        <span className="font-medium text-zinc-200">{group.name}</span>
                        <span className="flex items-center gap-2 font-mono text-zinc-300 tabular-nums">
                          {group.buckets.map((bucket) => {
                            const pct =
                              typeof bucket.remainingFraction === "number"
                                ? Math.max(0, Math.min(100, Math.round(bucket.remainingFraction * 100)))
                                : null;
                            return (
                              <span key={bucket.id}>
                                {bucket.window === "5h"
                                  ? "5h"
                                  : bucket.window === "weekly"
                                    ? "Wk"
                                    : formatQuotaWindowLabel(bucket.window, bucket.label)}{" "}
                                {pct !== null ? `${pct}%` : "—"}
                              </span>
                            );
                          })}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <div className="rounded-xl border border-zinc-800 bg-[#111113] p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[11px] uppercase tracking-wider text-zinc-400">
                    Auth Status (Metadata Only)
                  </span>
                  <span
                    className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
                      status.auth.configured
                        ? "bg-emerald-500/15 text-emerald-300"
                        : "bg-zinc-800 text-zinc-300"
                    }`}
                  >
                    {status.auth.source === "env"
                      ? "Signed in from .env"
                      : status.auth.configured
                        ? "Signed in"
                        : "Not signed in"}
                  </span>
                </div>
                {status.auth.source === "env" && (status.auth.usedEnvKeys?.length ?? 0) > 0 && (
                  <p className="mt-1.5 text-zinc-400">
                    Using{" "}
                    {status.auth.usedEnvKeys!.map((key) => (
                      <code key={key} className="mr-1 rounded bg-zinc-800 px-1 font-mono text-[11px] text-zinc-200">
                        {key}
                      </code>
                    ))}
                  </p>
                )}
                {!status.auth.configured &&
                  status.auth.source !== "env" &&
                  (status.auth.envKeys?.length ?? 0) > 0 && (
                    <p className="mt-1.5 text-amber-300">
                      Add{" "}
                      {status.auth.envKeys!.map((key, idx) => (
                        <span key={key}>
                          {idx > 0 && " or "}
                          <code className="rounded bg-zinc-800 px-1 font-mono text-[11px] text-amber-200">
                            {key}
                          </code>
                        </span>
                      ))}{" "}
                      to the relay&apos;s .env and restart to sign in without SSH.
                    </p>
                  )}
                {status.auth.credentialError && (
                  <p role="alert" className="mt-1.5 text-rose-300">
                    {status.auth.credentialError}
                  </p>
                )}
                {(status.auth.credentialWarnings ?? []).map((warning) => (
                  <p key={warning} className="mt-1.5 text-amber-300">
                    {warning}
                  </p>
                ))}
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
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-zinc-800 bg-[#111113] p-3">
                <div>
                  <div className="font-medium text-zinc-100 tabular-nums">
                    Warm Pool: {status.warmPool.activeCount} / {status.warmPool.maxWarmSessions} active
                  </div>
                  <div className="mt-0.5 text-zinc-400 tabular-nums">
                    Idle TTL: {formatIdleTtl(status.warmPool.warmIdleMs)}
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
                      className="min-h-10 rounded-lg bg-rose-500 px-3 py-1 font-semibold text-zinc-950 hover:bg-rose-400 focus-visible:ring-2 focus-visible:ring-zinc-400 disabled:opacity-50 sm:min-h-8"
                    >
                      Confirm Recycle All
                    </button>
                    <button
                      type="button"
                      disabled={isRecycling}
                      onClick={() => setConfirmingRecycleAll(false)}
                      className="min-h-10 rounded-lg border border-zinc-700 px-2.5 py-1 text-zinc-200 hover:border-zinc-500 focus-visible:ring-2 focus-visible:ring-zinc-400 sm:min-h-8"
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
                    className="min-h-11 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1 font-medium text-zinc-200 transition hover:border-zinc-500 focus-visible:ring-2 focus-visible:ring-zinc-400 disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-9"
                  >
                    Recycle All
                  </button>
                )}
              </div>

              {status.warmPool.entries.length === 0 ? (
                <p className="rounded-xl border border-zinc-800 bg-[#111113]/60 p-4 text-center text-zinc-400">
                  No warm containers running for {status.displayName}.
                </p>
              ) : (
                <ul className="space-y-2">
                  {status.warmPool.entries.map((entry) => (
                    <li
                      key={entry.sessionId}
                      className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-zinc-800 bg-[#111113] p-3"
                    >
                      <div>
                        <div className="flex flex-wrap items-center gap-2 font-medium text-zinc-100">
                          <span>{entry.sessionTitle || entry.sessionId}</span>
                          <span
                            className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                              entry.busy
                                ? "bg-amber-500/15 text-amber-300"
                                : "bg-emerald-500/15 text-emerald-300"
                            }`}
                          >
                            {entry.busy ? "busy" : "idle"}
                          </span>
                        </div>
                        <div className="mt-0.5 font-mono text-[11px] text-zinc-400 tabular-nums">
                          {entry.sessionId} · turns: {entry.turnCount} · idle:{" "}
                          {formatDurationMs(entry.idleMs)}
                        </div>
                      </div>
                      <button
                        type="button"
                        disabled={isRecycling}
                        onClick={() => void handleRecycle({ sessionId: entry.sessionId })}
                        className="min-h-11 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1 font-medium text-zinc-200 transition hover:border-zinc-500 focus-visible:ring-2 focus-visible:ring-zinc-400 disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-9"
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
              <div className="space-y-1.5" data-agent-quota={selectedProviderId}>
                {providers.length > 1 && (
                  <h3 className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                    {providers.find((provider) => provider.id === selectedProviderId)?.displayName ?? selectedProviderId}
                  </h3>
                )}
                <ProviderQuotaPanel
                  providerId={selectedProviderId}
                  quota={quotaData}
                  loading={quotaLoading}
                  refreshing={quotaRefreshing}
                  error={quotaError}
                  activeModelId={activeModelId}
                  onRefresh={() => void loadQuotaData(selectedProviderId, { refresh: true })}
                />
              </div>
              <OtherAgentsQuota providers={providers} excludeProviderId={selectedProviderId} />

              {!activeSessionId ? (
                <p className="rounded-xl border border-zinc-800 bg-[#111113]/60 p-4 text-center text-zinc-400">
                  Select an active session to inspect token usage and context window fill.
                </p>
              ) : (
                <>
                  <div className="rounded-xl border border-zinc-800 bg-[#111113] p-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="text-[11px] uppercase tracking-wider text-zinc-400">
                        Session Context ({activeSessionTitle || activeSessionId})
                      </div>
                      {activeModelId && (
                        <span className="rounded-full bg-zinc-800 px-2 py-0.5 font-mono text-[10px] text-zinc-200">
                          {activeModelId}
                        </span>
                      )}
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
                      {displayedTotals.cachedReadTokens > 0 && (
                        <div>Cached: {displayedTotals.cachedReadTokens.toLocaleString()}</div>
                      )}
                    </div>
                  </div>

                  {displayedRecentTurns.length === 0 ? (
                    <p className="rounded-xl border border-zinc-800 bg-[#111113]/60 p-4 text-center text-zinc-400">
                      No per-turn usage metrics recorded yet.
                    </p>
                  ) : (
                    <ul className="space-y-1.5">
                      {displayedRecentTurns.map((turn, index) => (
                        <li
                          key={turn.id}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-zinc-800 bg-[#111113] px-3 py-2 font-mono text-[11px] tabular-nums"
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
                <p className="rounded-xl border border-zinc-800 bg-[#111113]/60 p-4 text-zinc-400">
                  Allowlisted settings editing is not supported for {selectedProviderId}.
                </p>
              ) : (
                <form onSubmit={(e) => void handleSaveSettings(e)} className="space-y-3">
                  <div className="rounded-xl border border-zinc-800 bg-[#111113] p-3 text-zinc-300">
                    <div>
                      Target file:{" "}
                      <span className="font-mono text-zinc-100">
                        {settingsData.settingsPath ?? "Not mounted"}
                      </span>
                    </div>
                    <div className="mt-0.5 text-zinc-400">
                      Allowlisted keys only ({settingsData.allowedKeys.join(", ")}). Saving recycles
                      active warm sandboxes so new prompts pick up updated settings.
                    </div>
                  </div>

                  <div className="space-y-2.5">
                    {settingsData.schema.map((field) => {
                      const rawValue = draftSettings[field.key];
                      if (field.type === "orchestrator") {
                        const orchVal = isPlainRecord(rawValue)
                          ? (rawValue as OrchestratorSettings)
                          : undefined;
                        return (
                          <OrchestratorSettingsCard
                            key={field.key}
                            value={orchVal}
                            availableModels={
                              localCapabilitiesByProvider[selectedProviderId]?.availableModels
                            }
                            sessionModelId={activeModelId}
                            disabled={isSavingSettings}
                            onChange={(nextOrch) =>
                              setDraftSettings((prev) => ({
                                ...prev,
                                [field.key]: nextOrch
                              }))
                            }
                          />
                        );
                      }

                      if (field.type === "boolean") {
                        const hasDefault = typeof field.defaultValue === "boolean";
                        const hasSavedOverride = typeof rawValue === "boolean";
                        const effectiveChecked = hasSavedOverride
                          ? rawValue
                          : Boolean(field.defaultValue);
                        const isCustom =
                          hasDefault && hasSavedOverride && rawValue !== field.defaultValue;
                        return (
                          <label
                            key={field.key}
                            className="flex min-h-11 items-start gap-3 rounded-xl border border-zinc-800 bg-[#111113] p-3"
                          >
                            <input
                              type="checkbox"
                              aria-label={field.label}
                              checked={effectiveChecked}
                              onChange={(e) =>
                                setDraftSettings((prev) => ({
                                  ...prev,
                                  [field.key]: e.target.checked
                                }))
                              }
                              className="mt-0.5 h-4 w-4 accent-zinc-200"
                            />
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-1.5 font-medium text-zinc-100">
                                <span>{field.label}</span>
                                {hasDefault && (
                                  <span
                                    className={`rounded-full px-1.5 py-0.5 text-[10px] font-medium ${
                                      isCustom
                                        ? "bg-sky-500/15 text-sky-300"
                                        : "bg-zinc-800/90 text-zinc-400"
                                    }`}
                                  >
                                    {isCustom ? "Custom" : "Default"}
                                  </span>
                                )}
                              </div>
                              <div className="text-zinc-400">{field.description}</div>
                            </div>
                          </label>
                        );
                      }

                      if (field.type === "select") {
                        const hasConcreteDefault = field.defaultValue !== undefined;
                        const defaultString = hasConcreteDefault ? String(field.defaultValue) : "";
                        const currentValue =
                          typeof rawValue === "string"
                            ? rawValue
                            : hasConcreteDefault
                              ? defaultString
                              : "";
                        const isCustom =
                          hasConcreteDefault &&
                          typeof rawValue === "string" &&
                          rawValue !== defaultString;
                        return (
                          <div
                            key={field.key}
                            className="flex flex-col gap-1.5 rounded-xl border border-zinc-800 bg-[#111113] p-3"
                          >
                            <label
                              htmlFor={`setting-${field.key}`}
                              className="flex flex-wrap items-center gap-1.5 font-medium text-zinc-100"
                            >
                              <span>{field.label}</span>
                              {hasConcreteDefault && (
                                <span
                                  className={`rounded-full px-1.5 py-0.5 text-[10px] font-medium ${
                                    isCustom
                                      ? "bg-sky-500/15 text-sky-300"
                                      : "bg-zinc-800/90 text-zinc-400"
                                  }`}
                                >
                                  {isCustom ? "Custom" : "Default"}
                                </span>
                              )}
                            </label>
                            <span className="text-zinc-400">{field.description}</span>
                            <select
                              id={`setting-${field.key}`}
                              aria-label={field.label}
                              value={currentValue}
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
                              className="min-h-11 rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-base text-zinc-100 focus:border-zinc-500 focus-visible:ring-2 focus-visible:ring-zinc-400 sm:min-h-10 sm:text-xs"
                            >
                              {!hasConcreteDefault && (
                                <option value="">(Unset / CLI Default)</option>
                              )}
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
                          className="flex flex-col gap-1.5 rounded-xl border border-zinc-800 bg-[#111113] p-3"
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
                            className="min-h-11 rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-base text-zinc-100 focus:border-zinc-500 focus-visible:ring-2 focus-visible:ring-zinc-400 sm:min-h-10 sm:text-xs"
                          />
                        </div>
                      );
                    })}
                  </div>

                  <div className="flex flex-wrap items-center justify-end gap-2">
                    {Object.keys(settingsData.settings).length > 0 &&
                      settingsData.schema.some(
                        (field) => field.defaultValue !== undefined || field.type === "orchestrator"
                      ) && (
                        <button
                          type="button"
                          disabled={isSavingSettings}
                          onClick={() => void handleResetSettings()}
                          className="min-h-11 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs font-medium text-zinc-200 transition hover:border-zinc-500 focus-visible:ring-2 focus-visible:ring-zinc-400 disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-10"
                        >
                          Reset to defaults
                        </button>
                      )}
                    <button
                      type="submit"
                      disabled={isSavingSettings || !isSettingsDirty}
                      className="min-h-11 rounded-lg bg-zinc-100 px-4 py-2 text-xs font-semibold text-zinc-950 transition hover:bg-white focus-visible:ring-2 focus-visible:ring-zinc-400 disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-10"
                    >
                      {isSavingSettings ? "Saving…" : "Save Settings"}
                    </button>
                  </div>
                </form>
              )}
            </div>
          )}

          {activeTab === "agents" && (
            <AgentDefaultsPanel
              providers={providers}
              capabilitiesByProvider={localCapabilitiesByProvider}
              onSaved={onAgentDefaultsSaved}
            />
          )}

          {activeTab === "skills" && (
            <div className="space-y-4">
              {!skillsRootConfigured && (
                <div
                  role="status"
                  className="rounded-xl border border-amber-500/40 bg-amber-950/25 px-3 py-2 text-amber-200"
                >
                  `SANDBOX_SKILLS_ROOT` is not configured on the Relay server yet. Set it to mount
                  cloud skills into sandboxes.
                </div>
              )}

              <form
                onSubmit={(e) => void handlePreviewSkills(e)}
                className="space-y-3 rounded-xl border border-zinc-800 bg-[#111113] p-3.5"
              >
                <div>
                  <h3 className="font-semibold text-zinc-100">Install Skills from GitHub</h3>
                  <p className="mt-0.5 text-zinc-400">
                    Installed once and mounted read-only across future sessions for matching agents.
                  </p>
                </div>

                <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                  <div className="flex flex-col gap-1 sm:col-span-2">
                    <label htmlFor="skills-repo-input" className="text-[11px] text-zinc-400">
                      GitHub repository or URL
                    </label>
                    <input
                      id="skills-repo-input"
                      type="text"
                      value={repoInput}
                      onChange={(e) => setRepoInput(e.target.value)}
                      placeholder="mattpocock/skills or https://github.com/mattpocock/skills"
                      className="min-h-11 rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-base text-zinc-100 placeholder:text-zinc-500 focus:border-zinc-500 focus-visible:ring-2 focus-visible:ring-zinc-400 sm:min-h-9 sm:text-xs"
                    />
                  </div>
                  <div className="flex flex-col gap-1">
                    <label htmlFor="skills-ref-input" className="text-[11px] text-zinc-400">
                      Branch / tag (optional)
                    </label>
                    <input
                      id="skills-ref-input"
                      type="text"
                      value={refInput}
                      onChange={(e) => setRefInput(e.target.value)}
                      placeholder="main"
                      className="min-h-11 rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-base text-zinc-100 placeholder:text-zinc-500 focus:border-zinc-500 focus-visible:ring-2 focus-visible:ring-zinc-400 sm:min-h-9 sm:text-xs"
                    />
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                  <div className="flex flex-wrap items-center gap-3 text-[11px] text-zinc-300">
                    <span className="text-zinc-400">Apply to:</span>
                    <label className="inline-flex min-h-8 cursor-pointer items-center gap-1.5">
                      <input
                        type="checkbox"
                        checked={targetAllProviders}
                        onChange={(e) => setTargetAllProviders(e.target.checked)}
                        className="h-4 w-4 accent-zinc-200"
                      />
                      <span>All Providers (*)</span>
                    </label>
                    {!targetAllProviders &&
                      providers.map((provider) => {
                        const checked = targetProviderIds.includes(provider.id);
                        return (
                          <label
                            key={provider.id}
                            className="inline-flex min-h-8 cursor-pointer items-center gap-1.5"
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={(e) =>
                                setTargetProviderIds((prev) =>
                                  e.target.checked
                                    ? [...prev, provider.id]
                                    : prev.filter((id) => id !== provider.id)
                                )
                              }
                              className="h-4 w-4 accent-zinc-200"
                            />
                            <span>{provider.id}</span>
                          </label>
                        );
                      })}
                  </div>

                  <button
                    type="submit"
                    disabled={isPreviewingSkills || !repoInput.trim()}
                    className="min-h-11 rounded-lg bg-zinc-100 px-3.5 py-1.5 text-xs font-semibold text-zinc-950 transition hover:bg-white focus-visible:ring-2 focus-visible:ring-zinc-400 disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-9"
                  >
                    {isPreviewingSkills ? "Cloning Preview…" : "Preview Skills"}
                  </button>
                </div>
              </form>

              {previewData && (
                <div className="space-y-3 rounded-xl border border-zinc-700 bg-[#1a1a1f] p-3.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <div className="font-semibold text-zinc-100">
                        Preview: {previewData.repo}{" "}
                        <span className="font-mono text-[11px] text-zinc-400">
                          @{previewData.commitSha.slice(0, 7)}
                        </span>
                      </div>
                      <div className="mt-0.5 text-[11px] text-zinc-400">
                        {previewData.availableSkills.length} skill(s) discovered
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => {
                          const all: Record<string, boolean> = {};
                          for (const item of previewData.availableSkills) {
                            all[item.name] = true;
                          }
                          setSelectedPreviewSkills(all);
                        }}
                        className="min-h-9 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-[11px] text-zinc-200 hover:border-zinc-500"
                      >
                        Select All
                      </button>
                      <button
                        type="button"
                        onClick={() => setSelectedPreviewSkills({})}
                        className="min-h-9 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-[11px] text-zinc-300 hover:border-zinc-500"
                      >
                        Clear
                      </button>
                    </div>
                  </div>

                  {previewData.availableSkills.length === 0 ? (
                    <p className="text-zinc-400">
                      No skill directories containing SKILL.md were found in this repository.
                    </p>
                  ) : (
                    <ul className="max-h-60 space-y-1.5 overflow-y-auto pr-1">
                      {previewData.availableSkills.map((item) => {
                        const checked = Boolean(selectedPreviewSkills[item.name]);
                        return (
                          <li key={item.name}>
                            <label className="flex min-h-11 cursor-pointer items-start gap-2.5 rounded-lg border border-zinc-800 bg-[#111113] p-2.5 hover:border-zinc-700">
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={(e) =>
                                  setSelectedPreviewSkills((prev) => ({
                                    ...prev,
                                    [item.name]: e.target.checked
                                  }))
                                }
                                className="mt-0.5 h-4 w-4 accent-zinc-200"
                              />
                              <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-2">
                                  <span className="font-mono font-medium text-zinc-100">
                                    {item.name}
                                  </span>
                                  {item.status === "new" && (
                                    <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] text-zinc-300">
                                      New
                                    </span>
                                  )}
                                  {item.status === "update" && (
                                    <span className="rounded border border-zinc-700 bg-zinc-900 px-1.5 py-0.5 text-[10px] text-zinc-200">
                                      Update
                                    </span>
                                  )}
                                  {item.status === "conflict" && (
                                    <span className="inline-flex items-center gap-1 rounded border border-amber-500/40 bg-amber-950/30 px-1.5 py-0.5 text-[10px] text-amber-200">
                                      Conflict · {item.existingSource}
                                    </span>
                                  )}
                                </div>
                                {item.description && (
                                  <p className="mt-0.5 text-[11px] text-zinc-400">
                                    {item.description}
                                  </p>
                                )}
                              </div>
                            </label>
                          </li>
                        );
                      })}
                    </ul>
                  )}

                  <div className="flex items-center justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => setPreviewData(null)}
                      className="min-h-11 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs text-zinc-300 hover:border-zinc-500 sm:min-h-9"
                    >
                      Dismiss Preview
                    </button>
                    <button
                      type="button"
                      disabled={isInstallingSkills || selectedPreviewCount === 0}
                      onClick={() => void handleInstallSelectedSkills()}
                      className="min-h-11 rounded-lg bg-zinc-100 px-3.5 py-1.5 text-xs font-semibold text-zinc-950 transition hover:bg-white focus-visible:ring-2 focus-visible:ring-zinc-400 disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-9"
                    >
                      {isInstallingSkills
                        ? "Installing…"
                        : `Install Selected (${selectedPreviewCount})`}
                    </button>
                  </div>
                </div>
              )}

              <div className="space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                    Installed Workspace Skills ({skillsList.length})
                  </h3>
                  <div className="flex items-center gap-2">
                    {skillsLoading && <span className="text-[11px] text-zinc-400">Loading…</span>}
                    {groupedSkills.length > 0 && (
                      <button
                        type="button"
                        onClick={toggleAllPacks}
                        className="min-h-8 cursor-pointer rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1 text-[11px] font-medium text-zinc-300 transition hover:border-zinc-600 hover:text-zinc-100"
                      >
                        {allPacksExpanded ? "Collapse All" : "Expand All"}
                      </button>
                    )}
                  </div>
                </div>

                {skillsList.length > 0 && (
                  <input
                    type="search"
                    aria-label="Filter installed skills"
                    value={installedSkillsFilter}
                    onChange={(event) => setInstalledSkillsFilter(event.target.value)}
                    placeholder="Filter installed skills or packs…"
                    className="min-h-9 w-full rounded-lg border border-zinc-800 bg-[#111113] px-3 py-1.5 text-xs text-zinc-100 placeholder:text-zinc-500 focus:border-sky-500 focus:outline-none"
                  />
                )}

                {!skillsLoading && groupedSkills.length === 0 ? (
                  <p className="rounded-xl border border-zinc-800 bg-[#111113]/60 p-4 text-center text-zinc-400">
                    No skills installed yet. Enter `mattpocock/skills` above to preview and install.
                  </p>
                ) : filteredSkillGroups.length === 0 ? (
                  <p className="rounded-xl border border-zinc-800 bg-[#111113]/60 p-4 text-center text-zinc-400">
                    No installed skills match &ldquo;{installedSkillsFilter.trim()}&rdquo;.
                  </p>
                ) : (
                  filteredSkillGroups.map((group) => {
                    const sourceGroup = groupedSkills.find((g) => g.id === group.id) ?? group;
                    const isExpanded =
                      isFilteringInstalled || (expandedPackIds[group.id] ?? autoExpandPacks);
                    const isBulkBusy = bulkBusyPackId === group.id;
                    const hasEnabled = sourceGroup.enabledCount > 0;

                    return (
                      <div
                        key={group.id}
                        className="space-y-2 rounded-xl border border-zinc-800 bg-[#111113] p-3"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <button
                            type="button"
                            aria-expanded={isExpanded}
                            onClick={() =>
                              setExpandedPackIds((prev) => ({
                                ...prev,
                                [group.id]: !(prev[group.id] ?? autoExpandPacks)
                              }))
                            }
                            className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left focus-visible:ring-2 focus-visible:ring-zinc-400"
                          >
                            <span className="font-mono text-xs text-zinc-400">
                              {isExpanded ? "▾" : "▸"}
                            </span>
                            <span className="truncate font-medium text-zinc-100">
                              {group.label}
                            </span>
                            {group.commitSha && (
                              <span className="font-mono text-[11px] text-zinc-400">
                                @{group.commitSha.slice(0, 7)}
                              </span>
                            )}
                            <span className="rounded-full border border-zinc-800 bg-zinc-900 px-2 py-0.5 font-mono text-[10px] text-zinc-300 tabular-nums">
                              {sourceGroup.enabledCount}/{sourceGroup.skills.length} enabled
                            </span>
                            {isFilteringInstalled &&
                              group.skills.length !== sourceGroup.skills.length && (
                                <span className="font-mono text-[10px] text-sky-300">
                                  ({group.skills.length} shown)
                                </span>
                              )}
                          </button>

                          <div className="flex flex-wrap items-center gap-1.5">
                            <button
                              type="button"
                              disabled={isBulkBusy}
                              onClick={() =>
                                void handleTogglePackEnabled(sourceGroup, !hasEnabled)
                              }
                              className="min-h-9 cursor-pointer rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-[11px] font-medium text-zinc-200 transition hover:border-zinc-500 disabled:opacity-50"
                            >
                              {isBulkBusy
                                ? "Updating…"
                                : hasEnabled
                                  ? "Disable All"
                                  : "Enable All"}
                            </button>

                            {group.repo && (
                              <button
                                type="button"
                                disabled={syncingRepo === group.repo || isBulkBusy}
                                onClick={() => void handleSyncPack(group.repo!)}
                                className="min-h-9 cursor-pointer rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-[11px] font-medium text-zinc-200 transition hover:border-zinc-500 disabled:opacity-50"
                              >
                                {syncingRepo === group.repo ? "Syncing…" : "Sync"}
                              </button>
                            )}
                          </div>
                        </div>

                        {isExpanded && (
                          <ul className="space-y-2 border-t border-zinc-800/80 pt-2">
                            {group.skills.map((skill) => {
                              const enabled = skill.enabled !== false;
                              const scope = skill.providers ?? ["*"];
                              const isBusy = busySkillName === skill.name || isBulkBusy;
                              const confirmingRemove = confirmRemoveSkill === skill.name;

                              return (
                                <li
                                  key={skill.name}
                                  className="flex flex-col gap-2 rounded-lg border border-zinc-800/90 bg-[#141416] p-2.5"
                                >
                                  <div className="flex flex-wrap items-start justify-between gap-2">
                                    <div className="min-w-0 flex-1">
                                      <div className="flex flex-wrap items-center gap-2">
                                        <span
                                          className={`font-mono font-medium ${
                                            enabled ? "text-zinc-100" : "text-zinc-500 line-through"
                                          }`}
                                        >
                                          {skill.name}
                                        </span>
                                        <span className="rounded border border-zinc-800 bg-zinc-900 px-1.5 py-0.5 font-mono text-[10px] text-zinc-400">
                                          {scope.includes("*") ? "all agents" : scope.join(", ")}
                                        </span>
                                        {!enabled && (
                                          <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] text-zinc-400">
                                            Disabled
                                          </span>
                                        )}
                                      </div>
                                      {skill.description && (
                                        <p className="mt-1 text-[11px] text-zinc-400">
                                          {skill.description}
                                        </p>
                                      )}
                                    </div>

                                    <div className="flex flex-wrap items-center gap-1.5">
                                      <button
                                        type="button"
                                        disabled={isBusy}
                                        aria-label={`${enabled ? "Disable" : "Enable"} ${skill.name}`}
                                        onClick={() => void handleToggleSkillEnabled(skill)}
                                        className="min-h-9 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-[11px] font-medium text-zinc-200 transition hover:border-zinc-500 disabled:opacity-50"
                                      >
                                        {enabled ? "Disable" : "Enable"}
                                      </button>

                                      {confirmingRemove ? (
                                        <>
                                          <button
                                            type="button"
                                            disabled={isBusy}
                                            onClick={() => void handleRemoveSkill(skill.name)}
                                            className="min-h-9 rounded-lg border border-rose-500/40 bg-rose-500/15 px-2.5 py-1 text-[11px] font-medium text-rose-200 hover:bg-rose-500/25 disabled:opacity-50"
                                          >
                                            Confirm Remove
                                          </button>
                                          <button
                                            type="button"
                                            disabled={isBusy}
                                            onClick={() => setConfirmRemoveSkill(null)}
                                            className="min-h-9 rounded-lg border border-zinc-700 px-2 py-1 text-[11px] text-zinc-300"
                                          >
                                            Cancel
                                          </button>
                                        </>
                                      ) : (
                                        <button
                                          type="button"
                                          disabled={isBusy}
                                          aria-label={`Remove ${skill.name}`}
                                          onClick={() => setConfirmRemoveSkill(skill.name)}
                                          className="min-h-9 rounded-lg border border-rose-500/35 bg-rose-500/10 px-2.5 py-1 text-[11px] font-medium text-rose-300 transition hover:bg-rose-500/20 disabled:opacity-50"
                                        >
                                          Remove
                                        </button>
                                      )}
                                    </div>
                                  </div>

                                  {providers.length > 0 && (
                                    <div className="flex flex-wrap items-center gap-1.5 border-t border-zinc-800/70 pt-2 text-[11px]">
                                      <span className="text-zinc-500">Agents:</span>
                                      <button
                                        type="button"
                                        disabled={isBusy}
                                        aria-pressed={scope.includes("*")}
                                        onClick={() => void handleToggleSkillProvider(skill, "*")}
                                        className={`rounded border px-2 py-0.5 text-[10px] transition ${
                                          scope.includes("*")
                                            ? "border-zinc-500 bg-zinc-800 text-zinc-100"
                                            : "border-zinc-800 bg-zinc-900 text-zinc-400 hover:text-zinc-200"
                                        }`}
                                      >
                                        All (*)
                                      </button>
                                      {providers.map((provider) => {
                                        const active =
                                          !scope.includes("*") && scope.includes(provider.id);
                                        return (
                                          <button
                                            key={provider.id}
                                            type="button"
                                            disabled={isBusy}
                                            aria-pressed={active}
                                            onClick={() =>
                                              void handleToggleSkillProvider(skill, provider.id)
                                            }
                                            className={`rounded border px-2 py-0.5 font-mono text-[10px] transition ${
                                              active
                                                ? "border-zinc-500 bg-zinc-800 text-zinc-100"
                                                : "border-zinc-800 bg-zinc-900 text-zinc-400 hover:text-zinc-200"
                                            }`}
                                          >
                                            {provider.id}
                                          </button>
                                        );
                                      })}
                                    </div>
                                  )}
                                </li>
                              );
                            })}
                          </ul>
                        )}
                      </div>
                    );
                  })
                )}
              </div>

              {externalSkills.length > 0 && (
                <div className="space-y-2.5">
                  <div className="flex items-center justify-between">
                    <h3 className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                      Detected on Server / Provider Volume ({externalSkills.length})
                    </h3>
                  </div>

                  <ul className="space-y-2">
                    {externalSkills.map((item) => {
                      const extKey = `${item.sourceId}:${item.name}`;
                      const isImporting = importingExternalKey === extKey;
                      return (
                        <li
                          key={extKey}
                          className="flex flex-wrap items-start justify-between gap-2 rounded-xl border border-zinc-800 bg-[#111113] p-3"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="font-mono font-medium text-zinc-100">
                                {item.name}
                              </span>
                              <span className="rounded border border-zinc-800 bg-zinc-900 px-1.5 py-0.5 text-[10px] text-zinc-400">
                                {item.sourceLabel}
                              </span>
                            </div>
                            {item.description && (
                              <p className="mt-1 text-[11px] text-zinc-400">{item.description}</p>
                            )}
                          </div>

                          {item.alreadyInWorkspace ? (
                            <span className="rounded border border-zinc-800 bg-zinc-900 px-2.5 py-1 text-[11px] text-zinc-400">
                              In Workspace
                            </span>
                          ) : (
                            <button
                              type="button"
                              disabled={isImporting}
                              onClick={() => void handleImportExternalSkill(item)}
                              className="min-h-9 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-[11px] font-medium text-zinc-200 transition hover:border-zinc-500 disabled:opacity-50"
                            >
                              {isImporting ? "Importing…" : "Import to Workspace"}
                            </button>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </DrawerSheet>
  );
}
