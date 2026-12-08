import { useEffect, useRef, useState } from "react";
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

interface VisibleArea {
  top: number;
  height: number;
}

function readVisibleArea(): VisibleArea | null {
  const vv = typeof window !== "undefined" ? window.visualViewport : null;
  return vv ? { top: vv.offsetTop, height: vv.height } : null;
}

/**
 * The part of the page not covered by the on-screen keyboard. iOS Safari scrolls the layout
 * viewport up when the keyboard opens (visualViewport.offsetTop > 0), so a `position: fixed`
 * overlay pinned to top 0 slides off-screen; following offsetTop keeps it over what is visible.
 */
function useVisibleArea(): VisibleArea | null {
  const [area, setArea] = useState<VisibleArea | null>(readVisibleArea);
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const update = () =>
      setArea((prev) => {
        const next = { top: vv.offsetTop, height: vv.height };
        return prev && prev.top === next.top && prev.height === next.height ? prev : next;
      });
    update();
    vv.addEventListener("resize", update);
    vv.addEventListener("scroll", update);
    return () => {
      vv.removeEventListener("resize", update);
      vv.removeEventListener("scroll", update);
    };
  }, []);
  return area;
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
  const visibleArea = useVisibleArea();
  useEscapeLayer(true, onClose, 110);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);

  const dialog = (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Edit prompt"
      style={visibleArea ? { top: visibleArea.top, height: visibleArea.height } : undefined}
      className="fixed inset-x-0 top-0 z-[80] flex h-dvh flex-col bg-zinc-950 pt-[env(safe-area-inset-top)]"
    >
      <div className="flex items-center justify-between gap-2 border-b border-zinc-800 px-3 py-2">
        <button
          type="button"
          aria-label="Close full-screen editor"
          onClick={onClose}
          className="flex min-h-11 min-w-11 cursor-pointer items-center justify-center rounded-lg border border-zinc-800 bg-zinc-900 text-zinc-300 transition hover:text-white focus-visible:ring-2 focus-visible:ring-sky-400"
        >
          <XIcon className="h-4 w-4" />
        </button>
        <span className="text-xs text-zinc-400">{value.length.toLocaleString()} characters</span>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={onClose}
            className="min-h-11 cursor-pointer rounded-lg border border-zinc-800 bg-zinc-900 px-3 text-xs font-medium text-zinc-200 transition hover:text-white focus-visible:ring-2 focus-visible:ring-sky-400"
          >
            Done
          </button>
          <button
            type="button"
            disabled={!canSend}
            onClick={onSend}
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
            onSend();
          }
        }}
        className="min-h-0 w-full flex-1 resize-none bg-transparent p-4 text-base leading-relaxed text-zinc-100 outline-none placeholder:text-zinc-400"
      />
    </div>
  );
  return createPortal(dialog, document.body);
}
