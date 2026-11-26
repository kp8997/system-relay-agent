import { useEffect, useRef, useState } from "react";
import type { TurnApprovalReceipt, TurnToolCallRecord } from "../shared/chat.js";

const LIVE_VISIBLE_STEP_WINDOW = 4;

type StepCategory = "file" | "edit" | "terminal" | "search" | "tool";

interface ParsedToolStep {
  category: StepCategory;
  label: string;
  rawDetail?: string;
  isFailed: boolean;
  isPending: boolean;
}

export interface ActivityTimelineProps {
  toolCalls: readonly TurnToolCallRecord[];
  receipts?: readonly TurnApprovalReceipt[];
  isLive?: boolean;
  repoName?: string | null;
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

function detectStepCategory(title: string, detail?: string): StepCategory {
  const combined = `${title} ${detail ?? ""}`.toLowerCase();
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

function parseToolStep(
  tool: TurnToolCallRecord,
  repoName?: string | null
): ParsedToolStep {
  const { isFailed, isPending } = normalizeStatusFlags(tool.status);
  const category = detectStepCategory(tool.title, tool.detail);
  const rawTitle = tool.title.trim();
  const rawDetail = tool.detail?.trim();

  if (rawTitle.startsWith("File ")) {
    const titlePath = stripWorkspacePrefix(rawTitle.slice("File ".length), repoName);
    const detailPath = rawDetail ? stripWorkspacePrefix(rawDetail, repoName) : "";
    const bestPath =
      detailPath && !detailPath.includes(" ") && detailPath.length >= titlePath.length
        ? detailPath
        : titlePath;
    return {
      category: "file",
      label: `Read ${bestPath}`,
      ...(rawDetail ? { rawDetail } : {}),
      isFailed,
      isPending
    };
  }

  const label =
    category === "terminal"
      ? shortenCommandLine(stripWorkspacePrefix(rawTitle, repoName))
      : stripWorkspacePrefix(rawTitle, repoName);

  const fullDetail =
    rawDetail && rawDetail !== label
      ? rawDetail
      : rawTitle !== label
        ? rawTitle
        : undefined;

  return {
    category,
    label: label || rawTitle || "Tool call",
    ...(fullDetail ? { rawDetail: fullDetail } : {}),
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

function CategoryIcon({ category }: { category: StepCategory }) {
  if (category === "terminal") {
    return (
      <svg
        width="14"
        height="14"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        aria-hidden="true"
        className="shrink-0 text-zinc-400"
      >
        <path d="M3 4.5 6.5 8 3 11.5" strokeLinecap="round" strokeLinejoin="round" />
        <path d="M8 11.5h5" strokeLinecap="round" />
      </svg>
    );
  }
  if (category === "edit") {
    return (
      <svg
        width="14"
        height="14"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        aria-hidden="true"
        className="shrink-0 text-zinc-400"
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
        width="14"
        height="14"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        aria-hidden="true"
        className="shrink-0 text-zinc-400"
      >
        <circle cx="7" cy="7" r="4" />
        <path d="m10.5 10.5 3 3" strokeLinecap="round" />
      </svg>
    );
  }
  if (category === "file") {
    return (
      <svg
        width="14"
        height="14"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        aria-hidden="true"
        className="shrink-0 text-zinc-400"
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
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      aria-hidden="true"
      className="shrink-0 text-zinc-400"
    >
      <circle cx="8" cy="8" r="4.5" />
      <circle cx="8" cy="8" r="1.2" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function ActivityTimeline({
  toolCalls,
  receipts = [],
  isLive = false,
  repoName
}: ActivityTimelineProps) {
  const [expanded, setExpanded] = useState<boolean>(isLive);
  const [showAllSteps, setShowAllSteps] = useState<boolean>(false);
  const [expandedStepIds, setExpandedStepIds] = useState<Record<string, boolean>>({});
  const prevIsLiveRef = useRef<boolean>(isLive);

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
      ? `${parsedSteps.length} step${parsedSteps.length === 1 ? "" : "s"}${
          countsText ? ` · ${countsText}` : ""
        }`
      : `${receipts.length} decision${receipts.length === 1 ? "" : "s"}`;

  return (
    <div className="flex flex-col gap-1" aria-label="Turn activity">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
        className="flex min-h-9 w-full items-center justify-between gap-2 rounded-lg px-2 py-1 text-left text-xs text-zinc-400 transition hover:bg-zinc-900/70 hover:text-zinc-200 focus-visible:ring-2 focus-visible:ring-zinc-400"
      >
        <span className="flex min-w-0 items-center gap-2">
          {isLive ? (
            <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-zinc-300 motion-safe:animate-pulse" />
          ) : (
            <svg
              width="12"
              height="12"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              aria-hidden="true"
              className={`shrink-0 text-zinc-500 transition-transform ${
                expanded ? "rotate-90" : ""
              }`}
            >
              <path d="M6 3.5 10.5 8 6 12.5" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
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
        <div className="ml-2.5 flex flex-col gap-1 border-l border-zinc-800/80 pl-3">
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
            const hasDetail = Boolean(parsed.rawDetail);
            const isDetailOpen = Boolean(expandedStepIds[callId]);

            return (
              <div key={callId} className="flex flex-col">
                <button
                  type="button"
                  disabled={!hasDetail}
                  aria-expanded={hasDetail ? isDetailOpen : undefined}
                  onClick={() => {
                    if (!hasDetail) {
                      return;
                    }
                    setExpandedStepIds((prev) => ({
                      ...prev,
                      [callId]: !prev[callId]
                    }));
                  }}
                  className={`flex min-h-7 w-full items-center justify-between gap-2 rounded-md px-2 py-1 text-left text-xs transition ${
                    hasDetail
                      ? "cursor-pointer hover:bg-zinc-900/70 focus-visible:ring-2 focus-visible:ring-zinc-400"
                      : "cursor-default"
                  }`}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <CategoryIcon category={parsed.category} />
                    <span
                      className={`truncate ${
                        parsed.isFailed ? "text-rose-300" : "text-zinc-300"
                      }`}
                    >
                      {parsed.label}
                    </span>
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
        </div>
      )}
    </div>
  );
}
