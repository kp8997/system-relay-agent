import { useEffect, useRef, useState } from "react";
import type { TurnApprovalReceipt, TurnToolCallRecord } from "../shared/chat.js";
import { ChevronDownIcon, ChevronRightIcon, SubagentIcon } from "./icons.js";
import {
  revealSectionHeader,
  SectionCollapseFooter,
  STICKY_SECTION_HEADER_CLASS
} from "./sectionCollapse.js";
import type { ExplorerFileTarget } from "./workspaceLinks.js";

/** Short sections don't need an end-of-section collapse control. */
const COLLAPSE_FOOTER_MIN_ROWS = 4;

const LIVE_VISIBLE_STEP_WINDOW = 4;

type StepCategory = "file" | "edit" | "terminal" | "search" | "subagent" | "tool";

interface LanguageBadgeSpec {
  label: string;
  className: string;
}

interface ParsedToolStep {
  category: StepCategory;
  verb: string;
  displayText: string;
  rawPath?: string;
  languageBadge: LanguageBadgeSpec | null;
  lineStart?: number;
  lineEnd?: number;
  linesAdded?: number;
  linesRemoved?: number;
  rawDetail?: string;
  fileTarget: ExplorerFileTarget | null;
  isFailed: boolean;
  isPending: boolean;
}

export interface ActivityTimelineProps {
  toolCalls: readonly TurnToolCallRecord[];
  receipts?: readonly TurnApprovalReceipt[];
  isLive?: boolean;
  repoName?: string | null;
  durationMs?: number | null;
  onOpenExplorerFile?: (target: ExplorerFileTarget) => void;
}

