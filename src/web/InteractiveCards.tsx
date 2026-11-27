import { useId, useState } from "react";
import type {
  AnswerQuestionRequest,
  ApprovalDecision,
  ApprovalRecord,
  QuestionRecord
} from "../shared/chat.js";

export interface ToolCallItem {
  callId: string;
  title: string;
  status: string;
  detail?: string;
}

export interface ThoughtBlockProps {
  thoughtText: string;
  isStreaming?: boolean;
}

export function ThoughtBlock({ thoughtText, isStreaming = false }: ThoughtBlockProps) {
  if (!thoughtText) {
    return null;
  }

  return (
    <details className="group text-xs text-zinc-400">
      <summary className="flex min-h-8 cursor-pointer select-none items-center gap-2 rounded-lg px-2 py-1 font-medium text-zinc-400 transition hover:bg-zinc-900/60 hover:text-zinc-200 list-none [&::-webkit-details-marker]:hidden">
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
        <span>{isStreaming ? "Reasoning…" : "Reasoning"}</span>
      </summary>
      <pre className="ml-2.5 mt-1 whitespace-pre-wrap break-words border-l border-zinc-800 pl-3 font-mono text-xs leading-relaxed text-zinc-400">
        {thoughtText}
      </pre>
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

export interface PermissionCardProps {
  approval: ApprovalRecord;
  busy?: boolean;
  onResolve: (approvalId: string, decision: ApprovalDecision) => void;
}

export function PermissionCard({
  approval,
  busy = false,
  onResolve
}: PermissionCardProps) {
  const { command, targetPaths, noteProposal } = readDetailStrings(approval.detail);
  const isHighRisk = approval.tier >= 2;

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
          {isHighRisk
            ? "Explicit approval required"
            : "Session option unlocks repeated calls"}
        </span>
      </div>

      <p className="text-[13px] font-medium text-zinc-100">{approval.title}</p>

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
          aria-label="Proposed note diff"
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

      <div className="flex flex-wrap items-center justify-end gap-2 border-t border-zinc-800/70 pt-2">
        <button
          type="button"
          disabled={busy}
          onClick={() => onResolve(approval.id, "deny")}
          className="min-h-10 rounded-lg border border-zinc-700 bg-transparent px-3 py-1.5 text-xs font-medium text-rose-300 transition hover:border-rose-500/40 hover:bg-rose-500/10 focus-visible:ring-2 focus-visible:ring-zinc-400 disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-8"
        >
          Deny
        </button>

        {approval.tier === 1 && (
          <button
            type="button"
            disabled={busy}
            onClick={() => onResolve(approval.id, "approve_session")}
            className="min-h-10 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-200 transition hover:border-zinc-600 hover:bg-zinc-800 hover:text-white focus-visible:ring-2 focus-visible:ring-zinc-400 disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-8"
          >
            Approve for Session
          </button>
        )}

        <button
          type="button"
          disabled={busy}
          onClick={() => onResolve(approval.id, "approve")}
          className="min-h-10 rounded-lg bg-sky-600 px-3.5 py-1.5 text-xs font-semibold text-white transition hover:bg-sky-500 focus-visible:ring-2 focus-visible:ring-sky-400 disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-8"
        >
          Approve
        </button>
      </div>
    </section>
  );
}

export interface QuestionCardProps {
  question: QuestionRecord;
  busy?: boolean;
  onSubmit: (questionId: string, answer: AnswerQuestionRequest) => void;
}

export function QuestionCard({ question, busy = false, onSubmit }: QuestionCardProps) {
  const inputId = useId();
  const [selectedOptionIds, setSelectedOptionIds] = useState<string[]>([]);
  const [freeText, setFreeText] = useState<string>("");

  const toggleOption = (optionId: string) => {
    setSelectedOptionIds((prev) =>
      prev.includes(optionId) ? prev.filter((id) => id !== optionId) : [...prev, optionId]
    );
  };

  const trimmedText = freeText.trim();
  const canSubmit =
    !busy &&
    (selectedOptionIds.length > 0 || (question.allowFreeText && trimmedText.length > 0));

  const handleSubmit = () => {
    if (!canSubmit) {
      return;
    }
    const payload: AnswerQuestionRequest = {
      ...(selectedOptionIds.length > 0 ? { selectedOptionIds } : {}),
      ...(question.allowFreeText && trimmedText.length > 0 ? { text: trimmedText } : {})
    };
    onSubmit(question.id, payload);
  };

  return (
    <section
      aria-label={`Agent question: ${question.prompt}`}
      className="flex flex-col gap-2.5 rounded-xl border border-zinc-800 bg-[#1a1a1f] p-3.5 text-sm text-zinc-100 shadow-lg"
    >
      <div className="inline-flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-wider text-zinc-400">
        <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-zinc-300" />
        Clarification Needed
      </div>
      <p className="text-[13px] font-medium text-zinc-100">{question.prompt}</p>

      {question.options.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {question.options.map((option) => {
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
                <div className="font-medium">{option.label}</div>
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
    </section>
  );
}
