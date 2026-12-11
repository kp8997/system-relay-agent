import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { useAutoHideChrome } from "./useAutoHideChrome";
import { ChatWorkspace, type SessionStreamIndicator } from "./ChatWorkspace";
import { FileSaveSheet } from "./FileSaveSheet";
import { fetchHealth, type HealthState } from "./healthClient";
import { IconButton } from "./IconButton";
import { ChevronDownIcon, RefreshCwIcon } from "./icons";
import { MonitorView } from "./MonitorView";

// The guide bundles the architecture docs, so it only downloads when the tab is opened.
const LazyGuideView = lazy(async () => {
  const mod = await import("./GuideView");
  return { default: mod.GuideView };
});

/** Top-level areas of the app. "agent" is everything chat/task related; more can join later. */
export type AppTab = "agent" | "monitor" | "guide";

const APP_TABS: ReadonlyArray<{ id: AppTab; label: string }> = [
  { id: "agent", label: "Agent" },
  { id: "monitor", label: "Monitor" },
  { id: "guide", label: "Guide" }
];

const APP_TAB_STORAGE_KEY = "relay.appTab";

function readStoredTab(): AppTab {
  try {
    const stored = window.localStorage.getItem(APP_TAB_STORAGE_KEY);
    return APP_TABS.some((tab) => tab.id === stored) ? (stored as AppTab) : "agent";
  } catch {
    return "agent";
  }
}

function AppTabs({ value, onChange }: { value: AppTab; onChange: (tab: AppTab) => void }) {
  return (
    <nav
      aria-label="App sections"
      className="flex shrink-0 items-center gap-0.5 rounded-lg border border-zinc-800 bg-zinc-950/60 p-0.5 sm:gap-1"
    >
      {APP_TABS.map((tab) => {
        const selected = tab.id === value;
        return (
          <button
            key={tab.id}
            type="button"
            aria-current={selected ? "page" : undefined}
            onClick={() => onChange(tab.id)}
            className={`min-h-8 whitespace-nowrap rounded-md px-2 text-xs font-medium focus-visible:ring-2 focus-visible:ring-sky-400 sm:min-h-7 sm:px-3 ${
              selected ? "bg-zinc-800 text-zinc-100" : "text-zinc-400 hover:text-zinc-200"
            }`}
          >
            {tab.label}
          </button>
        );
      })}
    </nav>
  );
}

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
          className={`min-h-11 rounded-xl px-4 py-2 text-sm font-medium text-zinc-950 transition focus-visible:ring-2 focus-visible:ring-sky-400 motion-safe:active:scale-[0.99] ${styles.button}`}
        >
          Retry
        </button>
      </div>
    </section>
  );
}

