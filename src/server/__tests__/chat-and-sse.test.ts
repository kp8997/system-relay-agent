import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionEvent } from "../../shared/chat.js";
import { createRelayApp } from "../app.js";
import { loadServerConfig, type ServerConfig } from "../config.js";
import { createDatabase } from "../db.js";
import { createSessionEventBus } from "../eventBus.js";

const AUTH_HEADERS = {
  "Tailscale-User-Login": "owner@example.com"
};

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createWorkspaceWithRepos(repoNames: string[]): string {
  const root = makeTempDir("relay-chat-repos-");
  for (const name of repoNames) {
    fs.mkdirSync(path.join(root, name, ".git"), { recursive: true });
  }
  return root;
}

function createTestConfig(reposRoot: string, overrides: Partial<ServerConfig> = {}): ServerConfig {
  return {
    host: "127.0.0.1",
    port: 8787,
    dbPath: ":memory:",
    reposRoot,
    auth: {
      allowedTailscaleUser: "owner@example.com",
      isProduction: false,
      devAuthBypass: false,
      devAuthUser: "dev@local.tailnet",
      ...overrides.auth
    },
    runtimeMode: "fake-acp",
    ...overrides
  };
}

interface ParsedSseFrame {
  id?: string;
  event?: string;
  data: string;
}

async function readSseEventsUntil(
  response: Response,
  predicate: (events: SessionEvent[], latest: SessionEvent) => boolean
): Promise<SessionEvent[]> {
  const body = response.body;
  if (!body) {
    throw new Error("Expected SSE response body");
  }
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const events: SessionEvent[] = [];

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      buffer += decoder.decode(value, { stream: true });

      let boundary = buffer.indexOf("\n\n");
      while (boundary !== -1) {
        const rawBlock = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        boundary = buffer.indexOf("\n\n");

        const frame = parseSseBlock(rawBlock);
        if (frame && frame.data) {
          const parsed = JSON.parse(frame.data) as SessionEvent;
          if (frame.id !== undefined) {
            expect(Number(frame.id)).toBe(parsed.id);
          }
          if (frame.event !== undefined) {
            expect(frame.event).toBe(parsed.type);
          }
          events.push(parsed);
          if (predicate(events, parsed)) {
            return events;
          }
        }
      }
    }
    return events;
  } finally {
    await reader.cancel();
  }
}

