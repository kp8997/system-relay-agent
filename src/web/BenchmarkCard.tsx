import { useCallback, useEffect, useRef, useState } from "react";
import {
  improvementRatio,
  type BenchmarkListResponse,
  type BenchmarkProbeResult,
  type BenchmarkRun,
  type BenchmarkStartResponse,
  type BenchmarkUnit
} from "../shared/benchmark.js";

/**
 * Monitor → Benchmark (plan 36). Runs the relay's probe suite on demand and compares the newest
 * run with the one before it, so a slowdown after a deploy is easy to spot.
 */

export const BENCHMARK_POLL_MS = 1000;
const HISTORY_RUNS = 20;
const SPARK_RUNS = 10;
/** Slower than the previous run by more than this is called out as a regression. */
export const REGRESSION_THRESHOLD = 0.2;
/** Changes smaller than this are shown as "about the same". */
const NOISE_THRESHOLD = 0.05;

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { ...init, headers: { Accept: "application/json", ...init?.headers } });
  if (!response.ok) {
    let message = `Relay server responded with HTTP ${response.status}.`;
    try {
      const body = (await response.json()) as { message?: string };
      if (body.message) message = body.message;
    } catch {
      // Keep the status message.
    }
    throw new Error(message);
  }
  return (await response.json()) as T;
}

export function formatBenchmarkValue(value: number | null, unit: BenchmarkUnit): string {
  if (value === null) return "—";
  if (unit === "MB/s") return `${Math.round(value)} MB/s`;
  if (value >= 1000) return `${(value / 1000).toFixed(value >= 10_000 ? 0 : 1)} s`;
  if (value >= 10) return `${Math.round(value)} ms`;
  if (value >= 1) return `${value.toFixed(1)} ms`;
  return `${value.toFixed(2)} ms`;
}

function formatWhen(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime())
    ? iso
    : date.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

/** The newest earlier run where this probe produced a number. */
function previousResult(
  history: readonly BenchmarkRun[],
  current: BenchmarkRun,
  probeId: string
): BenchmarkProbeResult | null {
  const index = history.findIndex((run) => run.id === current.id);
  for (const run of history.slice(index + 1)) {
    const result = run.results.find((r) => r.id === probeId);
    if (result?.status === "ok" && result.p50 !== null) return result;
  }
  return null;
}

function ChangeCell({ result, previous }: { result: BenchmarkProbeResult; previous: BenchmarkProbeResult | null }) {
  const ratio = improvementRatio(result.p50, previous?.p50 ?? null, result.better);
  if (ratio === null) {
    return <span className="text-zinc-500">—</span>;
  }
  const percent = Math.round(Math.abs(ratio) * 100);
  if (Math.abs(ratio) < NOISE_THRESHOLD) {
    return <span className="text-zinc-400">≈ same</span>;
  }
  if (ratio > 0) {
    return <span className="text-emerald-300">▲ {percent}% better</span>;
  }
  const regression = -ratio > REGRESSION_THRESHOLD;
  return (
    <span className={regression ? "font-medium text-rose-300" : "text-amber-200"}>
      ▼ {percent}% {result.better === "lower" ? "slower" : "lower"}
    </span>
  );
}

/** Median of each of the last runs, oldest → newest, as a 2px line with the latest point marked. */
function Sparkline({ values, unit, label }: { values: number[]; unit: BenchmarkUnit; label: string }) {
  if (values.length < 2) {
    return <span className="text-[11px] text-zinc-600">{values.length === 1 ? "first run" : "—"}</span>;
  }
  const width = 84;
  const height = 24;
  const pad = 4;
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || 1;
  const points = values.map((value, index) => {
    const x = pad + (index / (values.length - 1)) * (width - pad * 2);
    const y = height - pad - ((value - min) / span) * (height - pad * 2);
    return [x, y] as const;
  });
  const last = points[points.length - 1]!;
  const summary = values.map((value) => formatBenchmarkValue(value, unit)).join(", ");
  return (
    <svg
      width={width}
      height={height}
      role="img"
      aria-label={`${label}, last ${values.length} runs: ${summary}`}
      className="block"
    >
      <title>{`Last ${values.length} runs (oldest → newest): ${summary}`}</title>
      <polyline
        points={points.map(([x, y]) => `${x},${y}`).join(" ")}
        fill="none"
        strokeWidth={2}
        strokeLinejoin="round"
        strokeLinecap="round"
        className="stroke-sky-400/80"
      />
      <circle cx={last[0]} cy={last[1]} r={3} strokeWidth={2} className="fill-sky-300 stroke-zinc-950" />
    </svg>
  );
}

