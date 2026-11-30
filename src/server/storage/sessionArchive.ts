import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { AGENT_SESSION_ID_PATTERN } from "../agentStorage.js";
import type { AgentSessionStorage } from "../providers/types.js";
import { localDirectoryTar } from "./backupJobs.js";
import { runStreaming } from "./processes.js";
import type { ArchivedEventRow, SessionArchiveStore } from "./sessionArchiveStore.js";
import { StoragePermanentError, type JobHandler } from "./storageService.js";

/**
 * Plan 21 PR C: archive a session idle for the retention period, and restore it when opened.
 *
 * Archive file `archive/sessions/<sessionId>.tar.gz`:
 *   manifest.json   { version, sessionId, providerId, agentSessionId, archivedAt, eventCount }
 *   events.jsonl    the session's `events` rows
 *   agent.tar.gz    the agent's own files for that session (paths from the adapter), if any
 *
 * Local data is only removed after the upload is verified, in one transaction that also checks
 * the session didn't get new activity meanwhile.
 */

export const ARCHIVE_FORMAT_VERSION = 1;

/** Moves one agent session's files between its home volume and a local .tar.gz. */
export interface AgentFilesArchiver {
  /** Writes the session's files to `destination`; false when it has none. */
  pack(storage: AgentSessionStorage, agentSessionId: string, destination: string): Promise<boolean>;
  unpack(storage: AgentSessionStorage, source: string): Promise<void>;
  remove(storage: AgentSessionStorage, agentSessionId: string): Promise<void>;
}

const NO_FILES_EXIT = 3;

/** Helper containers on the agent's volume (sandbox image, no network), like plan 20's cleanup. */
export function createDockerAgentFilesArchiver(options: {
  dockerBin: string;
  image: string;
  uid: number;
  gid: number;
  remove: (storage: AgentSessionStorage, agentSessionId: string) => Promise<void>;
}): AgentFilesArchiver {
  const base = (volume: string, mode: "ro" | "rw", interactive: boolean) => [
    "run",
    "--rm",
    ...(interactive ? ["-i"] : []),
    "--network",
    "none",
    "--user",
    `${options.uid}:${options.gid}`,
    "-v",
    `${volume}:/h${mode === "ro" ? ":ro" : ""}`,
    "--entrypoint",
    "sh",
    options.image,
    "-c"
  ];
  return {
    async pack(storage, agentSessionId, destination) {
      assertSafeAgentId(agentSessionId);
      // Globs stay unquoted so sh expands them; the ID is validated above.
      const patterns = storage.sessionPaths.map((pattern) => pattern.replaceAll("{id}", agentSessionId)).join(" ");
      const script = `cd /h && set -- && for p in ${patterns}; do [ -e "$p" ] && set -- "$@" "$p"; done; [ $# -gt 0 ] || exit ${NO_FILES_EXIT}; tar -czf - "$@"`;
      const code = await runStreaming({
        command: options.dockerBin,
        args: [...base(storage.volume, "ro", false), script],
        stdoutTo: destination,
        okCodes: [0, 1, NO_FILES_EXIT]
      });
      return code !== NO_FILES_EXIT;
    },
    async unpack(storage, source) {
      await runStreaming({
        command: options.dockerBin,
        args: [...base(storage.volume, "rw", true), "tar -xzf - -C /h"],
        stdinFrom: source
      });
    },
    remove: options.remove
  };
}

function assertSafeAgentId(agentSessionId: string): void {
  if (!AGENT_SESSION_ID_PATTERN.test(agentSessionId)) {
    throw new StoragePermanentError(`Refusing unsafe agent session ID "${agentSessionId}"`);
  }
}

const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

export function sessionArchiveKey(sessionId: string): string {
  if (!SESSION_ID_PATTERN.test(sessionId)) {
    throw new StoragePermanentError(`Refusing unsafe session ID "${sessionId}"`);
  }
  return `archive/sessions/${sessionId}.tar.gz`;
}

interface ArchiveDeps {
  archive: SessionArchiveStore;
  /** The adapter's storage for a provider, or null when it keeps no files. */
  agentStorageFor: (providerId: string) => AgentSessionStorage | null;
  /** Null outside docker mode: only events are archived. */
  agentFiles: AgentFilesArchiver | null;
  tempDir?: string;
}

