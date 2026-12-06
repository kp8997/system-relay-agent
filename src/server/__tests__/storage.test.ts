import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { gunzipSync } from "node:zlib";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRelayApp } from "../app.js";
import { loadStorageConfig, type ServerConfig } from "../config.js";
import { createDatabase, type RelayDatabase } from "../db.js";
import { createFsObjectStore, putFileVerified, type ObjectStore } from "../storage/objectStore.js";
import { createStorageService, MAX_ATTEMPTS, nextRunAt, retryDelayMs } from "../storage/storageService.js";
import { createDatabaseBackupHandler, databaseBackupKey } from "../storage/backupJobs.js";
import type { StorageStatusResponse } from "../../shared/storage.js";

const tempDirs: string[] = [];
const databases: RelayDatabase[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-storage-"));
  tempDirs.push(dir);
  return dir;
}

function openDb(file = ":memory:"): RelayDatabase {
  const db = createDatabase(file);
  databases.push(db);
  return db;
}

afterEach(() => {
  for (const db of databases.splice(0)) db.close();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const at = (iso: string) => new Date(iso);

describe("storage job store", () => {
  it("returns the open job instead of queueing a duplicate for the same kind and target", () => {
    const { storageJobs } = openDb();
    const first = storageJobs.enqueue({ kind: "backup_db" });
    const second = storageJobs.enqueue({ kind: "backup_db" });
    expect(second.id).toBe(first.id);
    const other = storageJobs.enqueue({ kind: "archive_session", target: "s1" });
    expect(other.id).not.toBe(first.id);
  });

  it("makes a queued job due now when the same job is requested manually (runNow)", () => {
    // A failed reindex waiting hours on its retry delay ignored new "Reindex all" clicks.
    const { storageJobs } = openDb();
    const t0 = at("2026-12-04T08:00:00Z");
    const job = storageJobs.enqueue({ kind: "adb_reindex_all", target: "all" }, t0);
    storageJobs.claim("background", t0);
    storageJobs.fail(job.id, "ORA-40284: model does not exist", at("2026-12-04T10:00:00Z"), t0);

    const t1 = at("2026-12-04T09:00:00Z");
    expect(storageJobs.enqueue({ kind: "adb_reindex_all", target: "all" }, t1).nextAttemptAt).toBe(
      "2026-12-04T10:00:00.000Z"
    );
    const expedited = storageJobs.enqueue({ kind: "adb_reindex_all", target: "all", runNow: true }, t1);
    expect(expedited).toMatchObject({ id: job.id, state: "queued", attempts: 1, nextAttemptAt: t1.toISOString() });
    expect(storageJobs.claim("background", t1)?.id).toBe(job.id);
  });

  it("separates backup and Brain (adb_*) jobs, and hides the error of a job running again", () => {
    // A running reindex showed as "Backing up…" with its previous attempt's error on the Backups card.
    const { storageJobs } = openDb();
    const t0 = at("2026-12-04T08:00:00Z");
    const reindex = storageJobs.enqueue({ kind: "adb_reindex_all", target: "all" }, t0);
    storageJobs.claim("background", t0);
    storageJobs.fail(reindex.id, "ORA-03146", at("2026-12-04T09:00:00Z"), t0);
    storageJobs.enqueue({ kind: "backup_db" }, t0);

    expect(storageJobs.counts("backup")).toMatchObject({ queued: 1, running: 0 });
    expect(storageJobs.counts("adb")).toMatchObject({ queued: 1, running: 0 });
    expect(storageJobs.counts()).toMatchObject({ queued: 2 });
    expect(storageJobs.lastRetryError("backup")).toBeNull();
    expect(storageJobs.lastRetryError("adb")).toBe("ORA-03146");

    const t1 = at("2026-12-04T09:00:00Z");
    expect(storageJobs.claim("background", t1)?.kind).toBe("backup_db");
    expect(storageJobs.claim("background", t1)?.id).toBe(reindex.id);
    expect(storageJobs.counts("adb")).toMatchObject({ running: 1, queued: 0 });
    expect(storageJobs.lastRetryError("adb")).toBeNull();
  });

  it("claims due jobs per lane, oldest first, and skips jobs waiting for a retry", () => {
    const { storageJobs } = openDb();
    const now = at("2026-11-30T03:00:00Z");
    const a = storageJobs.enqueue({ kind: "backup_db" }, now);
    const restore = storageJobs.enqueue({ kind: "restore_session", target: "s1", lane: "interactive" }, now);
    expect(storageJobs.claim("interactive", now)?.id).toBe(restore.id);
    expect(storageJobs.claim("background", now)?.id).toBe(a.id);
    expect(storageJobs.claim("background", now)).toBeNull();

    storageJobs.fail(a.id, "network down", at("2026-11-30T03:01:00Z"), now);
    expect(storageJobs.claim("background", at("2026-11-30T03:00:30Z"))).toBeNull();
    const retried = storageJobs.claim("background", at("2026-11-30T03:01:00Z"));
    expect(retried).toMatchObject({ id: a.id, attempts: 1, lastError: "network down", state: "running" });
  });

  it("requeues jobs left running by a restart", () => {
    const { storageJobs } = openDb();
    const job = storageJobs.enqueue({ kind: "backup_db" });
    storageJobs.claim("background");
    expect(storageJobs.requeueRunning()).toEqual({ requeued: 1, failed: [] });
    expect(storageJobs.get(job.id)?.state).toBe("queued");
  });

  it("fails a job the second time a restart cuts it off, instead of running it again", () => {
    // Plan 26: a backup that kept getting the relay OOM-killed was requeued on every start.
    const { storageJobs } = openDb();
    const job = storageJobs.enqueue({ kind: "backup_workspace", target: "context" });
    storageJobs.claim("background");
    expect(storageJobs.requeueRunning().requeued).toBe(1);
    storageJobs.claim("background");
    const { requeued, failed } = storageJobs.requeueRunning();
    expect(requeued).toBe(0);
    expect(failed).toEqual([expect.objectContaining({ id: job.id, state: "failed" })]);
    expect(failed[0]?.lastError).toMatch(/may be what is crashing the relay/);
    expect(storageJobs.claim("background")).toBeNull();
  });

  it("prunes old finished jobs but keeps the newest successful one of each kind", () => {
    const { storageJobs } = openDb();
    const old = at("2026-09-01T00:00:00Z");
    const oldest = storageJobs.enqueue({ kind: "backup_db" }, old);
    storageJobs.claim("background", old);
    storageJobs.complete(oldest.id, { key: "a" }, old);
    const newest = storageJobs.enqueue({ kind: "backup_db" }, at("2026-09-02T00:00:00Z"));
    storageJobs.claim("background", at("2026-09-02T00:00:00Z"));
    storageJobs.complete(newest.id, { key: "b" }, at("2026-09-02T00:00:00Z"));

    expect(storageJobs.pruneFinished(at("2026-11-01T00:00:00Z"))).toBe(1);
    expect(storageJobs.get(oldest.id)).toBeNull();
    expect(storageJobs.lastDone("backup_db")?.id).toBe(newest.id);
  });
});

describe("fs object store", () => {
  it("stores, verifies, lists and deletes objects, and rejects keys that escape the root", async () => {
    const store = createFsObjectStore(tempDir());
    const source = path.join(tempDir(), "file.bin");
    fs.writeFileSync(source, "hello backup");

    const meta = await putFileVerified(store, "backups/db/2026-11-30/a.gz", source);
    expect(meta.size).toBe(12);
    expect(await store.head("backups/db/2026-11-30/a.gz")).toEqual({ size: 12, sha256: meta.sha256 });
    expect((await store.list("backups/")).map((o) => o.key)).toEqual(["backups/db/2026-11-30/a.gz"]);
    expect(await store.list("archive/")).toEqual([]);

    const chunks: Buffer[] = [];
    for await (const chunk of await store.get("backups/db/2026-11-30/a.gz")) chunks.push(chunk as Buffer);
    expect(Buffer.concat(chunks).toString()).toBe("hello backup");

    await store.delete("backups/db/2026-11-30/a.gz");
    expect(await store.head("backups/db/2026-11-30/a.gz")).toBeNull();
    await expect(store.put("../escape", Readable.from(["x"]), { sha256: "", size: 1 })).rejects.toThrow(
      /Invalid object key/
    );
  });

  it("fails the upload check when the stored bytes differ", async () => {
    const inner = createFsObjectStore(tempDir());
    const lossy: ObjectStore = {
      ...inner,
      put: (key, _body, meta) => inner.put(key, Readable.from(["truncated"]), meta)
    };
    const source = path.join(tempDir(), "file.bin");
    fs.writeFileSync(source, "the full content");
    await expect(putFileVerified(lossy, "k", source)).rejects.toThrow(/Upload check failed/);
  });
});

describe("storage service", () => {
  it("backs up a consistent, restorable copy of the database", async () => {
    const dir = tempDir();
    const db = openDb(path.join(dir, "relay.db"));
    db.createSession({ title: "Kept in the backup" });
    const store = createFsObjectStore(path.join(dir, "bucket"));
    const now = at("2026-11-30T03:00:05Z");
    const service = createStorageService({
      backend: "fs",
      store,
      jobs: db.storageJobs,
      backupHour: 3,
      handlers: { backup_db: createDatabaseBackupHandler({ backupTo: (dest) => db.backupTo(dest), tempDir: dir }) },
      now: () => now
    });

    service.enqueue("backup_db");
    await service.kick();

    const status = service.status();
    expect(status.counts.done).toBe(1);
    expect(status.lastBackup?.key).toBe("backups/db/2026-11-30/relay-030005Z.db.gz");

    const restoredPath = path.join(dir, "restored.db");
    const gz = fs.readFileSync(path.join(dir, "bucket", "backups", "db", "2026-11-30", "relay-030005Z.db.gz"));
    fs.writeFileSync(restoredPath, gunzipSync(gz));
    const restored = new Database(restoredPath, { readonly: true });
    try {
      expect(restored.prepare("PRAGMA integrity_check").pluck().get()).toBe("ok");
      expect(restored.prepare("SELECT title FROM sessions").pluck().all()).toEqual(["Kept in the backup"]);
    } finally {
      restored.close();
    }
    // Temp snapshot files are cleaned up.
    expect(fs.readdirSync(dir).filter((name) => name.startsWith("relay-backup-"))).toEqual([]);
  });

  it("retries with backoff and gives up after the last attempt with an alert", async () => {
    const db = openDb();
    let clock = at("2026-11-30T03:00:00Z").getTime();
    const onGiveUp = vi.fn();
    const service = createStorageService({
      backend: "fs",
      store: createFsObjectStore(tempDir()),
      jobs: db.storageJobs,
      backupHour: 3,
      handlers: { backup_db: async () => Promise.reject(new Error("bucket unreachable")) },
      onGiveUp,
      now: () => new Date(clock)
    });

    const job = service.enqueue("backup_db")!;
    await service.kick();
    let record = db.storageJobs.get(job.id)!;
    expect(record).toMatchObject({ state: "queued", attempts: 1, lastError: "bucket unreachable" });
    expect(Date.parse(record.nextAttemptAt) - clock).toBe(60_000);
    expect(service.status().lastError).toBe("bucket unreachable");

    for (let attempt = 2; attempt <= MAX_ATTEMPTS; attempt++) {
      clock = Date.parse(record.nextAttemptAt);
      await service.kick();
      record = db.storageJobs.get(job.id)!;
    }
    expect(record).toMatchObject({ state: "failed", attempts: MAX_ATTEMPTS });
    expect(onGiveUp).toHaveBeenCalledTimes(1);
    expect(service.status().failed[0]).toMatchObject({ kind: "backup_db", lastError: "bucket unreachable" });
  });

  it("runs a manual backup right away even when a failed job is waiting out its retry delay", async () => {
    const db = openDb();
    const clock = at("2026-11-30T03:00:00Z").getTime();
    let healthy = false;
    const backup = vi.fn(async () => {
      if (!healthy) {
        throw new Error("sign-in failed");
      }
      return null;
    });
    const service = createStorageService({
      backend: "fs",
      store: createFsObjectStore(tempDir()),
      jobs: db.storageJobs,
      backupHour: 3,
      handlers: { backup_db: backup, prune: async () => null },
      now: () => new Date(clock)
    });

    const job = service.enqueue("backup_db")!;
    await service.kick();
    expect(db.storageJobs.get(job.id)).toMatchObject({ state: "queued", lastError: "sign-in failed" });

    healthy = true;
    service.backupNow();
    await service.kick();
    expect(db.storageJobs.get(job.id)).toMatchObject({ state: "done", lastError: null });
  });

  it("does nothing while off, and takes no new jobs once paused for a drain", async () => {
    const db = openDb();
    const off = createStorageService({ backend: "off", store: null, jobs: db.storageJobs, backupHour: 3, handlers: {} });
    off.start();
    expect(off.enqueue("backup_db")).toBeNull();
    expect(off.status()).toMatchObject({ backend: "off", location: null, nextBackupAt: null });

    const handler = vi.fn(async () => null);
    const on = createStorageService({
      backend: "fs",
      store: createFsObjectStore(tempDir()),
      jobs: db.storageJobs,
      backupHour: 3,
      handlers: { backup_db: handler }
    });
    on.pause();
    on.enqueue("backup_db");
    await on.kick();
    expect(handler).not.toHaveBeenCalled();
    expect(db.storageJobs.counts().queued).toBe(1);
  });

  it("still runs jobs queued after a check that found nothing to do", async () => {
    const db = openDb();
    const handler = vi.fn(async () => null);
    const svc = createStorageService({
      backend: "fs",
      store: createFsObjectStore(tempDir()),
      jobs: db.storageJobs,
      backupHour: 3,
      handlers: { backup_db: handler, restore_session: handler }
    });
    // An idle poll on both lanes (what the 30 s timer does when nothing is queued).
    await svc.kick();
    svc.enqueue("backup_db");
    svc.enqueue("restore_session", { target: "s1", lane: "interactive" });
    await svc.kick();
    expect(handler).toHaveBeenCalledTimes(2);
    expect(db.storageJobs.counts()).toMatchObject({ done: 2, queued: 0 });
  });

  it("catches up on start when the last backup is over a day old", async () => {
    const db = openDb();
    const handler = vi.fn(async () => ({ key: "k", size: 1 }));
    const service = createStorageService({
      backend: "fs",
      store: createFsObjectStore(tempDir()),
      jobs: db.storageJobs,
      backupHour: 3,
      handlers: { backup_db: handler }
    });
    service.start();
    await service.kick();
    service.stop();
    expect(handler).toHaveBeenCalledTimes(1);
    expect(service.status().nextBackupAt).not.toBeNull();
  });

  it("cleans up before any job runs on start, and alerts for a job that keeps dying with the relay", async () => {
    const db = openDb();
    const order: string[] = [];
    let finishCleanup!: () => void;
    const cleanup = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          order.push("cleanup started");
          finishCleanup = () => {
            order.push("cleanup done");
            resolve();
          };
        })
    );
    const onGiveUp = vi.fn();
    const stuck = db.storageJobs.enqueue({ kind: "backup_workspace", target: "big" });
    db.storageJobs.claim("background");
    db.storageJobs.requeueRunning();
    db.storageJobs.claim("background");
    const service = createStorageService({
      backend: "fs",
      store: createFsObjectStore(tempDir()),
      jobs: db.storageJobs,
      backupHour: 3,
      cleanup,
      onGiveUp,
      handlers: {
        backup_db: async () => {
          order.push("backup_db");
          return { key: "k", size: 1 };
        }
      }
    });
    service.start();
    await service.kick();
    expect(order).toEqual(["cleanup started"]);
    finishCleanup();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await service.kick();
    service.stop();
    expect(order).toEqual(["cleanup started", "cleanup done", "backup_db"]);
    expect(onGiveUp).toHaveBeenCalledWith(expect.objectContaining({ id: stuck.id, state: "failed" }));
  });
});

