import type {
  StorageBackend,
  StorageJobKind,
  StorageJobLane,
  StorageJobRecord,
  StorageStatusResponse
} from "../../shared/storage.js";
import type { AdbJobsStatus } from "../../shared/memory.js";
import type { StorageJobStore } from "./jobStore.js";
import { hashFile, putFileVerified, type ObjectMeta, type ObjectStore } from "./objectStore.js";

/**
 * Plan 21: the storage worker and its nightly scheduler, in-process in the relay.
 *
 * - Two lanes: `background` (backups, archives; one job at a time) and `interactive` (restores),
 *   so a restore never waits behind an upload.
 * - Failed jobs retry with backoff; after MAX_ATTEMPTS the job is `failed` and `onGiveUp` fires.
 * - Jobs live in SQLite, so a crash or deploy loses nothing: running jobs are requeued on start.
 */

/** Delay before attempt n+1 after n failures; the last value repeats. */
export const RETRY_DELAYS_MS = [60_000, 5 * 60_000, 30 * 60_000, 2 * 3_600_000, 6 * 3_600_000];
export const MAX_ATTEMPTS = 8;
const POLL_MS = 30_000;
const FINISHED_JOB_RETENTION_MS = 30 * 24 * 3_600_000;
const DAY_MS = 24 * 3_600_000;

/** Default size cap: under the 20 GB Always Free Object Storage allowance. */
export const DEFAULT_STORAGE_MAX_BYTES = 15 * 1024 ** 3;

/** A failure that retrying can't fix (e.g. the size cap): the job fails at once, with an alert. */
export class StoragePermanentError extends Error {}

export interface JobContext {
  store: ObjectStore;
  now: () => Date;
  /**
   * Upload a local file and verify it, refusing (permanently) when the bucket would pass the
   * size cap. Every backup and archive upload goes through here.
   */
  upload(key: string, filePath: string, meta?: ObjectMeta): Promise<ObjectMeta>;
}

export type JobHandler = (job: StorageJobRecord, context: JobContext) => Promise<Record<string, unknown> | null>;

export interface StorageServiceOptions {
  backend: StorageBackend;
  /** Null when the backend is off. */
  store: ObjectStore | null;
  jobs: StorageJobStore;
  handlers: Partial<Record<StorageJobKind, JobHandler>>;
  backupHour: number;
  /** IANA time zone the backup hour is read in (e.g. "Asia/Singapore"); null = server time. */
  backupTimeZone?: string | null;
  /** Bucket size cap in bytes; uploads that would pass it fail. */
  maxBytes?: number;
  /** Plan 21: nightly targets after `backup_db`. */
  nightlyTargets?: () => Array<{ kind: StorageJobKind; target: string }>;
  /** Plan 32: enable background ADB jobs even when object storage backups are off. */
  adbEnabled?: boolean;
  /** Plan 32: nightly ADB jobs (`adb_export_history`, `adb_rollup_usage`, `adb_health_check`). */
  nightlyAdbTargets?: () => Array<{ kind: StorageJobKind; target: string }>;
  /** Plan 26: also back up the database every this many hours (0 = only with the nightly set). */
  databaseEveryHours?: number;
  /** Sessions to archive tonight (queued after `prune`). */
  archiveCandidates?: () => string[];
  onGiveUp?: (job: StorageJobRecord) => void;
  /** On start, before any job runs: remove what a killed job left behind (work files, helpers). */
  cleanup?: () => Promise<void>;
  now?: () => Date;
}

export interface StorageService {
  readonly enabled: boolean;
  /** Requeue interrupted jobs, catch up a missed backup, start the timers. */
  start(): void;
  stop(): void;
  /** Plan 20 drain: take no new jobs. An upload cut off by the restart is retried. */
  pause(): void;
  enqueue(
    kind: StorageJobKind,
    options?: { target?: string | null; lane?: StorageJobLane; runNow?: boolean }
  ): StorageJobRecord | null;
  /** "Back up now": queue the nightly set (without the restore test). Returns the database job. */
  backupNow(): StorageJobRecord | null;
  /**
   * Restore an archived session ahead of everything else (interactive lane) and wait for it.
   * Resolves with the finished job, or null when off or after `timeoutMs`.
   */
  restoreSession(sessionId: string, timeoutMs: number): Promise<StorageJobRecord | null>;
  /** Run due jobs now instead of waiting for the next poll. Resolves when both lanes are idle. */
  kick(): Promise<void>;
  status(): StorageStatusResponse;
  /** Brain (`adb_*`) jobs in the shared queue, for the ADB card. */
  adbJobs(): AdbJobsStatus;
}

