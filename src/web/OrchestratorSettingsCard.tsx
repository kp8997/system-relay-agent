import { useMemo } from "react";
import type {
  AcpModelCatalogEntry,
  OrchestratorSettings,
  ReasoningEffort
} from "../shared/chat.js";
import {
  buildOrchestratorCatalog,
  DEFAULT_ORCHESTRATOR_EXECUTOR_ID,
  defaultPlannerForOrchestratorModel,
  EFFORT_DISPLAY_LABELS,
  type OrchestratorModelFamily,
  parseModelEffortSlug,
  pickEffortForBaseModel,
  resolveOrchestratorDisplay
} from "./orchestratorModels.js";

export interface OrchestratorSettingsCardProps {
  value: OrchestratorSettings | undefined;
  availableModels?: readonly AcpModelCatalogEntry[];
  sessionModelId?: string | null;
  compact?: boolean;
  disabled?: boolean;
  onChange: (next: OrchestratorSettings) => void;
  /** Compact composer mode: immediate Save/Apply controls. */
  isSaving?: boolean;
  errorMessage?: string | null;
  onApply?: () => void;
  onClose?: () => void;
}

interface RoleRowProps {
  role: "planner" | "executor";
  title: string;
  description: string;
  selectedModelId: string;
  isDefault: boolean;
  catalog: OrchestratorModelFamily[];
  disabled?: boolean;
  compact?: boolean;
  onSelectModelId: (nextModelId: string) => void;
}

function groupCatalogByFamily(
  catalog: readonly OrchestratorModelFamily[]
): Array<{ label: string; items: OrchestratorModelFamily[] }> {
  const groups = new Map<string, OrchestratorModelFamily[]>();
  for (const item of catalog) {
    const existing = groups.get(item.family);
    if (existing) {
      existing.push(item);
    } else {
      groups.set(item.family, [item]);
    }
  }
  return [...groups].map(([label, items]) => ({ label, items }));
}

function OrchestratorRoleRow({
  role,
  title,
  description,
  selectedModelId,
  isDefault,
  catalog,
  disabled = false,
  compact = false,
  onSelectModelId
}: RoleRowProps) {
  const parsed = parseModelEffortSlug(selectedModelId);
  const matchedFamily = catalog.find((item) => item.baseId === parsed.baseId) ?? null;
  const familyGroups = useMemo(() => groupCatalogByFamily(catalog), [catalog]);
  const roleLabelPrefix = role === "planner" ? "Orchestrator Planner" : "Orchestrator Executor";

  const effectiveEfforts = matchedFamily?.efforts ?? [];
  const activeEffort =
    (parsed.effort && effectiveEfforts.some((item) => item.effort === parsed.effort)
      ? parsed.effort
      : effectiveEfforts[0]?.effort) ?? parsed.effort;

  return (
    <div
      className={`flex flex-col gap-2 ${compact ? "p-2.5" : "p-3"} sm:flex-row sm:items-center sm:justify-between sm:gap-3`}
    >
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="font-medium text-zinc-100">{title}</span>
          <span
            className={`rounded-full px-1.5 py-0.5 text-[10px] font-medium ${
              isDefault
                ? "bg-zinc-800/90 text-zinc-400"
                : "bg-sky-500/15 text-sky-300"
            }`}
          >
            {isDefault ? "Default" : "Custom"}
          </span>
        </div>
        <p className={`mt-0.5 text-zinc-400 ${compact ? "text-[11px] leading-snug" : "text-xs"}`}>
          {description}
        </p>
      </div>

      <div className="flex shrink-0 flex-wrap items-center gap-1.5">
        <select
          aria-label={`${roleLabelPrefix} Model`}
          disabled={disabled}
          value={matchedFamily ? matchedFamily.baseId : selectedModelId}
          onChange={(e) => {
            const nextBaseId = e.target.value;
            const nextFamily = catalog.find((item) => item.baseId === nextBaseId);
            if (!nextFamily) {
              onSelectModelId(nextBaseId);
              return;
            }
            const nextVariant = pickEffortForBaseModel(nextFamily, parsed.effort, role);
            onSelectModelId(nextVariant.modelId);
          }}
          className="min-h-11 max-w-full rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-base text-zinc-100 focus:border-sky-500 focus-visible:ring-2 focus-visible:ring-sky-400 disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-9 sm:text-xs"
        >
          {!matchedFamily && (
            <option value={selectedModelId}>{selectedModelId}</option>
          )}
          {familyGroups.map((group) => (
            <optgroup key={group.label} label={group.label}>
              {group.items.map((item) => (
                <option key={item.baseId} value={item.baseId}>
                  {item.name}
                </option>
              ))}
            </optgroup>
          ))}
        </select>

        {effectiveEfforts.length > 0 && (
          <select
            aria-label={`${roleLabelPrefix} Effort`}
            disabled={disabled}
            value={activeEffort ?? ""}
            onChange={(e) => {
              const nextEffort = e.target.value as ReasoningEffort;
              const match = effectiveEfforts.find((item) => item.effort === nextEffort);
              if (match) {
                onSelectModelId(match.modelId);
              } else if (matchedFamily) {
                onSelectModelId(`${matchedFamily.baseId}-${nextEffort}`);
              }
            }}
            className="min-h-11 rounded-lg border border-zinc-800 bg-zinc-900 px-2 py-1.5 text-base font-medium text-zinc-200 focus:border-sky-500 focus-visible:ring-2 focus-visible:ring-sky-400 disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-9 sm:text-xs"
          >
            {effectiveEfforts.map((opt) => (
              <option key={opt.effort} value={opt.effort}>
                {EFFORT_DISPLAY_LABELS[opt.effort]}
              </option>
            ))}
          </select>
        )}
      </div>
    </div>
  );
}

