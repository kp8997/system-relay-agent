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
  attachmentKey,
  createAttachmentBackupHandler,
  createAttachmentSweepHandler,
  createDockerPacker,
  createPruneHandler,
  createRestoreTestHandler,
  createVolumeBackupHandler,
  createWorkspaceBackupHandler,
  localPacker,
  removeStaleWorkDirs,
  selectionArgs,
  skillsBackupSelection,
  selectDatesToKeep,
  type Packer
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

  it("keeps only the newest copy of each part per day (plan 26: retries filled one day 4-5 times)", async () => {
    const db = openDb();
    const store = createFsObjectStore(tempDir());
    for (const time of ["030000", "075246", "091614", "190001"]) {
      await putText(store, `backups/db/2026-12-01/relay-${time}Z.db.gz`, "db");
      await putText(store, `backups/volumes/2026-12-01/system-relay-gemini-oauth-${time}Z.tar.gz`, "vol");
    }
    await putText(store, "backups/volumes/2026-12-01/system-relay-claude-config-092426Z.tar.gz", "vol");
    await putText(store, "backups/db/2026-11-30/relay-085036Z.db.gz", "db");
    await putText(store, "backups/db/2026-11-30/relay-030000Z.db.gz", "db");

    const svc = service({ store, db, handlers: { prune: createPruneHandler() } });
    svc.enqueue("prune");
    await svc.kick();

    expect((await store.list("backups/")).map((object) => object.key).sort()).toEqual([
      "backups/db/2026-11-30/relay-085036Z.db.gz",
      "backups/db/2026-12-01/relay-190001Z.db.gz",
      "backups/volumes/2026-12-01/system-relay-claude-config-092426Z.tar.gz",
      "backups/volumes/2026-12-01/system-relay-gemini-oauth-190001Z.tar.gz"
    ]);
    expect(db.storageJobs.lastDone("prune")?.result).toMatchObject({ deleted: 7 });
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
    const pack = vi.fn<Packer>(async (_source, destination) => {
      fs.writeFileSync(destination, gzipSync("tar bytes"));
      return hashFile(destination);
    });
    const svc = service({ store, db, now: () => at, handlers: { backup_volume: createVolumeBackupHandler({ pack }) } });

    svc.enqueue("backup_volume", { target: "system-relay-claude-config" });
    const unsafe = svc.enqueue("backup_volume", { target: "x; rm -rf /" })!;
    await svc.kick();

    expect(pack).toHaveBeenCalledWith({ volume: "system-relay-claude-config" }, expect.any(String), 1024 ** 3);
    expect(pack).toHaveBeenCalledTimes(1);
    expect(await store.head(backupKey("volumes", "system-relay-claude-config", at, "tar.gz"))).not.toBeNull();
    expect(backupKey("volumes", "v", at, "tar.gz")).toBe("backups/volumes/2026-11-30/v-030007Z.tar.gz");
    expect(db.storageJobs.get(unsafe.id)).toMatchObject({ state: "failed", attempts: 1 });
  });

  it("packs in a capped helper container that writes into the data volume and reports size and checksum", async () => {
    const dir = tempDir();
    // As in production: the volume is mounted at the data folder, work folders sit inside it.
    const dataDir = path.join(dir, "data");
    const workDir = path.join(dataDir, "backup-work");
    fs.mkdirSync(path.join(workDir, "relay-backup-abc"), { recursive: true });
    const fakeDocker = path.join(dir, "docker");
    const argsFile = path.join(dir, "args");
    const sha = "a".repeat(64);
    fs.writeFileSync(fakeDocker, `#!/bin/sh\nprintf '%s\\n' "$@" > "${argsFile}"\necho "1234 ${sha}"\n`, { mode: 0o755 });
    const pack = createDockerPacker({
      dockerBin: fakeDocker,
      image: "system-relay-sandbox:latest",
      uid: 1001,
      gid: 1001,
      volumeMountPath: dataDir,
      workVolume: "system-relay-data"
    });

    const packed = await pack(
      { volume: "system-relay-gemini-oauth" },
      path.join(workDir, "relay-backup-abc", "volume.tar.gz"),
      1024
    );

    expect(packed).toEqual({ size: 1234, sha256: sha });
    const args = fs.readFileSync(argsFile, "utf8").split("\n");
    const pairs = args.slice(0, -1).map((arg, index) => `${arg} ${args[index + 1]}`);
    expect(pairs).toEqual(
      expect.arrayContaining([
        "--network none",
        "--memory 512m",
        "--cpus 1",
        "--user 1001:1001",
        "--label system-relay.storage-helper=1",
        "-v system-relay-gemini-oauth:/src:ro",
        "-v system-relay-data:/work",
        "-e MAX_BYTES=1024",
        "-e OUT=/work/backup-work/relay-backup-abc/volume.tar.gz",
        "-e MODE=all"
      ])
    );
    await expect(pack({ volume: "v" }, path.join(dir, "elsewhere.tar.gz"), 1024)).rejects.toThrow(/outside the data volume/);
  });

  it("refuses a source over the size limit without retrying", async () => {
    const dir = tempDir();
    const fakeDocker = path.join(dir, "docker");
    fs.writeFileSync(fakeDocker, `#!/bin/sh\necho 7623566950\nexit 64\n`, { mode: 0o755 });
    const workDir = path.join(dir, "work");
    const db = openDb();
    const svc = service({
      store: createFsObjectStore(path.join(dir, "bucket")),
      db,
      now: () => at,
      handlers: {
        backup_volume: createVolumeBackupHandler({
          pack: createDockerPacker({ dockerBin: fakeDocker, image: "img", uid: 1, gid: 1, volumeMountPath: dir, workVolume: "data" }),
          tempDir: workDir
        })
      }
    });
    const job = svc.enqueue("backup_volume", { target: "big-volume" })!;
    await svc.kick();
    const failed = db.storageJobs.get(job.id)!;
    expect(failed).toMatchObject({ state: "failed", attempts: 1 });
    expect(failed.lastError).toMatch(/big-volume: it is 7\.1 GiB, over the 1\.0 GiB limit/);
    expect(fs.readdirSync(workDir)).toEqual([]);
  });

  it("archives workspace folders with tar, skips a missing folder, and refuses one over the limit", async () => {
    const dir = tempDir();
    const skills = path.join(dir, "skills");
    fs.mkdirSync(path.join(skills, "my-skill"), { recursive: true });
    fs.writeFileSync(path.join(skills, "my-skill", "SKILL.md"), "# skill");
    const big = path.join(dir, "big");
    fs.mkdirSync(big);
    fs.writeFileSync(path.join(big, "file.bin"), Buffer.alloc(4096));
    const db = openDb();
    const store = createFsObjectStore(path.join(dir, "bucket"));
    const svc = service({
      store,
      db,
      now: () => at,
      handlers: {
        backup_workspace: createWorkspaceBackupHandler({
          parts: () => ({ skills, missing: path.join(dir, "missing"), big }),
          pack: localPacker,
          maxBytes: 1024
        })
      }
    });

    svc.enqueue("backup_workspace", { target: "skills" });
    svc.enqueue("backup_workspace", { target: "missing" });
    const tooBig = svc.enqueue("backup_workspace", { target: "big" })!;
    await svc.kick();

    const key = backupKey("workspace", "skills", at, "tar.gz");
    const archive = path.join(dir, "bucket", ...key.split("/"));
    expect(execFileSync("tar", ["-tzf", archive], { encoding: "utf8" })).toContain("my-skill/SKILL.md");
    expect(db.storageJobs.counts()).toMatchObject({ done: 2, failed: 1 });
    expect(db.storageJobs.get(tooBig.id)?.lastError).toMatch(/over the 1 MiB limit/);
    expect(await store.list("backups/workspace/2026-11-30/missing")).toEqual([]);
  });

  it("removes work folders a killed job left behind, and nothing else", async () => {
    const dir = tempDir();
    fs.mkdirSync(path.join(dir, "relay-backup-x1Y2z3"));
    fs.writeFileSync(path.join(dir, "relay-backup-x1Y2z3", "part.tar.gz"), "partial");
    fs.mkdirSync(path.join(dir, "keep-me"));
    // Shared temp folders hold other programs' files with similar names: leave them alone.
    fs.mkdirSync(path.join(dir, "relay-backup-jobs-abc123"));
    expect(await removeStaleWorkDirs(dir)).toBe(1);
    expect(fs.readdirSync(dir).sort()).toEqual(["keep-me", "relay-backup-jobs-abc123"]);
    expect(await removeStaleWorkDirs(path.join(dir, "missing"))).toBe(0);
  });
});