describe("database every few hours (plan 26)", () => {
  it("queues a database backup every N hours, besides the nightly set", async () => {
    // The clock is faked too, and set well away from the nightly hour: with a real clock the
    // nightly timer re-fires inside the faked 6 h when CI runs shortly before 03:00.
    vi.useFakeTimers({ toFake: ["setInterval", "setTimeout", "clearInterval", "clearTimeout", "Date"] });
    vi.setSystemTime(new Date("2026-12-01T05:00:00Z"));
    try {
      const db = openDb();
      const handler = vi.fn(async () => ({ key: "k", size: 1 }));
      const service = createStorageService({
        backend: "fs",
        store: createFsObjectStore(tempDir()),
        jobs: db.storageJobs,
        backupHour: 3,
        backupTimeZone: "UTC",
        databaseEveryHours: 6,
        handlers: { backup_db: handler, prune: async () => null }
      });
      service.start();
      await service.kick();
      expect(handler).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(6 * 3_600_000);
      await service.kick();
      expect(handler).toHaveBeenCalledTimes(2);
      service.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("weekly restore test", () => {
  // Fire the nightly timer once at 03:00 in `timeZone`, starting an hour before it.
  async function nightlyRestoreTestQueued(startIso: string, timeZone: string): Promise<boolean> {
    vi.useFakeTimers({ toFake: ["setInterval", "setTimeout", "clearInterval", "clearTimeout", "Date"] });
    vi.setSystemTime(new Date(startIso));
    try {
      const db = openDb();
      const service = createStorageService({
        backend: "fs",
        store: createFsObjectStore(tempDir()),
        jobs: db.storageJobs,
        backupHour: 3,
        backupTimeZone: timeZone,
        handlers: {}
      });
      service.start();
      service.pause();
      await vi.advanceTimersByTimeAsync(2 * 3_600_000);
      service.stop();
      return db.storageJobs.recent(100).some((job) => job.kind === "restore_test");
    } finally {
      vi.useRealTimers();
    }
  }

  it("decides 'Sunday' on the backup time zone's clock, not the server's", async () => {
    // Sunday 03:00 in Kiritimati (UTC+14) is Saturday 13:00 UTC.
    expect(await nightlyRestoreTestQueued("2026-12-05T12:00:00Z", "Pacific/Kiritimati")).toBe(true);
    // Monday 03:00 in Singapore (UTC+8) is Sunday 19:00 UTC.
    expect(await nightlyRestoreTestQueued("2026-12-06T18:00:00Z", "Asia/Singapore")).toBe(false);
  });
});

describe("storage helpers", () => {
  it("schedules the next run at the backup hour, tomorrow once it has passed", () => {
    const from = new Date(2026, 10, 30, 2, 59);
    expect(nextRunAt(from, 3)).toEqual(new Date(2026, 10, 30, 3, 0));
    expect(nextRunAt(new Date(2026, 10, 30, 3, 0), 3)).toEqual(new Date(2026, 11, 1, 3, 0));
  });

  it("reads the backup hour in a named time zone", () => {
    // 03:00 in Singapore (UTC+8) is 19:00 UTC the day before.
    expect(nextRunAt(at("2026-12-01T08:40:00Z"), 3, "Asia/Singapore")).toEqual(at("2026-12-01T19:00:00Z"));
    expect(nextRunAt(at("2026-12-01T18:59:59Z"), 3, "Asia/Singapore")).toEqual(at("2026-12-01T19:00:00Z"));
    expect(nextRunAt(at("2026-12-01T19:00:00Z"), 3, "Asia/Singapore")).toEqual(at("2026-12-02T19:00:00Z"));
    // Across a daylight-saving change: still 03:00 on the local clock.
    expect(nextRunAt(at("2026-03-28T12:00:00Z"), 3, "Europe/Berlin")).toEqual(at("2026-03-29T01:00:00Z"));
    expect(nextRunAt(at("2026-03-29T12:00:00Z"), 3, "Europe/Berlin")).toEqual(at("2026-03-30T01:00:00Z"));
  });

  it("backs off 1 min, 5 min, 30 min, 2 h, then every 6 h", () => {
    expect([1, 2, 3, 4, 5, 7].map(retryDelayMs)).toEqual([
      60_000, 300_000, 1_800_000, 7_200_000, 21_600_000, 21_600_000
    ]);
  });

  it("names database backups by UTC date and time", () => {
    expect(databaseBackupKey(at("2026-11-30T03:00:05.123Z"))).toBe("backups/db/2026-11-30/relay-030005Z.db.gz");
  });

  it("reads storage settings from the environment", () => {
    expect(loadStorageConfig({})).toMatchObject({ backend: "off", ociBucket: "relay-backups", backupHour: 3 });
    expect(loadStorageConfig({ STORAGE_BACKEND: "OCI", OCI_REGION: "ap-singapore-1" })).toMatchObject({
      backend: "oci",
      ociRegion: "ap-singapore-1"
    });
    expect(() => loadStorageConfig({ STORAGE_BACKEND: "s3" })).toThrow(/STORAGE_BACKEND/);
    expect(() => loadStorageConfig({ STORAGE_BACKUP_HOUR: "24" })).toThrow(/STORAGE_BACKUP_HOUR/);
    expect(loadStorageConfig({})).toMatchObject({ backupTimeZone: null, partMaxBytes: 1024 ** 3, workVolume: null });
    expect(
      loadStorageConfig({
        STORAGE_BACKUP_TIMEZONE: "Asia/Singapore",
        STORAGE_PART_MAX_BYTES: "500MB",
        STORAGE_WORK_VOLUME: "system-relay-data"
      })
    ).toMatchObject({ backupTimeZone: "Asia/Singapore", partMaxBytes: 500 * 1024 ** 2, workVolume: "system-relay-data" });
    expect(() => loadStorageConfig({ STORAGE_BACKUP_TIMEZONE: "Mars/Olympus" })).toThrow(/STORAGE_BACKUP_TIMEZONE/);
    expect(loadStorageConfig({}).databaseEveryHours).toBe(0);
    expect(loadStorageConfig({ STORAGE_DB_BACKUP_HOURS: "6" }).databaseEveryHours).toBe(6);
  });
});

describe("storage API", () => {
  const auth = { "Tailscale-User-Login": "owner@example.com" };
  const baseConfig = {
    host: "127.0.0.1",
    port: 8787,
    dbPath: ":memory:",
    reposRoot: "./workspace/repos",
    auth: { allowedTailscaleUser: "owner@example.com", isProduction: false, devAuthBypass: false, devAuthUser: "dev@local" },
    runtimeMode: "fake-acp"
  } as ServerConfig;

  it("reports backups as off and refuses Back up now when no store is configured", async () => {
    const db = openDb();
    const app = createRelayApp({ config: baseConfig, db, objectStore: null });
    const status = (await (await app.request("/api/storage/status", { headers: auth })).json()) as StorageStatusResponse;
    expect(status.backend).toBe("off");
    const backup = await app.request("/api/storage/backup-now", { method: "POST", headers: auth });
    expect(backup.status).toBe(409);
  });

  it("backs up on start and on Back up now, and shows the result in the status", async () => {
    const dir = tempDir();
    const db = openDb(path.join(dir, "relay.db"));
    const app = createRelayApp({
      config: { ...baseConfig, storage: { ...loadStorageConfig({}), backend: "fs" } },
      db,
      objectStore: createFsObjectStore(path.join(dir, "bucket"))
    });
    expect((await app.request("/api/storage/status")).status).toBe(401);

    const readStatus = async () =>
      (await (await app.request("/api/storage/status", { headers: auth })).json()) as StorageStatusResponse;
    const idle = async () => {
      const status = await readStatus();
      expect(status.counts.queued + status.counts.running).toBe(0);
      return status;
    };
    // Start-up cleanup runs before the first job (plan 26), so allow for a loaded machine.
    await vi.waitFor(async () => expect((await idle()).lastBackup).not.toBeNull(), { timeout: 5_000 });
    const doneAfterStart = (await readStatus()).counts.done;

    const backup = await app.request("/api/storage/backup-now", { method: "POST", headers: auth });
    expect(backup.status).toBe(202);
    await vi.waitFor(async () => expect((await idle()).counts.done).toBeGreaterThan(doneAfterStart), {
      timeout: 5_000
    });
    const status = await readStatus();
    expect(status.backend).toBe("fs");
    expect(status.counts.failed).toBe(0);
    expect(status.usage?.bytes).toBeGreaterThan(0);
  });

  it("leaves other relays' backup folders alone when its database is in memory", async () => {
    // Parallel test workers share os.tmpdir()/relay-backup-work. A start-up sweep there deleted
    // another instance's half-built archive; that backup failed and waited a minute to retry.
    const shared = path.join(os.tmpdir(), "relay-backup-work");
    fs.mkdirSync(shared, { recursive: true });
    const inProgress = fs.mkdtempSync(path.join(shared, "relay-backup-"));
    try {
      const db = openDb();
      const app = createRelayApp({
        config: { ...baseConfig, storage: { ...loadStorageConfig({}), backend: "fs" } },
        db,
        objectStore: createFsObjectStore(tempDir())
      });
      await vi.waitFor(
        async () => {
          const status = (await (await app.request("/api/storage/status", { headers: auth })).json()) as StorageStatusResponse;
          expect(status.lastBackup).not.toBeNull();
        },
        { timeout: 10_000 }
      );
      expect(fs.existsSync(inProgress)).toBe(true);
    } finally {
      fs.rmSync(inProgress, { recursive: true, force: true });
    }
  }, 15_000);

  it("reports the last backup as the whole set, not just the database", async () => {
    // Plan 26: the Monitor said "4.1 MiB" for a backup that put about 27 MiB in the bucket.
    const db = openDb();
    const sizes: Record<string, number> = { db: 4_300_000, vol: 15_700_000, ws: 7_800_000 };
    const service = createStorageService({
      backend: "fs",
      store: createFsObjectStore(tempDir()),
      jobs: db.storageJobs,
      backupHour: 3,
      nightlyTargets: () => [
        { kind: "backup_volume", target: "agy" },
        { kind: "backup_workspace", target: "skills" }
      ],
      handlers: {
        backup_db: async () => ({ key: "backups/db/x", size: sizes.db }),
        backup_volume: async () => ({ key: "backups/volumes/x", size: sizes.vol }),
        backup_workspace: async () => ({ key: "backups/workspace/x", size: sizes.ws }),
        prune: async () => null
      }
    });
    // A part the previous run had but this one dropped (plan 27: session_attachments) doesn't count.
    const earlier = new Date(Date.now() - 2 * 3_600_000);
    const dropped = db.storageJobs.enqueue({ kind: "backup_workspace", target: "session_attachments" }, earlier);
    db.storageJobs.complete(dropped.id, { key: "backups/workspace/old", size: 7_000_000 }, earlier);
    service.backupNow();
    await service.kick();
    expect(service.status().lastBackup).toMatchObject({ setSizeBytes: 27_800_000 });
  });

  it("copies an image to the bucket when its message is sent, once, and deletes it with the session", async () => {
    const dir = tempDir();
    const reposRoot = path.join(dir, "repos");
    fs.mkdirSync(path.join(reposRoot, "alpha", ".git"), { recursive: true });
    const db = openDb(path.join(dir, "relay.db"));
    const store = createFsObjectStore(path.join(dir, "bucket"));
    const app = createRelayApp({
      config: {
        ...baseConfig,
        reposRoot,
        sessionAttachmentsRoot: path.join(dir, "attachments"),
        storage: { ...loadStorageConfig({}), backend: "fs" }
      },
      db,
      objectStore: store
    });
    const json = { ...auth, "Content-Type": "application/json" };
    const created = await app.request("/api/sessions", { method: "POST", headers: json, body: JSON.stringify({ repoName: "alpha" }) });
    const sessionId = ((await created.json()) as { session: { id: string } }).session.id;
    const tinyPng = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64"
    );
    const form = new FormData();
    form.append("file", new File([new Uint8Array(tinyPng)], "screen.png", { type: "image/png" }));
    const uploaded = await app.request(`/api/sessions/${sessionId}/attachments`, { method: "POST", headers: auth, body: form });
    const { attachment } = (await uploaded.json()) as { attachment: { id: string } };

    const sent = await app.request(`/api/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: json,
      body: JSON.stringify({ content: "look", attachmentIds: [attachment.id] })
    });
    expect(sent.status).toBe(202);
    await vi.waitFor(async () => expect(await store.list(`attachments/${sessionId}/`)).toHaveLength(1));
    const [object] = await store.list(`attachments/${sessionId}/`);
    expect(object!.key).toMatch(new RegExp(`^attachments/${sessionId}/${attachment.id}\\.`));

    await vi.waitFor(() =>
      expect(db.listEventsAfter(sessionId).some((event) => event.type === "turn_done")).toBe(true)
    );
    const deleted = await app.request(`/api/sessions/${sessionId}`, { method: "DELETE", headers: auth });
    expect(deleted.status).toBe(200);
    await vi.waitFor(async () => expect(await store.list(`attachments/${sessionId}/`)).toEqual([]));
  });

  it("keeps status().backend as 'off' while running adb_* jobs when STORAGE_BACKEND=off and adbEnabled=true (Plan 32)", async () => {
    const db = openDb();
    let handledHealth = 0;
    const service = createStorageService({
      backend: "off",
      store: null,
      jobs: db.storageJobs,
      backupHour: 3,
      adbEnabled: true,
      handlers: {
        adb_health_check: async () => {
          handledHealth += 1;
          return { key: "adb:health", size: 0 };
        }
      }
    });
    expect(service.status().backend).toBe("off");

    service.enqueue("adb_health_check", { target: "health" });
    await service.kick();
    expect(handledHealth).toBe(1);
    expect(service.status().backend).toBe("off");
  });
});
