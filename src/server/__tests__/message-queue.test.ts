import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { GetSessionResponse, QueueMessageResponse, RemoveQueuedMessageResponse } from "../../shared/chat.js";
import { createRelayApp } from "../app.js";
import type { ServerConfig } from "../config.js";
import { createDatabase } from "../db.js";
import { createSessionEventBus } from "../eventBus.js";

const AUTH = { "Tailscale-User-Login": "owner@example.com", "Content-Type": "application/json" };
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function setup() {
  const reposRoot = fs.mkdtempSync(path.join(os.tmpdir(), "relay-queue-"));
  tempDirs.push(reposRoot);
  fs.mkdirSync(path.join(reposRoot, "gomoku", ".git"), { recursive: true });
  const config: ServerConfig = {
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
  const db = createDatabase(":memory:");
  const app = createRelayApp({ config, db, eventBus: createSessionEventBus() });
  return { app, db };
}

type App = ReturnType<typeof setup>["app"];

async function createSession(app: App): Promise<string> {
  const res = await app.request("/api/sessions", {
    method: "POST",
    headers: AUTH,
    body: JSON.stringify({ repoName: "gomoku" })
  });
  return ((await res.json()) as { session: { id: string } }).session.id;
}

const post = (app: App, url: string, body?: unknown) =>
  app.request(url, { method: "POST", headers: AUTH, ...(body ? { body: JSON.stringify(body) } : {}) });

async function detail(app: App, id: string): Promise<GetSessionResponse> {
  const res = await app.request(`/api/sessions/${id}`, { headers: AUTH });
  return (await res.json()) as GetSessionResponse;
}

async function waitFor<T>(fn: () => Promise<T>, ok: (value: T) => boolean, ms = 15000): Promise<T> {
  const end = Date.now() + ms;
  let last = await fn();
  while (!ok(last) && Date.now() < end) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    last = await fn();
  }
  return last;
}

describe("message queue (plan 35)", () => {
  it("queues behind a running turn, shows in the session, then runs after it finishes", async () => {
    const { app } = setup();
    const id = await createSession(app);
    expect((await post(app, `/api/sessions/${id}/messages`, { content: "first [SLOW_STREAM]" })).status).toBe(202);

    const queuedRes = await post(app, `/api/sessions/${id}/queue`, { content: "second" });
    expect(queuedRes.status).toBe(202);
    const queued = (await queuedRes.json()) as QueueMessageResponse;
    expect(queued.queue.map((q) => q.content)).toEqual(["second"]);
    expect((await detail(app, id)).queuedMessages?.map((q) => q.content)).toEqual(["second"]);

    const final = await waitFor(
      () => detail(app, id),
      (d) => (d.queuedMessages?.length ?? 1) === 0 && d.messages.filter((m) => m.role === "assistant").length >= 2 && !d.activeTurn
    );
    expect(final.queuedMessages).toEqual([]);
    const userTexts = final.messages.filter((m) => m.role === "user").map((m) => m.content);
    expect(userTexts).toEqual(["first [SLOW_STREAM]", "second"]);
  }, 30000);

  it("removing a queued message returns it and it never runs", async () => {
    const { app } = setup();
    const id = await createSession(app);
    await post(app, `/api/sessions/${id}/messages`, { content: "first [SLOW_STREAM]" });
    const a = (await (await post(app, `/api/sessions/${id}/queue`, { content: "keep" })).json()) as QueueMessageResponse;
    const b = (await (await post(app, `/api/sessions/${id}/queue`, { content: "drop" })).json()) as QueueMessageResponse;
    expect(b.queue).toHaveLength(2);

    const del = await app.request(`/api/sessions/${id}/queue/${b.queuedMessage.id}`, { method: "DELETE", headers: AUTH });
    expect(del.status).toBe(200);
    const removed = (await del.json()) as RemoveQueuedMessageResponse;
    expect(removed.removed.content).toBe("drop");
    expect(removed.queue.map((q) => q.id)).toEqual([a.queuedMessage.id]);
    expect(
      (await app.request(`/api/sessions/${id}/queue/${b.queuedMessage.id}`, { method: "DELETE", headers: AUTH })).status
    ).toBe(404);

    const final = await waitFor(
      () => detail(app, id),
      (d) => (d.queuedMessages?.length ?? 1) === 0 && d.messages.filter((m) => m.role === "assistant").length >= 2 && !d.activeTurn
    );
    expect(final.messages.filter((m) => m.role === "user").map((m) => m.content)).toEqual([
      "first [SLOW_STREAM]",
      "keep"
    ]);
  }, 30000);

  it("starts immediately when no turn is running, and validates input", async () => {
    const { app } = setup();
    const id = await createSession(app);
    expect((await post(app, `/api/sessions/${id}/queue`, { content: "   " })).status).toBe(400);
    expect((await post(app, `/api/sessions/${id}/queue`, { content: "hi", attachmentIds: ["nope"] })).status).toBe(400);
    expect((await post(app, `/api/sessions/${id}/queue`, { content: "go now" })).status).toBe(202);
    const final = await waitFor(
      () => detail(app, id),
      (d) => d.messages.some((m) => m.role === "assistant") && !d.activeTurn
    );
    expect(final.queuedMessages).toEqual([]);
    expect(final.messages[0]?.content).toBe("go now");
  }, 30000);

  it("holds the queue when the running turn is cancelled and starts it on Send now", async () => {
    const { app } = setup();
    const id = await createSession(app);
    await post(app, `/api/sessions/${id}/messages`, { content: "first [SLOW_CANCEL]" });
    const q = (await (await post(app, `/api/sessions/${id}/queue`, { content: "after" })).json()) as QueueMessageResponse;
    expect((await post(app, `/api/sessions/${id}/queue/${q.queuedMessage.id}/send`)).status).toBe(409);
    await post(app, `/api/sessions/${id}/cancel`);
    const held = await waitFor(() => detail(app, id), (d) => !d.activeTurn);
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect((await detail(app, id)).queuedMessages).toHaveLength(1);
    expect(held.messages.filter((m) => m.role === "user")).toHaveLength(1);

    expect((await post(app, `/api/sessions/${id}/queue/${q.queuedMessage.id}/send`)).status).toBe(202);
    const final = await waitFor(
      () => detail(app, id),
      (d) => d.messages.filter((m) => m.role === "user").length === 2 && !d.activeTurn
    );
    expect(final.queuedMessages).toEqual([]);
  }, 30000);
});
