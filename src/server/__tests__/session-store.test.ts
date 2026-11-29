import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { createRelayApp } from "../app.js";
import { loadServerConfig } from "../config.js";
import { createDatabase } from "../db.js";

const tempDirs: string[] = [];

function makeTempDbPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-session-store-"));
  tempDirs.push(dir);
  return path.join(dir, "relay.db");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("SQLite SessionStore on RelayDatabase", () => {
  it("creates, lists, and fetches sessions with ordered messages across reopen", () => {
    const dbPath = makeTempDbPath();
    const db1 = createDatabase(dbPath);
    let firstId: string;
    let secondId: string;

    try {
      const first = db1.createSession({ repoName: "alpha", title: "First chat" });
      const second = db1.createSession({ repoName: "beta" });
      firstId = first.id;
      secondId = second.id;

      expect(first.repoName).toBe("alpha");
      expect(first.mode).toBe("execute");
      expect(first.attachedResources).toEqual([]);
      expect(first.title).toBe("First chat");
      expect(second.title).toBe("beta session");

      expect(db1.getSession("missing-id")).toBeNull();

      const u1 = db1.addMessage({ sessionId: firstId, role: "user", content: "Hello" });
      const a1 = db1.addMessage({ sessionId: firstId, role: "assistant", content: "Hi there" });

      expect(u1.sessionId).toBe(firstId);
      expect(a1.role).toBe("assistant");

      // Adding a message to `first` makes it the most recently updated session.
      const sessions = db1.listSessions();
      expect(sessions.map((s) => s.id)).toEqual([firstId, secondId]);
    } finally {
      db1.close();
    }

    const db2 = createDatabase(dbPath);
    try {
      const loaded = db2.getSession(firstId);
      expect(loaded).not.toBeNull();
      expect(loaded?.session.id).toBe(firstId);
      expect(loaded?.messages.map((m) => [m.role, m.content])).toEqual([
        ["user", "Hello"],
        ["assistant", "Hi there"]
      ]);
      expect(db2.listSessions().map((s) => s.id)).toEqual([firstId, secondId]);
    } finally {
      db2.close();
    }
  });

  it("appends events with monotonic integer IDs and replays after cursor per session", () => {
    const db = createDatabase(":memory:");
    try {
      const s1 = db.createSession({ repoName: "alpha", title: "S1" });
      const s2 = db.createSession({ repoName: "beta", title: "S2" });

      const userMsg = db.addMessage({ sessionId: s1.id, role: "user", content: "Ping" });
      const e1 = db.appendEvent({
        sessionId: s1.id,
        type: "user_message",
        payload: { message: userMsg }
      });
      const e2 = db.appendEvent({
        sessionId: s2.id,
        type: "assistant_delta",
        payload: { delta: "other-session" }
      });
      const e3 = db.appendEvent({
        sessionId: s1.id,
        type: "assistant_delta",
        payload: { delta: "Po" }
      });
      const assistantMsg = db.addMessage({ sessionId: s1.id, role: "assistant", content: "Pong" });
      const e4 = db.appendEvent({
        sessionId: s1.id,
        type: "turn_done",
        payload: { message: assistantMsg }
      });

      expect(Number.isInteger(e1.id)).toBe(true);
      expect(e1.id).toBeLessThan(e2.id);
      expect(e2.id).toBeLessThan(e3.id);
      expect(e3.id).toBeLessThan(e4.id);

      expect(db.listEventsAfter(s1.id, 0).map((e) => e.id)).toEqual([e1.id, e3.id, e4.id]);
      expect(db.listEventsAfter(s1.id, e1.id).map((e) => e.type)).toEqual([
        "assistant_delta",
        "turn_done"
      ]);
      expect(db.listEventsAfter(s1.id, e4.id)).toEqual([]);
      expect(db.listEventsAfter(s2.id, 0).map((e) => e.id)).toEqual([e2.id]);
    } finally {
      db.close();
    }
  });

  it("enforces foreign keys and creates the (session_id, id) index on events", () => {
    const dbPath = makeTempDbPath();
    const db = createDatabase(dbPath);
    try {
      expect(() =>
        db.addMessage({ sessionId: "nonexistent", role: "user", content: "fail" })
      ).toThrow();
      expect(() =>
        db.appendEvent({
          sessionId: "nonexistent",
          type: "turn_error",
          payload: { error: "fail" }
        })
      ).toThrow();
    } finally {
      db.close();
    }

    const inspectDb = new Database(dbPath, { readonly: true });
    try {
      const indexes = inspectDb.prepare("PRAGMA index_list('events')").all() as Array<{
        name: string;
      }>;
      expect(indexes.some((idx) => idx.name === "idx_events_session_id")).toBe(true);
    } finally {
      inspectDb.close();
    }
  });

  it("migrates a populated Phase 1 (v2) SQLite database losslessly to schema v3", () => {
    const dbPath = makeTempDbPath();
    const legacy = new Database(dbPath);
    try {
      legacy.pragma("journal_mode = WAL");
      legacy.pragma("foreign_keys = ON");
      legacy.exec(`
        CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        INSERT INTO schema_meta (key, value) VALUES ('schema_version', '2');

        CREATE TABLE sessions (
          id TEXT PRIMARY KEY,
          repo_name TEXT NOT NULL,
          title TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          activity_seq INTEGER NOT NULL DEFAULT 0
        );

        CREATE TABLE messages (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
          role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
          content TEXT NOT NULL,
          created_at TEXT NOT NULL
        );

        CREATE TABLE events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
          type TEXT NOT NULL CHECK (type IN ('user_message', 'assistant_delta', 'turn_done', 'turn_error')),
          payload_json TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
      `);
      legacy
        .prepare(
          "INSERT INTO sessions (id, repo_name, title, created_at, updated_at, activity_seq) VALUES (?, ?, ?, ?, ?, ?)"
        )
        .run("legacy-s1", "gomoku", "Legacy Chat", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:01.000Z", 5);
      legacy
        .prepare(
          "INSERT INTO messages (id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)"
        )
        .run("legacy-m1", "legacy-s1", "user", "Explain legacy", "2026-01-01T00:00:00.000Z");
      legacy
        .prepare(
          "INSERT INTO events (id, session_id, type, payload_json, created_at) VALUES (?, ?, ?, ?, ?)"
        )
        .run(
          42,
          "legacy-s1",
          "user_message",
          JSON.stringify({
            message: {
              id: "legacy-m1",
              sessionId: "legacy-s1",
              role: "user",
              content: "Explain legacy",
              createdAt: "2026-01-01T00:00:00.000Z"
            }
          }),
          "2026-01-01T00:00:00.000Z"
        );
    } finally {
      legacy.close();
    }

    const upgraded = createDatabase(dbPath);
    try {
      const detail = upgraded.getSession("legacy-s1");
      expect(detail).not.toBeNull();
      expect(detail?.session.repoName).toBe("gomoku");
      expect(detail?.session.mode).toBe("execute");
      expect(detail?.session.attachedResources).toEqual([]);
      expect(detail?.messages).toHaveLength(1);
      expect(detail?.latestEventId).toBe(42);

      // New Phase 2 event types work and preserve monotonic ID ordering after existing v2 events.
      const cancelEvt = upgraded.appendEvent({
        sessionId: "legacy-s1",
        type: "turn_cancelled",
        payload: { reason: "test" }
      });
      expect(cancelEvt.id).toBeGreaterThan(42);
    } finally {
      upgraded.close();
    }

    const inspectDb = new Database(dbPath, { readonly: true });
    try {
      const versionRow = inspectDb
        .prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'")
        .get() as { value: string };
      expect(versionRow.value).toBe("11");
      expect(inspectDb.pragma("foreign_key_check")).toEqual([]);
    } finally {
      inspectDb.close();
    }
  });

  it("supports context-only sessions, updates, approvals, session-approved tools, and questions", () => {
    const db = createDatabase(":memory:");
    try {
      const contextSession = db.createSession({
        repoName: null,
        attachedResources: [{ zone: "context", path: "legacy/auth", kind: "directory" }]
      });
      expect(contextSession.repoName).toBeNull();
      expect(contextSession.mode).toBe("plan");
      expect(contextSession.title).toBe("context/legacy/auth session");
      expect(contextSession.attachedResources).toEqual([
        { zone: "context", path: "legacy/auth", kind: "directory" }
      ]);

      const repoSession = db.createSession({ repoName: "alpha" });
      const updated = db.updateSession(repoSession.id, {
        mode: "plan",
        attachedResources: [{ zone: "uploaded_documents", path: "prd.md", kind: "file" }]
      });
      expect(updated?.mode).toBe("plan");
      expect(updated?.attachedResources).toEqual([
        { zone: "uploaded_documents", path: "prd.md", kind: "file" }
      ]);

      const a1 = db.createApproval({
        sessionId: repoSession.id,
        toolName: "write_file",
        tier: 1,
        title: "Write src/index.ts",
        detail: { path: "src/index.ts" }
      });
      const a2 = db.createApproval({
        sessionId: repoSession.id,
        toolName: "run_command",
        tier: 2,
        title: "Run git commit",
        detail: { command: "git commit" }
      });
      expect(db.listPendingApprovals(repoSession.id)).toHaveLength(2);
      expect(db.isToolApprovedForSession(repoSession.id, "write_file")).toBe(false);

      const resolved = db.resolveApproval(repoSession.id, a1.id, "approve_session");
      expect(resolved.outcome).toBe("resolved");
      if (resolved.outcome === "resolved") {
        expect(resolved.approval.status).toBe("approved_session");
      }
      expect(db.isToolApprovedForSession(repoSession.id, "write_file")).toBe(true);
      expect(db.resolveApproval(repoSession.id, a1.id, "deny").outcome).toBe("already_resolved");

      const expiredApprovals = db.expirePendingApprovals(repoSession.id);
      expect(expiredApprovals.map((a) => a.id)).toEqual([a2.id]);
      expect(expiredApprovals[0]?.status).toBe("expired");
      expect(db.listPendingApprovals(repoSession.id)).toEqual([]);

      const q1 = db.createQuestion({
        sessionId: repoSession.id,
        prompt: "Which storage adapter?",
        options: [{ id: "sqlite", label: "SQLite" }],
        allowFreeText: true
      });
      const q2 = db.createQuestion({
        sessionId: repoSession.id,
        prompt: "Unused question",
        options: []
      });
      const answered = db.answerQuestion(repoSession.id, q1.id, { selectedOptionIds: ["sqlite"] });
      expect(answered.outcome).toBe("resolved");
      expect(db.expirePendingQuestions(repoSession.id).map((q) => q.id)).toEqual([q2.id]);
      expect(db.listPendingQuestions(repoSession.id)).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("migrates v3 -> v4 losslessly, persists model/effort, and clears session_approved_tools when repoName changes", () => {
    const dbPath = makeTempDbPath();
    const v3Db = new Database(dbPath);
    try {
      v3Db.pragma("journal_mode = WAL");
      v3Db.pragma("foreign_keys = ON");
      v3Db.exec(`
        CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        INSERT INTO schema_meta (key, value) VALUES ('schema_version', '3');
        CREATE TABLE sessions (
          id TEXT PRIMARY KEY,
          repo_name TEXT,
          attached_resources_json TEXT NOT NULL DEFAULT '[]',
          mode TEXT NOT NULL DEFAULT 'execute' CHECK (mode IN ('plan', 'execute')),
          title TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          activity_seq INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE messages (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
          role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
          content TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE TABLE events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
          type TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
      `);
      v3Db
        .prepare(
          "INSERT INTO sessions (id, repo_name, attached_resources_json, mode, title, created_at, updated_at, activity_seq) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
        )
        .run("s-v3", "alpha", "[]", "plan", "V3 Session", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z", 1);
    } finally {
      v3Db.close();
    }

    const db = createDatabase(dbPath);
    try {
      const migrated = db.getSession("s-v3");
      expect(migrated?.session.model).toBeNull();
      expect(migrated?.session.effort).toBeNull();

      const created = db.createSession({
        repoName: "alpha",
        model: "gemini-4-neon",
        effort: "high"
      });
      expect(created.model).toBe("gemini-4-neon");
      expect(created.effort).toBe("high");

      db.approveToolForSession(created.id, "edit_file");
      expect(db.isToolApprovedForSession(created.id, "edit_file")).toBe(true);

      // Updating model/effort only keeps session_approved_tools intact
      const tuned = db.updateSession(created.id, { model: "gemini-3.1-pro-preview", effort: "low" });
      expect(tuned?.model).toBe("gemini-3.1-pro-preview");
      expect(tuned?.effort).toBe("low");
      expect(db.isToolApprovedForSession(created.id, "edit_file")).toBe(true);

      // Switching repoName clears session_approved_tools
      const switched = db.updateSession(created.id, { repoName: "beta" });
      expect(switched?.repoName).toBe("beta");
      expect(db.isToolApprovedForSession(created.id, "edit_file")).toBe(false);
    } finally {
      db.close();
    }
  });

  it("upgrades v4 databases losslessly to v5 and supports transactional documents + FTS5 search", () => {
    const dbPath = makeTempDbPath();
    const v4Db = new Database(dbPath);
    try {
      v4Db.pragma("journal_mode = WAL");
      v4Db.exec(`
        CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        INSERT INTO schema_meta (key, value) VALUES ('schema_version', '4');
        CREATE TABLE sessions (
          id TEXT PRIMARY KEY,
          repo_name TEXT,
          attached_resources_json TEXT NOT NULL DEFAULT '[]',
          mode TEXT NOT NULL DEFAULT 'execute' CHECK (mode IN ('plan', 'execute')),
          model TEXT,
          effort TEXT,
          title TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          activity_seq INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE messages (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
          role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
          content TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE TABLE events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
          type TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
      `);
      v4Db
        .prepare(
          "INSERT INTO sessions (id, repo_name, attached_resources_json, mode, model, effort, title, created_at, updated_at, activity_seq) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
        )
        .run("s-v4", "alpha", "[]", "execute", "gemini-4-neon", "medium", "V4 Session", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z", 1);
    } finally {
      v4Db.close();
    }

    const db = createDatabase(dbPath);
    try {
      expect(db.getSession("s-v4")?.session.model).toBe("gemini-4-neon");
      const doc = db.upsertDocument({
        zone: "originals",
        relativePath: "originals/guide.md",
        title: "Deployment Guide",
        filename: "guide.md",
        mimeType: "text/markdown",
        extension: ".md",
        sizeBytes: 42,
        sha256: "abc123",
        extractedText: "Configure Tailscale serve proxy cleanly.",
        extractionStatus: "indexed"
      });
      expect(db.getTotalDocumentBytes()).toBe(42);
      expect(db.searchDocuments("Tailscale").map((item) => item.id)).toEqual([doc.id]);
      db.deleteDocument(doc.id);
      expect(db.searchDocuments("Tailscale")).toEqual([]);
      expect(db.getTotalDocumentBytes()).toBe(0);
    } finally {
      db.close();
    }
  });

  it("upgrades v5 databases cleanly to v6, persists providerId/acpConfig/turn_usage, and passes foreign_key_check", () => {
    const dbPath = makeTempDbPath();
    const v5SeedDb = createDatabase(dbPath);
    let existingSessionId = "";
    try {
      const s = v5SeedDb.createSession({
        repoName: "alpha",
        model: "gemini-4-neon",
        effort: "high",
        title: "Legacy V5 Session"
      });
      existingSessionId = s.id;
      const msg = v5SeedDb.addMessage({ sessionId: s.id, role: "user", content: "v5 prompt" });
      v5SeedDb.appendEvent({
        sessionId: s.id,
        type: "user_message",
        payload: { message: msg }
      });
      v5SeedDb.upsertDocument({
        zone: "notes",
        relativePath: "notes/v5.md",
        title: "V5 Note",
        filename: "v5.md",
        mimeType: "text/markdown",
        extension: ".md",
        sizeBytes: 12,
        sha256: "deadbeef",
        extractedText: "Preserved markdown note content",
        extractionStatus: "indexed"
      });
    } finally {
      v5SeedDb.close();
    }

    // Downgrade the opened file's schema_version & strip v6 columns/table to simulate a real v5 DB on disk.
    const rawDb = new Database(dbPath);
    try {
      rawDb.pragma("foreign_keys = OFF");
      rawDb.exec(`
        DROP TABLE IF EXISTS turn_usage;
        CREATE TABLE sessions_v5 (
          id TEXT PRIMARY KEY,
          repo_name TEXT,
          attached_resources_json TEXT NOT NULL DEFAULT '[]',
          mode TEXT NOT NULL DEFAULT 'execute',
          model TEXT,
          effort TEXT,
          title TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          activity_seq INTEGER NOT NULL DEFAULT 0
        );
        INSERT INTO sessions_v5 (
          id, repo_name, attached_resources_json, mode, model, effort, title, created_at, updated_at, activity_seq
        )
        SELECT id, repo_name, attached_resources_json, mode, model, effort, title, created_at, updated_at, activity_seq
        FROM sessions;
        DROP TABLE sessions;
        ALTER TABLE sessions_v5 RENAME TO sessions;
        INSERT INTO schema_meta (key, value) VALUES ('schema_version', '5')
          ON CONFLICT(key) DO UPDATE SET value = excluded.value;
      `);
      rawDb.pragma("foreign_keys = ON");
    } finally {
      rawDb.close();
    }

    const db = createDatabase(dbPath);
    try {
      const migrated = db.getSession(existingSessionId);
      expect(migrated).not.toBeNull();
      expect(migrated?.session.providerId).toBe("agy");
      expect(migrated?.session.acpConfig).toEqual({});
      expect(migrated?.messages.map((m) => m.content)).toEqual(["v5 prompt"]);
      expect(db.searchDocuments("Preserved").map((d) => d.relativePath)).toEqual(["notes/v5.md"]);

      // New Phase 4 event types insert cleanly against migrated v6 events table CHECK constraint.
      const usageEvent = db.appendEvent({
        sessionId: existingSessionId,
        type: "usage_update",
        payload: { used: 9469, size: 1048576 }
      });
      expect(usageEvent.type).toBe("usage_update");

      const recorded = db.recordTurnUsage({
        sessionId: existingSessionId,
        modelId: "gemini-pro-orchestrator-neon",
        inputTokens: 9447,
        outputTokens: 22,
        cachedReadTokens: 0,
        cachedWriteTokens: 0,
        thoughtTokens: 20,
        totalTokens: 9469,
        contextUsed: 9469,
        contextSize: 1048576,
        stopReason: "end_turn",
        durationMs: 1240
      });
      expect(recorded.providerId).toBe("agy");
      expect(db.listTurnUsage(existingSessionId)).toHaveLength(1);

      const updated = db.updateSession(existingSessionId, {
        acpConfig: { model: "gemini-pro-orchestrator-neon", thought_level: "high" }
      });
      expect(updated?.acpConfig).toEqual({
        model: "gemini-pro-orchestrator-neon",
        thought_level: "high"
      });
    } finally {
      db.close();
    }

    const checkDb = new Database(dbPath, { readonly: true });
    try {
      const versionRow = checkDb
        .prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'")
        .get() as { value: string };
      expect(versionRow.value).toBe("11");
      expect(checkDb.pragma("foreign_key_check")).toEqual([]);
    } finally {
      checkDb.close();
    }
  });

  it("reconstructs per-turn tool calls, thoughts, receipts, and trailing activeTurnActivity from events with zero migration", () => {
    const db = createDatabase(":memory:");
    try {
      const session = db.createSession({ repoName: "alpha", title: "Timeline Reconstruction" });

      // Turn 1
      const u1 = db.addMessage({ sessionId: session.id, role: "user", content: "Inspect codebase" });
      db.appendEvent({ sessionId: session.id, type: "user_message", payload: { message: u1 } });
      db.appendEvent({
        sessionId: session.id,
        type: "thought_delta",
        payload: { delta: "First checking " }
      });
      db.appendEvent({
        sessionId: session.id,
        type: "thought_delta",
        payload: { delta: "package.json" }
      });
      db.appendEvent({
        sessionId: session.id,
        type: "tool_call",
        payload: {
          callId: "call-1",
          title: "File package.json",
          status: "pending",
          detail: "/workspace/repos/alpha/package.json"
        }
      });
      db.appendEvent({
        sessionId: session.id,
        type: "tool_call",
        payload: {
          callId: "call-1",
          title: "File package.json",
          status: "completed"
        }
      });
      const approval = db.createApproval({
        sessionId: session.id,
        toolName: "run_command",
        tier: 1,
        title: "Run tests",
        detail: { command: "pnpm test" }
      });
      const resolved = db.resolveApproval(session.id, approval.id, "approve_session");
      if (resolved.outcome !== "resolved") {
        throw new Error("Expected approval to resolve");
      }
      db.appendEvent({
        sessionId: session.id,
        type: "approval_resolved",
        payload: { approval: resolved.approval }
      });

      const a1 = db.addMessage({ sessionId: session.id, role: "assistant", content: "Turn 1 done." });
      db.appendEvent({ sessionId: session.id, type: "turn_done", payload: { message: a1 } });

      // Turn 2 in-progress (trailing activeTurnActivity)
      const u2 = db.addMessage({ sessionId: session.id, role: "user", content: "Continue" });
      db.appendEvent({ sessionId: session.id, type: "user_message", payload: { message: u2 } });
      db.appendEvent({
        sessionId: session.id,
        type: "thought_delta",
        payload: { delta: "Running step 2" }
      });
      db.appendEvent({
        sessionId: session.id,
        type: "tool_call",
        payload: { callId: "call-2", title: "git status", status: "completed" }
      });

      const detail = db.getSession(session.id);
      // toMatchObject: thinking-time fields depend on wall-clock gaps between events.
      expect(detail?.turnActivities?.[a1.id]).toMatchObject({
        toolCalls: [
          {
            callId: "call-1",
            title: "File package.json",
            status: "completed",
            detail: "/workspace/repos/alpha/package.json"
          }
        ],
        thoughtText: "First checking package.json",
        receipts: [
          {
            id: approval.id,
            kind: "approval",
            label: "Approved for session · run_command",
            decision: "approve_session"
          }
        ]
      });
      expect(detail?.activeTurnActivity).toMatchObject({
        toolCalls: [{ callId: "call-2", title: "git status", status: "completed" }],
        thoughtText: "Running step 2",
        receipts: []
      });
    } finally {
      db.close();
    }
  });

  it("paginates session messages with limit and beforeMessageId while filtering turnActivities", async () => {
    const db = createDatabase(":memory:");
    try {
      const session = db.createSession({ repoName: "alpha", title: "Paginated" });
      const u1 = db.addMessage({ sessionId: session.id, role: "user", content: "Q1" });
      const a1 = db.addMessage({ sessionId: session.id, role: "assistant", content: "A1" });
      db.appendEvent({
        sessionId: session.id,
        type: "thought_delta",
        payload: { delta: "Thought 1" }
      });
      db.appendEvent({
        sessionId: session.id,
        type: "turn_done",
        payload: { message: a1 }
      });

      const u2 = db.addMessage({ sessionId: session.id, role: "user", content: "Q2" });
      const a2 = db.addMessage({ sessionId: session.id, role: "assistant", content: "A2" });
      db.appendEvent({
        sessionId: session.id,
        type: "thought_delta",
        payload: { delta: "Thought 2" }
      });
      db.appendEvent({
        sessionId: session.id,
        type: "turn_done",
        payload: { message: a2 }
      });

      const page1 = db.getSession(session.id, { limit: 2 });
      expect(page1?.messages.map((m) => m.id)).toEqual([u2.id, a2.id]);
      expect(page1?.hasMoreMessages).toBe(true);
      expect(page1?.totalMessageCount).toBe(4);
      expect(Object.keys(page1?.turnActivities ?? {})).toEqual([a2.id]);

      const page2 = db.getSession(session.id, { limit: 2, beforeMessageId: u2.id });
      expect(page2?.messages.map((m) => m.id)).toEqual([u1.id, a1.id]);
      expect(page2?.hasMoreMessages).toBe(false);
      expect(page2?.totalMessageCount).toBe(4);
      expect(Object.keys(page2?.turnActivities ?? {})).toEqual([a1.id]);
      expect(page2?.activeTurnActivity).toBeNull();

      const missingCursor = db.getSession(session.id, {
        limit: 2,
        beforeMessageId: "non-existent-id"
      });
      expect(missingCursor?.messages).toEqual([]);
      expect(missingCursor?.hasMoreMessages).toBe(false);

      const reposRoot = path.join(makeTempDbPath(), "..", "repos");
      fs.mkdirSync(path.join(reposRoot, "alpha", ".git"), { recursive: true });
      const app = createRelayApp({
        config: loadServerConfig({
          REPOS_ROOT: reposRoot,
          ALLOWED_TAILSCALE_USER: "owner@example.com"
        }),
        db,
        runtime: { runTurn: async () => ({ fullText: "ok" }) }
      });

      const badLimit = await app.request(`/api/sessions/${session.id}?limit=abc`, {
        headers: { "Tailscale-User-Login": "owner@example.com" }
      });
      expect(badLimit.status).toBe(400);

      const pageRes = await app.request(
        `/api/sessions/${session.id}?limit=2&beforeMessageId=${encodeURIComponent(u2.id)}`,
        { headers: { "Tailscale-User-Login": "owner@example.com" } }
      );
      expect(pageRes.status).toBe(200);
      await expect(pageRes.json()).resolves.toMatchObject({
        messages: [
          { id: u1.id, content: "Q1" },
          { id: a1.id, content: "A1" }
        ],
        hasMoreMessages: false,
        totalMessageCount: 4
      });
    } finally {
      db.close();
    }
  });

  it("migrates legacy v7 schema_version to v8, permits plan_update events, and reconstructs planSteps + diff stats", () => {
    const dbPath = makeTempDbPath();
    const initialDb = createDatabase(dbPath);
    let sessionId = "";
    try {
      const session = initialDb.createSession({ repoName: "alpha", title: "v7 Legacy" });
      sessionId = session.id;
      const u1 = initialDb.addMessage({ sessionId, role: "user", content: "Plan and edit" });
      initialDb.appendEvent({ sessionId, type: "user_message", payload: { message: u1 } });
    } finally {
      initialDb.close();
    }

    const legacyDb = new Database(dbPath);
    try {
      legacyDb.exec(`
        INSERT INTO schema_meta (key, value) VALUES ('schema_version', '7')
          ON CONFLICT(key) DO UPDATE SET value = excluded.value;
      `);
    } finally {
      legacyDb.close();
    }

    const migratedDb = createDatabase(dbPath);
    try {
      const planEvent = migratedDb.appendEvent({
        sessionId,
        type: "plan_update",
        payload: {
          focus: "Applying v8 migration",
          entries: [
            { content: "Update DB schema", status: "completed" },
            { content: "Render PlanStepsCard", status: "in_progress" }
          ]
        }
      });
      expect(planEvent.type).toBe("plan_update");

      migratedDb.appendEvent({
        sessionId,
        type: "tool_call",
        payload: {
          callId: "tc-1",
          title: "Edit src/server/db.ts",
          status: "in_progress",
          kind: "edit",
          path: "src/server/db.ts",
          lineStart: 323,
          lineEnd: 348,
          linesAdded: 4,
          linesRemoved: 2
        }
      });
      migratedDb.appendEvent({
        sessionId,
        type: "tool_call",
        payload: {
          callId: "tc-1",
          title: "Edit src/server/db.ts",
          status: "completed"
        }
      });

      const activeDetail = migratedDb.getSession(sessionId);
      expect(activeDetail?.activeTurnActivity).toMatchObject({
        focusText: "Applying v8 migration",
        planSteps: [
          { content: "Update DB schema", status: "completed" },
          { content: "Render PlanStepsCard", status: "in_progress" }
        ],
        toolCalls: [
          {
            callId: "tc-1",
            kind: "edit",
            path: "src/server/db.ts",
            lineStart: 323,
            lineEnd: 348,
            linesAdded: 4,
            linesRemoved: 2,
            status: "completed"
          }
        ]
      });

      const a1 = migratedDb.addMessage({ sessionId, role: "assistant", content: "All done." });
      migratedDb.appendEvent({
        sessionId,
        type: "turn_done",
        payload: { message: a1 }
      });

      const completedDetail = migratedDb.getSession(sessionId);
      expect(completedDetail?.activeTurnActivity).toBeNull();
      expect(completedDetail?.turnActivities?.[a1.id]).toMatchObject({
        planSteps: [
          { content: "Update DB schema", status: "completed" },
          { content: "Render PlanStepsCard", status: "in_progress" }
        ],
        focusText: "Applying v8 migration"
      });
    } finally {
      migratedDb.close();
    }

    const verifyDb = new Database(dbPath, { readonly: true });
    try {
      const versionRow = verifyDb
        .prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'")
        .get() as { value: string };
      expect(versionRow.value).toBe("11");
      expect(verifyDb.pragma("foreign_key_check")).toEqual([]);
    } finally {
      verifyDb.close();
    }
  });

  it("migrates v9 -> v10 losslessly, reconstructs backgroundTasks/lastTurnError, and preserves attachments on revert/retry", () => {
    const dbPath = makeTempDbPath();
    const seedDb = createDatabase(dbPath);
    let sessionId = "";
    let attachmentId = "";
    let userMsgId = "";
    try {
      const session = seedDb.createSession({ repoName: "alpha", title: "v9 Upgrade" });
      sessionId = session.id;
      const pending = seedDb.createPendingAttachment({
        sessionId,
        filename: "shot.png",
        storedName: "shot-1.png",
        mimeType: "image/png",
        sizeBytes: 1234,
        sha256: "abc999"
      });
      attachmentId = pending.id;
      const u1 = seedDb.addMessage({
        sessionId,
        role: "user",
        content: "Analyze this",
        attachmentIds: [attachmentId]
      });
      userMsgId = u1.id;
      seedDb.appendEvent({ sessionId, type: "user_message", payload: { message: u1 } });
    } finally {
      seedDb.close();
    }

    // Downgrade schema_version to '9' and drop v10 table/column to simulate a real v9 database.
    const raw = new Database(dbPath);
    try {
      raw.pragma("foreign_keys = OFF");
      raw.exec(`
        DROP TABLE IF EXISTS notifications;
        CREATE TABLE turn_usage_v9 (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
          provider_id TEXT NOT NULL DEFAULT 'agy',
          model_id TEXT,
          input_tokens INTEGER NOT NULL DEFAULT 0,
          output_tokens INTEGER NOT NULL DEFAULT 0,
          cached_read_tokens INTEGER NOT NULL DEFAULT 0,
          cached_write_tokens INTEGER NOT NULL DEFAULT 0,
          thought_tokens INTEGER NOT NULL DEFAULT 0,
          total_tokens INTEGER NOT NULL DEFAULT 0,
          context_used INTEGER,
          context_size INTEGER,
          stop_reason TEXT,
          duration_ms INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL
        );
        DROP TABLE turn_usage;
        ALTER TABLE turn_usage_v9 RENAME TO turn_usage;
        INSERT INTO schema_meta (key, value) VALUES ('schema_version', '9')
          ON CONFLICT(key) DO UPDATE SET value = excluded.value;
      `);
      raw.pragma("foreign_keys = ON");
    } finally {
      raw.close();
    }

    const db = createDatabase(dbPath);
    try {
      db.appendEvent({
        sessionId,
        type: "background_task_update",
        payload: {
          task: {
            id: "bg-1",
            kind: "subagent",
            title: "Code Reviewer",
            subtitle: "research",
            status: "running",
            startedAt: "2026-11-27T00:00:00.000Z"
          }
        }
      });
      const a1 = db.addMessage({ sessionId, role: "assistant", content: "⚠ Individual quota reached." });
      db.recordTurnUsage({
        sessionId,
        messageId: a1.id,
        inputTokens: 100,
        outputTokens: 20,
        cachedReadTokens: 0,
        cachedWriteTokens: 0,
        thoughtTokens: 0,
        totalTokens: 120,
        contextUsed: 120,
        contextSize: 1048576,
        stopReason: "end_turn",
        durationMs: 250
      });
      db.appendEvent({ sessionId, type: "turn_done", payload: { message: a1 } });

      const afterDone = db.getSession(sessionId);
      expect(afterDone?.turnActivities?.[a1.id]?.backgroundTasks?.[0]?.status).toBe("completed");
      expect(afterDone?.lastTurnError).toBeNull();

      // Retry prunes trailing assistant message and leaves user message + attachment intact.
      const retry = db.prepareMessageRetry(sessionId, userMsgId);
      expect(retry.outcome).toBe("ready");
      if (retry.outcome === "ready") {
        expect(retry.removedMessageIds).toEqual([a1.id]);
        expect(retry.attachments.map((att) => att.record.id)).toEqual([attachmentId]);
      }
      expect(db.listTurnUsage(sessionId)).toHaveLength(0);

      // Simulate turn_error hydration + notification upsert + revert preserving attachment as pending.
      db.appendEvent({ sessionId, type: "turn_error", payload: { error: "ACP crashed" } });
      expect(db.getSession(sessionId)?.lastTurnError).toBe("ACP crashed");

      const notif = db.upsertNotification({
        sessionId,
        kind: "turn_error",
        title: "Session turn failed",
        body: "ACP crashed"
      });
      expect(notif?.sessionId).toBe(sessionId);
      expect(db.listNotifications().unreadCount).toBe(1);

      const reverted = db.revertToMessage(sessionId, userMsgId);
      expect(reverted.outcome).toBe("reverted");
      if (reverted.outcome === "reverted") {
        expect(reverted.restoredContent).toBe("Analyze this");
        expect(reverted.restoredAttachments.map((att) => att.id)).toEqual([attachmentId]);
        expect(reverted.restoredAttachments[0]?.messageId).toBeNull();
      }
      expect(db.listPendingAttachments(sessionId).map((att) => att.id)).toEqual([attachmentId]);
      expect(db.findAttachmentBySha256(sessionId, "abc999")?.record.id).toBe(attachmentId);
    } finally {
      db.close();
    }
  });

  it("migrates a v8 database (without message_attachments, notifications, or turn_usage.message_id) to v10", () => {
    const dbPath = makeTempDbPath();
    const seedDb = createDatabase(dbPath);
    let sessionId = "";
    let userMsgId = "";
    try {
      const session = seedDb.createSession({ repoName: "alpha", title: "v8 Legacy" });
      sessionId = session.id;
      const u1 = seedDb.addMessage({ sessionId, role: "user", content: "Legacy v8 question" });
      userMsgId = u1.id;
      seedDb.appendEvent({ sessionId, type: "user_message", payload: { message: u1 } });
      seedDb.recordTurnUsage({
        sessionId,
        inputTokens: 50,
        outputTokens: 10,
        cachedReadTokens: 0,
        cachedWriteTokens: 0,
        thoughtTokens: 0,
        totalTokens: 60,
        contextUsed: 60,
        contextSize: 1000,
        stopReason: "end_turn",
        durationMs: 100
      });
    } finally {
      seedDb.close();
    }

    const raw = new Database(dbPath);
    try {
      raw.pragma("foreign_keys = OFF");
      raw.exec(`
        DROP TABLE IF EXISTS message_attachments;
        DROP TABLE IF EXISTS notifications;
        CREATE TABLE turn_usage_v8 (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
          provider_id TEXT NOT NULL DEFAULT 'agy',
          model_id TEXT,
          input_tokens INTEGER NOT NULL DEFAULT 0,
          output_tokens INTEGER NOT NULL DEFAULT 0,
          cached_read_tokens INTEGER NOT NULL DEFAULT 0,
          cached_write_tokens INTEGER NOT NULL DEFAULT 0,
          thought_tokens INTEGER NOT NULL DEFAULT 0,
          total_tokens INTEGER NOT NULL DEFAULT 0,
          context_used INTEGER,
          context_size INTEGER,
          stop_reason TEXT,
          duration_ms INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL
        );
        INSERT INTO turn_usage_v8 (
          id, session_id, provider_id, model_id,
          input_tokens, output_tokens, cached_read_tokens, cached_write_tokens,
          thought_tokens, total_tokens, context_used, context_size,
          stop_reason, duration_ms, created_at
        )
        SELECT
          id, session_id, provider_id, model_id,
          input_tokens, output_tokens, cached_read_tokens, cached_write_tokens,
          thought_tokens, total_tokens, context_used, context_size,
          stop_reason, duration_ms, created_at
        FROM turn_usage;
        DROP TABLE turn_usage;
        ALTER TABLE turn_usage_v8 RENAME TO turn_usage;
        INSERT INTO schema_meta (key, value) VALUES ('schema_version', '8')
          ON CONFLICT(key) DO UPDATE SET value = excluded.value;
      `);
      raw.pragma("foreign_keys = ON");
    } finally {
      raw.close();
    }

    const upgraded = createDatabase(dbPath);
    try {
      const detail = upgraded.getSession(sessionId);
      expect(detail?.messages.map((m) => m.id)).toEqual([userMsgId]);
      expect(upgraded.listTurnUsage(sessionId)).toHaveLength(1);
      expect(upgraded.listTurnUsage(sessionId)[0]?.messageId).toBeNull();

      const pending = upgraded.createPendingAttachment({
        sessionId,
        filename: "v8-shot.png",
        storedName: "v8-shot.png",
        mimeType: "image/png",
        sizeBytes: 512,
        sha256: "v8hash"
      });
      expect(pending.sessionId).toBe(sessionId);

      const notif = upgraded.upsertNotification({
        sessionId,
        kind: "turn_done",
        title: "Session result ready",
        body: "Migrated from v8 cleanly"
      });
      expect(notif?.kind).toBe("turn_done");
    } finally {
      upgraded.close();
    }

    const inspectDb = new Database(dbPath, { readonly: true });
    try {
      const versionRow = inspectDb
        .prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'")
        .get() as { value: string };
      expect(versionRow.value).toBe("11");
      expect(inspectDb.pragma("foreign_key_check")).toEqual([]);
    } finally {
      inspectDb.close();
    }
  });
});