export function App() {
  const [state, setState] = useState<HealthState>({ kind: "loading" });
  const [streamIndicator, setStreamIndicator] = useState<SessionStreamIndicator>({
    status: "idle",
    afterEventId: null
  });
  const [tab, setTab] = useState<AppTab>(readStoredTab);
  const [readMode, setReadMode] = useState(false);
  // Pinned keeps the toolbars in the layout (Chrome's "always show toolbar"); otherwise they auto-hide.
  const [toolbarPinned, setToolbarPinned] = useState(false);
  const handleReadModeChange = useCallback((next: boolean) => {
    setReadMode(next);
    setToolbarPinned(false);
  }, []);
  const handleTogglePinned = useCallback(() => setToolbarPinned((prev) => !prev), []);
  const headerRef = useRef<HTMLElement | null>(null);
  const selectTab = useCallback((next: AppTab) => {
    setTab(next);
    try {
      window.localStorage.setItem(APP_TAB_STORAGE_KEY, next);
    } catch {
      // Private mode: the tab just won't be remembered.
    }
  }, []);
  const activeControllerRef = useRef<AbortController | null>(null);

  const loadHealth = useCallback(async () => {
    activeControllerRef.current?.abort();
    const controller = new AbortController();
    activeControllerRef.current = controller;
    setState({ kind: "loading" });
    setStreamIndicator({ status: "idle", afterEventId: null });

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
  // Read mode (from the chat) tucks the header away; the chat offers a button to bring it back.
  const readModeActive = tab === "agent" && readMode;
  const autoHide = readModeActive && !toolbarPinned;
  const { revealed: chromeRevealed, toggle: toggleChrome, hide: hideChrome } =
    useAutoHideChrome(autoHide);
  const headerHeight = chromeRevealed && autoHide ? (headerRef.current?.offsetHeight ?? 0) : 0;

  return (
    // fixed inset-0 rather than h-dvh: in an iOS home-screen app with a translucent status bar, 100dvh
    // comes out one status bar short, leaving a dead strip under the composer.
    <div className="fixed inset-0 flex flex-col overflow-hidden bg-[#141416] text-zinc-100">
      {autoHide && !chromeRevealed && (
        <button
          type="button"
          data-chrome-handle
          aria-label="Show toolbar"
          title="Show toolbar (or move the pointer to the top edge, or press Esc to leave read mode)"
          onClick={toggleChrome}
          className="group fixed top-[env(safe-area-inset-top)] left-1/2 z-[35] flex h-11 w-28 -translate-x-1/2 items-start justify-center pt-1.5 focus-visible:outline-none"
        >
          <span className="flex h-6 items-center gap-1 rounded-full border border-zinc-700/80 bg-zinc-900/90 px-3 text-zinc-300 shadow-lg backdrop-blur transition group-hover:border-zinc-500 group-hover:text-zinc-100 group-focus-visible:ring-2 group-focus-visible:ring-sky-400">
            <ChevronDownIcon className="h-3.5 w-3.5" />
          </span>
        </button>
      )}
      <header
        ref={headerRef}
        data-chrome-overlay={autoHide ? "" : undefined}
        aria-hidden={autoHide && !chromeRevealed ? true : undefined}
        className={`${
          autoHide
            ? `fixed inset-x-0 top-0 z-[35] shadow-xl transition-[transform,visibility] duration-200 ${
                chromeRevealed ? "visible translate-y-0" : "invisible -translate-y-full"
              }`
            : "sticky top-0 z-20"
        } shrink-0 border-b border-zinc-800/80 bg-[#141416]/95 px-2.5 pt-[max(0.375rem,env(safe-area-inset-top))] pb-1.5 backdrop-blur-md sm:px-5 sm:pt-[max(0.625rem,env(safe-area-inset-top))] sm:pb-2.5`}
      >
        <div
          data-testid="app-header-bar"
          className="mx-auto flex w-full max-w-7xl flex-nowrap items-center justify-between gap-1.5 sm:gap-2"
        >
          <div className="flex min-w-0 items-center gap-1.5 sm:gap-2.5">
            <h1 className="min-w-0 truncate text-xs font-semibold tracking-tight text-zinc-100 sm:text-sm">
              System Relay Agent
            </h1>
            {state.kind === "connected" && streamIndicator.status === "reconnecting" ? (
              <span
                role="status"
                title="Relay server is reachable, but the live session stream dropped and is reconnecting"
                className="inline-flex min-w-0 items-center gap-1.5 rounded-full border border-amber-500/40 bg-amber-950/40 px-2 py-0.5 text-[11px] font-medium text-amber-200 tabular-nums sm:px-2.5"
              >
                <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-400 motion-safe:animate-pulse" />
                <span className="truncate">
                  Relay OK · Stream reconnecting
                  {streamIndicator.afterEventId ? ` (#${streamIndicator.afterEventId})` : "…"}
                </span>
              </span>
            ) : (
              <span
                title={
                  state.kind === "connected"
                    ? streamIndicator.status === "live"
                      ? "Relay server and live session stream connected"
                      : "Relay server connected"
                    : undefined
                }
                className={`inline-flex shrink-0 items-center whitespace-nowrap rounded-full border px-2 py-0.5 text-[11px] font-medium sm:px-2.5 ${badge.className}`}
              >
                {badge.label}
              </span>
            )}
          </div>

          {state.kind === "connected" && <AppTabs value={tab} onChange={selectTab} />}

          {state.kind === "connected" && (
            <div className="flex shrink-0 items-center gap-1.5 text-xs text-zinc-400 sm:gap-2">
              {/* The "Connected" badge already implies database === "connected"; no second label. */}
              <span className="hidden rounded-md bg-zinc-900 px-2 py-0.5 font-mono text-[11px] text-zinc-300 md:inline">
                {state.data.runtimeMode}
              </span>
              <span className="hidden max-w-36 truncate font-mono text-[11px] text-zinc-400 md:inline lg:max-w-44">
                {state.data.user}
              </span>
              <IconButton
                label="Refresh"
                tooltip="Refresh relay health"
                size="sm"
                onClick={() => void loadHealth()}
              >
                <RefreshCwIcon />
              </IconButton>
            </div>
          )}
        </div>
      </header>

      <main
        className={`mx-auto flex min-h-0 w-full flex-1 flex-col ${
          // Read mode: only the chat panes scroll. A scrollable shell would take over drags that
          // reach a pane's end (iOS scroll chaining) and move the whole layout instead.
          readModeActive
            ? "max-w-none overflow-hidden p-0"
            : "max-w-7xl overflow-y-auto overscroll-y-contain px-2 py-2 sm:px-4 sm:py-3"
        }`}
      >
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

        {state.kind === "connected" && (
          <>
            {/* The agent workspace stays mounted on other tabs so live streams and drafts survive. */}
            <div
              hidden={tab !== "agent"}
              className={tab === "agent" ? "flex min-h-0 flex-1 flex-col" : undefined}
            >
              <ChatWorkspace
                onStreamStatusChange={setStreamIndicator}
                onReadModeChange={handleReadModeChange}
                toolbarPinned={toolbarPinned}
                onToggleToolbarPinned={handleTogglePinned}
                chromeAutoHide={autoHide}
                chromeRevealed={chromeRevealed}
                chromeOffset={headerHeight}
                onHideChrome={hideChrome}
              />
            </div>
            {tab === "monitor" && <MonitorView />}
            {tab === "guide" && (
              <Suspense
                fallback={<p className="mx-auto mt-6 text-sm text-zinc-400">Loading guide…</p>}
              >
                <LazyGuideView />
              </Suspense>
            )}
          </>
        )}
      </main>
      <FileSaveSheet />
    </div>
  );
}
