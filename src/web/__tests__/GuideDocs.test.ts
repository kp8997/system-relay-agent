// @vitest-environment jsdom
import fs from "node:fs";
import path from "node:path";
import mermaid from "mermaid";
import { describe, expect, it } from "vitest";
import { layoutTimeline } from "../DecisionTimeline";
import {
  ARCHITECTURE_DOCS,
  DECISION_AREAS,
  DECISION_DOCS,
  DECISION_META,
  buildArchitectureDocs,
  buildDecisionDocs,
  resolveGuideLink,
  titleFromMarkdown,
  titleFromPath
} from "../systemGuide";

const repoRoot = path.resolve(__dirname, "../../..");

function readRepoFile(repoPath: string): string {
  return fs.readFileSync(path.join(repoRoot, repoPath), "utf8");
}

function mermaidBlocks(markdown: string): string[] {
  return [...markdown.matchAll(/^```mermaid[^\n]*\n([\s\S]*?)^```/gm)].map((match) => match[1] ?? "");
}

function markdownLinks(markdown: string): string[] {
  return [...markdown.matchAll(/\]\(([^)\s]+)\)/g)].map((match) => match[1] ?? "");
}

describe("guide doc helpers", () => {
  it("takes titles from the first heading without the plan number", () => {
    expect(titleFromMarkdown("# 36 — Monitor benchmark\n\ntext")).toBe("Monitor benchmark");
    expect(titleFromMarkdown("# Plan 29: Pure Sandbox `#1` Verification")).toBe("Pure Sandbox #1 Verification");
    expect(titleFromMarkdown("# 35. Message queue")).toBe("Message queue");
    expect(titleFromMarkdown("intro\n\n# Overview: what runs where")).toBe("Overview: what runs where");
    expect(titleFromMarkdown("no heading")).toBeNull();
  });

  it("turns a file name into a readable title", () => {
    expect(titleFromPath("ai_plan/18_server_monitor_tab_and_model_groups.md")).toBe(
      "Server monitor tab and model groups"
    );
  });

  it("orders docs by number and strips the glob prefix from paths", () => {
    const docs = buildArchitectureDocs({
      "../../docs/architecture/10_late.md": "# Late",
      "../../docs/architecture/02_early.md": "# Early"
    });
    expect(docs.map((doc) => [doc.path, doc.number, doc.title])).toEqual([
      ["docs/architecture/02_early.md", "02", "Early"],
      ["docs/architecture/10_late.md", "10", "Late"]
    ]);

    const decisions = buildDecisionDocs({ "../../ai_plan/07_some_plan.md": async () => "" });
    expect(decisions[0]).toMatchObject({ path: "ai_plan/07_some_plan.md", section: "decisions", title: "Some plan" });
  });

  it("resolves links between guide pages and ignores everything else", () => {
    const known = new Set(["docs/architecture/02_turn.md", "ai_plan/18_monitor.md"]);
    const from = "docs/architecture/01_overview.md";
    expect(resolveGuideLink("02_turn.md", from, known)).toBe("docs/architecture/02_turn.md");
    expect(resolveGuideLink("./02_turn.md#approvals", from, known)).toBe("docs/architecture/02_turn.md");
    expect(resolveGuideLink("../../ai_plan/18_monitor.md", from, known)).toBe("ai_plan/18_monitor.md");
    expect(resolveGuideLink("../../src/server/app.ts", from, known)).toBeNull();
    expect(resolveGuideLink("https://example.com/02_turn.md", from, known)).toBeNull();
    expect(resolveGuideLink("#section", from, known)).toBeNull();
  });
});

describe("decision timeline layout", () => {
  it("places plans by day and stacks same-day plans of one area", () => {
    const areas = [
      { id: "a", label: "A" },
      { id: "b", label: "B" }
    ];
    const mk = (number: string, added: string, area: string) => ({
      path: `ai_plan/${number}_x.md`,
      section: "decisions" as const,
      number,
      title: number,
      added,
      area,
      load: async () => ""
    });
    const layout = layoutTimeline(
      [mk("01", "2026-11-24", "a"), mk("02", "2026-11-26", "a"), mk("03", "2026-11-26", "a"), mk("04", "2026-11-26", "b")],
      areas
    );
    expect(layout.days).toBe(3);
    expect(layout.lanes[0]?.dots.map((dot) => [dot.doc.number, dot.day, dot.stack])).toEqual([
      ["01", 0, 0],
      ["02", 2, 0],
      ["03", 2, 1]
    ]);
    expect(layout.lanes[0]?.depth).toBe(2);
    expect(layout.lanes[1]?.depth).toBe(1);
  });
});

describe("bundled guide docs", () => {
  const allDocs = [...ARCHITECTURE_DOCS, ...DECISION_DOCS];
  const knownPaths = new Set(allDocs.map((doc) => doc.path));

  it("bundles the architecture pages and every plan", () => {
    expect(ARCHITECTURE_DOCS.length).toBeGreaterThan(0);
    const planFiles = fs.readdirSync(path.join(repoRoot, "ai_plan")).filter((name) => name.endsWith(".md"));
    expect(DECISION_DOCS).toHaveLength(planFiles.length);
  });

  it("puts every plan on the decision timeline", () => {
    const areaIds = new Set(DECISION_AREAS.map((area) => area.id));
    const missing = DECISION_DOCS.filter((doc) => !doc.added || !doc.area).map((doc) => doc.path);
    expect(missing, "add these plans to docs/architecture/decisions.json").toEqual([]);
    expect(DECISION_META.filter((entry) => !areaIds.has(entry.area))).toEqual([]);
    expect(DECISION_META.filter((entry) => !/^\d{4}-\d{2}-\d{2}$/.test(entry.added))).toEqual([]);
    const planNumbers = new Set(DECISION_DOCS.map((doc) => doc.number));
    expect(DECISION_META.filter((entry) => !planNumbers.has(entry.number))).toEqual([]);
  });

  it("has only Mermaid diagrams that parse", async () => {
    const failures: string[] = [];
    for (const doc of allDocs) {
      const blocks = mermaidBlocks(readRepoFile(doc.path));
      for (const [index, block] of blocks.entries()) {
        try {
          await mermaid.parse(block);
        } catch (error) {
          failures.push(`${doc.path} diagram #${index + 1}: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
        }
      }
    }
    expect(failures).toEqual([]);
  });

  it("links architecture pages only to docs that exist", () => {
    const broken: string[] = [];
    for (const doc of ARCHITECTURE_DOCS) {
      for (const href of markdownLinks(readRepoFile(doc.path))) {
        if (!/\.md(#.*)?$/.test(href) || /^[a-z]+:/i.test(href)) continue;
        if (!resolveGuideLink(href, doc.path, knownPaths)) {
          broken.push(`${doc.path} → ${href}`);
        }
      }
    }
    expect(broken).toEqual([]);
  });
});
