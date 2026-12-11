import { describe, expect, it } from "vitest";
import type { ProviderCapabilitiesResponse } from "../../shared/chat.js";
import {
  buildOrchestratorCatalog,
  FALLBACK_AGY_AVAILABLE_MODELS,
  formatConcreteModelLabel,
  parseModelEffortSlug,
  pickEffortForBaseModel,
  resolveEffortOptionsForModel,
  resolveOrchestratorDisplay
} from "../orchestratorModels.js";

describe("orchestratorModels", () => {
  it("parses effort suffixes from concrete model slugs while ignoring bare or orchestrator slugs", () => {
    expect(parseModelEffortSlug("gemini-4-neon-xhigh")).toEqual({
      baseId: "gemini-4-neon",
      effort: "xhigh"
    });
    expect(parseModelEffortSlug("claude-opus-5-5-high")).toEqual({
      baseId: "claude-opus-5-5",
      effort: "high"
    });
    expect(parseModelEffortSlug("gemini-4-hydrogen-medium")).toEqual({
      baseId: "gemini-4-hydrogen",
      effort: "medium"
    });
    expect(parseModelEffortSlug("gemini-4-neon")).toEqual({
      baseId: "gemini-4-neon",
      effort: null
    });
    expect(parseModelEffortSlug("gemini-pro-orchestrator-neon")).toEqual({
      baseId: "gemini-pro-orchestrator-neon",
      effort: null
    });
  });

  it("groups available models into concrete families with ordered efforts and filters out orchestrator models", () => {
    const catalog = buildOrchestratorCatalog([
      ...FALLBACK_AGY_AVAILABLE_MODELS,
      { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
      { modelId: "gemini-pro-orchestrator", name: "Orchestrator" }
    ]);

    expect(catalog.map((item) => item.baseId)).not.toContain("gemini-pro-orchestrator-neon");
    const neon = catalog.find((item) => item.baseId === "gemini-4-neon");
    expect(neon?.efforts.map((item) => item.effort)).toEqual(["low", "medium", "high", "xhigh"]);
    expect(neon?.efforts.map((item) => item.label)).toEqual([
      "Low",
      "Medium",
      "High",
      "Extra High"
    ]);

    const unparenthesized = buildOrchestratorCatalog([
      { modelId: "gemini-4-neon-low", name: "Gemini 4 Neon Low" },
      { modelId: "gemini-4-neon-xhigh", name: "Gemini 4 Neon Extra High" }
    ]);
    expect(unparenthesized[0]?.name).toBe("Gemini 4 Neon");
    expect(formatConcreteModelLabel("gemini-4-neon-xhigh", unparenthesized[0] ? [
      { modelId: "gemini-4-neon-low", name: "Gemini 4 Neon Low" },
      { modelId: "gemini-4-neon-xhigh", name: "Gemini 4 Neon Extra High" }
    ] : undefined, true)).toBe("Neon XHigh");
  });

  it("resolves default planner/executor for orchestrator variants and preserves preferred effort when valid", () => {
    expect(resolveOrchestratorDisplay(undefined, "gemini-pro-orchestrator-neon")).toEqual({
      plannerId: "gemini-4-neon-high",
      executorId: "gemini-4-hydrogen-medium",
      plannerIsDefault: true,
      executorIsDefault: true
    });
    expect(resolveOrchestratorDisplay(undefined, "gemini-pro-orchestrator")).toEqual({
      plannerId: "gemini-4-carbon-high",
      executorId: "gemini-4-hydrogen-medium",
      plannerIsDefault: true,
      executorIsDefault: true
    });
    expect(
      resolveOrchestratorDisplay(
        { planner: "claude-opus-5-5-high" },
        "gemini-pro-orchestrator-neon"
      )
    ).toEqual({
      plannerId: "claude-opus-5-5-high",
      executorId: "gemini-4-hydrogen-medium",
      plannerIsDefault: false,
      executorIsDefault: true
    });

    const catalog = buildOrchestratorCatalog(FALLBACK_AGY_AVAILABLE_MODELS);
    const opus = catalog.find((m) => m.baseId === "claude-opus-5-5")!;
    expect(pickEffortForBaseModel(opus, "xhigh", "planner").effort).toBe("high");
    expect(pickEffortForBaseModel(opus, "medium", "planner").effort).toBe("medium");
  });

  it("formats compact labels and returns null effort choices when an orchestrator model is active", () => {
    expect(formatConcreteModelLabel("gemini-4-neon-xhigh", FALLBACK_AGY_AVAILABLE_MODELS)).toBe(
      "Gemini 4 Neon · Extra High"
    );
    expect(
      formatConcreteModelLabel("gemini-4-neon-xhigh", FALLBACK_AGY_AVAILABLE_MODELS, true)
    ).toBe("Neon XHigh");
    expect(
      formatConcreteModelLabel("gemini-4-hydrogen-medium", FALLBACK_AGY_AVAILABLE_MODELS, true)
    ).toBe("Hydrogen Medium");

    const caps: ProviderCapabilitiesResponse = {
      providerId: "agy",
      agentInfo: null,
      agentCapabilities: {},
      authMethods: [],
      configOptions: [
        {
          id: "thought_level",
          category: "thought_level",
          name: "Reasoning effort",
          type: "select",
          currentValue: "high",
          options: [
            { value: "low", name: "Low" },
            { value: "high", name: "High" }
          ]
        }
      ],
      availableModels: [...FALLBACK_AGY_AVAILABLE_MODELS],
      modes: [],
      currentModeId: null,
      availableCommands: [],
      supportsImagePrompt: true,
      providerMeta: null,
      fetchedAt: "2026-12-11T00:00:00Z",
      cached: false
    };

    expect(resolveEffortOptionsForModel("gemini-pro-orchestrator-neon", caps, caps.configOptions[0])).toBeNull();
    expect(resolveEffortOptionsForModel("gemini-pro-orchestrator", caps, caps.configOptions[0])).toBeNull();
    expect(
      resolveEffortOptionsForModel("gemini-4-neon", caps, caps.configOptions[0])?.map(
        (opt) => opt.value
      )
    ).toEqual(["low", "medium", "high", "xhigh"]);
  });
});
