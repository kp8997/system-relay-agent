import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { createGunzip, createGzip } from "node:zlib";
import Database from "better-sqlite3";
import type { JobHandler } from "./storageService.js";
import { StoragePermanentError } from "./storageService.js";

/**
 * Plan 21 backup jobs. Each one makes a local file, then uploads it through `context.upload`,
 * which verifies the upload and enforces the bucket size cap.
 */

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
/** Docker volume names and workspace part names; never anything a shell could misread. */
const SAFE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

/** `backups/<folder>/2026-11-30/<name>-030000Z.<ext>` (UTC, so keys sort by time). */
export function backupKey(folder: "db" | "volumes" | "workspace", name: string, at: Date, ext: string): string {
  const iso = at.toISOString();
  const date = iso.slice(0, 10);
  const time = iso.slice(11, 19).replace(/:/g, "");
  return `backups/${folder}/${date}/${name}-${time}Z.${ext}`;
}

export function databaseBackupKey(at: Date): string {
  return backupKey("db", "relay", at, "db.gz");
}

async function withWorkDir<T>(tempDir: string | undefined, run: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.promises.mkdtemp(path.join(tempDir ?? os.tmpdir(), "relay-backup-"));
  try {
    return await run(dir);
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
}

function requireSafeTarget(target: string | null, what: string): string {
  if (!target || !SAFE_NAME_PATTERN.test(target)) {
    throw new StoragePermanentError(`Refusing ${what} "${target ?? ""}"`);
  }
  return target;
}

// ---- backup_db ------------------------------------------------------------------------------

/**
 * SQLite's online backup API gives a consistent snapshot while the relay keeps writing (copying
 * the live file could catch a half-written page). Then gzip and upload.
 */
export function createDatabaseBackupHandler(options: {
  backupTo: (destination: string) => Promise<void>;
  tempDir?: string;
}): JobHandler {
  return (_job, { upload, now }) =>
    withWorkDir(options.tempDir, async (dir) => {
      const snapshot = path.join(dir, "relay.db");
      const compressed = `${snapshot}.gz`;
      await options.backupTo(snapshot);
      await pipeline(fs.createReadStream(snapshot), createGzip({ level: 6 }), fs.createWriteStream(compressed));
      const key = databaseBackupKey(now());
      const meta = await upload(key, compressed);
      return { key, size: meta.size, sha256: meta.sha256 };
    });
}

// ---- tar helpers ----------------------------------------------------------------------------

/** Writes a gzipped tar of a source to `destination`. */
export type TarRunner = (source: string, destination: string) => Promise<void>;

/** GNU tar exits 1 when a file changed while being read: the archive is still usable. */
function tarExitIsOk(code: number | null): boolean {
  return code === 0 || code === 1;
}

function runToFile(command: string, args: string[], destination: string | null): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", destination ? "pipe" : "ignore", "pipe"] });
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-2000);
    });
    const written = destination && child.stdout
      ? pipeline(child.stdout, fs.createWriteStream(destination))
      : Promise.resolve();
    child.on("error", reject);
    child.on("close", (code) => {
      written.then(
        () =>
          tarExitIsOk(code)
            ? resolve()
            : reject(new Error(`${command} exited ${code}: ${stderr.trim() || "no output"}`)),
        reject
      );
    });
  });
}

/**
 * Agent volumes aren't mounted in the relay: tar them in a short-lived helper container (the
 * sandbox image, no network, volume read-only), streaming the archive back over stdout.
 */
export function createDockerVolumeTar(options: { dockerBin: string; image: string; uid: number; gid: number }): TarRunner {
  return (volume, destination) =>
    runToFile(
      options.dockerBin,
      [
        "run",
        "--rm",
        "--network",
        "none",
        "--user",
        `${options.uid}:${options.gid}`,
        "-v",
        `${volume}:/h:ro`,
        "--entrypoint",
        "sh",
        options.image,
        "-c",
        "nice -n 10 tar -czf - -C /h ."
      ],
      destination
    );
}

/** Folders the relay mounts itself: plain `tar` at low priority. */
export const localDirectoryTar: TarRunner = (directory, destination) =>
  runToFile("nice", ["-n", "10", "tar", "-czf", destination, "-C", directory, "."], null);

// ---- backup_volume / backup_workspace -------------------------------------------------------

export function createVolumeBackupHandler(options: { tar: TarRunner; tempDir?: string }): JobHandler {
  return (job, { upload, now }) =>
    withWorkDir(options.tempDir, async (dir) => {
      const volume = requireSafeTarget(job.target, "volume");
      const archive = path.join(dir, "volume.tar.gz");
      await options.tar(volume, archive);
      const key = backupKey("volumes", volume, now(), "tar.gz");
      const meta = await upload(key, archive);
      return { key, size: meta.size };
    });
}

