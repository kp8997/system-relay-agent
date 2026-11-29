import { useEffect, useMemo, useRef, useState } from "react";
import type { ApprovalDecision, NotificationRecord } from "../shared/chat.js";
import { ApprovalActionMenu } from "./ApprovalActionMenu.js";
import { CheckCircleIcon, XIcon } from "./icons.js";
import { useEscapeLayer } from "./keyboardLayers.js";
import { PushSettings } from "./PushSettings.js";
import { formatFullTimestamp, formatRelativeTimeShort } from "./relativeTime.js";

type NotificationFilter = "all" | "approvals" | "results";

export interface NotificationCenterProps {
  open: boolean;
  notifications: NotificationRecord[];
  unreadCount: number;
  pendingApprovalCount: number;
  resolvingIds: Record<string, boolean>;
  browserAlertsEnabled: boolean;
  triggerRef?: { readonly current: HTMLElement | null };
  onClose: () => void;
  onSelectSession: (sessionId: string) => void;
  onMarkRead: (notificationId: string) => void;
  onMarkAllRead: () => void;
  onDismiss: (notificationId: string) => void;
  onClearResolved: () => void;
  onResolveApproval: (
    sessionId: string,
    approvalId: string,
    decision: ApprovalDecision
  ) => void;
  onToggleBrowserAlerts: () => void;
}

