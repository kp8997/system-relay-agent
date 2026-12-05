import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { createDatabase } from "../db.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("events type migration (plan 26)", () => {
  it("adds agent_session_opened to the events CHECK without touching sessions or event ids", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-events-mig-"));
    dirs.push(dir);
    const file = path.join(dir, "relay.db");

    // A current database, then its events table put back to the previous CHECK.
    const db1 = createDatabase(file);
    const session = db1.createSession({ repoName: "alpha" });
    db1.setAgentSessionId(session.id, "agent-1");
    const user = db1.addMessage({ sessionId: session.id, role: "user", content: "hi" });
    const first = db1.appendEvent({ sessionId: session.id, type: "user_message", payload: { message: user } });
    const second = db1.appendEvent({ sessionId: session.id, type: "assistant_delta", payload: { delta: "ok" } });
    db1.close();
    const raw = new Database(file);
    const sql = (raw.prepare("SELECT sql FROM sqlite_master WHERE name = 'events'").get() as { sql: string }).sql;
    expect(sql).toContain("'agent_session_opened'");
    raw.pragma("foreign_keys = OFF");
    raw.exec(`
      UPDATE sessions SET archived_at = '2026-11-01T00:00:00Z', archive_key = 'archive/sessions/x.tar.gz', autonomy = 'full';
      CREATE TABLE events_old (${sql.slice(sql.indexOf("(") + 1, sql.lastIndexOf(")")).replace(",\n      'agent_session_opened'", "")});
      INSERT INTO events_old SELECT * FROM events;
      DROP TABLE events;
      ALTER TABLE events_old RENAME TO events;
    `);
    expect((raw.prepare("SELECT sql FROM sqlite_master WHERE name = 'events'").get() as { sql: string }).sql).not.toContain(
      "agent_session_opened"
    );
    raw.close();

    const db2 = createDatabase(file);
    try {
      expect(db2.listEventsAfter(session.id).map((event) => event.id)).toEqual([first.id, second.id]);
      expect(db2.getAgentSessionId(session.id)).toBe("agent-1");
      const opened = db2.appendEvent({
        sessionId: session.id,
        type: "agent_session_opened",
        payload: { how: "resumed", providerId: "agy" }
      });
      expect(opened.id).toBeGreaterThan(second.id);
    } finally {
      db2.close();
    }
    const check = new Database(file, { readonly: true });
    expect(check.prepare("SELECT archived_at, archive_key, autonomy FROM sessions").get()).toEqual({
      archived_at: "2026-11-01T00:00:00Z",
      archive_key: "archive/sessions/x.tar.gz",
      autonomy: "full"
    });
    expect(check.prepare("SELECT name FROM sqlite_master WHERE name = 'idx_events_session_id'").get()).toBeTruthy();
    check.close();
  });

  it("adds queue_updated (plan 35) to a database that predates it", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-events-mig-q-"));
    dirs.push(dir);
    const file = path.join(dir, "relay.db");
    const db1 = createDatabase(file);
    const session = db1.createSession({ repoName: "alpha" });
    const first = db1.appendEvent({ sessionId: session.id, type: "assistant_delta", payload: { delta: "ok" } });
    db1.close();
    const raw = new Database(file);
    const sql = (raw.prepare("SELECT sql FROM sqlite_master WHERE name = 'events'").get() as { sql: string }).sql;
    raw.pragma("foreign_keys = OFF");
    raw.exec(`
      CREATE TABLE events_old (${sql.slice(sql.indexOf("(") + 1, sql.lastIndexOf(")")).replace(",\n      'queue_updated'", "")});
      INSERT INTO events_old SELECT * FROM events;
      DROP TABLE events;
      ALTER TABLE events_old RENAME TO events;
    `);
    expect((raw.prepare("SELECT sql FROM sqlite_master WHERE name = 'events'").get() as { sql: string }).sql).not.toContain(
      "queue_updated"
    );
    raw.close();

    const db2 = createDatabase(file);
    try {
      const queued = db2.appendEvent({ sessionId: session.id, type: "queue_updated", payload: { queue: [] } });
      expect(queued.id).toBeGreaterThan(first.id);
    } finally {
      db2.close();
    }
  });
});
