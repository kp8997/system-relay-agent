import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import type { GetSessionResponse, SendMessageResponse, SessionEvent } from "../../shared/chat.js";
import { createFakeAcpRuntime, type AgentRuntime } from "../acpRuntime.js";
import { CHAT_BACKGROUND_RESUME_PROMPT, CHAT_RESUME_PROMPT, createRelayAppHandle } from "../app.js";
import type { ServerConfig } from "../config.js";
import { createDatabase, type RelayDatabase } from "../db.js";

const AUTH_HEADERS = { "Tailscale-User-Login": "owner@example.com" };
const JSON_HEADERS = { ...AUTH_HEADERS, "Content-Type": "application/json" };
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function testConfig(reposRoot: string, dbPath: string): ServerConfig {
  return {
    host: "127.0.0.1",
    port: 8787,
    dbPath,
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

async function waitFor<T>(read: () => T | undefined, timeoutMs = 5_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = read();
    if (value !== undefined) {
      return value;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("Timed out waiting");
}

const lastOfType = (db: RelayDatabase, sessionId: string, type: SessionEvent["type"]) =>
  db.listEventsAfter(sessionId).filter((event) => event.type === type).at(-1);

/** A fake runtime whose warm pool reports `watching` as idle with background work open. */
function watchingRuntime(): { runtime: AgentRuntime; watching: string | null } {
  const base = createFakeAcpRuntime();
  const state: { runtime: AgentRuntime; watching: string | null } = {
    watching: null,
    runtime: {
      runTurn: (input) => base.runTurn(input),
      getPoolSnapshot: () =>
        state.watching
          ? [
              {
                sessionId: state.watching,
                providerId: "agy",
                busy: false,
                turnCount: 1,
                lastUsedSeq: 1,
                createdAt: new Date().toISOString(),
                lastUsedAt: new Date().toISOString(),
                openBackgroundWork: true
              }
            ]
          : [],
      close: async () => {
        await base.close?.();
      }
    }
  };
  return state;
}

async function createAlphaSession(relay: { app: { request: (url: string, init: RequestInit) => Response | Promise<Response> } }): Promise<string> {
  const res = await relay.app.request("/api/sessions", {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({ repoName: "alpha" })
  });
  return ((await res.json()) as { session: { id: string } }).session.id;
}

async function sendMessage(
  relay: { app: { request: (url: string, init: RequestInit) => Response | Promise<Response> } },
  sessionId: string,
  content: string
): Promise<void> {
  const res = await relay.app.request(`/api/sessions/${sessionId}/messages`, {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({ content })
  });
  expect(res.status).toBe(202);
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("graceful drain on deploy (plan 20)", () => {
  it("interrupts slow turns at the timeout, queues new messages, and continues both after a restart", async () => {
    const reposRoot = makeTempDir("relay-drain-repos-");
    fs.mkdirSync(path.join(reposRoot, "alpha", ".git"), { recursive: true });
    const dbPath = path.join(makeTempDir("relay-drain-db-"), "relay.db");
    const config = testConfig(reposRoot, dbPath);

    const db1 = createDatabase(dbPath);
    const relay1 = createRelayAppHandle({ config, db: db1 });
    const createSession = async () => {
      const res = await relay1.app.request("/api/sessions", {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify({ repoName: "alpha" })
      });
      return ((await res.json()) as { session: { id: string } }).session.id;
    };
    const busy = await createSession();
    const idle = await createSession();

    // A turn that runs ~3 s, longer than the drain allows.
    const slow = await relay1.app.request(`/api/sessions/${busy}/messages`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ content: "[SLOW_CANCEL]" })
    });
    expect(slow.status).toBe(202);
    await new Promise((resolve) => setTimeout(resolve, 80));

    const draining = relay1.drain(100);

    // Sent during the drain: accepted and kept for after the restart.
    const queuedRes = await relay1.app.request(`/api/sessions/${idle}/messages`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ content: "Hello during the update" })
    });
    expect(queuedRes.status).toBe(202);
    expect(((await queuedRes.json()) as SendMessageResponse).status).toBe("queued");

    expect(await draining).toEqual({ finished: 0, interrupted: 1 });
    const paused = lastOfType(db1, busy, "turn_cancelled");
    expect(paused?.type === "turn_cancelled" && paused.payload.reason).toMatch(/^Paused for a relay update/);
    // What the agent wrote before the pause is kept as its reply.
    const partial = paused?.type === "turn_cancelled" ? paused.payload.message : undefined;
    expect(partial).toMatchObject({ role: "assistant", interrupted: "restart" });
    expect(partial?.content).toContain("Working...");
    expect(db1.listPendingTurns().map((p) => [p.sessionId, p.kind])).toEqual(
      expect.arrayContaining([
        [busy, "resume"],
        [idle, "message"]
      ])
    );
    relay1.dispose();
    db1.close();

    // The new relay process picks both up.
    const db2 = createDatabase(dbPath);
    const relay2 = createRelayAppHandle({ config, db: db2 });
    try {
      const resumed = await waitFor(() => {
        const done = lastOfType(db2, busy, "turn_done");
        return done && done.id > (paused?.id ?? 0) ? done : undefined;
      });
      expect(resumed.type === "turn_done" && resumed.payload.message.content).toContain(CHAT_RESUME_PROMPT);

      // After the restart the session still shows the cut-off reply, before the resume prompt.
      const res = await relay2.app.request(`/api/sessions/${busy}`, { headers: AUTH_HEADERS });
      const loaded = (await res.json()) as GetSessionResponse;
      const contents = loaded.messages.map((m) => [m.role, m.interrupted ?? null, m.content.slice(0, 20)]);
      expect(contents[0]).toEqual(["user", null, "[SLOW_CANCEL]"]);
      expect(contents[1]).toEqual(["assistant", "restart", expect.stringContaining("Working...")]);
      expect(contents[2]?.[0]).toBe("user");

      const started = await waitFor(() => lastOfType(db2, idle, "turn_done"));
      expect(started.type === "turn_done" && started.payload.message.content).toContain("Hello during the update");
      expect(db2.listPendingTurns()).toEqual([]);
    } finally {
      relay2.dispose();
      db2.close();
    }
  });

  it("wakes a session whose agent was still watching background work, to check it and report back (plan 50)", async () => {
    const reposRoot = makeTempDir("relay-drain-repos-");
    fs.mkdirSync(path.join(reposRoot, "alpha", ".git"), { recursive: true });
    const dbPath = path.join(makeTempDir("relay-drain-db-"), "relay.db");
    const config = testConfig(reposRoot, dbPath);

    const db1 = createDatabase(dbPath);
    const base = createFakeAcpRuntime();
    let watching: string | null = null;
    // Like the warm pool after a reply that started a deploy watch: idle, background work open.
    const runtime: AgentRuntime = {
      runTurn: (input) => base.runTurn(input),
      getPoolSnapshot: () =>
        watching
          ? [
              {
                sessionId: watching,
                providerId: "agy",
                busy: false,
                turnCount: 1,
                lastUsedSeq: 1,
                createdAt: new Date().toISOString(),
                lastUsedAt: new Date().toISOString(),
                openBackgroundWork: true
              }
            ]
          : [],
      close: async () => {
        await base.close?.();
      }
    };
    const relay1 = createRelayAppHandle({ config, db: db1, runtime });
    const created = await relay1.app.request("/api/sessions", {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ repoName: "alpha" })
    });
    const sessionId = ((await created.json()) as { session: { id: string } }).session.id;
    await relay1.app.request(`/api/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ content: "Merge it; I'll confirm when the deploy is live" })
    });
    const firstDone = await waitFor(() => lastOfType(db1, sessionId, "turn_done"));
    watching = sessionId;

    expect(await relay1.drain(100)).toEqual({ finished: 0, interrupted: 0 });
    expect(db1.listBackgroundWaits().map((w) => w.sessionId)).toEqual([sessionId]);
    expect(db1.listPendingTurns()).toEqual([]);
    relay1.dispose();
    db1.close();

    const db2 = createDatabase(dbPath);
    const relay2 = createRelayAppHandle({ config, db: db2 });
    try {
      const woke = await waitFor(() => {
        const done = lastOfType(db2, sessionId, "turn_done");
        return done && done.id > firstDone.id ? done : undefined;
      });
      expect(woke.type === "turn_done" && woke.payload.message.content).toContain(CHAT_BACKGROUND_RESUME_PROMPT);
      expect(db2.listPendingTurns()).toEqual([]);
      expect(db2.listBackgroundWaits()).toEqual([]);
    } finally {
      relay2.dispose();
      db2.close();
    }
  });

  it("also wakes a waiting session after a crash, with no drain (plan 51)", async () => {
    const reposRoot = makeTempDir("relay-drain-repos-");
    fs.mkdirSync(path.join(reposRoot, "alpha", ".git"), { recursive: true });
    const dbPath = path.join(makeTempDir("relay-drain-db-"), "relay.db");
    const config = testConfig(reposRoot, dbPath);

    const db1 = createDatabase(dbPath);
    const pool = watchingRuntime();
    const relay1 = createRelayAppHandle({ config, db: db1, runtime: pool.runtime });
    const sessionId = await createAlphaSession(relay1);
    // The agent replies, then keeps watching a deploy after its turn ends.
    pool.watching = sessionId;
    await sendMessage(relay1, sessionId, "Merge it; I'll confirm when the deploy is live");
    const firstDone = await waitFor(() => lastOfType(db1, sessionId, "turn_done"));
    // Recorded as soon as the turn ends, not only at a drain.
    await waitFor(() => (db1.listBackgroundWaits().length > 0 ? true : undefined));
    expect(db1.listBackgroundWaits().map((w) => w.sessionId)).toEqual([sessionId]);

    // Crash: no drain, the process just stops.
    relay1.dispose();
    db1.close();

    const db2 = createDatabase(dbPath);
    const relay2 = createRelayAppHandle({ config, db: db2 });
    try {
      const woke = await waitFor(() => {
        const done = lastOfType(db2, sessionId, "turn_done");
        return done && done.id > firstDone.id ? done : undefined;
      });
      expect(woke.type === "turn_done" && woke.payload.message.content).toContain(CHAT_BACKGROUND_RESUME_PROMPT);
      expect(db2.listBackgroundWaits()).toEqual([]);
    } finally {
      relay2.dispose();
      db2.close();
    }
  });

  it("forgets the wait once the background work ends, so a later restart doesn't wake it (plan 51)", async () => {
    const reposRoot = makeTempDir("relay-drain-repos-");
    fs.mkdirSync(path.join(reposRoot, "alpha", ".git"), { recursive: true });
    const db = createDatabase(":memory:");
    const pool = watchingRuntime();
    const relay = createRelayAppHandle({ config: testConfig(reposRoot, ":memory:"), db, runtime: pool.runtime });
    try {
      const sessionId = await createAlphaSession(relay);
      pool.watching = sessionId;
      await sendMessage(relay, sessionId, "Watch CI");
      await waitFor(() => (db.listBackgroundWaits().length > 0 ? true : undefined));

      // The watch finished; the next turn (here a new message) clears it and nothing re-adds it.
      pool.watching = null;
      await sendMessage(relay, sessionId, "Thanks");
      await waitFor(() => (lastOfType(db, sessionId, "turn_done") && db.listBackgroundWaits().length === 0 ? true : undefined));
      expect(db.listBackgroundWaits()).toEqual([]);
    } finally {
      relay.dispose();
      db.close();
    }
  });

  it("upgrades an existing pending_turns table so it can hold 'background' (plan 50)", () => {
    const dbPath = path.join(makeTempDir("relay-drain-db-"), "relay.db");
    const first = createDatabase(dbPath);
    const session = first.createSession({ repoName: null, title: "Old" });
    first.addPendingTurn({ sessionId: session.id, kind: "resume" });
    first.close();
    // Put back the table as plan 20 created it (CHECK without 'background').
    const raw = new Database(dbPath);
    raw.exec(`
      CREATE TABLE pending_turns_old (
        session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('resume', 'message')),
        message_id TEXT,
        created_at TEXT NOT NULL
      );
      INSERT INTO pending_turns_old SELECT * FROM pending_turns;
      DROP TABLE pending_turns;
      ALTER TABLE pending_turns_old RENAME TO pending_turns;
    `);
    raw.close();

    const upgraded = createDatabase(dbPath);
    try {
      expect(upgraded.listPendingTurns().map((p) => p.kind)).toEqual(["resume"]);
      upgraded.deletePendingTurn(session.id);
      expect(upgraded.addPendingTurn({ sessionId: session.id, kind: "background" })).toBe(true);
      expect(upgraded.listPendingTurns().map((p) => p.kind)).toEqual(["background"]);
    } finally {
      upgraded.close();
    }
  });

  it("finishes without interrupting when running turns end within the timeout", async () => {
    const reposRoot = makeTempDir("relay-drain-repos-");
    fs.mkdirSync(path.join(reposRoot, "alpha", ".git"), { recursive: true });
    const db = createDatabase(":memory:");
    const relay = createRelayAppHandle({ config: testConfig(reposRoot, ":memory:"), db });
    try {
      const created = await relay.app.request("/api/sessions", {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify({ repoName: "alpha" })
      });
      const sessionId = ((await created.json()) as { session: { id: string } }).session.id;
      await relay.app.request(`/api/sessions/${sessionId}/messages`, {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify({ content: "Quick one" })
      });
      expect(await relay.drain(5_000)).toEqual({ finished: 1, interrupted: 0 });
      expect(lastOfType(db, sessionId, "turn_done")).toBeDefined();
      expect(db.listPendingTurns()).toEqual([]);
    } finally {
      relay.dispose();
      db.close();
    }
  });
});

describe("deleting a session deletes the agent's saved session (plan 20)", () => {
  it("runs the agent's delete in the background with the stored ID", async () => {
    const reposRoot = makeTempDir("relay-forget-repos-");
    fs.mkdirSync(path.join(reposRoot, "alpha", ".git"), { recursive: true });
    const db = createDatabase(":memory:");
    const calls: Array<{ volume: string; script: string }> = [];
    const relay = createRelayAppHandle({
      config: testConfig(reposRoot, ":memory:"),
      db,
      agentStorageRunner: async (volume, script) => {
        calls.push({ volume, script });
        return "";
      }
    });
    try {
      const created = await relay.app.request("/api/sessions", {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify({ repoName: "alpha" })
      });
      const sessionId = ((await created.json()) as { session: { id: string } }).session.id;
      await relay.app.request(`/api/sessions/${sessionId}/messages`, {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify({ content: "Hello" })
      });
      await waitFor(() => lastOfType(db, sessionId, "turn_done"));
      const agentSessionId = db.getAgentSessionId(sessionId);
      expect(agentSessionId).toEqual(expect.any(String));

      const deleted = await relay.app.request(`/api/sessions/${sessionId}`, { method: "DELETE", headers: AUTH_HEADERS });
      expect(deleted.status).toBe(200);
      const call = await waitFor(() => calls.find((item) => item.script.includes("rm -rf")));
      expect(call.volume).toBe("system-relay-gemini-oauth");
      expect(call.script).toContain(`antigravity-cli/brain/${agentSessionId}`);
    } finally {
      relay.dispose();
      db.close();
    }
  });
});
