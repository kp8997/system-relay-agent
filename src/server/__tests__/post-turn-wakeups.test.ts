import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { GetSessionResponse, SessionEvent } from "../../shared/chat.js";
import { createFakeAcpRuntime } from "../acpRuntime.js";
import { createRelayAppHandle } from "../app.js";
import type { ServerConfig } from "../config.js";
import { createDatabase, type RelayDatabase } from "../db.js";

const AUTH_HEADERS = {
  "Tailscale-User-Login": "owner@example.com"
};
const JSON_HEADERS = { ...AUTH_HEADERS, "Content-Type": "application/json" };
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createWorkspaceWithRepo(repoName = "alpha"): string {
  const root = makeTempDir("relay-wakeup-repos-");
  fs.mkdirSync(path.join(root, repoName, ".git"), { recursive: true });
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

async function waitFor<T>(read: () => T | undefined | null, timeoutMs = 5_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = read();
    if (value !== undefined && value !== null) {
      return value;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting after ${timeoutMs}ms`);
}

function eventsOf(db: RelayDatabase, sessionId: string, type: SessionEvent["type"]) {
  return db.listEventsAfter(sessionId).filter((event) => event.type === type);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("post-turn autonomous wakeups (plan 49)", () => {
  it("opens an autonomous follow-up turn after end_turn, saves reply + usage + notification, and reloads cleanly", async () => {
    const reposRoot = createWorkspaceWithRepo("alpha");
    const db = createDatabase(":memory:");
    const runtime = createFakeAcpRuntime({ warmIdleMs: 5_000, autonomousSettleMs: 80 });
    const relay = createRelayAppHandle({ config: createTestConfig(reposRoot), db, runtime });

    try {
      const created = await relay.app.request("/api/sessions", {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify({ repoName: "alpha", title: "Wakeup test" })
      });
      expect(created.status).toBe(201);
      const { session } = (await created.json()) as { session: { id: string } };

      const sent = await relay.app.request(`/api/sessions/${session.id}/messages`, {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify({ content: "Check PR [POST_TURN_WAKEUP]" })
      });
      expect(sent.status).toBe(202);

      await waitFor(() => (eventsOf(db, session.id, "turn_done").length >= 2 ? true : undefined));

      const detailRes = await relay.app.request(`/api/sessions/${session.id}`, {
        headers: AUTH_HEADERS
      });
      expect(detailRes.status).toBe(200);
      const detail = (await detailRes.json()) as GetSessionResponse;

      const assistantMessages = detail.messages.filter((m) => m.role === "assistant");
      expect(assistantMessages).toHaveLength(2);
      expect(assistantMessages[1]!.content).toBe("Autonomous wakeup: CI passed and merged.");

      const autonomousUsage = detail.recentUsage?.find(
        (u) => u.messageId === assistantMessages[1]!.id
      );
      expect(autonomousUsage?.stopReason).toBe("autonomous");

      expect(detail.turnActivities?.[assistantMessages[1]!.id]?.thoughtText).toContain(
        "CI passed, checking merge status"
      );
      expect(
        detail.turnActivities?.[assistantMessages[1]!.id]?.toolCalls.map((t) => t.callId)
      ).toContain("auto-tc-1");

      const notifications = db.listNotifications({ limit: 10 }).notifications;
      const doneNotifications = notifications.filter((n) => n.kind === "turn_done");
      expect(doneNotifications.length).toBeGreaterThanOrEqual(2);
      expect(doneNotifications[0]!.body).toContain("Autonomous wakeup: CI passed and merged.");
    } finally {
      await runtime.close?.();
      relay.dispose();
      db.close();
    }
  });

  it("settles an autonomous turn immediately on explicit session_state_changed: idle", async () => {
    const reposRoot = createWorkspaceWithRepo("alpha");
    const db = createDatabase(":memory:");
    const runtime = createFakeAcpRuntime({ warmIdleMs: 10_000, autonomousSettleMs: 5_000 });
    const relay = createRelayAppHandle({ config: createTestConfig(reposRoot), db, runtime });

    try {
      const created = await relay.app.request("/api/sessions", {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify({ repoName: "alpha" })
      });
      const { session } = (await created.json()) as { session: { id: string } };

      const startedAt = Date.now();
      await relay.app.request(`/api/sessions/${session.id}/messages`, {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify({ content: "[POST_TURN_WAKEUP_IDLE]" })
      });

      await waitFor(() => (eventsOf(db, session.id, "turn_done").length >= 2 ? true : undefined), 1_500);
      expect(Date.now() - startedAt).toBeLessThan(1_500);
    } finally {
      await runtime.close?.();
      relay.dispose();
      db.close();
    }
  });

  it("handles unsolicited permission requests after end_turn through an autonomous turn", async () => {
    const reposRoot = createWorkspaceWithRepo("alpha");
    const db = createDatabase(":memory:");
    const runtime = createFakeAcpRuntime({ warmIdleMs: 5_000, autonomousSettleMs: 80 });
    const relay = createRelayAppHandle({ config: createTestConfig(reposRoot), db, runtime });

    try {
      const created = await relay.app.request("/api/sessions", {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify({ repoName: "alpha" })
      });
      const { session } = (await created.json()) as { session: { id: string } };

      await relay.app.request(`/api/sessions/${session.id}/messages`, {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify({ content: "[POST_TURN_WAKEUP_WITH_APPROVAL]" })
      });

      const approvalEvent = await waitFor(() => eventsOf(db, session.id, "approval_required")[0]);
      const approvalId =
        approvalEvent.type === "approval_required" ? approvalEvent.payload.approval.id : "";
      expect(approvalId).toBeTruthy();

      const approveRes = await relay.app.request(
        `/api/sessions/${session.id}/approvals/${approvalId}`,
        {
          method: "POST",
          headers: JSON_HEADERS,
          body: JSON.stringify({ decision: "approve" })
        }
      );
      expect(approveRes.status).toBe(200);

      await waitFor(() => (eventsOf(db, session.id, "turn_done").length >= 2 ? true : undefined));
      const detail = db.getSession(session.id)!;
      expect(detail.messages.at(-1)?.content).toContain("AutonomousMerge=selected:allow_once");
    } finally {
      await runtime.close?.();
      relay.dispose();
      db.close();
    }
  });

  it("drains queued messages onto the same warm container after an autonomous turn finishes", async () => {
    const reposRoot = createWorkspaceWithRepo("alpha");
    const db = createDatabase(":memory:");
    const runtime = createFakeAcpRuntime({ warmIdleMs: 5_000, autonomousSettleMs: 120 });
    const relay = createRelayAppHandle({ config: createTestConfig(reposRoot), db, runtime });

    try {
      const created = await relay.app.request("/api/sessions", {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify({ repoName: "alpha" })
      });
      const { session } = (await created.json()) as { session: { id: string } };

      await relay.app.request(`/api/sessions/${session.id}/messages`, {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify({ content: "[POOL_INFO] [POST_TURN_WAKEUP]" })
      });

      // Wait for Turn 1 to end and the autonomous turn to become active.
      await waitFor(() => (eventsOf(db, session.id, "turn_done").length >= 1 ? true : undefined));
      await waitFor(() => eventsOf(db, session.id, "thought_delta")[0]);

      const queueRes = await relay.app.request(`/api/sessions/${session.id}/queue`, {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify({ content: "[POOL_INFO] queued follow-up" })
      });
      expect(queueRes.status).toBe(202);

      await waitFor(() => (eventsOf(db, session.id, "turn_done").length >= 3 ? true : undefined));

      const detail = db.getSession(session.id)!;
      const assistantMessages = detail.messages.filter((m) => m.role === "assistant");
      expect(assistantMessages).toHaveLength(3);
      const pid1 = assistantMessages[0]!.content.match(/POOL_INFO\(pid=(\d+),/)?.[1];
      const pid3 = assistantMessages[2]!.content.match(/POOL_INFO\(pid=(\d+),.*turns=(\d+)/);
      expect(pid1).toBeTruthy();
      expect(pid3?.[1]).toBe(pid1);
      expect(pid3?.[2]).toBe("2");
    } finally {
      await runtime.close?.();
      relay.dispose();
      db.close();
    }
  });

  it("cancels an active autonomous turn cleanly", async () => {
    const reposRoot = createWorkspaceWithRepo("alpha");
    const db = createDatabase(":memory:");
    const runtime = createFakeAcpRuntime({ warmIdleMs: 5_000, autonomousSettleMs: 2_000 });
    const relay = createRelayAppHandle({ config: createTestConfig(reposRoot), db, runtime });

    try {
      const created = await relay.app.request("/api/sessions", {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify({ repoName: "alpha" })
      });
      const { session } = (await created.json()) as { session: { id: string } };

      await relay.app.request(`/api/sessions/${session.id}/messages`, {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify({ content: "[POST_TURN_WAKEUP]" })
      });

      await waitFor(() => (eventsOf(db, session.id, "turn_done").length >= 1 ? true : undefined));
      await waitFor(() => eventsOf(db, session.id, "thought_delta")[0]);

      const cancelRes = await relay.app.request(`/api/sessions/${session.id}/cancel`, {
        method: "POST",
        headers: AUTH_HEADERS
      });
      expect(cancelRes.status).toBe(200);

      const cancelled = await waitFor(() => eventsOf(db, session.id, "turn_cancelled")[0]);
      expect(cancelled.type === "turn_cancelled" && cancelled.payload.reason).toBe(
        "Cancelled by user"
      );
    } finally {
      await runtime.close?.();
      relay.dispose();
      db.close();
    }
  });

  it("detects a crashed autonomous turn in db.listOpenTurns when assistant events appear after turn_done", () => {
    const db = createDatabase(":memory:");
    try {
      const session = db.createSession({ repoName: "alpha" });
      const user = db.addMessage({ sessionId: session.id, role: "user", content: "hi" });
      db.appendEvent({ sessionId: session.id, type: "user_message", payload: { message: user } });
      const reply1 = db.addMessage({ sessionId: session.id, role: "assistant", content: "waiting" });
      db.appendEvent({ sessionId: session.id, type: "turn_done", payload: { message: reply1 } });

      expect(db.listOpenTurns(new Date(Date.now() - 60_000).toISOString())).toEqual([]);

      db.appendEvent({
        sessionId: session.id,
        type: "assistant_delta",
        payload: { delta: "Partial autonomous reply" }
      });

      expect(db.listOpenTurns(new Date(Date.now() - 60_000).toISOString())).toEqual([session.id]);
    } finally {
      db.close();
    }
  });
});
