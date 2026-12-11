import { useCallback, useEffect, useId, useRef, useState } from "react";
import type {
  AnswerQuestionRequest,
  ApprovalDecision,
  ApprovalRecord,
  QuestionRecord
} from "../shared/chat.js";
import { ChevronDownIcon, ChevronUpIcon } from "./icons.js";
import { isEditableTarget, useEscapeLayer, useHasBlockingOverlay } from "./keyboardLayers.js";
import {
  revealSectionHeader,
  SectionCollapseFooter,
  STICKY_SECTION_HEADER_CLASS
} from "./sectionCollapse.js";

export interface ToolCallItem {
  callId: string;
  title: string;
  status: string;
  detail?: string;
}

export interface ThoughtBlockProps {
  thoughtText: string;
  isStreaming?: boolean;
  /** Finished thinking time (ms) across segments. */
  durationMs?: number;
  /** Epoch ms when the current thinking segment started; set while the agent is thinking. */
  segmentStartedAt?: number;
}

/** "12s", "1m 05s", or "<1s". */
export function formatThinkingDuration(ms: number): string {
  if (ms < 1_000) {
    return "<1s";
  }
  const totalSeconds = Math.round(ms / 1_000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return minutes === 0 ? `${seconds}s` : `${minutes}m ${String(seconds).padStart(2, "0")}s`;
}

/** Live "Thinking · 12s" (ticking) or finished "Thought for 14s", Antigravity-style. */
function useThinkingLabel(
  isStreaming: boolean,
  durationMs: number | undefined,
  segmentStartedAt: number | undefined
): string {
  const isThinkingNow = isStreaming && segmentStartedAt !== undefined;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!isThinkingNow) {
      return;
    }
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [isThinkingNow]);

  const openMs = segmentStartedAt !== undefined ? Math.max(0, now - segmentStartedAt) : 0;
  const totalMs = (durationMs ?? 0) + openMs;
  if (isThinkingNow) {
    return `Thinking · ${formatThinkingDuration(totalMs)}`;
  }
  if (totalMs > 0) {
    return `Thought for ${formatThinkingDuration(totalMs)}`;
  }
  return isStreaming ? "Reasoning…" : "Reasoning";
}

export function ThoughtBlock({
  thoughtText,
  isStreaming = false,
  durationMs,
  segmentStartedAt
}: ThoughtBlockProps) {
  const detailsRef = useRef<HTMLDetailsElement | null>(null);
  const summaryRef = useRef<HTMLElement | null>(null);
  const [isOpen, setIsOpen] = useState<boolean>(false);
  const label = useThinkingLabel(isStreaming, durationMs, segmentStartedAt);

  if (!thoughtText) {
    return null;
  }

  const collapse = () => {
    if (detailsRef.current) {
      detailsRef.current.open = false;
    }
    setIsOpen(false);
    revealSectionHeader(summaryRef.current);
  };

  return (
    <details
      ref={detailsRef}
      className="group text-xs text-zinc-400"
      onToggle={(event) => {
        const nextOpen = event.currentTarget.open;
        setIsOpen(nextOpen);
        if (!nextOpen) {
          revealSectionHeader(summaryRef.current);
        }
      }}
    >
      <summary
        ref={summaryRef}
        className={`flex min-h-8 cursor-pointer select-none items-center gap-2 rounded-lg px-2 py-1 font-medium text-zinc-400 transition hover:bg-zinc-900/60 hover:text-zinc-200 list-none [&::-webkit-details-marker]:hidden ${
          isOpen ? STICKY_SECTION_HEADER_CLASS : ""
        }`}
      >
        {isStreaming ? (
          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-zinc-400 motion-safe:animate-pulse" />
        ) : (
          <svg
            width="12"
            height="12"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            aria-hidden="true"
            className="shrink-0 text-zinc-500 transition-transform group-open:rotate-90"
          >
            <path d="M6 3.5 10.5 8 6 12.5" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        )}
        <span className="tabular-nums">{label}</span>
      </summary>
      <pre className="ml-2.5 mt-1 whitespace-pre-wrap break-words border-l border-zinc-800 pl-3 font-mono text-xs leading-relaxed text-zinc-400">
        {thoughtText}
      </pre>
      {isOpen && (
        <div className="ml-2.5 pl-1">
          <SectionCollapseFooter label="Collapse reasoning" onCollapse={collapse} />
        </div>
      )}
    </details>
  );
}