function NotificationStatusBadge({ item }: { item: NotificationRecord }) {
  if (item.kind === "approval_required") {
    const isPending = item.approval?.status === "pending";
    const tier = item.approval?.tier ?? 1;
    return (
      <span
        className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium ${
          isPending
            ? tier >= 2
              ? "border-rose-500/40 bg-rose-500/15 text-rose-200"
              : "border-amber-500/40 bg-amber-500/15 text-amber-200"
            : "border-zinc-700 bg-zinc-800/80 text-zinc-300"
        }`}
      >
        {isPending && (
          <span className="h-1.5 w-1.5 rounded-full bg-amber-400 motion-safe:animate-pulse" />
        )}
        <span>Tier {tier} Approval</span>
      </span>
    );
  }
  if (item.kind === "question_required") {
    return (
      <span className="inline-flex items-center gap-1 rounded-full border border-sky-500/40 bg-sky-500/15 px-2 py-0.5 text-[10px] font-medium text-sky-200">
        Question
      </span>
    );
  }
  if (item.kind === "turn_error") {
    return (
      <span className="inline-flex items-center gap-1 rounded-full border border-rose-500/40 bg-rose-500/15 px-2 py-0.5 text-[10px] font-medium text-rose-200">
        Turn Error
      </span>
    );
  }
  if (item.turnSummary?.isSoftError) {
    return (
      <span className="inline-flex items-center gap-1 rounded-full border border-amber-500/40 bg-amber-500/15 px-2 py-0.5 text-[10px] font-medium text-amber-200">
        Warning Result
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/40 bg-emerald-500/15 px-2 py-0.5 text-[10px] font-medium text-emerald-200">
      <CheckCircleIcon className="h-3 w-3" />
      <span>Result Ready</span>
    </span>
  );
}

function NotificationCard({
  item,
  busy,
  onSelectSession,
  onMarkRead,
  onDismiss,
  onResolveApproval,
  onClose
}: {
  item: NotificationRecord;
  busy: boolean;
  onSelectSession: (sessionId: string) => void;
  onMarkRead: (notificationId: string) => void;
  onDismiss: (notificationId: string) => void;
  onResolveApproval: (
    sessionId: string,
    approvalId: string,
    decision: ApprovalDecision
  ) => void;
  onClose: () => void;
}) {
  const [hovered, setHovered] = useState(false);
  const leaveTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (leaveTimerRef.current !== null) {
        window.clearTimeout(leaveTimerRef.current);
      }
    };
  }, []);

  const isUnread = item.status === "unread";
  const isPendingApproval =
    item.kind === "approval_required" && item.approval?.status === "pending";
  const isPendingQuestion =
    item.kind === "question_required" && item.question?.status === "pending";
  const canDismiss = !isPendingApproval && !isPendingQuestion;
  const relTime = formatRelativeTimeShort(item.createdAt);

  return (
    <div
      data-notification-id={item.id}
      onMouseEnter={() => {
        if (!isPendingApproval) {
          return;
        }
        if (leaveTimerRef.current !== null) {
          window.clearTimeout(leaveTimerRef.current);
          leaveTimerRef.current = null;
        }
        setHovered(true);
      }}
      onMouseLeave={() => {
        if (!isPendingApproval) {
          return;
        }
        if (leaveTimerRef.current !== null) {
          window.clearTimeout(leaveTimerRef.current);
        }
        leaveTimerRef.current = window.setTimeout(() => {
          setHovered(false);
          leaveTimerRef.current = null;
        }, 150);
      }}
      className={`rounded-xl border p-2.5 transition ${
        isUnread
          ? "border-sky-500/35 bg-zinc-900/95"
          : "border-zinc-800/90 bg-zinc-950/80 opacity-90"
      }`}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <NotificationStatusBadge item={item} />
          {item.approval?.toolName && (
            <span className="rounded bg-zinc-900 px-1.5 py-0.5 font-mono text-[10px] text-zinc-300">
              {item.approval.toolName}
            </span>
          )}
          {isUnread && (
            <span aria-label="Unread notification" className="h-1.5 w-1.5 rounded-full bg-sky-400" />
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {relTime && (
            <time
              dateTime={item.createdAt}
              title={formatFullTimestamp(item.createdAt)}
              className="font-mono text-[10px] tabular-nums text-zinc-400"
            >
              {relTime}
            </time>
          )}
          {canDismiss && (
            <button
              type="button"
              aria-label={`Dismiss notification ${item.title}`}
              onClick={() => onDismiss(item.id)}
              className="flex h-6 w-6 items-center justify-center rounded-md text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-100"
            >
              <XIcon className="h-3 w-3" />
            </button>
          )}
        </div>
      </div>

      <button
        type="button"
        onClick={() => {
          if (isUnread) {
            onMarkRead(item.id);
          }
          onSelectSession(item.sessionId);
          onClose();
        }}
        className="mt-1.5 flex w-full flex-col gap-0.5 rounded-lg text-left transition hover:opacity-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
      >
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-semibold text-zinc-100">{item.title}</span>
          <span className="max-w-[10rem] truncate text-[10px] text-zinc-400">
            {item.sessionTitle}
          </span>
        </div>
        {item.body && (
          <p className="line-clamp-2 break-words font-mono text-[11px] leading-snug text-zinc-300">
            {item.body}
          </p>
        )}
      </button>

      {item.kind === "approval_required" && item.approval && (
        <div className="mt-2 flex items-center justify-between gap-2">
          <span className="truncate font-mono text-[10px] text-zinc-400">
            {item.repoName ?? "read-only"} · Hover or tap Respond
          </span>
          <ApprovalActionMenu
            approval={item.approval}
            busy={busy}
            hovered={hovered}
            onResolve={(sessionId, approvalId, decision) => {
              if (leaveTimerRef.current !== null) {
                window.clearTimeout(leaveTimerRef.current);
                leaveTimerRef.current = null;
              }
              setHovered(false);
              onResolveApproval(sessionId, approvalId, decision);
            }}
          />
        </div>
      )}
    </div>
  );
}

/**
 * Cross-session Notification Center popover displaying pending approvals with inline
 * hover/tap Approve / Always Approve / Deny menus and finished turn results.
 */
export function NotificationCenter({
  open,
  notifications,
  unreadCount,
  pendingApprovalCount,
  resolvingIds,
  browserAlertsEnabled,
  triggerRef,
  onClose,
  onSelectSession,
  onMarkRead,
  onMarkAllRead,
  onDismiss,
  onClearResolved,
  onResolveApproval,
  onToggleBrowserAlerts
}: NotificationCenterProps) {
  const [filter, setFilter] = useState<NotificationFilter>("all");
  const [pushSettingsOpen, setPushSettingsOpen] = useState(false);
  const panelRef = useRef<HTMLDivElement | null>(null);

  useEscapeLayer(open, onClose, 200);

  useEffect(() => {
    if (!open) {
      return;
    }
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) {
        return;
      }
      if (panelRef.current?.contains(target) || triggerRef?.current?.contains(target)) {
        return;
      }
      onClose();
    };
    document.addEventListener("pointerdown", handlePointerDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
    };
  }, [open, onClose, triggerRef]);

  const filtered = useMemo(() => {
    if (filter === "approvals") {
      return notifications.filter(
        (item) => item.kind === "approval_required" || item.kind === "question_required"
      );
    }
    if (filter === "results") {
      return notifications.filter(
        (item) => item.kind === "turn_done" || item.kind === "turn_error"
      );
    }
    return notifications;
  }, [filter, notifications]);

  if (!open) {
    return null;
  }

  const browserSupported = typeof Notification !== "undefined";

  return (
    <div
      ref={panelRef}
      role="dialog"
      aria-label="Notification Center"
      className="fixed inset-x-3 top-[calc(3.5rem+env(safe-area-inset-top))] z-50 flex max-h-[min(36rem,calc(100dvh-5rem-env(safe-area-inset-top)-env(safe-area-inset-bottom)))] flex-col rounded-2xl border border-zinc-700/80 bg-[#141418]/98 shadow-2xl backdrop-blur sm:inset-x-auto sm:right-4 sm:w-[26rem]"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 px-3.5 py-2.5">
        <div className="flex items-center gap-2">
          <h2 className="text-sm font-semibold text-zinc-100">Notifications</h2>
          {pendingApprovalCount > 0 && (
            <span className="rounded-full bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-amber-200 tabular-nums">
              {pendingApprovalCount} pending
            </span>
          )}
          {unreadCount > 0 && (
            <span className="rounded-full bg-sky-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-sky-200 tabular-nums">
              {unreadCount} unread
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5 text-[11px]">
          <button
            type="button"
            disabled={unreadCount === 0}
            onClick={onMarkAllRead}
            className="min-h-7 rounded-md px-2 py-0.5 text-zinc-300 transition hover:bg-zinc-800 hover:text-zinc-100 disabled:cursor-not-allowed disabled:opacity-40"
          >
            Mark all read
          </button>
          <button
            type="button"
            disabled={notifications.length === 0}
            onClick={onClearResolved}
            className="min-h-7 rounded-md px-2 py-0.5 text-zinc-300 transition hover:bg-zinc-800 hover:text-zinc-100 disabled:cursor-not-allowed disabled:opacity-40"
          >
            Clear
          </button>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800/80 px-3.5 py-2 text-[11px]">
        <div className="flex items-center gap-1" role="tablist" aria-label="Filter notifications">
          {(
            [
              { id: "all", label: "All" },
              { id: "approvals", label: "Approvals" },
              { id: "results", label: "Results" }
            ] as const
          ).map((tab) => {
            const active = filter === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setFilter(tab.id)}
                className={`min-h-7 rounded-lg px-2.5 py-1 font-medium transition ${
                  active
                    ? "bg-zinc-800 text-zinc-100"
                    : "text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200"
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>

        <div className="flex items-center gap-1.5">
        <button
          type="button"
          aria-expanded={pushSettingsOpen}
          onClick={() => setPushSettingsOpen((prev) => !prev)}
          className={`min-h-7 rounded-lg border px-2 py-0.5 text-[10px] font-medium transition ${
            pushSettingsOpen
              ? "border-sky-500/50 bg-sky-500/15 text-sky-200"
              : "border-zinc-800 bg-zinc-900 text-zinc-400 hover:text-zinc-200"
          }`}
        >
          Push notifications
        </button>
        {browserSupported && (
          <button
            type="button"
            aria-pressed={browserAlertsEnabled}
            onClick={onToggleBrowserAlerts}
            className={`min-h-7 rounded-lg border px-2 py-0.5 text-[10px] font-medium transition ${
              browserAlertsEnabled
                ? "border-sky-500/50 bg-sky-500/15 text-sky-200"
                : "border-zinc-800 bg-zinc-900 text-zinc-400 hover:text-zinc-200"
            }`}
          >
            {browserAlertsEnabled ? "Browser alerts: On" : "Browser alerts"}
          </button>
        )}
        </div>
      </div>

      {pushSettingsOpen && (
        <div className="border-b border-zinc-800/80 px-3 py-2.5">
          <PushSettings />
        </div>
      )}

      <div className="flex flex-1 flex-col gap-2 overflow-y-auto p-3">
        {filtered.length === 0 ? (
          <div className="py-8 text-center text-xs text-zinc-400">
            No notifications in this view.
          </div>
        ) : (
          filtered.map((item) => (
            <NotificationCard
              key={item.id}
              item={item}
              busy={Boolean(item.approval && resolvingIds[item.approval.id])}
              onSelectSession={onSelectSession}
              onMarkRead={onMarkRead}
              onDismiss={onDismiss}
              onResolveApproval={onResolveApproval}
              onClose={onClose}
            />
          ))
        )}
      </div>
    </div>
  );
}
