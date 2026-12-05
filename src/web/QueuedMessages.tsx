import type { QueuedMessage } from "../shared/chat.js";
import { ClockIcon, TrashIcon, Undo2Icon } from "./icons.js";

export interface QueuedMessageListProps {
  items: QueuedMessage[];
  /** A turn is running: queued messages start by themselves when it finishes. */
  isTurnRunning: boolean;
  /** Id of the queued message with a request in flight. */
  busyId: string | null;
  onEdit: (item: QueuedMessage) => void;
  onDelete: (item: QueuedMessage) => void;
  onSendNow: (item: QueuedMessage) => void;
}

/**
 * Messages sent while the agent is busy. They sit in the conversation, visibly different from
 * sent messages (dashed outline, "Queued" badge), until the running turn ends and they start.
 */
export function QueuedMessageList({
  items,
  isTurnRunning,
  busyId,
  onEdit,
  onDelete,
  onSendNow
}: QueuedMessageListProps) {
  if (items.length === 0) {
    return null;
  }
  return (
    <section
      data-queued-messages="true"
      aria-label="Queued messages"
      className="flex flex-col items-end gap-2"
    >
      <p className="flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-wider text-amber-300/80">
        <ClockIcon className="h-3 w-3 shrink-0" />
        {isTurnRunning
          ? `${items.length} queued · starts when the agent finishes`
          : `${items.length} queued · paused`}
      </p>
      {items.map((item, index) => {
        const busy = busyId === item.id;
        return (
          <article
            key={item.id}
            data-queued-message-id={item.id}
            className="w-full max-w-[85%] rounded-xl border border-dashed border-amber-400/40 bg-amber-400/5 px-3.5 py-2.5 text-sm text-zinc-200 sm:max-w-[75%]"
          >
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <span className="rounded-full border border-amber-400/40 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-amber-200">
                Queued #{index + 1}
              </span>
              <div className="flex items-center gap-1">
                {!isTurnRunning && index === 0 && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => onSendNow(item)}
                    className="min-h-8 rounded-lg border border-zinc-700 px-2.5 text-xs font-medium text-zinc-100 transition hover:border-zinc-500 focus-visible:ring-2 focus-visible:ring-sky-400 disabled:opacity-50"
                  >
                    Send now
                  </button>
                )}
                <button
                  type="button"
                  aria-label="Edit queued message (move back to the composer)"
                  title="Move back to the composer"
                  disabled={busy}
                  onClick={() => onEdit(item)}
                  className="flex min-h-8 min-w-8 items-center justify-center gap-1 rounded-lg border border-zinc-700 px-2 text-xs text-zinc-200 transition hover:border-zinc-500 focus-visible:ring-2 focus-visible:ring-sky-400 disabled:opacity-50"
                >
                  <Undo2Icon className="h-3.5 w-3.5" />
                  <span className="hidden sm:inline">Edit</span>
                </button>
                <button
                  type="button"
                  aria-label="Delete queued message"
                  title="Delete"
                  disabled={busy}
                  onClick={() => onDelete(item)}
                  className="flex min-h-8 min-w-8 items-center justify-center rounded-lg border border-zinc-700 px-2 text-zinc-200 transition hover:border-rose-500/60 hover:text-rose-200 focus-visible:ring-2 focus-visible:ring-sky-400 disabled:opacity-50"
                >
                  <TrashIcon className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
            {item.attachments.length > 0 && (
              <div className="mb-1.5 flex flex-wrap gap-1.5">
                {item.attachments.map((att) => (
                  <img
                    key={att.id}
                    src={att.url}
                    alt={att.filename}
                    className="h-14 w-14 rounded-lg border border-zinc-700 object-cover"
                  />
                ))}
              </div>
            )}
            {item.content.trim() ? (
              <p className="whitespace-pre-wrap break-words">{item.content}</p>
            ) : (
              <p className="text-zinc-400">(image only)</p>
            )}
          </article>
        );
      })}
    </section>
  );
}
