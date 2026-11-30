import { describe, expect, it } from "vitest";
import {
  defaultChoiceLabel,
  groupModelChoices,
  modelFamily,
  selectValue,
  withoutAgentDefault
} from "../modelLabels.js";

const claude = [
  { value: "default", name: "Default (recommended)", description: "Opus 5.5" },
  { value: "opus", name: "Opus 5.5" },
  { value: "sonnet", name: "Sonnet 5.5" }
];

describe("default model labels", () => {
  it("names the agent's default with the model it resolves to, once", () => {
    expect(defaultChoiceLabel(claude, "Default model")).toBe("Default (recommended) · Opus 5.5");
    expect(withoutAgentDefault(claude).map((choice) => choice.value)).toEqual(["opus", "sonnet"]);
  });

  it("falls back when the agent has no default entry or doesn't say what it is", () => {
    expect(defaultChoiceLabel([{ value: "gemini-pro", name: "Gemini Pro" }], "Default model")).toBe("Default model");
    expect(defaultChoiceLabel([{ value: "default", name: "Default" }], "Default effort")).toBe("Default");
  });

  it("treats a stored 'default' the same as no override", () => {
    expect(selectValue("default")).toBe("");
    expect(selectValue(null)).toBe("");
    expect(selectValue("opus")).toBe("opus");
  });
});

describe("model family groups", () => {
  it("groups an Antigravity model list under Gemini, Claude and OpenAI headers", () => {
    const groups = groupModelChoices([
      { value: "gemini-4-neon", name: "Gemini 4 Neon" },
      { value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
      { value: "claude-opus-5.5", name: "Claude Opus 5.5" },
      { value: "gemini-3.8-flash", name: "Gemini 3.8 Flash" },
      { value: "claude-sonnet-5.5", name: "Claude Sonnet 5.5" },
      { value: "gpt-oss-120b-medium", name: "GPT-OSS 120B (Medium)" }
    ]);
    expect(groups.map((group) => [group.label, group.choices.map((choice) => choice.value)])).toEqual([
      ["Gemini", ["gemini-4-neon", "gemini-pro-orchestrator-neon", "gemini-3.8-flash"]],
      ["Claude", ["claude-opus-5.5", "claude-sonnet-5.5"]],
      ["OpenAI", ["gpt-oss-120b-medium"]]
    ]);
  });

  it("recognises Claude aliases and puts unknown models under Other", () => {
    expect(modelFamily({ value: "opus", name: "Opus 5.5" })).toBe("Claude");
    expect(modelFamily({ value: "mystery-1", name: "Mystery" })).toBe("Other");
  });
});
