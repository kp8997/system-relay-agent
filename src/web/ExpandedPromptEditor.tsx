import { useEffect, useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { XIcon } from "./icons.js";
import { useEscapeLayer } from "./keyboardLayers.js";

interface ExpandedPromptEditorProps {
  value: string;
  placeholder: string;
  sendLabel: string;
  canSend: boolean;
  onChange: (next: string) => void;
  onSend: () => void;
  onClose: () => void;
}

const BACKDROP_COLOR = "#09090b"; // zinc-950

/**
 * Pins `panel` over the part of the screen the keyboard doesn't cover. iOS Safari scrolls the
 * layout viewport when the keyboard opens or the user drags (visualViewport.offsetTop > 0), which
 * drags `position: fixed` content along with it. The offset is written straight to the element in
 * an animation frame (no React re-render) so the panel keeps up with the scroll.
 */
function usePinToVisibleArea(panelRef: React.RefObject<HTMLDivElement | null>): void {
  useLayoutEffect(() => {
    const vv = window.visualViewport;
    const panel = panelRef.current;
    if (!vv || !panel) return;
    let frame = 0;
    const apply = () => {
      frame = 0;
      panel.style.transform = `translate3d(0, ${vv.offsetTop}px, 0)`;
      panel.style.height = `${vv.height}px`;
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(apply);
    };
    apply();
    vv.addEventListener("resize", schedule);
    vv.addEventListener("scroll", schedule);
    return () => {
      if (frame) cancelAnimationFrame(frame);
      vv.removeEventListener("resize", schedule);
      vv.removeEventListener("scroll", schedule);
    };
  }, [panelRef]);
}

/**
 * While the editor is open nothing behind it may move: page scrolling is switched off, touch drags
 * only scroll the textarea (and only while it has room to scroll), and the app root is inert so
 * the iOS form arrows can't hop to the composer behind. Returns a function that lifts the inert
 * flag early, so a close handler can move focus back to the composer.
 */
function useLockBackground(textareaRef: React.RefObject<HTMLTextAreaElement | null>): () => void {
  const releaseRef = useRef<() => void>(() => {});
  useEffect(() => {
    const html = document.documentElement;
    const body = document.body;
    const root = document.getElementById("root");
    const saved = {
      htmlOverflow: html.style.overflow,
      bodyOverflow: body.style.overflow,
      overscroll: html.style.overscrollBehavior
    };
    html.style.overflow = "hidden";
    body.style.overflow = "hidden";
    html.style.overscrollBehavior = "none";
    const wasInert = root?.hasAttribute("inert") ?? false;
    root?.setAttribute("inert", "");
    releaseRef.current = () => {
      if (root && !wasInert) root.removeAttribute("inert");
    };

    let lastY = 0;
    const onTouchStart = (e: TouchEvent) => {
      lastY = e.touches[0]?.clientY ?? 0;
    };
    const onTouchMove = (e: TouchEvent) => {
      const y = e.touches[0]?.clientY ?? lastY;
      const dy = y - lastY;
      lastY = y;
      const ta = textareaRef.current;
      if (ta && e.target instanceof Node && ta.contains(e.target)) {
        const canScrollUp = ta.scrollTop > 0;
        const canScrollDown = ta.scrollTop + ta.clientHeight < ta.scrollHeight - 1;
        if ((dy > 0 && canScrollUp) || (dy < 0 && canScrollDown)) return;
      }
      if (e.cancelable) e.preventDefault();
    };
    document.addEventListener("touchstart", onTouchStart, { passive: true });
    document.addEventListener("touchmove", onTouchMove, { passive: false });
    return () => {
      document.removeEventListener("touchstart", onTouchStart);
      document.removeEventListener("touchmove", onTouchMove);
      html.style.overflow = saved.htmlOverflow;
      body.style.overflow = saved.bodyOverflow;
      html.style.overscrollBehavior = saved.overscroll;
      releaseRef.current();
      releaseRef.current = () => {};
    };
  }, [textareaRef]);
  return () => releaseRef.current();
}

/**
 * Full-screen prompt editor for long text on phones and tablets. It edits the same draft as the
 * inline composer, so closing it (Done) just returns to the composer with the text intact.
 */
export function ExpandedPromptEditor({
  value,
  placeholder,
  sendLabel,
  canSend,
  onChange,
  onSend,
  onClose
}: ExpandedPromptEditorProps) {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  usePinToVisibleArea(panelRef);
  const releaseBackground = useLockBackground(textareaRef);
  const close = () => {
    releaseBackground();
    onClose();
  };
  const send = () => {
    releaseBackground();
    onSend();
  };
  useEscapeLayer(true, close, 110);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);

  const dialog = (
    // The backdrop's shadow paints far past the screen edges, so nothing behind can show through
    // even for the frame or two before the panel catches up with an iOS viewport scroll.
    <div
      className="fixed inset-0 z-[80] overflow-hidden bg-zinc-950"
      style={{ boxShadow: `0 0 0 100vmax ${BACKDROP_COLOR}` }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label="Edit prompt"
        className="absolute inset-x-0 top-0 flex h-full flex-col bg-zinc-950 pt-[env(safe-area-inset-top)] will-change-transform"
      >
        <div className="flex items-center justify-between gap-2 border-b border-zinc-800 px-3 py-2">
          <button
            type="button"
            aria-label="Close full-screen editor"
            onClick={close}
            className="flex min-h-11 min-w-11 cursor-pointer items-center justify-center rounded-lg border border-zinc-800 bg-zinc-900 text-zinc-300 transition hover:text-white focus-visible:ring-2 focus-visible:ring-sky-400"
          >
            <XIcon className="h-4 w-4" />
          </button>
          <span className="text-xs text-zinc-400">{value.length.toLocaleString()} characters</span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={close}
              className="min-h-11 cursor-pointer rounded-lg border border-zinc-800 bg-zinc-900 px-3 text-xs font-medium text-zinc-200 transition hover:text-white focus-visible:ring-2 focus-visible:ring-sky-400"
            >
              Done
            </button>
            <button
              type="button"
              disabled={!canSend}
              onClick={send}
              className="min-h-11 cursor-pointer rounded-lg bg-zinc-100 px-4 text-xs font-semibold text-zinc-950 transition hover:bg-white focus-visible:ring-2 focus-visible:ring-zinc-400 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {sendLabel}
            </button>
          </div>
        </div>
        <textarea
          ref={textareaRef}
          aria-label="Prompt (full screen)"
          value={value}
          placeholder={placeholder}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && canSend) {
              e.preventDefault();
              send();
            }
          }}
          className="min-h-0 w-full flex-1 resize-none overscroll-contain bg-transparent p-4 text-base leading-relaxed text-zinc-100 outline-none placeholder:text-zinc-400"
        />
      </div>
    </div>
  );
  return createPortal(dialog, document.body);
}
