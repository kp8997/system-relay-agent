import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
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
});
