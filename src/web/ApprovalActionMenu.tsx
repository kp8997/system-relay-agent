import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ApprovalDecision, ApprovalRecord } from "../shared/chat.js";
import { ChevronDownIcon } from "./icons.js";
import { approvalSessionOption } from "./InteractiveCards.js";
import { useEscapeLayer } from "./keyboardLayers.js";

export interface ApprovalActionMenuProps {
  approval: ApprovalRecord;
  busy?: boolean;
  hovered?: boolean;
  onResolve: (sessionId: string, approvalId: string, decision: ApprovalDecision) => void;
}

function formatResolvedPill(approval: ApprovalRecord): {
  label: string;
  className: string;
} {
  if (approval.status === "approved") {
    return {
      label: "Approved",
      className: "border-emerald-500/40 bg-emerald-500/10 text-emerald-300"
    };
  }
  if (approval.status === "approved_session") {
    return {
      label: "Always Approved",
      className: "border-emerald-500/40 bg-emerald-500/10 text-emerald-300"
    };
  }
  if (approval.status === "denied") {
    return {
      label: "Denied",
      className: "border-rose-500/40 bg-rose-500/10 text-rose-300"
    };
  }
  return {
    label: "Expired",
    className: "border-zinc-700 bg-zinc-800/70 text-zinc-400"
  };
}

const MENU_WIDTH = 224;
const MENU_GAP = 4;
const VIEWPORT_MARGIN = 8;
const MENU_FALLBACK_HEIGHT = 190;

/**
 * Place a fixed menu under the trigger (right-aligned), flipping above when the bottom edge of
 * the viewport would clip it, and clamping so it never leaves the screen.
 */
export function computeMenuPosition(
  trigger: { top: number; bottom: number; right: number },
  menuHeight: number,
  viewport: { width: number; height: number }
): { top: number; left: number } {
  const below = trigger.bottom + MENU_GAP;
  const fitsBelow = below + menuHeight <= viewport.height - VIEWPORT_MARGIN;
  const above = trigger.top - MENU_GAP - menuHeight;
  const top = fitsBelow || above < VIEWPORT_MARGIN ? below : above;
  const clampedTop = Math.max(
    VIEWPORT_MARGIN,
    Math.min(top, viewport.height - VIEWPORT_MARGIN - menuHeight)
  );
  const left = Math.max(
    VIEWPORT_MARGIN,
    Math.min(trigger.right - MENU_WIDTH, viewport.width - VIEWPORT_MARGIN - MENU_WIDTH)
  );
  return { top: clampedTop, left };
}