/**
 * Antigravity-style Orchestrator Planner & Executor model + reasoning effort picker.
 * Used both inside Provider Inspector → Settings and directly in the chat composer popover.
 */
export function OrchestratorSettingsCard({
  value,
  availableModels,
  sessionModelId,
  compact = false,
  disabled = false,
  onChange,
  isSaving = false,
  errorMessage = null,
  onApply,
  onClose
}: OrchestratorSettingsCardProps) {
  const catalog = useMemo(() => buildOrchestratorCatalog(availableModels), [availableModels]);
  const resolved = resolveOrchestratorDisplay(value, sessionModelId);
  const defaultPlanner = defaultPlannerForOrchestratorModel(sessionModelId);
  const hasCustom = !resolved.plannerIsDefault || !resolved.executorIsDefault;

  const updateRole = (role: "planner" | "executor", nextModelId: string) => {
    const next: OrchestratorSettings = { ...(value ?? {}) };
    const defaultForRole = role === "planner" ? defaultPlanner : DEFAULT_ORCHESTRATOR_EXECUTOR_ID;
    if (!nextModelId || nextModelId === defaultForRole) {
      delete next[role];
    } else {
      next[role] = nextModelId;
    }
    onChange(next);
  };

  return (
    <div
      data-testid="orchestrator-settings-card"
      className={`space-y-2 rounded-xl border border-zinc-800 bg-[#111113] ${compact ? "p-3" : "p-3.5"}`}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="text-xs font-semibold text-zinc-100">Orchestrator Settings</h3>
          <p className="mt-0.5 text-[11px] leading-relaxed text-zinc-400">
            Choose the models Orchestrator uses. A larger, smarter planner model with a faster,
            cheaper executor gives high quality for fewer tokens.
          </p>
        </div>
        {hasCustom && (
          <button
            type="button"
            disabled={disabled || isSaving}
            onClick={() => onChange({})}
            className="min-h-8 shrink-0 rounded-md border border-zinc-700 bg-zinc-900 px-2 py-1 text-[11px] font-medium text-zinc-300 transition hover:border-zinc-500 hover:text-zinc-100 disabled:opacity-50"
          >
            Reset Orchestrator
          </button>
        )}
      </div>

      <div className="divide-y divide-zinc-800/80 rounded-xl border border-zinc-800/90 bg-zinc-950/60">
        <OrchestratorRoleRow
          role="planner"
          title="Orchestrator Model"
          description="Plans the work, makes design decisions, and reviews the result."
          selectedModelId={resolved.plannerId}
          isDefault={resolved.plannerIsDefault}
          catalog={catalog}
          disabled={disabled || isSaving}
          compact={compact}
          onSelectModelId={(nextId) => updateRole("planner", nextId)}
        />
        <OrchestratorRoleRow
          role="executor"
          title="Executor Model"
          description="Carries out the plan: searches, edits, builds, and tests. Pick a faster, cheaper model."
          selectedModelId={resolved.executorId}
          isDefault={resolved.executorIsDefault}
          catalog={catalog}
          disabled={disabled || isSaving}
          compact={compact}
          onSelectModelId={(nextId) => updateRole("executor", nextId)}
        />
      </div>

      {errorMessage && (
        <p role="alert" className="text-[11px] text-rose-300">
          {errorMessage}
        </p>
      )}

      {onApply && (
        <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
          {onClose && (
            <button
              type="button"
              disabled={isSaving}
              onClick={onClose}
              className="min-h-9 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1 text-xs font-medium text-zinc-300 transition hover:border-zinc-500 hover:text-zinc-100 disabled:opacity-50"
            >
              Cancel
            </button>
          )}
          <button
            type="button"
            disabled={disabled || isSaving}
            onClick={onApply}
            className="min-h-9 rounded-lg bg-zinc-100 px-3.5 py-1 text-xs font-semibold text-zinc-950 transition hover:bg-white disabled:cursor-not-allowed disabled:opacity-50"
          >
            {isSaving ? "Saving…" : "Apply to Orchestrator"}
          </button>
        </div>
      )}
    </div>
  );
}
