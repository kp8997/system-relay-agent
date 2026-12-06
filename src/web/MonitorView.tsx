import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { ServerMetricsResponse } from "../shared/serverMetrics.js";
import type { StorageStatusResponse } from "../shared/storage.js";
import type { BrokerGrant, EgressHostGrant, GoogleDriveHealthStatus, ListBrokerGrantsResponse } from "../shared/chat.js";
import type {
  AdbStatusResponse,
  AuditHistoryItem,
  AuditHistorySource,
  UsageHistoryResponse
} from "../shared/memory.js";
import {
  fetchAdbStatus,
  fetchAuditHistory,
  fetchUsageHistory,
  testAdbConnection,
  triggerMemoryReindex
} from "./chatClient.js";
import { BenchmarkCard } from "./BenchmarkCard.js";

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
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-xs">
            <thead className="text-zinc-500">
              <tr>
                <th scope="col" className="w-full pb-2 pr-3 font-medium sm:pr-4">Container</th>
                <th scope="col" className="w-px whitespace-nowrap pb-2 pr-3 text-right font-medium sm:pr-4">CPU</th>
                <th scope="col" className="w-px whitespace-nowrap pb-2 text-right font-medium sm:pr-4">Memory</th>
                <th scope="col" className="hidden w-px whitespace-nowrap pb-2 font-medium sm:table-cell">Status</th>
              </tr>
            </thead>
            <tbody className="font-mono tabular-nums text-zinc-200">
              {containers.items.map((item) => {
                // A container without its own limit reports the host total; show the host share then.
                const limit = item.memoryLimitBytes ?? hostMemory;
                return (
                  <tr key={item.id} className="border-t border-zinc-800/80">
                    <td className="w-full max-w-0 py-2 pr-3 align-top sm:py-1.5 sm:pr-4 sm:align-middle" title={item.image}>
                      <div className="truncate">{item.name}</div>
                      <div className="mt-0.5 truncate font-sans text-[11px] text-zinc-400 sm:hidden">
                        {item.status}
                      </div>
                    </td>
                    <td className="w-px whitespace-nowrap py-2 pr-3 text-right align-top sm:py-1.5 sm:pr-4 sm:align-middle">
                      {item.cpuPercent === null ? "—" : `${item.cpuPercent.toFixed(1)}%`}
                    </td>
                    <td className="w-px whitespace-nowrap py-2 text-right align-top sm:py-1.5 sm:pr-4 sm:align-middle">
                      {item.memoryUsedBytes === null
                        ? "—"
                        : `${formatBytes(item.memoryUsedBytes)}${limit ? ` · ${percentOf(item.memoryUsedBytes, limit).toFixed(0)}%` : ""}`}
                    </td>
                    <td className="hidden w-px whitespace-nowrap py-1.5 font-sans text-zinc-400 sm:table-cell sm:align-middle">
                      <span className="block max-w-[14rem] truncate" title={item.status}>
                        {item.status}
                      </span>
                    </td>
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

export const BACKUPS_POLL_MS = 15_000;
const BACKUPS_BUSY_POLL_MS = 2_000;

const JOB_LABELS: Record<string, string> = {
  backup_db: "Database backup",
  backup_volume: "Volume backup",
  backup_workspace: "Workspace backup",
  prune: "Prune old backups",
  restore_test: "Restore test",
  archive_session: "Archive session",
  restore_session: "Restore session",
  backup_attachment: "Image backup",
  backup_conversations: "Conversation backup",
  backup_attachments: "Image backup check"
};

function formatWhen(iso: string): string {
  return new Date(iso).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
}

/** Plan 21: backups to object storage. Polls its own endpoint while the Monitor tab is open. */
/** Plan 23 B2: hosts allowed "Always for this repo" from a host prompt; each can be removed. */
function AllowedHostsCard() {
  const [grants, setGrants] = useState<EgressHostGrant[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const response = await fetch("/api/egress-hosts", { headers: { Accept: "application/json" } });
      if (!response.ok) throw new Error(`Allowed hosts failed (${response.status})`);
      setGrants(((await response.json()) as { grants: EgressHostGrant[] }).grants);
      setError(null);
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : "Allowed hosts are unavailable.");
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const remove = async (grant: EgressHostGrant) => {
    const response = await fetch(
      `/api/egress-hosts/${encodeURIComponent(grant.repoName)}/${encodeURIComponent(grant.host)}`,
      { method: "DELETE" }
    );
    if (!response.ok) {
      setError(`Remove failed (${response.status})`);
    }
    await load();
  };

  return (
    <Card title="Allowed hosts">
      {!grants ? (
        <p className="text-xs text-zinc-500">{error ?? "Loading…"}</p>
      ) : grants.length === 0 ? (
        <p className="text-xs text-zinc-500">
          None yet. When an agent needs a site outside the built-in list, you're asked; "Always for this repo"
          answers are listed here.
        </p>
      ) : (
        <ul className="flex flex-col gap-1.5 text-xs">
          {grants.map((grant) => (
            <li key={`${grant.repoName}/${grant.host}`} className="flex items-center justify-between gap-3">
              <span className="min-w-0 truncate">
                <span className="font-mono text-zinc-200">{grant.host}</span>
                <span className="text-zinc-500"> · {grant.repoName}</span>
              </span>
              <button
                type="button"
                onClick={() => void remove(grant)}
                aria-label={`Remove ${grant.host} for ${grant.repoName}`}
                className="shrink-0 rounded-md border border-zinc-700 px-2 py-0.5 text-[11px] text-zinc-300 transition hover:border-rose-500/50 hover:text-rose-300"
              >
                Remove
              </button>
            </li>
          ))}
          {error && <li className="text-rose-300">{error}</li>}
        </ul>
      )}
    </Card>
  );
}

/** Plan 28 C: repos granted relay-wide diagnostics (`admin_read`), from `.env` or UI approval. */
function RelayAccessCard() {
  const [data, setData] = useState<ListBrokerGrantsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const response = await fetch("/api/broker-grants", { headers: { Accept: "application/json" } });
      if (!response.ok) throw new Error(`Relay access failed (${response.status})`);
      setData((await response.json()) as ListBrokerGrantsResponse);
      setError(null);
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : "Relay access grants are unavailable.");
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const remove = async (grant: BrokerGrant) => {
    const response = await fetch(
      `/api/broker-grants/${encodeURIComponent(grant.repoName)}/${encodeURIComponent(grant.scope)}`,
      { method: "DELETE" }
    );
    if (!response.ok) {
      setError(`Remove failed (${response.status})`);
    }
    await load();
  };

  return (
    <Card title="Relay access">
      {!data ? (
        <p className="text-xs text-zinc-500">{error ?? "Loading…"}</p>
      ) : data.envAdminRepos.length === 0 && data.grants.length === 0 ? (
        <p className="text-xs text-zinc-500">
          None yet. Relay-wide diagnostics (logs, monitor, backups, cross-repo reads) ask once per repo;
          "Always for this repo" answers and RELAY_BROKER_ADMIN_REPOS entries appear here.
        </p>
      ) : (
        <ul className="flex flex-col gap-1.5 text-xs">
          {data.envAdminRepos.map((repo) => (
            <li key={`env/${repo}`} className="flex items-center justify-between gap-3">
              <span className="min-w-0 truncate">
                <span className="font-mono text-zinc-200">{repo}</span>
                <span className="text-zinc-500"> · admin_read</span>
              </span>
              <span className="shrink-0 rounded-md border border-zinc-700/80 bg-zinc-900 px-2 py-0.5 text-[11px] text-zinc-400">
                from .env
              </span>
            </li>
          ))}
          {data.grants.map((grant) => (
            <li key={`${grant.repoName}/${grant.scope}`} className="flex items-center justify-between gap-3">
              <span className="min-w-0 truncate">
                <span className="font-mono text-zinc-200">{grant.repoName}</span>
                <span className="text-zinc-500"> · {grant.scope}</span>
              </span>
              <button
                type="button"
                onClick={() => void remove(grant)}
                aria-label={`Remove ${grant.scope} for ${grant.repoName}`}
                className="shrink-0 rounded-md border border-zinc-700 px-2 py-0.5 text-[11px] text-zinc-300 transition hover:border-rose-500/50 hover:text-rose-300"
              >
                Remove
              </button>
            </li>
          ))}
          {error && <li className="text-rose-300">{error}</li>}
        </ul>
      )}
    </Card>
  );
}

const REPO_IMAGE_STATE_LABELS: Record<string, string> = {
  ready: "In use",
  running: "Running",
  starting: "Starting…",
  building: "Building…",
  failed: "Build failed",
  invalid: "Not allowed",
  awaiting_approval: "Waiting for your approval",
  denied: "Denied"
};

interface RepoSandboxRow {
  repoName: string;
  state: string;
  reason?: string;
  services?: string[];
}

/** Plan 23 C/D: repos' `.relay/` sandbox image and services. Hidden when no repo has either. */
function RepoImagesCard() {
  const [rows, setRows] = useState<Array<RepoSandboxRow & { kind: "Image" | "Services" }>>([]);

  useEffect(() => {
    let cancelled = false;
    void fetch("/api/repo-images", { headers: { Accept: "application/json" } })
      .then(async (response) =>
        response.ok ? ((await response.json()) as { images?: RepoSandboxRow[]; services?: RepoSandboxRow[] }) : {}
      )
      .catch(() => ({}) as { images?: RepoSandboxRow[]; services?: RepoSandboxRow[] })
      .then((data) => {
        if (cancelled) return;
        setRows([
          ...(data.images ?? []).map((row) => ({ ...row, kind: "Image" as const })),
          ...(data.services ?? []).map((row) => ({ ...row, kind: "Services" as const }))
        ]);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  if (rows.length === 0) {
    return null;
  }
  return (
    <Card title="Sandbox images">
      <ul className="flex flex-col gap-1.5 text-xs">
        {rows.map((row) => (
          <li key={`${row.kind}/${row.repoName}`} className="flex flex-col gap-0.5">
            <span>
              <span className="font-mono text-zinc-200">{row.repoName}</span>
              <span className="text-zinc-500">
                {" "}
                · {row.kind}
                {row.services?.length ? ` (${row.services.join(", ")})` : ""} ·{" "}
                {REPO_IMAGE_STATE_LABELS[row.state] ?? row.state}
              </span>
            </span>
            {row.reason && <span className="break-words text-zinc-500">{row.reason}</span>}
          </li>
        ))}
      </ul>
    </Card>
  );
}

function BackupsCard() {
  const [status, setStatus] = useState<StorageStatusResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [requesting, setRequesting] = useState(false);

  const load = useCallback(async () => {
    try {
      const response = await fetch("/api/storage/status", { headers: { Accept: "application/json" } });
      if (!response.ok) throw new Error(`Backup status failed (${response.status})`);
      setStatus((await response.json()) as StorageStatusResponse);
      setError(null);
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : "Backup status is unavailable.");
    }
  }, []);

  const busy = status ? status.counts.queued + status.counts.running > 0 : false;
  // A failed job waiting out its retry delay can be run again by hand.
  const retryable = status ? status.counts.running === 0 && status.counts.queued > 0 && Boolean(status.lastError) : false;

  // Poll faster while a job runs, so "Backing up…" clears soon after it finishes.
  useEffect(() => {
    const timer = window.setTimeout(() => void load(), status === null ? 0 : busy ? BACKUPS_BUSY_POLL_MS : BACKUPS_POLL_MS);
    return () => window.clearTimeout(timer);
  }, [load, status, busy]);

  const backUpNow = async () => {
    setRequesting(true);
    try {
      const response = await fetch("/api/storage/backup-now", { method: "POST" });
      if (!response.ok) throw new Error(`Back up now failed (${response.status})`);
      await load();
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "Back up now failed.");
    } finally {
      setRequesting(false);
    }
  };

  return (
    <Card title="Backups">
      {!status ? (
        <p className="text-xs text-zinc-500">{error ?? "Loading…"}</p>
      ) : status.backend === "off" ? (
        <p className="text-xs text-zinc-500">
          Backups are off. Set <code className="text-zinc-300">STORAGE_BACKEND=oci</code> to copy the relay's data to
          object storage every night.
        </p>
      ) : (
        <div className="flex flex-col gap-3 text-xs">
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5">
            <dt className="text-zinc-500">Last backup</dt>
            <dd className="text-zinc-200">
              {status.lastBackup
                ? `${formatWhen(status.lastBackup.finishedAt)} · ${formatBytes(
                    status.lastBackup.setSizeBytes ?? status.lastBackup.sizeBytes
                  )}${
                    status.lastBackup.setSizeBytes && status.lastBackup.setSizeBytes > status.lastBackup.sizeBytes
                      ? ` (database ${formatBytes(status.lastBackup.sizeBytes)})`
                      : ""
                  }`
                : "None yet"}
            </dd>
            <dt className="text-zinc-500">Next</dt>
            <dd className="text-zinc-200">{status.nextBackupAt ? formatWhen(status.nextBackupAt) : "—"}</dd>
            <dt className="text-zinc-500">Stored in</dt>
            <dd className="truncate font-mono text-zinc-300" title={status.location ?? undefined}>
              {status.location}
            </dd>
            <dt className="text-zinc-500">Bucket</dt>
            <dd className="text-zinc-200">
              {status.usage
                ? `${formatBytes(status.usage.bytes)} of ${formatBytes(status.usage.capBytes)} cap`
                : "Measured at the next upload"}
            </dd>
            <dt className="text-zinc-500">Jobs</dt>
            <dd className="text-zinc-200">
              {busy ? `${status.counts.running} running · ${status.counts.queued} queued` : "Idle"}
              {status.counts.failed > 0 && <span className="text-rose-300"> · {status.counts.failed} failed</span>}
            </dd>
          </dl>
          {status.lastError && (
            <p className="text-amber-300">Retrying after an error: {status.lastError}</p>
          )}
          {status.failed.length > 0 && (
            <ul aria-label="Failed backup jobs" className="flex flex-col gap-1 text-rose-200">
              {status.failed.map((job) => (
                <li key={job.id}>
                  {JOB_LABELS[job.kind] ?? job.kind}
                  {job.finishedAt ? ` · ${formatWhen(job.finishedAt)}` : ""}: {job.lastError}
                </li>
              ))}
            </ul>
          )}
          {error && <p className="text-rose-300">{error}</p>}
          <div>
            <button
              type="button"
              onClick={() => void backUpNow()}
              disabled={requesting || (busy && !retryable)}
              className="rounded-lg border border-zinc-700 px-3 py-1.5 font-medium text-zinc-100 hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {retryable ? "Retry now" : busy ? "Backing up…" : "Back up now"}
            </button>
          </div>
        </div>
      )}
    </Card>
  );
}

function GoogleDriveCard() {
  const [status, setStatus] = useState<GoogleDriveHealthStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);

  const load = useCallback(async () => {
    try {
      const response = await fetch("/api/verification/drive/status", { headers: { Accept: "application/json" } });
      if (!response.ok) throw new Error(`Google Drive status failed (${response.status})`);
      setStatus((await response.json()) as GoogleDriveHealthStatus);
      setError(null);
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : "Google Drive status is unavailable.");
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const testConnection = async () => {
    setTesting(true);
    setError(null);
    try {
      const response = await fetch("/api/verification/drive/test", { method: "POST" });
      if (!response.ok) throw new Error(`Google Drive test failed (${response.status})`);
      setStatus((await response.json()) as GoogleDriveHealthStatus);
    } catch (testError) {
      setError(testError instanceof Error ? testError.message : "Google Drive test failed.");
    } finally {
      setTesting(false);
    }
  };

  return (
    <Card title="Google Drive">
      {!status ? (
        <p className="text-xs text-zinc-500">{error ?? "Loading…"}</p>
      ) : !status.configured ? (
        <p className="text-xs text-zinc-500">
          Not configured. Add <code className="text-zinc-300">GOOGLE_DRIVE_CLIENT_ID</code>,{" "}
          <code className="text-zinc-300">GOOGLE_DRIVE_CLIENT_SECRET</code>, and{" "}
          <code className="text-zinc-300">GOOGLE_DRIVE_REFRESH_TOKEN</code> to <code className="text-zinc-300">.env</code>{" "}
          to back up verification screenshots and recordings to Google Drive.
        </p>
      ) : (
        <div className="flex flex-col gap-3 text-xs">
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5">
            <dt className="text-zinc-500">Status</dt>
            <dd className={status.ok ? "text-emerald-300" : "text-rose-300"}>
              {status.ok ? "Connected" : "Error"}
            </dd>
            <dt className="text-zinc-500">Folder</dt>
            <dd className="min-w-0 truncate text-zinc-200">
              {status.folderUrl ? (
                <a href={status.folderUrl} target="_blank" rel="noreferrer" className="text-sky-300 hover:underline">
                  {status.folderName ?? "agent-media"}
                </a>
              ) : (
                status.folderName ?? "system-relay-agent/agent-media (created on first upload)"
              )}
            </dd>
            <dt className="text-zinc-500">Last checked</dt>
            <dd className="text-zinc-200">{status.checkedAt ? formatWhen(status.checkedAt) : "Not tested yet"}</dd>
          </dl>
          {status.error && <p role="alert" className="text-rose-300">{status.error}</p>}
          {error && <p role="alert" className="text-rose-300">{error}</p>}
          <div>
            <button
              type="button"
              onClick={() => void testConnection()}
              disabled={testing}
              className="rounded-lg border border-zinc-700 px-3 py-1.5 font-medium text-zinc-100 hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {testing ? "Testing…" : "Test connection"}
            </button>
          </div>
        </div>
      )}
    </Card>
  );
}

const QUOTA_STAGE_LABEL: Record<AdbStatusResponse["quotaStage"], string> = {
  ok: "Healthy (<12 GiB warn)",
  warn: "Warning (>=12 GiB)",
  prune: "Auto-prune active (>=16 GiB)",
  pause_index: "Indexing paused (>=18 GiB)",
  hard_stop: "Hard stop (>=19 GiB)"
};

function AdbStatusCard() {
  const [status, setStatus] = useState<AdbStatusResponse | null>(null);
  const [testing, setTesting] = useState(false);
  const [reindexing, setReindexing] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    void fetchAdbStatus(controller.signal)
      .then((res) => {
        if (!controller.signal.aborted) setStatus(res);
      })
      .catch(() => {});
    return () => controller.abort();
  }, []);

  // Refresh while index jobs run. Item counts come from the health check, so run one when the
  // jobs finish to show the final numbers.
  const indexActive = status?.jobs ? status.jobs.running + status.jobs.queued > 0 : false;
  const wasIndexActive = useRef(false);
  useEffect(() => {
    if (wasIndexActive.current && !indexActive) {
      void testAdbConnection()
        .then(setStatus)
        .catch(() => {});
    }
    wasIndexActive.current = indexActive;
    if (!indexActive) return;
    const timer = setInterval(() => {
      void fetchAdbStatus()
        .then(setStatus)
        .catch(() => {});
    }, 5_000);
    return () => clearInterval(timer);
  }, [indexActive]);

  const handleTest = async () => {
    setTesting(true);
    setError(null);
    setNotice(null);
    try {
      const next = await testAdbConnection();
      setStatus(next);
      setNotice(`ADB connection check: ${next.state}${next.latencyMs !== null ? ` (${next.latencyMs}ms)` : ""}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Connection test failed");
    } finally {
      setTesting(false);
    }
  };

  const handleReindex = async () => {
    setReindexing(true);
    setError(null);
    setNotice(null);
    try {
      const res = await triggerMemoryReindex();
      setNotice(
        res.queued
          ? "Queued full Second Brain reindex job."
          : res.counts
            ? `Reindexed ${res.counts.sessions} sessions, ${res.counts.docs} docs, ${res.counts.artifacts} artifacts, ${res.counts.verifications} verifications.`
            : "Reindex complete."
      );
      const refreshed = await fetchAdbStatus().catch(() => null);
      if (refreshed) setStatus(refreshed);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Reindex failed");
    } finally {
      setReindexing(false);
    }
  };

  if (!status) {
    return null;
  }

  const usedBytes = status.usedBytes ?? 0;
  const capBytes = status.capBytes || 20 * 1024 * 1024 * 1024;
  const percent = percentOf(usedBytes, capBytes);
  const healthBadgeClass =
    status.state === "ok"
      ? "text-emerald-300"
      : status.state === "degraded"
        ? "text-amber-300"
        : status.state === "stopped"
          ? "text-rose-300"
          : "text-zinc-400";

  const noticeClass =
    status.state === "ok"
      ? "text-emerald-300"
      : status.state === "off"
        ? "text-zinc-400"
        : "text-amber-300";

  return (
    <Card title="Oracle Autonomous AI DB & Second Brain">
      <div className="flex flex-col gap-3 text-xs">
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5">
          <dt className="text-zinc-500">Backend</dt>
          <dd className="font-mono text-zinc-200">{status.backend}</dd>
          <dt className="text-zinc-500">Status</dt>
          <dd className={`font-medium ${healthBadgeClass}`}>
            {status.state}
            {status.latencyMs !== null ? ` · ${status.latencyMs} ms` : ""}
            {status.degradedReason ? ` (${status.degradedReason})` : ""}
          </dd>
          <dt className="text-zinc-500">Embed model</dt>
          <dd className="font-mono text-zinc-300">
            {status.embedModel ?? (status.backend === "off" ? "Lexical fallback (ADB off)" : "Lexical / NONE")}
          </dd>
          <dt className="text-zinc-500">Quota stage</dt>
          <dd className="text-zinc-200">{QUOTA_STAGE_LABEL[status.quotaStage]}</dd>
          <dt className="text-zinc-500">Indexed items</dt>
          <dd className="font-mono tabular-nums text-zinc-200">
            {status.counts.items} items ({status.counts.brainNotes} Brain notes, {status.counts.edges} edges,{" "}
            {status.counts.historyRows} history rows)
          </dd>
          {status.jobs && status.backend !== "off" && (
            <>
              <dt className="text-zinc-500">Index jobs</dt>
              <dd className="text-zinc-200">
                {status.jobs.running + status.jobs.queued > 0
                  ? `${status.jobs.running} running · ${status.jobs.queued} queued`
                  : "Idle"}
                {status.jobs.failed > 0 && <span className="text-rose-300"> · {status.jobs.failed} failed</span>}
              </dd>
            </>
          )}
        </dl>

        {status.jobs?.lastError && (
          <p className="text-amber-300">Index job retrying after an error: {status.jobs.lastError}</p>
        )}

        {status.backend === "off" && (
          <p className="text-zinc-400">
            Oracle ADB is off (<code className="text-zinc-300">ADB_BACKEND=off</code>). Local SQLite FTS5 fallback
            search is active. Set <code className="text-zinc-300">ADB_BACKEND=oracle</code>,{" "}
            <code className="text-zinc-300">ADB_USER</code>, <code className="text-zinc-300">ADB_PASSWORD</code>, and{" "}
            <code className="text-zinc-300">ADB_CONNECT_STRING</code> in <code className="text-zinc-300">.env</code>{" "}
            and mount the wallet in <code className="text-zinc-300">deploy/docker-compose.prod.yml</code> to enable
            vector and graph memory.
          </p>
        )}

        {status.backend !== "off" && (
          <Meter
            label="ADB 20 GiB free-tier budget"
            percent={status.usedBytes !== null ? percent : null}
            detail={
              status.usedBytes !== null
                ? `${formatBytes(usedBytes)} / ${formatBytes(capBytes)}`
                : "Usage unknown"
            }
          />
        )}

        {notice && <p role="status" className={noticeClass}>{notice}</p>}
        {error && <p role="alert" className="text-rose-300">{error}</p>}

        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            disabled={testing || status.backend === "off"}
            onClick={() => void handleTest()}
            className="min-h-9 rounded-lg border border-zinc-700 px-3 py-1.5 font-medium text-zinc-100 hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {testing ? "Testing…" : "Test connection"}
          </button>
          <button
            type="button"
            disabled={reindexing || status.backend === "off"}
            onClick={() => void handleReindex()}
            className="min-h-9 rounded-lg border border-sky-500/40 bg-sky-500/15 px-3 py-1.5 font-medium text-sky-200 hover:bg-sky-500/25 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {reindexing ? "Reindexing…" : "Reindex all"}
          </button>
        </div>
      </div>
    </Card>
  );
}

function UsageHistoryTab() {
  const [days, setDays] = useState<7 | 30 | 90 | 365>(30);
  const [usage, setUsage] = useState<UsageHistoryResponse | null>(null);
  const [auditItems, setAuditItems] = useState<AuditHistoryItem[]>([]);
  const [auditSource, setAuditSource] = useState<"all" | AuditHistorySource>("all");
  const [auditRepo, setAuditRepo] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    void Promise.all([
      fetchUsageHistory(days, controller.signal),
      fetchAuditHistory(
        {
          source: auditSource,
          repo: auditRepo.trim() || undefined,
          limit: 100
        },
        controller.signal
      )
    ])
      .then(([u, a]) => {
        if (controller.signal.aborted) return;
        setUsage(u);
        setAuditItems(a.items);
        setLoading(false);
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        setError(err instanceof Error ? err.message : "Failed to load usage history");
        setLoading(false);
      });
    return () => controller.abort();
  }, [days, auditSource, auditRepo]);

  return (
    <div className="flex flex-col gap-3">
      <Card title="Usage History">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap gap-1" role="group" aria-label="Usage window">
            {([7, 30, 90, 365] as const).map((windowDays) => (
              <button
                key={windowDays}
                type="button"
                aria-pressed={days === windowDays}
                onClick={() => setDays(windowDays)}
                className={`min-h-8 rounded-lg px-2.5 py-1 text-xs font-medium transition ${
                  days === windowDays
                    ? "bg-sky-500/20 text-sky-200 border border-sky-500/40"
                    : "border border-zinc-800 bg-zinc-900 text-zinc-400 hover:text-zinc-200"
                }`}
              >
                {windowDays}d
              </button>
            ))}
          </div>
          {usage && (
            <div className="font-mono text-xs text-zinc-300 tabular-nums">
              {usage.totals.turns} turns · {usage.totals.totalTokens.toLocaleString()} tokens
            </div>
          )}
        </div>

        {error && <p role="alert" className="mb-2 text-xs text-rose-300">{error}</p>}
        {loading && !usage ? (
          <p className="text-xs text-zinc-500">Loading usage history…</p>
        ) : usage && usage.rows.length > 0 ? (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-zinc-800 text-[11px] text-zinc-500">
                  <th className="whitespace-nowrap py-1.5 pr-3">Day (UTC)</th>
                  <th className="whitespace-nowrap py-1.5 pr-3">Provider</th>
                  <th className="whitespace-nowrap py-1.5 pr-3">Model</th>
                  <th className="whitespace-nowrap py-1.5 pr-3 text-right">Turns</th>
                  <th className="whitespace-nowrap py-1.5 pr-3 text-right">In</th>
                  <th className="whitespace-nowrap py-1.5 pr-3 text-right">Out</th>
                  <th className="whitespace-nowrap py-1.5 text-right">Total</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-800/60 font-mono tabular-nums">
                {usage.rows.map((row) => (
                  <tr key={`${row.dayUtc}:${row.providerId}:${row.modelId ?? ""}`}>
                    <td className="whitespace-nowrap py-1.5 pr-3 text-zinc-300">{row.dayUtc}</td>
                    <td className="whitespace-nowrap py-1.5 pr-3 text-zinc-200">{row.providerId}</td>
                    <td className="whitespace-nowrap py-1.5 pr-3 text-zinc-400">{row.modelId ?? "default"}</td>
                    <td className="whitespace-nowrap py-1.5 pr-3 text-right text-zinc-300">{row.turns}</td>
                    <td className="whitespace-nowrap py-1.5 pr-3 text-right text-zinc-400">
                      {row.inputTokens.toLocaleString()}
                    </td>
                    <td className="whitespace-nowrap py-1.5 pr-3 text-right text-zinc-400">
                      {row.outputTokens.toLocaleString()}
                    </td>
                    <td className="whitespace-nowrap py-1.5 text-right text-zinc-100">
                      {row.totalTokens.toLocaleString()}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="text-xs text-zinc-500">No usage records for this window.</p>
        )}
      </Card>

      <Card title="Audit History">
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <select
            aria-label="Filter audit source"
            value={auditSource}
            onChange={(e) => setAuditSource(e.target.value as "all" | AuditHistorySource)}
            className="min-h-9 rounded-lg border border-zinc-700 bg-zinc-950 px-2.5 text-base text-zinc-200 sm:min-h-8 sm:text-xs"
          >
            <option value="all">All sources</option>
            <option value="approval">Approvals</option>
            <option value="git_action">Git actions</option>
            <option value="broker">Broker actions</option>
          </select>
          <input
            type="text"
            aria-label="Filter audit by repo"
            placeholder="Filter by repo…"
            value={auditRepo}
            onChange={(e) => setAuditRepo(e.target.value)}
            className="min-h-9 rounded-lg border border-zinc-700 bg-zinc-950 px-2.5 text-base text-zinc-200 placeholder:text-zinc-500 sm:min-h-8 sm:text-xs"
          />
        </div>
        {auditItems.length === 0 ? (
          <p className="text-xs text-zinc-500">No durable audit events recorded yet.</p>
        ) : (
          <ul className="divide-y divide-zinc-800/60 text-xs">
            {auditItems.map((item) => (
              <li key={`${item.source}:${item.id}`} className="flex flex-wrap items-baseline justify-between gap-2 py-2">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="rounded bg-zinc-800 px-1.5 py-0.5 font-mono text-[10px] text-zinc-300">
                      {item.source}
                    </span>
                    <span className="font-medium text-zinc-100">{item.action}</span>
                    <span className="rounded bg-sky-500/15 px-1.5 py-0.5 text-[10px] text-sky-200">
                      {item.decisionOrOutcome}
                    </span>
                    {item.repoName && (
                      <span className="font-mono text-[10px] text-zinc-400">{item.repoName}</span>
                    )}
                  </div>
                  <p className="mt-0.5 truncate text-[11px] text-zinc-400">{item.detailSummary}</p>
                </div>
                <span className="shrink-0 font-mono text-[10px] text-zinc-500 tabular-nums">
                  {formatWhen(item.createdAt)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}

export function MonitorView() {
  const [monitorTab, setMonitorTab] = useState<"system" | "history">("system");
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
    let timer: number | null = null;
    const start = () => {
      if (timer !== null || document.visibilityState === "hidden") return;
      void load();
      timer = window.setInterval(() => void load(), MONITOR_POLL_MS);
    };
    const stop = () => {
      if (timer !== null) window.clearInterval(timer);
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
      <div className="flex flex-wrap items-center justify-between gap-2 px-1">
        <div className="flex flex-wrap items-center gap-3">
          <h2 className="text-sm font-semibold text-zinc-100">Server monitor</h2>
          <div role="tablist" aria-label="Monitor sections" className="inline-flex rounded-xl border border-zinc-800 bg-zinc-950 p-0.5">
            <button
              type="button"
              role="tab"
              aria-selected={monitorTab === "system"}
              onClick={() => setMonitorTab("system")}
              className={`min-h-8 rounded-lg px-2.5 text-xs font-medium transition ${
                monitorTab === "system"
                  ? "bg-zinc-800 text-zinc-100"
                  : "text-zinc-400 hover:text-zinc-200"
              }`}
            >
              System
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={monitorTab === "history"}
              onClick={() => setMonitorTab("history")}
              className={`min-h-8 rounded-lg px-2.5 text-xs font-medium transition ${
                monitorTab === "history"
                  ? "bg-zinc-800 text-zinc-100"
                  : "text-zinc-400 hover:text-zinc-200"
              }`}
            >
              Usage History
            </button>
          </div>
        </div>
        {monitorTab === "system" && (
          <p className="text-[11px] text-zinc-500" aria-live="polite">
            {state.kind === "ready"
              ? state.error
                ? `Stale · ${state.error}`
                : `Updated ${new Date(state.data.sampledAt).toLocaleTimeString()} · every ${MONITOR_POLL_MS / 1000}s`
              : state.kind === "loading"
                ? "Loading…"
                : ""}
          </p>
        )}
      </div>

      {monitorTab === "history" ? (
        <UsageHistoryTab />
      ) : (
        <>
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
          <BenchmarkCard />
          <AdbStatusCard />
          <BackupsCard />
          <GoogleDriveCard />
          <AllowedHostsCard />
          <RelayAccessCard />
          <RepoImagesCard />
        </>
      )}
    </div>
  );
}