export function ApprovalActionMenu({
  approval,
  busy = false,
  hovered = false,
  onResolve
}: ApprovalActionMenuProps) {
  const [tapOpen, setTapOpen] = useState(false);
  const [focusWithin, setFocusWithin] = useState(false);
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [menuPos, setMenuPos] = useState<{ top: number; left: number } | null>(null);

  useEscapeLayer(tapOpen, () => setTapOpen(false), 250);

  useEffect(() => {
    if (!tapOpen) {
      return;
    }
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (
        wrapperRef.current &&
        !wrapperRef.current.contains(target) &&
        !menuRef.current?.contains(target)
      ) {
        setTapOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
    };
  }, [tapOpen]);

  const pending = approval.status === "pending";
  const menuOpen = pending && (hovered || tapOpen || focusWithin);

  const updateMenuPosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) {
      return;
    }
    const rect = trigger.getBoundingClientRect();
    const height = menuRef.current?.offsetHeight || MENU_FALLBACK_HEIGHT;
    setMenuPos(
      computeMenuPosition(rect, height, {
        width: window.innerWidth,
        height: window.innerHeight
      })
    );
  }, []);

  useLayoutEffect(() => {
    if (!menuOpen) {
      setMenuPos(null);
      return;
    }
    updateMenuPosition();
    window.addEventListener("resize", updateMenuPosition);
    window.addEventListener("scroll", updateMenuPosition, true);
    return () => {
      window.removeEventListener("resize", updateMenuPosition);
      window.removeEventListener("scroll", updateMenuPosition, true);
    };
  }, [menuOpen, updateMenuPosition]);

  if (approval.status !== "pending") {
    const resolved = formatResolvedPill(approval);
    return (
      <span
        className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[10px] font-medium ${resolved.className}`}
      >
        {resolved.label}
      </span>
    );
  }

  const allowSession = approvalSessionOption(approval).allowed;
  const chooseDecision = (decision: ApprovalDecision) => {
    setTapOpen(false);
    setFocusWithin(false);
    onResolve(approval.sessionId, approval.id, decision);
  };

  return (
    <div
      ref={wrapperRef}
      className="relative inline-flex flex-col items-end"
      onFocus={() => setFocusWithin(true)}
      onBlur={(e) => {
        const next = e.relatedTarget as Node | null;
        if (!e.currentTarget.contains(next) && !menuRef.current?.contains(next)) {
          setFocusWithin(false);
        }
      }}
    >
      <button
        ref={triggerRef}
        type="button"
        disabled={busy}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        aria-label={`Respond to approval: ${approval.title}`}
        onClick={(e) => {
          e.stopPropagation();
          setTapOpen((prev) => !prev);
        }}
        className="inline-flex min-h-8 items-center gap-1 rounded-lg border border-amber-500/50 bg-amber-500/15 px-2.5 py-1 text-[11px] font-medium text-amber-100 transition hover:bg-amber-500/25 focus-visible:ring-2 focus-visible:ring-amber-400 disabled:cursor-not-allowed disabled:opacity-50"
      >
        <span>{busy ? "Saving…" : "Respond"}</span>
        <ChevronDownIcon className="h-3 w-3" />
      </button>

      {menuOpen &&
        createPortal(
          <div
            ref={menuRef}
            role="menu"
            aria-label="Approval actions"
            onClick={(e) => e.stopPropagation()}
            style={{
              top: menuPos?.top ?? 0,
              left: menuPos?.left ?? 0,
              visibility: menuPos ? "visible" : "hidden"
            }}
            className="fixed z-[70] flex w-56 flex-col gap-0.5 rounded-xl border border-zinc-700 bg-[#18181c] p-1 shadow-2xl"
          >
            <button
              type="button"
              role="menuitem"
              disabled={busy}
              onClick={() => chooseDecision("approve")}
              className="flex min-h-9 w-full flex-col items-start rounded-lg px-2.5 py-1.5 text-left text-xs text-zinc-100 transition hover:bg-zinc-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 disabled:opacity-50"
            >
              <span className="font-medium text-emerald-300">Approve</span>
              <span className="text-[10px] text-zinc-400">Run this action once</span>
            </button>

            <button
              type="button"
              role="menuitem"
              disabled={busy || !allowSession}
              title={
                allowSession
                  ? "Allow for this session"
                  : "Tier 2 actions require explicit per-call approval"
              }
              onClick={() => {
                if (allowSession) {
                  chooseDecision("approve_session");
                }
              }}
              className="flex min-h-9 w-full flex-col items-start rounded-lg px-2.5 py-1.5 text-left text-xs text-zinc-100 transition hover:bg-zinc-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 disabled:cursor-not-allowed disabled:opacity-45"
            >
              <span className="font-medium text-sky-300">Always Approve</span>
              <span className="text-[10px] text-zinc-400">
                {allowSession
                  ? "Allow for this session"
                  : "Tier 2 actions require explicit per-call approval"}
              </span>
            </button>

            <button
              type="button"
              role="menuitem"
              disabled={busy}
              onClick={() => chooseDecision("deny")}
              className="flex min-h-9 w-full flex-col items-start rounded-lg px-2.5 py-1.5 text-left text-xs text-zinc-100 transition hover:bg-rose-950/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-400 disabled:opacity-50"
            >
              <span className="font-medium text-rose-300">Deny</span>
              <span className="text-[10px] text-zinc-400">Reject this tool request</span>
            </button>
          </div>,
          document.body
        )}
    </div>
  );
}
