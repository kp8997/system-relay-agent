import type {
  ProviderQuotaBucket,
  ProviderQuotaResponse,
  QuotaWindowKind
} from "../shared/chat.js";
import { RefreshCwIcon } from "./icons.js";
import { formatRelativeTimeShort } from "./relativeTime.js";

export interface ProviderQuotaPanelProps {
  providerId: string;
  quota: ProviderQuotaResponse | null;
  loading: boolean;
  refreshing: boolean;
  error: string | null;
  activeModelId?: string | null;
  onRefresh: () => void;
}

export function formatQuotaWindowLabel(window: QuotaWindowKind, fallback?: string): string {
  switch (window) {
    case "5h":
      return "5-Hour Limit";
    case "weekly":
      return "Weekly Limit";
    case "daily":
      return "Daily Limit";
    case "monthly":
      return "Monthly Limit";
    case "burst":
      return "Burst Limit";
    case "credits":
      return "Credits";
    default:
      return fallback?.trim() || "Quota Limit";
  }
}

export function formatResetCountdown(resetAt?: string | null, nowMs = Date.now()): string | null {
  if (!resetAt) {
    return null;
  }
  const parsedMs = Date.parse(resetAt);
  if (!Number.isFinite(parsedMs)) {
    return null;
  }
  const diffMs = parsedMs - nowMs;
  if (diffMs <= 0) {
    return "Resetting soon";
  }
  const totalMinutes = Math.floor(diffMs / 60_000);
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const minutes = totalMinutes % 60;
  if (days >= 1) {
    return hours > 0 ? `Resets in ${days}d ${hours}h` : `Resets in ${days}d`;
  }
  if (hours >= 1) {
    return minutes > 0 ? `Resets in ${hours}h ${minutes}m` : `Resets in ${hours}h`;
  }
  return `Resets in ${Math.max(1, minutes)}m`;
}

function normalizeModelToken(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function isModelInPool(models: readonly string[], activeModelId?: string | null): boolean {
  if (!activeModelId || models.length === 0) {
    return false;
  }
  const target = normalizeModelToken(activeModelId);
  if (!target) {
    return false;
  }
  return models.some((model) => {
    const candidate = normalizeModelToken(model);
    return (
      candidate.length > 0 &&
      (candidate === target || candidate.includes(target) || target.includes(candidate))
    );
  });
}

function getBucketBarColorClass(percent: number): string {
  if (percent >= 50) {
    return "bg-emerald-500";
  }
  if (percent >= 20) {
    return "bg-amber-500";
  }
  return "bg-rose-500";
}

function getBucketTextColorClass(percent: number): string {
  if (percent >= 50) {
    return "text-emerald-300";
  }
  if (percent >= 20) {
    return "text-amber-300";
  }
  return "text-rose-300";
}

/** "12.4k tokens", "42%". */
export function formatUsedValue(value: number, unit: string): string {
  if (unit === "%") {
    return `${Math.round(value)}%`;
  }
  const compact = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 }).format(value);
  return `${compact} ${unit}`;
}

