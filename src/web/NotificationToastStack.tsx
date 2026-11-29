import { useEffect, useRef, useState } from "react";
import type { ApprovalDecision, NotificationRecord } from "../shared/chat.js";
import { ApprovalActionMenu } from "./ApprovalActionMenu.js";
import { XIcon } from "./icons.js";

export interface NotificationToastStackProps {
  toasts: NotificationRecord[];
  resolvingIds: Record<string, boolean>;
  onDismissToast: (notificationId: string) => void;
  onSelectSession: (sessionId: string, notificationId: string) => void;
  onResolveApproval: (
    sessionId: string,
    approvalId: string,
    decision: ApprovalDecision
  ) => void;
}

function ToastItem({
  item,
  busy,
  onDismissToast,
  onSelectSession,
  onResolveApproval
}: {
  item: NotificationRecord;
  busy: boolean;
  onDismissToast: (notificationId: string) => void;
  onSelectSession: (sessionId: string, notificationId: string) => void;
  onResolveApproval: (
    sessionId: string,
    approvalId: string,
    decision: ApprovalDecision
  ) => void;
}) {
  const [hovered, setHovered] = useState(false);
  const leaveTimerRef = useRef<number | null>(null);
  const isApproval = item.kind === "approval_required" && item.approval?.status === "pending";

  useEffect(() => {
    return () => {
      if (leaveTimerRef.current !== null) {
        window.clearTimeout(leaveTimerRef.current);
      }
    };
  }, []);

  return (
    <div
      role="status"
      data-toast-notification-id={item.id}
      onMouseEnter={() => {
        if (!isApproval) {
          return;
        }
        if (leaveTimerRef.current !== null) {
          window.clearTimeout(leaveTimerRef.current);
          leaveTimerRef.current = null;
        }
        setHovered(true);
      }}
      onMouseLeave={() => {
        if (!isApproval) {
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
      className={`pointer-events-auto flex w-80 max-w-[calc(100vw-2rem)] flex-col gap-1.5 rounded-xl border p-3 shadow-2xl backdrop-blur ${
        isApproval
          ? "border-amber-500/45 bg-[#18171c]/95"
          : item.kind === "turn_error"
            ? "border-rose-500/40 bg-[#18161a]/95"
            : "border-zinc-700/80 bg-[#16161b]/95"
      }`}
    >
      <div className="flex items-start justify-between gap-2">
        <button
          type="button"
          onClick={() => onSelectSession(item.sessionId, item.id)}
          className="min-w-0 flex-1 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
        >
          <div className="truncate text-[10px] font-semibold uppercase tracking-wide text-zinc-400">
            {item.sessionTitle}
          </div>
          <div className="truncate text-xs font-semibold text-zinc-100">{item.title}</div>
          {item.body && (
            <div className="mt-0.5 line-clamp-2 font-mono text-[11px] text-zinc-300">
              {item.body}
            </div>
          )}
        </button>
        <button
          type="button"
          aria-label={`Dismiss alert ${item.title}`}
          onClick={() => onDismissToast(item.id)}
          className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-100"
        >
          <XIcon className="h-3.5 w-3.5" />
        </button>
      </div>

      {isApproval && item.approval && (
        <div className="flex items-center justify-end pt-0.5">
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

export function NotificationToastStack({
  toasts,
  resolvingIds,
  onDismissToast,
  onSelectSession,
  onResolveApproval
}: NotificationToastStackProps) {
  if (toasts.length === 0) {
    return null;
  }

  return (
    <div
      aria-live="polite"
      className="pointer-events-none fixed right-[max(1rem,env(safe-area-inset-right))] bottom-[calc(5rem+env(safe-area-inset-bottom))] z-40 flex flex-col gap-2"
    >
      {toasts.slice(0, 2).map((item) => (
        <ToastItem
          key={item.id}
          item={item}
          busy={Boolean(item.approval && resolvingIds[item.approval.id])}
          onDismissToast={onDismissToast}
          onSelectSession={onSelectSession}
          onResolveApproval={onResolveApproval}
        />
      ))}
    </div>
  );
}
