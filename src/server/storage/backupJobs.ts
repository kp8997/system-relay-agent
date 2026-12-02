import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { createGunzip, createGzip } from "node:zlib";
import Database from "better-sqlite3";
import { runCapture, runStreaming } from "./processes.js";
import { hashFile } from "./objectStore.js";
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

/** Work folders start with this, so a restart can find and remove the ones a crash left. */
export const WORK_DIR_PREFIX = "relay-backup-";
const WORK_DIR_PATTERN = /^relay-backup-[A-Za-z0-9]{6}$/;

async function withWorkDir<T>(tempDir: string | undefined, run: (dir: string) => Promise<T>): Promise<T> {
  const parent = tempDir ?? os.tmpdir();
  await fs.promises.mkdir(parent, { recursive: true });
  const dir = await fs.promises.mkdtemp(path.join(parent, WORK_DIR_PREFIX));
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

// ---- packing: measure, tar and hash a source ------------------------------------------------

/** What to archive: an agent's Docker volume, or a folder the relay mounts. */
export type PackSource = { volume: string } | { directory: string };

/** Size and checksum of a finished archive, so the upload doesn't read it twice. */
export interface PackedFile {
  size: number;
  sha256: string;
}

/**
 * Writes a gzipped tar of `source` to `destination`. Refuses (permanently) a source larger than
 * `maxBytes` before archiving anything, so one oversized folder can't fill the disk or run for
 * an hour. Plan 26: a 7 GB folder once did, and took the relay down with it.
 */
export type Packer = (source: PackSource, destination: string, maxBytes: number) => Promise<PackedFile>;

/** Default per-source limit (`STORAGE_PART_MAX_BYTES`). */
export const DEFAULT_PART_MAX_BYTES = 1024 ** 3;

/** Docker label on helper containers, so a restart can remove ones a crash left running. */
export const STORAGE_HELPER_LABEL = "system-relay.storage-helper=1";

const TOO_BIG_EXIT = 64;

function formatBytes(bytes: number): string {
  return bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GiB` : `${Math.ceil(bytes / 1024 ** 2)} MiB`;
}

function tooBig(source: PackSource, bytes: number, maxBytes: number): StoragePermanentError {
  const name = "volume" in source ? source.volume : source.directory;
  return new StoragePermanentError(
    `Skipped ${name}: it is ${formatBytes(bytes)}, over the ${formatBytes(maxBytes)} limit for one backup (STORAGE_PART_MAX_BYTES)`
  );
}

/**
 * Packs in a short-lived helper container, so the work never counts against the relay's memory
 * or CPU: a helper that runs out of memory dies alone. The sandbox image, no network, the source
 * read-only, its own memory and CPU caps. It writes the archive into the relay's data volume
 * (`workVolume`, mounted in the relay at `volumeMountPath`), then prints its size and checksum.
 * The archive path is translated from the relay's view to the helper's: it must be inside the
 * mount, and keeps its path below it (plan 26: `backup-work/relay-backup-XXXXXX/...`).
 *
 * Workspace folders are bind mounts at the same path on the host and in the relay, so a folder
 * path is also a valid host path for the helper.
 */
export function createDockerPacker(options: {
  dockerBin: string;
  image: string;
  uid: number;
  gid: number;
  /** Where the relay mounts the data volume (the folder holding relay.db). */
  volumeMountPath: string;
  /** The data volume's Docker name. */
  workVolume: string;
  memory?: string;
  cpus?: string;
}): Packer {
  return async (source, destination, maxBytes) => {
    const relative = path.relative(options.volumeMountPath, destination);
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
      throw new Error(`Archive path ${destination} is outside the data volume ${options.volumeMountPath}`);
    }
    const mount = "volume" in source ? `${requireSafeTarget(source.volume, "volume")}:/src:ro` : `${source.directory}:/src:ro`;
    // Values go in through the environment, never into the script text.
    const script = [
      "set -eu",
      'used=$(du -sb /src | cut -f1)',
      `if [ "$used" -gt "$MAX_BYTES" ]; then echo "$used"; exit ${TOO_BIG_EXIT}; fi`,
      'rc=0; nice -n 10 tar -czf "$OUT" -C /src . || rc=$?',
      // GNU tar exits 1 when a file changed while being read: the archive is still usable.
      '[ "$rc" -le 1 ] || exit "$rc"',
      'echo "$(stat -c %s "$OUT") $(sha256sum "$OUT" | cut -d" " -f1)"'
    ].join("\n");
    const { code, stdout, stderr } = await runCapture(options.dockerBin, [
      "run",
      "--rm",
      "--label",
      STORAGE_HELPER_LABEL,
      "--network",
      "none",
      "--memory",
      options.memory ?? "512m",
      "--cpus",
      options.cpus ?? "1",
      "--user",
      `${options.uid}:${options.gid}`,
      "-v",
      mount,
      "-v",
      `${options.workVolume}:/work`,
      "-e",
      `MAX_BYTES=${maxBytes}`,
      "-e",
      `OUT=/work/${relative.split(path.sep).join("/")}`,
      "--entrypoint",
      "sh",
      options.image,
      "-c",
      script
    ]);
    if (code === TOO_BIG_EXIT) {
      throw tooBig(source, Number(stdout.trim()), maxBytes);
    }
    const match = /^(\d+) ([0-9a-f]{64})$/m.exec(stdout);
    if (code !== 0 || !match) {
      throw new Error(`Backup helper exited ${code}: ${stderr.trim() || stdout.trim() || "no output"}`);
    }
    return { size: Number(match[1]), sha256: match[2]! };
  };
}

/** Removes helper containers a crash left running (their `docker run` client died with the relay). */
export async function removeOrphanedHelpers(dockerBin: string): Promise<number> {
  const listed = await runCapture(dockerBin, ["ps", "-aq", "--filter", `label=${STORAGE_HELPER_LABEL}`]);
  const ids = listed.stdout.split(/\s+/).filter(Boolean);
  if (ids.length > 0) {
    await runCapture(dockerBin, ["rm", "-f", ...ids]);
  }
  return ids.length;
}

/** Total bytes of regular files under `directory` (symlinks are not followed). */
async function directorySize(directory: string): Promise<number> {
  let total = 0;
  for (const entry of await fs.promises.readdir(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      total += await directorySize(full);
    } else if (entry.isFile()) {
      total += (await fs.promises.lstat(full)).size;
    }
  }
  return total;
}

/** Packs a folder in the relay itself: development, tests, and relays without Docker. */
export const localPacker: Packer = async (source, destination, maxBytes) => {
  if (!("directory" in source)) {
    throw new StoragePermanentError("Volumes can only be backed up through Docker");
  }
  const used = await directorySize(source.directory);
  if (used > maxBytes) {
    throw tooBig(source, used, maxBytes);
  }
  await localDirectoryTar(source.directory, destination);
  return hashFile(destination);
};

/** Tars a small folder in the relay at low priority (a session archive the relay built itself). */
export async function localDirectoryTar(directory: string, destination: string): Promise<void> {
  await runStreaming({
    command: "nice",
    args: ["-n", "10", "tar", "-czf", destination, "-C", directory, "."],
    // GNU tar exits 1 when a file changed while being read: the archive is still usable.
    okCodes: [0, 1]
  });
}

/** Removes work folders a killed job left behind. */
export async function removeStaleWorkDirs(parent: string): Promise<number> {
  let entries: string[];
  try {
    entries = await fs.promises.readdir(parent);
  } catch {
    return 0;
  }
  // Exactly what mkdtemp makes: the folder may be shared (os.tmpdir()), so never match more.
  const stale = entries.filter((name) => WORK_DIR_PATTERN.test(name));
  for (const name of stale) {
    await fs.promises.rm(path.join(parent, name), { recursive: true, force: true });
  }
  return stale.length;
}

// ---- backup_volume / backup_workspace -------------------------------------------------------

export function createVolumeBackupHandler(options: { pack: Packer; maxBytes?: number; tempDir?: string }): JobHandler {
  return (job, { upload, now }) =>
    withWorkDir(options.tempDir, async (dir) => {
      const volume = requireSafeTarget(job.target, "volume");
      const archive = path.join(dir, "volume.tar.gz");
      const packed = await options.pack({ volume }, archive, options.maxBytes ?? DEFAULT_PART_MAX_BYTES);
      const key = backupKey("volumes", volume, now(), "tar.gz");
      const meta = await upload(key, archive, packed);
      return { key, size: meta.size };
    });
}

/** `parts` maps a part name (e.g. `skills`) to the folder it lives in. */
export function createWorkspaceBackupHandler(options: {
  parts: () => Record<string, string>;
  pack?: Packer;
  maxBytes?: number;
  tempDir?: string;
}): JobHandler {
  const pack = options.pack ?? localPacker;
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
      const packed = await pack({ directory: folder }, archive, options.maxBytes ?? DEFAULT_PART_MAX_BYTES);
      const key = backupKey("workspace", part, now(), "tar.gz");
      const meta = await upload(key, archive, packed);
      return { key, size: meta.size };
    });
}

// ---- backup_attachment ----------------------------------------------------------------------

/** `attachments/<sessionId>/<storedName>`: one object per image, written once. */
export function attachmentKey(sessionId: string, storedName: string): string {
  return `attachments/${sessionId}/${storedName}`;
}

/**
 * Plan 26: an image is uploaded once, when its message is sent, so it is safe off the VM right
 * away (not only after the nightly backup). Images never change: one that is already in the
 * bucket is skipped. Target: `<sessionId>/<storedName>`.
 */
export function createAttachmentBackupHandler(options: {
  filePath: (sessionId: string, storedName: string) => string;
}): JobHandler {
  return async (job, { store, upload }) => {
    const [sessionId = "", storedName = "", ...rest] = (job.target ?? "").split("/");
    if (rest.length > 0 || !SAFE_NAME_PATTERN.test(sessionId) || !SAFE_NAME_PATTERN.test(storedName)) {
      throw new StoragePermanentError(`Refusing attachment "${job.target ?? ""}"`);
    }
    const key = attachmentKey(sessionId, storedName);
    if (await store.head(key)) {
      return { key, skipped: "already uploaded" };
    }
    const file = options.filePath(sessionId, storedName);
    if (!fs.existsSync(file)) {
      // Deleted with its session before the upload ran: nothing to keep.
      return { key, skipped: "file no longer exists" };
    }
    const meta = await upload(key, file);
    return { key, size: meta.size };
  };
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

/** `backups/volumes/2026-12-01/system-relay-gemini-oauth-190004Z.tar.gz` → its part name. */
function backupPartName(key: string): string {
  return (key.split("/").at(-1) ?? "").replace(/-\d{6}Z\..+$/, "");
}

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
      // Plan 26: one copy per part per day. Retries and manual runs add same-day copies; keep
      // the newest (keys end in the UTC time, so they sort by time).
      const newestOfDay = new Map<string, string>();
      for (const object of dated) {
        const slot = `${object.date}/${backupPartName(object.key)}`;
        const current = newestOfDay.get(slot);
        if (!current || object.key > current) newestOfDay.set(slot, object.key);
      }
      for (const object of dated) {
        const slot = `${object.date}/${backupPartName(object.key)}`;
        if (!keep.has(object.date) || newestOfDay.get(slot) !== object.key) {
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