export function BenchmarkCard() {
  const [history, setHistory] = useState<BenchmarkRun[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const pollRef = useRef<number | null>(null);

  const loadHistory = useCallback(async () => {
    try {
      const body = await requestJson<BenchmarkListResponse>(`/api/benchmarks?limit=${HISTORY_RUNS}`);
      setHistory(body.runs);
      setError(null);
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : "Benchmarks are unavailable.");
    }
  }, []);

  useEffect(() => {
    void loadHistory();
  }, [loadHistory]);

  const latest = history?.[0] ?? null;
  const runningId = latest?.status === "running" ? latest.id : null;

  // While a run is going, follow its progress; once it ends, reload the history.
  useEffect(() => {
    if (!runningId) return;
    const tick = async () => {
      try {
        const run = await requestJson<BenchmarkRun>(`/api/benchmarks/${runningId}`);
        if (run.status === "running") {
          setHistory((current) => (current ? [run, ...current.slice(1)] : [run]));
        } else {
          await loadHistory();
        }
      } catch {
        // A missed poll is retried on the next tick.
      }
    };
    pollRef.current = window.setInterval(() => void tick(), BENCHMARK_POLL_MS);
    return () => {
      if (pollRef.current !== null) window.clearInterval(pollRef.current);
      pollRef.current = null;
    };
  }, [loadHistory, runningId]);

  const startRun = async () => {
    setStarting(true);
    try {
      const { run } = await requestJson<BenchmarkStartResponse>("/api/benchmarks", { method: "POST" });
      setHistory((current) => [run, ...(current ?? [])]);
      setError(null);
    } catch (startError) {
      // Reload first (a run may already be going), then say why this one didn't start.
      await loadHistory();
      setError(startError instanceof Error ? startError.message : "The benchmark could not start.");
    } finally {
      setStarting(false);
    }
  };

  const shown = latest?.status === "running" ? (history?.[1] ?? null) : latest;
  const finishedRuns = (history ?? []).filter((run) => run.status !== "running");
  const progressRun = latest?.status === "running" ? latest : null;

  return (
    <section aria-label="Benchmark" className="rounded-2xl border border-zinc-800 bg-zinc-900/40 p-4">
      <div className="mb-3 flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="text-[11px] font-semibold uppercase tracking-wider text-zinc-500">Benchmark</h2>
          <p className="mt-1 text-xs text-zinc-400" aria-live="polite">
            {progressRun
              ? `Running ${Math.min(progressRun.results.length + 1, progressRun.probeCount)} of ${progressRun.probeCount}${
                  progressRun.currentProbe ? ` · ${progressRun.currentProbe}` : ""
                }`
              : shown
                ? `Last run ${formatWhen(shown.startedAt)} · relay started ${formatWhen(shown.relayStartedAt)}${
                    shown.buildSha ? ` · build ${shown.buildSha.slice(0, 7)}` : ""
                  }`
                : history
                  ? "No runs yet. A run takes about a minute and calls no model."
                  : "Loading…"}
          </p>
        </div>
        <button
          type="button"
          onClick={() => void startRun()}
          disabled={starting || Boolean(progressRun) || history === null}
          className="min-h-9 rounded-xl bg-sky-500 px-3 text-xs font-semibold text-zinc-950 transition hover:bg-sky-400 disabled:cursor-not-allowed disabled:bg-zinc-800 disabled:text-zinc-500"
        >
          {progressRun ? "Running…" : "Run benchmark"}
        </button>
      </div>

      {error && (
        <p role="alert" className="mb-3 rounded-lg border border-rose-500/40 bg-rose-950/30 px-3 py-2 text-xs text-rose-100">
          {error}
        </p>
      )}

      {shown?.contended && (
        <p className="mb-3 rounded-lg border border-amber-500/40 bg-amber-950/30 px-3 py-2 text-xs text-amber-100">
          ⚠ Agent turns were running during this run, so the numbers were measured under load.
        </p>
      )}

      {shown && (
        <div className="overflow-x-auto rounded-xl border border-zinc-800">
          <table className="w-full border-collapse text-left text-xs">
            <thead className="border-b border-zinc-800 bg-zinc-900/90 text-zinc-400">
              <tr>
                <th className="px-3 py-2 font-semibold">Probe</th>
                <th className="px-3 py-2 text-right font-semibold">Median</th>
                <th className="hidden px-3 py-2 text-right font-semibold sm:table-cell">p95</th>
                <th className="whitespace-nowrap px-3 py-2 font-semibold">
                  <span className="sm:hidden">Change</span>
                  <span className="hidden sm:inline">vs previous</span>
                </th>
                <th className="hidden px-3 py-2 font-semibold sm:table-cell">Last {SPARK_RUNS}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-800/70">
              {shown.results.map((result) => {
                const previous = previousResult(finishedRuns, shown, result.id);
                const trend = finishedRuns
                  .slice(finishedRuns.findIndex((run) => run.id === shown.id))
                  .slice(0, SPARK_RUNS)
                  .map((run) => run.results.find((r) => r.id === result.id))
                  .filter((r): r is BenchmarkProbeResult => r?.status === "ok" && r.p50 !== null)
                  .map((r) => r.p50 as number)
                  .reverse();
                return (
                  <tr key={result.id}>
                    <td className="px-3 py-2 text-zinc-200">
                      {result.label}
                      {result.status !== "ok" && (
                        <span className={`block text-[11px] ${result.status === "error" ? "text-rose-300" : "text-zinc-500"}`}>
                          {result.status === "error" ? "Failed: " : "Skipped: "}
                          {result.message}
                        </span>
                      )}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2 text-right tabular-nums text-zinc-100">
                      {formatBenchmarkValue(result.p50, result.unit)}
                    </td>
                    <td className="hidden whitespace-nowrap px-3 py-2 text-right tabular-nums text-zinc-400 sm:table-cell">
                      {formatBenchmarkValue(result.p95, result.unit)}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2 tabular-nums">
                      {result.status === "ok" ? <ChangeCell result={result} previous={previous} /> : null}
                    </td>
                    <td className="hidden px-3 py-2 sm:table-cell">
                      <Sparkline values={trend} unit={result.unit} label={result.label} />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
