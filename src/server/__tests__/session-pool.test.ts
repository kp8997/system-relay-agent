import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ChatMessage } from "../../shared/chat.js";
import {
  createFakeAcpRuntime,
  resolveFakeAcpScriptPath,
  TurnCancelledError
} from "../acpRuntime.js";
import { createRelayApp, startRelayServer } from "../app.js";
import { loadSandboxConfig, loadServerConfig } from "../config.js";
import { createDatabase } from "../db.js";
import { WarmAcpSessionPool } from "../sessionPool.js";

const AUTH_HEADERS = {
  "Tailscale-User-Login": "owner@example.com"
};

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

interface PoolInfo {
  pid: number;
  inits: number;
  news: number;
  turns: number;
  mode: string;
  sessionId: string;
}

function parsePoolInfo(text: string): PoolInfo {
  const match = text.match(
    /POOL_INFO\(pid=(\d+),inits=(\d+),news=(\d+),turns=(\d+),mode=([^,]+),sessionId=([^)]+)\)/
  );
  if (!match) {
    throw new Error(`Missing POOL_INFO in output: ${text}`);
  }
  return {
    pid: Number(match[1]),
    inits: Number(match[2]),
    news: Number(match[3]),
    turns: Number(match[4]),
    mode: match[5]!,
    sessionId: match[6]!
  };
}

function createFakePool(
  options: {
    warmIdleMs?: number;
    maxWarmSessions?: number;
    autonomousSettleMs?: number;
    maxBackgroundHoldMs?: number;
    env?: Record<string, string>;
  } = {}
) {
  const scriptPath = resolveFakeAcpScriptPath();
  return new WarmAcpSessionPool({
    warmIdleMs: options.warmIdleMs ?? 10_000,
    maxWarmSessions: options.maxWarmSessions ?? 4,
    ...(options.autonomousSettleMs !== undefined ? { autonomousSettleMs: options.autonomousSettleMs } : {}),
    ...(options.maxBackgroundHoldMs !== undefined ? { maxBackgroundHoldMs: options.maxBackgroundHoldMs } : {}),
    buildProcessSpec(input) {
      return {
        command: process.execPath,
        args: [scriptPath],
        cwd: input.repoPath,
        ...(options.env ? { env: { ...process.env, ...options.env } } : {})
      };
    }
  });
}

function isProcessRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") {
      return false;
    }
    return true;
  }
}

