import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseByteSize } from "../config.js";
import { createDatabase, type RelayDatabase } from "../db.js";
import {
  backupKey,
  createDatabaseBackupHandler,
  createDockerVolumeTar,
  createPruneHandler,
  createRestoreTestHandler,
  createVolumeBackupHandler,
  createWorkspaceBackupHandler,
  localDirectoryTar,
  selectDatesToKeep
} from "../storage/backupJobs.js";
import { createFsObjectStore, hashFile, type ObjectStore } from "../storage/objectStore.js";
import { createStorageService, type JobHandler } from "../storage/storageService.js";
import type { StorageJobKind } from "../../shared/storage.js";

const tempDirs: string[] = [];
const databases: RelayDatabase[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-backup-jobs-"));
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

/** Days before `end`, newest first, as YYYY-MM-DD. */
function days(end: string, count: number): string[] {
  const start = new Date(`${end}T00:00:00Z`);
  return Array.from({ length: count }, (_, index) => {
    const day = new Date(start);
    day.setUTCDate(start.getUTCDate() - index);
    return day.toISOString().slice(0, 10);
  });
}

async function putText(store: ObjectStore, key: string, text: string): Promise<void> {
  await store.put(key, Readable.from([text]), { sha256: "", size: text.length });
}

function service(options: {
  store: ObjectStore;
  db: RelayDatabase;
  handlers: Partial<Record<StorageJobKind, JobHandler>>;
  maxBytes?: number;
  nightlyTargets?: () => Array<{ kind: StorageJobKind; target: string }>;
  onGiveUp?: () => void;
  now?: () => Date;
}) {
  return createStorageService({
    backend: "fs",
    store: options.store,
    jobs: options.db.storageJobs,
    backupHour: 3,
    handlers: options.handlers,
    ...(options.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {}),
    ...(options.nightlyTargets ? { nightlyTargets: options.nightlyTargets } : {}),
    ...(options.onGiveUp ? { onGiveUp: options.onGiveUp } : {}),
    ...(options.now ? { now: options.now } : {})
  });
}

describe("retention", () => {
  it("keeps 7 daily, then the newest of 4 weeks and 6 months: at most 17 sets", () => {
    const all = days("2026-11-30", 240); // eight months of nightly backups
    const keep = selectDatesToKeep(all);
    expect(keep.size).toBeLessThanOrEqual(17);
    // The newest 7 days.
    for (const date of days("2026-11-30", 7)) expect(keep.has(date)).toBe(true);
    // Newest date of each of the last 4 ISO weeks (Mondays start weeks; 2026-11-30 is a Monday).
    for (const date of ["2026-11-29", "2026-11-22", "2026-11-15"]) expect(keep.has(date)).toBe(true);
    // Newest date of each of the last 6 months.
    for (const date of ["2026-10-31", "2026-09-30", "2026-08-31", "2026-07-31", "2026-06-30"]) {
      expect(keep.has(date)).toBe(true);
    }
    expect(keep.has("2026-05-31")).toBe(false);
    expect(keep.has("2026-11-20")).toBe(false);
  });

  it("keeps everything while there are fewer backups than the policy allows", () => {
    expect([...selectDatesToKeep(["2026-11-30", "2026-11-29", "not-a-date"])].sort()).toEqual([
      "2026-11-29",
      "2026-11-30"
    ]);
  });

  it("prunes each backup folder on its own and never touches archives", async () => {
    const db = openDb();
    const store = createFsObjectStore(tempDir());
    for (const date of days("2026-11-30", 40)) {
      await putText(store, `backups/db/${date}/relay-030000Z.db.gz`, "db");
      await putText(store, `backups/volumes/${date}/claude-030000Z.tar.gz`, "vol");
    }
    // A workspace folder with only a few days of history keeps all of them.
    for (const date of days("2026-11-30", 3)) {
      await putText(store, `backups/workspace/${date}/skills-030000Z.tar.gz`, "ws");
    }
    await putText(store, "archive/sessions/s1.tar.gz", "archived");

    const svc = service({ store, db, handlers: { prune: createPruneHandler() } });
    svc.enqueue("prune");
    await svc.kick();

    const remainingDb = await store.list("backups/db/");
    expect(remainingDb.length).toBe(selectDatesToKeep(days("2026-11-30", 40)).size);
    expect(remainingDb.length).toBeLessThan(40);
    expect((await store.list("backups/volumes/")).length).toBe(remainingDb.length);
    expect((await store.list("backups/workspace/")).length).toBe(3);
    expect(await store.head("archive/sessions/s1.tar.gz")).not.toBeNull();
    expect(db.storageJobs.lastDone("prune")?.result).toMatchObject({ deleted: 2 * (40 - remainingDb.length) });
  });
});

describe("size cap", () => {
  it("refuses an upload that would pass the cap, without retrying, and alerts once", async () => {
    const dir = tempDir();
    const db = openDb(path.join(dir, "relay.db"));
    const store = createFsObjectStore(path.join(dir, "bucket"));
    await putText(store, "backups/db/2026-11-29/relay-030000Z.db.gz", "x".repeat(900));
    const onGiveUp = vi.fn();
    const svc = service({
      store,
      db,
      maxBytes: 1000,
      onGiveUp,
      handlers: { backup_db: createDatabaseBackupHandler({ backupTo: (dest) => db.backupTo(dest), tempDir: dir }) }
    });

    const job = svc.enqueue("backup_db")!;
    await svc.kick();

    expect(db.storageJobs.get(job.id)).toMatchObject({ state: "failed", attempts: 1 });
    expect(db.storageJobs.get(job.id)?.lastError).toMatch(/over the 0\.00 GiB cap/);
    expect(onGiveUp).toHaveBeenCalledTimes(1);
    expect((await store.list("backups/")).length).toBe(1);
    expect(svc.status().usage).toMatchObject({ bytes: 900, capBytes: 1000 });
  });

  it("reads size limits like 15GB or 500MB", () => {
    expect(parseByteSize("15GB", "X")).toBe(15 * 1024 ** 3);
    expect(parseByteSize("500 MB", "X")).toBe(500 * 1024 ** 2);
    expect(parseByteSize("1.5g", "X")).toBe(1.5 * 1024 ** 3);
    expect(parseByteSize("2048", "X")).toBe(2048);
    expect(() => parseByteSize("lots", "STORAGE_MAX_BYTES")).toThrow(/STORAGE_MAX_BYTES/);
    expect(() => parseByteSize("0", "X")).toThrow();
  });
});

describe("volume and workspace backups", () => {
  const at = new Date("2026-11-30T03:00:07Z");

  it("uploads a volume archive under backups/volumes and refuses unsafe volume names", async () => {
    const db = openDb();
    const store = createFsObjectStore(tempDir());
    const tar = vi.fn(async (_volume: string, destination: string) => {
      fs.writeFileSync(destination, gzipSync("tar bytes"));
    });
    const svc = service({ store, db, now: () => at, handlers: { backup_volume: createVolumeBackupHandler({ tar }) } });

    svc.enqueue("backup_volume", { target: "system-relay-claude-config" });
    const unsafe = svc.enqueue("backup_volume", { target: "x; rm -rf /" })!;
    await svc.kick();

    expect(tar).toHaveBeenCalledWith("system-relay-claude-config", expect.any(String));
    expect(tar).toHaveBeenCalledTimes(1);
    expect(await store.head(backupKey("volumes", "system-relay-claude-config", at, "tar.gz"))).not.toBeNull();
    expect(backupKey("volumes", "v", at, "tar.gz")).toBe("backups/volumes/2026-11-30/v-030007Z.tar.gz");
    expect(db.storageJobs.get(unsafe.id)).toMatchObject({ state: "failed", attempts: 1 });
  });

  it("tars a volume read-only in a helper container with no network", async () => {
    const dir = tempDir();
    const fakeDocker = path.join(dir, "docker");
    const argsFile = path.join(dir, "args");
    fs.writeFileSync(fakeDocker, `#!/bin/sh\necho "$@" > "${argsFile}"\nprintf 'archive-bytes'\n`, { mode: 0o755 });
    const tar = createDockerVolumeTar({ dockerBin: fakeDocker, image: "system-relay-sandbox:latest", uid: 1001, gid: 1001 });

    const destination = path.join(dir, "out.tar.gz");
    await tar("system-relay-gemini-oauth", destination);

    expect(fs.readFileSync(destination, "utf8")).toBe("archive-bytes");
    const args = fs.readFileSync(argsFile, "utf8");
    expect(args).toContain("--network none");
    expect(args).toContain("-v system-relay-gemini-oauth:/h:ro");
    expect(args).toContain("--user 1001:1001");
    expect(args).toContain("tar -czf - -C /h .");
  });

  it("archives workspace folders with tar, and skips a folder that doesn't exist", async () => {
    const dir = tempDir();
    const skills = path.join(dir, "skills");
    fs.mkdirSync(path.join(skills, "my-skill"), { recursive: true });
    fs.writeFileSync(path.join(skills, "my-skill", "SKILL.md"), "# skill");
    const db = openDb();
    const store = createFsObjectStore(path.join(dir, "bucket"));
    const svc = service({
      store,
      db,
      now: () => at,
      handlers: {
        backup_workspace: createWorkspaceBackupHandler({
          parts: () => ({ skills, context: path.join(dir, "missing") }),
          tar: localDirectoryTar
        })
      }
    });

    svc.enqueue("backup_workspace", { target: "skills" });
    svc.enqueue("backup_workspace", { target: "context" });
    await svc.kick();

    const key = backupKey("workspace", "skills", at, "tar.gz");
    const archive = path.join(dir, "bucket", ...key.split("/"));
    expect(execFileSync("tar", ["-tzf", archive], { encoding: "utf8" })).toContain("my-skill/SKILL.md");
    expect(db.storageJobs.counts()).toMatchObject({ done: 2, failed: 0 });
    expect(await store.list("backups/workspace/2026-11-30/context")).toEqual([]);
  });
});

describe("nightly set", () => {
  it("runs the database first, then volumes and workspace parts, then prune", async () => {
    const db = openDb();
    const order: string[] = [];
    const record = (label: string): JobHandler => async (job) => {
      order.push(job.target ? `${label}:${job.target}` : label);
      return null;
    };
    const svc = service({
      store: createFsObjectStore(tempDir()),
      db,
      nightlyTargets: () => [
        { kind: "backup_volume", target: "claude" },
        { kind: "backup_workspace", target: "skills" }
      ],
      handlers: {
        backup_db: record("db"),
        backup_volume: record("volume"),
        backup_workspace: record("workspace"),
        prune: record("prune")
      }
    });

    svc.backupNow();
    await svc.kick();
    expect(order).toEqual(["db", "volume:claude", "workspace:skills", "prune"]);
  });
});

describe("restore test", () => {
  it("restores the newest database backup and checks its integrity", async () => {
    const dir = tempDir();
    const db = openDb(path.join(dir, "relay.db"));
    db.createSession({ title: "one" });
    const store = createFsObjectStore(path.join(dir, "bucket"));
    let clock = new Date("2026-11-29T03:00:00Z");
    const svc = service({
      store,
      db,
      now: () => clock,
      handlers: {
        backup_db: createDatabaseBackupHandler({ backupTo: (dest) => db.backupTo(dest), tempDir: dir }),
        restore_test: createRestoreTestHandler({ tempDir: dir })
      }
    });
    svc.enqueue("backup_db");
    await svc.kick();
    db.createSession({ title: "two" });
    clock = new Date("2026-11-30T03:00:00Z");
    svc.enqueue("backup_db");
    svc.enqueue("restore_test");
    await svc.kick();

    expect(db.storageJobs.lastDone("restore_test")?.result).toMatchObject({
      key: "backups/db/2026-11-30/relay-030000Z.db.gz",
      integrity: "ok",
      sessions: 2
    });
  });

  it("fails when the newest backup is not a database", async () => {
    const dir = tempDir();
    const db = openDb();
    const store = createFsObjectStore(path.join(dir, "bucket"));
    const junk = path.join(dir, "junk.gz");
    fs.writeFileSync(junk, gzipSync("not a sqlite file"));
    await store.put("backups/db/2026-11-30/relay-030000Z.db.gz", fs.createReadStream(junk), await hashFile(junk));
    const svc = service({ store, db, handlers: { restore_test: createRestoreTestHandler({ tempDir: dir }) } });

    const job = svc.enqueue("restore_test")!;
    await svc.kick();
    expect(db.storageJobs.get(job.id)?.state).toBe("queued");
    expect(db.storageJobs.get(job.id)?.lastError).toBeTruthy();
  });
});
