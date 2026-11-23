import { useCallback, useEffect, useRef, useState } from "react";
import { ChatWorkspace } from "./ChatWorkspace";
import { fetchHealth, type HealthState } from "./healthClient";

const STATUS_BADGE: Record<HealthState["kind"], { label: string; className: string }> = {
  loading: {
    label: "Checking…",
    className: "border-slate-700 bg-slate-800/80 text-slate-300"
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
      className={`flex flex-col gap-3 rounded-2xl border p-5 ${styles.container}`}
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
          className={`rounded-xl px-4 py-2 text-sm font-medium text-slate-950 transition active:scale-[0.99] ${styles.button}`}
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
    <div className="min-h-dvh bg-slate-950 text-slate-100 px-4 py-6 sm:px-6">
      <div className="mx-auto flex w-full max-w-2xl flex-col gap-5">
        <header className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-slate-800 bg-slate-900/80 px-4 py-3.5 shadow-sm">
          <div>
            <h1 className="text-lg font-semibold tracking-tight text-slate-50">
              System Relay Agent
            </h1>
            <p className="text-xs text-slate-400">Private Tailscale Workspace Control Surface</p>
          </div>
          <span
            className={`inline-flex items-center rounded-full border px-3 py-1 text-xs font-medium ${badge.className}`}
          >
            {badge.label}
          </span>
        </header>

        {state.kind === "loading" && (
          <section className="rounded-2xl border border-slate-800 bg-slate-900/50 p-5 text-sm text-slate-300">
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

        {state.kind === "connected" && (
          <>
            <section className="flex flex-col gap-4 rounded-2xl border border-slate-800 bg-slate-900/60 p-5">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-sm font-medium text-slate-200">Relay Readiness</h2>
                <button
                  type="button"
                  onClick={() => void loadHealth()}
                  className="rounded-xl border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 transition hover:bg-slate-700"
                >
                  Refresh
                </button>
              </div>
              <dl className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="rounded-xl border border-slate-800 bg-slate-950/60 p-3">
                  <dt className="text-xs text-slate-400">Relay Status</dt>
                  <dd className="mt-1 text-sm font-medium text-emerald-300">{state.data.status}</dd>
                </div>
                <div className="rounded-xl border border-slate-800 bg-slate-950/60 p-3">
                  <dt className="text-xs text-slate-400">SQLite Store</dt>
                  <dd className="mt-1 text-sm font-medium text-emerald-300">
                    {state.data.database}
                  </dd>
                </div>
                <div className="rounded-xl border border-slate-800 bg-slate-950/60 p-3">
                  <dt className="text-xs text-slate-400">Runtime Mode</dt>
                  <dd className="mt-1 font-mono text-sm text-slate-100">
                    {state.data.runtimeMode}
                  </dd>
                </div>
                <div className="rounded-xl border border-slate-800 bg-slate-950/60 p-3">
                  <dt className="text-xs text-slate-400">Tailscale Identity</dt>
                  <dd className="mt-1 truncate font-mono text-sm text-slate-100">
                    {state.data.user}
                  </dd>
                </div>
              </dl>
            </section>
            <ChatWorkspace />
          </>
        )}
      </div>
    </div>
  );
}
