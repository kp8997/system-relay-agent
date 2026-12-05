import { lazy, memo, Suspense, useCallback, useState } from "react";
import type {
  ChatMessage,
  MessageAttachmentRecord,
  TurnActivityRecord,
  TurnInterruption,
  TurnUsageRecord
} from "../shared/chat.js";
import { IconButton } from "./IconButton.js";
import { BrainIcon, RotateCcwIcon, Undo2Icon } from "./icons.js";
import { ThoughtBlock } from "./InteractiveCards.js";
import { MarkdownContent } from "./MarkdownContent.js";
import { useImageGallery } from "./sessionImageGallery.js";
import type { ExplorerFileTarget } from "./workspaceLinks.js";

const INTERRUPTION_NOTES: Record<TurnInterruption, string> = {
  restart: "Stopped by a relay restart",
  cancelled: "Stopped by you",
  error: "Stopped by an error"
};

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

export function isAssistantErrorReply(
  message: ChatMessage,
  turnUsage: TurnUsageRecord | null
): boolean {
  // A cut-off reply is unfinished: offer Retry and Revert like a failed one.
  if (message.interrupted) {
    return true;
  }
  const trimmed = message.content.trim();
  if (
    trimmed.startsWith("\u26A0") ||
    trimmed.startsWith("⚠️") ||
    /^(Error:|ACP process failed|Turn error:)/i.test(trimmed)
  ) {
    return true;
  }
  const stopReason = turnUsage?.stopReason?.trim().toLowerCase();
  return stopReason === "error" || stopReason === "refusal" || stopReason === "cancelled";
}

