import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RELAY_CRASH_REASON, type GetSessionResponse, type SessionEvent } from "../../shared/chat.js";
import { CHAT_CRASH_RESUME_PROMPT, createRelayAppHandle } from "../app.js";
import { createFakeAcpRuntime, type AgentRuntime } from "../acpRuntime.js";
import type { ServerConfig } from "../config.js";
import { createDatabase, type RelayDatabase } from "../db.js";

/**
 * Plan 26: a crash (OOM, kill) ends no turn. On the next start the relay closes the turn, keeps
 * what it did, and continues it in the same agent session; Retry no longer throws that away.
 */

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

const eventsOf = (db: RelayDatabase, sessionId: string, type: SessionEvent["type"]) =>
  db.listEventsAfter(sessionId).filter((event) => event.type === type);

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** A session whose last turn did work and then the relay died: no turn end recorded. */
function setUp(options: { userText?: string } = {}) {
  const reposRoot = makeTempDir("relay-crash-repos-");
  fs.mkdirSync(path.join(reposRoot, "alpha", ".git"), { recursive: true });
  const dbPath = path.join(makeTempDir("relay-crash-db-"), "relay.db");
  const config = testConfig(reposRoot, dbPath);
  const db = createDatabase(dbPath);
  const session = db.createSession({ repoName: "alpha" });
  const sessionId = session.id;
  db.setAgentSessionId(sessionId, "agent-session-1");
  const user = db.addMessage({ sessionId, role: "user", content: options.userText ?? "Fix the composer" });
  db.appendEvent({ sessionId, type: "user_message", payload: { message: user } });
  db.appendEvent({
    sessionId,
    type: "tool_call",
    payload: { callId: "t1", title: "Read ChatWorkspace.tsx", status: "completed" }
  });
  db.appendEvent({
    sessionId,
    type: "plan_update",
    payload: { entries: [{ content: "Fix focus border", priority: "high", status: "in_progress" }] }
  });
  db.appendEvent({ sessionId, type: "assistant_delta", payload: { delta: "Halfway there." } });
  return { config, db, sessionId, userId: user.id };
}

