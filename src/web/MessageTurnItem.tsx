import { lazy, memo, Suspense, useCallback, useState } from "react";
import type {
  ChatMessage,
  MessageAttachmentRecord,
  TurnActivityRecord,
  TurnUsageRecord
} from "../shared/chat.js";
import { ThoughtBlock } from "./InteractiveCards.js";
import { MarkdownContent } from "./MarkdownContent.js";
import type { ExplorerFileTarget } from "./workspaceLinks.js";

const LazyActivityTimeline = lazy(() =>
  import("./ActivityTimeline.js").then((mod) => ({ default: mod.ActivityTimeline }))
);
const LazyBackgroundTasksBar = lazy(() =>
  import("./BackgroundTasksBar.js").then((mod) => ({ default: mod.BackgroundTasksBar }))
);
const LazyPlanStepsCard = lazy(() =>
  import("./PlanStepsCard.js").then((mod) => ({ default: mod.PlanStepsCard }))
);
const LazyMediaLightbox = lazy(() =>
  import("./MediaLightbox.js").then((mod) => ({ default: mod.MediaLightbox }))
);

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
  const [lightboxAttachment, setLightboxAttachment] = useState<MessageAttachmentRecord | null>(
    null
  );

  const handleDownloadAttachment = useCallback((attachment: MessageAttachmentRecord) => {
    const link = document.createElement("a");
    link.href = attachment.url;
    link.download = attachment.filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
  }, []);

  if (message.role === "user") {
    const attachments = message.attachments ?? [];
    return (
      <>
        <article className="ml-auto flex max-w-[88%] flex-col gap-2 rounded-2xl border border-zinc-800 bg-[#1a1a1f] px-4 py-2.5 text-sm text-zinc-100">
          {attachments.length > 0 && (
            <div className="flex flex-wrap gap-2" aria-label="Attached images">
              {attachments.map((att) => (
                <button
                  key={att.id}
                  type="button"
                  aria-label={`Inspect image ${att.filename}`}
                  onClick={() => setLightboxAttachment(att)}
                  className="group relative overflow-hidden rounded-xl border border-zinc-700/80 bg-zinc-950 transition hover:border-sky-400/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 cursor-zoom-in"
                >
                  <img
                    src={att.url}
                    alt={att.filename}
                    loading="lazy"
                    className="h-24 w-24 object-cover transition duration-150 group-hover:scale-[1.03] sm:h-28 sm:w-28"
                  />
                </button>
              ))}
            </div>
          )}
          {message.content.trim().length > 0 && (
            <p className="whitespace-pre-wrap break-words leading-relaxed">{message.content}</p>
          )}
        </article>
        {lightboxAttachment && (
          <Suspense fallback={null}>
            <LazyMediaLightbox
              open
              onClose={() => setLightboxAttachment(null)}
              title={lightboxAttachment.filename}
              ariaLabel={`Image preview: ${lightboxAttachment.filename}`}
              media={{
                kind: "image",
                src: lightboxAttachment.url,
                alt: lightboxAttachment.filename
              }}
              onDownload={() => handleDownloadAttachment(lightboxAttachment)}
              downloadLabel="Download image"
            />
          </Suspense>
        )}
      </>
    );
  }

  return (
    <div data-turn-message-id={message.id} className="flex flex-col gap-2">
      {turnActivity &&
        (turnActivity.toolCalls.length > 0 || turnActivity.receipts.length > 0) && (
          <Suspense fallback={null}>
            <LazyActivityTimeline
              toolCalls={turnActivity.toolCalls}
              receipts={turnActivity.receipts}
              isLive={false}
              repoName={repoName}
              durationMs={turnUsage?.durationMs ?? null}
              onOpenExplorerFile={onOpenExplorerFile}
            />
          </Suspense>
        )}
      {turnActivity?.planSteps && turnActivity.planSteps.length > 0 && (
        <Suspense fallback={null}>
          <LazyPlanStepsCard
            steps={turnActivity.planSteps}
            focusText={turnActivity.focusText}
            isLive={false}
          />
        </Suspense>
      )}
      {turnActivity?.backgroundTasks && turnActivity.backgroundTasks.length > 0 && (
        <Suspense fallback={null}>
          <LazyBackgroundTasksBar tasks={turnActivity.backgroundTasks} isLive={false} />
        </Suspense>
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
  const hasBackgroundTasks = Boolean(
    liveActivity.backgroundTasks && liveActivity.backgroundTasks.length > 0
  );
  if (
    liveActivity.toolCalls.length === 0 &&
    liveActivity.receipts.length === 0 &&
    !hasPlanSteps &&
    !hasBackgroundTasks &&
    !liveActivity.focusText &&
    !liveActivity.thoughtText &&
    !streamingText
  ) {
    return null;
  }

  return (
    <div data-live-turn="true" className="flex flex-col gap-2">
      {(liveActivity.toolCalls.length > 0 || liveActivity.receipts.length > 0) && (
        <Suspense fallback={null}>
          <LazyActivityTimeline
            toolCalls={liveActivity.toolCalls}
            receipts={liveActivity.receipts}
            isLive={isSending}
            repoName={repoName}
            onOpenExplorerFile={onOpenExplorerFile}
          />
        </Suspense>
      )}
      {(hasPlanSteps || liveActivity.focusText) && (
        <Suspense fallback={null}>
          <LazyPlanStepsCard
            steps={liveActivity.planSteps ?? []}
            focusText={liveActivity.focusText}
            isLive={isSending}
          />
        </Suspense>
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
      {hasBackgroundTasks && (
        <Suspense fallback={null}>
          <LazyBackgroundTasksBar tasks={liveActivity.backgroundTasks} isLive={isSending} />
        </Suspense>
      )}
    </div>
  );
}
