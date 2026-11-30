import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import type { SessionFootprint, SessionRecord } from "../../shared/chat.js";
import { createRelayApp } from "../app.js";
import type { ServerConfig } from "../config.js";
import { createDatabase } from "../db.js";
import { createSessionEventBus } from "../eventBus.js";

const AUTH_HEADERS = { "Tailscale-User-Login": "owner@example.com" };
const JSON_HEADERS = { ...AUTH_HEADERS, "Content-Type": "application/json" };

const tempDirs: string[] = [];

function makeReposRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "relay-session-controls-"));
  tempDirs.push(root);
  fs.mkdirSync(path.join(root, "alpha", ".git"), { recursive: true });
  return root;
}

function createTestConfig(reposRoot: string): ServerConfig {
  return {
    host: "127.0.0.1",
    port: 8787,
    dbPath: ":memory:",
    reposRoot,
    auth: {
      allowedTailscaleUser: "owner@example.com",
      isProduction: false,
      devAuthBypass: false,
      devAuthUser: "dev@local.tailnet"
    },
    runtimeMode: "fake-acp"
  };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function createSession(
  app: ReturnType<typeof createRelayApp>,
  title: string
): Promise<SessionRecord> {
  const res = await app.request("/api/sessions", {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({ repoName: "alpha", title })
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { session: SessionRecord }).session;
}

async function listSessions(app: ReturnType<typeof createRelayApp>): Promise<SessionRecord[]> {
  const res = await app.request("/api/sessions", { headers: AUTH_HEADERS });
  return ((await res.json()) as { sessions: SessionRecord[] }).sessions;
}

describe("session list controls (Phase 11)", () => {
  it("lists a session only once it has a message, and pins float to the top", async () => {
    const db = createDatabase(":memory:");
    try {
      const app = createRelayApp({
        config: createTestConfig(makeReposRoot()),
        db,
        eventBus: createSessionEventBus()
      });
      const first = await createSession(app, "First");
      const second = await createSession(app, "Second");
      expect(await listSessions(app)).toEqual([]);

      db.addMessage({ sessionId: first.id, role: "user", content: "hello" });
      db.addMessage({ sessionId: second.id, role: "user", content: "hello again" });
      expect((await listSessions(app)).map((s) => s.id)).toEqual([second.id, first.id]);

      const pinRes = await app.request(`/api/sessions/${first.id}`, {
        method: "PATCH",
        headers: JSON_HEADERS,
        body: JSON.stringify({ pinned: true })
      });
      expect(pinRes.status).toBe(200);
      const pinned = ((await pinRes.json()) as { session: SessionRecord }).session;
      expect(pinned.pinnedAt).toEqual(expect.any(String));
      expect((await listSessions(app)).map((s) => s.id)).toEqual([first.id, second.id]);

      await app.request(`/api/sessions/${first.id}`, {
        method: "PATCH",
        headers: JSON_HEADERS,
        body: JSON.stringify({ pinned: false })
      });
      expect((await listSessions(app)).map((s) => s.id)).toEqual([second.id, first.id]);
    } finally {
      db.close();
    }
  });

  it("renames with validation and locks the title against agent-provided titles", async () => {
    const db = createDatabase(":memory:");
    try {
      const app = createRelayApp({
        config: createTestConfig(makeReposRoot()),
        db,
        eventBus: createSessionEventBus()
      });
      const session = await createSession(app, "Original");

      const badRes = await app.request(`/api/sessions/${session.id}`, {
        method: "PATCH",
        headers: JSON_HEADERS,
        body: JSON.stringify({ title: "   " })
      });
      expect(badRes.status).toBe(400);

      expect(db.applyAgentTitle(session.id, "Agent Title")).toBe(true);
      expect(db.getSession(session.id)?.session.title).toBe("Agent Title");

      const renameRes = await app.request(`/api/sessions/${session.id}`, {
        method: "PATCH",
        headers: JSON_HEADERS,
        body: JSON.stringify({ title: "  My Landing Page  " })
      });
      expect(renameRes.status).toBe(200);
      expect(((await renameRes.json()) as { session: SessionRecord }).session.title).toBe(
        "My Landing Page"
      );

      expect(db.applyAgentTitle(session.id, "Agent Retitle")).toBe(false);
      expect(db.getSession(session.id)?.session.title).toBe("My Landing Page");
    } finally {
      db.close();
    }
  });

  it("reports the delete footprint and discards only empty sessions", async () => {
    const db = createDatabase(":memory:");
    try {
      const app = createRelayApp({
        config: createTestConfig(makeReposRoot()),
        db,
        eventBus: createSessionEventBus()
      });
      const blank = await createSession(app, "Blank");
      const used = await createSession(app, "Used");
      db.addMessage({ sessionId: used.id, role: "user", content: "hi" });
      db.addMessage({ sessionId: used.id, role: "assistant", content: "hello" });

      const footprintRes = await app.request(`/api/sessions/${used.id}/footprint`, {
        headers: AUTH_HEADERS
      });
      expect(footprintRes.status).toBe(200);
      const footprint = (await footprintRes.json()) as SessionFootprint;
      expect(footprint).toEqual({ messageCount: 2, imageCount: 0, artifactCount: 0, totalBytes: 0 });

      const keepRes = await app.request(`/api/sessions/${used.id}/discard-if-empty`, {
        method: "POST",
        headers: AUTH_HEADERS
      });
      expect(await keepRes.json()).toEqual({ discarded: false, id: used.id });
      expect(db.sessionExists(used.id)).toBe(true);

      const discardRes = await app.request(`/api/sessions/${blank.id}/discard-if-empty`, {
        method: "POST",
        headers: AUTH_HEADERS
      });
      expect(await discardRes.json()).toEqual({ discarded: true, id: blank.id });
      expect(db.sessionExists(blank.id)).toBe(false);
    } finally {
      db.close();
    }
  });

  it("removes stale blank sessions on startup but keeps recent ones", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-stale-"));
    tempDirs.push(dir);
    const dbPath = path.join(dir, "relay.db");
    const db = createDatabase(dbPath);
    const stale = db.createSession({ repoName: "alpha", title: "Stale" });
    const fresh = db.createSession({ repoName: "alpha", title: "Fresh" });
    const used = db.createSession({ repoName: "alpha", title: "Used" });
    db.addMessage({ sessionId: used.id, role: "user", content: "hi" });
    db.close();

    const raw = new Database(dbPath);
    const old = new Date(Date.now() - 60 * 60_000).toISOString();
    raw.prepare("UPDATE sessions SET created_at = ? WHERE id IN (?, ?)").run(old, stale.id, used.id);
    raw.close();

    const reopened = createDatabase(dbPath);
    try {
      createRelayApp({
        config: createTestConfig(makeReposRoot()),
        db: reopened,
        eventBus: createSessionEventBus()
      });
      expect(reopened.sessionExists(stale.id)).toBe(false);
      expect(reopened.sessionExists(fresh.id)).toBe(true);
      expect(reopened.sessionExists(used.id)).toBe(true);
    } finally {
      reopened.close();
    }
  });

  it("upgrades a v10 database in place with pin and title-lock columns", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-v10-"));
    tempDirs.push(dir);
    const dbPath = path.join(dir, "relay.db");
    const db = createDatabase(dbPath);
    const session = db.createSession({ repoName: "alpha", title: "Legacy" });
    db.close();

    const raw = new Database(dbPath);
    raw.exec(`
      ALTER TABLE sessions DROP COLUMN pinned_at;
      ALTER TABLE sessions DROP COLUMN title_locked;
      ALTER TABLE sessions DROP COLUMN agent_session_id;
      UPDATE schema_meta SET value = '10' WHERE key = 'schema_version';
    `);
    raw.close();

    const upgraded = createDatabase(dbPath);
    try {
      expect(upgraded.setSessionPinned(session.id, true)?.pinnedAt).toEqual(expect.any(String));
      expect(upgraded.renameSession(session.id, "Renamed")?.title).toBe("Renamed");
      expect(upgraded.applyAgentTitle(session.id, "Agent")).toBe(false);
      // Plan 20: the agent session ID column is added on upgrade and round-trips.
      expect(upgraded.getAgentSessionId(session.id)).toBeNull();
      upgraded.setAgentSessionId(session.id, "agent-123");
      expect(upgraded.getAgentSessionId(session.id)).toBe("agent-123");
      upgraded.setAgentSessionId(session.id, null);
      expect(upgraded.getAgentSessionId(session.id)).toBeNull();
    } finally {
      upgraded.close();
    }
    const check = new Database(dbPath);
    const version = check
      .prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'")
      .get() as { value: string };
    check.close();
    expect(version.value).toBe("11");
  });
});
