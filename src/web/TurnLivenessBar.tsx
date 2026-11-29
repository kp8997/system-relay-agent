import { useEffect, useState } from "react";

export interface TurnLivenessState {
  /** Set while the agent has been quiet (no frames) since this time. */
  quietSince: string | null;
  /** Set when the turn is close to its total time limit, which ends at this time. */
  limitAt: string | null;
}

export interface TurnLivenessBarProps {
  liveness: TurnLivenessState;
  extending?: boolean;
  onKeepGoing: () => void;
}

function formatDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes === 0) {
    return `${seconds}s`;
  }
  return seconds === 0 ? `${minutes}m` : `${minutes}m ${seconds}s`;
}

/**
 * Live-turn status line above the composer:
 *  - "Still working · quiet for 1m 20s" while the agent sends nothing (e.g. writing a big file);
 *  - a near-limit warning with "Keep going (+30 min)" before the total turn limit.
 */
export function TurnLivenessBar({ liveness, extending = false, onKeepGoing }: TurnLivenessBarProps) {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, []);

  const quietMs = liveness.quietSince ? now - Date.parse(liveness.quietSince) : null;
  const remainingMs = liveness.limitAt ? Date.parse(liveness.limitAt) - now : null;

  if (quietMs === null && remainingMs === null) {
    return null;
  }

  return (
    <div className="flex flex-col gap-1.5" aria-live="polite">
      {quietMs !== null && (
        <div
          role="status"
          className="flex items-center gap-2 rounded-xl border border-zinc-800 bg-[#17171b] px-3 py-2 text-xs text-zinc-300"
        >
          <span
            aria-hidden="true"
            className="h-1.5 w-1.5 shrink-0 rounded-full bg-zinc-300 motion-safe:animate-pulse"
          />
          <span>
            Still working · quiet for <span className="tabular-nums">{formatDuration(quietMs)}</span>
          </span>
          <span className="hidden text-zinc-500 sm:inline">
            The agent may be writing a large file. Cancel any time.
          </span>
        </div>
      )}
      {remainingMs !== null && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/40 bg-amber-950/30 px-3 py-2 text-xs text-amber-100"
        >
          <span>
            This turn stops in{" "}
            <span className="font-semibold tabular-nums">{formatDuration(remainingMs)}</span> when it
            reaches its time limit.
          </span>
          <button
            type="button"
            disabled={extending}
            onClick={onKeepGoing}
            className="min-h-8 rounded-lg bg-amber-200 px-3 text-xs font-semibold text-zinc-950 transition hover:bg-amber-100 disabled:opacity-60"
          >
            {extending ? "Extending…" : "Keep going (+30 min)"}
          </button>
        </div>
      )}
    </div>
  );
}
