import {
  isOrchestratorModelId,
  type AcpConfigOption,
  type AcpConfigOptionChoice,
  type AcpModelCatalogEntry,
  type OrchestratorSettings,
  type ProviderCapabilitiesResponse,
  type ReasoningEffort
} from "../shared/chat.js";
import { modelFamily } from "./modelLabels.js";

export const DEFAULT_ORCHESTRATOR_PLANNER_ID = "gemini-4-neon-high";
export const DEFAULT_ORCHESTRATOR_EXECUTOR_ID = "gemini-4-hydrogen-medium";

export const EFFORT_ORDER: readonly ReasoningEffort[] = ["low", "medium", "high", "xhigh", "max"];

export const EFFORT_DISPLAY_LABELS: Record<ReasoningEffort, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max"
};

/**
 * Fallback concrete model catalog verified against live `agy 1.5.28` when
 * `/api/providers/agy/capabilities` has not returned `availableModels` yet.
 */
export const FALLBACK_AGY_AVAILABLE_MODELS: readonly AcpModelCatalogEntry[] = [
  { modelId: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
  { modelId: "gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)" },
  { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
  { modelId: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (XHigh)" },
  { modelId: "gemini-4-carbon-low", name: "Gemini 4 Carbon (Low)" },
  { modelId: "gemini-4-carbon-medium", name: "Gemini 4 Carbon (Medium)" },
  { modelId: "gemini-4-carbon-high", name: "Gemini 4 Carbon (High)" },
  { modelId: "gemini-4-hydrogen-low", name: "Gemini 4 Hydrogen (Low)" },
  { modelId: "gemini-4-hydrogen-medium", name: "Gemini 4 Hydrogen (Medium)" },
  { modelId: "gemini-4-hydrogen-high", name: "Gemini 4 Hydrogen (High)" },
  { modelId: "gemini-4-hydrogen-xhigh", name: "Gemini 4 Hydrogen (XHigh)" },
  { modelId: "claude-opus-5-5-low", name: "Claude Opus 5.5 (Low)" },
  { modelId: "claude-opus-5-5-medium", name: "Claude Opus 5.5 (Medium)" },
  { modelId: "claude-opus-5-5-high", name: "Claude Opus 5.5 (High)" },
  { modelId: "claude-sonnet-5-5-low", name: "Claude Sonnet 5.5 (Low)" },
  { modelId: "claude-sonnet-5-5-medium", name: "Claude Sonnet 5.5 (Medium)" },
  { modelId: "claude-sonnet-5-5-high", name: "Claude Sonnet 5.5 (High)" }
];

export interface OrchestratorEffortOption {
  effort: ReasoningEffort;
  label: string;
  modelId: string;
}

export interface OrchestratorModelFamily {
  baseId: string;
  name: string;
  family: string;
  efforts: OrchestratorEffortOption[];
}

const SLUG_EFFORT_REGEX = /^(.*)-(low|medium|high|xhigh|max)$/i;
const NAME_EFFORT_SUFFIX_REGEX =
  /\s*(?:\((?:Extra\s+High|XHigh|Medium|High|Low|Max|Extra)\)|(?:Extra\s+High|XHigh|Medium|High|Low|Max))\s*$/i;

export function parseModelEffortSlug(modelId: string): {
  baseId: string;
  effort: ReasoningEffort | null;
} {
  const trimmed = modelId.trim();
  const match = SLUG_EFFORT_REGEX.exec(trimmed);
  if (!match) {
    return { baseId: trimmed, effort: null };
  }
  return {
    baseId: match[1]!,
    effort: match[2]!.toLowerCase() as ReasoningEffort
  };
}

export function stripEffortFromModelName(name: string): string {
  return name.replace(NAME_EFFORT_SUFFIX_REGEX, "").trim();
}

export function buildOrchestratorCatalog(
  availableModels?: readonly AcpModelCatalogEntry[]
): OrchestratorModelFamily[] {
  const source =
    availableModels && availableModels.length > 0
      ? availableModels
      : FALLBACK_AGY_AVAILABLE_MODELS;

  const grouped = new Map<
    string,
    {
      baseId: string;
      name: string;
      efforts: Map<ReasoningEffort, OrchestratorEffortOption>;
    }
  >();

  for (const entry of source) {
    if (!entry.modelId || isOrchestratorModelId(entry.modelId)) {
      continue;
    }
    const { baseId, effort } = parseModelEffortSlug(entry.modelId);
    if (!baseId) {
      continue;
    }
    const cleanName = stripEffortFromModelName(entry.name || baseId) || baseId;
    let familyEntry = grouped.get(baseId);
    if (!familyEntry) {
      familyEntry = {
        baseId,
        name: cleanName,
        efforts: new Map()
      };
      grouped.set(baseId, familyEntry);
    }
    if (effort) {
      familyEntry.efforts.set(effort, {
        effort,
        label: EFFORT_DISPLAY_LABELS[effort],
        modelId: entry.modelId
      });
    }
  }

  return [...grouped.values()]
    .map((entry) => ({
      baseId: entry.baseId,
      name: entry.name,
      family: modelFamily({ value: entry.baseId, name: entry.name }),
      efforts: EFFORT_ORDER.flatMap((effort) => {
        const option = entry.efforts.get(effort);
        return option ? [option] : [];
      })
    }))
    .filter((entry) => entry.efforts.length > 0);
}

export function defaultPlannerForOrchestratorModel(sessionModelId?: string | null): string {
  const normalized = sessionModelId?.trim().toLowerCase();
  if (normalized === "gemini-pro-orchestrator") {
    return "gemini-4-carbon-high";
  }
  return DEFAULT_ORCHESTRATOR_PLANNER_ID;
}

export function resolveOrchestratorDisplay(
  orchestrator: OrchestratorSettings | undefined,
  sessionModelId?: string | null
): {
  plannerId: string;
  executorId: string;
  plannerIsDefault: boolean;
  executorIsDefault: boolean;
} {
  const defaultPlanner = defaultPlannerForOrchestratorModel(sessionModelId);
  const customPlanner = orchestrator?.planner?.trim() || "";
  const customExecutor = orchestrator?.executor?.trim() || "";
  return {
    plannerId: customPlanner || defaultPlanner,
    executorId: customExecutor || DEFAULT_ORCHESTRATOR_EXECUTOR_ID,
    plannerIsDefault: !customPlanner,
    executorIsDefault: !customExecutor
  };
}

export function pickEffortForBaseModel(
  baseModel: OrchestratorModelFamily,
  preferredEffort: ReasoningEffort | null,
  role: "planner" | "executor"
): OrchestratorEffortOption {
  if (preferredEffort) {
    const exact = baseModel.efforts.find((item) => item.effort === preferredEffort);
    if (exact) {
      return exact;
    }
  }
  const roleDefault: ReasoningEffort = role === "planner" ? "high" : "medium";
  return (
    baseModel.efforts.find((item) => item.effort === roleDefault) ??
    baseModel.efforts[baseModel.efforts.length - 1]!
  );
}

export function shortenModelBaseName(name: string): string {
  return name
    .replace(/^Gemini\s+\d+(?:\.\d+)?\s+/i, "")
    .replace(/^Claude\s+/i, "")
    .trim();
}

export function formatConcreteModelLabel(
  modelId: string,
  availableModels?: readonly AcpModelCatalogEntry[],
  compact = false
): string {
  const catalog = buildOrchestratorCatalog(availableModels);
  const { baseId, effort } = parseModelEffortSlug(modelId);
  const family = catalog.find((item) => item.baseId === baseId);
  const rawName = family?.name ?? baseId;
  const displayName = compact ? shortenModelBaseName(rawName) : rawName;
  if (!effort) {
    return displayName;
  }
  const effortText = compact && effort === "xhigh" ? "XHigh" : EFFORT_DISPLAY_LABELS[effort];
  return compact ? `${displayName} ${effortText}` : `${displayName} · ${effortText}`;
}

/**
 * Returns valid effort choices for `modelId`.
 * Returns `null` for Orchestrator models (which configure Planner & Executor roles instead).
 */
export function resolveEffortOptionsForModel(
  modelId: string | null | undefined,
  capabilities: ProviderCapabilitiesResponse | null | undefined,
  fallbackOption?: AcpConfigOption
): AcpConfigOptionChoice[] | null {
  if (isOrchestratorModelId(modelId)) {
    return null;
  }

  const targetBaseId = modelId ? parseModelEffortSlug(modelId).baseId : "";
  if (targetBaseId && capabilities?.availableModels && capabilities.availableModels.length > 0) {
    const matchingEfforts = new Set<ReasoningEffort>();
    for (const entry of capabilities.availableModels) {
      const parsed = parseModelEffortSlug(entry.modelId);
      if (parsed.baseId === targetBaseId && parsed.effort) {
        matchingEfforts.add(parsed.effort);
      }
    }
    if (
      matchingEfforts.size >= 2 ||
      (matchingEfforts.size > 0 && (!fallbackOption || fallbackOption.options.length <= 1))
    ) {
      return EFFORT_ORDER.filter((level) => matchingEfforts.has(level)).map((level) => {
        const existingLabel = fallbackOption?.options.find((opt) => opt.value === level)?.name;
        return {
          value: level,
          name: existingLabel ?? EFFORT_DISPLAY_LABELS[level]
        };
      });
    }
  }

  if (fallbackOption && fallbackOption.options.length > 0) {
    return fallbackOption.options;
  }

  return EFFORT_ORDER.map((level) => ({
    value: level,
    name: EFFORT_DISPLAY_LABELS[level]
  }));
}
