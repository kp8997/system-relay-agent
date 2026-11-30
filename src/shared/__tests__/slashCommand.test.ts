import { describe, expect, it } from "vitest";
import { parseLeadingSlashCommand, setLeadingSlashCommand } from "../slashCommand.js";

describe("parseLeadingSlashCommand", () => {
  it("reads a command on the first non-blank line, with its args and the rest", () => {
    expect(parseLeadingSlashCommand("\n/implement the spec\n\n## Goal\nShip.")).toEqual({
      name: "implement",
      args: "the spec",
      rest: "## Goal\nShip."
    });
    expect(parseLeadingSlashCommand("/plugin:skill-name")).toEqual({ name: "plugin:skill-name", args: "", rest: "" });
  });

  it("ignores paths, mid-text commands and commands below the first line", () => {
    expect(parseLeadingSlashCommand("/api/server-metrics is broken")).toBeNull();
    expect(parseLeadingSlashCommand("Use /implement for this")).toBeNull();
    expect(parseLeadingSlashCommand("## Goal\n/implement")).toBeNull();
    expect(parseLeadingSlashCommand("   \n")).toBeNull();
  });
});

describe("setLeadingSlashCommand", () => {
  it("adds, replaces (keeping args) and removes the command line", () => {
    expect(setLeadingSlashCommand("## Goal\n", "implement")).toBe("/implement\n\n## Goal\n");
    expect(setLeadingSlashCommand("/tdd carefully\n\n## Goal\n", "implement")).toBe("/implement carefully\n\n## Goal\n");
    expect(setLeadingSlashCommand("/implement\n\n## Goal\n", null)).toBe("## Goal\n");
    expect(setLeadingSlashCommand("", "implement")).toBe("/implement\n");
  });
});