describe("only what matters (plan 26)", () => {
  it("backs up the skills install list and local skills, not skills reinstallable from GitHub", async () => {
    const dir = tempDir();
    const skills = path.join(dir, "skills");
    for (const name of ["grill-me", "impeccable", "my-own", "hand-made"]) {
      fs.mkdirSync(path.join(skills, name), { recursive: true });
      fs.writeFileSync(path.join(skills, name, "SKILL.md"), `# ${name}`);
    }
    fs.writeFileSync(
      path.join(skills, ".relay-skills.json"),
      JSON.stringify({
        skills: [
          { name: "grill-me", sourceType: "github", sourceRepo: "mattpocock/skills" },
          { name: "impeccable", sourceType: "github", sourceRepo: "pbakaus/impeccable" },
          { name: "my-own", sourceType: "local" }
        ]
      })
    );
    expect(skillsBackupSelection(skills)).toEqual({ only: [".relay-skills.json", "my-own", "hand-made"] });

    const archive = path.join(dir, "skills.tar.gz");
    await localPacker({ directory: skills, ...skillsBackupSelection(skills) }, archive, 1024 ** 3);
    const listed = execFileSync("tar", ["-tzf", archive], { encoding: "utf8" });
    expect(listed).toContain(".relay-skills.json");
    expect(listed).toContain("my-own/SKILL.md");
    expect(listed).toContain("hand-made/SKILL.md");
    expect(listed).not.toContain("grill-me");
    expect(listed).not.toContain("impeccable");

    // Without the list nothing tells GitHub skills apart: keep everything.
    fs.rmSync(path.join(skills, ".relay-skills.json"));
    expect(skillsBackupSelection(skills)).toEqual({});
  });

  it("leaves an agent's declared paths out of its volume backup", async () => {
    const dir = tempDir();
    const home = path.join(dir, "agy");
    fs.mkdirSync(path.join(home, "antigravity-cli", "log"), { recursive: true });
    fs.mkdirSync(path.join(home, "antigravity-cli", "conversations"), { recursive: true });
    fs.writeFileSync(path.join(home, "antigravity-cli", "log", "agy.log"), "debug");
    fs.writeFileSync(path.join(home, "antigravity-cli", "conversations", "c1.db"), "conversation");
    const archive = path.join(dir, "home.tar.gz");
    await localPacker({ directory: home, except: ["antigravity-cli/log"] }, archive, 1024 ** 3);
    const listed = execFileSync("tar", ["-tzf", archive], { encoding: "utf8" });
    expect(listed).toContain("antigravity-cli/conversations/c1.db");
    expect(listed).not.toContain("agy.log");

    const pack = vi.fn<Packer>(async (_source, destination) => {
      fs.writeFileSync(destination, "x");
      return hashFile(destination);
    });
    const db = openDb();
    const svc = service({
      store: createFsObjectStore(path.join(dir, "bucket")),
      db,
      handlers: {
        backup_volume: createVolumeBackupHandler({ pack, selectFor: () => ({ except: ["antigravity-cli/log", "tmp"] }) })
      }
    });
    svc.enqueue("backup_volume", { target: "system-relay-gemini-oauth" });
    await svc.kick();
    expect(pack).toHaveBeenCalledWith(
      { volume: "system-relay-gemini-oauth", except: ["antigravity-cli/log", "tmp"] },
      expect.any(String),
      1024 ** 3
    );
  });

  it("turns selections into du/tar arguments and refuses paths that could escape", () => {
    expect(selectionArgs({ only: [".relay-skills.json", "my-own"] })).toEqual({
      mode: "only",
      args: ["./.relay-skills.json", "./my-own"]
    });
    expect(selectionArgs({ except: ["antigravity-cli/log"] })).toEqual({
      mode: "all",
      args: ["--exclude=./antigravity-cli/log"]
    });
    expect(selectionArgs({})).toEqual({ mode: "all", args: [] });
    for (const bad of ["../etc", "a/../../b", "-rf", "/abs", "a b", "a;b"]) {
      expect(() => selectionArgs({ only: [bad] })).toThrow(/Refusing backup path/);
    }
    // Plan 27: exclusions may use * (every conversation); paths to include may not.
    expect(selectionArgs({ except: ["antigravity-cli/brain/*", "projects/*/*.jsonl"] }).args).toEqual([
      "--exclude=./antigravity-cli/brain/*",
      "--exclude=./projects/*/*.jsonl"
    ]);
    expect(() => selectionArgs({ only: ["skills/*"] })).toThrow(/Refusing backup path/);
    expect(() => selectionArgs({ except: ["../*"] })).toThrow(/Refusing backup path/);
  });
});

