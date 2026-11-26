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
    <details className="rounded-xl border border-zinc-800/90 bg-zinc-900/60 px-3.5 py-2 text-xs text-zinc-400">
      <summary className="flex min-h-10 cursor-pointer select-none items-center font-medium text-zinc-300 transition hover:text-zinc-100">
        {isStreaming ? "Reasoning (Streaming…)" : "Reasoning"}
      </summary>
      <pre className="mt-2 whitespace-pre-wrap break-words font-mono text-xs leading-relaxed text-zinc-300">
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
      {toolCalls.map((tool) => {
        const done = tool.status === "completed";
        return (
          <span
            key={tool.callId}
            className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] ${
              done
                ? "border-emerald-500/30 bg-emerald-950/25 text-emerald-200"
                : "border-sky-500/35 bg-sky-950/25 text-sky-200"
            }`}
          >
            <span className="font-medium">{tool.title}</span>
            {tool.detail && <span className="font-mono text-[11px] opacity-80">{tool.detail}</span>}
            <span className="rounded bg-zinc-950/70 px-1.5 py-0.5 text-[10px] uppercase tracking-wide text-zinc-300">
              {tool.status}
            </span>
          </span>
        );
      })}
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
      className={`flex flex-col gap-3 rounded-xl border p-4 text-sm ${
        isHighRisk
          ? "border-rose-500/55 bg-rose-950/25 text-rose-50"
          : "border-amber-500/45 bg-amber-950/20 text-amber-50"
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span
          className={`rounded-full border px-2.5 py-0.5 text-xs font-semibold ${
            isHighRisk
              ? "border-rose-400/50 bg-rose-500/20 text-rose-200"
              : "border-amber-400/50 bg-amber-500/20 text-amber-200"
          }`}
        >
          Tier {approval.tier} Approval
        </span>
        <span
          className={`font-mono text-xs ${
            isHighRisk ? "text-rose-200/90" : "text-amber-200/90"
          }`}
        >
          {approval.toolName}
        </span>
      </div>

      <p className={`font-medium ${isHighRisk ? "text-rose-100" : "text-amber-100"}`}>
        {approval.title}
      </p>

      {command && (
        <pre
          className={`overflow-x-auto rounded-lg border bg-zinc-950/85 p-2.5 font-mono text-xs ${
            isHighRisk
              ? "border-rose-500/30 text-rose-100"
              : "border-amber-500/30 text-amber-100"
          }`}
        >
          {command}
        </pre>
      )}

      {targetPaths.length > 0 && (
        <div
          className={`font-mono text-xs ${
            isHighRisk ? "text-rose-200/90" : "text-amber-200/90"
          }`}
        >
          Paths: {targetPaths.join(", ")}
        </div>
      )}

      {noteProposal && (
        <div
          aria-label="Proposed note diff"
          className={`flex flex-col gap-1.5 rounded-lg border bg-zinc-950/90 p-2.5 text-xs ${
            isHighRisk ? "border-rose-500/35" : "border-amber-500/35"
          }`}
        >
          <div className={`font-mono text-[11px] ${isHighRisk ? "text-rose-200" : "text-amber-200"}`}>
            {noteProposal.relativePath}
          </div>
          <div className="max-h-48 overflow-auto font-mono text-[11px]">
            {(noteProposal.unifiedDiff || "(no textual diff)")
              .split("\n")
              .map((line, idx) => {
                const tone = line.startsWith("+")
                  ? "bg-emerald-950/50 text-emerald-200"
                  : line.startsWith("-")
                    ? "bg-rose-950/50 text-rose-200"
                    : line.startsWith("@@")
                      ? "text-sky-300"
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

      <div className="flex flex-wrap items-center gap-2 pt-1">
        <button
          type="button"
          disabled={busy}
          onClick={() => onResolve(approval.id, "approve")}
          className="min-h-11 rounded-xl bg-emerald-500 px-3.5 py-2 text-xs font-semibold text-zinc-950 transition hover:bg-emerald-400 focus-visible:ring-2 focus-visible:ring-sky-400 disabled:cursor-not-allowed disabled:opacity-50"
        >
          Approve
        </button>

        {approval.tier === 1 && (
          <button
            type="button"
            disabled={busy}
            onClick={() => onResolve(approval.id, "approve_session")}
            className="min-h-11 rounded-xl border border-emerald-500/50 bg-emerald-500/15 px-3.5 py-2 text-xs font-semibold text-emerald-200 transition hover:bg-emerald-500/25 focus-visible:ring-2 focus-visible:ring-sky-400 disabled:cursor-not-allowed disabled:opacity-50"
          >
            Approve for Session
          </button>
        )}

        <button
          type="button"
          disabled={busy}
          onClick={() => onResolve(approval.id, "deny")}
          className={`min-h-11 rounded-xl border border-rose-500/50 bg-rose-500/15 px-3.5 py-2 text-xs font-semibold text-rose-200 transition hover:bg-rose-500/25 focus-visible:ring-2 focus-visible:ring-sky-400 disabled:cursor-not-allowed disabled:opacity-50 ${
            isHighRisk ? "sm:ml-auto" : ""
          }`}
        >
          Deny
        </button>
      </div>

      <p className={`text-[11px] ${isHighRisk ? "text-rose-200/80" : "text-amber-200/80"}`}>
        {isHighRisk
          ? "High-impact action — requires explicit approval."
          : "Session approval allows this tool for the current session."}
      </p>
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
      className="flex flex-col gap-3 rounded-xl border border-sky-500/50 bg-sky-950/25 p-4 text-sm text-sky-50"
    >
      <div className="text-xs font-semibold uppercase tracking-wider text-sky-300">
        Clarification Needed
      </div>
      <p className="font-medium text-sky-100">{question.prompt}</p>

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
                className={`min-h-11 rounded-xl border px-3 py-2 text-left text-xs transition focus-visible:ring-2 focus-visible:ring-sky-400 ${
                  selected
                    ? "border-sky-400 bg-sky-500/25 text-sky-100"
                    : "border-zinc-700 bg-zinc-950/80 text-zinc-200 hover:border-sky-500/60"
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
          <label htmlFor={inputId} className="text-xs text-sky-200">
            Custom answer
          </label>
          <input
            id={inputId}
            type="text"
            value={freeText}
            disabled={busy}
            onChange={(e) => setFreeText(e.target.value)}
            placeholder="Optional custom answer…"
            className="min-h-11 rounded-xl border border-zinc-700 bg-zinc-950 px-3 py-2 text-base text-zinc-100 placeholder:text-zinc-400 focus:border-sky-400 focus-visible:ring-2 focus-visible:ring-sky-400 sm:text-sm"
          />
        </div>
      )}

      <div className="flex justify-end">
        <button
          type="button"
          disabled={!canSubmit}
          onClick={handleSubmit}
          className="min-h-11 rounded-xl bg-sky-500 px-4 py-2 text-xs font-semibold text-zinc-950 transition hover:bg-sky-400 focus-visible:ring-2 focus-visible:ring-sky-400 disabled:cursor-not-allowed disabled:opacity-50"
        >
          Submit Answer
        </button>
      </div>
    </section>
  );
}
