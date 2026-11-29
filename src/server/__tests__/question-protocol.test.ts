import { describe, expect, it } from "vitest";
import { formatPromptWithContext, RELAY_QUESTION_PROTOCOL_NOTE } from "../acpRuntime.js";

describe("relay-question protocol note", () => {
  it("is appended after the request only when requested", () => {
    const withNote = formatPromptWithContext({
      prompt: "Commit and push",
      repoName: "intro-hub",
      includeQuestionProtocol: true
    });
    expect(withNote.startsWith("Commit and push\n\n---\nRelay app note")).toBe(true);
    expect(withNote.endsWith(RELAY_QUESTION_PROTOCOL_NOTE)).toBe(true);
    expect(withNote).toContain("```relay-question");

    expect(formatPromptWithContext({ prompt: "Commit and push", repoName: "intro-hub" })).toBe(
      "Commit and push"
    );
  });
});
