import { useEffect, useState } from "react";
import {
  isOrchestratorModelId,
  SESSION_AUTONOMY_LEVELS,
  type AcpConfigOption,
  type AcpConfigOptionChoice,
  type ProviderCapabilitiesResponse,
  type ProviderSummary,
  type ReasoningEffort,
  type SessionAutonomy
} from "../shared/chat.js";
import { fetchAgentSettings, fetchProviderCapabilities, updateAgentSettings } from "./chatClient.js";
import { defaultChoiceLabel, groupModelChoices, withoutAgentDefault } from "./modelLabels.js";
import { EFFORT_DISPLAY_LABELS, resolveEffortOptionsForModel } from "./orchestratorModels.js";

export interface AgentDefaultsPanelProps {
  providers: readonly ProviderSummary[];
  capabilitiesByProvider?: Record<string, ProviderCapabilitiesResponse>;
  /** Called after saving, so new-session defaults update immediately. */
  onSaved?: (
    defaultProviderId: string,
    defaultModels: Record<string, string>,
    defaultEfforts?: Record<string, ReasoningEffort>,
    defaultAutonomy?: SessionAutonomy
  ) => void;
}

export function modelChoices(
  configOptions: readonly AcpConfigOption[]
): Array<{ value: string; name: string; description?: string }> {
  const modelOption = configOptions.find(
    (option) => option.id === "model" || option.category === "model"
  );
  return modelOption
    ? modelOption.options.map((option) => ({
        value: option.value,
        name: option.name,
        ...(option.description ? { description: option.description } : {})
      }))
    : [];
}

function findEffortOption(configOptions: readonly AcpConfigOption[]): AcpConfigOption | undefined {
  return configOptions.find(
    (option) =>
      option.category === "thought_level" ||
      option.id === "thought_level" ||
      option.id === "reasoning_effort" ||
      option.id === "effort"
  );
}

function resolveConcreteModelDefaultLabel(
  modelOption: AcpConfigOption | undefined,
  choices: readonly AcpConfigOptionChoice[]
): string {
  const fromAgentDefault = defaultChoiceLabel(choices, "");
  if (fromAgentDefault) {
    return fromAgentDefault;
  }
  const currentId = modelOption?.currentValue?.trim();
  if (currentId) {
    const match = choices.find((choice) => choice.value === currentId);
    return `Default (${match?.name ?? currentId})`;
  }
  return "Agent default";
}

function resolveConcreteEffortDefaultLabel(
  effortOption: AcpConfigOption | undefined,
  choices: readonly AcpConfigOptionChoice[]
): string {
  const fromAgentDefault = defaultChoiceLabel(choices, "");
  if (fromAgentDefault) {
    return fromAgentDefault;
  }
  const current = effortOption?.currentValue?.trim();
  if (current) {
    const knownLabel =
      choices.find((choice) => choice.value === current)?.name ??
      EFFORT_DISPLAY_LABELS[current as ReasoningEffort] ??
      current;
    return `Default (${knownLabel})`;
  }
  return "Agent default";
}

const AUTONOMY_LABELS: Record<SessionAutonomy, string> = {
  ask: "Ask first (Default)",
  auto: "Auto (Approve safe edits & commands)",
  full: "Full auto (No approval prompts)"
};

