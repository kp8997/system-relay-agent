import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

/**
 * Plan 21: where backups and archives go. Objects are whole files addressed by key; the relay
 * never keeps live data here, only copies.
 */
export interface ObjectMeta {
  sha256: string;
  size: number;
}

export interface ObjectInfo {
  key: string;
  size: number;
  modifiedAt: string;
}

export interface ObjectStore {
  /** Human-readable location for the Monitor card (bucket name or folder). */
  readonly location: string;
  put(key: string, body: Readable, meta: ObjectMeta): Promise<void>;
  get(key: string): Promise<Readable>;
  /** Size and, when the store kept it, the SHA-256 given to `put`. Null when missing. */
  head(key: string): Promise<{ size: number; sha256: string | null } | null>;
  list(prefix: string): Promise<ObjectInfo[]>;
  delete(key: string): Promise<void>;
}

/** Keys are relative paths with `/` separators; reject anything that could escape a root. */
export function assertValidObjectKey(key: string): void {
  if (
    !key ||
    key.startsWith("/") ||
    key.includes("\\") ||
    key.split("/").some((part) => part === "" || part === "." || part === "..")
  ) {
    throw new Error(`Invalid object key: "${key}"`);
  }
}

/** Upload a local file and confirm the store holds exactly those bytes. */
export async function putFileVerified(
  store: ObjectStore,
  key: string,
  filePath: string,
  known?: ObjectMeta
): Promise<ObjectMeta> {
  const meta = known ?? (await hashFile(filePath));
  await store.put(key, fs.createReadStream(filePath), meta);
  const stored = await store.head(key);
  if (!stored) {
    throw new Error(`Upload check failed: ${key} is missing after upload`);
  }
  if (stored.size !== meta.size) {
    throw new Error(`Upload check failed: ${key} has ${stored.size} bytes, expected ${meta.size}`);
  }
  if (stored.sha256 !== null && stored.sha256 !== meta.sha256) {
    throw new Error(`Upload check failed: ${key} checksum does not match`);
  }
  return meta;
}

export async function hashFile(filePath: string): Promise<ObjectMeta> {
  const hash = createHash("sha256");
  let size = 0;
  for await (const chunk of fs.createReadStream(filePath)) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    hash.update(buffer);
  }
  return { sha256: hash.digest("hex"), size };
}

/** A local folder: for tests, development, or a mounted disk. Checksums live in `.sha256` files. */
export function createFsObjectStore(root: string): ObjectStore {
  const resolvedRoot = path.resolve(root);
  const fileFor = (key: string) => {
    assertValidObjectKey(key);
    return path.join(resolvedRoot, ...key.split("/"));
  };
  const SHA_SUFFIX = ".sha256";

  return {
    location: resolvedRoot,

    async put(key, body, meta) {
      const target = fileFor(key);
      await fs.promises.mkdir(path.dirname(target), { recursive: true });
      const temp = `${target}.uploading`;
      await pipeline(body, fs.createWriteStream(temp));
      await fs.promises.rename(temp, target);
      await fs.promises.writeFile(`${target}${SHA_SUFFIX}`, meta.sha256);
    },

    async get(key) {
      const target = fileFor(key);
      await fs.promises.access(target);
      return fs.createReadStream(target);
    },

    async head(key) {
      const target = fileFor(key);
      try {
        const stat = await fs.promises.stat(target);
        const sha256 = await fs.promises
          .readFile(`${target}${SHA_SUFFIX}`, "utf8")
          .then((value) => value.trim())
          .catch(() => null);
        return { size: stat.size, sha256 };
      } catch {
        return null;
      }
    },

    async list(prefix) {
      const results: ObjectInfo[] = [];
      const walk = async (dir: string) => {
        let entries: fs.Dirent[];
        try {
          entries = await fs.promises.readdir(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const entry of entries) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            await walk(full);
          } else if (!entry.name.endsWith(SHA_SUFFIX) && !entry.name.endsWith(".uploading")) {
            const key = path.relative(resolvedRoot, full).split(path.sep).join("/");
            if (key.startsWith(prefix)) {
              const stat = await fs.promises.stat(full);
              results.push({ key, size: stat.size, modifiedAt: stat.mtime.toISOString() });
            }
          }
        }
      };
      await walk(resolvedRoot);
      return results.sort((a, b) => a.key.localeCompare(b.key));
    },

    async delete(key) {
      const target = fileFor(key);
      await fs.promises.rm(target, { force: true });
      await fs.promises.rm(`${target}${SHA_SUFFIX}`, { force: true });
    }
  };
}