async function pollAppSseUntilType(
  app: ReturnType<typeof createRelayApp>,
  sessionId: string,
  afterId: number,
  targetType: string
): Promise<Array<{ id: number; type: string; payload: Record<string, unknown> }>> {
  const res = await app.request(`/api/sessions/${sessionId}/events?after=${afterId}`, {
    headers: AUTH_HEADERS
  });
  if (!res.ok || !res.body) {
    throw new Error(`Unexpected SSE status: ${res.status}`);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const events: Array<{ id: number; type: string; payload: Record<string, unknown> }> = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      let sep = buffer.indexOf("\n\n");
      while (sep !== -1) {
        const block = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        sep = buffer.indexOf("\n\n");
        const dataLine = block
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice("data:".length).trimStart())
          .join("\n");
        if (dataLine) {
          const ev = JSON.parse(dataLine) as {
            id: number;
            type: string;
            payload: Record<string, unknown>;
          };
          events.push(ev);
          if (ev.type === targetType) {
            return events;
          }
        }
      }
    }
  } finally {
    await reader.cancel();
  }
  return events;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("WarmAcpSessionPool and Warm Runtime Lifecycle", () => {
  it("reuses one spawned process and acpSessionId across consecutive turns and skips duplicate priorMessages on warm hits", async () => {
    const repoDir = path.join(makeTempDir("relay-warm-reuse-"), "alpha");
    fs.mkdirSync(repoDir, { recursive: true });
    const runtime = createFakeAcpRuntime({ warmIdleMs: 10_000, maxWarmSessions: 4 });

    const history: ChatMessage[] = [
      {
        id: "m1",
        sessionId: "sess-warm-1",
        role: "user",
        content: "Turn 1 prompt",
        createdAt: "2026-01-01T00:00:00.000Z"
      },
      {
        id: "m2",
        sessionId: "sess-warm-1",
        role: "assistant",
        content: "Turn 1 answer",
        createdAt: "2026-01-01T00:00:01.000Z"
      }
    ];

    try {
      const turn1 = await runtime.runTurn({
        sessionId: "sess-warm-1",
        repoName: "alpha",
        repoPath: repoDir,
        prompt: "[POOL_INFO] Turn 1 prompt",
        onDelta() {}
      });
      const info1 = parsePoolInfo(turn1.fullText);
      expect(info1.inits).toBe(1);
      expect(info1.news).toBe(1);
      expect(info1.turns).toBe(1);

      const turn2 = await runtime.runTurn({
        sessionId: "sess-warm-1",
        repoName: "alpha",
        repoPath: repoDir,
        prompt: "[POOL_INFO] Turn 2 follow-up",
        priorMessages: history,
        onDelta() {}
      });
      const info2 = parsePoolInfo(turn2.fullText);
      expect(info2.pid).toBe(info1.pid);
      expect(info2.sessionId).toBe(info1.sessionId);
      expect(info2.inits).toBe(1);
      expect(info2.news).toBe(1);
      expect(info2.turns).toBe(2);
      expect(turn2.fullText).not.toContain("Previous conversation context");
      expect(turn2.fullText).not.toContain("Turn 1 answer");
    } finally {
      await runtime.close?.();
    }
  });

  it("evicts idle sessions after warmIdleMs and restores bounded priorMessages on cold respawn", async () => {
    const repoDir = path.join(makeTempDir("relay-warm-idle-"), "alpha");
    fs.mkdirSync(repoDir, { recursive: true });
    const pool = createFakePool({ warmIdleMs: 120, maxWarmSessions: 4 });

    try {
      const turn1 = await pool.runTurn({
        sessionId: "sess-idle-1",
        repoName: "alpha",
        repoPath: repoDir,
        prompt: "[POOL_INFO] Initial message",
        onDelta() {}
      });
      const info1 = parsePoolInfo(turn1.fullText);
      expect(pool.getPoolSize()).toBe(1);

      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(pool.getPoolSize()).toBe(0);

      const turn2 = await pool.runTurn({
        sessionId: "sess-idle-1",
        repoName: "alpha",
        repoPath: repoDir,
        prompt: "[POOL_INFO] Resume after idle eviction",
        priorMessages: [
          {
            id: "m1",
            sessionId: "sess-idle-1",
            role: "user",
            content: "Secret keyword PINEAPPLE",
            createdAt: "2026-01-01T00:00:00.000Z"
          }
        ],
        onDelta() {}
      });
      const info2 = parsePoolInfo(turn2.fullText);
      expect(info2.pid).not.toBe(info1.pid);
      expect(info2.inits).toBe(1);
      expect(info2.news).toBe(1);
      expect(info2.turns).toBe(1);
      expect(turn2.fullText).toContain("Previous conversation context");
      expect(turn2.fullText).toContain("Secret keyword PINEAPPLE");
    } finally {
      await pool.close();
    }
  });

  it("enforces maxWarmSessions via LRU eviction of idle entries without killing busy turns and trims overflow", async () => {
    const repoDir = path.join(makeTempDir("relay-warm-lru-"), "alpha");
    fs.mkdirSync(repoDir, { recursive: true });
    const pool = createFakePool({ warmIdleMs: 10_000, maxWarmSessions: 2 });

    try {
      // 1. Standard LRU eviction among idle entries
      const s1Turn1 = parsePoolInfo(
        (
          await pool.runTurn({
            sessionId: "s1",
            repoName: "alpha",
            repoPath: repoDir,
            prompt: "[POOL_INFO] s1-t1",
            onDelta() {}
          })
        ).fullText
      );
      const s2Turn1 = parsePoolInfo(
        (
          await pool.runTurn({
            sessionId: "s2",
            repoName: "alpha",
            repoPath: repoDir,
            prompt: "[POOL_INFO] s2-t1",
            onDelta() {}
          })
        ).fullText
      );
      // Touch s1 again so s2 becomes the least-recently-used idle session
      const s1Turn2 = parsePoolInfo(
        (
          await pool.runTurn({
            sessionId: "s1",
            repoName: "alpha",
            repoPath: repoDir,
            prompt: "[POOL_INFO] s1-t2",
            onDelta() {}
          })
        ).fullText
      );
      expect(s1Turn2.pid).toBe(s1Turn1.pid);

      // Spawning s3 must evict s2 (oldest idle), keeping s1 warm
      await pool.runTurn({
        sessionId: "s3",
        repoName: "alpha",
        repoPath: repoDir,
        prompt: "[POOL_INFO] s3-t1",
        onDelta() {}
      });
      expect(pool.getPoolSize()).toBe(2);
      expect(pool.getSessionIds().sort()).toEqual(["s1", "s3"]);

      const s1Turn3 = parsePoolInfo(
        (
          await pool.runTurn({
            sessionId: "s1",
            repoName: "alpha",
            repoPath: repoDir,
            prompt: "[POOL_INFO] s1-t3",
            onDelta() {}
          })
        ).fullText
      );
      expect(s1Turn3.pid).toBe(s1Turn1.pid);
      expect(s1Turn3.turns).toBe(3);

      // s2 now respawns with a fresh pid
      const s2Respawn = parsePoolInfo(
        (
          await pool.runTurn({
            sessionId: "s2",
            repoName: "alpha",
            repoPath: repoDir,
            prompt: "[POOL_INFO] s2-respawn",
            onDelta() {}
          })
        ).fullText
      );
      expect(s2Respawn.pid).not.toBe(s2Turn1.pid);

      // 2. Busy protection & post-turn capacity trim
      let releaseBusyS1!: () => void;
      const busyS1PermissionPromise = new Promise<void>((resolve) => {
        releaseBusyS1 = resolve;
      });
      let s1PermissionReached!: () => void;
      const s1Paused = new Promise<void>((resolve) => {
        s1PermissionReached = resolve;
      });

      const busyS1Promise = pool.runTurn({
        sessionId: "s1",
        repoName: "alpha",
        repoPath: repoDir,
        prompt: "[NEED_APPROVAL_TIER1] [POOL_INFO] busy s1",
        onDelta() {},
        async onPermissionRequest() {
          s1PermissionReached();
          await busyS1PermissionPromise;
          return { outcome: { outcome: "selected", optionId: "allow_once" } };
        }
      });
      await s1Paused;

      // s1 is oldest in sequence, yet busy; s2 is newer and idle -> spawning s4 must evict s2, NOT s1!
      await pool.runTurn({
        sessionId: "s4",
        repoName: "alpha",
        repoPath: repoDir,
        prompt: "[POOL_INFO] s4",
        onDelta() {}
      });
      expect(pool.getSessionIds().sort()).toEqual(["s1", "s4"]);

      // Now also hold s4 busy so all 2 slots are busy, then start s5 -> temporary overflow (3)
      let releaseBusyS4!: () => void;
      const busyS4PermPromise = new Promise<void>((resolve) => {
        releaseBusyS4 = resolve;
      });
      let s4Paused!: () => void;
      const s4PausedWait = new Promise<void>((resolve) => {
        s4Paused = resolve;
      });
      const busyS4Promise = pool.runTurn({
        sessionId: "s4",
        repoName: "alpha",
        repoPath: repoDir,
        prompt: "[NEED_APPROVAL_TIER1] [POOL_INFO] busy s4",
        onDelta() {},
        async onPermissionRequest() {
          s4Paused();
          await busyS4PermPromise;
          return { outcome: { outcome: "selected", optionId: "allow_once" } };
        }
      });
      await s4PausedWait;

      const s5Result = await pool.runTurn({
        sessionId: "s5",
        repoName: "alpha",
        repoPath: repoDir,
        prompt: "[POOL_INFO] s5 concurrent overflow",
        onDelta() {}
      });
      expect(s5Result.fullText).toContain("POOL_INFO(");

      // Once all busy turns finish, pool trims back down to maxWarmSessions (2)
      releaseBusyS1();
      releaseBusyS4();
      const [s1BusyDone, s4BusyDone] = await Promise.all([busyS1Promise, busyS4Promise]);
      expect(parsePoolInfo(s1BusyDone.fullText).pid).toBe(s1Turn1.pid);
      expect(s4BusyDone.fullText).toContain("POOL_INFO(");
      expect(pool.getPoolSize()).toBeLessThanOrEqual(2);
    } finally {
      await pool.close();
    }
  });

  it("disposes warm process on [FORCE_ERROR] and AbortSignal cancellation and respawns with history", async () => {
    const repoDir = path.join(makeTempDir("relay-warm-recover-"), "alpha");
    fs.mkdirSync(repoDir, { recursive: true });
    const pool = createFakePool({ warmIdleMs: 10_000, maxWarmSessions: 4 });

    try {
      const firstInfo = parsePoolInfo(
        (
          await pool.runTurn({
            sessionId: "sess-crash",
            repoName: "alpha",
            repoPath: repoDir,
            prompt: "[POOL_INFO] healthy",
            onDelta() {}
          })
        ).fullText
      );
      expect(pool.getPoolSize()).toBe(1);

      await expect(
        pool.runTurn({
          sessionId: "sess-crash",
          repoName: "alpha",
          repoPath: repoDir,
          prompt: "[FORCE_ERROR]",
          onDelta() {}
        })
      ).rejects.toThrow(/Forced error/i);
      expect(pool.getPoolSize()).toBe(0);

      const respawnInfo = parsePoolInfo(
        (
          await pool.runTurn({
            sessionId: "sess-crash",
            repoName: "alpha",
            repoPath: repoDir,
            prompt: "[POOL_INFO] after crash",
            priorMessages: [
              {
                id: "m1",
                sessionId: "sess-crash",
                role: "user",
                content: "Remember WALRUS",
                createdAt: "2026-01-01T00:00:00.000Z"
              }
            ],
            onDelta() {}
          })
        ).fullText
      );
      expect(respawnInfo.pid).not.toBe(firstInfo.pid);
      expect(respawnInfo.turns).toBe(1);

      // Abort cancellation also removes entry cleanly
      const abortController = new AbortController();
      await expect(
        pool.runTurn({
          sessionId: "sess-crash",
          repoName: "alpha",
          repoPath: repoDir,
          prompt: "[SLOW_CANCEL]",
          signal: abortController.signal,
          onDelta() {
            abortController.abort();
          }
        })
      ).rejects.toBeInstanceOf(TurnCancelledError);
      expect(pool.getPoolSize()).toBe(0);

      const postCancelInfo = parsePoolInfo(
        (
          await pool.runTurn({
            sessionId: "sess-crash",
            repoName: "alpha",
            repoPath: repoDir,
            prompt: "[POOL_INFO] after cancel",
            onDelta() {}
          })
        ).fullText
      );
      expect(postCancelInfo.pid).not.toBe(respawnInfo.pid);
    } finally {
      await pool.close();
    }
  });

  it("recycles warm processes on PATCH mode/attachment switches and disposes all warm processes on startRelayServer().close()", async () => {
    const workspaceBase = makeTempDir("relay-warm-server-");
    const reposRoot = path.join(workspaceBase, "repos");
    const contextRoot = path.join(workspaceBase, "context");
    const uploadedDocsRoot = path.join(workspaceBase, "uploaded_documents");
    fs.mkdirSync(path.join(reposRoot, "alpha", ".git"), { recursive: true });
    fs.mkdirSync(path.join(contextRoot, "docs-a"), { recursive: true });
    fs.mkdirSync(uploadedDocsRoot, { recursive: true });

    const db = createDatabase(":memory:");
    const pool = createFakePool({ warmIdleMs: 60_000, maxWarmSessions: 4 });
    const config = loadServerConfig({
      HOST: "127.0.0.1",
      REPOS_ROOT: reposRoot,
      ALLOWED_TAILSCALE_USER: "owner@example.com"
    });
    config.port = 0;
    config.sandbox = {
      ...loadSandboxConfig({}),
      contextRoot,
      uploadedDocsRoot
    };

    const app = createRelayApp({ config, db, runtime: pool });
    let lastWarmPid = 0;

    try {
      const createRes = await app.request("/api/sessions", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ repoName: "alpha", mode: "execute" })
      });
      expect(createRes.status).toBe(201);
      const { session } = (await createRes.json()) as { session: { id: string } };

      // Turn 1: execute mode
      const sse1 = pollAppSseUntilType(app, session.id, 0, "turn_done");
      await app.request(`/api/sessions/${session.id}/messages`, {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "[POOL_INFO] Turn 1 keyword PLATYPUS" })
      });
      const events1 = await sse1;
      const done1 = events1.at(-1)!;
      const msg1Content = String((done1.payload.message as { content: string }).content);
      const info1 = parsePoolInfo(msg1Content);
      expect(info1.mode).toBe("execute");
      expect(pool.getPoolSize()).toBe(1);

      // PATCH mode -> plan invalidates warm session immediately
      const patchModeRes = await app.request(`/api/sessions/${session.id}`, {
        method: "PATCH",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "plan" })
      });
      expect(patchModeRes.status).toBe(200);
      expect(pool.getPoolSize()).toBe(0);

      // Turn 2: spawns a new process in plan mode and reopens the same agent session, so the
      // agent keeps its own full history and nothing is pasted in (plan 20)
      const sse2 = pollAppSseUntilType(app, session.id, done1.id, "turn_done");
      await app.request(`/api/sessions/${session.id}/messages`, {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "[POOL_INFO] Turn 2 in plan mode" })
      });
      const events2 = await sse2;
      const done2 = events2.at(-1)!;
      const msg2Content = String((done2.payload.message as { content: string }).content);
      const info2 = parsePoolInfo(msg2Content);
      expect(info2.pid).not.toBe(info1.pid);
      expect(info2.mode).toBe("plan");
      expect(info2.turns).toBe(1);
      expect(info2.news).toBe(0);
      expect(info2.sessionId).toBe(info1.sessionId);
      expect(msg2Content).not.toContain("Previous conversation context");

      // PATCH attachedResources -> recycles again
      const patchAttachRes = await app.request(`/api/sessions/${session.id}`, {
        method: "PATCH",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({
          attachedResources: [{ zone: "context", path: "docs-a" }]
        })
      });
      expect(patchAttachRes.status).toBe(200);
      expect(pool.getPoolSize()).toBe(0);

      const sse3 = pollAppSseUntilType(app, session.id, done2.id, "turn_done");
      await app.request(`/api/sessions/${session.id}/messages`, {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "[POOL_INFO] Turn 3 with attached docs" })
      });
      const events3 = await sse3;
      const done3 = events3.at(-1)!;
      const msg3Content = String((done3.payload.message as { content: string }).content);
      const info3 = parsePoolInfo(msg3Content);
      expect(info3.pid).not.toBe(info2.pid);
      expect(msg3Content).toContain("Workspace scope:");
      // New folders mean a new working directory: a fresh agent session with the history summary.
      expect(info3.news).toBe(1);
      expect(msg3Content).toContain("Turn 1 keyword PLATYPUS");

      // POST /api/sessions/:id/cancel disposes warm process cleanly
      const sse4 = pollAppSseUntilType(app, session.id, done3.id, "turn_cancelled");
      const slowStartRes = await app.request(`/api/sessions/${session.id}/messages`, {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "[SLOW_CANCEL]" })
      });
      expect(slowStartRes.status).toBe(202);
      await new Promise((resolve) => setTimeout(resolve, 60));
      const cancelRes = await app.request(`/api/sessions/${session.id}/cancel`, {
        method: "POST",
        headers: AUTH_HEADERS
      });
      expect(cancelRes.status).toBe(200);
      const cancelledEvents = await sse4;
      expect(cancelledEvents.at(-1)?.type).toBe("turn_cancelled");
      expect(pool.getPoolSize()).toBe(0);

      // Re-warm and confirm startRelayServer().close() kills active warm process
      const sse5 = pollAppSseUntilType(app, session.id, cancelledEvents.at(-1)!.id, "turn_done");
      await app.request(`/api/sessions/${session.id}/messages`, {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "[POOL_INFO] Final warm turn" })
      });
      const events5 = await sse5;
      const done5 = events5.at(-1)!;
      const info5 = parsePoolInfo(
        String((done5.payload.message as { content: string }).content)
      );
      lastWarmPid = info5.pid;
      expect(isProcessRunning(lastWarmPid)).toBe(true);
    } finally {
      const running = await startRelayServer({ config, db, runtime: pool });
      await running.close();
    }

    expect(pool.getPoolSize()).toBe(0);
    // Allow brief OS reap tick if needed, then verify child process is gone
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(isProcessRunning(lastWarmPid)).toBe(false);
  });

  it("recycles warm processes on PATCH repoName, model, or effort switches and boots with updated config + priorMessages", async () => {
    const workspaceBase = makeTempDir("relay-warm-switch-");
    const reposRoot = path.join(workspaceBase, "repos");
    const contextRoot = path.join(workspaceBase, "context");
    const uploadedDocsRoot = path.join(workspaceBase, "uploaded_documents");
    fs.mkdirSync(path.join(reposRoot, "alpha", ".git"), { recursive: true });
    fs.mkdirSync(path.join(reposRoot, "beta", ".git"), { recursive: true });
    fs.mkdirSync(path.join(contextRoot, "docs-a"), { recursive: true });
    fs.mkdirSync(uploadedDocsRoot, { recursive: true });

    const db = createDatabase(":memory:");
    const pool = createFakePool({ warmIdleMs: 60_000, maxWarmSessions: 4 });
    const config = loadServerConfig({
      HOST: "127.0.0.1",
      REPOS_ROOT: reposRoot,
      ALLOWED_TAILSCALE_USER: "owner@example.com"
    });
    config.port = 0;
    config.sandbox = {
      ...loadSandboxConfig({}),
      contextRoot,
      uploadedDocsRoot
    };

    const app = createRelayApp({ config, db, runtime: pool });

    try {
      const createRes = await app.request("/api/sessions", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({
          repoName: "alpha",
          model: "gemini-3.1-pro-preview",
          effort: "medium"
        })
      });
      expect(createRes.status).toBe(201);
      const { session } = (await createRes.json()) as { session: { id: string } };

      const sse1 = pollAppSseUntilType(app, session.id, 0, "turn_done");
      await app.request(`/api/sessions/${session.id}/messages`, {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "[POOL_INFO] [MODEL_INFO] Seed WOMBAT" })
      });
      const events1 = await sse1;
      const done1 = events1.at(-1)!;
      const text1 = String((done1.payload.message as { content: string }).content);
      const pid1 = parsePoolInfo(text1).pid;
      expect(text1).toContain("MODEL_INFO(model=gemini-3.1-pro-preview,effort=medium)");
      expect(pool.getPoolSize()).toBe(1);

      // Switching model + effort + repoName recycles warm pool and respawns with updated config + history
      const patchRes = await app.request(`/api/sessions/${session.id}`, {
        method: "PATCH",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({
          repoName: "beta",
          model: "gemini-4-neon",
          effort: "high"
        })
      });
      expect(patchRes.status).toBe(200);
      expect(pool.getPoolSize()).toBe(0);

      const sse2 = pollAppSseUntilType(app, session.id, done1.id, "turn_done");
      await app.request(`/api/sessions/${session.id}/messages`, {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "[POOL_INFO] [MODEL_INFO] Follow-up" })
      });
      const events2 = await sse2;
      const done2 = events2.at(-1)!;
      const text2 = String((done2.payload.message as { content: string }).content);
      const info2 = parsePoolInfo(text2);
      expect(info2.pid).not.toBe(pid1);
      expect(info2.turns).toBe(1);
      expect(text2).toContain("MODEL_INFO(model=gemini-4-neon,effort=high)");
      expect(text2).toContain("[beta]");
      expect(text2).toContain("Seed WOMBAT");
    } finally {
      await pool.close();
      db.close();
    }
  });

  it("tracks providerId in pool snapshots, recycles on providerId change, and invalidates by provider", async () => {
    const repoPath = makeTempDir("relay-pool-provider-");
    const pool = createFakePool({ warmIdleMs: 60_000, maxWarmSessions: 4 });

    try {
      const r1 = await pool.runTurn({
        sessionId: "sess-a",
        providerId: "agy",
        repoName: "alpha",
        repoPath,
        prompt: "[POOL_INFO] Turn 1",
        onDelta: () => {}
      });
      const r2 = await pool.runTurn({
        sessionId: "sess-b",
        providerId: "custom-cli",
        repoName: "alpha",
        repoPath,
        prompt: "[POOL_INFO] Turn 2",
        onDelta: () => {}
      });

      const snapshot = pool.getPoolSnapshot();
      expect(snapshot.map((entry) => [entry.sessionId, entry.providerId, entry.turnCount])).toEqual([
        ["sess-a", "agy", 1],
        ["sess-b", "custom-cli", 1]
      ]);

      // Switching providerId on same sessionId forces container recycle.
      const r1Changed = await pool.runTurn({
        sessionId: "sess-a",
        providerId: "custom-cli",
        repoName: "alpha",
        repoPath,
        prompt: "[POOL_INFO] Turn 3",
        onDelta: () => {}
      });
      expect(parsePoolInfo(r1Changed.fullText).pid).not.toBe(parsePoolInfo(r1.fullText).pid);
      expect(parsePoolInfo(r2.fullText).turns).toBe(1);

      const disposedCount = await pool.invalidateByProvider("custom-cli");
      expect(disposedCount).toBe(2);
      expect(pool.getPoolSize()).toBe(0);
    } finally {
      await pool.close();
    }
  });

  describe("reopening the agent's own session after a cold start (plan 20)", () => {
    const history: ChatMessage[] = [
      { id: "m1", sessionId: "s", role: "user", content: "Secret keyword PINEAPPLE", createdAt: "2026-01-01T00:00:00.000Z" }
    ];

    async function coldTwice(env?: Record<string, string>) {
      const repoDir = path.join(makeTempDir("relay-reopen-"), "alpha");
      fs.mkdirSync(repoDir, { recursive: true });
      const pool = createFakePool({ warmIdleMs: 0, env });
      const seen: Array<{ agentSessionId: string; how: string }> = [];
      try {
        const turn1 = await pool.runTurn({
          sessionId: "sess-reopen",
          repoName: "alpha",
          repoPath: repoDir,
          prompt: "[POOL_INFO] first",
          onAgentSession: (info) => seen.push(info),
          onDelta() {}
        });
        const stored = seen[0]!.agentSessionId;
        const turn2 = await pool.runTurn({
          sessionId: "sess-reopen",
          repoName: "alpha",
          repoPath: repoDir,
          prompt: "[POOL_INFO] second",
          priorMessages: history,
          agentSessionId: stored,
          onAgentSession: (info) => seen.push(info),
          onDelta() {}
        });
        return { turn1, turn2, seen, stored };
      } finally {
        await pool.close();
      }
    }

    it("resumes the stored session without pasting history", async () => {
      const { turn2, seen, stored } = await coldTwice();
      expect(seen).toEqual([
        { agentSessionId: stored, how: "new" },
        { agentSessionId: stored, how: "resumed" }
      ]);
      const info = parsePoolInfo(turn2.fullText);
      expect(info.news).toBe(0);
      expect(info.sessionId).toBe(stored);
      expect(turn2.fullText).not.toContain("Previous conversation context");
    });

    it("falls back to session/load and drops the replayed history", async () => {
      const { turn2, seen } = await coldTwice({ FAKE_ACP_REOPEN: "load-only" });
      expect(seen[1]!.how).toBe("loaded");
      expect(turn2.fullText).not.toContain("[REPLAYED_HISTORY]");
      expect(turn2.fullText).not.toContain("Previous conversation context");
    });

    it("starts a new session with the history summary when reopening fails", async () => {
      const { turn2, seen } = await coldTwice({ FAKE_ACP_REOPEN: "fail" });
      expect(seen[1]!.how).toBe("new");
      expect(parsePoolInfo(turn2.fullText).news).toBe(1);
      expect(turn2.fullText).toContain("Secret keyword PINEAPPLE");
    });
  });

  describe("post-turn wakeups and background-aware warm pool (plan 49)", () => {
    it("pauses idle eviction past warmIdleMs while background work is open, delivers the wakeup, then evicts", async () => {
      const repoPath = makeTempDir("relay-pool-bg-hold-");
      const pool = createFakePool({
        warmIdleMs: 100,
        maxWarmSessions: 4,
        autonomousSettleMs: 50,
        maxBackgroundHoldMs: 2_000
      });
      const wakeupTexts: string[] = [];
      let wakeupPromise: Promise<unknown> | null = null;
      pool.onAutonomousTurn((_sessionId, attach) => {
        wakeupPromise = attach({
          onDelta: (delta) => {
            wakeupTexts.push(delta);
          }
        });
        return true;
      });

      try {
        await pool.runTurn({
          sessionId: "sess-bg",
          repoName: "alpha",
          repoPath,
          prompt: "[POST_TURN_BACKGROUND_HOLD]",
          onDelta: () => {}
        });
        // Past warmIdleMs (100ms), still kept alive until background watcher finishes at ~180ms.
        await new Promise((resolve) => setTimeout(resolve, 130));
        expect(pool.getPoolSize()).toBe(1);

        await new Promise((resolve) => setTimeout(resolve, 180));
        expect(wakeupPromise).not.toBeNull();
        await wakeupPromise;
        expect(wakeupTexts.join("")).toContain("Background watch completed!");

        // Once background work is done and autonomous turn settles, normal warmIdleMs (100ms) evicts it.
        await new Promise((resolve) => setTimeout(resolve, 220));
        expect(pool.getPoolSize()).toBe(0);
      } finally {
        await pool.close();
      }
    });

    it("caps leaked background work with maxBackgroundHoldMs and evicts once reached", async () => {
      const repoPath = makeTempDir("relay-pool-bg-cap-");
      const pool = createFakePool({
        warmIdleMs: 80,
        maxWarmSessions: 4,
        maxBackgroundHoldMs: 250
      });

      try {
        await pool.runTurn({
          sessionId: "sess-leaked",
          repoName: "alpha",
          repoPath,
          prompt: "[POST_TURN_LEAKED_BACKGROUND]",
          onDelta: () => {}
        });
        await new Promise((resolve) => setTimeout(resolve, 130));
        expect(pool.getPoolSize()).toBe(1);

        await new Promise((resolve) => setTimeout(resolve, 220));
        expect(pool.getPoolSize()).toBe(0);
      } finally {
        await pool.close();
      }
    });

    it("prefers evicting plain idle sessions over older sessions with open background work", async () => {
      const repoPath = makeTempDir("relay-pool-bg-lru-");
      const pool = createFakePool({
        warmIdleMs: 60_000,
        maxWarmSessions: 2,
        maxBackgroundHoldMs: 60_000
      });

      try {
        await pool.runTurn({
          sessionId: "sess-bg-old",
          repoName: "alpha",
          repoPath,
          prompt: "[POST_TURN_LEAKED_BACKGROUND]",
          onDelta: () => {}
        });
        await pool.runTurn({
          sessionId: "sess-plain-new",
          repoName: "alpha",
          repoPath,
          prompt: "plain turn",
          onDelta: () => {}
        });
        await pool.runTurn({
          sessionId: "sess-third",
          repoName: "alpha",
          repoPath,
          prompt: "third turn",
          onDelta: () => {}
        });

        expect(pool.getSessionIds().sort()).toEqual(["sess-bg-old", "sess-third"]);
      } finally {
        await pool.close();
      }
    });

    it("does not open an autonomous turn on trailing metadata-only updates", async () => {
      const repoPath = makeTempDir("relay-pool-meta-");
      const pool = createFakePool({
        warmIdleMs: 5_000,
        maxWarmSessions: 4,
        autonomousSettleMs: 50
      });
      let autonomousOpened = 0;
      pool.onAutonomousTurn(() => {
        autonomousOpened += 1;
        return false;
      });

      try {
        await pool.runTurn({
          sessionId: "sess-meta",
          repoName: "alpha",
          repoPath,
          prompt: "[POST_TURN_TRAILING_METADATA]",
          onDelta: () => {}
        });
        await new Promise((resolve) => setTimeout(resolve, 120));
        expect(autonomousOpened).toBe(0);
      } finally {
        await pool.close();
      }
    });
  });
});
