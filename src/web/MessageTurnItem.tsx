import { memo } from "react";
import type { ChatMessage, TurnActivityRecord, TurnUsageRecord } from "../shared/chat.js";
import { ActivityTimeline } from "./ActivityTimeline.js";
import { ThoughtBlock } from "./InteractiveCards.js";
import { MarkdownContent } from "./MarkdownContent.js";
import { PlanStepsCard } from "./PlanStepsCard.js";
import type { ExplorerFileTarget } from "./workspaceLinks.js";

export interface MessageTurnItemProps {
  message: ChatMessage;
  turnActivity?: TurnActivityRecord;
  turnUsage: TurnUsageRecord | null;
  repoName: string | null;
  copied: boolean;
  onCopy: (messageId: string, content: string) => void;
  onOpenExplorerFile?: (target: ExplorerFileTarget) => void;
}

/**
 * Renders a single committed user or assistant turn. Memoized so live SSE deltas
 * on the active streaming turn do not re-render historical Markdown turns.
 */
export const MessageTurnItem = memo(function MessageTurnItem({
  message,
  turnActivity,
  turnUsage,
  repoName,
  copied,
  onCopy,
  onOpenExplorerFile
}: MessageTurnItemProps) {
  if (message.role === "user") {
    return (
      <article className="ml-auto max-w-[88%] rounded-2xl border border-zinc-800 bg-[#1a1a1f] px-4 py-2.5 text-sm text-zinc-100">
        <p className="whitespace-pre-wrap break-words leading-relaxed">{message.content}</p>
      </article>
    );
  }

  return (
    <div data-turn-message-id={message.id} className="flex flex-col gap-2">
      {turnActivity &&
        (turnActivity.toolCalls.length > 0 || turnActivity.receipts.length > 0) && (
          <ActivityTimeline
            toolCalls={turnActivity.toolCalls}
            receipts={turnActivity.receipts}
            isLive={false}
            repoName={repoName}
            durationMs={turnUsage?.durationMs ?? null}
            onOpenExplorerFile={onOpenExplorerFile}
          />
        )}
      {turnActivity?.planSteps && turnActivity.planSteps.length > 0 && (
        <PlanStepsCard
          steps={turnActivity.planSteps}
          focusText={turnActivity.focusText}
          isLive={false}
        />
      )}
      {turnActivity?.thoughtText && (
        <ThoughtBlock thoughtText={turnActivity.thoughtText} isStreaming={false} />
      )}
      <article className="w-full py-1 text-sm text-zinc-200">
        <MarkdownContent
          content={message.content}
          isStreaming={false}
          activeRepoName={repoName}
          onOpenExplorerFile={onOpenExplorerFile}
        />
        <div className="mt-2 flex flex-wrap items-center gap-3 text-[11px] text-zinc-400">
          <button
            type="button"
            onClick={() => onCopy(message.id, message.content)}
            aria-label="Copy response"
            className="min-h-8 rounded-md px-2 py-0.5 text-[11px] text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-100 focus-visible:ring-2 focus-visible:ring-zinc-400"
          >
            {copied ? "Copied" : "Copy"}
          </button>
          {turnUsage && (
            <details className="inline-block">
              <summary className="cursor-pointer select-none font-mono text-zinc-400 tabular-nums transition hover:text-zinc-200">
                {turnUsage.totalTokens.toLocaleString()} tok · {turnUsage.durationMs}ms
                {turnUsage.stopReason ? ` · ${turnUsage.stopReason}` : ""}
              </summary>
              <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-1 font-mono text-[11px] text-zinc-400 tabular-nums">
                <span>In: {turnUsage.inputTokens.toLocaleString()}</span>
                <span>Cached: {turnUsage.cachedReadTokens.toLocaleString()}</span>
                <span>Thought: {turnUsage.thoughtTokens.toLocaleString()}</span>
                <span>Out: {turnUsage.outputTokens.toLocaleString()}</span>
              </div>
            </details>
          )}
        </div>
      </article>
    </div>
  );
});

export interface LiveTurnViewProps {
  liveActivity: TurnActivityRecord;
  streamingText: string;
  isSending: boolean;
  repoName: string | null;
  onOpenExplorerFile?: (target: ExplorerFileTarget) => void;
}

export function LiveTurnView({
  liveActivity,
  streamingText,
  isSending,
  repoName,
  onOpenExplorerFile
}: LiveTurnViewProps) {
  const hasPlanSteps = Boolean(liveActivity.planSteps && liveActivity.planSteps.length > 0);
  if (
    liveActivity.toolCalls.length === 0 &&
    liveActivity.receipts.length === 0 &&
    !hasPlanSteps &&
    !liveActivity.focusText &&
    !liveActivity.thoughtText &&
    !streamingText
  ) {
    return null;
  }

  return (
    <div data-live-turn="true" className="flex flex-col gap-2">
      <ActivityTimeline
        toolCalls={liveActivity.toolCalls}
        receipts={liveActivity.receipts}
        isLive={isSending}
        repoName={repoName}
        onOpenExplorerFile={onOpenExplorerFile}
      />
      {(hasPlanSteps || liveActivity.focusText) && (
        <PlanStepsCard
          steps={liveActivity.planSteps ?? []}
          focusText={liveActivity.focusText}
          isLive={isSending}
        />
      )}
      <ThoughtBlock thoughtText={liveActivity.thoughtText} isStreaming={isSending} />
      {streamingText && (
        <article
          aria-live="polite"
          className="w-full rounded-xl border border-zinc-800 bg-[#1a1a1f] px-3.5 py-3 text-sm text-zinc-100"
        >
          <div className="mb-1.5 flex items-center gap-2 text-[11px] font-medium uppercase tracking-wider text-zinc-400">
            <span className="h-1.5 w-1.5 rounded-full bg-zinc-300 motion-safe:animate-pulse" />
            Streaming
          </div>
          <MarkdownContent
            content={streamingText}
            isStreaming
            activeRepoName={repoName}
            onOpenExplorerFile={onOpenExplorerFile}
          />
        </article>
      )}
    </div>
  );
}
