import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type Database from "better-sqlite3";
import { AGENT_SESSION_ID_PATTERN, type AgentStorageRunner } from "../agentStorage.js";
import type { AgentSessionStorage } from "../providers/types.js";
import type { AgentFilesArchiver } from "./sessionArchive.js";
import { StoragePermanentError, type JobHandler } from "./storageService.js";

/**
 * Plan 27: each conversation is stored once in the bucket, at
 * `conversations/<providerId>/<sessionId>.tar.gz`,
 * and replaced (old + new) only on nights it changed. No per-day copies.
 *
 * The object holds the agent's own files for the session (adapter `sessionPaths`, relative to its
 * home volume). Which agent and agent session it belongs to is in the database (`sessions`), which
 * is backed up nightly, so the object needs no manifest.
 */

const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

/**
 * `conversations/<providerId>/<sessionId>.tar.gz`. The provider is in the name so the restore
 * script knows which agent volume to put it in without reading the database.
 */
export function conversationKey(providerId: string, sessionId: string): string {
  if (!SESSION_ID_PATTERN.test(sessionId) || !SESSION_ID_PATTERN.test(providerId)) {
    throw new StoragePermanentError(`Refusing unsafe conversation "${providerId}/${sessionId}"`);
  }
  return `conversations/${providerId}/${sessionId}.tar.gz`;
}

export interface ConversationBackupRecord {
  sessionId: string;
  providerId: string;
  agentSessionId: string;
  /** What the files looked like when uploaded: newest change, total bytes, file count. */
  fingerprint: string;
  sizeBytes: number;
  uploadedAt: string;
}

/** A relay session whose agent conversation should be in the bucket. */
export interface ConversationSource {
  sessionId: string;
  providerId: string;
  agentSessionId: string;
}

export interface ConversationBackupStore {
  get(sessionId: string): ConversationBackupRecord | null;
  list(): ConversationBackupRecord[];
  upsert(record: ConversationBackupRecord): void;
  delete(sessionId: string): void;
  /** Sessions with an agent conversation that isn't archived. */
  sources(): ConversationSource[];
}

export function createConversationBackupStore(db: Database.Database): ConversationBackupStore {
  db.exec(`
    CREATE TABLE IF NOT EXISTS conversation_backups (
      session_id TEXT PRIMARY KEY,
      provider_id TEXT NOT NULL,
      agent_session_id TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      uploaded_at TEXT NOT NULL
    );
  `);
  type Row = {
    session_id: string;
    provider_id: string;
    agent_session_id: string;
    fingerprint: string;
    size_bytes: number;
    uploaded_at: string;
  };
  const toRecord = (row: Row): ConversationBackupRecord => ({
    sessionId: row.session_id,
    providerId: row.provider_id,
    agentSessionId: row.agent_session_id,
    fingerprint: row.fingerprint,
    sizeBytes: row.size_bytes,
    uploadedAt: row.uploaded_at
  });
  const getStmt = db.prepare("SELECT * FROM conversation_backups WHERE session_id = ?");
  const listStmt = db.prepare("SELECT * FROM conversation_backups ORDER BY session_id");
  const upsertStmt = db.prepare(`
    INSERT INTO conversation_backups (session_id, provider_id, agent_session_id, fingerprint, size_bytes, uploaded_at)
    VALUES (@sessionId, @providerId, @agentSessionId, @fingerprint, @sizeBytes, @uploadedAt)
    ON CONFLICT(session_id) DO UPDATE SET
      provider_id = excluded.provider_id,
      agent_session_id = excluded.agent_session_id,
      fingerprint = excluded.fingerprint,
      size_bytes = excluded.size_bytes,
      uploaded_at = excluded.uploaded_at
  `);
  const deleteStmt = db.prepare("DELETE FROM conversation_backups WHERE session_id = ?");
  const sourcesStmt = db.prepare(`
    SELECT id, provider_id, agent_session_id FROM sessions
    WHERE agent_session_id IS NOT NULL AND archived_at IS NULL
    ORDER BY id
  `);
  return {
    get: (sessionId) => {
      const row = getStmt.get(sessionId) as Row | undefined;
      return row ? toRecord(row) : null;
    },
    list: () => (listStmt.all() as Row[]).map(toRecord),
    upsert: (record) => {
      upsertStmt.run(record);
    },
    delete: (sessionId) => {
      deleteStmt.run(sessionId);
    },
    sources: () =>
      (sourcesStmt.all() as Array<{ id: string; provider_id: string; agent_session_id: string }>).map((row) => ({
        sessionId: row.id,
        providerId: row.provider_id,
        agentSessionId: row.agent_session_id
      }))
  };
}

/**
 * Fingerprints of agent sessions' files: newest change time, total bytes and file count over all
 * of a session's paths. agy writes through SQLite's write-ahead log, which doesn't touch the main
 * `.db` file's time, so the index file's time alone would miss changes. Sessions with no files
 * are absent from the result.
 */