export interface ToolCallPillsProps {
  toolCalls: readonly ToolCallItem[];
}

export function ToolCallPills({ toolCalls }: ToolCallPillsProps) {
  if (toolCalls.length === 0) {
    return null;
  }

  return (
    <div className="flex flex-wrap gap-1.5" aria-label="Tool activity">
      {toolCalls.map((tool) => (
        <span
          key={tool.callId}
          className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-[#1a1a1f] px-2.5 py-1 text-[11px] text-zinc-300"
        >
          <span className="font-medium">{tool.title}</span>
          {tool.detail && <span className="font-mono text-[11px] text-zinc-400">{tool.detail}</span>}
          <span className="font-mono text-[10px] text-zinc-500">{tool.status}</span>
        </span>
      ))}
    </div>
  );
}

function readDetailStrings(detail: Record<string, unknown>): {
  command?: string;
  targetPaths: string[];
  noteProposal?: { relativePath: string; unifiedDiff: string };
} {
  const command =
    typeof detail.command === "string" && detail.command.trim().length > 0
      ? detail.command.trim()
      : undefined;
  const targetPaths = Array.isArray(detail.targetPaths)
    ? detail.targetPaths.filter((item): item is string => typeof item === "string")
    : [];
  let noteProposal: { relativePath: string; unifiedDiff: string } | undefined;
  const rawProposal = detail.noteProposal;
  if (rawProposal && typeof rawProposal === "object" && !Array.isArray(rawProposal)) {
    const p = rawProposal as Record<string, unknown>;
    if (typeof p.relativePath === "string" && typeof p.unifiedDiff === "string") {
      noteProposal = { relativePath: p.relativePath, unifiedDiff: p.unifiedDiff };
    }
  }
  return { command, targetPaths, noteProposal };
}

/**
 * Whether a prompt offers "for this session", and its label. Tier 1 grants the tool; a request
 * that names a narrow grant (plan 23: new dependencies) grants only that, even at tier 2.
 */
export function approvalSessionOption(approval: ApprovalRecord): { allowed: boolean; label: string } {
  if (approval.detail.kind === "network_host" || approval.detail.kind === "relay_broker") {
    return { allowed: true, label: "Allow for Session" };
  }
  if (approval.detail.newDependency === true && typeof approval.detail.sessionGrant === "string") {
    return { allowed: true, label: "Allow installs for Session" };
  }
  return { allowed: approval.tier === 1, label: "Approve for Session" };
}

export interface PermissionCardProps {
  approval: ApprovalRecord;
  busy?: boolean;
  shortcutsEnabled?: boolean;
  onResolve: (approvalId: string, decision: ApprovalDecision) => void;
  onDenyAndInstruct?: (approvalId: string, instruction: string) => void;
}

function KeycapHint({ label }: { label: string }) {
  return (
    <kbd
      aria-hidden="true"
      className="hidden rounded border border-current/25 bg-black/25 px-1 py-0.2 font-mono text-[10px] leading-tight opacity-80 sm:inline-block"
    >
      {label}
    </kbd>
  );
}

export function PermissionCard({
  approval,
  busy = false,
  shortcutsEnabled = true,
  onResolve,
  onDenyAndInstruct
}: PermissionCardProps) {
  const { command, targetPaths, noteProposal } = readDetailStrings(approval.detail);
  const isHighRisk = approval.tier >= 2;
  const sessionOption = approvalSessionOption(approval);
  // Plan 23 B2 / Plan 28: host or relay-broker prompt; "Always for <repo>" when the session has a repo.
  const isHostPrompt = approval.detail.kind === "network_host";
  const isBrokerPrompt = approval.detail.kind === "relay_broker";
  const isBrokerReasonCard =
    isBrokerPrompt ||
    approval.detail.kind === "relay_broker_action" ||
    approval.detail.kind === "relay_broker_escalation" ||
    approval.detail.kind === "relay_skill_save";
  const brokerReason =
    isBrokerReasonCard && typeof approval.detail.reason === "string" ? approval.detail.reason : null;
  const repoGrant = approval.detail.repoGrant as { repoName?: unknown } | undefined;
  const repoGrantName =
    (isHostPrompt || isBrokerPrompt) && typeof repoGrant?.repoName === "string"
      ? repoGrant.repoName
      : null;
  const hasBlockingOverlay = useHasBlockingOverlay(100);
  const [instructOpen, setInstructOpen] = useState(false);
  const [instructText, setInstructText] = useState("");
  const instructInputRef = useRef<HTMLInputElement | null>(null);
  const instructInputId = useId();

  useEscapeLayer(instructOpen, () => setInstructOpen(false), 400);

  const openInstructMode = useCallback(() => {
    setInstructOpen(true);
    window.setTimeout(() => {
      instructInputRef.current?.focus();
    }, 0);
  }, []);

  const submitInstruct = useCallback(() => {
    const trimmed = instructText.trim();
    if (!trimmed || busy) {
      return;
    }
    setInstructOpen(false);
    setInstructText("");
    if (onDenyAndInstruct) {
      onDenyAndInstruct(approval.id, trimmed);
    } else {
      onResolve(approval.id, "deny");
    }
  }, [approval.id, busy, instructText, onDenyAndInstruct, onResolve]);

  useEffect(() => {
    if (!shortcutsEnabled || busy || hasBlockingOverlay || instructOpen) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) {
        return;
      }
      if (isEditableTarget(event.target)) {
        return;
      }
      if (event.key === "Enter" || event.key === "1") {
        event.preventDefault();
        onResolve(approval.id, "approve");
      } else if (event.key === "2" && sessionOption.allowed) {
        event.preventDefault();
        onResolve(approval.id, "approve_session");
      } else if (event.key === "3") {
        event.preventDefault();
        onResolve(approval.id, "deny");
      } else if (event.key === "4") {
        event.preventDefault();
        openInstructMode();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [
    approval.id,
    sessionOption.allowed,
    busy,
    hasBlockingOverlay,
    instructOpen,
    onResolve,
    openInstructMode,
    shortcutsEnabled
  ]);

  return (
    <section
      aria-label={`Permission request: ${approval.title}`}
      className="flex flex-col gap-2 rounded-xl border border-zinc-800/95 bg-[#17171b] px-3.5 py-2.5 text-sm text-zinc-100 shadow-lg"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-zinc-700/70 bg-zinc-900 px-2 py-0.5 text-[11px] font-medium text-zinc-200">
            <span
              aria-hidden="true"
              className={`h-1.5 w-1.5 rounded-full ${isHighRisk ? "bg-rose-400" : "bg-amber-400"}`}
            />
            Tier {approval.tier} Approval
          </span>
          <span className="rounded bg-zinc-800/90 px-1.5 py-0.5 font-mono text-[11px] text-zinc-300">
            {approval.toolName}
          </span>
        </div>
        <span className="text-[11px] text-zinc-500">
          {sessionOption.allowed
            ? "Session option unlocks repeated calls"
            : "Explicit approval required"}
        </span>
      </div>

      <p className="text-[13px] font-medium text-zinc-100">{approval.title}</p>

      {brokerReason && (
        <p className="text-xs text-zinc-400">Requested action: {brokerReason}</p>
      )}

      {command && (
        <pre className="max-h-36 overflow-auto rounded-lg border border-zinc-800/90 bg-[#111113] px-2.5 py-2 font-mono text-xs text-zinc-200">
          {command}
        </pre>
      )}

      {targetPaths.length > 0 && (
        <div className="truncate font-mono text-[11px] text-zinc-400" title={targetPaths.join(", ")}>
          Paths: {targetPaths.join(", ")}
        </div>
      )}

      {noteProposal && (
        <div
          aria-label={approval.detail.kind === "relay_skill_save" ? "Proposed skill" : "Proposed note diff"}
          className="flex flex-col gap-1.5 rounded-lg border border-zinc-800/90 bg-[#111113] p-2.5 text-xs"
        >
          <div className="font-mono text-[11px] text-zinc-300">
            {noteProposal.relativePath}
          </div>
          <div className="max-h-48 overflow-auto font-mono text-[11px]">
            {(noteProposal.unifiedDiff || "(no textual diff)")
              .split("\n")
              .map((line, idx) => {
                const tone = line.startsWith("+")
                  ? "bg-emerald-950/45 text-emerald-300"
                  : line.startsWith("-")
                    ? "bg-rose-950/45 text-rose-300"
                    : line.startsWith("@@")
                      ? "text-zinc-400"
                      : "text-zinc-300";
                return (
                  <div key={idx} className={`whitespace-pre-wrap break-words px-1 ${tone}`}>
                    {line || " "}
                  </div>
                );
              })}
          </div>
        </div>
      )}

      {instructOpen && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-zinc-700/80 bg-[#111113] p-2">
          <label htmlFor={instructInputId} className="sr-only">
            Tell the agent what to do instead
          </label>
          <input
            ref={instructInputRef}
            id={instructInputId}
            type="text"
            value={instructText}
            disabled={busy}
            onChange={(e) => setInstructText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                submitInstruct();
              }
            }}
            placeholder="Tell the agent what to do instead…"
            className="min-h-9 min-w-0 flex-1 rounded-md border border-zinc-800 bg-zinc-950 px-2.5 py-1 text-xs text-zinc-100 placeholder:text-zinc-500 focus:border-sky-500 focus:outline-none"
          />
          <button
            type="button"
            disabled={busy || instructText.trim().length === 0}
            onClick={submitInstruct}
            className="min-h-9 cursor-pointer rounded-md bg-rose-600 px-3 py-1 text-xs font-semibold text-white transition hover:bg-rose-500 disabled:cursor-not-allowed disabled:opacity-50"
          >
            Deny &amp; Send
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => setInstructOpen(false)}
            className="min-h-9 cursor-pointer rounded-md border border-zinc-700 px-2.5 py-1 text-xs text-zinc-300 transition hover:bg-zinc-800"
          >
            Cancel
          </button>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-end gap-2 border-t border-zinc-800/70 pt-2">
        <button
          type="button"
          disabled={busy}
          onClick={openInstructMode}
          aria-pressed={instructOpen}
          className="inline-flex min-h-10 cursor-pointer items-center gap-1.5 rounded-lg border border-zinc-800 bg-transparent px-2.5 py-1.5 text-xs font-medium text-zinc-300 transition hover:border-zinc-600 hover:bg-zinc-900 hover:text-zinc-100 focus-visible:ring-2 focus-visible:ring-zinc-400 disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-8"
        >
          <KeycapHint label="4" />
          <span>Other…</span>
        </button>

        <button
          type="button"
          disabled={busy}
          onClick={() => onResolve(approval.id, "deny")}
          className="inline-flex min-h-10 cursor-pointer items-center gap-1.5 rounded-lg border border-zinc-700 bg-transparent px-3 py-1.5 text-xs font-medium text-rose-300 transition hover:border-rose-500/40 hover:bg-rose-500/10 focus-visible:ring-2 focus-visible:ring-zinc-400 disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-8"
        >
          <KeycapHint label="3" />
          <span>Deny</span>
        </button>

        {sessionOption.allowed && (
          <button
            type="button"
            disabled={busy}
            onClick={() => onResolve(approval.id, "approve_session")}
            className="inline-flex min-h-10 cursor-pointer items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-200 transition hover:border-zinc-600 hover:bg-zinc-800 hover:text-white focus-visible:ring-2 focus-visible:ring-zinc-400 disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-8"
          >
            <KeycapHint label="2" />
            <span>{sessionOption.label}</span>
          </button>
        )}

        {repoGrantName && (
          <button
            type="button"
            disabled={busy}
            onClick={() => onResolve(approval.id, "approve_repo")}
            className="inline-flex min-h-10 cursor-pointer items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-200 transition hover:border-zinc-600 hover:bg-zinc-800 hover:text-white focus-visible:ring-2 focus-visible:ring-zinc-400 disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-8"
          >
            <span>Always for {repoGrantName}</span>
          </button>
        )}

        <button
          type="button"
          disabled={busy}
          onClick={() => onResolve(approval.id, "approve")}
          className="inline-flex min-h-10 cursor-pointer items-center gap-1.5 rounded-lg bg-sky-600 px-3.5 py-1.5 text-xs font-semibold text-white transition hover:bg-sky-500 focus-visible:ring-2 focus-visible:ring-sky-400 disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-8"
        >
          <KeycapHint label="1 / ↵" />
          <span>{isHostPrompt || isBrokerPrompt ? "Allow once" : "Approve"}</span>
        </button>
      </div>
    </section>
  );
}

export interface QuestionCardProps {
  question: QuestionRecord;
  busy?: boolean;
  shortcutsEnabled?: boolean;
  onSubmit: (questionId: string, answer: AnswerQuestionRequest) => void;
}

export function QuestionCard({
  question,
  busy = false,
  shortcutsEnabled = true,
  onSubmit
}: QuestionCardProps) {
  const inputId = useId();
  const hasBlockingOverlay = useHasBlockingOverlay(100);
  const [collapsed, setCollapsed] = useState(false);
  const [selectedOptionIds, setSelectedOptionIds] = useState<string[]>([]);
  const [freeText, setFreeText] = useState<string>("");

  useEffect(() => {
    setCollapsed(false);
  }, [question.id]);

  const toggleOption = useCallback((optionId: string) => {
    setSelectedOptionIds((prev) =>
      prev.includes(optionId) ? prev.filter((id) => id !== optionId) : [...prev, optionId]
    );
  }, []);

  const trimmedText = freeText.trim();
  const canSubmit =
    !busy &&
    (selectedOptionIds.length > 0 || (question.allowFreeText && trimmedText.length > 0));

  const handleSubmit = useCallback(() => {
    if (!canSubmit) {
      return;
    }
    const payload: AnswerQuestionRequest = {
      ...(selectedOptionIds.length > 0 ? { selectedOptionIds } : {}),
      ...(question.allowFreeText && trimmedText.length > 0 ? { text: trimmedText } : {})
    };
    onSubmit(question.id, payload);
  }, [canSubmit, onSubmit, question.allowFreeText, question.id, selectedOptionIds, trimmedText]);

  useEffect(() => {
    if (!shortcutsEnabled || busy || hasBlockingOverlay || collapsed) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) {
        return;
      }
      if (isEditableTarget(event.target)) {
        return;
      }
      if (/^[1-9]$/.test(event.key)) {
        const option = question.options[Number(event.key) - 1];
        if (option) {
          event.preventDefault();
          toggleOption(option.id);
        }
        return;
      }
      if (event.key === "Enter" && canSubmit) {
        event.preventDefault();
        handleSubmit();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [busy, canSubmit, collapsed, handleSubmit, hasBlockingOverlay, question.options, shortcutsEnabled, toggleOption]);

  const optionCountLabel =
    selectedOptionIds.length > 0
      ? `${selectedOptionIds.length} selected`
      : question.options.length > 0
        ? `${question.options.length} ${question.options.length === 1 ? "option" : "options"}`
        : "Reply needed";

  if (collapsed) {
    return (
      <section
        aria-label={`Agent question: ${question.prompt}`}
        className="rounded-xl border border-zinc-800 bg-[#1a1a1f] px-3 py-2 text-sm text-zinc-100 shadow-lg"
      >
        <button
          type="button"
          aria-expanded={false}
          aria-controls={`${inputId}-body`}
          onClick={() => setCollapsed(false)}
          className="flex min-h-10 w-full cursor-pointer items-center gap-2 rounded-lg text-left transition hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 sm:min-h-8"
        >
          <ChevronUpIcon className="h-4 w-4 shrink-0 text-sky-400" />
          <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-zinc-300" />
          <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-zinc-100">
            {question.prompt}
          </span>
          <span className="shrink-0 rounded-full border border-zinc-700/80 bg-zinc-900 px-2 py-0.5 text-[11px] font-medium text-zinc-300">
            {optionCountLabel}
          </span>
          <span className="shrink-0 rounded-lg border border-zinc-700/80 bg-zinc-900 px-2 py-0.5 text-[11px] font-medium text-sky-300">
            Expand
          </span>
        </button>
      </section>
    );
  }

  return (
    <section
      aria-label={`Agent question: ${question.prompt}`}
      className="flex flex-col gap-2.5 rounded-xl border border-zinc-800 bg-[#1a1a1f] p-3.5 text-sm text-zinc-100 shadow-lg"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="inline-flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-wider text-zinc-400">
          <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-zinc-300" />
          Clarification Needed
        </div>
        <button
          type="button"
          aria-expanded={true}
          aria-controls={`${inputId}-body`}
          onClick={() => setCollapsed(true)}
          className="inline-flex min-h-9 cursor-pointer items-center gap-1 rounded-lg border border-zinc-800 bg-zinc-900/80 px-2 py-1 text-[11px] font-medium text-zinc-300 transition hover:border-zinc-600 hover:bg-zinc-800 hover:text-zinc-100 focus-visible:ring-2 focus-visible:ring-zinc-400 sm:min-h-7"
        >
          <ChevronDownIcon className="h-3.5 w-3.5" />
          <span>Collapse</span>
        </button>
      </div>

      <div id={`${inputId}-body`} className="flex flex-col gap-2.5">
        <p className="text-[13px] font-medium text-zinc-100">{question.prompt}</p>

        {question.options.length > 0 && (
          <div className="flex flex-wrap gap-2">
            {question.options.map((option, idx) => {
              const selected = selectedOptionIds.includes(option.id);
              return (
                <button
                  key={option.id}
                  type="button"
                  disabled={busy}
                  aria-pressed={selected}
                  onClick={() => toggleOption(option.id)}
                  className={`min-h-11 rounded-lg border px-3 py-2 text-left text-xs transition focus-visible:ring-2 focus-visible:ring-zinc-400 ${
                    selected
                      ? "border-zinc-400 bg-zinc-800 text-zinc-100"
                      : "border-zinc-800 bg-[#111113] text-zinc-300 hover:border-zinc-700 hover:text-zinc-100"
                  }`}
                >
                  <div className="flex items-center gap-1.5 font-medium">
                    {idx < 9 && <KeycapHint label={String(idx + 1)} />}
                    <span>{option.label}</span>
                  </div>
                  {option.description && (
                    <div className="mt-0.5 text-[11px] text-zinc-400">{option.description}</div>
                  )}
                </button>
              );
            })}
          </div>
        )}

        {question.allowFreeText && (
          <div className="flex flex-col gap-1">
            <label htmlFor={inputId} className="text-xs text-zinc-300">
              Custom answer
            </label>
            <input
              id={inputId}
              type="text"
              value={freeText}
              disabled={busy}
              onChange={(e) => setFreeText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && canSubmit) {
                  e.preventDefault();
                  handleSubmit();
                }
              }}
              placeholder="Optional custom answer…"
              className="min-h-11 rounded-lg border border-zinc-800 bg-[#111113] px-3 py-2 text-base text-zinc-100 placeholder:text-zinc-500 focus:border-zinc-500 focus-visible:ring-2 focus-visible:ring-zinc-400 sm:text-sm"
            />
          </div>
        )}

        <div className="flex justify-end">
          <button
            type="button"
            disabled={!canSubmit}
            onClick={handleSubmit}
            className="min-h-11 rounded-lg bg-zinc-100 px-4 py-2 text-xs font-semibold text-zinc-950 transition hover:bg-white focus-visible:ring-2 focus-visible:ring-zinc-400 disabled:cursor-not-allowed disabled:opacity-50"
          >
            Submit Answer
          </button>
        </div>
      </div>
    </section>
  );
}