function stripWorkspacePrefix(text: string, repoName?: string | null): string {
  let cleaned = text.trim();
  if (repoName) {
    const exactPrefix = `/workspace/repos/${repoName}/`;
    if (cleaned.startsWith(exactPrefix)) {
      return cleaned.slice(exactPrefix.length);
    }
  }
  cleaned = cleaned.replace(/^\/workspace\/repos\/[^/\s]+\//, "");
  cleaned = cleaned.replace(/^\/workspace\/(context|uploaded_documents)\//, "$1/");
  return cleaned;
}

function resolveToolFileTarget(
  rawPath: string | undefined,
  repoName: string | null | undefined,
  options: { lineStart?: number; lineEnd?: number; mode: "code" | "diff" }
): ExplorerFileTarget | null {
  if (!rawPath) {
    return null;
  }
  const trimmed = rawPath.trim().replace(/^file:\/\//, "");
  if (!trimmed || /\s/.test(trimmed)) {
    return null;
  }

  let zone: ExplorerFileTarget["zone"] | null = null;
  let targetRepo: string | undefined = repoName ?? undefined;
  let relativePath = trimmed;

  const reposMatch = /^\/workspace\/repos\/([^/]+)\/(.+)$/.exec(trimmed);
  if (reposMatch) {
    zone = "repos";
    targetRepo = reposMatch[1];
    relativePath = reposMatch[2]!;
  } else if (trimmed.startsWith("/workspace/context/")) {
    zone = "context";
    targetRepo = undefined;
    relativePath = trimmed.slice("/workspace/context/".length);
  } else if (trimmed.startsWith("/workspace/uploaded_documents/")) {
    zone = "uploaded_documents";
    targetRepo = undefined;
    relativePath = trimmed.slice("/workspace/uploaded_documents/".length);
  } else if (trimmed.startsWith("context/")) {
    zone = "context";
    targetRepo = undefined;
    relativePath = trimmed.slice("context/".length);
  } else if (trimmed.startsWith("uploaded_documents/")) {
    zone = "uploaded_documents";
    targetRepo = undefined;
    relativePath = trimmed.slice("uploaded_documents/".length);
  } else if (!trimmed.startsWith("/") && repoName) {
    zone = "repos";
    targetRepo = repoName;
    relativePath = trimmed;
  }

  if (!zone || !relativePath || relativePath.startsWith("..")) {
    return null;
  }

  return {
    zone,
    ...(zone === "repos" && targetRepo ? { repoName: targetRepo } : {}),
    path: relativePath,
    ...(options.lineStart !== undefined ? { lineStart: options.lineStart } : {}),
    ...(options.lineEnd !== undefined ? { lineEnd: options.lineEnd } : {}),
    mode: options.mode
  };
}

function getLanguageBadge(filePath: string | undefined): LanguageBadgeSpec | null {
  if (!filePath) {
    return null;
  }
  const base = filePath.split("/").pop() ?? filePath;
  const dot = base.lastIndexOf(".");
  if (dot === -1 || dot === base.length - 1) {
    return null;
  }
  const ext = base.slice(dot + 1).toLowerCase();
  if (ext === "ts" || ext === "mts" || ext === "cts") {
    return { label: "TS", className: "bg-sky-500/15 text-sky-300" };
  }
  if (ext === "tsx") {
    return { label: "TSX", className: "bg-sky-500/15 text-sky-300" };
  }
  if (ext === "js" || ext === "jsx" || ext === "mjs" || ext === "cjs") {
    return { label: ext.toUpperCase(), className: "bg-amber-500/15 text-amber-300" };
  }
  if (ext === "md" || ext === "mdx") {
    return { label: "MD", className: "bg-indigo-500/15 text-indigo-300" };
  }
  if (ext === "json" || ext === "jsonc" || ext === "yml" || ext === "yaml") {
    return { label: ext.toUpperCase(), className: "bg-emerald-500/15 text-emerald-300" };
  }
  if (ext === "py" || ext === "sh" || ext === "css" || ext === "sql" || ext === "html") {
    return { label: ext.toUpperCase(), className: "bg-zinc-800 text-zinc-300" };
  }
  return { label: ext.toUpperCase().slice(0, 4), className: "bg-zinc-800 text-zinc-300" };
}

function formatDisplayFilename(cleanedPath: string): string {
  const parts = cleanedPath.split("/").filter(Boolean);
  if (parts.length <= 1) {
    return cleanedPath;
  }
  const last = parts[parts.length - 1]!;
  if (last === "SKILL.md" || last === "index.ts" || last === "index.tsx" || last === "README.md") {
    return `${parts[parts.length - 2]}/${last}`;
  }
  return last;
}

function normalizeStatusFlags(status: string): { isFailed: boolean; isPending: boolean } {
  const normalized = status.trim().toLowerCase();
  const isFailed =
    normalized === "failed" ||
    normalized === "error" ||
    normalized === "cancelled" ||
    normalized === "denied";
  const isPending =
    !isFailed &&
    normalized !== "completed" &&
    normalized !== "done" &&
    normalized !== "success" &&
    normalized !== "succeeded";
  return { isFailed, isPending };
}

function detectStepCategory(tool: TurnToolCallRecord): StepCategory {
  if (
    tool.kind === "subagent" ||
    tool.toolName === "invoke_subagent" ||
    tool.toolName === "run_workflow" ||
    tool.toolName === "schedule"
  ) {
    return "subagent";
  }
  if (tool.kind === "edit") return "edit";
  if (tool.kind === "read") return "file";
  if (tool.kind === "execute") return "terminal";
  if (tool.kind === "search") return "search";

  const title = tool.title;
  const combined = `${title} ${tool.detail ?? ""}`.toLowerCase();
  if (
    /\b(edit|write|patch|replace|create file|update file|delete|save)\b/.test(combined) ||
    title.startsWith("Edit ") ||
    title.startsWith("Write ")
  ) {
    return "edit";
  }
  if (
    /\b(grep|search|find|glob|ripgrep|list|ls\b)\b/.test(combined) &&
    !/^(ls|find)\s/.test(title.trim())
  ) {
    return "search";
  }
  if (
    title.startsWith("File ") ||
    /\b(read|view|inspect|cat|head|tail)\b/.test(combined) ||
    /\.(ts|tsx|js|mjs|md|json|yml|yaml|sh|css|html)$/i.test(title.trim())
  ) {
    return "file";
  }
  if (
    /^(ls|cat|rg|grep|find|git|npm|pnpm|node|bash|sh|docker|python|curl)\b/.test(title.trim()) ||
    /\b(run|command|exec|shell|terminal|bash|test|build|lint)\b/.test(combined)
  ) {
    return "terminal";
  }
  return "tool";
}

function shortenCommandLine(command: string): string {
  const collapsed = command.replace(/\s+/g, " ").trim();
  if (collapsed.length <= 72) {
    return collapsed;
  }
  return `${collapsed.slice(0, 69)}…`;
}

function stripLeadingVerb(title: string): string {
  return title
    .replace(/^(File|Read|View|Analyze|Analyzed|Edit|Edited|Write|Patch|Run|Ran|Execute)\s+/i, "")
    .trim();
}

function parseToolStep(
  tool: TurnToolCallRecord,
  repoName?: string | null
): ParsedToolStep {
  const { isFailed, isPending } = normalizeStatusFlags(tool.status);
  const category = detectStepCategory(tool);
  const rawTitle = tool.title.trim();
  const rawDetail = tool.detail?.trim();
  const candidatePath =
    tool.path?.trim() ||
    (category === "file" || category === "edit"
      ? rawDetail && !rawDetail.includes("\n") && !rawDetail.includes(" ")
        ? rawDetail
        : stripWorkspacePrefix(stripLeadingVerb(rawTitle), repoName)
      : undefined);

  if (category === "edit") {
    const cleaned = candidatePath ? stripWorkspacePrefix(candidatePath, repoName) : stripWorkspacePrefix(rawTitle, repoName);
    const displayText = formatDisplayFilename(cleaned);
    const fileTarget = resolveToolFileTarget(tool.path ?? rawDetail ?? cleaned, repoName, {
      lineStart: tool.lineStart,
      lineEnd: tool.lineEnd,
      mode: "diff"
    });
    return {
      category,
      verb: "Edited",
      displayText: displayText || rawTitle,
      rawPath: cleaned,
      languageBadge: getLanguageBadge(cleaned),
      lineStart: tool.lineStart,
      lineEnd: tool.lineEnd,
      linesAdded: tool.linesAdded,
      linesRemoved: tool.linesRemoved,
      rawDetail: rawDetail && rawDetail !== cleaned ? rawDetail : undefined,
      fileTarget,
      isFailed,
      isPending
    };
  }

  if (category === "file") {
    const cleaned = candidatePath ? stripWorkspacePrefix(candidatePath, repoName) : stripWorkspacePrefix(rawTitle, repoName);
    const displayText = formatDisplayFilename(cleaned);
    const fileTarget = resolveToolFileTarget(tool.path ?? rawDetail ?? cleaned, repoName, {
      lineStart: tool.lineStart,
      lineEnd: tool.lineEnd,
      mode: "code"
    });
    return {
      category,
      verb: "Analyzed",
      displayText: displayText || rawTitle,
      rawPath: cleaned,
      languageBadge: getLanguageBadge(cleaned),
      lineStart: tool.lineStart,
      lineEnd: tool.lineEnd,
      rawDetail: rawDetail && rawDetail !== cleaned ? rawDetail : undefined,
      fileTarget,
      isFailed,
      isPending
    };
  }

  if (category === "subagent") {
    const label = tool.subagentRole || stripWorkspacePrefix(rawTitle, repoName) || "Subagent";
    const fullDetail = rawDetail && rawDetail !== label ? rawDetail : undefined;
    return {
      category,
      verb: "Delegated",
      displayText: label,
      languageBadge: tool.subagentType
        ? { label: tool.subagentType, className: "bg-violet-500/15 text-violet-300" }
        : null,
      ...(fullDetail ? { rawDetail: fullDetail } : {}),
      fileTarget: null,
      isFailed,
      isPending
    };
  }

  if (category === "terminal") {
    const cleanedCmd = shortenCommandLine(stripWorkspacePrefix(stripLeadingVerb(rawTitle) || rawTitle, repoName));
    const preferredLabel = tool.toolSummary?.trim() || cleanedCmd || rawTitle;
    const rawCmdDetail =
      rawDetail && rawDetail !== preferredLabel
        ? rawDetail
        : rawTitle !== preferredLabel
          ? rawTitle
          : undefined;
    return {
      category,
      verb: "Ran",
      displayText: preferredLabel,
      languageBadge: null,
      ...(rawCmdDetail ? { rawDetail: rawCmdDetail } : {}),
      fileTarget: null,
      isFailed,
      isPending
    };
  }

  const label = stripWorkspacePrefix(rawTitle, repoName);
  const fullDetail =
    rawDetail && rawDetail !== label ? rawDetail : rawTitle !== label ? rawTitle : undefined;
  return {
    category,
    verb: category === "search" ? "Searched" : "",
    displayText: label || rawTitle || "Tool call",
    languageBadge: null,
    ...(fullDetail ? { rawDetail: fullDetail } : {}),
    fileTarget: null,
    isFailed,
    isPending
  };
}

function formatSummaryCounts(steps: readonly ParsedToolStep[]): string {
  let files = 0;
  let edits = 0;
  let commands = 0;
  let searches = 0;
  let other = 0;

  for (const step of steps) {
    if (step.category === "file") files += 1;
    else if (step.category === "edit") edits += 1;
    else if (step.category === "terminal") commands += 1;
    else if (step.category === "search") searches += 1;
    else other += 1;
  }

  const parts: string[] = [];
  if (files > 0) parts.push(`${files} file${files === 1 ? "" : "s"} read`);
  if (edits > 0) parts.push(`${edits} edit${edits === 1 ? "" : "s"}`);
  if (commands > 0) parts.push(`${commands} command${commands === 1 ? "" : "s"}`);
  if (searches > 0) parts.push(`${searches} search${searches === 1 ? "" : "es"}`);
  if (other > 0 && parts.length === 0) {
    parts.push(`${other} tool call${other === 1 ? "" : "s"}`);
  }
  return parts.join(", ");
}

function formatAntigravityActionHeader(steps: readonly ParsedToolStep[]): string | null {
  const hasFiles = steps.some((s) => s.category === "file" || s.category === "search");
  const hasEdits = steps.some((s) => s.category === "edit");
  const hasCommands = steps.some((s) => s.category === "terminal");

  const clauses: string[] = [];
  if (hasFiles) clauses.push("Explored files");
  if (hasEdits) clauses.push("edited files");
  if (hasCommands) clauses.push("ran commands");

  if (clauses.length === 0) {
    return null;
  }
  const combined = clauses.join(", ");
  return combined.charAt(0).toUpperCase() + combined.slice(1);
}

function formatWorkedDuration(durationMs?: number | null): string | null {
  if (durationMs === null || durationMs === undefined || !Number.isFinite(durationMs) || durationMs < 0) {
    return null;
  }
  if (durationMs < 1000) {
    return "<1s";
  }
  if (durationMs < 60_000) {
    return `${Math.round(durationMs / 1000)}s`;
  }
  return `${Math.round(durationMs / 60_000)}m`;
}

function formatLineAnchor(lineStart?: number, lineEnd?: number): string | null {
  if (lineStart === undefined) {
    return null;
  }
  if (lineEnd !== undefined && lineEnd > lineStart) {
    return `#L${lineStart}-${lineEnd}`;
  }
  return `#L${lineStart}`;
}

function CategoryIcon({ category }: { category: StepCategory }) {
  if (category === "subagent") {
    return <SubagentIcon className="h-[13px] w-[13px] shrink-0 text-violet-300" />;
  }
  if (category === "terminal") {
    return (
      <svg
        width="13"
        height="13"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        aria-hidden="true"
        className="shrink-0 text-zinc-500"
      >
        <path d="M3 4.5 6.5 8 3 11.5" strokeLinecap="round" strokeLinejoin="round" />
        <path d="M8 11.5h5" strokeLinecap="round" />
      </svg>
    );
  }
  if (category === "edit") {
    return (
      <svg
        width="13"
        height="13"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        aria-hidden="true"
        className="shrink-0 text-zinc-500"
      >
        <path
          d="M11.5 2.5 13.5 4.5 5.5 12.5H3.5V10.5L11.5 2.5Z"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }
  if (category === "search") {
    return (
      <svg
        width="13"
        height="13"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        aria-hidden="true"
        className="shrink-0 text-zinc-500"
      >
        <circle cx="7" cy="7" r="4" />
        <path d="m10.5 10.5 3 3" strokeLinecap="round" />
      </svg>
    );
  }
  if (category === "file") {
    return (
      <svg
        width="13"
        height="13"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        aria-hidden="true"
        className="shrink-0 text-zinc-500"
      >
        <path
          d="M4 2.5h5l3 3v8a.5.5 0 0 1-.5.5h-7.5a.5.5 0 0 1-.5-.5v-10.5a.5.5 0 0 1 .5-.5Z"
          strokeLinejoin="round"
        />
        <path d="M9 2.5v3h3" strokeLinejoin="round" />
      </svg>
    );
  }
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      aria-hidden="true"
      className="shrink-0 text-zinc-500"
    >
      <circle cx="8" cy="8" r="4.5" />
      <circle cx="8" cy="8" r="1.2" fill="currentColor" stroke="none" />
    </svg>
  );
}

/**
 * Antigravity-style activity timeline displaying worked duration, scannable
 * file/diff/command steps, and clickable workspace links into `WorkspaceEditorView`.
 */
export function ActivityTimeline({
  toolCalls,
  receipts = [],
  isLive = false,
  repoName,
  durationMs,
  onOpenExplorerFile
}: ActivityTimelineProps) {
  const [expanded, setExpanded] = useState<boolean>(isLive);
  const [showAllSteps, setShowAllSteps] = useState<boolean>(false);
  const [expandedStepIds, setExpandedStepIds] = useState<Record<string, boolean>>({});
  const prevIsLiveRef = useRef<boolean>(isLive);
  const headerRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (prevIsLiveRef.current && !isLive) {
      setExpanded(false);
      setShowAllSteps(false);
    } else if (!prevIsLiveRef.current && isLive) {
      setExpanded(true);
    }
    prevIsLiveRef.current = isLive;
  }, [isLive]);

  if (toolCalls.length === 0 && receipts.length === 0) {
    return null;
  }

  const parsedSteps = toolCalls.map((tool) => ({
    callId: tool.callId,
    parsed: parseToolStep(tool, repoName)
  }));
  const failedCount = parsedSteps.filter((item) => item.parsed.isFailed).length;
  const countsText = formatSummaryCounts(parsedSteps.map((item) => item.parsed));
  const actionHeader = formatAntigravityActionHeader(parsedSteps.map((item) => item.parsed));
  const durationLabel = formatWorkedDuration(durationMs);

  const hasHiddenWindow =
    isLive && !showAllSteps && parsedSteps.length > LIVE_VISIBLE_STEP_WINDOW;
  const visibleSteps = hasHiddenWindow
    ? parsedSteps.slice(-LIVE_VISIBLE_STEP_WINDOW)
    : parsedSteps;

  const summaryLabel = isLive
    ? countsText
      ? `Working · ${countsText}`
      : `Working · ${parsedSteps.length} step${parsedSteps.length === 1 ? "" : "s"}`
    : parsedSteps.length > 0
      ? durationLabel
        ? `Worked for ${durationLabel} · ${parsedSteps.length} step${parsedSteps.length === 1 ? "" : "s"}`
        : `${parsedSteps.length} step${parsedSteps.length === 1 ? "" : "s"}${
            countsText ? ` · ${countsText}` : ""
          }`
      : `${receipts.length} decision${receipts.length === 1 ? "" : "s"}`;

  const collapse = () => {
    setExpanded(false);
    setShowAllSteps(false);
    revealSectionHeader(headerRef.current);
  };

  return (
    <div className="flex flex-col gap-1" aria-label="Turn activity">
      <button
        ref={headerRef}
        type="button"
        aria-expanded={expanded}
        onClick={() => (expanded ? collapse() : setExpanded(true))}
        className={`flex min-h-8 w-full items-center justify-between gap-2 rounded-lg px-2 py-1 text-left text-xs text-zinc-400 transition hover:bg-zinc-900/70 hover:text-zinc-200 focus-visible:ring-2 focus-visible:ring-zinc-400 ${
          expanded ? STICKY_SECTION_HEADER_CLASS : ""
        }`}
      >
        <span className="flex min-w-0 items-center gap-2">
          {isLive ? (
            <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-zinc-300 motion-safe:animate-pulse" />
          ) : expanded ? (
            <ChevronDownIcon className="h-3 w-3 shrink-0 text-zinc-500" />
          ) : (
            <ChevronRightIcon className="h-3 w-3 shrink-0 text-zinc-500" />
          )}
          <span className="truncate font-medium text-zinc-300">{summaryLabel}</span>
          {failedCount > 0 && (
            <span className="shrink-0 text-[11px] text-rose-400 tabular-nums">
              · {failedCount} failed
            </span>
          )}
        </span>
        {receipts.length > 0 && !expanded && (
          <span className="shrink-0 font-mono text-[11px] text-zinc-500 tabular-nums">
            {receipts.length} decision{receipts.length === 1 ? "" : "s"}
          </span>
        )}
      </button>

      {expanded && (
        <div className="ml-2.5 flex flex-col gap-0.5 border-l border-zinc-800/80 pl-3">
          {actionHeader && (
            <div className="px-2 py-0.5 text-[11px] font-medium text-zinc-400">
              {actionHeader}
            </div>
          )}

          {hasHiddenWindow && (
            <button
              type="button"
              onClick={() => setShowAllSteps(true)}
              className="self-start rounded-md px-2 py-1 text-[11px] font-medium text-zinc-400 transition hover:bg-zinc-900/70 hover:text-zinc-200 focus-visible:ring-2 focus-visible:ring-zinc-400"
            >
              + Show all {parsedSteps.length} steps
            </button>
          )}

          {visibleSteps.map(({ callId, parsed }) => {
            const canOpenFile = Boolean(parsed.fileTarget && onOpenExplorerFile);
            const hasDetail = !canOpenFile && Boolean(parsed.rawDetail);
            const isDetailOpen = Boolean(expandedStepIds[callId]);
            const lineAnchor = formatLineAnchor(parsed.lineStart, parsed.lineEnd);
            const hasDiffStats =
              parsed.linesAdded !== undefined || parsed.linesRemoved !== undefined;

            return (
              <div key={callId} className="flex flex-col">
                <button
                  type="button"
                  title={parsed.rawPath ?? parsed.displayText}
                  disabled={!canOpenFile && !hasDetail}
                  aria-expanded={hasDetail ? isDetailOpen : undefined}
                  onClick={() => {
                    if (canOpenFile && parsed.fileTarget && onOpenExplorerFile) {
                      onOpenExplorerFile(parsed.fileTarget);
                      return;
                    }
                    if (!hasDetail) {
                      return;
                    }
                    setExpandedStepIds((prev) => ({
                      ...prev,
                      [callId]: !prev[callId]
                    }));
                  }}
                  className={`flex min-h-7 w-full items-center justify-between gap-2 rounded-md px-2 py-1 text-left text-xs transition ${
                    canOpenFile || hasDetail
                      ? "cursor-pointer hover:bg-zinc-900/70 focus-visible:ring-2 focus-visible:ring-zinc-400"
                      : "cursor-default"
                  }`}
                >
                  <span className="flex min-w-0 items-center gap-1.5">
                    <CategoryIcon category={parsed.category} />
                    {parsed.verb && (
                      <span className="shrink-0 text-zinc-400">{parsed.verb}</span>
                    )}
                    {parsed.languageBadge && (
                      <span
                        className={`shrink-0 rounded px-1 py-0.5 font-mono text-[10px] font-semibold leading-none ${parsed.languageBadge.className}`}
                      >
                        {parsed.languageBadge.label}
                      </span>
                    )}
                    <span
                      className={`truncate ${
                        parsed.isFailed
                          ? "text-rose-300"
                          : canOpenFile
                            ? "text-zinc-200 underline-offset-2 hover:underline"
                            : "text-zinc-200"
                      }`}
                    >
                      {parsed.displayText}
                    </span>
                    {lineAnchor && (
                      <span className="shrink-0 font-mono text-[11px] text-zinc-500 tabular-nums">
                        {lineAnchor}
                      </span>
                    )}
                    {hasDiffStats && (
                      <span className="flex shrink-0 items-center gap-1 font-mono text-[11px] tabular-nums">
                        <span className="text-emerald-400">+{parsed.linesAdded ?? 0}</span>
                        <span className="text-rose-400">-{parsed.linesRemoved ?? 0}</span>
                      </span>
                    )}
                    {hasDetail && (
                      <ChevronRightIcon
                        className={`h-3 w-3 shrink-0 text-zinc-500 transition-transform ${
                          isDetailOpen ? "rotate-90" : ""
                        }`}
                      />
                    )}
                  </span>

                  <span className="shrink-0">
                    {parsed.isPending ? (
                      <span
                        aria-label="In progress"
                        className="inline-block h-1.5 w-1.5 rounded-full bg-zinc-400 motion-safe:animate-pulse"
                      />
                    ) : parsed.isFailed ? (
                      <span aria-label="Failed" className="font-mono text-xs text-rose-400">
                        ×
                      </span>
                    ) : (
                      <svg
                        width="12"
                        height="12"
                        viewBox="0 0 16 16"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.7"
                        aria-label="Completed"
                        className="text-zinc-500"
                      >
                        <path
                          d="M3.5 8.5 6.5 11.5 12.5 4.5"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                      </svg>
                    )}
                  </span>
                </button>

                {hasDetail && isDetailOpen && (
                  <pre className="mx-2 my-1 overflow-x-auto whitespace-pre-wrap break-all rounded-lg border border-zinc-800/90 bg-[#111113] px-2.5 py-2 font-mono text-[11px] leading-relaxed text-zinc-300">
                    {parsed.rawDetail}
                  </pre>
                )}
              </div>
            );
          })}

          {receipts.map((receipt) => (
            <div
              key={receipt.id}
              role="status"
              className="flex min-h-7 items-center gap-2 px-2 py-0.5 text-[11px] text-zinc-400"
            >
              <svg
                width="12"
                height="12"
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.6"
                aria-hidden="true"
                className="shrink-0 text-zinc-500"
              >
                <path
                  d="M3.5 8.5 6.5 11.5 12.5 4.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
              <span className="truncate">{receipt.label}</span>
            </div>
          ))}

          {visibleSteps.length + receipts.length >= COLLAPSE_FOOTER_MIN_ROWS && (
            <SectionCollapseFooter label="Collapse activity" onCollapse={collapse} />
          )}
        </div>
      )}
    </div>
  );
}
