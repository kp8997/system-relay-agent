import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { DecisionTimeline } from "./DecisionTimeline";
import { MarkdownContent } from "./MarkdownContent";
import {
  ARCHITECTURE_DOCS,
  DECISION_AREAS,
  DECISION_DOCS,
  resolveGuideLink,
  type DecisionArea,
  type GuideDoc
} from "./systemGuide";

const GUIDE_PAGE_STORAGE_KEY = "relay.guidePage";
/** Not a file: the Decisions index, drawn as a chart of every plan. */
export const DECISION_TIMELINE_PAGE = "decisions/timeline";

type PageState =
  | { kind: "loading" }
  | { kind: "ready"; content: string }
  | { kind: "error"; message: string };

function readStoredPage(docs: readonly GuideDoc[]): string | null {
  try {
    const stored = window.localStorage.getItem(GUIDE_PAGE_STORAGE_KEY);
    if (stored && (stored === DECISION_TIMELINE_PAGE || docs.some((doc) => doc.path === stored))) {
      return stored;
    }
  } catch {
    // Private mode: fall back to the first page.
  }
  return docs[0]?.path ?? null;
}

function docLabel(doc: GuideDoc): string {
  return doc.number ? `${doc.number} · ${doc.title}` : doc.title;
}

function NavSection({
  title,
  docs,
  selectedPath,
  onSelect
}: {
  title: string;
  docs: readonly GuideDoc[];
  selectedPath: string | null;
  onSelect: (path: string) => void;
}) {
  if (docs.length === 0) {
    return null;
  }
  return (
    <div>
      <h3 className="px-2 pb-1 text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
        {title}
      </h3>
      <ul className="flex flex-col gap-0.5">
        {docs.map((doc) => {
          const selected = doc.path === selectedPath;
          return (
            <li key={doc.path}>
              <button
                type="button"
                aria-current={selected ? "page" : undefined}
                onClick={() => onSelect(doc.path)}
                title={doc.title}
                className={`flex min-h-8 w-full items-baseline gap-2 rounded-lg px-2 py-1 text-left text-xs transition focus-visible:ring-2 focus-visible:ring-sky-400 ${
                  selected ? "bg-zinc-800 text-zinc-100" : "text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200"
                }`}
              >
                {doc.number && (
                  <span className="shrink-0 font-mono text-[11px] tabular-nums text-zinc-500">
                    {doc.number}
                  </span>
                )}
                <span className="min-w-0 truncate">{doc.title}</span>
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

export interface GuideViewProps {
  /** Overridable for tests; defaults to the docs bundled from the repo. */
  architectureDocs?: readonly GuideDoc[];
  decisionDocs?: readonly GuideDoc[];
  decisionAreas?: readonly DecisionArea[];
}

/**
 * The Guide tab: architecture pages with Mermaid diagrams (`docs/architecture/`) and the design
 * decisions that shaped them (`ai_plan/`). Read-only; Monitor has the live numbers.
 */
export function GuideView({
  architectureDocs = ARCHITECTURE_DOCS,
  decisionDocs = DECISION_DOCS,
  decisionAreas = DECISION_AREAS
}: GuideViewProps) {
  const allDocs = useMemo(() => [...architectureDocs, ...decisionDocs], [architectureDocs, decisionDocs]);
  const knownPaths = useMemo(() => new Set(allDocs.map((doc) => doc.path)), [allDocs]);
  const [selectedPath, setSelectedPath] = useState<string | null>(() => readStoredPage(allDocs));
  const [page, setPage] = useState<PageState>({ kind: "loading" });
  const contentRef = useRef<HTMLDivElement | null>(null);
  const selectedDoc = allDocs.find((doc) => doc.path === selectedPath) ?? null;
  const showingTimeline = selectedPath === DECISION_TIMELINE_PAGE && decisionDocs.length > 0;
  const openDecision = selectedDoc?.section === "decisions" ? selectedDoc : null;

  const selectPage = useCallback((path: string) => {
    setSelectedPath(path);
    try {
      window.localStorage.setItem(GUIDE_PAGE_STORAGE_KEY, path);
    } catch {
      // Private mode: the page just won't be remembered.
    }
  }, []);

  useEffect(() => {
    contentRef.current?.scrollTo?.({ top: 0 });
    if (!selectedDoc) {
      return;
    }
    let cancelled = false;
    setPage({ kind: "loading" });
    selectedDoc.load().then(
      (content) => {
        if (!cancelled) setPage({ kind: "ready", content });
      },
      (error: unknown) => {
        if (!cancelled) {
          setPage({
            kind: "error",
            message: error instanceof Error ? error.message : "This page could not be loaded."
          });
        }
      }
    );
    return () => {
      cancelled = true;
    };
  }, [selectedDoc]);

  // Links between guide pages (`02_life_of_a_chat_turn.md`, `../../ai_plan/18_….md`) open the page
  // here instead of navigating the PWA to a URL that doesn't exist.
  const resolveDocLink = useCallback(
    (href: string) => {
      const target = selectedDoc ? resolveGuideLink(href, selectedDoc.path, knownPaths) : null;
      return target ? () => selectPage(target) : null;
    },
    [knownPaths, selectPage, selectedDoc]
  );

  if (allDocs.length === 0) {
    return (
      <p className="mx-auto mt-6 text-sm text-zinc-400">No guide pages were bundled with this build.</p>
    );
  }

  return (
    <div className="mx-auto flex min-h-0 w-full max-w-6xl flex-1 flex-col gap-3 py-1 md:flex-row">
      <nav
        aria-label="Guide pages"
        className="hidden w-64 shrink-0 flex-col gap-4 overflow-y-auto rounded-2xl border border-zinc-800 bg-zinc-900/40 p-2 md:flex"
      >
        <NavSection
          title="Architecture"
          docs={architectureDocs}
          selectedPath={selectedPath}
          onSelect={selectPage}
        />
        {decisionDocs.length > 0 && (
          <div>
            <h3 className="px-2 pb-1 text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
              Decisions
            </h3>
            <button
              type="button"
              aria-current={showingTimeline ? "page" : undefined}
              onClick={() => selectPage(DECISION_TIMELINE_PAGE)}
              className={`flex min-h-8 w-full items-baseline justify-between gap-2 rounded-lg px-2 py-1 text-left text-xs transition focus-visible:ring-2 focus-visible:ring-sky-400 ${
                showingTimeline ? "bg-zinc-800 text-zinc-100" : "text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200"
              }`}
            >
              <span>Timeline</span>
              <span className="font-mono text-[11px] tabular-nums text-zinc-500">{decisionDocs.length}</span>
            </button>
            {openDecision && (
              <p
                aria-current="page"
                className="mt-0.5 flex min-h-8 items-baseline gap-2 rounded-lg bg-zinc-800 px-2 py-1 pl-4 text-xs text-zinc-100"
              >
                <span className="shrink-0 font-mono text-[11px] tabular-nums text-zinc-500">
                  {openDecision.number}
                </span>
                <span className="min-w-0 truncate">{openDecision.title}</span>
              </p>
            )}
          </div>
        )}
      </nav>

      <label className="flex flex-col gap-1 px-1 md:hidden">
        <span className="text-[11px] font-semibold uppercase tracking-wider text-zinc-500">Page</span>
        <select
          value={selectedPath ?? ""}
          onChange={(event) => selectPage(event.target.value)}
          className="min-h-11 rounded-xl border border-zinc-800 bg-zinc-950 px-3 text-sm text-zinc-100"
        >
          {architectureDocs.length > 0 && (
            <optgroup label="Architecture">
              {architectureDocs.map((doc) => (
                <option key={doc.path} value={doc.path}>
                  {docLabel(doc)}
                </option>
              ))}
            </optgroup>
          )}
          {decisionDocs.length > 0 && (
            <optgroup label="Decisions">
              <option value={DECISION_TIMELINE_PAGE}>Timeline · {decisionDocs.length} plans</option>
              {openDecision && <option value={openDecision.path}>{docLabel(openDecision)}</option>}
            </optgroup>
          )}
        </select>
      </label>

      <article
        ref={contentRef}
        aria-label={showingTimeline ? "Decision timeline" : (selectedDoc?.title ?? "Guide page")}
        className="min-h-0 min-w-0 flex-1 overflow-y-auto rounded-2xl border border-zinc-800 bg-zinc-900/40 p-4 text-sm leading-relaxed text-zinc-200 sm:p-6"
      >
        {showingTimeline ? (
          <DecisionTimeline docs={decisionDocs} areas={decisionAreas} onOpen={selectPage} />
        ) : (
          <>
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              {selectedDoc && <p className="font-mono text-[11px] text-zinc-500">{selectedDoc.path}</p>}
              {openDecision && (
                <button
                  type="button"
                  onClick={() => selectPage(DECISION_TIMELINE_PAGE)}
                  className="min-h-8 rounded-lg border border-zinc-800 px-2.5 text-xs text-zinc-300 hover:bg-zinc-800 hover:text-zinc-100"
                >
                  ← All decisions
                </button>
              )}
            </div>
            {page.kind === "loading" && <p className="text-zinc-400">Loading…</p>}
            {page.kind === "error" && (
              <p role="alert" className="text-rose-300">
                {page.message}
              </p>
            )}
            {page.kind === "ready" && (
              <MarkdownContent content={page.content} resolveDocLink={resolveDocLink} />
            )}
          </>
        )}
      </article>
    </div>
  );
}
