import { useSyncExternalStore } from "react";
import { dismissFileSave, getFileSaveState, shareReadyFile, subscribeFileSave } from "./fileSave.js";
import { IconButton } from "./IconButton.js";
import { XIcon } from "./icons.js";
import { useEscapeLayer } from "./keyboardLayers.js";

/**
 * Status sheet for saving a file in an iOS home-screen app (see fileSave.ts). It shows while the
 * file is fetched and, if iOS wants a fresh tap before opening the share sheet, offers that tap.
 */
export function FileSaveSheet() {
  const state = useSyncExternalStore(subscribeFileSave, getFileSaveState, getFileSaveState);
  const open = state.status !== "idle";
  useEscapeLayer(open, dismissFileSave, 300);
  if (!open) {
    return null;
  }
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Save ${state.filename}`}
      className="fixed inset-0 z-[80] flex items-end justify-center bg-black/40 p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:items-center"
      onClick={dismissFileSave}
    >
      <div
        className="flex w-full max-w-sm flex-col gap-3 rounded-2xl border border-zinc-800 bg-zinc-900 p-4 shadow-2xl"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-start gap-2">
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-medium text-zinc-100" title={state.filename}>
              {state.filename}
            </p>
            <p role="status" className={`mt-0.5 text-xs ${state.status === "error" ? "text-rose-300" : "text-zinc-400"}`}>
              {state.status === "preparing"
                ? "Preparing file…"
                : state.status === "ready"
                  ? "Ready. Tap Save to open the share sheet."
                  : state.message}
            </p>
          </div>
          <IconButton label="Close" tooltip="Close" size="sm" onClick={dismissFileSave}>
            <XIcon className="h-4 w-4" />
          </IconButton>
        </div>
        {state.status === "ready" ? (
          <button
            type="button"
            onClick={() => void shareReadyFile()}
            className="min-h-11 rounded-xl bg-sky-500 px-4 text-sm font-medium text-zinc-950 hover:bg-sky-400 focus-visible:ring-2 focus-visible:ring-sky-300"
          >
            Save
          </button>
        ) : null}
      </div>
    </div>
  );
}