/** Settings → Agents: default agent, default model & effort per agent, and default autonomy for new sessions. */
export function AgentDefaultsPanel({
  providers,
  capabilitiesByProvider,
  onSaved
}: AgentDefaultsPanelProps) {
  const [defaultProviderId, setDefaultProviderId] = useState<string>("");
  const [defaultModels, setDefaultModels] = useState<Record<string, string>>({});
  const [defaultEfforts, setDefaultEfforts] = useState<Record<string, ReasoningEffort>>({});
  const [defaultAutonomy, setDefaultAutonomy] = useState<SessionAutonomy>("ask");
  const [capsByProvider, setCapsByProvider] = useState<
    Record<string, ProviderCapabilitiesResponse>
  >(() => capabilitiesByProvider ?? {});
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ tone: "ok" | "error"; text: string } | null>(null);

  useEffect(() => {
    if (capabilitiesByProvider) {
      setCapsByProvider((prev) => ({ ...capabilitiesByProvider, ...prev }));
    }
  }, [capabilitiesByProvider]);

  useEffect(() => {
    const controller = new AbortController();
    void fetchAgentSettings(controller.signal)
      .then((settings) => {
        if (controller.signal.aborted) {
          return;
        }
        setDefaultProviderId(settings.defaultProviderId);
        setDefaultModels(settings.defaultModels);
        setDefaultEfforts(settings.defaultEfforts ?? {});
        setDefaultAutonomy(settings.defaultAutonomy ?? "ask");
      })
      .catch(() => setMessage({ tone: "error", text: "Couldn't load agent settings" }));

    for (const provider of providers) {
      if (capabilitiesByProvider?.[provider.id]) {
        continue;
      }
      void fetchProviderCapabilities(provider.id, { signal: controller.signal })
        .then((caps) => {
          if (!controller.signal.aborted) {
            setCapsByProvider((prev) => ({ ...prev, [provider.id]: caps }));
          }
        })
        .catch(() => {
          // Probe failure still leaves manual/default fallback available.
        });
    }
    return () => controller.abort();
  }, [providers, capabilitiesByProvider]);

  const save = async () => {
    setSaving(true);
    setMessage(null);
    try {
      const normalizedEfforts: Record<string, ReasoningEffort | null> = {};
      for (const provider of providers) {
        const chosenModel = defaultModels[provider.id] ?? "";
        const effortVal = defaultEfforts[provider.id];
        normalizedEfforts[provider.id] =
          !isOrchestratorModelId(chosenModel) && effortVal ? effortVal : null;
      }
      const saved = await updateAgentSettings({
        defaultProviderId,
        defaultModels,
        defaultEfforts: normalizedEfforts,
        defaultAutonomy
      });
      setDefaultModels(saved.defaultModels);
      setDefaultEfforts(saved.defaultEfforts ?? {});
      setDefaultAutonomy(saved.defaultAutonomy ?? "ask");
      setMessage({ tone: "ok", text: "Saved. New sessions use these defaults." });
      onSaved?.(
        saved.defaultProviderId,
        saved.defaultModels,
        saved.defaultEfforts,
        saved.defaultAutonomy
      );
    } catch (error) {
      setMessage({ tone: "error", text: error instanceof Error ? error.message : "Couldn't save" });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="flex flex-col gap-3 text-xs text-zinc-300">
      <p className="text-zinc-400">
        New sessions start with these defaults. A session keeps its agent; start a new session to
        switch agents.
      </p>

      <fieldset className="flex flex-col gap-2.5">
        <legend className="mb-1 text-[11px] uppercase tracking-wider text-zinc-400">Agents</legend>
        {providers.map((provider) => {
          const caps = capsByProvider[provider.id] ?? null;
          const configOpts = caps?.configOptions ?? [];
          const modelOpt = configOpts.find(
            (option) => option.id === "model" || option.category === "model"
          );
          const effortOpt = findEffortOption(configOpts);
          const rawModelChoices = modelChoices(configOpts);
          const storedModel = defaultModels[provider.id] ?? "";
          const effectiveModelForEffort = storedModel || modelOpt?.currentValue || "";
          const effortChoices = resolveEffortOptionsForModel(
            effectiveModelForEffort,
            caps,
            effortOpt
          );
          const modelGroups = groupModelChoices(withoutAgentDefault(rawModelChoices));
          const storedModelUnknown =
            Boolean(storedModel) &&
            !rawModelChoices.some((choice) => choice.value === storedModel);
          const currentEffortValue = defaultEfforts[provider.id] ?? "";

          return (
            <div
              key={provider.id}
              className="flex flex-col gap-2.5 rounded-xl border border-zinc-800 bg-[#111113] p-3"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="inline-flex min-h-9 items-center gap-2 font-medium text-zinc-100">
                  <input
                    type="radio"
                    name="default-agent"
                    checked={defaultProviderId === provider.id}
                    onChange={() => setDefaultProviderId(provider.id)}
                    className="h-4 w-4 accent-sky-400"
                  />
                  {provider.displayName}
                  {defaultProviderId === provider.id && (
                    <span className="rounded-full bg-sky-500/15 px-2 py-0.5 text-[10px] text-sky-200">
                      Default
                    </span>
                  )}
                </label>
              </div>

              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <label className="flex flex-col gap-1">
                  <span className="text-[11px] text-zinc-400">Default model</span>
                  <select
                    aria-label={`Default model for ${provider.displayName}`}
                    value={storedModel}
                    onChange={(e) => {
                      const nextModel = e.target.value;
                      setDefaultModels((prev) => ({ ...prev, [provider.id]: nextModel }));
                      if (isOrchestratorModelId(nextModel)) {
                        setDefaultEfforts((prev) => {
                          const copy = { ...prev };
                          delete copy[provider.id];
                          return copy;
                        });
                      }
                    }}
                    className="min-h-11 rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-base text-zinc-100 focus:border-sky-500 focus-visible:ring-2 focus-visible:ring-sky-400 sm:min-h-9 sm:text-xs"
                  >
                    <option value="">
                      {resolveConcreteModelDefaultLabel(modelOpt, rawModelChoices)}
                    </option>
                    {storedModelUnknown && (
                      <option value={storedModel}>{storedModel}</option>
                    )}
                    {modelGroups.map((group) => (
                      <optgroup key={group.label} label={group.label}>
                        {group.choices.map((choice) => (
                          <option key={choice.value} value={choice.value}>
                            {choice.name}
                          </option>
                        ))}
                      </optgroup>
                    ))}
                  </select>
                </label>

                <div className="flex flex-col gap-1">
                  <span className="text-[11px] text-zinc-400">Default effort</span>
                  {effortChoices === null ? (
                    <div className="flex min-h-11 items-center rounded-lg border border-zinc-800/80 bg-zinc-950/70 px-2.5 py-1.5 text-[11px] text-zinc-400 sm:min-h-9">
                      Planner &amp; Executor efforts configured in Settings
                    </div>
                  ) : (
                    <select
                      aria-label={`Default effort for ${provider.displayName}`}
                      value={currentEffortValue}
                      onChange={(e) => {
                        const nextEffort = e.target.value as ReasoningEffort | "";
                        setDefaultEfforts((prev) => {
                          if (!nextEffort) {
                            const copy = { ...prev };
                            delete copy[provider.id];
                            return copy;
                          }
                          return { ...prev, [provider.id]: nextEffort };
                        });
                      }}
                      className="min-h-11 rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-base text-zinc-100 focus:border-sky-500 focus-visible:ring-2 focus-visible:ring-sky-400 sm:min-h-9 sm:text-xs"
                    >
                      <option value="">
                        {resolveConcreteEffortDefaultLabel(effortOpt, effortChoices)}
                      </option>
                      {withoutAgentDefault(effortChoices).map((choice) => (
                        <option key={choice.value} value={choice.value}>
                          {choice.name}
                        </option>
                      ))}
                    </select>
                  )}
                </div>
              </div>
            </div>
          );
        })}
      </fieldset>

      <div className="flex flex-col gap-1.5 rounded-xl border border-zinc-800 bg-[#111113] p-3">
        <label htmlFor="default-session-autonomy" className="font-medium text-zinc-100">
          Default Session Autonomy
        </label>
        <span className="text-zinc-400">
          Starting approval level for new manual conversations (can always be changed per chat).
        </span>
        <select
          id="default-session-autonomy"
          aria-label="Default session autonomy"
          value={defaultAutonomy}
          onChange={(e) => setDefaultAutonomy(e.target.value as SessionAutonomy)}
          className="min-h-11 rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-base text-zinc-100 focus:border-sky-500 focus-visible:ring-2 focus-visible:ring-sky-400 sm:min-h-9 sm:text-xs"
        >
          {SESSION_AUTONOMY_LEVELS.map((level) => (
            <option key={level} value={level}>
              {AUTONOMY_LABELS[level]}
            </option>
          ))}
        </select>
      </div>

      <div className="flex items-center justify-between gap-2">
        {message ? (
          <p
            role={message.tone === "error" ? "alert" : "status"}
            className={message.tone === "error" ? "text-rose-300" : "text-emerald-300"}
          >
            {message.text}
          </p>
        ) : (
          <span />
        )}
        <button
          type="button"
          disabled={saving || !defaultProviderId}
          onClick={() => void save()}
          className="min-h-11 rounded-lg bg-zinc-100 px-4 text-xs font-semibold text-zinc-950 transition hover:bg-white disabled:opacity-60 sm:min-h-9"
        >
          {saving ? "Saving…" : "Save defaults"}
        </button>
      </div>
    </div>
  );
}
