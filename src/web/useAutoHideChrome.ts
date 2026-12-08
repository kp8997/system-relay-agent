import { useCallback, useEffect, useRef, useState } from "react";

/** Pixels from the top edge of the window that bring the hidden toolbars back. */
export const REVEAL_EDGE_PX = 6;
/** Extra distance below the toolbars the pointer may travel before they hide again. */
const HIDE_MARGIN_PX = 24;
/** How long the toolbars stay visible after read mode starts, so people see where they went. */
const INTRO_MS = 2200;

/**
 * Browser-fullscreen style chrome: while `active`, toolbars are hidden and slide back when the pointer
 * reaches the top edge, then hide again once it moves away. Elements marked `data-chrome-overlay` define
 * the area that keeps them open, and so does an open menu inside them (`aria-expanded="true"`) or keyboard focus (`:focus-visible`, not a mouse click).
 */
export function useAutoHideChrome(active: boolean) {
  const [revealed, setRevealed] = useState(false);
  const revealedRef = useRef(false);

  const set = useCallback((next: boolean) => {
    revealedRef.current = next;
    setRevealed(next);
  }, []);

  useEffect(() => {
    if (!active) {
      set(false);
      return;
    }
    set(true);
    const intro = window.setTimeout(() => set(false), INTRO_MS);

    const overlays = () => Array.from(document.querySelectorAll<HTMLElement>("[data-chrome-overlay]"));
    const onMove = (event: PointerEvent) => {
      if (event.pointerType === "touch") {
        return;
      }
      if (event.clientY <= REVEAL_EDGE_PX) {
        window.clearTimeout(intro);
        if (!revealedRef.current) {
          set(true);
        }
        return;
      }
      if (!revealedRef.current) {
        return;
      }
      const els = overlays();
      const bottom = els.reduce((max, el) => Math.max(max, el.getBoundingClientRect().bottom), 0);
      const menuOpen = els.some(
        (el) => el.querySelector('[aria-expanded="true"]') || el.querySelector(":focus-visible")
      );
      if (!menuOpen && event.clientY > bottom + HIDE_MARGIN_PX) {
        window.clearTimeout(intro);
        set(false);
      }
    };
    document.addEventListener("pointermove", onMove);
    return () => {
      window.clearTimeout(intro);
      document.removeEventListener("pointermove", onMove);
    };
  }, [active, set]);

  const toggle = useCallback(() => set(!revealedRef.current), [set]);
  return { revealed, toggle };
}
