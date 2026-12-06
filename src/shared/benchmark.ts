/**
 * Plan 36: the Monitor tab's benchmark. A run times a fixed list of probes against the stack the
 * relay is running on and is saved, so a run can be compared with earlier ones (e.g. after a deploy).
 */

export type BenchmarkUnit = "ms" | "MB/s";

export interface BenchmarkProbeResult {
  id: string;
  label: string;
  unit: BenchmarkUnit;
  /** Which direction is an improvement: "lower" for times, "higher" for throughput. */
  better: "lower" | "higher";
  status: "ok" | "skipped" | "error";
  /** Why the probe was skipped or failed. */
  message?: string;
  /** Raw measurements in `unit`, in the order they were taken. */
  samples: number[];
  p50: number | null;
  p95: number | null;
}

export interface BenchmarkRun {
  id: string;
  status: "running" | "done" | "failed";
  startedAt: string;
  finishedAt: string | null;
  /** When the relay process that ran this started; a new value means a new deploy or restart. */
  relayStartedAt: string;
  /** `RELAY_BUILD_SHA` when the deploy sets it, else null. */
  buildSha: string | null;
  /** True when agent turns were running during the run, so the numbers were measured under load. */
  contended: boolean;
  /** Label of the probe running right now (while `status` is "running"). */
  currentProbe: string | null;
  /** How many probes the run has in total. */
  probeCount: number;
  results: BenchmarkProbeResult[];
  error?: string;
}

export interface BenchmarkListResponse {
  runs: BenchmarkRun[];
}

export interface BenchmarkStartResponse {
  run: BenchmarkRun;
}

/** Nearest-rank percentile of `values` (0–100). Null for an empty list. */
export function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) {
    return null;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1] ?? null;
}

/**
 * Relative change from `previous` to `current` where a positive number is always an improvement,
 * whatever the unit. Null when either side is missing or zero.
 */
export function improvementRatio(
  current: number | null,
  previous: number | null,
  better: "lower" | "higher"
): number | null {
  if (current === null || previous === null || previous === 0 || current === 0) {
    return null;
  }
  return better === "lower" ? (previous - current) / previous : (current - previous) / previous;
}