function QuotaBucketCard({ bucket }: { bucket: ProviderQuotaBucket }) {
  const windowHeading = formatQuotaWindowLabel(bucket.window, bucket.windowLabel ?? bucket.label);
  const hasFraction =
    typeof bucket.remainingFraction === "number" && Number.isFinite(bucket.remainingFraction);
  const percent = hasFraction
    ? Math.max(0, Math.min(100, Math.round(bucket.remainingFraction! * 100)))
    : null;
  const resetText = formatResetCountdown(bucket.resetAt);

  return (
    <div className="flex flex-col gap-1.5 rounded-lg border border-zinc-800/90 bg-zinc-950/75 p-2.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] font-medium text-zinc-200">{windowHeading}</span>
        {percent !== null ? (
          <span
            className={`font-mono text-[11px] font-semibold tabular-nums ${getBucketTextColorClass(percent)}`}
          >
            {percent}% remaining
          </span>
        ) : typeof bucket.usedValue === "number" && bucket.unit ? (
          <span className="font-mono text-[11px] text-zinc-300 tabular-nums" title="Estimate">
            {formatUsedValue(bucket.usedValue, bucket.unit)} used
          </span>
        ) : (
          <span className="font-mono text-[11px] text-zinc-400">{bucket.statusLabel ?? "Unknown"}</span>
        )}
      </div>

      {percent !== null && (
        <div
          role="progressbar"
          aria-label={`${windowHeading} remaining`}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
          className="h-1.5 w-full overflow-hidden rounded-full bg-zinc-800"
        >
          <div
            style={{ width: `${percent}%` }}
            className={`h-full rounded-full transition-all duration-300 ${getBucketBarColorClass(percent)}`}
          />
        </div>
      )}

      {bucket.description && (
        <div className="text-[10px] text-amber-300">{bucket.description}</div>
      )}

      {resetText && (
        <div
          title={bucket.resetAt ?? undefined}
          className="text-[10px] text-zinc-400 tabular-nums"
        >
          {resetText}
        </div>
      )}
    </div>
  );
}

/**
 * Renders normalized provider quota pools (5-hour, weekly, or provider-specific windows),
 * model pool affinity highlighting, reset countdowns, and graceful non-available states.
 */
