import { useEffect, useRef, useState } from "react";
import type { VerificationKind } from "../shared/chat.js";
import { useEscapeLayer } from "./keyboardLayers.js";

export interface VerifyButtonProps {
  disabled?: boolean;
  onVerify: (kind: VerificationKind) => Promise<void>;
}

/**
 * Header control: run verification for the current session's repo as a background job
 * (typecheck, tests, screenshots; video only when asked). The report arrives in the chat.
 */
export function VerifyButton({ disabled = false, onVerify }: VerifyButtonProps) {
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);

  useEscapeLayer(open, () => setOpen(false), 210);

  useEffect(() => {
    if (!open) {
      return;
    }
    const handle = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", handle);
    return () => document.removeEventListener("mousedown", handle);
  }, [open]);

  useEffect(() => {
    if (!status) {
      return;
    }
    const timer = window.setTimeout(() => setStatus(null), 5_000);
    return () => window.clearTimeout(timer);
  }, [status]);

  const start = async (kind: VerificationKind) => {
    setOpen(false);
    try {
      await onVerify(kind);
      setStatus("Verification queued. The report will appear in this chat.");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Couldn't start verification");
    }
  };

  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        disabled={disabled}
        aria-haspopup="menu"
        aria-expanded={open}
        title="Typecheck, test and screenshot this repository in the background"
        onClick={() => setOpen((prev) => !prev)}
        className="min-h-11 rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1 text-xs font-medium text-zinc-300 transition hover:border-zinc-700 hover:text-zinc-100 focus-visible:ring-2 focus-visible:ring-sky-400 disabled:opacity-50 sm:min-h-8"
      >
        Verify
      </button>
      {open && (
        <div role="menu" aria-label="Verify" className="absolute left-0 top-full z-30 mt-1 flex w-60 flex-col rounded-xl border border-zinc-700 bg-zinc-900 p-1 text-xs shadow-xl sm:left-auto sm:right-0">
          <button type="button" role="menuitem" onClick={() => void start("screenshots")} className="flex min-h-10 flex-col items-start rounded-lg px-2.5 py-1.5 text-left hover:bg-zinc-800">
            <span className="font-medium text-zinc-100">Tests + screenshots</span>
            <span className="text-[11px] text-zinc-400">Typecheck, tests, then desktop and phone screenshots</span>
          </button>
          <button type="button" role="menuitem" onClick={() => void start("video")} className="flex min-h-10 flex-col items-start rounded-lg px-2.5 py-1.5 text-left hover:bg-zinc-800">
            <span className="font-medium text-zinc-100">… plus screen recording</span>
            <span className="text-[11px] text-zinc-400">Adds a video (up to 60 s, 720p); uses more CPU</span>
          </button>
        </div>
      )}
      {status && (
        <p role="status" className="absolute left-0 top-full z-30 mt-1 w-64 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-[11px] text-zinc-200 shadow-xl sm:left-auto sm:right-0">
          {status}
        </p>
      )}
    </div>
  );
}
