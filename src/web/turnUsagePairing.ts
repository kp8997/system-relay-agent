import type { ChatMessage, TurnUsageRecord } from "../shared/chat.js";

/**
 * Match each assistant reply to its turn usage. Usage linked to a message ID goes to that
 * message. Old usage rows without an ID go, in order, to the replies that have no linked usage;
 * cut-off replies never had usage, so they are skipped.
 */
export function pairTurnUsages(
  messages: readonly ChatMessage[],
  usages: readonly TurnUsageRecord[]
): Map<string, TurnUsageRecord> {
  const linked = new Map<string, TurnUsageRecord>();
  const unlinked: TurnUsageRecord[] = [];
  for (const usage of usages) {
    if (usage.messageId) {
      linked.set(usage.messageId, usage);
    } else {
      unlinked.push(usage);
    }
  }
  const paired = new Map<string, TurnUsageRecord>();
  let nextUnlinked = 0;
  for (const message of messages) {
    if (message.role !== "assistant") {
      continue;
    }
    const usage = linked.get(message.id);
    if (usage) {
      paired.set(message.id, usage);
    } else if (!message.interrupted && nextUnlinked < unlinked.length) {
      paired.set(message.id, unlinked[nextUnlinked++]!);
    }
  }
  return paired;
}
