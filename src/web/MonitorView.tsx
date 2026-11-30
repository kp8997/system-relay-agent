import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { ServerMetricsResponse } from "../shared/serverMetrics.js";

/**
 * Monitor tab: the host's CPU, memory, disks and per-container usage, like a glance at htop.
 * Plain bars and a table: no chart library and no animation. It polls only while the tab is open
 * and the page is visible.
 */

export const MONITOR_POLL_MS = 5000;

type MetricsState =
  | { kind: "loading" }
  | { kind: "ready"; data: ServerMetricsResponse; error: string | null }
  | { kind: "error"; message: string };

async function fetchServerMetrics(signal: AbortSignal): Promise<ServerMetricsResponse> {
  const response = await fetch("/api/server-metrics", { signal, headers: { Accept: "application/json" } });
  if (!response.ok) {
    throw new Error(`Relay server responded with HTTP ${response.status}.`);
  }
  return (await response.json()) as ServerMetricsResponse;
}

export function formatBytes(bytes: number): string {
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 100 || unit === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[unit]}`;
}

export function formatUptime(seconds: number): string {
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

function percentOf(used: number, total: number): number {
  return total > 0 ? Math.min(100, (used / total) * 100) : 0;
}

/** Green below 70%, amber below 90%, red above: the only colour on the page carries meaning. */
function levelClass(percent: number): string {
  if (percent >= 90) return "bg-rose-500";
  if (percent >= 70) return "bg-amber-400";
  return "bg-emerald-500";
}

function Meter({ label, percent, detail }: { label: string; percent: number | null; detail: string }) {
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-baseline justify-between gap-2 text-xs">
        <span className="font-medium text-zinc-200">{label}</span>
        <span className="font-mono tabular-nums text-zinc-400">{detail}</span>
      </div>
      <div
        role="meter"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent === null ? undefined : Math.round(percent)}
        className="h-2 w-full overflow-hidden rounded-full bg-zinc-800"
      >
        {percent !== null && (
          <div className={`h-full ${levelClass(percent)}`} style={{ width: `${Math.max(1, percent)}%` }} />
        )}
      </div>
    </div>
  );
}

function Card({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="rounded-2xl border border-zinc-800 bg-zinc-900/40 p-4">
      <h2 className="mb-3 text-[11px] font-semibold uppercase tracking-wider text-zinc-500">{title}</h2>
      {children}
    </section>
  );
}

function HostCard({ data }: { data: ServerMetricsResponse }) {
  const { host } = data;
  return (
    <Card title="Host">
      <div className="flex flex-col gap-4">
        <Meter
          label="CPU"
          percent={host.cpuPercent}
          detail={`${host.cpuPercent === null ? "measuring…" : `${host.cpuPercent.toFixed(0)}%`} · ${host.cpuCount} cores`}
        />
        {host.memory && (
          <Meter
            label="Memory"
            percent={percentOf(host.memory.usedBytes, host.memory.totalBytes)}
            detail={`${formatBytes(host.memory.usedBytes)} / ${formatBytes(host.memory.totalBytes)}`}
          />
        )}
        {host.swap && host.swap.totalBytes > 0 && (
          <Meter
            label="Swap"
            percent={percentOf(host.swap.usedBytes, host.swap.totalBytes)}
            detail={`${formatBytes(host.swap.usedBytes)} / ${formatBytes(host.swap.totalBytes)}`}
          />
        )}
        <dl className="grid grid-cols-2 gap-2 text-xs">
          <div>
            <dt className="text-zinc-500">Load (1 / 5 / 15 min)</dt>
            <dd className="font-mono tabular-nums text-zinc-200">
              {host.loadAverage ? host.loadAverage.map((value) => value.toFixed(2)).join(" / ") : "—"}
            </dd>
          </div>
          <div>
            <dt className="text-zinc-500">Uptime</dt>
            <dd className="font-mono tabular-nums text-zinc-200">
              {host.uptimeSeconds === null ? "—" : formatUptime(host.uptimeSeconds)}
            </dd>
          </div>
        </dl>
      </div>
    </Card>
  );
}

function DisksCard({ data }: { data: ServerMetricsResponse }) {
  return (
    <Card title="Storage">
      {data.disks.length === 0 ? (
        <p className="text-xs text-zinc-500">No disks could be read.</p>
      ) : (
        <div className="flex flex-col gap-4">
          {data.disks.map((disk) => (
            <Meter
              key={disk.path}
              label={disk.label}
              percent={percentOf(disk.usedBytes, disk.totalBytes)}
              detail={`${formatBytes(disk.usedBytes)} / ${formatBytes(disk.totalBytes)} · ${formatBytes(disk.availableBytes)} free`}
            />
          ))}
        </div>
      )}
    </Card>
  );
}

function ContainersCard({ data }: { data: ServerMetricsResponse }) {
  const { containers } = data;
  const hostMemory = data.host.memory?.totalBytes ?? null;
  return (
    <Card title="Services">
      {!containers.available ? (
        <p className="text-xs text-zinc-500">Containers can't be listed: {containers.reason}</p>
      ) : containers.items.length === 0 ? (
        <p className="text-xs text-zinc-500">No containers are running.</p>
      ) : (
        <div className="-mx-1 overflow-x-auto">
          <table className="w-full min-w-[28rem] border-collapse text-left text-xs">
            <thead className="text-zinc-500">
              <tr>
                <th scope="col" className="px-1 pb-2 font-medium">Container</th>
                <th scope="col" className="px-1 pb-2 text-right font-medium">CPU</th>
                <th scope="col" className="px-1 pb-2 text-right font-medium">Memory</th>
                <th scope="col" className="px-1 pb-2 font-medium">Status</th>
              </tr>
            </thead>
            <tbody className="font-mono tabular-nums text-zinc-200">
              {containers.items.map((item) => {
                // A container without its own limit reports the host total; show the host share then.
                const limit = item.memoryLimitBytes ?? hostMemory;
                return (
                  <tr key={item.id} className="border-t border-zinc-800/80">
                    <td className="max-w-[14rem] truncate px-1 py-1.5" title={item.image}>
                      {item.name}
                    </td>
                    <td className="px-1 py-1.5 text-right">
                      {item.cpuPercent === null ? "—" : `${item.cpuPercent.toFixed(1)}%`}
                    </td>
                    <td className="px-1 py-1.5 text-right">
                      {item.memoryUsedBytes === null
                        ? "—"
                        : `${formatBytes(item.memoryUsedBytes)}${limit ? ` · ${percentOf(item.memoryUsedBytes, limit).toFixed(0)}%` : ""}`}
                    </td>
                    <td className="truncate px-1 py-1.5 font-sans text-zinc-400">{item.status}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

export function MonitorView() {
  const [state, setState] = useState<MetricsState>({ kind: "loading" });
  const controllerRef = useRef<AbortController | null>(null);

  const load = useCallback(async () => {
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    try {
      const data = await fetchServerMetrics(controller.signal);
      if (!controller.signal.aborted) {
        setState({ kind: "ready", data, error: null });
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      const message = error instanceof Error ? error.message : "Server metrics are unavailable.";
      // Keep the last good numbers on screen and say they're stale.
      setState((previous) =>
        previous.kind === "ready" ? { ...previous, error: message } : { kind: "error", message }
      );
    }
  }, []);

  // Mounted only while the Monitor tab is open, so polling stops when you leave it.
  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | null = null;
    const start = () => {
      if (timer !== null || document.visibilityState === "hidden") return;
      void load();
      timer = setInterval(() => void load(), MONITOR_POLL_MS);
    };
    const stop = () => {
      if (timer !== null) clearInterval(timer);
      timer = null;
      controllerRef.current?.abort();
    };
    const onVisibility = () => (document.visibilityState === "hidden" ? stop() : start());
    start();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      stop();
    };
  }, [load]);

  return (
    <div className="mx-auto flex w-full max-w-5xl flex-col gap-3 py-1">
      <div className="flex flex-wrap items-baseline justify-between gap-2 px-1">
        <h2 className="text-sm font-semibold text-zinc-100">Server monitor</h2>
        <p className="text-[11px] text-zinc-500" aria-live="polite">
          {state.kind === "ready"
            ? state.error
              ? `Stale · ${state.error}`
              : `Updated ${new Date(state.data.sampledAt).toLocaleTimeString()} · every ${MONITOR_POLL_MS / 1000}s`
            : state.kind === "loading"
              ? "Loading…"
              : ""}
        </p>
      </div>

      {state.kind === "error" && (
        <section role="alert" className="rounded-2xl border border-rose-500/40 bg-rose-950/30 p-4 text-sm text-rose-100">
          {state.message}
          <button
            type="button"
            onClick={() => void load()}
            className="ml-3 rounded-lg bg-rose-500 px-3 py-1 text-xs font-medium text-zinc-950 hover:bg-rose-400"
          >
            Retry
          </button>
        </section>
      )}

      {state.kind === "ready" && (
        <>
          <div className="grid gap-3 md:grid-cols-2">
            <HostCard data={state.data} />
            <DisksCard data={state.data} />
          </div>
          <ContainersCard data={state.data} />
        </>
      )}
    </div>
  );
}
