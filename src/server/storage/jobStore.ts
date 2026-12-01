import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import type {
  StorageJobKind,
  StorageJobLane,
  StorageJobRecord,
  StorageJobState
} from "../../shared/storage.js";

/**
 * Plan 21: the `storage_jobs` outbox. Work is written here first and done by the storage worker,
 * so nothing is lost on a crash or deploy.
 */
export const STORAGE_JOBS_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS storage_jobs (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    target TEXT,
    lane TEXT NOT NULL CHECK (lane IN ('background', 'interactive')),
    state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'done', 'failed')),
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at TEXT NOT NULL,
    last_error TEXT,
    result_json TEXT,
    created_at TEXT NOT NULL,
    finished_at TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_storage_jobs_claim
    ON storage_jobs(lane, state, next_attempt_at);
  CREATE INDEX IF NOT EXISTS idx_storage_jobs_kind_finished
    ON storage_jobs(kind, state, finished_at);
`;

export interface EnqueueStorageJobInput {
  kind: StorageJobKind;
  target?: string | null;
  lane?: StorageJobLane;
}

export interface StorageJobStore {
  /** Queue a job, or return the one already queued/running for the same kind and target. */
  enqueue(input: EnqueueStorageJobInput, now?: Date): StorageJobRecord;
  /** Take the oldest due job in a lane and mark it running; null when none is due. */
  claim(lane: StorageJobLane, now?: Date): StorageJobRecord | null;
  complete(id: string, result: Record<string, unknown> | null, now?: Date): void;
  /** Record a failed attempt: retry at `retryAt`, or give up when it is null. */
  fail(id: string, error: string, retryAt: Date | null, now?: Date): StorageJobRecord | null;
  /** Make every queued job due now, so a manual run doesn't wait out a retry delay. */
  makeQueuedDue(now?: Date): number;
  /** After a restart, jobs left running go back to the queue. Returns how many. */
  requeueRunning(now?: Date): number;
  get(id: string): StorageJobRecord | null;
  lastDone(kind: StorageJobKind): StorageJobRecord | null;
  counts(): Record<StorageJobState, number>;
  recentFailed(limit: number): StorageJobRecord[];
  /** The newest error of a job that is still retrying. */
  lastRetryError(): string | null;
  /** Forget finished jobs older than the cutoff, keeping the newest done one of each kind. */
  pruneFinished(cutoff: Date): number;
}

interface StorageJobRow {
  id: string;
  kind: string;
  target: string | null;
  lane: string;
  state: string;
  attempts: number;
  next_attempt_at: string;
  last_error: string | null;
  result_json: string | null;
  created_at: string;
  finished_at: string | null;
}

function toRecord(row: StorageJobRow): StorageJobRecord {
  let result: Record<string, unknown> | null = null;
  if (row.result_json) {
    try {
      const parsed = JSON.parse(row.result_json) as unknown;
      result = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
    } catch {
      result = null;
    }
  }
  return {
    id: row.id,
    kind: row.kind as StorageJobKind,
    target: row.target,
    lane: row.lane as StorageJobLane,
    state: row.state as StorageJobState,
    attempts: row.attempts,
    nextAttemptAt: row.next_attempt_at,
    lastError: row.last_error,
    result,
    createdAt: row.created_at,
    finishedAt: row.finished_at
  };
}

export function createStorageJobStore(db: Database.Database): StorageJobStore {
  const getStmt = db.prepare("SELECT * FROM storage_jobs WHERE id = ?");
  const findOpenStmt = db.prepare(`
    SELECT * FROM storage_jobs
    WHERE kind = ? AND target IS ? AND state IN ('queued', 'running')
    ORDER BY created_at ASC LIMIT 1
  `);
  const insertStmt = db.prepare(`
    INSERT INTO storage_jobs (id, kind, target, lane, state, attempts, next_attempt_at, created_at)
    VALUES (@id, @kind, @target, @lane, 'queued', 0, @now, @now)
  `);
  const nextDueStmt = db.prepare(`
    SELECT * FROM storage_jobs
    WHERE lane = ? AND state = 'queued' AND next_attempt_at <= ?
    ORDER BY next_attempt_at ASC, created_at ASC, rowid ASC LIMIT 1
  `);
  const markRunningStmt = db.prepare("UPDATE storage_jobs SET state = 'running' WHERE id = ?");
  const completeStmt = db.prepare(`
    UPDATE storage_jobs
    SET state = 'done', attempts = attempts + 1, last_error = NULL, result_json = ?, finished_at = ?
    WHERE id = ?
  `);
  const retryStmt = db.prepare(`
    UPDATE storage_jobs
    SET state = 'queued', attempts = attempts + 1, last_error = ?, next_attempt_at = ?
    WHERE id = ?
  `);
  const giveUpStmt = db.prepare(`
    UPDATE storage_jobs
    SET state = 'failed', attempts = attempts + 1, last_error = ?, finished_at = ?
    WHERE id = ?
  `);
  const requeueStmt = db.prepare(
    "UPDATE storage_jobs SET state = 'queued', next_attempt_at = ? WHERE state = 'running'"
  );
  const makeDueStmt = db.prepare(
    "UPDATE storage_jobs SET next_attempt_at = ? WHERE state = 'queued' AND next_attempt_at > ?"
  );
  const lastDoneStmt = db.prepare(`
    SELECT * FROM storage_jobs WHERE kind = ? AND state = 'done'
    ORDER BY finished_at DESC LIMIT 1
  `);
  const countsStmt = db.prepare("SELECT state, COUNT(*) AS n FROM storage_jobs GROUP BY state");
  const recentFailedStmt = db.prepare(`
    SELECT * FROM storage_jobs WHERE state = 'failed' ORDER BY finished_at DESC LIMIT ?
  `);
  const lastRetryErrorStmt = db.prepare(`
    SELECT last_error FROM storage_jobs
    WHERE state IN ('queued', 'running') AND last_error IS NOT NULL
    ORDER BY next_attempt_at DESC LIMIT 1
  `);
  const pruneStmt = db.prepare(`
    DELETE FROM storage_jobs
    WHERE state IN ('done', 'failed') AND finished_at < @cutoff
      AND id NOT IN (
        SELECT id FROM storage_jobs j
        WHERE j.state = 'done' AND j.finished_at = (
          SELECT MAX(finished_at) FROM storage_jobs k WHERE k.kind = j.kind AND k.state = 'done'
        )
      )
  `);

  const get = (id: string): StorageJobRecord | null => {
    const row = getStmt.get(id) as StorageJobRow | undefined;
    return row ? toRecord(row) : null;
  };

  const enqueueTx = db.transaction((input: EnqueueStorageJobInput, nowIso: string) => {
    const target = input.target ?? null;
    const open = findOpenStmt.get(input.kind, target) as StorageJobRow | undefined;
    if (open) {
      return toRecord(open);
    }
    const id = randomUUID();
    insertStmt.run({ id, kind: input.kind, target, lane: input.lane ?? "background", now: nowIso });
    return get(id)!;
  });

  const claimTx = db.transaction((lane: StorageJobLane, nowIso: string) => {
    const row = nextDueStmt.get(lane, nowIso) as StorageJobRow | undefined;
    if (!row) {
      return null;
    }
    markRunningStmt.run(row.id);
    return toRecord({ ...row, state: "running" });
  });

  return {
    enqueue: (input, now = new Date()) => enqueueTx(input, now.toISOString()),
    claim: (lane, now = new Date()) => claimTx(lane, now.toISOString()),
    complete(id, result, now = new Date()) {
      completeStmt.run(result ? JSON.stringify(result) : null, now.toISOString(), id);
    },
    fail(id, error, retryAt, now = new Date()) {
      if (retryAt) {
        retryStmt.run(error, retryAt.toISOString(), id);
      } else {
        giveUpStmt.run(error, now.toISOString(), id);
      }
      return get(id);
    },
    requeueRunning: (now = new Date()) => requeueStmt.run(now.toISOString()).changes,
    get,
    lastDone(kind) {
      const row = lastDoneStmt.get(kind) as StorageJobRow | undefined;
      return row ? toRecord(row) : null;
    },
    counts() {
      const counts: Record<StorageJobState, number> = { queued: 0, running: 0, done: 0, failed: 0 };
      for (const row of countsStmt.all() as Array<{ state: StorageJobState; n: number }>) {
        counts[row.state] = row.n;
      }
      return counts;
    },
    makeQueuedDue(now = new Date()) {
      const iso = now.toISOString();
      return makeDueStmt.run(iso, iso).changes;
    },
    recentFailed: (limit) => (recentFailedStmt.all(limit) as StorageJobRow[]).map(toRecord),
    lastRetryError() {
      const row = lastRetryErrorStmt.get() as { last_error: string } | undefined;
      return row?.last_error ?? null;
    },
    pruneFinished: (cutoff) => pruneStmt.run({ cutoff: cutoff.toISOString() }).changes
  };
}
