import { describe, expect, it } from "vitest";
import { applySlashCompletion, findSlashTokenAtCaret } from "../slashToken.js";

describe("findSlashTokenAtCaret", () => {
  it("detects a token at the start of the prompt", () => {
    expect(findSlashTokenAtCaret("/to-ti", 6)).toEqual({ start: 0, end: 6, query: "to-ti" });
    expect(findSlashTokenAtCaret("/", 1)).toEqual({ start: 0, end: 1, query: "" });
  });

  it("detects a second slash token later in the prompt", () => {
    const text = "/to-tickets and /set";
    expect(findSlashTokenAtCaret(text, text.length)).toEqual({ start: 16, end: 20, query: "set" });
  });

  it("detects a token in the middle when the caret is inside it", () => {
    const text = "run /Gri now";
    expect(findSlashTokenAtCaret(text, 7)).toEqual({ start: 4, end: 8, query: "gr" });
  });

  it("ignores paths, URLs and finished words", () => {
    expect(findSlashTokenAtCaret("look at src/web", 15)).toBeNull();
    expect(findSlashTokenAtCaret("see https://x.dev/a", 19)).toBeNull();
    expect(findSlashTokenAtCaret("open /usr/bin", 13)).toBeNull();
    expect(findSlashTokenAtCaret("open /usr/bin", 8)).toBeNull();
    expect(findSlashTokenAtCaret("/to-tickets and", 15)).toBeNull();
  });
});

describe("applySlashCompletion", () => {
  it("replaces only the token under the caret", () => {
    const text = "/to-tickets and /se";
    const token = findSlashTokenAtCaret(text, text.length)!;
    expect(applySlashCompletion(text, token, "setup-matt-pocock-skills")).toEqual({
      value: "/to-tickets and /setup-matt-pocock-skills ",
      caret: 42
    });
  });

  it("keeps trailing text and avoids a double space", () => {
    const text = "run /gr now";
    const token = findSlashTokenAtCaret(text, 7)!;
    const result = applySlashCompletion(text, token, "grilling");
    expect(result.value).toBe("run /grilling now");
    expect(result.caret).toBe(14);
  });
});
