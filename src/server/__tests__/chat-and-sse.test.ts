import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  GetSessionResponse,
  GetSessionUsageResponse,
  ProviderCapabilitiesResponse,
  SessionEvent
} from "../../shared/chat.js";
import type { RetryMessageResponse, RevertMessageResponse } from "../../shared/chat.js";
import { createFakeAcpRuntime, type AgentRuntime } from "../acpRuntime.js";
import { createRelayApp, startRelayServer } from "../app.js";
import { loadSandboxConfig, loadServerConfig, type ServerConfig } from "../config.js";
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
    try {
      await reader.cancel();
    } finally {
      reader.releaseLock();
    }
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

describe("Chat, Sessions, Repos, Resources, and SSE Relay Endpoints", () => {
  it("loads REPOS_ROOT into ServerConfig with ./workspace/repos default", () => {
    const defaults = loadServerConfig({});
    expect(defaults.reposRoot).toBe("./workspace/repos");

    const custom = loadServerConfig({ REPOS_ROOT: "/srv/workspace/repos" });
    expect(custom.reposRoot).toBe("/srv/workspace/repos");
  });

  it("enforces Tailscale authentication across all chat/repo/resource/SSE routes", async () => {
    const reposRoot = createWorkspaceWithRepos(["demo"]);
    const db = createDatabase(":memory:");
    try {
      const app = createRelayApp({ config: createTestConfig(reposRoot), db });
      const routes: Array<[string, RequestInit?]> = [
        ["/api/repos"],
        ["/api/resources?zone=context"],
        ["/api/sessions"],
        ["/api/sessions", { method: "POST", body: JSON.stringify({ repoName: "demo" }) }],
        ["/api/sessions/abc", { method: "PATCH", body: JSON.stringify({ mode: "plan" }) }],
        ["/api/sessions/abc"],
        ["/api/sessions/abc/events"],
        ["/api/sessions/abc/messages", { method: "POST", body: JSON.stringify({ content: "hi" }) }],
        ["/api/sessions/abc/cancel", { method: "POST" }]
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

  it("discovers repos, browses nested zone resources, validates session creation, and returns 404 for unknown sessions", async () => {
    const baseDir = makeTempDir("relay-workspace-browse-");
    const reposRoot = path.join(baseDir, "repos");
    const contextRoot = path.join(baseDir, "context");
    const uploadedDocsRoot = path.join(baseDir, "uploaded_documents");
    fs.mkdirSync(path.join(reposRoot, "alpha", ".git"), { recursive: true });
    fs.mkdirSync(path.join(reposRoot, "beta", ".git"), { recursive: true });
    fs.mkdirSync(path.join(reposRoot, "not-a-repo"), { recursive: true });
    fs.mkdirSync(path.join(contextRoot, "legacy", "src"), { recursive: true });
    fs.writeFileSync(path.join(contextRoot, "legacy", "src", "billing.ts"), "export {};");
    fs.writeFileSync(path.join(contextRoot, ".secret.env"), "NO");
    fs.mkdirSync(uploadedDocsRoot, { recursive: true });

    const db = createDatabase(":memory:");
    try {
      const config = loadServerConfig({
        ALLOWED_TAILSCALE_USER: "owner@example.com",
        REPOS_ROOT: reposRoot,
        CONTEXT_ROOT: contextRoot,
        UPLOADED_DOCS_ROOT: uploadedDocsRoot
      });
      const app = createRelayApp({ config, db });

      const reposRes = await app.request("/api/repos", { headers: AUTH_HEADERS });
      expect(reposRes.status).toBe(200);
      await expect(reposRes.json()).resolves.toEqual({
        repos: [{ name: "alpha" }, { name: "beta" }]
      });

      const ctxRes = await app.request("/api/resources?zone=context&path=legacy/src", {
        headers: AUTH_HEADERS
      });
      expect(ctxRes.status).toBe(200);
      await expect(ctxRes.json()).resolves.toEqual({
        zone: "context",
        currentPath: "legacy/src",
        entries: [{ zone: "context", name: "billing.ts", path: "legacy/src/billing.ts", kind: "file" }]
      });

      const escapeRes = await app.request("/api/resources?zone=context&path=../repos", {
        headers: AUTH_HEADERS
      });
      expect(escapeRes.status).toBe(400);

      const badRes = await app.request("/api/sessions", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ repoName: "../outside" })
      });
      expect(badRes.status).toBe(400);

      const emptyTargetRes = await app.request("/api/sessions", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ title: "No target" })
      });
      expect(emptyTargetRes.status).toBe(400);

      const contextExecuteReject = await app.request("/api/sessions", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({
          repoName: null,
          attachedResources: [{ zone: "context", path: "legacy/src" }],
          mode: "execute"
        })
      });
      expect(contextExecuteReject.status).toBe(400);

      const createRes = await app.request("/api/sessions", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({
          repoName: "alpha",
          attachedResources: [{ zone: "context", path: "legacy/src" }],
          title: "Inspect Alpha"
        })
      });
      expect(createRes.status).toBe(201);
      const created = (await createRes.json()) as {
        session: {
          id: string;
          repoName: string | null;
          mode: string;
          attachedResources: Array<{ zone: string; path: string }>;
          title: string;
        };
      };
      expect(created.session.repoName).toBe("alpha");
      expect(created.session.mode).toBe("execute");
      expect(created.session.attachedResources).toEqual([
        { zone: "context", path: "legacy/src", kind: "directory" }
      ]);
      expect(created.session.title).toBe("Inspect Alpha");

      // A blank session stays out of the default list until its first prompt.
      const listRes = await app.request("/api/sessions", { headers: AUTH_HEADERS });
      expect(listRes.status).toBe(200);
      const listed = (await listRes.json()) as { sessions: Array<{ id: string }> };
      expect(listed.sessions).toEqual([]);

      const listAllRes = await app.request("/api/sessions?includeEmpty=1", {
        headers: AUTH_HEADERS
      });
      const listedAll = (await listAllRes.json()) as { sessions: Array<{ id: string }> };
      expect(listedAll.sessions.map((s) => s.id)).toEqual([created.session.id]);

      const missingRes = await app.request("/api/sessions/does-not-exist", {
        headers: AUTH_HEADERS
      });
      expect(missingRes.status).toBe(404);
    } finally {
      db.close();
    }
  });

  it("streams async 202 ACP events over SSE, persists messages, supports replay, and cleans up on abort", async () => {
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
      expect(postRes.status).toBe(202);
      const postBody = (await postRes.json()) as {
        status: string;
        userMessage: { role: string; content: string };
      };
      expect(postBody.status).toBe("accepted");
      expect(postBody.userMessage.content).toBe("Explain board state");

      const liveEvents = await ssePromise;
      expect(eventBus.listenerCount(session.id)).toBe(0);

      expect(liveEvents[0]?.type).toBe("user_message");
      const deltaEvents = liveEvents.filter((e) => e.type === "assistant_delta");
      expect(deltaEvents.length).toBeGreaterThan(1);
      const doneEvent = liveEvents.at(-1);
      expect(doneEvent?.type).toBe("turn_done");
      const assistantText =
        doneEvent?.type === "turn_done" ? doneEvent.payload.message.content : "";
      expect(assistantText).toContain("[gomoku]");
      expect(assistantText).toContain("Explain board state");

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
        activeTurn: boolean;
        messages: Array<{ role: string; content: string }>;
      };
      expect(detail.activeTurn).toBe(false);
      expect(detail.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
      expect(detail.messages[1]?.content).toBe(assistantText);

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

  it("emits turn_error over SSE on [FORCE_ERROR] without hanging", async () => {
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
      expect(postRes.status).toBe(202);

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

  it("supports context-only sessions, PATCH updates, and active-turn cancellation + unlock", async () => {
    const baseDir = makeTempDir("relay-cancel-and-patch-");
    const reposRoot = path.join(baseDir, "repos");
    const contextRoot = path.join(baseDir, "context");
    const uploadsRoot = path.join(baseDir, "uploaded_documents");
    fs.mkdirSync(path.join(reposRoot, "alpha", ".git"), { recursive: true });
    fs.mkdirSync(path.join(contextRoot, "legacy", "payments"), { recursive: true });
    fs.mkdirSync(uploadsRoot, { recursive: true });

    const db = createDatabase(":memory:");
    try {
      const config = loadServerConfig({
        ALLOWED_TAILSCALE_USER: "owner@example.com",
        REPOS_ROOT: reposRoot,
        CONTEXT_ROOT: contextRoot,
        UPLOADED_DOCS_ROOT: uploadsRoot
      });
      const app = createRelayApp({ config, db });

      // Context-only session defaults to plan mode and denies switching to execute
      const ctxSessionRes = await app.request("/api/sessions", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({
          repoName: null,
          attachedResources: [{ zone: "context", path: "legacy/payments" }]
        })
      });
      expect(ctxSessionRes.status).toBe(201);
      const { session: ctxSession } = (await ctxSessionRes.json()) as {
        session: { id: string; mode: string; repoName: string | null };
      };
      expect(ctxSession.repoName).toBeNull();
      expect(ctxSession.mode).toBe("plan");

      const patchInvalidExec = await app.request(`/api/sessions/${ctxSession.id}`, {
        method: "PATCH",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "execute" })
      });
      expect(patchInvalidExec.status).toBe(400);

      // Repo session supports mode updates, rejects updates mid-turn, and supports cancellation
      const repoSessionRes = await app.request("/api/sessions", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ repoName: "alpha" })
      });
      const { session: repoSession } = (await repoSessionRes.json()) as {
        session: { id: string };
      };

      const patchIdle = await app.request(`/api/sessions/${repoSession.id}`, {
        method: "PATCH",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: "plan",
          attachedResources: [{ zone: "context", path: "legacy/payments" }]
        })
      });
      expect(patchIdle.status).toBe(200);

      const sseRes = await app.request(`/api/sessions/${repoSession.id}/events`, {
        headers: AUTH_HEADERS
      });
      const sseRunningPromise = readSseEventsUntil(
        sseRes,
        (_all, latest) => latest.type === "assistant_delta"
      );

      const slowPost = await app.request(`/api/sessions/${repoSession.id}/messages`, {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "Run [SLOW_CANCEL]" })
      });
      expect(slowPost.status).toBe(202);
      const firstBatch = await sseRunningPromise;
      const lastRunningEventId = firstBatch.at(-1)!.id;

      const activeDetailRes = await app.request(`/api/sessions/${repoSession.id}`, {
        headers: AUTH_HEADERS
      });
      const activeDetail = (await activeDetailRes.json()) as { activeTurn: boolean };
      expect(activeDetail.activeTurn).toBe(true);

      const patchBusy = await app.request(`/api/sessions/${repoSession.id}`, {
        method: "PATCH",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "execute" })
      });
      expect(patchBusy.status).toBe(409);

      const cancelSseRes = await app.request(
        `/api/sessions/${repoSession.id}/events?after=${lastRunningEventId}`,
        { headers: AUTH_HEADERS }
      );
      const cancelSsePromise = readSseEventsUntil(
        cancelSseRes,
        (_all, latest) => latest.type === "turn_cancelled"
      );

      const cancelRes = await app.request(`/api/sessions/${repoSession.id}/cancel`, {
        method: "POST",
        headers: AUTH_HEADERS
      });
      expect(cancelRes.status).toBe(200);
      await expect(cancelRes.json()).resolves.toEqual({ status: "cancelled" });
      await cancelSsePromise;

      const cancelAgain = await app.request(`/api/sessions/${repoSession.id}/cancel`, {
        method: "POST",
        headers: AUTH_HEADERS
      });
      expect(cancelAgain.status).toBe(409);

      // Subsequent turn succeeds after cancellation unlocked the session
      const nextSseRes = await app.request(`/api/sessions/${repoSession.id}/events`, {
        headers: AUTH_HEADERS
      });
      const nextSsePromise = readSseEventsUntil(
        nextSseRes,
        (_all, latest) => latest.type === "turn_done"
      );
      const followUpRes = await app.request(`/api/sessions/${repoSession.id}/messages`, {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "Follow up after cancel" })
      });
      expect(followUpRes.status).toBe(202);
      const followUpEvents = await nextSsePromise;
      const followUpDone = followUpEvents.at(-1);
      expect(followUpDone?.type).toBe("turn_done");
      if (followUpDone?.type === "turn_done") {
        expect(followUpDone.payload.message.content).toContain("Follow up after cancel");
        expect(followUpDone.payload.message.content).toContain("payments");
      }
    } finally {
      db.close();
    }
  });

  it("keeps the agent session across multi-turn and reopened SQLite sessions", async () => {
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

      const sse1 = await app1.request(`/api/sessions/${sessionId}/events`, { headers: AUTH_HEADERS });
      const sse1Promise = readSseEventsUntil(sse1, (_all, latest) => latest.type === "turn_done");
      const turn1Res = await app1.request(`/api/sessions/${sessionId}/messages`, {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "Remember keyword BANANA" })
      });
      expect(turn1Res.status).toBe(202);
      const turn1Events = await sse1Promise;
      const afterTurn1Id = turn1Events.at(-1)!.id;

      // Failed turn should not prevent subsequent turns from succeeding
      const sseErr = await app1.request(`/api/sessions/${sessionId}/events?after=${afterTurn1Id}`, {
        headers: AUTH_HEADERS
      });
      const sseErrPromise = readSseEventsUntil(
        sseErr,
        (_all, latest) => latest.type === "turn_error"
      );
      const errTurnRes = await app1.request(`/api/sessions/${sessionId}/messages`, {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "Ignore [FORCE_ERROR]" })
      });
      expect(errTurnRes.status).toBe(202);
      const errEvents = await sseErrPromise;
      const afterErrId = errEvents.at(-1)!.id;
      expect(afterErrId).toBeGreaterThan(afterTurn1Id);
    } finally {
      db1.close();
    }

    // Reopen SQLite database in a fresh app instance (simulating server restart / ephemeral docker run --rm)
    const db2 = createDatabase(dbPath);
    try {
      const app2 = createRelayApp({ config: createTestConfig(reposRoot, { dbPath }), db: db2 });
      // The agent's own session ID survives the restart, so turn 2 reopens it (plan 20).
      expect(db2.getAgentSessionId(sessionId)).toEqual(expect.any(String));
      const detailBeforeTurn2 = (await (
        await app2.request(`/api/sessions/${sessionId}`, { headers: AUTH_HEADERS })
      ).json()) as { latestEventId: number };
      const sse2 = await app2.request(
        `/api/sessions/${sessionId}/events?after=${detailBeforeTurn2.latestEventId}`,
        { headers: AUTH_HEADERS }
      );
      const sse2Promise = readSseEventsUntil(sse2, (_all, latest) => latest.type === "turn_done");

      const turn2Res = await app2.request(`/api/sessions/${sessionId}/messages`, {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "What keyword did I mention?" })
      });
      expect(turn2Res.status).toBe(202);

      const turn2Events = await sse2Promise;
      const doneEvent = turn2Events.at(-1);
      expect(doneEvent?.type).toBe("turn_done");
      if (doneEvent?.type === "turn_done") {
        // The reopened agent session holds turn 1 itself, so no history summary is pasted in.
        // (The fallback that pastes history when reopening fails is covered in session-pool.)
        expect(doneEvent.payload.message.content).not.toContain("Previous conversation context");
        expect(doneEvent.payload.message.content).toContain("What keyword did I mention?");
      }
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

  it("handles Tier 0/1/2 interactive approvals, session approval reuse, questions, thoughts, and tool calls over SSE", async () => {
    const workspaceBase = makeTempDir("relay-interactive-ws-");
    const reposRoot = path.join(workspaceBase, "repos");
    const contextRoot = path.join(workspaceBase, "context");
    const uploadedDocsRoot = path.join(workspaceBase, "uploaded_documents");
    fs.mkdirSync(path.join(reposRoot, "alpha", ".git"), { recursive: true });
    fs.writeFileSync(path.join(reposRoot, "alpha", "README.md"), "# Alpha\n");
    fs.mkdirSync(path.join(reposRoot, "alpha", "src"), { recursive: true });
    fs.writeFileSync(path.join(reposRoot, "alpha", "src", "index.ts"), "export const a = 1;\n");
    fs.writeFileSync(path.join(reposRoot, "alpha", "src", "helper.ts"), "export const b = 2;\n");
    fs.mkdirSync(path.join(contextRoot, "attached-ctx"), { recursive: true });
    fs.mkdirSync(uploadedDocsRoot, { recursive: true });

    const db = createDatabase(":memory:");
    try {
      const app = createRelayApp({
        config: createTestConfig(reposRoot, {
          sandbox: {
            ...loadSandboxConfig({}),
            contextRoot,
            uploadedDocsRoot
          }
        }),
        db
      });

      const createRes = await app.request("/api/sessions", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({
          repoName: "alpha",
          attachedResources: [{ zone: "context", path: "attached-ctx" }]
        })
      });
      expect(createRes.status).toBe(201);
      const { session } = (await createRes.json()) as { session: { id: string } };

      const sseRes = await app.request(`/api/sessions/${session.id}/events`, {
        headers: AUTH_HEADERS
      });
      const eventsPromise = readSseEventsUntil(sseRes, (_all, latest) => latest.type === "turn_done");

      // Trigger full interactive flow in one turn: Tier 0 read, Tier 1 x2, Tier 2 push, strict question
      const sendRes = await app.request(`/api/sessions/${session.id}/messages`, {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({
          content:
            "[THOUGHT] [TOOL_CALL] [NEED_READ_TIER0] [NEED_APPROVAL_TIER1_REPEAT] [NEED_APPROVAL_TIER2] [ASK_QUESTION_STRICT]"
        })
      });
      expect(sendRes.status).toBe(202);

      // Wait for Tier 1 approval_required
      let tier1ApprovalId = "";
      for (let i = 0; i < 60; i += 1) {
        const snapshot = (await (
          await app.request(`/api/sessions/${session.id}`, { headers: AUTH_HEADERS })
        ).json()) as GetSessionResponse;
        if (snapshot.pendingApprovals.length > 0) {
          expect(snapshot.activeTurn).toBe(true);
          expect(snapshot.pendingApprovals[0]?.tier).toBe(1);
          tier1ApprovalId = snapshot.pendingApprovals[0]!.id;
          break;
        }
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(tier1ApprovalId).not.toBe("");

      // Reject unauthenticated and invalid decision first
      const unauthApprove = await app.request(
        `/api/sessions/${session.id}/approvals/${tier1ApprovalId}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ decision: "approve_session" })
        }
      );
      expect(unauthApprove.status).toBe(401);

      const badDecision = await app.request(
        `/api/sessions/${session.id}/approvals/${tier1ApprovalId}`,
        {
          method: "POST",
          headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
          body: JSON.stringify({ decision: "invalid" })
        }
      );
      expect(badDecision.status).toBe(400);

      // Approve Tier 1 for session -> perm-edit-2 should auto-allow without prompting!
      const approveTier1Res = await app.request(
        `/api/sessions/${session.id}/approvals/${tier1ApprovalId}`,
        {
          method: "POST",
          headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
          body: JSON.stringify({ decision: "approve_session" })
        }
      );
      expect(approveTier1Res.status).toBe(200);
      expect(db.isToolApprovedForSession(session.id, "edit_file")).toBe(true);

      // Duplicate resolution returns 409; unknown approval returns 404
      const dupApprove = await app.request(
        `/api/sessions/${session.id}/approvals/${tier1ApprovalId}`,
        {
          method: "POST",
          headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
          body: JSON.stringify({ decision: "approve" })
        }
      );
      expect(dupApprove.status).toBe(409);

      const missingApprove = await app.request(`/api/sessions/${session.id}/approvals/missing-id`, {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ decision: "approve" })
      });
      expect(missingApprove.status).toBe(404);

      // Wait for Tier 2 approval_required
      let tier2ApprovalId = "";
      for (let i = 0; i < 60; i += 1) {
        const snapshot = (await (
          await app.request(`/api/sessions/${session.id}`, { headers: AUTH_HEADERS })
        ).json()) as GetSessionResponse;
        if (snapshot.pendingApprovals.length > 0) {
          expect(snapshot.pendingApprovals[0]?.tier).toBe(2);
          tier2ApprovalId = snapshot.pendingApprovals[0]!.id;
          break;
        }
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(tier2ApprovalId).not.toBe("");

      const approveTier2Res = await app.request(
        `/api/sessions/${session.id}/approvals/${tier2ApprovalId}`,
        {
          method: "POST",
          headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
          body: JSON.stringify({ decision: "approve" })
        }
      );
      expect(approveTier2Res.status).toBe(200);

      // Wait for strict question_required
      let questionId = "";
      for (let i = 0; i < 60; i += 1) {
        const snapshot = (await (
          await app.request(`/api/sessions/${session.id}`, { headers: AUTH_HEADERS })
        ).json()) as GetSessionResponse;
        if (snapshot.pendingQuestions.length > 0) {
          questionId = snapshot.pendingQuestions[0]!.id;
          break;
        }
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(questionId).not.toBe("");

      // Validate strict question rejections (free-text disallowed, unknown option, empty)
      const freeTextRejected = await app.request(
        `/api/sessions/${session.id}/questions/${questionId}`,
        {
          method: "POST",
          headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
          body: JSON.stringify({ text: "Custom free text" })
        }
      );
      expect(freeTextRejected.status).toBe(400);

      const unknownOptionRejected = await app.request(
        `/api/sessions/${session.id}/questions/${questionId}`,
        {
          method: "POST",
          headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
          body: JSON.stringify({ selectedOptionIds: ["nope"] })
        }
      );
      expect(unknownOptionRejected.status).toBe(400);

      const emptyQuestionRejected = await app.request(
        `/api/sessions/${session.id}/questions/${questionId}`,
        {
          method: "POST",
          headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
          body: JSON.stringify({})
        }
      );
      expect(emptyQuestionRejected.status).toBe(400);

      // Answer validly
      const answerRes = await app.request(`/api/sessions/${session.id}/questions/${questionId}`, {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ selectedOptionIds: ["opt_thorough"] })
      });
      expect(answerRes.status).toBe(200);

      // Duplicate answer returns 409
      const dupAnswer = await app.request(`/api/sessions/${session.id}/questions/${questionId}`, {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ selectedOptionIds: ["opt_fast"] })
      });
      expect(dupAnswer.status).toBe(409);

      const events = await eventsPromise;
      const eventTypes = events.map((ev) => ev.type);
      expect(eventTypes).toContain("thought_delta");
      expect(eventTypes).toContain("tool_call");
      expect(eventTypes).toContain("approval_required");
      expect(eventTypes).toContain("approval_resolved");
      expect(eventTypes).toContain("question_required");
      expect(eventTypes).toContain("question_answered");

      // Only 2 approval cards created (Tier 1 once, Tier 2 once); Tier 0 + second Tier 1 auto-allowed
      expect(events.filter((ev) => ev.type === "approval_required")).toHaveLength(2);

      const doneEvent = events.at(-1);
      expect(doneEvent?.type).toBe("turn_done");
      if (doneEvent?.type === "turn_done") {
        expect(doneEvent.payload.message.content).toContain("Tier0=selected:allow_once");
        expect(doneEvent.payload.message.content).toContain(
          "Tier1Repeat=selected:allow_always,selected:allow_always"
        );
        expect(doneEvent.payload.message.content).toContain("Tier2=selected:allow_once");
        expect(doneEvent.payload.message.content).toContain(
          'Answer={"selectedOptionIds":["opt_thorough"]}'
        );
      }
    } finally {
      db.close();
    }
  });

  it("auto-denies sibling/unattached path escapes without emitting approval_required and expires pending approvals on cancel", async () => {
    const workspaceBase = makeTempDir("relay-escape-ws-");
    const reposRoot = path.join(workspaceBase, "repos");
    const contextRoot = path.join(workspaceBase, "context");
    const uploadedDocsRoot = path.join(workspaceBase, "uploaded_documents");
    fs.mkdirSync(path.join(reposRoot, "alpha", ".git"), { recursive: true });
    fs.mkdirSync(path.join(reposRoot, "other-repo", ".git"), { recursive: true });
    fs.writeFileSync(path.join(reposRoot, "other-repo", ".env"), "OTHER=1\n");
    fs.mkdirSync(path.join(contextRoot, "attached-ok"), { recursive: true });
    fs.mkdirSync(path.join(contextRoot, "private-unattached"), { recursive: true });
    fs.writeFileSync(path.join(contextRoot, "private-unattached", "secret.txt"), "hidden\n");
    fs.mkdirSync(uploadedDocsRoot, { recursive: true });

    const db = createDatabase(":memory:");
    try {
      const app = createRelayApp({
        config: createTestConfig(reposRoot, {
          sandbox: {
            ...loadSandboxConfig({}),
            contextRoot,
            uploadedDocsRoot
          }
        }),
        db
      });

      const createRes = await app.request("/api/sessions", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({
          repoName: "alpha",
          attachedResources: [{ zone: "context", path: "attached-ok" }]
        })
      });
      const { session } = (await createRes.json()) as { session: { id: string } };

      const sse1 = await app.request(`/api/sessions/${session.id}/events`, {
        headers: AUTH_HEADERS
      });
      const sse1Promise = readSseEventsUntil(sse1, (_all, latest) => latest.type === "turn_done");

      const escapeMsg = await app.request(`/api/sessions/${session.id}/messages`, {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "[NEED_PATH_ESCAPE] [NEED_READ_UNATTACHED]" })
      });
      expect(escapeMsg.status).toBe(202);

      const events1 = await sse1Promise;
      expect(events1.filter((ev) => ev.type === "approval_required")).toHaveLength(0);
      const done1 = events1.at(-1);
      expect(done1?.type).toBe("turn_done");
      if (done1?.type === "turn_done") {
        expect(done1.payload.message.content).toContain("Escape=selected:reject_once");
        expect(done1.payload.message.content).toContain("Unattached=selected:reject_once");
      }

      // Now verify cancelling while awaiting Tier 1 approval expires it cleanly
      const latestBeforeCancel = events1.at(-1)!.id;
      const sse2 = await app.request(
        `/api/sessions/${session.id}/events?after=${latestBeforeCancel}`,
        { headers: AUTH_HEADERS }
      );
      const sse2Promise = readSseEventsUntil(
        sse2,
        (_all, latest) => latest.type === "turn_cancelled"
      );

      const tier1Msg = await app.request(`/api/sessions/${session.id}/messages`, {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "[NEED_APPROVAL_TIER1]" })
      });
      expect(tier1Msg.status).toBe(202);

      for (let i = 0; i < 60; i += 1) {
        const snapshot = (await (
          await app.request(`/api/sessions/${session.id}`, { headers: AUTH_HEADERS })
        ).json()) as GetSessionResponse;
        if (snapshot.pendingApprovals.length > 0) {
          break;
        }
        await new Promise((r) => setTimeout(r, 15));
      }

      const cancelRes = await app.request(`/api/sessions/${session.id}/cancel`, {
        method: "POST",
        headers: AUTH_HEADERS
      });
      expect(cancelRes.status).toBe(200);

      const events2 = await sse2Promise;
      const resolvedEv = events2.find((ev) => ev.type === "approval_resolved");
      expect(resolvedEv).toBeDefined();
      if (resolvedEv?.type === "approval_resolved") {
        expect(resolvedEv.payload.approval.status).toBe("expired");
      }
      expect(events2.at(-1)?.type).toBe("turn_cancelled");
    } finally {
      db.close();
    }
  });

  it("continues a turn the agent ended on a blocked tool call, telling it what was blocked", async () => {
    const reposRoot = createWorkspaceWithRepos(["alpha"]);
    const db = createDatabase(":memory:");
    try {
      const app = createRelayApp({ config: createTestConfig(reposRoot), db });
      const createRes = await app.request("/api/sessions", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ repoName: "alpha" })
      });
      const { session } = (await createRes.json()) as { session: { id: string } };

      const sse = await app.request(`/api/sessions/${session.id}/events`, { headers: AUTH_HEADERS });
      const eventsPromise = readSseEventsUntil(
        sse,
        (all) => all.filter((ev) => ev.type === "turn_done").length >= 2
      );
      const sendRes = await app.request(`/api/sessions/${session.id}/messages`, {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "[STOP_ON_BLOCK] save a skill" })
      });
      expect(sendRes.status).toBe(202);

      const events = await eventsPromise;
      const denied = events.find((ev) => ev.type === "approval_resolved");
      expect(denied?.type === "approval_resolved" && denied.payload.approval.detail.autoDenied).toBe(true);
      const dones = events.filter((ev) => ev.type === "turn_done");
      expect(dones[0]?.type === "turn_done" && dones[0].payload.message.content).toBe("");
      const userMessages = events.filter((ev) => ev.type === "user_message");
      expect(userMessages).toHaveLength(2);
      const nudge = userMessages[1]!.type === "user_message" ? userMessages[1]!.payload.message.content : "";
      expect(nudge).toContain("[Relay] Your last turn stopped");
      expect(nudge).toContain("File .git/info/exclude");
      expect(nudge).toContain("tell the user what you need");
      expect(dones[1]?.type === "turn_done" && dones[1].payload.message.content).toContain("Response: [Relay]");
    } finally {
      db.close();
    }
  });

  it("supports GET /api/skills, mid-session repo switching (Repo A -> Repo B -> Read-Only), and re-scoped Layer 2 Path Guard", async () => {
    const workspaceBase = makeTempDir("relay-repo-switch-");
    const reposRoot = path.join(workspaceBase, "repos");
    const contextRoot = path.join(workspaceBase, "context");
    const uploadedDocsRoot = path.join(workspaceBase, "uploaded_documents");
    const skillsRoot = path.join(workspaceBase, "skills");

    fs.mkdirSync(path.join(reposRoot, "alpha", ".git"), { recursive: true });
    fs.mkdirSync(path.join(reposRoot, "beta", ".git"), { recursive: true });
    fs.mkdirSync(path.join(contextRoot, "ref-notes"), { recursive: true });
    fs.mkdirSync(uploadedDocsRoot, { recursive: true });
    fs.mkdirSync(path.join(skillsRoot, "to-spec"), { recursive: true });
    fs.writeFileSync(
      path.join(skillsRoot, "to-spec", "SKILL.md"),
      "---\nname: to-spec\ndescription: Synthesize feature specs cleanly\n---\n"
    );

    const db = createDatabase(":memory:");
    try {
      const app = createRelayApp({
        config: createTestConfig(reposRoot, {
          sandbox: {
            ...loadSandboxConfig({}),
            contextRoot,
            uploadedDocsRoot,
            skillsRoot
          }
        }),
        db
      });

      const skillsRes = await app.request("/api/skills", { headers: AUTH_HEADERS });
      expect(skillsRes.status).toBe(200);
      await expect(skillsRes.json()).resolves.toEqual({
        skills: [
          {
            name: "to-spec",
            description: "Synthesize feature specs cleanly",
            enabled: true,
            providers: ["*"],
            sourceType: "local"
          }
        ],
        skillsRootConfigured: true
      });

      const createRes = await app.request("/api/sessions", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({
          repoName: "alpha",
          model: "gemini-4-neon",
          effort: "high",
          attachedResources: [{ zone: "context", path: "ref-notes" }]
        })
      });
      expect(createRes.status).toBe(201);
      const { session } = (await createRes.json()) as {
        session: { id: string; model: string | null; effort: string | null };
      };
      expect(session.model).toBe("gemini-4-neon");
      expect(session.effort).toBe("high");

      // Approve edit_file while in alpha
      db.approveToolForSession(session.id, "edit_file");
      expect(db.isToolApprovedForSession(session.id, "edit_file")).toBe(true);

      // Invalid model / missing repo rejected cleanly
      const badModel = await app.request(`/api/sessions/${session.id}`, {
        method: "PATCH",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "bad model name!" })
      });
      expect(badModel.status).toBe(400);

      // Switch target repo from alpha -> beta (clears session_approved_tools & updates Path Guard scope)
      const switchBeta = await app.request(`/api/sessions/${session.id}`, {
        method: "PATCH",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ repoName: "beta" })
      });
      expect(switchBeta.status).toBe(200);
      expect(db.isToolApprovedForSession(session.id, "edit_file")).toBe(false);

      // Turn inside beta: Layer 2 Path Guard prompts for edit_file inside beta (not auto-approved!)
      const sseBeta = await app.request(`/api/sessions/${session.id}/events`, {
        headers: AUTH_HEADERS
      });
      const betaDonePromise = readSseEventsUntil(
        sseBeta,
        (_all, latest) => latest.type === "turn_done"
      );

      const betaMsg = await app.request(`/api/sessions/${session.id}/messages`, {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "[MODEL_INFO] [NEED_APPROVAL_TIER1]" })
      });
      expect(betaMsg.status).toBe(202);

      let betaApprovalId = "";
      for (let i = 0; i < 60; i += 1) {
        const snapshot = (await (
          await app.request(`/api/sessions/${session.id}`, { headers: AUTH_HEADERS })
        ).json()) as GetSessionResponse;
        if (snapshot.pendingApprovals.length > 0) {
          betaApprovalId = snapshot.pendingApprovals[0]!.id;
          expect(snapshot.pendingApprovals[0]?.detail.resolvedPaths).toContain(
            path.join(fs.realpathSync(path.join(reposRoot, "beta")), "src", "index.ts")
          );
          break;
        }
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(betaApprovalId).not.toBe("");

      await app.request(`/api/sessions/${session.id}/approvals/${betaApprovalId}`, {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ decision: "approve" })
      });

      const betaEvents = await betaDonePromise;
      const betaDone = betaEvents.at(-1)!;
      if (betaDone.type === "turn_done") {
        expect(betaDone.payload.message.content).toContain("MODEL_INFO(model=gemini-4-neon,effort=high)");
        expect(betaDone.payload.message.content).toContain("Tier1=selected:allow_once");
      }

      // Switch to Read-Only (repoName = null): automatically enforces plan mode; rejects execute
      const badReadOnlyExec = await app.request(`/api/sessions/${session.id}`, {
        method: "PATCH",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ repoName: null, mode: "execute" })
      });
      expect(badReadOnlyExec.status).toBe(400);

      const switchReadOnly = await app.request(`/api/sessions/${session.id}`, {
        method: "PATCH",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ repoName: null })
      });
      expect(switchReadOnly.status).toBe(200);
      const readOnlyBody = (await switchReadOnly.json()) as {
        session: { repoName: string | null; mode: string };
      };
      expect(readOnlyBody.session.repoName).toBeNull();
      expect(readOnlyBody.session.mode).toBe("plan");

      // Writing inside Read-Only session is auto-denied without emitting approval_required
      const sseRo = await app.request(
        `/api/sessions/${session.id}/events?after=${betaDone.id}`,
        { headers: AUTH_HEADERS }
      );
      const roDonePromise = readSseEventsUntil(sseRo, (_all, latest) => latest.type === "turn_done");
      await app.request(`/api/sessions/${session.id}/messages`, {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "[NEED_APPROVAL_TIER1]" })
      });
      const roEvents = await roDonePromise;
      expect(roEvents.filter((ev) => ev.type === "approval_required")).toHaveLength(0);
      const roDone = roEvents.at(-1);
      if (roDone?.type === "turn_done") {
        expect(roDone.payload.message.content).toContain("Tier1=selected:reject_once");
      }
    } finally {
      db.close();
    }
  });

  it("serves GET /api/providers/:id/capabilities (with caching and ?refresh=1) and applies live verified configOptions switches", async () => {
    const reposRoot = createWorkspaceWithRepos(["alpha"]);
    const db = createDatabase(":memory:");
    const warmRuntime = createFakeAcpRuntime({ warmIdleMs: 60_000, maxWarmSessions: 4 });
    const app = createRelayApp({ config: createTestConfig(reposRoot), db, runtime: warmRuntime });

    try {
      const unknownCapRes = await app.request("/api/providers/missing/capabilities", {
        headers: AUTH_HEADERS
      });
      expect(unknownCapRes.status).toBe(404);

      const cap1Res = await app.request("/api/providers/agy/capabilities", {
        headers: AUTH_HEADERS
      });
      expect(cap1Res.status).toBe(200);
      const cap1 = (await cap1Res.json()) as ProviderCapabilitiesResponse;
      expect(cap1.cached).toBe(false);
      expect(cap1.agentInfo).toEqual({ name: "Antigravity ACP Server", version: "1.5.16" });
      expect(cap1.providerMeta?.tier?.name).toBe("Google AI Pro");
      expect(cap1.configOptions.map((c) => c.id)).toEqual(["model", "thought_level", "mode"]);
      expect(cap1.availableCommands.map((c) => c.name)).toContain("compact");

      const cap2Res = await app.request("/api/providers/agy/capabilities", {
        headers: AUTH_HEADERS
      });
      expect(cap2Res.status).toBe(200);
      const cap2 = (await cap2Res.json()) as ProviderCapabilitiesResponse;
      expect(cap2.cached).toBe(true);

      const capRefreshRes = await app.request("/api/providers/agy/capabilities?refresh=1", {
        headers: AUTH_HEADERS
      });
      expect(capRefreshRes.status).toBe(200);
      const capRefresh = (await capRefreshRes.json()) as ProviderCapabilitiesResponse;
      expect(capRefresh.cached).toBe(false);

      // Warm a session and verify live PATCH updates Orchestrator without dropping warm container
      const createRes = await app.request("/api/sessions", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ repoName: "alpha", model: "gemini-4-neon", effort: "medium" })
      });
      expect(createRes.status).toBe(201);
      const { session } = (await createRes.json()) as { session: { id: string } };

      const sse1 = await app.request(`/api/sessions/${session.id}/events`, { headers: AUTH_HEADERS });
      const done1Promise = readSseEventsUntil(sse1, (_all, latest) => latest.type === "turn_done");
      await app.request(`/api/sessions/${session.id}/messages`, {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "[POOL_INFO] Warm session" })
      });
      const events1 = await done1Promise;
      const done1 = events1.at(-1)!;
      const msg1 =
        done1.type === "turn_done" ? done1.payload.message.content : "";
      const pidMatch1 = /pid=(\d+)/.exec(msg1);
      expect(warmRuntime.getPoolSnapshot?.()).toHaveLength(1);

      // Live switch to invalid model rejected with 422 without corrupting session state
      const badPatch = await app.request(`/api/sessions/${session.id}`, {
        method: "PATCH",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "invalid-model" })
      });
      expect(badPatch.status).toBe(422);
      expect(db.getSession(session.id)?.session.model).toBe("gemini-4-neon");

      // Live switch to Orchestrator (Neon) keeps the same warm container PID
      const sse2 = await app.request(`/api/sessions/${session.id}/events?after=${done1.id}`, {
        headers: AUTH_HEADERS
      });
      const cfgPatch = await app.request(`/api/sessions/${session.id}`, {
        method: "PATCH",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "gemini-pro-orchestrator-neon" })
      });
      expect(cfgPatch.status).toBe(200);
      const cfgBody = (await cfgPatch.json()) as {
        session: { model: string | null; acpConfig: Record<string, string> };
      };
      expect(cfgBody.session.model).toBe("gemini-pro-orchestrator-neon");
      expect(cfgBody.session.acpConfig.model).toBe("gemini-pro-orchestrator-neon");

      const done2Promise = readSseEventsUntil(sse2, (_all, latest) => latest.type === "turn_done");
      await app.request(`/api/sessions/${session.id}/messages`, {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "[POOL_INFO] [MODEL_INFO] After live switch" })
      });
      const events2 = await done2Promise;
      expect(events2.some((ev) => ev.type === "config_option_update")).toBe(true);
      const done2 = events2.at(-1)!;
      const msg2 =
        done2.type === "turn_done" ? done2.payload.message.content : "";
      const pidMatch2 = /pid=(\d+)/.exec(msg2);
      expect(pidMatch2?.[1]).toBe(pidMatch1?.[1]);
      expect(msg2).toContain("MODEL_INFO(model=gemini-pro-orchestrator-neon");
    } finally {
      await warmRuntime.close?.();
      db.close();
    }
  });

  it("streams usage_update + turn_done usage and persists GET /api/sessions/:id/usage across turns", async () => {
    const reposRoot = createWorkspaceWithRepos(["alpha"]);
    const db = createDatabase(":memory:");
    const app = createRelayApp({ config: createTestConfig(reposRoot), db });

    try {
      const missingUsage = await app.request("/api/sessions/nonexistent/usage", {
        headers: AUTH_HEADERS
      });
      expect(missingUsage.status).toBe(404);

      const createRes = await app.request("/api/sessions", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ repoName: "alpha", model: "gemini-4-neon" })
      });
      expect(createRes.status).toBe(201);
      const { session } = (await createRes.json()) as { session: { id: string } };

      const sse1 = await app.request(`/api/sessions/${session.id}/events`, { headers: AUTH_HEADERS });
      const done1Promise = readSseEventsUntil(sse1, (_all, latest) => latest.type === "turn_done");
      await app.request(`/api/sessions/${session.id}/messages`, {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "Turn 1 metrics check" })
      });
      const events1 = await done1Promise;
      expect(events1.some((ev) => ev.type === "usage_update")).toBe(true);
      const done1 = events1.at(-1)!;
      expect(done1.type).toBe("turn_done");
      if (done1.type === "turn_done") {
        expect(done1.payload.usage?.totalTokens).toBeGreaterThan(1000);
        expect(done1.payload.usage?.stopReason).toBe("end_turn");
      }

      const sse2 = await app.request(`/api/sessions/${session.id}/events?after=${done1.id}`, {
        headers: AUTH_HEADERS
      });
      const done2Promise = readSseEventsUntil(sse2, (_all, latest) => latest.type === "turn_done");
      await app.request(`/api/sessions/${session.id}/messages`, {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "[HIGH_CONTEXT] Turn 2 metrics check" })
      });
      await done2Promise;

      const usageRes = await app.request(`/api/sessions/${session.id}/usage`, {
        headers: AUTH_HEADERS
      });
      expect(usageRes.status).toBe(200);
      const usageBody = (await usageRes.json()) as GetSessionUsageResponse;
      expect(usageBody.turns).toHaveLength(2);
      expect(usageBody.totals.turnCount).toBe(2);
      expect(usageBody.totals.totalTokens).toBe(
        usageBody.turns[0]!.totalTokens + usageBody.turns[1]!.totalTokens
      );
      expect(usageBody.latestContext?.used).toBe(840000);
      expect(usageBody.latestContext?.size).toBe(1048576);
      expect(usageBody.latestContext?.percent).toBeGreaterThan(75);
    } finally {
      db.close();
    }
  });

  it("checks session existence without full hydration on /events and configures server requestTimeout=0 for SSE", async () => {
    const reposRoot = createWorkspaceWithRepos(["sse-perf"]);
    const db = createDatabase(":memory:");
    const config = createTestConfig(reposRoot, { port: 0 });

    const created = db.createSession({
      repoName: "sse-perf",
      title: "SSE perf session",
      mode: "execute"
    });
    expect(db.sessionExists(created.id)).toBe(true);
    expect(db.sessionExists("missing-session-id")).toBe(false);

    const getSessionSpy = vi.spyOn(db, "getSession");
    const app = createRelayApp({
      config,
      db,
      runtime: createFakeAcpRuntime()
    });

    const sseRes = await app.request(`/api/sessions/${created.id}/events`, {
      headers: AUTH_HEADERS
    });
    expect(sseRes.status).toBe(200);
    expect(getSessionSpy).toHaveBeenCalledTimes(0);
    await sseRes.body?.cancel();

    const notFoundRes = await app.request("/api/sessions/missing-session-id/events", {
      headers: AUTH_HEADERS
    });
    expect(notFoundRes.status).toBe(404);
    expect(getSessionSpy).toHaveBeenCalledTimes(0);

    const running = await startRelayServer({
      config,
      db,
      runtime: createFakeAcpRuntime()
    });
    try {
      if ("requestTimeout" in running.server) {
        expect(running.server.requestTimeout).toBe(0);
      }
      if ("headersTimeout" in running.server) {
        expect(running.server.headersTimeout).toBe(60_000);
      }
      if ("keepAliveTimeout" in running.server) {
        expect(running.server.keepAliveTimeout).toBe(65_000);
      }
    } finally {
      await running.close();
    }
  });

  it("retries failed/latest turns in-place with zero duplicate disk writes and reverts turns cleanly to draft", async () => {
    const reposRoot = createWorkspaceWithRepos(["retry-repo"]);
    const attachmentsRoot = makeTempDir("relay-retry-att-");
    const db = createDatabase(":memory:");
    const config = createTestConfig(reposRoot, {
      sessionAttachmentsRoot: attachmentsRoot
    });
    const invalidatedSessionIds: string[] = [];
    const baseRuntime = createFakeAcpRuntime();
    const runtime: AgentRuntime = {
      runTurn: (input) => baseRuntime.runTurn(input),
      invalidateSession: async (sessionId: string) => {
        invalidatedSessionIds.push(sessionId);
        await baseRuntime.invalidateSession?.(sessionId);
      },
      close: async () => {
        await baseRuntime.close?.();
      }
    };
    const app = createRelayApp({ config, db, runtime });

    try {
      const createRes = await app.request("/api/sessions", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ repoName: "retry-repo" })
      });
      expect(createRes.status).toBe(201);
      const { session } = (await createRes.json()) as { session: { id: string } };
      const sessionDir = path.join(attachmentsRoot, session.id);

      const tinyPng = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        "base64"
      );
      const form = new FormData();
      form.append("file", new File([new Uint8Array(tinyPng)], "screen.png", { type: "image/png" }));
      const uploadRes = await app.request(`/api/sessions/${session.id}/attachments`, {
        method: "POST",
        headers: AUTH_HEADERS,
        body: form
      });
      expect(uploadRes.status).toBe(201);
      const { attachment } = (await uploadRes.json()) as { attachment: { id: string } };
      expect(fs.readdirSync(sessionDir)).toHaveLength(1);

      const sse1 = await app.request(`/api/sessions/${session.id}/events`, { headers: AUTH_HEADERS });
      const done1 = readSseEventsUntil(sse1, (_all, latest) => latest.type === "turn_done");
      const send1 = await app.request(`/api/sessions/${session.id}/messages`, {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "First turn with screenshot", attachmentIds: [attachment.id] })
      });
      expect(send1.status).toBe(202);
      const { userMessage: u1 } = (await send1.json()) as { userMessage: { id: string } };
      const turn1Events = await done1;
      const afterTurn1Id = turn1Events.at(-1)!.id;

      // Retry turn 1 in-place
      const sseRetry = await app.request(
        `/api/sessions/${session.id}/events?after=${afterTurn1Id}`,
        {
          headers: AUTH_HEADERS
        }
      );
      const retryDone = readSseEventsUntil(sseRetry, (_all, latest) => latest.type === "turn_done");
      const retryRes = await app.request(`/api/sessions/${session.id}/messages/${u1.id}/retry`, {
        method: "POST",
        headers: AUTH_HEADERS
      });
      expect(retryRes.status).toBe(202);
      const retryBody = (await retryRes.json()) as RetryMessageResponse;
      expect(retryBody.userMessage.id).toBe(u1.id);
      expect(retryBody.removedMessageIds).toHaveLength(1);
      expect(invalidatedSessionIds).toContain(session.id);

      const retryEvents = await retryDone;
      const afterRetryId = retryEvents.at(-1)!.id;
      expect(
        retryEvents.some(
          (ev) =>
            ev.type === "session_reverted" &&
            ev.payload.reason === "retry" &&
            ev.payload.retryingMessageId === u1.id
        )
      ).toBe(true);
      // Zero duplicate disk files created during retry!
      expect(fs.readdirSync(sessionDir)).toHaveLength(1);

      const afterRetryDetail = (await (
        await app.request(`/api/sessions/${session.id}`, { headers: AUTH_HEADERS })
      ).json()) as GetSessionResponse;
      expect(afterRetryDetail.messages).toHaveLength(2);
      expect(afterRetryDetail.messages[1]?.content).toContain("[IMAGES:1:image/png]");

      // Send a second turn, then verify retrying turn #1 returns 409 conflict
      const sse2 = await app.request(`/api/sessions/${session.id}/events?after=${afterRetryId}`, {
        headers: AUTH_HEADERS
      });
      const done2 = readSseEventsUntil(sse2, (_all, latest) => latest.type === "turn_done");
      const send2 = await app.request(`/api/sessions/${session.id}/messages`, {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "Second turn text" })
      });
      expect(send2.status).toBe(202);
      const { userMessage: u2 } = (await send2.json()) as { userMessage: { id: string } };
      await done2;

      const earlierRetry = await app.request(`/api/sessions/${session.id}/messages/${u1.id}/retry`, {
        method: "POST",
        headers: AUTH_HEADERS
      });
      expect(earlierRetry.status).toBe(409);

      // Revert turn #2, then revert turn #1 (preserving attachment in pendingAttachments)
      // A revert forgets the agent's session: its transcript still has the removed turns.
      expect(db.getAgentSessionId(session.id)).toEqual(expect.any(String));
      const revert2 = await app.request(`/api/sessions/${session.id}/messages/${u2.id}/revert`, {
        method: "POST",
        headers: AUTH_HEADERS
      });
      expect(revert2.status).toBe(200);
      const rev2Body = (await revert2.json()) as RevertMessageResponse;
      expect(rev2Body.restoredContent).toBe("Second turn text");
      expect(rev2Body.removedMessageIds).toHaveLength(2);
      expect(db.getAgentSessionId(session.id)).toBeNull();

      const revert1 = await app.request(`/api/sessions/${session.id}/messages/${u1.id}/revert`, {
        method: "POST",
        headers: AUTH_HEADERS
      });
      expect(revert1.status).toBe(200);
      const rev1Body = (await revert1.json()) as RevertMessageResponse;
      expect(rev1Body.restoredContent).toBe("First turn with screenshot");
      expect(rev1Body.restoredAttachments).toHaveLength(1);
      expect(rev1Body.restoredAttachments[0]?.id).toBe(attachment.id);
      // Disk file preserved for composer resend!
      expect(fs.readdirSync(sessionDir)).toHaveLength(1);

      const afterRevertDetail = (await (
        await app.request(`/api/sessions/${session.id}`, { headers: AUTH_HEADERS })
      ).json()) as GetSessionResponse;
      expect(afterRevertDetail.messages).toHaveLength(0);
      expect(afterRevertDetail.pendingAttachments?.map((a) => a.id)).toEqual([attachment.id]);

      // Re-sending with restored attachment ID works with zero new uploads
      const sseResend = await app.request(
        `/api/sessions/${session.id}/events?after=${afterRevertDetail.latestEventId}`,
        {
          headers: AUTH_HEADERS
        }
      );
      const doneResend = readSseEventsUntil(sseResend, (_all, latest) => latest.type === "turn_done");
      const resendRes = await app.request(`/api/sessions/${session.id}/messages`, {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "Resent prompt", attachmentIds: [attachment.id] })
      });
      expect(resendRes.status).toBe(202);
      await doneResend;
      expect(fs.readdirSync(sessionDir)).toHaveLength(1);
    } finally {
      db.close();
    }
  });
});