function parseSseBlock(block: string): ParsedSseFrame | null {
  const lines = block.split(/\r?\n/);
  let id: string | undefined;
  let event: string | undefined;
  const dataLines: string[] = [];

  for (const line of lines) {
    if (!line || line.startsWith(":")) {
      continue;
    }
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    const value = colon === -1 ? "" : line.slice(colon + 1).replace(/^ /, "");

    if (field === "id") {
      id = value;
    } else if (field === "event") {
      event = value;
    } else if (field === "data") {
      dataLines.push(value);
    }
  }

  if (dataLines.length === 0) {
    return null;
  }
  return { id, event, data: dataLines.join("\n") };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Chat, Sessions, Repos, and SSE Relay Endpoints", () => {
  it("loads REPOS_ROOT into ServerConfig with ./workspace/repos default", () => {
    const defaults = loadServerConfig({});
    expect(defaults.reposRoot).toBe("./workspace/repos");

    const custom = loadServerConfig({ REPOS_ROOT: "/srv/workspace/repos" });
    expect(custom.reposRoot).toBe("/srv/workspace/repos");
  });

  it("enforces Tailscale authentication across all chat/repo/SSE routes", async () => {
    const reposRoot = createWorkspaceWithRepos(["demo"]);
    const db = createDatabase(":memory:");
    try {
      const app = createRelayApp({ config: createTestConfig(reposRoot), db });
      const routes: Array<[string, RequestInit?]> = [
        ["/api/repos"],
        ["/api/sessions"],
        ["/api/sessions", { method: "POST", body: JSON.stringify({ repoName: "demo" }) }],
        ["/api/sessions/abc"],
        ["/api/sessions/abc/events"],
        ["/api/sessions/abc/messages", { method: "POST", body: JSON.stringify({ content: "hi" }) }]
      ];

      for (const [url, init] of routes) {
        const res401 = await app.request(url, init);
        expect(res401.status).toBe(401);

        const res403 = await app.request(url, {
          ...init,
          headers: { "Tailscale-User-Login": "stranger@example.com" }
        });
        expect(res403.status).toBe(403);
      }
    } finally {
      db.close();
    }
  });

  it("discovers repos, validates repoName on session creation, and returns 404 for unknown sessions", async () => {
    const reposRoot = createWorkspaceWithRepos(["alpha", "beta"]);
    fs.mkdirSync(path.join(reposRoot, "not-a-repo"), { recursive: true });
    const db = createDatabase(":memory:");

    try {
      const app = createRelayApp({ config: createTestConfig(reposRoot), db });

      const reposRes = await app.request("/api/repos", { headers: AUTH_HEADERS });
      expect(reposRes.status).toBe(200);
      await expect(reposRes.json()).resolves.toEqual({
        repos: [{ name: "alpha" }, { name: "beta" }]
      });

      const badRes = await app.request("/api/sessions", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ repoName: "../outside" })
      });
      expect(badRes.status).toBe(400);

      const createRes = await app.request("/api/sessions", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ repoName: "alpha", title: "Inspect Alpha" })
      });
      expect(createRes.status).toBe(201);
      const created = (await createRes.json()) as { session: { id: string; repoName: string; title: string } };
      expect(created.session.repoName).toBe("alpha");
      expect(created.session.title).toBe("Inspect Alpha");

      const listRes = await app.request("/api/sessions", { headers: AUTH_HEADERS });
      expect(listRes.status).toBe(200);
      const listed = (await listRes.json()) as { sessions: Array<{ id: string }> };
      expect(listed.sessions.map((s) => s.id)).toEqual([created.session.id]);

      const missingRes = await app.request("/api/sessions/does-not-exist", {
        headers: AUTH_HEADERS
      });
      expect(missingRes.status).toBe(404);
    } finally {
      db.close();
    }
  });

  it("streams live ACP events over SSE, persists messages, supports replay, and cleans up on abort", async () => {
    const reposRoot = createWorkspaceWithRepos(["gomoku"]);
    const db = createDatabase(":memory:");
    const eventBus = createSessionEventBus();

    try {
      const app = createRelayApp({ config: createTestConfig(reposRoot), db, eventBus });

      const createRes = await app.request("/api/sessions", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ repoName: "gomoku" })
      });
      const { session } = (await createRes.json()) as { session: { id: string } };

      const sseResponse = await app.request(`/api/sessions/${session.id}/events`, {
        headers: AUTH_HEADERS
      });
      expect(sseResponse.status).toBe(200);
      expect(sseResponse.headers.get("Content-Type")).toContain("text/event-stream");
      expect(eventBus.listenerCount(session.id)).toBe(1);

      const ssePromise = readSseEventsUntil(sseResponse, (_all, latest) => latest.type === "turn_done");

      const postRes = await app.request(`/api/sessions/${session.id}/messages`, {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "Explain board state" })
      });
      expect(postRes.status).toBe(201);
      const postBody = (await postRes.json()) as {
        status: string;
        userMessage: { role: string; content: string };
        assistantMessage: { role: string; content: string };
      };
      expect(postBody.status).toBe("completed");
      expect(postBody.assistantMessage.content).toContain("[gomoku]");
      expect(postBody.assistantMessage.content).toContain("Explain board state");

      const liveEvents = await ssePromise;
      expect(eventBus.listenerCount(session.id)).toBe(0);

      expect(liveEvents[0]?.type).toBe("user_message");
      const deltaEvents = liveEvents.filter((e) => e.type === "assistant_delta");
      expect(deltaEvents.length).toBeGreaterThan(1);
      expect(liveEvents.at(-1)?.type).toBe("turn_done");

      // Monotonic ascending integer IDs
      for (let i = 1; i < liveEvents.length; i += 1) {
        expect(liveEvents[i]!.id).toBeGreaterThan(liveEvents[i - 1]!.id);
      }

      // Persisted history matches turn
      const detailRes = await app.request(`/api/sessions/${session.id}`, {
        headers: AUTH_HEADERS
      });
      expect(detailRes.status).toBe(200);
      const detail = (await detailRes.json()) as {
        messages: Array<{ role: string; content: string }>;
      };
      expect(detail.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
      expect(detail.messages[1]?.content).toBe(postBody.assistantMessage.content);

      // Replay via ?after=<firstId>
      const firstId = liveEvents[0]!.id;
      const replayQueryRes = await app.request(
        `/api/sessions/${session.id}/events?after=${firstId}`,
        { headers: AUTH_HEADERS }
      );
      const replayedByQuery = await readSseEventsUntil(
        replayQueryRes,
        (_all, latest) => latest.type === "turn_done"
      );
      expect(replayedByQuery.map((e) => e.id)).toEqual(liveEvents.slice(1).map((e) => e.id));

      // Replay via Last-Event-ID header
      const secondId = liveEvents[1]!.id;
      const replayHeaderRes = await app.request(`/api/sessions/${session.id}/events`, {
        headers: { ...AUTH_HEADERS, "Last-Event-ID": String(secondId) }
      });
      const replayedByHeader = await readSseEventsUntil(
        replayHeaderRes,
        (_all, latest) => latest.type === "turn_done"
      );
      expect(replayedByHeader.map((e) => e.id)).toEqual(liveEvents.slice(2).map((e) => e.id));
    } finally {
      db.close();
    }
  });

  it("emits turn_error over SSE and returns error JSON without hanging on [FORCE_ERROR]", async () => {
    const reposRoot = createWorkspaceWithRepos(["english-app"]);
    const db = createDatabase(":memory:");

    try {
      const app = createRelayApp({ config: createTestConfig(reposRoot), db });
      const createRes = await app.request("/api/sessions", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ repoName: "english-app" })
      });
      const { session } = (await createRes.json()) as { session: { id: string } };

      const sseResponse = await app.request(`/api/sessions/${session.id}/events`, {
        headers: AUTH_HEADERS
      });
      const ssePromise = readSseEventsUntil(
        sseResponse,
        (_all, latest) => latest.type === "turn_error"
      );

      const postRes = await app.request(`/api/sessions/${session.id}/messages`, {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "Trigger [FORCE_ERROR]" })
      });
      expect(postRes.status).toBe(502);
      const postErr = (await postRes.json()) as { status: string; message: string };
      expect(postErr.status).toBe("error");
      expect(postErr.message).toMatch(/FORCE_ERROR|Forced error/i);

      const events = await ssePromise;
      expect(events.map((e) => e.type)).toEqual(["user_message", "turn_error"]);
      const errorEvent = events[1];
      if (errorEvent?.type === "turn_error") {
        expect(errorEvent.payload.error).toMatch(/FORCE_ERROR|Forced error/i);
      }
    } finally {
      db.close();
    }
  });

  it("retains prior turn context across multi-turn and reopened SQLite sessions", async () => {
    const tempDir = makeTempDir("relay-multiturn-");
    const reposRoot = createWorkspaceWithRepos(["wogi"]);
    const dbPath = path.join(tempDir, "relay.db");

    const db1 = createDatabase(dbPath);
    let sessionId = "";
    try {
      const app1 = createRelayApp({ config: createTestConfig(reposRoot, { dbPath }), db: db1 });
      const createRes = await app1.request("/api/sessions", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ repoName: "wogi" })
      });
      const created = (await createRes.json()) as { session: { id: string } };
      sessionId = created.session.id;

      const turn1Res = await app1.request(`/api/sessions/${sessionId}/messages`, {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "Remember keyword BANANA" })
      });
      expect(turn1Res.status).toBe(201);

      // Failed turn should not prevent subsequent turns from succeeding
      const errTurnRes = await app1.request(`/api/sessions/${sessionId}/messages`, {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "Ignore [FORCE_ERROR]" })
      });
      expect(errTurnRes.status).toBe(502);
    } finally {
      db1.close();
    }

    // Reopen SQLite database in a fresh app instance (simulating server restart / ephemeral docker run --rm)
    const db2 = createDatabase(dbPath);
    try {
      const app2 = createRelayApp({ config: createTestConfig(reposRoot, { dbPath }), db: db2 });
      const turn2Res = await app2.request(`/api/sessions/${sessionId}/messages`, {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "What keyword did I mention?" })
      });
      expect(turn2Res.status).toBe(201);
      const turn2Body = (await turn2Res.json()) as {
        assistantMessage: { content: string };
      };
      expect(turn2Body.assistantMessage.content).toContain("Remember keyword BANANA");
      expect(turn2Body.assistantMessage.content).toContain("What keyword did I mention?");
    } finally {
      db2.close();
    }
  });

  it("sends : keepalive SSE heartbeat every 15_000ms and cleans up timer/listeners on cancel", async () => {
    const reposRoot = createWorkspaceWithRepos(["alpha"]);
    const db = createDatabase(":memory:");
    const eventBus = createSessionEventBus();

    vi.useFakeTimers();
    try {
      const app = createRelayApp({ config: createTestConfig(reposRoot), db, eventBus });
      const createRes = await app.request("/api/sessions", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ repoName: "alpha" })
      });
      const { session } = (await createRes.json()) as { session: { id: string } };

      const sseRes = await app.request(`/api/sessions/${session.id}/events`, {
        headers: AUTH_HEADERS
      });
      expect(sseRes.status).toBe(200);
      expect(eventBus.listenerCount(session.id)).toBe(1);

      const reader = sseRes.body!.getReader();
      const decoder = new TextDecoder();

      const firstChunk = await reader.read();
      expect(firstChunk.done).toBe(false);
      expect(decoder.decode(firstChunk.value)).toContain(": connected");

      const heartbeatRead = reader.read();
      await vi.advanceTimersByTimeAsync(15_000);
      const heartbeatChunk = await heartbeatRead;
      expect(heartbeatChunk.done).toBe(false);
      expect(decoder.decode(heartbeatChunk.value)).toBe(": keepalive\n\n");

      await reader.cancel();
      await vi.advanceTimersByTimeAsync(0);
      expect(eventBus.listenerCount(session.id)).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
      db.close();
    }
  });
});
