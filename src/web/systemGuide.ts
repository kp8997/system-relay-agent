/**
 * Content for the System tab: the architecture pages in `docs/architecture/` and the design
 * decisions in `ai_plan/`. Both are bundled from the repo at build time, so the deployed app always
 * describes the code it was built from (plan 36).
 */

import decisionsMeta from "../../docs/architecture/decisions.json";

export type GuideSection = "architecture" | "decisions";

export interface DecisionArea {
  id: string;
  label: string;
}

/** One row of `docs/architecture/decisions.json`: where a plan sits on the decision timeline. */
export interface DecisionMeta {
  number: string;
  /** `YYYY-MM-DD`, the day the plan was added. */
  added: string;
  area: string;
  title: string;
}

export interface GuideDoc {
  /** Repo-relative path, e.g. `docs/architecture/01_overview.md`. Also the doc's id. */
  path: string;
  section: GuideSection;
  /** Zero-padded number from the file name ("01"), or "" when the name has none. */
  number: string;
  title: string;
  load: () => Promise<string>;
  /** Decisions only: the day the plan was added and its area, from `decisions.json`. */
  added?: string;
  area?: string;
}

// The architecture pages are small, so they are bundled into the System tab chunk. The plans add
// up to hundreds of KB, so each one is its own chunk and only downloads when it is opened.
const architectureSources = import.meta.glob<string>("../../docs/architecture/*.md", {
  query: "?raw",
  import: "default",
  eager: true
});
const planLoaders = import.meta.glob<string>("../../ai_plan/*.md", {
  query: "?raw",
  import: "default"
});

/** `../../docs/architecture/01_overview.md` → `docs/architecture/01_overview.md`. */
export function repoPathFromGlobKey(key: string): string {
  return key.replace(/^(\.\.\/)+/, "");
}

function fileStem(path: string): string {
  const name = path.split("/").pop() ?? path;
  return name.replace(/\.md$/i, "");
}

export function numberFromPath(path: string): string {
  return /^(\d+)[_-]/.exec(fileStem(path))?.[1] ?? "";
}

/** First `# ` heading, without a leading "36 —" / "Plan 29:" style number. */
export function titleFromMarkdown(markdown: string): string | null {
  const match = /^#\s+(.+?)\s*#*\s*$/m.exec(markdown);
  if (!match?.[1]) {
    return null;
  }
  const title = match[1]
    .replace(/^(?:plan\s+)?\d+\s*[.:—–-]\s*/i, "")
    .replace(/`/g, "")
    .trim();
  return title || null;
}

/** `18_server_monitor_tab_and_model_groups` → `Server monitor tab and model groups`. */
export function titleFromPath(path: string): string {
  const words = fileStem(path)
    .replace(/^\d+[_-]/, "")
    .replace(/[_-]+/g, " ")
    .trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : fileStem(path);
}

function byPath(a: GuideDoc, b: GuideDoc): number {
  return a.path.localeCompare(b.path, undefined, { numeric: true });
}

export function buildArchitectureDocs(sources: Record<string, string>): GuideDoc[] {
  return Object.entries(sources)
    .map(([key, content]) => {
      const path = repoPathFromGlobKey(key);
      return {
        path,
        section: "architecture" as const,
        number: numberFromPath(path),
        title: titleFromMarkdown(content) ?? titleFromPath(path),
        load: () => Promise.resolve(content)
      };
    })
    .sort(byPath);
}

export function buildDecisionDocs(
  loaders: Record<string, () => Promise<string>>,
  meta: readonly DecisionMeta[] = []
): GuideDoc[] {
  const metaByNumber = new Map(meta.map((entry) => [entry.number, entry]));
  return Object.entries(loaders)
    .map(([key, load]): GuideDoc => {
      const path = repoPathFromGlobKey(key);
      const number = numberFromPath(path);
      const entry = metaByNumber.get(number);
      return {
        path,
        section: "decisions",
        number,
        title: entry?.title ?? titleFromPath(path),
        load,
        ...(entry ? { added: entry.added, area: entry.area } : {})
      };
    })
    .sort(byPath);
}

/**
 * Resolves a Markdown link inside `fromPath` to another bundled doc, so pages can link to each
 * other (`02_life_of_a_chat_turn.md`, `../../ai_plan/18_….md`). Returns null for anything else:
 * external URLs, source files, unknown docs.
 */
export function resolveGuideLink(
  href: string,
  fromPath: string,
  knownPaths: ReadonlySet<string>
): string | null {
  const trimmed = href.trim();
  if (!trimmed || /^[a-z][a-z0-9+.-]*:/i.test(trimmed) || trimmed.startsWith("#")) {
    return null;
  }
  let resolved: string;
  try {
    const base = new URL(`file:///repo/${fromPath}`);
    resolved = decodeURIComponent(new URL(trimmed, base).pathname);
  } catch {
    return null;
  }
  if (!resolved.startsWith("/repo/")) {
    return null;
  }
  const path = resolved.slice("/repo/".length);
  return knownPaths.has(path) ? path : null;
}

export const ARCHITECTURE_DOCS: GuideDoc[] = buildArchitectureDocs(architectureSources);
export const DECISION_AREAS: readonly DecisionArea[] = decisionsMeta.areas;
export const DECISION_META: readonly DecisionMeta[] = decisionsMeta.plans;
export const DECISION_DOCS: GuideDoc[] = buildDecisionDocs(planLoaders, DECISION_META);
