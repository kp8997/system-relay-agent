import { useCallback, useEffect, useRef, useState } from "react";
import { ChatWorkspace } from "./ChatWorkspace";
import { fetchHealth, type HealthState } from "./healthClient";

const STATUS_BADGE: Record<HealthState["kind"], { label: string; className: string }> = {
  loading: {
    label: "Checking…",
    className: "border-zinc-700 bg-zinc-800/80 text-zinc-300"
  },
  connected: {
    label: "Connected",
    className: "border-emerald-500/40 bg-emerald-500/15 text-emerald-300"
  },
  degraded: {
    label: "Degraded",
    className: "border-rose-500/40 bg-rose-500/15 text-rose-300"
  },
  auth_error: {
    label: "Auth Required",
    className: "border-amber-500/40 bg-amber-500/15 text-amber-300"
  },
  unreachable: {
    label: "Unreachable",
    className: "border-rose-500/40 bg-rose-500/15 text-rose-300"
  }
};

interface StatusAlertProps {
  tone: "amber" | "rose";
  title: string;
  message: string;
  hint?: string;
  onRetry: () => void;
}

const ALERT_STYLES = {
  amber: {
    container: "border-amber-500/40 bg-amber-950/30 text-amber-100",
    title: "text-amber-200",
    message: "text-amber-100/90",
    hint: "text-amber-200/80",
    button: "bg-amber-500 hover:bg-amber-400"
  },
  rose: {
    container: "border-rose-500/40 bg-rose-950/30 text-rose-100",
    title: "text-rose-200",
    message: "text-rose-100/90",
    hint: "text-rose-200/80",
    button: "bg-rose-500 hover:bg-rose-400"
  }
} as const;

function StatusAlert({ tone, title, message, hint, onRetry }: StatusAlertProps) {
  const styles = ALERT_STYLES[tone];
  return (
    <section
      role="alert"
      className={`mx-auto mt-6 flex w-full max-w-xl flex-col gap-3 rounded-2xl border p-5 ${styles.container}`}
    >
      <div>
        <h2 className={`text-base font-semibold ${styles.title}`}>{title}</h2>
        <p className={`mt-1 text-sm ${styles.message}`}>{message}</p>
        {hint && <p className={`mt-2 text-xs ${styles.hint}`}>{hint}</p>}
      </div>
      <div>
        <button
          type="button"
          onClick={onRetry}
          className={`rounded-xl px-4 py-2 text-sm font-medium text-zinc-950 transition active:scale-[0.99] ${styles.button}`}
        >
          Retry
        </button>
      </div>
    </section>
  );
}

export function App() {
  const [state, setState] = useState<HealthState>({ kind: "loading" });
  const activeControllerRef = useRef<AbortController | null>(null);

  const loadHealth = useCallback(async () => {
    activeControllerRef.current?.abort();
    const controller = new AbortController();
    activeControllerRef.current = controller;
    setState({ kind: "loading" });

    const next = await fetchHealth(controller.signal);
    if (next && !controller.signal.aborted) {
      setState(next);
    }
  }, []);

  useEffect(() => {
    void loadHealth();
    return () => {
      activeControllerRef.current?.abort();
    };
  }, [loadHealth]);

  const badge = STATUS_BADGE[state.kind];

  return (
    <div className="flex min-h-dvh flex-col bg-[#141416] text-zinc-100">
      <header className="sticky top-0 z-20 border-b border-zinc-800/80 bg-[#141416]/95 px-4 py-2.5 backdrop-blur-md">
        <div className="mx-auto flex w-full max-w-7xl flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <h1 className="text-sm font-semibold tracking-tight text-zinc-100">
              System Relay Agent
            </h1>
            <span
              className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-[11px] font-medium ${badge.className}`}
            >
              {badge.label}
            </span>
          </div>

          {state.kind === "connected" && (
            <div className="flex flex-wrap items-center gap-2 text-xs text-zinc-400">
              <span className="hidden font-mono text-[11px] text-emerald-300/90 sm:inline">
                {state.data.database}
              </span>
              <span className="hidden text-zinc-700 sm:inline">·</span>
              <span className="rounded-md bg-zinc-900 px-2 py-0.5 font-mono text-[11px] text-zinc-300">
                {state.data.runtimeMode}
              </span>
              <span className="max-w-44 truncate font-mono text-[11px] text-zinc-400">
                {state.data.user}
              </span>
              <button
                type="button"
                onClick={() => void loadHealth()}
                className="min-h-8 rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1 text-[11px] font-medium text-zinc-300 transition hover:border-zinc-700 hover:bg-zinc-800 hover:text-zinc-100"
              >
                Refresh
              </button>
            </div>
          )}
        </div>
      </header>

      <main className="mx-auto flex w-full max-w-7xl flex-1 flex-col px-3 py-3 sm:px-5 sm:py-4">
        {state.kind === "loading" && (
          <section className="mx-auto mt-6 w-full max-w-xl rounded-2xl border border-zinc-800 bg-zinc-900/50 p-5 text-sm text-zinc-300">
            Checking Relay server and SQLite status…
          </section>
        )}

        {state.kind === "auth_error" && (
          <StatusAlert
            tone="amber"
            title="Authentication Failed"
            message={`HTTP ${state.status}: ${state.message}`}
            hint="Confirm Tailscale is active on your device and accessing this Relay through tailscale serve."
            onRetry={() => void loadHealth()}
          />
        )}

        {state.kind === "degraded" && (
          <StatusAlert
            tone="rose"
            title="Relay Database Degraded"
            message={`Relay responded, but SQLite status is ${state.data.database} (${state.data.runtimeMode}, ${state.data.user}).`}
            onRetry={() => void loadHealth()}
          />
        )}

        {state.kind === "unreachable" && (
          <StatusAlert
            tone="rose"
            title="Relay Server Unreachable"
            message={state.message}
            onRetry={() => void loadHealth()}
          />
        )}

        {state.kind === "connected" && <ChatWorkspace />}
      </main>
    </div>
  );
}