export function ProviderQuotaPanel({
  providerId,
  quota,
  loading,
  refreshing,
  error,
  activeModelId,
  onRefresh
}: ProviderQuotaPanelProps) {
  if (loading && !quota) {
    return (
      <div className="rounded-xl border border-zinc-800 bg-[#111113] p-3 text-zinc-400">
        Loading provider quotas…
      </div>
    );
  }

  if (error && !quota) {
    return (
      <div
        role="alert"
        className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-rose-500/40 bg-rose-950/30 p-3 text-xs text-rose-200"
      >
        <span>{error}</span>
        <button
          type="button"
          onClick={onRefresh}
          className="min-h-8 rounded-lg border border-rose-400/40 px-2.5 py-1 text-[11px] font-medium text-rose-100 transition hover:bg-rose-500/20"
        >
          Retry
        </button>
      </div>
    );
  }

  if (!quota) {
    return null;
  }

  if (quota.status === "unsupported") {
    return (
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-zinc-800 bg-[#111113]/80 p-3 text-xs text-zinc-400">
        <span>
          {quota.tier?.name && (
            <span className="mr-2 rounded-full border border-sky-500/40 bg-sky-500/15 px-2 py-0.5 text-[10px] font-medium text-sky-200">
              {quota.tier.name}
            </span>
          )}
          {quota.summaryNote || `Provider ${quota.displayName || providerId} does not publish external quota buckets.`}
        </span>
        {quota.summaryNote && (
          <button
            type="button"
            disabled={refreshing}
            onClick={onRefresh}
            className="min-h-8 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-[11px] font-medium text-zinc-200 transition hover:border-zinc-500 disabled:opacity-50"
          >
            {refreshing ? "Refreshing…" : "Refresh"}
          </button>
        )}
      </div>
    );
  }

  if (quota.status === "unauthenticated") {
    return (
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/40 bg-amber-950/25 p-3 text-xs text-amber-200">
        <span>
          {quota.error ||
            `${quota.displayName} authentication is required to query live rate-limit quotas.`}
        </span>
        <button
          type="button"
          disabled={refreshing}
          onClick={onRefresh}
          className="min-h-8 rounded-lg border border-amber-400/40 px-2.5 py-1 text-[11px] font-medium text-amber-100 transition hover:bg-amber-500/20 disabled:opacity-50"
        >
          Retry
        </button>
      </div>
    );
  }

  if (quota.status === "error") {
    return (
      <div
        role="alert"
        className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-rose-500/40 bg-rose-950/30 p-3 text-xs text-rose-200"
      >
        <span>{quota.error || `Failed to query quotas for ${quota.displayName}.`}</span>
        <button
          type="button"
          disabled={refreshing}
          onClick={onRefresh}
          className="min-h-8 rounded-lg border border-rose-400/40 px-2.5 py-1 text-[11px] font-medium text-rose-100 transition hover:bg-rose-500/20 disabled:opacity-50"
        >
          Retry
        </button>
      </div>
    );
  }

  const fetchedAgo = formatRelativeTimeShort(quota.fetchedAt);

  return (
    <section
      aria-label="Provider rate-limit quotas"
      className="space-y-3 rounded-xl border border-zinc-800 bg-[#111113] p-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-[11px] font-semibold uppercase tracking-wider text-zinc-300">
            Model &amp; Rate-Limit Quotas
          </h3>
          {quota.tier?.name && (
            <span className="rounded-full border border-sky-500/40 bg-sky-500/15 px-2 py-0.5 text-[10px] font-medium text-sky-200">
              {quota.tier.name}
            </span>
          )}
        </div>

        <div className="flex items-center gap-2">
          <span className="font-mono text-[10px] text-zinc-400 tabular-nums">
            {fetchedAgo ? `Fetched ${fetchedAgo}` : "Fetched just now"}
            {quota.cached ? " · cached" : ""}
          </span>
          <button
            type="button"
            aria-label="Refresh quotas"
            disabled={refreshing}
            onClick={onRefresh}
            className="inline-flex min-h-8 items-center gap-1 rounded-lg border border-zinc-700 bg-zinc-900 px-2 py-1 text-[11px] font-medium text-zinc-200 transition hover:border-zinc-500 focus-visible:ring-2 focus-visible:ring-zinc-400 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <RefreshCwIcon
              className={`h-3.5 w-3.5 ${refreshing ? "motion-safe:animate-spin" : ""}`}
            />
            <span>{refreshing ? "Refreshing…" : "Refresh"}</span>
          </button>
        </div>
      </div>

      {error && (
        <div className="rounded-lg border border-amber-500/40 bg-amber-950/25 px-2.5 py-1.5 text-[11px] text-amber-200">
          Refresh failed: {error}
        </div>
      )}

      {quota.groups.length === 0 ? (
        <p className="text-zinc-400">No quota buckets reported for {quota.displayName}.</p>
      ) : (
        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          {quota.groups.map((group) => {
            const isActivePool = isModelInPool(group.models, activeModelId);
            return (
              <div
                key={group.id}
                data-quota-group={group.id}
                className={`flex flex-col gap-2 rounded-xl border p-2.5 ${
                  isActivePool
                    ? "border-sky-500/50 bg-sky-950/15"
                    : "border-zinc-800/90 bg-zinc-900/55"
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <span className="text-xs font-semibold text-zinc-100">{group.name}</span>
                  {isActivePool && (
                    <span className="rounded-full border border-sky-400/50 bg-sky-500/20 px-1.5 py-0.5 text-[10px] font-medium text-sky-200">
                      Active model
                    </span>
                  )}
                </div>
                {group.description && (
                  <p className="text-[10px] text-zinc-400">{group.description}</p>
                )}

                {group.models.length > 0 && (
                  <div className="flex flex-wrap gap-1">
                    {group.models.map((modelName) => (
                      <span
                        key={modelName}
                        className="rounded border border-zinc-800 bg-zinc-950/90 px-1.5 py-0.5 font-mono text-[10px] text-zinc-300"
                      >
                        {modelName}
                      </span>
                    ))}
                  </div>
                )}

                <div className="grid grid-cols-2 gap-2">
                  {group.buckets.map((bucket) => (
                    <QuotaBucketCard key={bucket.id} bucket={bucket} />
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {quota.summaryNote && (
        <details className="text-[11px] text-zinc-400">
          <summary className="cursor-pointer select-none transition hover:text-zinc-200">
            Quota policy note
          </summary>
          <p className="mt-1 leading-relaxed text-zinc-300">{quota.summaryNote}</p>
        </details>
      )}
    </section>
  );
}