async function withWorkDir<T>(tempDir: string | undefined, run: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.promises.mkdtemp(path.join(tempDir ?? os.tmpdir(), "relay-archive-"));
  try {
    return await run(dir);
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
}

export function createArchiveSessionHandler(
  deps: ArchiveDeps & {
    /** Sessions with no activity since this moment are eligible. */
    cutoff: () => Date;
    /** A running or pending turn: never archive. */
    isBusy: (sessionId: string) => boolean;
  }
): JobHandler {
  return async (job, { store, upload, now }) => {
    const sessionId = job.target ?? "";
    const key = sessionArchiveKey(sessionId);
    const info = deps.archive.info(sessionId);
    if (!info) return { skipped: "session deleted" };
    if (info.archivedAt) return { skipped: "already archived" };
    if (info.pinnedAt) return { skipped: "pinned" };
    if (deps.isBusy(sessionId)) return { skipped: "busy" };
    if (info.updatedAt >= deps.cutoff().toISOString()) return { skipped: "active again" };

    return withWorkDir(deps.tempDir, async (dir) => {
      const content = path.join(dir, "content");
      await fs.promises.mkdir(content);
      const events = deps.archive.exportEvents(sessionId);
      await fs.promises.writeFile(
        path.join(content, "events.jsonl"),
        events.map((event) => JSON.stringify(event)).join("\n")
      );

      const storage = info.agentSessionId ? deps.agentStorageFor(info.providerId) : null;
      let agentFiles = false;
      if (storage && info.agentSessionId && deps.agentFiles) {
        agentFiles = await deps.agentFiles.pack(storage, info.agentSessionId, path.join(content, "agent.tar.gz"));
        if (!agentFiles) {
          await fs.promises.rm(path.join(content, "agent.tar.gz"), { force: true });
        }
      }

      const archivedAt = now().toISOString();
      await fs.promises.writeFile(
        path.join(content, "manifest.json"),
        JSON.stringify({
          version: ARCHIVE_FORMAT_VERSION,
          sessionId,
          providerId: info.providerId,
          agentSessionId: info.agentSessionId,
          archivedAt,
          eventCount: events.length,
          agentFiles
        })
      );
      const archivePath = path.join(dir, "archive.tar.gz");
      await localDirectoryTar(content, archivePath);
      const meta = await upload(key, archivePath);

      const committed = deps.archive.commitArchive({
        sessionId,
        archiveKey: key,
        archivedAt,
        expectedUpdatedAt: info.updatedAt
      });
      if (!committed) {
        // A message arrived during the upload: keep everything local.
        await store.delete(key).catch(() => undefined);
        return { skipped: "active again" };
      }
      if (agentFiles && storage && info.agentSessionId && deps.agentFiles) {
        await deps.agentFiles.remove(storage, info.agentSessionId).catch((error: unknown) => {
          // Harmless: the files stay on the volume, and restore overwrites them.
          console.warn(`[storage] archived ${sessionId} but couldn't remove its agent files:`, error);
        });
      }
      return { key, size: meta.size, events: events.length, agentFiles };
    });
  };
}

export function createRestoreSessionHandler(deps: ArchiveDeps): JobHandler {
  return async (job, { store }) => {
    const sessionId = job.target ?? "";
    sessionArchiveKey(sessionId);
    const info = deps.archive.info(sessionId);
    if (!info) return { skipped: "session deleted" };
    if (!info.archivedAt || !info.archiveKey) return { skipped: "not archived" };
    const key = info.archiveKey;

    if (!(await store.head(key))) {
      // The archive is gone (deleted by hand?): unblock the session; its chat text is still here.
      console.warn(`[storage] archive ${key} is missing; reopening ${sessionId} without its tool history`);
      deps.archive.restore(sessionId, []);
      return { key, missing: true };
    }

    return withWorkDir(deps.tempDir, async (dir) => {
      const archivePath = path.join(dir, "archive.tar.gz");
      await pipeline(await store.get(key), fs.createWriteStream(archivePath));
      const content = path.join(dir, "content");
      await fs.promises.mkdir(content);
      await runStreaming({ command: "tar", args: ["-xzf", archivePath, "-C", content] });

      const manifest = JSON.parse(await fs.promises.readFile(path.join(content, "manifest.json"), "utf8")) as {
        version?: number;
        sessionId?: string;
      };
      if (manifest.version !== ARCHIVE_FORMAT_VERSION || manifest.sessionId !== sessionId) {
        throw new StoragePermanentError(`Archive ${key} doesn't belong to session ${sessionId}`);
      }
      const eventsText = await fs.promises.readFile(path.join(content, "events.jsonl"), "utf8");
      const events = eventsText
        .split("\n")
        .filter((line) => line.trim())
        .map((line) => JSON.parse(line) as ArchivedEventRow);

      const agentArchive = path.join(content, "agent.tar.gz");
      const storage = info.agentSessionId ? deps.agentStorageFor(info.providerId) : null;
      if (fs.existsSync(agentArchive) && storage && deps.agentFiles) {
        await deps.agentFiles.unpack(storage, agentArchive);
      }

      deps.archive.restore(sessionId, events);
      // The session is local again; the next archive uploads a fresh copy under the same key.
      await store.delete(key).catch(() => undefined);
      return { key, events: events.length };
    });
  };
}