describe("image backups (plan 26)", () => {
  it("uploads an image once, skips one already in the bucket or deleted, and refuses odd targets", async () => {
    const dir = tempDir();
    const file = path.join(dir, "img.webp");
    fs.writeFileSync(file, "image-bytes");
    const db = openDb();
    const store = createFsObjectStore(path.join(dir, "bucket"));
    const filePath = vi.fn((_sessionId: string, storedName: string) => path.join(dir, storedName));
    const svc = service({ store, db, handlers: { backup_attachment: createAttachmentBackupHandler({ filePath }) } });

    const first = svc.enqueue("backup_attachment", { target: "s-1/img.webp" })!;
    await svc.kick();
    expect(db.storageJobs.get(first.id)?.result).toMatchObject({ key: attachmentKey("s-1", "img.webp"), size: 11 });
    expect(await store.head("attachments/s-1/img.webp")).toMatchObject({ size: 11 });

    const again = svc.enqueue("backup_attachment", { target: "s-1/img.webp" })!;
    const gone = svc.enqueue("backup_attachment", { target: "s-1/missing.webp" })!;
    const odd = svc.enqueue("backup_attachment", { target: "s-1/../etc/passwd" })!;
    await svc.kick();
    expect(db.storageJobs.get(again.id)?.result).toMatchObject({ skipped: "already uploaded" });
    expect(db.storageJobs.get(gone.id)?.result).toMatchObject({ skipped: "file no longer exists" });
    expect(db.storageJobs.get(odd.id)).toMatchObject({ state: "failed", attempts: 1 });
  });
});