export async function fingerprintAgentSessions(
  runner: AgentStorageRunner,
  storage: AgentSessionStorage,
  agentSessionIds: readonly string[]
): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  const ids = agentSessionIds.filter((id) => AGENT_SESSION_ID_PATTERN.test(id));
  // Batches keep each helper command short.
  for (let index = 0; index < ids.length; index += 50) {
    const batch = ids.slice(index, index + 50);
    // Globs stay unquoted so sh expands them; IDs are validated above.
    const script = [
      "cd /h",
      ...batch.map(
        (id) =>
          `for p in ${storage.sessionPaths.map((pattern) => pattern.replaceAll("{id}", id)).join(" ")}; do ` +
          `[ -e "$p" ] && find "$p" -type f -printf '${id} %T@ %s\\n'; done`
      ),
      "true"
    ].join("\n");
    const stdout = await runner(storage.volume, script);
    const totals = new Map<string, { newest: number; bytes: number; files: number }>();
    for (const line of stdout.split("\n")) {
      const match = /^(\S+) (\d+(?:\.\d+)?) (\d+)$/.exec(line.trim());
      if (!match || !batch.includes(match[1]!)) {
        continue;
      }
      const entry = totals.get(match[1]!) ?? { newest: 0, bytes: 0, files: 0 };
      entry.newest = Math.max(entry.newest, Number(match[2]));
      entry.bytes += Number(match[3]);
      entry.files += 1;
      totals.set(match[1]!, entry);
    }
    for (const [id, entry] of totals) {
      result.set(id, `${Math.floor(entry.newest)}:${entry.bytes}:${entry.files}`);
    }
  }
  return result;
}

export interface ConversationBackupDeps {
  store: ConversationBackupStore;
  agentStorageFor: (providerId: string) => AgentSessionStorage | null;
  runner: AgentStorageRunner;
  agentFiles: AgentFilesArchiver;
  /** A turn is running (or waiting to): its files may be mid-write. Backed up the next night. */
  isBusy: (sessionId: string) => boolean;
  /** Larger conversations are skipped (same limit as other backup parts). */
  maxBytes?: number;
  tempDir?: string;
}

/**
 * Nightly: upload the conversations that changed since their last upload, replacing their one
 * object, and remove objects of sessions that were deleted, archived or lost their conversation.
 */
export function createConversationBackupHandler(deps: ConversationBackupDeps): JobHandler {
  return async (_job, { store, upload }) => {
    const sources = deps.store.sources().filter((source) => deps.agentStorageFor(source.providerId));
    const byProvider = new Map<string, ConversationSource[]>();
    for (const source of sources) {
      byProvider.set(source.providerId, [...(byProvider.get(source.providerId) ?? []), source]);
    }

    let uploaded = 0;
    let unchanged = 0;
    let busy = 0;
    let tooBig = 0;
    let uploadedBytes = 0;
    const kept = new Set<string>();
    const parent = deps.tempDir ?? os.tmpdir();
    await fs.promises.mkdir(parent, { recursive: true });

    for (const [providerId, list] of byProvider) {
      const storage = deps.agentStorageFor(providerId)!;
      const fingerprints = await fingerprintAgentSessions(
        deps.runner,
        storage,
        list.map((source) => source.agentSessionId)
      );
      for (const source of list) {
        const fingerprint = fingerprints.get(source.agentSessionId);
        if (!fingerprint) {
          continue; // No files on the volume (e.g. swept): nothing to keep.
        }
        kept.add(source.sessionId);
        const previous = deps.store.get(source.sessionId);
        if (previous && previous.agentSessionId === source.agentSessionId && previous.fingerprint === fingerprint) {
          unchanged += 1;
          continue;
        }
        if (deps.isBusy(source.sessionId)) {
          busy += 1;
          continue;
        }
        if (deps.maxBytes !== undefined && Number(fingerprint.split(":")[1]) > deps.maxBytes) {
          tooBig += 1;
          console.warn(`[storage] conversation of session ${source.sessionId} is over the backup limit; skipped`);
          continue;
        }
        const dir = await fs.promises.mkdtemp(path.join(parent, "relay-backup-"));
        try {
          const archive = path.join(dir, "conversation.tar.gz");
          if (!(await deps.agentFiles.pack(storage, source.agentSessionId, archive))) {
            kept.delete(source.sessionId);
            continue;
          }
          const key = conversationKey(providerId, source.sessionId);
          if (previous && previous.providerId !== providerId) {
            await store.delete(conversationKey(previous.providerId, source.sessionId));
          }
          const meta = await upload(key, archive);
          deps.store.upsert({
            sessionId: source.sessionId,
            providerId,
            agentSessionId: source.agentSessionId,
            fingerprint,
            sizeBytes: meta.size,
            uploadedAt: new Date().toISOString()
          });
          uploaded += 1;
          uploadedBytes += meta.size;
        } finally {
          await fs.promises.rm(dir, { recursive: true, force: true });
        }
      }
    }

    // One conversation per live session: drop the rest (deleted, archived, conversation gone).
    let removed = 0;
    for (const record of deps.store.list()) {
      if (!kept.has(record.sessionId)) {
        await store.delete(conversationKey(record.providerId, record.sessionId));
        deps.store.delete(record.sessionId);
        removed += 1;
      }
    }
    return { uploaded, unchanged, busy, tooBig, removed, uploadedBytes };
  };
}
