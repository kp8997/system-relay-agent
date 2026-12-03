import { type ReactNode, useEffect, useRef } from "react";
import { useEscapeLayer } from "./keyboardLayers.js";

export interface DrawerSheetProps {
  open: boolean;
  onClose: () => void;
  ariaLabel: string;
  maxWidthClass?: string;
  escapePriority?: number;
  children: ReactNode;
}

const FOCUSABLE_SELECTOR = [
  'a[href]:not([tabindex="-1"])',
  'button:not([disabled]):not([tabindex="-1"])',
  'input:not([disabled]):not([tabindex="-1"])',
  'select:not([disabled]):not([tabindex="-1"])',
  'textarea:not([disabled]):not([tabindex="-1"])',
  'summary:not([tabindex="-1"])',
  '[tabindex]:not([tabindex="-1"])'
].join(", ");

/**
 * Shared accessible responsive drawer/bottom-sheet frame with Escape dismissal,
 * backdrop click close, body scroll lock, focus trapping, and focus restoration.
 */
export function DrawerSheet({
  open,
  onClose,
  ariaLabel,
  maxWidthClass,
  escapePriority = 100,
  children
}: DrawerSheetProps) {
  const dialogRef = useRef<HTMLElement | null>(null);
  useEscapeLayer(open, onClose, escapePriority);

  useEffect(() => {
    if (!open) {
      return;
    }

    const previousFocus =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    dialogRef.current?.focus({ preventScroll: true });

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Tab") {
        return;
      }

      const dialogEl = dialogRef.current;
      if (!dialogEl) {
        return;
      }

      const focusable = Array.from(dialogEl.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
        (el) => el.offsetParent !== null || el === document.activeElement
      );

      if (focusable.length === 0) {
        event.preventDefault();
        dialogEl.focus({ preventScroll: true });
        return;
      }

      const first = focusable[0]!;
      const last = focusable[focusable.length - 1]!;
      const active = document.activeElement;

      if (event.shiftKey) {
        if (active === first || active === dialogEl || !dialogEl.contains(active)) {
          event.preventDefault();
          last.focus();
        }
      } else if (active === last || !dialogEl.contains(active)) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
      document.body.style.overflow = previousOverflow;
      if (previousFocus && previousFocus.isConnected) {
        previousFocus.focus();
      }
    };
  }, [open]);

  if (!open) {
    return null;
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/45 backdrop-blur-[1px] animate-[drawer-backdrop-in_180ms_ease-out] lg:items-stretch lg:justify-end"
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <section
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={ariaLabel}
        tabIndex={-1}
        className={`flex h-[90dvh] w-full flex-col gap-3 overflow-hidden rounded-t-2xl border border-zinc-800 bg-[#18181b] p-4 pb-[calc(1rem+env(safe-area-inset-bottom))] text-zinc-100 shadow-[-16px_0_40px_-12px_rgba(0,0,0,0.65)] outline-none animate-[drawer-slide-up_220ms_cubic-bezier(0.16,1,0.3,1)] lg:h-full lg:rounded-l-2xl lg:rounded-tr-none lg:p-5 lg:animate-[drawer-slide-right_220ms_cubic-bezier(0.16,1,0.3,1)] ${maxWidthClass ?? "lg:max-w-3xl"}`}
      >
        {children}
      </section>
    </div>
  );
}
