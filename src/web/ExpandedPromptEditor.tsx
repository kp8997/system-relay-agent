import { type MutableRefObject, type ReactNode, useEffect, useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { XIcon } from "./icons.js";
import { extractPastedImageFiles } from "./imageMeta.js";
import { useEscapeLayer } from "./keyboardLayers.js";

interface ExpandedPromptEditorProps {
  value: string;
  placeholder: string;
  sendLabel: string;
  canSend: boolean;
  onChange: (next: string) => void;
  onSend: () => void;
  onClose: () => void;
  onPasteImages?: (files: readonly File[]) => void;
  /** Plan 46: receives the editor's textarea so dictation can insert at its caret. */
  textareaRef?: MutableRefObject<HTMLTextAreaElement | null>;
  /** Plan 46: the mic button, shown before Done. */
  voiceControl?: ReactNode;
  /** Plan 46: voice errors, shown above the text. */
  voiceNotice?: ReactNode;
}

const BACKDROP_COLOR = "#09090b"; // zinc-950
/** iOS starts its long-press text gestures (select, move caret) after roughly this long. */
const LONG_PRESS_MS = 350;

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
 * While the editor is open nothing behind it may move. The body is frozen with `position: fixed`
 * (iOS Safari ignores `overflow: hidden` for touch scrolling), touch drags only scroll the textarea
 * (and only while it has room to scroll), the textarea is kept a pixel off its ends so iOS never
 * hands leftover or momentum scroll to the page, and the app root is inert so
 * the iOS form arrows can't hop to the composer behind. Returns a function that lifts the inert
 * flag early, so a close handler can move focus back to the composer.
 */
function useLockBackground(textareaRef: React.RefObject<HTMLTextAreaElement | null>): () => void {
  const releaseRef = useRef<() => void>(() => {});
  useEffect(() => {
    const html = document.documentElement;
    const body = document.body;
    const root = document.getElementById("root");
    const scrollX = window.scrollX;
    const scrollY = window.scrollY;
    const saved = {
      htmlOverflow: html.style.overflow,
      overscroll: html.style.overscrollBehavior,
      body: body.getAttribute("style")
    };
    html.style.overflow = "hidden";
    html.style.overscrollBehavior = "none";
    Object.assign(body.style, {
      overflow: "hidden",
      position: "fixed",
      top: `${-scrollY}px`,
      left: `${-scrollX}px`,
      right: "0",
      width: "100%"
    });
    const wasInert = root?.hasAttribute("inert") ?? false;
    root?.setAttribute("inert", "");
    releaseRef.current = () => {
      if (root && !wasInert) root.removeAttribute("inert");
    };

    let lastY = 0;
    let startedAt = 0;
    let moved = false;
    // Drags iOS uses for editing text (moving selection handles, long-press to select or move the
    // caret) are touch drags on the textarea too, and must never be cancelled.
    let editingGesture = false;
    const onTouchStart = (e: TouchEvent) => {
      lastY = e.touches[0]?.clientY ?? 0;
      startedAt = e.timeStamp;
      moved = false;
      const ta = textareaRef.current;
      const inTextarea = !!ta && e.target instanceof Node && ta.contains(e.target);
      editingGesture = inTextarea && ta.selectionStart !== ta.selectionEnd;
      if (!ta || !inTextarea) return;
      // At either end iOS chains the drag (and its momentum) to the page; one pixel in, it can't.
      const max = ta.scrollHeight - ta.clientHeight;
      if (max <= 1) return;
      if (ta.scrollTop <= 0) ta.scrollTop = 1;
      else if (ta.scrollTop >= max) ta.scrollTop = max - 1;
    };
    const onTouchMove = (e: TouchEvent) => {
      const y = e.touches[0]?.clientY ?? lastY;
      const dy = y - lastY;
      lastY = y;
      const ta = textareaRef.current;
      if (ta && e.target instanceof Node && ta.contains(e.target)) {
        // A finger held still before moving is a long press: iOS is selecting or placing the caret.
        if (!moved && e.timeStamp - startedAt >= LONG_PRESS_MS) editingGesture = true;
        moved = true;
        if (editingGesture) return;
        const canScrollUp = ta.scrollTop > 0;
        const canScrollDown = ta.scrollTop < ta.scrollHeight - ta.clientHeight;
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
      html.style.overscrollBehavior = saved.overscroll;
      if (saved.body === null) body.removeAttribute("style");
      else body.setAttribute("style", saved.body);
      if (scrollX || scrollY) window.scrollTo(scrollX, scrollY);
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
  onClose,
  onPasteImages,
  textareaRef: externalTextareaRef,
  voiceControl,
  voiceNotice
}: ExpandedPromptEditorProps) {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  useEffect(() => {
    if (!externalTextareaRef) return;
    externalTextareaRef.current = textareaRef.current;
    return () => {
      externalTextareaRef.current = null;
    };
  }, [externalTextareaRef]);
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
    // Don't let Safari scroll the page to "reveal" the caret; the panel already sits in view.
    el.focus({ preventScroll: true });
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
            {voiceControl}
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
        {voiceNotice ? <div className="flex flex-col gap-2 px-3 pt-2 empty:hidden">{voiceNotice}</div> : null}
        <textarea
          ref={textareaRef}
          aria-label="Prompt (full screen)"
          value={value}
          placeholder={placeholder}
          onPaste={(e) => {
            if (!onPasteImages) {
              return;
            }
            const pastedFiles = extractPastedImageFiles(e.clipboardData);
            if (pastedFiles.length > 0) {
              e.preventDefault();
              onPasteImages(pastedFiles);
            }
          }}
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