/** `parts` maps a part name (e.g. `skills`) to the folder it lives in. */
export function createWorkspaceBackupHandler(options: {
  parts: () => Record<string, string>;
  tar?: TarRunner;
  tempDir?: string;
}): JobHandler {
  const tar = options.tar ?? localDirectoryTar;
  return (job, { upload, now }) =>
    withWorkDir(options.tempDir, async (dir) => {
      const part = requireSafeTarget(job.target, "workspace part");
      const folder = options.parts()[part];
      if (!folder) {
        throw new StoragePermanentError(`Unknown workspace part "${part}"`);
      }
      if (!fs.existsSync(folder)) {
        return { skipped: "folder does not exist", folder };
      }
      const archive = path.join(dir, "part.tar.gz");
      await tar(folder, archive);
      const key = backupKey("workspace", part, now(), "tar.gz");
      const meta = await upload(key, archive);
      return { key, size: meta.size };
    });
}

// ---- prune ----------------------------------------------------------------------------------

export interface RetentionPolicy {
  daily: number;
  weekly: number;
  monthly: number;
}

export const DEFAULT_RETENTION: RetentionPolicy = { daily: 7, weekly: 4, monthly: 6 };

/** Monday of the ISO week, as YYYY-MM-DD (dates are UTC calendar days). */
function weekOf(date: string): string {
  const day = new Date(`${date}T00:00:00Z`);
  const offset = (day.getUTCDay() + 6) % 7;
  day.setUTCDate(day.getUTCDate() - offset);
  return day.toISOString().slice(0, 10);
}

/**
 * Which backup dates to keep: the newest `daily` dates, plus the newest date of each of the
 * newest `weekly` weeks and `monthly` months. The newest date is always kept.
 */
export function selectDatesToKeep(dates: Iterable<string>, policy: RetentionPolicy = DEFAULT_RETENTION): Set<string> {
  const sorted = [...new Set(dates)].filter((date) => DATE_PATTERN.test(date)).sort().reverse();
  const keep = new Set(sorted.slice(0, policy.daily));
  const pick = (bucketOf: (date: string) => string, count: number) => {
    const seen = new Set<string>();
    for (const date of sorted) {
      const bucket = bucketOf(date);
      if (seen.has(bucket)) continue;
      if (seen.size >= count) break;
      seen.add(bucket);
      keep.add(date);
    }
  };
  pick(weekOf, policy.weekly);
  pick((date) => date.slice(0, 7), policy.monthly);
  return keep;
}

const BACKUP_FOLDERS = ["db", "volumes", "workspace"] as const;

/** Deletes backups outside the retention policy, per folder. Never touches `archive/`. */
export function createPruneHandler(policy: RetentionPolicy = DEFAULT_RETENTION): JobHandler {
  return async (_job, { store }) => {
    let deleted = 0;
    let freedBytes = 0;
    for (const folder of BACKUP_FOLDERS) {
      const prefix = `backups/${folder}/`;
      const objects = await store.list(prefix);
      const dated = objects
        .map((object) => ({ ...object, date: object.key.slice(prefix.length).split("/")[0] ?? "" }))
        .filter((object) => DATE_PATTERN.test(object.date));
      const keep = selectDatesToKeep(dated.map((object) => object.date), policy);
      if (keep.size === 0) continue;
      for (const object of dated) {
        if (!keep.has(object.date)) {
          await store.delete(object.key);
          deleted += 1;
          freedBytes += object.size;
        }
      }
    }
    return { deleted, freedBytes };
  };
}

// ---- restore_test ---------------------------------------------------------------------------

/** Downloads the newest database backup and checks that it opens and passes integrity_check. */
export function createRestoreTestHandler(options: { tempDir?: string } = {}): JobHandler {
  return async (_job, { store }) => {
    const backups = (await store.list("backups/db/")).sort((a, b) => a.key.localeCompare(b.key));
    const latest = backups.at(-1);
    if (!latest) {
      return { skipped: "no database backup yet" };
    }
    return withWorkDir(options.tempDir, async (dir) => {
      const restored = path.join(dir, "restored.db");
      await pipeline(await store.get(latest.key), createGunzip(), fs.createWriteStream(restored));
      const db = new Database(restored, { readonly: true, fileMustExist: true });
      try {
        const integrity = db.prepare("PRAGMA integrity_check").pluck().get();
        if (integrity !== "ok") {
          throw new Error(`Backup ${latest.key} failed integrity_check: ${String(integrity)}`);
        }
        const sessions = db.prepare("SELECT COUNT(*) FROM sessions").pluck().get() as number;
        return { key: latest.key, integrity: "ok", sessions };
      } finally {
        db.close();
      }
    });
  };
}