export function retryDelayMs(failedAttempts: number): number {
  const index = Math.min(Math.max(failedAttempts, 1), RETRY_DELAYS_MS.length) - 1;
  return RETRY_DELAYS_MS[index]!;
}

/** How far `timeZone`'s wall clock is ahead of UTC at `at`, in ms. */
function zoneOffsetMs(at: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric"
  }).formatToParts(at);
  const part = (type: string) => Number(parts.find((item) => item.type === type)?.value);
  const wall = Date.UTC(part("year"), part("month") - 1, part("day"), part("hour"), part("minute"), part("second"));
  return wall - Math.floor(at.getTime() / 1000) * 1000;
}

/**
 * The next time the clock reads `hour`:00, strictly after `from`: in `timeZone` when given,
 * else in server time.
 */
export function nextRunAt(from: Date, hour: number, timeZone?: string | null): Date {
  if (!timeZone) {
    const next = new Date(from);
    next.setHours(hour, 0, 0, 0);
    if (next.getTime() <= from.getTime()) {
      next.setDate(next.getDate() + 1);
    }
    return next;
  }
  // Today's date on the zone's clock, at `hour`:00 there; then tomorrow if that has passed.
  const wallNow = new Date(from.getTime() + zoneOffsetMs(from, timeZone));
  for (let dayOffset = 0; dayOffset <= 2; dayOffset += 1) {
    const wallTarget = Date.UTC(wallNow.getUTCFullYear(), wallNow.getUTCMonth(), wallNow.getUTCDate() + dayOffset, hour);
    const guess = new Date(wallTarget - zoneOffsetMs(new Date(wallTarget), timeZone));
    const at = new Date(wallTarget - zoneOffsetMs(guess, timeZone));
    if (at.getTime() > from.getTime()) {
      return at;
    }
  }
  throw new Error(`Could not schedule ${hour}:00 in ${timeZone}`);
}

/** The day of the week (0 = Sunday) at `at`: in `timeZone` when given, else in server time. */
export function dayOfWeek(at: Date, timeZone?: string | null): number {
  return timeZone ? new Date(at.getTime() + zoneOffsetMs(at, timeZone)).getUTCDay() : at.getDay();
}

function errorMessage(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.length > 500 ? `${text.slice(0, 499)}…` : text;
}