describe("crashed turns (plan 26)", () => {
  it("closes a turn a crash left open, keeps its output, and continues it in the same agent session", async () => {
    const { config, db, sessionId } = setUp();
    const relay = createRelayAppHandle({ config, db });
    try {
      const closed = await waitFor(() => eventsOf(db, sessionId, "turn_cancelled")[0]);
      expect(closed.type === "turn_cancelled" && closed.payload.reason).toBe(RELAY_CRASH_REASON);
      const saved = closed.type === "turn_cancelled" ? closed.payload.message : undefined;
      expect(saved).toMatchObject({ role: "assistant", content: "Halfway there.", interrupted: "restart" });

      const resumed = await waitFor(() => eventsOf(db, sessionId, "turn_done")[0]);
      expect(resumed.type === "turn_done" && resumed.payload.message.content).toContain(CHAT_CRASH_RESUME_PROMPT);
      expect(db.getAgentSessionId(sessionId)).not.toBeNull();

      const res = await relay.app.request(`/api/sessions/${sessionId}`, { headers: AUTH_HEADERS });
      const loaded = (await res.json()) as GetSessionResponse;
      const cutOff = loaded.messages.find((m) => m.id === saved?.id);
      expect(cutOff?.interrupted).toBe("restart");
      expect(loaded.turnActivities?.[saved!.id]?.toolCalls.map((call) => call.callId)).toEqual(["t1"]);
      expect(loaded.turnActivities?.[saved!.id]?.planSteps).toHaveLength(1);
    } finally {
      relay.dispose();
      db.close();
    }
  });

  it("does not resume a crash resume that was itself cut off by a crash", async () => {
    const { config, db, sessionId } = setUp({ userText: CHAT_CRASH_RESUME_PROMPT });
    const relay = createRelayAppHandle({ config, db });
    try {
      await waitFor(() => eventsOf(db, sessionId, "turn_cancelled")[0]);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(eventsOf(db, sessionId, "user_message")).toHaveLength(1);
      expect(eventsOf(db, sessionId, "turn_done")).toEqual([]);
    } finally {
      relay.dispose();
      db.close();
    }
  });

  it("leaves turns that ended, and old open turns, alone", async () => {
    const { config, db, sessionId } = setUp();
    const done = db.addMessage({ sessionId, role: "assistant", content: "Done." });
    db.appendEvent({ sessionId, type: "turn_done", payload: { message: done } });
    expect(db.listOpenTurns(new Date(Date.now() - 60_000).toISOString())).toEqual([]);
    db.appendEvent({ sessionId, type: "user_message", payload: { message: done } });
    expect(db.listOpenTurns(new Date(Date.now() - 60_000).toISOString())).toEqual([sessionId]);
    expect(db.listOpenTurns(new Date(Date.now() + 60_000).toISOString())).toEqual([]);
    db.close();
    void config;
  });

  it("Retry keeps the agent's session when it removes no finished reply, and resets it when it does", async () => {
    const { config, db, sessionId, userId } = setUp();
    // The turn ended in an error before writing a reply: Retry removes nothing.
    db.appendEvent({ sessionId, type: "turn_error", payload: { error: "boom" } });
    const relay = createRelayAppHandle({ config, db });
    try {
      const retry = await relay.app.request(`/api/sessions/${sessionId}/messages/${userId}/retry`, {
        method: "POST",
        headers: JSON_HEADERS
      });
      expect(retry.status).toBe(202);
      const reverted = eventsOf(db, sessionId, "session_reverted").at(-1);
      expect(reverted?.type === "session_reverted" && reverted.payload.removedMessageIds).toEqual([]);
      expect(db.getAgentSessionId(sessionId)).toBe("agent-session-1");
      await waitFor(() => eventsOf(db, sessionId, "turn_done")[0]);

      // Now the reply is a finished one: retrying replaces it and the agent starts over.
      db.setAgentSessionId(sessionId, "agent-session-2");
      const again = await relay.app.request(`/api/sessions/${sessionId}/messages/${userId}/retry`, {
        method: "POST",
        headers: JSON_HEADERS
      });
      expect(again.status).toBe(202);
      const second = eventsOf(db, sessionId, "session_reverted").at(-1);
      expect(second?.type === "session_reverted" && second.payload.removedMessageIds.length).toBe(1);
      expect(db.getAgentSessionId(sessionId)).not.toBe("agent-session-2");

      // The first attempt's steps stay visible above the new ones.
      await waitFor(() => (eventsOf(db, sessionId, "turn_done").length === 2 ? true : undefined));
      const res = await relay.app.request(`/api/sessions/${sessionId}`, { headers: AUTH_HEADERS });
      const loaded = (await res.json()) as GetSessionResponse;
      const stopped = loaded.messages.filter((m) => m.interrupted === "error");
      expect(stopped).toHaveLength(1);
      expect(loaded.turnActivities?.[stopped[0]!.id]?.toolCalls.map((call) => call.callId)).toEqual(["t1"]);
    } finally {
      relay.dispose();
      db.close();
    }
  });

  it("notes in the turn whether the agent's conversation was continued or had to start over", async () => {
    const { config, db, sessionId } = setUp();
    const base = createFakeAcpRuntime();
    let reopenWorks = true;
    // Like the real runtime: the agent session is reported once per connection (cold start).
    let connected = false;
    const runtime: AgentRuntime = {
      runTurn: async (input) => {
        // The fake runtime reports its own agent session; this test decides instead.
        const { onAgentSession, ...rest } = input;
        if (connected) {
          return base.runTurn(rest);
        }
        connected = true;
        onAgentSession?.(
          reopenWorks && input.agentSessionId
            ? { agentSessionId: input.agentSessionId, how: "resumed" }
            : { agentSessionId: "agent-session-new", how: "new" }
        );
        return base.runTurn(rest);
      },
      close: async () => {
        await base.close?.();
      }
    };
    const relay = createRelayAppHandle({ config, db, runtime });
    try {
      // The crash resume reopened the stored conversation.
      await waitFor(() => eventsOf(db, sessionId, "turn_done")[0]);
      const opened = eventsOf(db, sessionId, "agent_session_opened");
      expect(opened.map((event) => event.type === "agent_session_opened" && event.payload.how)).toEqual(["resumed"]);
      let loaded = (await (await relay.app.request(`/api/sessions/${sessionId}`, { headers: AUTH_HEADERS })).json()) as GetSessionResponse;
      const reply = loaded.messages.at(-1)!;
      expect(loaded.turnActivities?.[reply.id]?.receipts.map((receipt) => receipt.label)).toContain(
        "Continued Antigravity's conversation"
      );

      // Next cold start: reopening fails, and the note says the agent started over.
      reopenWorks = false;
      connected = false;
      await relay.app.request(`/api/sessions/${sessionId}/messages`, {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify({ content: "next" })
      });
      await waitFor(() => (eventsOf(db, sessionId, "turn_done").length === 2 ? true : undefined));
      loaded = (await (await relay.app.request(`/api/sessions/${sessionId}`, { headers: AUTH_HEADERS })).json()) as GetSessionResponse;
      const second = loaded.messages.at(-1)!;
      expect(loaded.turnActivities?.[second.id]?.receipts.map((receipt) => receipt.label)).toContain(
        "Started a new Antigravity conversation: the old one couldn't be reopened"
      );

      // A cold start with no stored conversation stays quiet.
      db.setAgentSessionId(sessionId, null);
      connected = false;
      const before = eventsOf(db, sessionId, "agent_session_opened").length;
      await relay.app.request(`/api/sessions/${sessionId}/messages`, {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify({ content: "again" })
      });
      await waitFor(() => (eventsOf(db, sessionId, "turn_done").length === 3 ? true : undefined));
      expect(eventsOf(db, sessionId, "agent_session_opened")).toHaveLength(before);
    } finally {
      relay.dispose();
      db.close();
    }
  });
});
