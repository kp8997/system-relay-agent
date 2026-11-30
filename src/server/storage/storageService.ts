import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";
import type {
  StorageBackend,
  StorageJobKind,
  StorageJobLane,
  StorageJobRecord,
  StorageStatusResponse
} from "../../shared/storage.js";
import type { StorageJobStore } from "./jobStore.js";
import { putFileVerified, type ObjectStore } from "./objectStore.js";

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

export interface JobContext {
  store: ObjectStore;
  now: () => Date;
}

export type JobHandler = (job: StorageJobRecord, context: JobContext) => Promise<Record<string, unknown> | null>;

export interface StorageServiceOptions {
  backend: StorageBackend;
  /** Null when the backend is off. */
  store: ObjectStore | null;
  jobs: StorageJobStore;
  handlers: Partial<Record<StorageJobKind, JobHandler>>;
  backupHour: number;
  onGiveUp?: (job: StorageJobRecord) => void;
  now?: () => Date;
}

export interface StorageService {
  readonly enabled: boolean;
  /** Requeue interrupted jobs, catch up a missed backup, start the timers. */
  start(): void;
  stop(): void;
  /** Plan 20 drain: take no new jobs. An upload cut off by the restart is retried. */
  pause(): void;
  enqueue(kind: StorageJobKind, options?: { target?: string | null; lane?: StorageJobLane }): StorageJobRecord | null;
  /** Run due jobs now instead of waiting for the next poll. Resolves when both lanes are idle. */
  kick(): Promise<void>;
  status(): StorageStatusResponse;
}

export function retryDelayMs(failedAttempts: number): number {
  const index = Math.min(Math.max(failedAttempts, 1), RETRY_DELAYS_MS.length) - 1;
  return RETRY_DELAYS_MS[index]!;
}

/** The next time the clock reads `hour`:00 local time, strictly after `from`. */
export function nextRunAt(from: Date, hour: number): Date {
  const next = new Date(from);
  next.setHours(hour, 0, 0, 0);
  if (next.getTime() <= from.getTime()) {
    next.setDate(next.getDate() + 1);
  }
  return next;
}

function errorMessage(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.length > 500 ? `${text.slice(0, 499)}…` : text;
}

export function createStorageService(options: StorageServiceOptions): StorageService {
  const now = options.now ?? (() => new Date());
  const { jobs, store } = options;
  const enabled = options.backend !== "off" && store !== null;
  const busy: Record<StorageJobLane, Promise<void> | null> = { background: null, interactive: null };
  let paused = false;
  let stopped = false;
  let pollTimer: NodeJS.Timeout | null = null;
  let nightlyTimer: NodeJS.Timeout | null = null;
  let nextBackupAt: Date | null = null;

  const execute = async (job: StorageJobRecord) => {
    const handler = options.handlers[job.kind];
    if (!handler) {
      jobs.fail(job.id, `No handler for ${job.kind} yet`, null, now());
      return;
    }
    try {
      const result = await handler(job, { store: store!, now });
      jobs.complete(job.id, result, now());
    } catch (error) {
      const attempts = job.attempts + 1;
      const giveUp = attempts >= MAX_ATTEMPTS;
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
    if (!enabled || paused || stopped) {
      return Promise.resolve();
    }
    if (busy[lane]) {
      return busy[lane];
    }
    const run = (async () => {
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
    if (!enabled) {
      return null;
    }
    const job = jobs.enqueue({ kind, target: enqueueOptions.target ?? null, lane: enqueueOptions.lane }, now());
    void kick();
    return job;
  };

  const runNightly = () => {
    jobs.pruneFinished(new Date(now().getTime() - FINISHED_JOB_RETENTION_MS));
    enqueue("backup_db");
  };

  const scheduleNightly = () => {
    nextBackupAt = nextRunAt(now(), options.backupHour);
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
      const requeued = jobs.requeueRunning(now());
      if (requeued > 0) {
        console.log(`[storage] requeued ${requeued} job(s) interrupted by the last shutdown`);
      }
      const last = jobs.lastDone("backup_db");
      if (!last?.finishedAt || now().getTime() - Date.parse(last.finishedAt) > DAY_MS) {
        // The relay was down at backup time (or this is the first start): catch up now.
        enqueue("backup_db");
      }
      scheduleNightly();
      pollTimer = setInterval(() => void kick(), POLL_MS);
      pollTimer.unref?.();
      void kick();
    },

    stop() {
      stopped = true;
      if (pollTimer) clearInterval(pollTimer);
      if (nightlyTimer) clearTimeout(nightlyTimer);
    },

    pause() {
      paused = true;
    },

    enqueue,
    kick,

    status() {
      const last = enabled ? jobs.lastDone("backup_db") : null;
      const key = typeof last?.result?.key === "string" ? last.result.key : null;
      const size = typeof last?.result?.size === "number" ? last.result.size : null;
      return {
        backend: enabled ? options.backend : "off",
        location: enabled ? store!.location : null,
        lastBackup:
          last?.finishedAt && key !== null && size !== null
            ? { finishedAt: last.finishedAt, key, sizeBytes: size }
            : null,
        nextBackupAt: enabled && nextBackupAt ? nextBackupAt.toISOString() : null,
        counts: jobs.counts(),
        failed: jobs.recentFailed(5).map((job) => ({
          id: job.id,
          kind: job.kind,
          target: job.target,
          attempts: job.attempts,
          lastError: job.lastError,
          finishedAt: job.finishedAt
        })),
        lastError: jobs.lastRetryError()
      };
    }
  };
}

/** `backups/db/2026-11-30/relay-030000Z.db.gz` (UTC, so keys sort by time). */
export function databaseBackupKey(at: Date): string {
  const iso = at.toISOString();
  const date = iso.slice(0, 10);
  const time = iso.slice(11, 19).replace(/:/g, "");
  return `backups/db/${date}/relay-${time}Z.db.gz`;
}

/**
 * `backup_db`: SQLite's online backup API gives a consistent snapshot while the relay keeps
 * writing (copying the live file could catch a half-written page). Then gzip, upload, verify.
 */
export function createDatabaseBackupHandler(options: {
  backupTo: (destination: string) => Promise<void>;
  tempDir?: string;
}): JobHandler {
  return async (_job, { store, now }) => {
    const workDir = await fs.promises.mkdtemp(path.join(options.tempDir ?? os.tmpdir(), "relay-backup-"));
    try {
      const snapshot = path.join(workDir, "relay.db");
      const compressed = `${snapshot}.gz`;
      await options.backupTo(snapshot);
      await pipeline(fs.createReadStream(snapshot), createGzip({ level: 6 }), fs.createWriteStream(compressed));
      const key = databaseBackupKey(now());
      const meta = await putFileVerified(store, key, compressed);
      return { key, size: meta.size, sha256: meta.sha256 };
    } finally {
      await fs.promises.rm(workDir, { recursive: true, force: true });
    }
  };
}