export function createStorageService(options: StorageServiceOptions): StorageService {
  const now = options.now ?? (() => new Date());
  const { jobs, store } = options;
  const backupEnabled = options.backend !== "off" && store !== null;
  const adbEnabled = Boolean(options.adbEnabled);
  const enabled = backupEnabled || adbEnabled;
  const busy: Record<StorageJobLane, Promise<void> | null> = { background: null, interactive: null };
  let paused = false;
  let stopped = false;
  /** False while start-up cleanup runs: no job may start until the leftovers are gone. */
  let ready = true;
  let pollTimer: NodeJS.Timeout | null = null;
  let nightlyTimer: NodeJS.Timeout | null = null;
  let databaseTimer: NodeJS.Timeout | null = null;
  let nextBackupAt: Date | null = null;
  const maxBytes = options.maxBytes ?? DEFAULT_STORAGE_MAX_BYTES;
  let usage: { bytes: number; measuredAt: string } | null = null;

  const measureUsage = async (): Promise<number> => {
    const objects = await store!.list("");
    const bytes = objects.reduce((total, object) => total + object.size, 0);
    usage = { bytes, measuredAt: now().toISOString() };
    return bytes;
  };

  const upload = async (key: string, filePath: string, known?: ObjectMeta): Promise<ObjectMeta> => {
    // A helper container that packed the file already hashed it, so the relay doesn't reread it.
    const { size } = known ?? (await hashFile(filePath));
    const used = await measureUsage();
    if (used + size > maxBytes) {
      throw new StoragePermanentError(
        `Skipped ${key}: the bucket would reach ${formatGiB(used + size)}, over the ${formatGiB(maxBytes)} cap (STORAGE_MAX_BYTES)`
      );
    }
    const meta = await putFileVerified(store!, key, filePath, known);
    usage = { bytes: used + meta.size, measuredAt: now().toISOString() };
    return meta;
  };

  const execute = async (job: StorageJobRecord) => {
    const handler = options.handlers[job.kind];
    if (!handler) {
      jobs.fail(job.id, `No handler for ${job.kind} yet`, null, now());
      return;
    }
    try {
      const result = await handler(job, { store: store!, now, upload });
      jobs.complete(job.id, result, now());
    } catch (error) {
      const attempts = job.attempts + 1;
      const giveUp = attempts >= MAX_ATTEMPTS || error instanceof StoragePermanentError;
      const retryAt = giveUp ? null : new Date(now().getTime() + retryDelayMs(attempts));
      const updated = jobs.fail(job.id, errorMessage(error), retryAt, now());
      console.warn(
        `[storage] ${job.kind}${job.target ? ` ${job.target}` : ""} failed (attempt ${attempts}): ${errorMessage(error)}`
      );
      if (giveUp && updated) {
        options.onGiveUp?.(updated);
      }
    }
  };

  const drainLane = (lane: StorageJobLane): Promise<void> => {
    if (!enabled || paused || stopped || !ready) {
      return Promise.resolve();
    }
    if (busy[lane]) {
      return busy[lane];
    }
    const run = (async () => {
      // Yield first: if the lane has nothing to do, this function would otherwise finish (and
      // clear `busy`) before `busy[lane] = run` below, leaving the lane marked busy forever.
      await Promise.resolve();
      try {
        for (;;) {
          if (paused || stopped) {
            return;
          }
          const job = jobs.claim(lane, now());
          if (!job) {
            return;
          }
          await execute(job);
        }
      } catch (error) {
        // Bookkeeping failed (e.g. the database closed during shutdown). The job is still
        // marked running, so the next start requeues it.
        console.warn(`[storage] ${lane} worker stopped: ${errorMessage(error)}`);
      } finally {
        busy[lane] = null;
      }
    })();
    busy[lane] = run;
    return run;
  };

  const kick = async () => {
    await Promise.all([drainLane("interactive"), drainLane("background")]);
  };

  const enqueue: StorageService["enqueue"] = (kind, enqueueOptions = {}) => {
    const isAdbJob = kind.startsWith("adb_");
    if (isAdbJob ? !adbEnabled : !backupEnabled) {
      return null;
    }
    const job = jobs.enqueue(
      {
        kind,
        target: enqueueOptions.target ?? null,
        lane: enqueueOptions.lane,
        ...(enqueueOptions.runNow ? { runNow: true } : {})
      },
      now()
    );
    void kick();
    return job;
  };

  /** Queue the nightly set. Jobs in a lane run in queue order, so `prune` comes last. */
  const queueBackupSet = () => {
    const databaseJob = enqueue("backup_db");
    for (const { kind, target } of options.nightlyTargets?.() ?? []) {
      enqueue(kind, { target });
    }
    enqueue("prune");
    return databaseJob;
  };

  const runNightly = () => {
    jobs.pruneFinished(new Date(now().getTime() - FINISHED_JOB_RETENTION_MS));
    if (backupEnabled) {
      queueBackupSet();
      for (const sessionId of options.archiveCandidates?.() ?? []) {
        enqueue("archive_session", { target: sessionId });
      }
      if (dayOfWeek(now(), options.backupTimeZone) === 0) {
        enqueue("restore_test");
      }
    }
    if (adbEnabled) {
      for (const { kind, target } of options.nightlyAdbTargets?.() ?? []) {
        enqueue(kind, { target });
      }
    }
  };

  const restoreSession: StorageService["restoreSession"] = async (sessionId, timeoutMs) => {
    const queued = enqueue("restore_session", { target: sessionId, lane: "interactive" });
    if (!queued) {
      return null;
    }
    // Wall-clock wait (not the injectable clock): this is how long the caller is willing to block.
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const job = jobs.get(queued.id);
      if (!job || job.state === "done" || job.state === "failed") {
        return job;
      }
      if (job.state === "queued" && job.attempts > 0) {
        // Failed once and waiting for a retry: report it now rather than block for minutes.
        return job;
      }
      if (Date.now() >= deadline) {
        return null;
      }
      void kick();
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  };

  const scheduleNightly = () => {
    nextBackupAt = nextRunAt(now(), options.backupHour, options.backupTimeZone);
    nightlyTimer = setTimeout(() => {
      runNightly();
      scheduleNightly();
    }, nextBackupAt.getTime() - now().getTime());
    nightlyTimer.unref?.();
  };

  return {
    enabled,

    start() {
      if (!enabled) {
        return;
      }
      ready = !options.cleanup;
      const { requeued, failed } = jobs.requeueRunning(now());
      if (requeued > 0) {
        console.log(`[storage] requeued ${requeued} job(s) interrupted by the last shutdown`);
      }
      for (const job of failed) {
        console.warn(`[storage] ${job.kind}${job.target ? ` ${job.target}` : ""} failed: ${job.lastError}`);
        options.onGiveUp?.(job);
      }
      // `prune` runs only with the nightly set (the database is also backed up on its own).
      if (backupEnabled) {
        const last = jobs.lastDone("prune");
        if (!last?.finishedAt || now().getTime() - Date.parse(last.finishedAt) > DAY_MS) {
          // The relay was down at backup time (or this is the first start): catch up now.
          runNightly();
        }
      } else if (adbEnabled) {
        const lastAdb = jobs.lastDone("adb_health_check");
        if (!lastAdb?.finishedAt || now().getTime() - Date.parse(lastAdb.finishedAt) > DAY_MS) {
          for (const { kind, target } of options.nightlyAdbTargets?.() ?? []) {
            enqueue(kind, { target });
          }
        }
      }
      scheduleNightly();
      const everyHours = options.databaseEveryHours ?? 0;
      if (backupEnabled && everyHours > 0) {
        databaseTimer = setInterval(() => enqueue("backup_db"), everyHours * 3_600_000);
        databaseTimer.unref?.();
      }
      // Clean up first, so no job starts while leftovers from a killed run are being removed.
      const cleaned = (options.cleanup?.() ?? Promise.resolve()).catch((error: unknown) => {
        console.warn(`[storage] cleanup on start failed: ${errorMessage(error)}`);
      });
      void cleaned.then(() => {
        ready = true;
        if (stopped) return;
        pollTimer = setInterval(() => void kick(), POLL_MS);
        pollTimer.unref?.();
        void kick();
      });
    },

    stop() {
      stopped = true;
      if (pollTimer) clearInterval(pollTimer);
      if (nightlyTimer) clearTimeout(nightlyTimer);
      if (databaseTimer) clearInterval(databaseTimer);
    },

    pause() {
      paused = true;
    },

    enqueue,
    backupNow: () => {
      if (!backupEnabled) {
        return null;
      }
      // A manual backup should not wait out the retry delay of a job that failed earlier.
      jobs.makeQueuedDue(now());
      return queueBackupSet();
    },
    restoreSession,
    kick,

    adbJobs() {
      const counts = jobs.counts("adb");
      return {
        running: counts.running,
        queued: counts.queued,
        failed: counts.failed,
        lastError: jobs.lastRetryError("adb")
      };
    },

    status() {
      const last = backupEnabled ? jobs.lastDone("backup_db") : null;
      const key = typeof last?.result?.key === "string" ? last.result.key : null;
      const size = typeof last?.result?.size === "number" ? last.result.size : null;
      // One full backup: the parts queued in the same run as that database backup (a run
      // queues them together). A part dropped from the set, or one from an older run, doesn't count.
      const runAt = last?.createdAt ? Date.parse(last.createdAt) : 0;
      const setSize = backupEnabled
        ? jobs
            .lastDoneEach(["backup_db", "backup_volume", "backup_workspace"])
            .filter((job) => Math.abs(Date.parse(job.createdAt) - runAt) < 60_000)
            .reduce((total, job) => total + (typeof job.result?.size === "number" ? job.result.size : 0), 0)
        : 0;
      return {
        backend: backupEnabled ? options.backend : "off",
        location: backupEnabled ? store!.location : null,
        lastBackup:
          last?.finishedAt && key !== null && size !== null
            ? { finishedAt: last.finishedAt, key, sizeBytes: size, setSizeBytes: Math.max(setSize, size) }
            : null,
        nextBackupAt: backupEnabled && nextBackupAt ? nextBackupAt.toISOString() : null,
        // Brain index jobs share this queue; they are shown on the ADB card (adbJobs), not here.
        counts: jobs.counts("backup"),
        failed: jobs.recentFailed(5, "backup").map((job) => ({
          id: job.id,
          kind: job.kind,
          target: job.target,
          attempts: job.attempts,
          lastError: job.lastError,
          finishedAt: job.finishedAt
        })),
        lastError: jobs.lastRetryError("backup"),
        usage: backupEnabled && usage ? { ...usage, capBytes: maxBytes } : null
      };
    }
  };
}

function formatGiB(bytes: number): string {
  return `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
}