describe("image sweep (plan 27)", () => {
  const at = new Date("2026-12-03T19:00:00Z");
  it("uploads every sent image once on the first run, then checks only recent ones", async () => {
    const dir = tempDir();
    for (const name of ["a.webp", "b.webp", "c.webp"]) fs.writeFileSync(path.join(dir, name), name);
    const db = openDb();
    const store = createFsObjectStore(path.join(dir, "bucket"));
    await store.put("attachments/s1/b.webp", Readable.from(["b.webp"]), { sha256: "", size: 6 });
    let swept: string | null = null;
    const asked: Array<string | null> = [];
    const all = [
      { sessionId: "s1", storedName: "a.webp" },
      { sessionId: "s1", storedName: "b.webp" },
      { sessionId: "s2", storedName: "gone.webp" }
    ];
    const handler = createAttachmentSweepHandler({
      list: (since) => {
        asked.push(since);
        return since ? [{ sessionId: "s2", storedName: "c.webp" }] : all;
      },
      filePath: (_sessionId, storedName) => path.join(dir, storedName),
      lastSweep: { get: () => swept, set: (iso) => (swept = iso) }
    });
    const svc = service({ store, db, now: () => at, handlers: { backup_attachments: handler } });

    const first = svc.enqueue("backup_attachments", { target: "all" })!;
    await svc.kick();
    expect(db.storageJobs.get(first.id)?.result).toEqual({ uploaded: 1, present: 1, missing: 1, full: true });
    expect(swept).toBe(at.toISOString());

    const second = svc.enqueue("backup_attachments", { target: "all" })!;
    await svc.kick();
    expect(asked[1]).toBe(new Date(at.getTime() - 2 * 24 * 3_600_000).toISOString());
    expect(db.storageJobs.get(second.id)?.result).toMatchObject({ uploaded: 1, full: false });
    expect((await store.list("attachments/")).map((object) => object.key).sort()).toEqual([
      "attachments/s1/a.webp",
      "attachments/s1/b.webp",
      "attachments/s2/c.webp"
    ]);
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