export interface MessageTurnItemProps {
  message: ChatMessage;
  turnActivity?: TurnActivityRecord;
  turnUsage: TurnUsageRecord | null;
  repoName: string | null;
  copied: boolean;
  onCopy: (messageId: string, content: string) => void;
  onOpenExplorerFile?: (target: ExplorerFileTarget) => void;
  isLatestUserTurn?: boolean;
  isLatestAssistantTurn?: boolean;
  hasTurnError?: boolean;
  hasErrorAssistantReply?: boolean;
  hasFollowingAssistantReply?: boolean;
  laterMessageCount?: number;
  isSending?: boolean;
  isRetrying?: boolean;
  isReverting?: boolean;
  pairedUserMessageId?: string | null;
  onRetry?: (userMessageId: string) => void;
  onRevert?: (userMessageId: string) => void;
  onSaveToBrain?: (message: ChatMessage) => void;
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
  onOpenExplorerFile,
  isLatestUserTurn = false,
  isLatestAssistantTurn = false,
  hasTurnError = false,
  hasErrorAssistantReply = false,
  hasFollowingAssistantReply = false,
  laterMessageCount = 0,
  isSending = false,
  isRetrying = false,
  isReverting = false,
  pairedUserMessageId = null,
  onRetry,
  onRevert,
  onSaveToBrain
}: MessageTurnItemProps) {
  const gallery = useImageGallery();
  const [confirmingRevert, setConfirmingRevert] = useState(false);

  const handleDownloadAttachment = useCallback((attachment: Pick<MessageAttachmentRecord, "url" | "filename">) => {
    const link = document.createElement("a");
    link.href = attachment.url;
    link.download = attachment.filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
  }, []);

  if (message.role === "user") {
    const attachments = message.attachments ?? [];
    const showRetryOnUser = Boolean(
      isLatestUserTurn &&
        !isSending &&
        onRetry &&
        (hasTurnError || !hasFollowingAssistantReply || hasErrorAssistantReply)
    );
    const showRevertOnUser = Boolean(onRevert);
    const actionsVisibleByDefault = Boolean(
      confirmingRevert ||
        hasTurnError ||
        hasErrorAssistantReply ||
        (isLatestUserTurn && !hasFollowingAssistantReply)
    );

    return (
      <>
        <div data-user-turn="true" className="group flex scroll-mt-2 flex-col items-end gap-1.5">
          <article className="ml-auto flex max-w-[88%] flex-col gap-2 rounded-2xl border border-zinc-800 bg-[#1a1a1f] px-4 py-2.5 text-sm text-zinc-100">
            {attachments.length > 0 && (
              <div className="flex flex-wrap gap-2" aria-label="Attached images">
                {attachments.map((att) => (
                  <button
                    key={att.id}
                    type="button"
                    aria-label={`Inspect image ${att.filename}`}
                    data-gallery-src={att.url}
                    data-gallery-alt={att.filename}
                    onClick={(event) =>
                      gallery.open({ src: att.url, alt: att.filename }, event.currentTarget)
                    }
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

          {(showRetryOnUser || showRevertOnUser) && (
            <div className="flex max-w-[88%] flex-col items-end gap-1.5">
              {confirmingRevert && (
                <div className="flex flex-wrap items-center justify-end gap-2 rounded-xl border border-amber-500/40 bg-amber-950/30 px-3 py-1.5 text-[11px] text-amber-100">
                  <span>
                    Discard {laterMessageCount} later{" "}
                    {laterMessageCount === 1 ? "message" : "messages"} and revert to input? Git
                    edits remain untouched in Source Control.
                  </span>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      disabled={isSending || isReverting || isRetrying}
                      onClick={() => {
                        setConfirmingRevert(false);
                        onRevert?.(message.id);
                      }}
                      className="min-h-7 rounded-md bg-amber-500 px-2.5 py-0.5 text-[11px] font-semibold text-zinc-950 transition hover:bg-amber-400 disabled:opacity-50"
                    >
                      Revert
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmingRevert(false)}
                      className="min-h-7 rounded-md border border-zinc-700 px-2 py-0.5 text-[11px] text-zinc-200 transition hover:bg-zinc-800"
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              )}

              <div
                className={`flex items-center gap-1 transition-opacity ${
                  actionsVisibleByDefault
                    ? "opacity-100"
                    : "opacity-100 sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100"
                }`}
              >
                {showRetryOnUser && (
                  <IconButton
                    label="Retry message"
                    tooltip="Retry message"
                    size="sm"
                    disabled={isSending || isRetrying || isReverting}
                    onClick={() => onRetry?.(message.id)}
                  >
                    <RotateCcwIcon />
                  </IconButton>
                )}
                {showRevertOnUser && (
                  <IconButton
                    label="Revert message to input"
                    tooltip="Revert to input"
                    size="sm"
                    disabled={isSending || isRetrying || isReverting}
                    onClick={() => {
                      if (laterMessageCount > 0) {
                        setConfirmingRevert(true);
                      } else {
                        onRevert?.(message.id);
                      }
                    }}
                  >
                    <Undo2Icon />
                  </IconButton>
                )}
              </div>
            </div>
          )}
        </div>
        {gallery.current && (
          <Suspense fallback={null}>
            <LazyMediaLightbox
              open
              onClose={gallery.close}
              title={gallery.current.alt}
              ariaLabel={`Image preview: ${gallery.current.alt}`}
              media={{ kind: "image", src: gallery.current.src, alt: gallery.current.alt }}
              onDownload={() =>
                handleDownloadAttachment({ url: gallery.current!.src, filename: gallery.current!.alt })
              }
              downloadLabel="Download image"
              onPrev={gallery.prev}
              onNext={gallery.next}
              position={gallery.position}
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
        <ThoughtBlock
          thoughtText={turnActivity.thoughtText}
          isStreaming={false}
          durationMs={turnActivity.thoughtDurationMs}
        />
      )}
      <article className="w-full py-1 text-sm text-zinc-200">
        {message.content.trim().length > 0 && (
          <MarkdownContent
            content={message.content}
            isStreaming={false}
            activeRepoName={repoName}
            onOpenExplorerFile={onOpenExplorerFile}
          />
        )}
        {message.interrupted && (
          <p className="mt-2 text-[11px] font-medium text-amber-300/90">
            {INTERRUPTION_NOTES[message.interrupted]}
          </p>
        )}
        <div className="mt-2 flex flex-wrap items-center gap-3 text-[11px] text-zinc-400">
          <button
            type="button"
            onClick={() => onCopy(message.id, message.content)}
            aria-label="Copy response"
            className="min-h-8 rounded-md px-2 py-0.5 text-[11px] text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-100 focus-visible:ring-2 focus-visible:ring-zinc-400"
          >
            {copied ? "Copied" : "Copy"}
          </button>
          {onSaveToBrain && message.content.trim().length > 0 && (
            <button
              type="button"
              onClick={() => onSaveToBrain(message)}
              aria-label="Save response to Brain"
              className="inline-flex min-h-8 items-center gap-1 rounded-md px-2 py-0.5 text-[11px] text-zinc-400 transition hover:bg-zinc-800 hover:text-sky-200 focus-visible:ring-2 focus-visible:ring-sky-400"
            >
              <BrainIcon className="h-3 w-3" />
              <span>Save to Brain</span>
            </button>
          )}
          {isLatestAssistantTurn &&
            !isSending &&
            pairedUserMessageId &&
            (isAssistantErrorReply(message, turnUsage) ? (
              <>
                {onRetry && (
                  <button
                    type="button"
                    disabled={isRetrying || isReverting}
                    onClick={() => onRetry(pairedUserMessageId)}
                    aria-label="Retry message"
                    className="inline-flex min-h-8 items-center gap-1.5 rounded-md border border-amber-500/40 bg-amber-950/30 px-2.5 py-0.5 text-[11px] font-medium text-amber-200 transition hover:border-amber-400/70 hover:bg-amber-900/40 focus-visible:ring-2 focus-visible:ring-amber-400 disabled:opacity-50"
                  >
                    <RotateCcwIcon className="h-3.5 w-3.5" />
                    <span>{isRetrying ? "Retrying…" : "Retry"}</span>
                  </button>
                )}
                {onRevert && (
                  <button
                    type="button"
                    disabled={isRetrying || isReverting}
                    onClick={() => onRevert(pairedUserMessageId)}
                    aria-label="Revert to input"
                    className="inline-flex min-h-8 items-center gap-1 rounded-md border border-zinc-700/80 bg-zinc-900 px-2 py-0.5 text-[11px] font-medium text-zinc-300 transition hover:border-zinc-500 hover:text-zinc-100 focus-visible:ring-2 focus-visible:ring-zinc-400 disabled:opacity-50"
                  >
                    <Undo2Icon className="h-3.5 w-3.5" />
                    <span>Revert</span>
                  </button>
                )}
              </>
            ) : (
              onRetry && (
                <IconButton
                  label="Retry response"
                  tooltip="Retry response"
                  size="sm"
                  disabled={isRetrying || isReverting}
                  onClick={() => onRetry(pairedUserMessageId)}
                >
                  <RotateCcwIcon />
                </IconButton>
              )
            ))}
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
      <ThoughtBlock
        thoughtText={liveActivity.thoughtText}
        isStreaming={isSending}
        durationMs={liveActivity.thoughtDurationMs}
        segmentStartedAt={liveActivity.thoughtSegmentStartedAt}
      />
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
