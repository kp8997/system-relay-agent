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
    // Worktrees go outside `.claude/`, where Claude Code refuses edits.
    expect(withNote).toContain("git worktree add .worktrees/<name>");
    expect(withNote).toContain("Never create worktrees under `.claude/`");
    // PDF tooling is preinstalled, so agents don't go looking in other repos for it.
    expect(withNote).toContain("/ms-playwright");
    expect(withNote).toContain("pdftoppm -png");
    // Instant refusals are explained, so agents move files instead of blaming the user.
    expect(withNote).toContain("`.verify/`");
    expect(withNote).toContain("`.gemini/`");

    expect(formatPromptWithContext({ prompt: "Commit and push", repoName: "intro-hub" })).toBe(
      "Commit and push"
    );
  });
});

describe("leading slash commands", () => {
  it("stay first when the relay adds workspace scope, so Claude Code runs them", () => {
    const prompt = formatPromptWithContext({
      prompt: "/grill-me the plan\n\nHere is the plan.",
      repoName: "intro-hub",
      attachedScopePaths: ["context/notes"],
      includeQuestionProtocol: true
    });
    expect(prompt.startsWith("/grill-me the plan\n\nWorkspace scope:")).toBe(true);
    expect(prompt).toContain("Current user request:\nHere is the plan.");

    expect(formatPromptWithContext({ prompt: "/compact", repoName: null })).toBe(
      "/compact\n\nWorkspace scope:\n- Target repository: none (read-only session)"
    );
  });
});
