import type {
  ApprovalRecord,
  NotificationRecord,
  NotificationStreamEvent,
  SessionEvent
} from "../shared/chat.js";
import type { RelayDatabase } from "./db.js";
import type { SessionEventBus } from "./eventBus.js";

const MAX_SNIPPET_CHARS = 180;

export type NotificationStreamListener = (event: NotificationStreamEvent) => void;

export interface NotificationHub {
  subscribe(listener: NotificationStreamListener): () => void;
  emitUpdated(notification: NotificationRecord): void;
  emitBulkUpdate(): void;
  dispose(): void;
}

function truncateSnippet(raw: string, maxChars = MAX_SNIPPET_CHARS): string {
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (!collapsed) {
    return "";
  }
  if (collapsed.length <= maxChars) {
    return collapsed;
  }
  return `${collapsed.slice(0, maxChars - 1)}…`;
}

function isSoftErrorText(content: string, stopReason?: string | null): boolean {
  const trimmed = content.trim();
  if (
    trimmed.startsWith("\u26A0") ||
    trimmed.startsWith("⚠️") ||
    /^(Error:|ACP process failed|Turn error:)/i.test(trimmed)
  ) {
    return true;
  }
  const normalizedStop = stopReason?.trim().toLowerCase();
  return normalizedStop === "error" || normalizedStop === "refusal" || normalizedStop === "cancelled";
}

function formatApprovalNotificationBody(approval: ApprovalRecord): string {
  const detail = approval.detail ?? {};
  const command = typeof detail.command === "string" ? detail.command.trim() : "";
  if (command) {
    return truncateSnippet(command);
  }
  const targetPaths = Array.isArray(detail.targetPaths)
    ? detail.targetPaths.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    : [];
  if (targetPaths.length > 0) {
    const shown = targetPaths.slice(0, 2).join(", ");
    return truncateSnippet(
      targetPaths.length > 2 ? `${shown} (+${targetPaths.length - 2} more)` : shown
    );
  }
  const pathStr = typeof detail.path === "string" ? detail.path.trim() : "";
  if (pathStr) {
    return truncateSnippet(pathStr);
  }
  return truncateSnippet(approval.toolName);
}

/**
 * Coordinates cross-session SQLite notifications and real-time SSE subscribers
 * by observing all session events published on the SessionEventBus.
 */
export function createNotificationHub({
  db,
  eventBus
}: {
  db: RelayDatabase;
  eventBus: SessionEventBus;
}): NotificationHub {
  const listeners = new Set<NotificationStreamListener>();

  const readCounts = (): { unreadCount: number; pendingApprovalCount: number } => {
    const list = db.listNotifications({ limit: 1 });
    return {
      unreadCount: list.unreadCount,
      pendingApprovalCount: list.pendingApprovalCount
    };
  };

  const broadcast = (event: NotificationStreamEvent) => {
    for (const listener of [...listeners]) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber errors from producer loop.
      }
    }
  };

  const handleSessionEvent = (event: SessionEvent) => {
    try {
      if (event.type === "approval_required") {
        const { approval } = event.payload;
        const created = db.upsertNotification({
          sessionId: event.sessionId,
          kind: "approval_required",
          approvalId: approval.id,
          title: approval.title || approval.toolName,
          body: formatApprovalNotificationBody(approval),
          createdAt: event.createdAt
        });
        if (created) {
          broadcast({
            type: "notification_created",
            notification: created,
            ...readCounts()
          });
        }
        return;
      }

      if (event.type === "approval_resolved") {
        const { approval } = event.payload;
        const updated = db.resolveApprovalNotification(
          approval.id,
          approval.resolvedAt ?? event.createdAt
        );
        if (updated) {
          broadcast({
            type: "notification_updated",
            notification: updated,
            ...readCounts()
          });
        }
        return;
      }

      if (event.type === "question_required") {
        const { question } = event.payload;
        const created = db.upsertNotification({
          sessionId: event.sessionId,
          kind: "question_required",
          questionId: question.id,
          title: "Clarification requested",
          body: truncateSnippet(question.prompt) || "Agent requested clarification.",
          createdAt: event.createdAt
        });
        if (created) {
          broadcast({
            type: "notification_created",
            notification: created,
            ...readCounts()
          });
        }
        return;
      }

      if (event.type === "question_answered") {
        const { question } = event.payload;
        const updated = db.resolveQuestionNotification(
          question.id,
          question.resolvedAt ?? event.createdAt
        );
        if (updated) {
          broadcast({
            type: "notification_updated",
            notification: updated,
            ...readCounts()
          });
        }
        return;
      }

      if (event.type === "turn_done") {
        const { message, usage } = event.payload;
        const isSoftError = isSoftErrorText(message.content, usage?.stopReason ?? null);
        const preview = truncateSnippet(message.content);
        // Plan 26: a turn can end with tool calls only. Say so, instead of "Response ready".
        const noReply = !preview;
        const created = db.upsertNotification({
          sessionId: event.sessionId,
          kind: "turn_done",
          title: isSoftError
            ? "Session finished with warning"
            : noReply
              ? "Session finished without a reply"
              : "Session result ready",
          body: preview || "The agent stopped without writing a reply. Open the session to see its steps.",
          turnSummary: {
            stopReason: usage?.stopReason ?? null,
            isSoftError,
            ...(usage?.durationMs !== undefined ? { durationMs: usage.durationMs } : {}),
            ...(preview ? { preview } : {})
          },
          createdAt: event.createdAt
        });
        if (created) {
          broadcast({
            type: "notification_created",
            notification: created,
            ...readCounts()
          });
        }
        return;
      }

      if (event.type === "turn_error") {
        const errorText = truncateSnippet(event.payload.error) || "Turn failed.";
        const created = db.upsertNotification({
          sessionId: event.sessionId,
          kind: "turn_error",
          title: "Session turn failed",
          body: errorText,
          createdAt: event.createdAt
        });
        if (created) {
          broadcast({
            type: "notification_created",
            notification: created,
            ...readCounts()
          });
        }
        return;
      }

      if (event.type === "turn_cancelled" || event.type === "session_reverted") {
        const updatedRows = db.resolveSessionPendingNotifications(
          event.sessionId,
          event.createdAt
        );
        if (updatedRows.length > 0) {
          const counts = readCounts();
          for (const updated of updatedRows) {
            broadcast({
              type: "notification_updated",
              notification: updated,
              ...counts
            });
          }
        }
      }
    } catch {
      // Database may already be closed during teardown.
    }
  };

  const unsubscribeEventBus = eventBus.subscribeAll(handleSessionEvent);

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    emitUpdated(notification) {
      try {
        broadcast({
          type: "notification_updated",
          notification,
          ...readCounts()
        });
      } catch {
        // Ignore if database already closed.
      }
    },
    emitBulkUpdate() {
      try {
        broadcast({
          type: "notifications_bulk_updated",
          ...readCounts()
        });
      } catch {
        // Ignore if database already closed.
      }
    },
    dispose() {
      unsubscribeEventBus();
      listeners.clear();
    }
  };
}
