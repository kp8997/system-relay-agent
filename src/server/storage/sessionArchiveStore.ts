import type Database from "better-sqlite3";

/**
 * Plan 21 PR C: the database side of archiving a session. An archive takes the heavy, rarely
 * read parts off the VM: the session's `events` rows (tool calls, deltas) and the agent's own
 * transcript files. The session row, messages, usage, approvals, questions and attachments stay,
 * so the session list, chat text and usage totals keep working.
 */

export interface ArchivedEventRow {
  id: number;
  type: string;
  payload_json: string;
  created_at: string;
}

export interface SessionArchiveInfo {
  sessionId: string;
  providerId: string;
  agentSessionId: string | null;
  updatedAt: string;
  pinnedAt: string | null;
  archivedAt: string | null;
  archiveKey: string | null;
}

export interface SessionArchiveStore {
  /** Unpinned, not archived, no activity since `cutoffIso`, and with something worth archiving. */
  listCandidates(cutoffIso: string): string[];
  info(sessionId: string): SessionArchiveInfo | null;
  exportEvents(sessionId: string): ArchivedEventRow[];
  /**
   * Mark archived and delete the events, in one transaction, only if the session hasn't changed
   * since `expectedUpdatedAt` (a message sent while the upload ran wins). False when it changed.
   */
  commitArchive(input: { sessionId: string; archiveKey: string; archivedAt: string; expectedUpdatedAt: string }): boolean;
  /** Put the events back and clear the archive marker, in one transaction. */
  restore(sessionId: string, events: readonly ArchivedEventRow[]): void;
  /** Bucket keys of every archived session (to delete with the session). */
  archiveKey(sessionId: string): string | null;
}

export function createSessionArchiveStore(db: Database.Database): SessionArchiveStore {
  const candidatesStmt = db.prepare(`
    SELECT s.id FROM sessions s
    WHERE s.archived_at IS NULL
      AND s.pinned_at IS NULL
      AND s.updated_at < ?
      AND (s.agent_session_id IS NOT NULL OR EXISTS (SELECT 1 FROM events e WHERE e.session_id = s.id))
    ORDER BY s.updated_at ASC
  `);
  const infoStmt = db.prepare(`
    SELECT id, provider_id, agent_session_id, updated_at, pinned_at, archived_at, archive_key
    FROM sessions WHERE id = ?
  `);
  const exportStmt = db.prepare(
    "SELECT id, type, payload_json, created_at FROM events WHERE session_id = ? ORDER BY id ASC"
  );
  const deleteEventsStmt = db.prepare("DELETE FROM events WHERE session_id = ?");
  const markArchivedStmt = db.prepare("UPDATE sessions SET archived_at = ?, archive_key = ? WHERE id = ?");
  const clearArchivedStmt = db.prepare("UPDATE sessions SET archived_at = NULL, archive_key = NULL WHERE id = ?");
  const insertEventStmt = db.prepare(`
    INSERT OR IGNORE INTO events (id, session_id, type, payload_json, created_at)
    VALUES (@id, @session_id, @type, @payload_json, @created_at)
  `);

  type InfoRow = {
    id: string;
    provider_id: string;
    agent_session_id: string | null;
    updated_at: string;
    pinned_at: string | null;
    archived_at: string | null;
    archive_key: string | null;
  };

  const info = (sessionId: string): SessionArchiveInfo | null => {
    const row = infoStmt.get(sessionId) as InfoRow | undefined;
    return row
      ? {
          sessionId: row.id,
          providerId: row.provider_id,
          agentSessionId: row.agent_session_id,
          updatedAt: row.updated_at,
          pinnedAt: row.pinned_at,
          archivedAt: row.archived_at,
          archiveKey: row.archive_key
        }
      : null;
  };

  const commitTx = db.transaction(
    (input: { sessionId: string; archiveKey: string; archivedAt: string; expectedUpdatedAt: string }) => {
      const current = info(input.sessionId);
      if (!current || current.archivedAt !== null || current.updatedAt !== input.expectedUpdatedAt) {
        return false;
      }
      deleteEventsStmt.run(input.sessionId);
      markArchivedStmt.run(input.archivedAt, input.archiveKey, input.sessionId);
      return true;
    }
  );

  const restoreTx = db.transaction((sessionId: string, events: readonly ArchivedEventRow[]) => {
    for (const event of events) {
      insertEventStmt.run({ ...event, session_id: sessionId });
    }
    clearArchivedStmt.run(sessionId);
  });

  return {
    listCandidates: (cutoffIso) => (candidatesStmt.all(cutoffIso) as Array<{ id: string }>).map((row) => row.id),
    info,
    exportEvents: (sessionId) => exportStmt.all(sessionId) as ArchivedEventRow[],
    commitArchive: (input) => commitTx(input),
    restore: (sessionId, events) => restoreTx(sessionId, events),
    archiveKey: (sessionId) => info(sessionId)?.archiveKey ?? null
  };
}
