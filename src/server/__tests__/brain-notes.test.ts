import { describe, expect, it } from "vitest";
import {
  BRAIN_NOTES_PREFIX,
  extractBrainEdges,
  extractWikilinks,
  generateBrainNoteId,
  isBrainNotePath,
  parseBrainNote,
  serializeBrainNote,
  slugifyBrainTitle
} from "../brainNotes.js";

describe("Second Brain Markdown notes (Plan 32 PR C)", () => {
  it("recognizes notes/brain paths and rejects outside or traversal paths", () => {
    expect(isBrainNotePath(`${BRAIN_NOTES_PREFIX}oracle-thin-mode.md`)).toBe(true);
    expect(isBrainNotePath("notes/brain/sub/pattern.md")).toBe(true);
    expect(isBrainNotePath("notes/scratch.md")).toBe(false);
    expect(isBrainNotePath("notes/brain/../secret.md")).toBe(false);
    expect(isBrainNotePath("notes/brain/readme.txt")).toBe(false);
  });

  it("slugifies titles and generates unique brain_* IDs", () => {
    expect(slugifyBrainTitle("Oracle ADB 23ai Thin Mode & Vector Search!")).toBe(
      "oracle-adb-23ai-thin-mode-vector-search"
    );
    expect(slugifyBrainTitle("   ")).toBe("note");
    const a = generateBrainNoteId();
    const b = generateBrainNoteId();
    expect(a).toMatch(/^brain_[a-f0-9-]+$/);
    expect(a).not.toBe(b);
  });

  it("extracts [[wikilinks]] outside fenced code blocks and ignores fences", () => {
    const md = [
      "See [[Oracle Thin Mode|our thin mode decision]] and [[auth-flow]].",
      "```ts",
      "const ignored = '[[not-a-wikilink]]';",
      "```",
      "Also check [[auth-flow]] and [[sql-pgq]]."
    ].join("\n");
    expect(extractWikilinks(md)).toEqual(["Oracle Thin Mode", "auth-flow", "sql-pgq"]);
  });

  it("round-trips frontmatter fields, comments stripping, and edges", () => {
    const frontmatter = {
      id: "brain_test-123",
      title: "JWT Refresh Rotation: Zero-Downtime Plan",
      kind: "decision" as const,
      status: "active" as const,
      repos: ["relay", "web"],
      tags: ["auth", "security"],
      derivedFrom: ["session:sess-1#msg-9", "document:doc-2"],
      supersedes: ["brain_old-1"],
      links: ["rate-limits"],
      createdAt: "2026-12-03T01:00:00.000Z",
      updatedAt: "2026-12-03T02:00:00.000Z"
    };
    const body = [
      "<!-- hidden agent hint -->",
      "We rotate tokens using [[session-cookies]].",
      "",
      "```md",
      "<!-- preserved inside fence -->",
      "```"
    ].join("\n");

    const markdown = serializeBrainNote(frontmatter, body);
    const parsed = parseBrainNote(markdown, { fallbackId: "doc-fallback", fallbackTitle: "Fallback" });

    expect(parsed.frontmatter).toEqual(frontmatter);
    expect(parsed.cleanBody).not.toContain("hidden agent hint");
    expect(parsed.cleanBody).toContain("<!-- preserved inside fence -->");
    expect(parsed.wikilinks).toEqual(["session-cookies"]);

    const resolver = (ref: string) => {
      if (ref === "brain_old-1") return "brain:doc-old-1";
      if (ref === "rate-limits") return "brain:doc-rate";
      if (ref === "session-cookies") return "brain:doc-cookies";
      return null;
    };
    const edges = extractBrainEdges(parsed.frontmatter, parsed.wikilinks, resolver);
    expect(edges).toEqual([
      { dstId: "session:sess-1#msg-9", relType: "DERIVED_FROM" },
      { dstId: "doc:doc-2", relType: "DERIVED_FROM" },
      { dstId: "brain:doc-old-1", relType: "SUPERSEDES" },
      { dstId: "brain:doc-rate", relType: "LINKS_TO" },
      { dstId: "brain:doc-cookies", relType: "LINKS_TO" }
    ]);
  });
});
