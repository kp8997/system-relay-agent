import { useCallback, useEffect, useRef, useState } from "react";

/** Pixels below the top edge (after the safe area) that bring the hidden toolbars back. */
export const REVEAL_EDGE_PX = 6;
/** Extra distance below the toolbars the pointer may travel before they hide again. */
const HIDE_MARGIN_PX = 24;
/** How far a touch scroll has to travel down before revealed toolbars put themselves away. */
export const TOUCH_SCROLL_PX = 40;
/** How long the toolbars stay visible after read mode starts, so people see where they went. */
const INTRO_MS = 2200;

/**
 * Height of the top safe area (the iOS status bar in a standalone PWA with
 * `black-translucent`). Taps and pointer events there never reach the page.
 */
function measureSafeAreaTop(): number {
  if (typeof document === "undefined" || !document.body) {
    return 0;
  }
  const probe = document.createElement("div");
  probe.style.cssText =
    "position:fixed;top:0;left:0;visibility:hidden;pointer-events:none;padding-top:env(safe-area-inset-top,0px)";
  document.body.appendChild(probe);
  const height = probe.getBoundingClientRect().height;
  probe.remove();
  return Number.isFinite(height) ? height : 0;
}

/**
 * Browser-fullscreen style chrome: while `active`, toolbars are hidden and come back when
 * - a mouse or trackpad pointer reaches the top edge (below the safe area), or
 * - the reveal handle is tapped (`toggle`).
 * Scrolling never brings them back: reading back through a long chat on a phone would keep
 * covering the content. They hide again when the pointer moves away, a touch scroll moves down,
 * or a tap lands outside them.
 * Elements marked `data-chrome-overlay` define the area that keeps them open, and so does an open menu
 * inside them (`aria-expanded="true"`, except non-menu controls marked `data-chrome-no-pin`) or
 * keyboard focus (`:focus-visible`, not a mouse click).
 */
export function useAutoHideChrome(active: boolean) {
  const [revealed, setRevealed] = useState(false);
  const revealedRef = useRef(false);
  const introTimerRef = useRef<number | undefined>(undefined);

  const set = useCallback((next: boolean) => {
    revealedRef.current = next;
    setRevealed(next);
  }, []);

  const cancelIntro = useCallback(() => {
    window.clearTimeout(introTimerRef.current);
    introTimerRef.current = undefined;
  }, []);

  useEffect(() => {
    if (!active) {
      cancelIntro();
      set(false);
      return;
    }
    set(true);
    cancelIntro();
    introTimerRef.current = window.setTimeout(() => {
      introTimerRef.current = undefined;
      set(false);
    }, INTRO_MS);
    const revealEdge = measureSafeAreaTop() + REVEAL_EDGE_PX;
    let lastPointerType = "mouse";
    const scrollTops = new WeakMap<EventTarget, number>();

    const overlays = () => Array.from(document.querySelectorAll<HTMLElement>("[data-chrome-overlay]"));
    const keepOpen = (els: HTMLElement[]) =>
      els.some(
        (el) =>
          el.querySelector('[aria-expanded="true"]:not([data-chrome-no-pin])') ||
          el.querySelector(":focus-visible")
      );

    const onMove = (event: PointerEvent) => {
      lastPointerType = event.pointerType || "mouse";
      if (event.pointerType === "touch") {
        return;
      }
      if (event.clientY <= revealEdge) {
        cancelIntro();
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
      if (!keepOpen(els) && event.clientY > bottom + HIDE_MARGIN_PX) {
        cancelIntro();
        set(false);
      }
    };

    // Touch: a tap outside the revealed toolbars puts them away.
    const onDown = (event: PointerEvent) => {
      lastPointerType = event.pointerType || "mouse";
      if (event.pointerType !== "touch" || !revealedRef.current) {
        return;
      }
      const els = overlays();
      const target = event.target as Node | null;
      if (target && els.some((el) => el.contains(target))) {
        return;
      }
      // The reveal handle itself toggles; let its click handler decide.
      if (target instanceof Element && target.closest("[data-chrome-handle]")) {
        return;
      }
      if (!keepOpen(els)) {
        cancelIntro();
        set(false);
      }
    };

    // Touch: scrolling down puts revealed toolbars away (scrolling up does not bring them back).
    const onScroll = (event: Event) => {
      const el = event.target;
      if (!(el instanceof HTMLElement)) {
        return;
      }
      const top = el.scrollTop;
      const previous = scrollTops.get(el);
      if (previous === undefined) {
        scrollTops.set(el, top);
        return;
      }
      const delta = top - previous;
      if (Math.abs(delta) < TOUCH_SCROLL_PX) {
        return;
      }
      scrollTops.set(el, top);
      if (lastPointerType !== "touch") {
        return;
      }
      if (el.closest("[data-chrome-overlay]")) {
        return;
      }
      if (delta > 0 && revealedRef.current && !keepOpen(overlays())) {
        cancelIntro();
        set(false);
      }
    };

    document.addEventListener("pointermove", onMove);
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("scroll", onScroll, true);
    return () => {
      cancelIntro();
      document.removeEventListener("pointermove", onMove);
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("scroll", onScroll, true);
    };
  }, [active, cancelIntro, set]);

  const toggle = useCallback(() => {
    cancelIntro();
    set(!revealedRef.current);
  }, [cancelIntro, set]);

  const hide = useCallback(() => {
    cancelIntro();
    set(false);
  }, [cancelIntro, set]);

  return { revealed, toggle, hide };
}
