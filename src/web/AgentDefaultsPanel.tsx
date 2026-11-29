import { useEffect, useState } from "react";
import type { AcpConfigOption, ProviderSummary } from "../shared/chat.js";
import { fetchAgentSettings, fetchProviderCapabilities, updateAgentSettings } from "./chatClient.js";

export interface AgentDefaultsPanelProps {
  providers: readonly ProviderSummary[];
  /** Called after saving, so new-session defaults update immediately. */
  onSaved?: (defaultProviderId: string, defaultModels: Record<string, string>) => void;
}

export function modelChoices(
  configOptions: readonly AcpConfigOption[]
): Array<{ value: string; name: string; description?: string }> {
  const modelOption = configOptions.find((option) => option.id === "model" || option.category === "model");
  return modelOption
    ? modelOption.options.map((option) => ({
        value: option.value,
        name: option.name,
        ...(option.description ? { description: option.description } : {})
      }))
    : [];
}

/** Settings → Agents: the default agent for new sessions and a default model per agent. */
export function AgentDefaultsPanel({ providers, onSaved }: AgentDefaultsPanelProps) {
  const [defaultProviderId, setDefaultProviderId] = useState<string>("");
  const [defaultModels, setDefaultModels] = useState<Record<string, string>>({});
  const [choices, setChoices] = useState<Record<string, Array<{ value: string; name: string }>>>({});
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ tone: "ok" | "error"; text: string } | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    void fetchAgentSettings(controller.signal)
      .then((settings) => {
        setDefaultProviderId(settings.defaultProviderId);
        setDefaultModels(settings.defaultModels);
      })
      .catch(() => setMessage({ tone: "error", text: "Couldn't load agent settings" }));
    for (const provider of providers) {
      void fetchProviderCapabilities(provider.id, { signal: controller.signal })
        .then((caps) => setChoices((prev) => ({ ...prev, [provider.id]: modelChoices(caps.configOptions) })))
        .catch(() => {
          // Without capabilities the model can still be typed.
        });
    }
    return () => controller.abort();
  }, [providers]);

  const save = async () => {
    setSaving(true);
    setMessage(null);
    try {
      const saved = await updateAgentSettings({ defaultProviderId, defaultModels });
      setMessage({ tone: "ok", text: "Saved. New sessions use these defaults." });
      onSaved?.(saved.defaultProviderId, saved.defaultModels);
    } catch (error) {
      setMessage({ tone: "error", text: error instanceof Error ? error.message : "Couldn't save" });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="flex flex-col gap-3 text-xs text-zinc-300">
      <p className="text-zinc-400">
        New sessions start with the default agent. A session keeps its agent; start a new session to switch.
      </p>
      <fieldset className="flex flex-col gap-2">
        <legend className="mb-1 text-[11px] uppercase tracking-wider text-zinc-400">Agents</legend>
        {providers.map((provider) => {
          const options = choices[provider.id] ?? [];
          const listId = `agent-models-${provider.id}`;
          return (
            <div
              key={provider.id}
              className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-zinc-800 bg-[#111113] p-3"
            >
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
                  <span className="rounded-full bg-sky-500/15 px-2 py-0.5 text-[10px] text-sky-200">Default</span>
                )}
              </label>
              <label className="flex items-center gap-2">
                <span className="text-zinc-400">Default model</span>
                <input
                  list={listId}
                  aria-label={`Default model for ${provider.displayName}`}
                  value={defaultModels[provider.id] ?? ""}
                  placeholder="Agent default"
                  onChange={(e) => setDefaultModels((prev) => ({ ...prev, [provider.id]: e.target.value.trim() }))}
                  className="min-h-9 w-44 rounded-lg border border-zinc-700 bg-zinc-950 px-2 font-mono text-[11px] text-zinc-100 placeholder:text-zinc-500 focus:border-sky-500 focus:outline-none"
                />
                <datalist id={listId}>
                  {options.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.name}
                    </option>
                  ))}
                </datalist>
              </label>
            </div>
          );
        })}
      </fieldset>
      <div className="flex items-center justify-between gap-2">
        {message ? (
          <p role={message.tone === "error" ? "alert" : "status"} className={message.tone === "error" ? "text-rose-300" : "text-emerald-300"}>
            {message.text}
          </p>
        ) : (
          <span />
        )}
        <button
          type="button"
          disabled={saving || !defaultProviderId}
          onClick={() => void save()}
          className="min-h-9 rounded-lg bg-zinc-100 px-4 text-xs font-semibold text-zinc-950 transition hover:bg-white disabled:opacity-60"
        >
          {saving ? "Saving…" : "Save defaults"}
        </button>
      </div>
    </div>
  );
}
