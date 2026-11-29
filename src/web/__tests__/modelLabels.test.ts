import { describe, expect, it } from "vitest";
import { defaultChoiceLabel, selectValue, withoutAgentDefault } from "../modelLabels.js";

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
