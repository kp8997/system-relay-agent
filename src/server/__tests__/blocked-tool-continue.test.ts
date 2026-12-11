import { describe, expect, it } from "vitest";
import { buildBlockedToolContinuePrompt, stoppedAfterBlock } from "../blockedToolContinue.js";

describe("stoppedAfterBlock", () => {
  it("continues when the agent wrote nothing after the block", () => {
    expect(stoppedAfterBlock({ blockedCount: 1, textAfterLastBlock: "" })).toBe(true);
    expect(stoppedAfterBlock({ blockedCount: 2, textAfterLastBlock: "  \n" })).toBe(true);
  });

  it("leaves it alone when the agent replied after the block, or nothing was blocked", () => {
    expect(stoppedAfterBlock({ blockedCount: 1, textAfterLastBlock: "I couldn't read it, so…" })).toBe(false);
    expect(stoppedAfterBlock({ blockedCount: 0, textAfterLastBlock: "" })).toBe(false);
  });
});

describe("buildBlockedToolContinuePrompt", () => {
  it("names what was blocked and why, and tells the agent to carry on or ask", () => {
    const prompt = buildBlockedToolContinuePrompt([
      {
        title: "File .git/info/exclude",
        reason: 'Read path is outside session workspace scope: "/workspace/repos/app/.git/info/exclude"'
      }
    ]);
    expect(prompt).toContain("- File .git/info/exclude: Read path is outside session workspace scope");
    expect(prompt).toContain("don't retry them");
    expect(prompt).toContain(".agents/skills/<name>/SKILL.md");
    expect(prompt).toContain("tell the user what you need");
  });

  it("lists at most five calls and clips long reasons", () => {
    const calls = Array.from({ length: 7 }, (_, i) => ({ title: `File f${i}`, reason: "x".repeat(500) }));
    const prompt = buildBlockedToolContinuePrompt(calls);
    expect(prompt.match(/^- File f/gm)).toHaveLength(5);
    expect(prompt).toContain("…and 2 more");
    expect(prompt).not.toContain("x".repeat(300));
  });
});
