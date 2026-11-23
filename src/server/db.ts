import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import type {
  ChatMessage,
  ChatRole,
  GetSessionResponse,
  SessionEvent,
  SessionEventPayloadMap,
  SessionEventType,
  SessionRecord
} from "../shared/chat.js";

export interface CreateSessionInput {
  repoName: string;
  title?: string;
}

export interface AddMessageInput {
  sessionId: string;
  role: ChatRole;
  content: string;
}

export interface AppendEventInput<T extends SessionEventType = SessionEventType> {
  sessionId: string;
  type: T;
  payload: SessionEventPayloadMap[T];
}

export interface RelayDatabase {
  isHealthy(): boolean;
  close(): void;
  createSession(input: CreateSessionInput): SessionRecord;
  listSessions(): SessionRecord[];
  getSession(sessionId: string): GetSessionResponse | null;
  addMessage(input: AddMessageInput): ChatMessage;
  appendEvent<T extends SessionEventType>(input: AppendEventInput<T>): SessionEvent<T>;
  listEventsAfter(sessionId: string, afterEventId?: number): SessionEvent[];
}

interface SessionRow {
  id: string;
  repo_name: string;
  title: string;
  created_at: string;
  updated_at: string;
}

interface MessageRow {
  id: string;
  session_id: string;
  role: ChatRole;
  content: string;
  created_at: string;
}

interface EventRow {
  id: number;
  session_id: string;
  type: SessionEventType;
  payload_json: string;
  created_at: string;
}

function mapSessionRow(row: SessionRow): SessionRecord {
  return {
    id: row.id,
    repoName: row.repo_name,
    title: row.title,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function mapMessageRow(row: MessageRow): ChatMessage {
  return {
    id: row.id,
    sessionId: row.session_id,
    role: row.role,
    content: row.content,
    createdAt: row.created_at
  };
}

function mapEventRow(row: EventRow): SessionEvent {
  return {
    id: row.id,
    sessionId: row.session_id,
    type: row.type,
    payload: JSON.parse(row.payload_json),
    createdAt: row.created_at
  } as SessionEvent;
}

export function createDatabase(dbPath: string): RelayDatabase {
  if (dbPath !== ":memory:") {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    INSERT INTO schema_meta (key, value) VALUES ('schema_version', '2')
      ON CONFLICT(key) DO UPDATE SET value = excluded.value;

    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      repo_name TEXT NOT NULL,
      title TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      activity_seq INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
      content TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_messages_session_created
      ON messages(session_id, created_at, id);

    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      type TEXT NOT NULL CHECK (type IN ('user_message', 'assistant_delta', 'turn_done', 'turn_error')),
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_events_session_id
      ON events(session_id, id);
  `);

  const insertSessionStmt = db.prepare(`
    INSERT INTO sessions (id, repo_name, title, created_at, updated_at, activity_seq)
    VALUES (?, ?, ?, ?, ?, COALESCE((SELECT MAX(activity_seq) FROM sessions), 0) + 1)
  `);
  const listSessionsStmt = db.prepare(`
    SELECT id, repo_name, title, created_at, updated_at
    FROM sessions
    ORDER BY updated_at DESC, activity_seq DESC
  `);
  const getSessionStmt = db.prepare(`
    SELECT id, repo_name, title, created_at, updated_at
    FROM sessions
    WHERE id = ?
  `);
  const listMessagesStmt = db.prepare(`
    SELECT id, session_id, role, content, created_at
    FROM messages
    WHERE session_id = ?
    ORDER BY rowid ASC
  `);
  const insertMessageStmt = db.prepare(`
    INSERT INTO messages (id, session_id, role, content, created_at)
    VALUES (?, ?, ?, ?, ?)
  `);
  const touchSessionStmt = db.prepare(`
    UPDATE sessions
    SET updated_at = ?,
        activity_seq = COALESCE((SELECT MAX(activity_seq) FROM sessions), 0) + 1
    WHERE id = ?
  `);
  const insertEventStmt = db.prepare(`
    INSERT INTO events (session_id, type, payload_json, created_at)
    VALUES (?, ?, ?, ?)
  `);
  const listEventsAfterStmt = db.prepare(`
    SELECT id, session_id, type, payload_json, created_at
    FROM events
    WHERE session_id = ? AND id > ?
    ORDER BY id ASC
  `);
  const getLatestEventIdStmt = db.prepare(`
    SELECT COALESCE(MAX(id), 0) AS latest_id
    FROM events
    WHERE session_id = ?
  `);

  const addMessageTx = db.transaction((input: AddMessageInput): ChatMessage => {
    const id = randomUUID();
    const now = new Date().toISOString();
    insertMessageStmt.run(id, input.sessionId, input.role, input.content, now);
    touchSessionStmt.run(now, input.sessionId);
    return {
      id,
      sessionId: input.sessionId,
      role: input.role,
      content: input.content,
      createdAt: now
    };
  });

  return {
    isHealthy(): boolean {
      try {
        db.prepare("SELECT 1").get();
        return true;
      } catch {
        return false;
      }
    },
    close(): void {
      if (db.open) {
        db.close();
      }
    },
    createSession(input: CreateSessionInput): SessionRecord {
      const id = randomUUID();
      const now = new Date().toISOString();
      const trimmedTitle = input.title?.trim();
      const title = trimmedTitle && trimmedTitle.length > 0 ? trimmedTitle : `${input.repoName} session`;
      insertSessionStmt.run(id, input.repoName, title, now, now);
      return {
        id,
        repoName: input.repoName,
        title,
        createdAt: now,
        updatedAt: now
      };
    },
    listSessions(): SessionRecord[] {
      const rows = listSessionsStmt.all() as SessionRow[];
      return rows.map(mapSessionRow);
    },
    getSession(sessionId: string): GetSessionResponse | null {
      const row = getSessionStmt.get(sessionId) as SessionRow | undefined;
      if (!row) {
        return null;
      }
      const messageRows = listMessagesStmt.all(sessionId) as MessageRow[];
      const latestRow = getLatestEventIdStmt.get(sessionId) as { latest_id: number } | undefined;
      return {
        session: mapSessionRow(row),
        messages: messageRows.map(mapMessageRow),
        latestEventId: latestRow?.latest_id ?? 0
      };
    },
    addMessage(input: AddMessageInput): ChatMessage {
      return addMessageTx(input);
    },
    appendEvent<T extends SessionEventType>(input: AppendEventInput<T>): SessionEvent<T> {
      const now = new Date().toISOString();
      const info = insertEventStmt.run(
        input.sessionId,
        input.type,
        JSON.stringify(input.payload),
        now
      );
      return {
        id: Number(info.lastInsertRowid),
        sessionId: input.sessionId,
        type: input.type,
        payload: input.payload,
        createdAt: now
      } as SessionEvent<T>;
    },
    listEventsAfter(sessionId: string, afterEventId = 0): SessionEvent[] {
      const rows = listEventsAfterStmt.all(sessionId, afterEventId) as EventRow[];
      return rows.map(mapEventRow);
    }
  };
}
