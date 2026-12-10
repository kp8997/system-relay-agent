import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRelayAppHandle } from "../app.js";
import type { ServerConfig } from "../config.js";
import { createDatabase } from "../db.js";
import { DockerLogError } from "../dockerLogs.js";
import { createSecretRedactor, type SecretRedactor } from "../redactor.js";
import {
  BROKER_ADMIN_SESSION_GRANT,
  createBrokerIdentity,
  createRelayBroker,
  startBrokerSocketServer,
  type BrokerPromptDecision
} from "../relayBroker.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function unixRequest(
  socketPath: string,
  method: string,
  urlPath: string,
  headers: Record<string, string> = {}
): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { socketPath, path: urlPath, method, headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({
            status: res.statusCode ?? 0,
            body: text ? (JSON.parse(text) as Record<string, unknown>) : {}
          });
        });
      }
    );
    req.on("error", reject);
    req.end();
  });
}

function seedFixtureDb() {
  const db = createDatabase(":memory:");
  const alphaSession = db.createSession({ repoName: "alpha", title: "Alpha debug" });
  db.setSessionAutonomy(alphaSession.id, "auto");
  db.addMessage({ sessionId: alphaSession.id, role: "user", content: "Fix bug" });
  db.addMessage({
    sessionId: alphaSession.id,
    role: "assistant",
    content: "Tried Authorization: Bearer topsecret123456 and ghp_abcdefghijklmnopqrstuvwxyz1234"
  });
  const alphaApproval = db.createApproval({
    sessionId: alphaSession.id,
    toolName: "run_command",
    tier: 1,
    title: "Run tests with secret",
    detail: { command: "TOKEN=ghp_abcdefghijklmnopqrstuvwxyz1234 pnpm test" }
  });
  db.resolveApproval(alphaSession.id, alphaApproval.id, "approve");

  const betaSession = db.createSession({ repoName: "beta", title: "Beta work" });
  db.addMessage({ sessionId: betaSession.id, role: "user", content: "Secret beta note" });

  const contextSession = db.createSession({ repoName: null, title: "Context only" });
  db.addMessage({ sessionId: contextSession.id, role: "user", content: "Read context" });

  const alphaTask = db.upsertTaskFromFile("tasks/alpha-task.md", {
    title: "Alpha task",
    agent: "claude",
    model: null,
    repo: "alpha",
    branch: null,
    context: [],
    labels: ["ready-for-agent"],
    verify: "screenshots",
    autonomy: "auto_edits"
  });
  const alphaRun = db.startTaskRun({
    taskId: alphaTask.id,
    sessionId: alphaSession.id,
    attempt: 1
  });
  db.finishTaskRun(alphaRun.id, {
    state: "failed",
    error: "Auth failed: Bearer run_secret_token_999",
    summary: "Failed on login"
  });

  const betaTask = db.upsertTaskFromFile("tasks/beta-task.md", {
    title: "Beta task",
    agent: "agy",
    model: null,
    repo: "beta",
    branch: null,
    context: [],
    labels: [],
    verify: "none",
    autonomy: "ask"
  });

  const alphaVerify = db.createVerificationJob({
    sessionId: alphaSession.id,
    taskId: alphaTask.id,
    repoName: "alpha",
    kind: "screenshots"
  });
  db.updateVerificationJob(alphaVerify.id, {
    state: "failed",
    steps: [
      {
        name: "Tests",
        status: "failed",
        durationMs: 1200,
        detail: "Failed with http://s1:supersecretproxy@relay-proxy:3128"
      }
    ],
    error: "Step failed"
  });
  db.addVerificationMedia({
    jobId: alphaVerify.id,
    sessionId: alphaSession.id,
    taskId: alphaTask.id,
    commitSha: null,
    kind: "screenshot",
    filename: "1-home.png",
    localPath: "/var/lib/system-relay-agent/media/1-home.png",
    sizeBytes: 1234
  });

  const betaVerify = db.createVerificationJob({
    sessionId: betaSession.id,
    taskId: betaTask.id,
    repoName: "beta",
    kind: "screenshots"
  });

  const contextVerify = db.createVerificationJob({
    sessionId: contextSession.id,
    taskId: null,
    repoName: "alpha",
    kind: "screenshots"
  });

  return {
    db,
    alphaSession,
    betaSession,
    contextSession,
    alphaTask,
    betaTask,
    alphaVerify,
    betaVerify,
    contextVerify
  };
}

describe("broker identity", () => {
  it("signs and verifies per-session bearer tokens and rejects tampering", () => {
    const identity = createBrokerIdentity("broker-secret-xyz");
    const bearer = identity.bearerFor("sess-1");
    expect(bearer.startsWith("sess-1:")).toBe(true);
    const parsed = identity.parseBearer(`Bearer ${bearer}`);
    expect(parsed).not.toBeNull();
    expect(identity.verify(parsed!.sessionId, parsed!.token)).toBe(true);
    expect(identity.verify("sess-2", parsed!.token)).toBe(false);
    expect(identity.verify("sess-1", "forged")).toBe(false);
    expect(createBrokerIdentity("other").verify("sess-1", parsed!.token)).toBe(false);
    expect(identity.parseBearer(undefined)).toBeNull();
    expect(identity.parseBearer("Basic abc")).toBeNull();
    expect(identity.parseBearer("Bearer malformed")).toBeNull();
    expect(identity.parseBearer("Bearer :tok")).toBeNull();
  });
});

describe("relay broker Tier A reads & security boundaries", () => {
  it("rejects missing, forged, and unknown-session tokens with 401", async () => {
    const { db, alphaSession } = seedFixtureDb();
    try {
      const identity = createBrokerIdentity("secret-1");
      const broker = createRelayBroker({ identity, db, redactor: createSecretRedactor() });

      expect((await broker.handle({ method: "GET", url: "/broker/health" })).status).toBe(401);
      expect(
        (
          await broker.handle({
            method: "GET",
            url: "/broker/health",
            authorization: `Bearer ${alphaSession.id}:badtoken`
          })
        ).status
      ).toBe(401);
      expect(
        (
          await broker.handle({
            method: "GET",
            url: "/broker/health",
            authorization: `Bearer ${identity.bearerFor("ghost-session")}`
          })
        ).status
      ).toBe(401);
    } finally {
      db.close();
    }
  });

  it("scopes tasks, verifications, and sessions to the caller's repo and blocks cross-repo reads", async () => {
    const {
      db,
      alphaSession,
      betaSession,
      alphaTask,
      betaTask,
      alphaVerify,
      betaVerify
    } = seedFixtureDb();
    try {
      const identity = createBrokerIdentity("secret-2");
      const broker = createRelayBroker({ identity, db, redactor: createSecretRedactor() });
      const auth = `Bearer ${identity.bearerFor(alphaSession.id)}`;

      const health = await broker.handle({ method: "GET", url: "/broker/health", authorization: auth });
      expect(health.status).toBe(200);
      expect(health.body).toEqual({
        ok: true,
        sessionId: alphaSession.id,
        repoName: "alpha",
        autonomy: "auto",
        adminGranted: false
      });

      const tasksRes = await broker.handle({ method: "GET", url: "/broker/tasks", authorization: auth });
      expect(tasksRes.status).toBe(200);
      expect((tasksRes.body as { tasks: Array<{ id: string }> }).tasks.map((t) => t.id)).toEqual([
        alphaTask.id
      ]);

      expect(
        (await broker.handle({ method: "GET", url: "/broker/tasks?all=1", authorization: auth })).status
      ).toBe(403);
      expect(
        (await broker.handle({ method: "GET", url: `/broker/tasks/${betaTask.id}`, authorization: auth })).status
      ).toBe(403);

      const taskDetail = await broker.handle({
        method: "GET",
        url: `/broker/tasks/${alphaTask.id}`,
        authorization: auth
      });
      expect(taskDetail.status).toBe(200);
      const taskBody = taskDetail.body as { runs: Array<{ error: string }> };
      expect(taskBody.runs).toHaveLength(1);
      expect(taskBody.runs[0]!.error).toBe("Auth failed: Bearer [REDACTED]");

      const verificationsRes = await broker.handle({
        method: "GET",
        url: "/broker/verifications",
        authorization: auth
      });
      expect(verificationsRes.status).toBe(200);
      const vIds = (verificationsRes.body as { jobs: Array<{ id: string }> }).jobs.map((j) => j.id);
      expect(vIds).toContain(alphaVerify.id);
      expect(vIds).not.toContain(betaVerify.id);

      expect(
        (
          await broker.handle({
            method: "GET",
            url: `/broker/verifications/${betaVerify.id}`,
            authorization: auth
          })
        ).status
      ).toBe(403);

      const vDetail = await broker.handle({
        method: "GET",
        url: `/broker/verifications/${alphaVerify.id}`,
        authorization: auth
      });
      expect(vDetail.status).toBe(200);
      const vBody = vDetail.body as {
        job: { steps: Array<{ detail: string }> };
        media: Array<{ url: string; localPath?: string }>;
      };
      expect(vBody.job.steps[0]!.detail).toBe("Failed with http://[REDACTED]@relay-proxy:3128");
      expect(vBody.media[0]!.localPath).toBeUndefined();

      const sessionsRes = await broker.handle({
        method: "GET",
        url: "/broker/sessions",
        authorization: auth
      });
      expect(sessionsRes.status).toBe(200);
      const sessionIds = (sessionsRes.body as { sessions: Array<{ id: string }> }).sessions.map(
        (s) => s.id
      );
      expect(sessionIds).toEqual([alphaSession.id]);

      expect(
        (
          await broker.handle({
            method: "GET",
            url: `/broker/sessions/${betaSession.id}/messages`,
            authorization: auth
          })
        ).status
      ).toBe(403);

      const msgsRes = await broker.handle({
        method: "GET",
        url: `/broker/sessions/${alphaSession.id}/messages`,
        authorization: auth
      });
      expect(msgsRes.status).toBe(200);
      const msgText = JSON.stringify(msgsRes.body);
      expect(msgText).not.toContain("topsecret123456");
      expect(msgText).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz1234");
      expect(msgText).toContain("[REDACTED]");
    } finally {
      db.close();
    }
  });

  it("restricts context-only sessions to their own session and verifications", async () => {
    const { db, alphaSession, contextSession, alphaTask, alphaVerify, contextVerify } = seedFixtureDb();
    try {
      const identity = createBrokerIdentity("secret-3");
      const broker = createRelayBroker({ identity, db, redactor: createSecretRedactor() });
      const auth = `Bearer ${identity.bearerFor(contextSession.id)}`;

      const tasksRes = await broker.handle({ method: "GET", url: "/broker/tasks", authorization: auth });
      expect(tasksRes.status).toBe(200);
      expect((tasksRes.body as { tasks: unknown[] }).tasks).toEqual([]);
      expect(
        (await broker.handle({ method: "GET", url: `/broker/tasks/${alphaTask.id}`, authorization: auth })).status
      ).toBe(403);

      const sessionsRes = await broker.handle({
        method: "GET",
        url: "/broker/sessions",
        authorization: auth
      });
      expect(
        (sessionsRes.body as { sessions: Array<{ id: string }> }).sessions.map((s) => s.id)
      ).toEqual([contextSession.id]);

      expect(
        (
          await broker.handle({
            method: "GET",
            url: `/broker/sessions/${alphaSession.id}/messages`,
            authorization: auth
          })
        ).status
      ).toBe(403);

      const verifsRes = await broker.handle({
        method: "GET",
        url: "/broker/verifications",
        authorization: auth
      });
      expect(
        (verifsRes.body as { jobs: Array<{ id: string }> }).jobs.map((j) => j.id)
      ).toEqual([contextVerify.id]);
      expect(
        (
          await broker.handle({
            method: "GET",
            url: `/broker/verifications/${alphaVerify.id}`,
            authorization: auth
          })
        ).status
      ).toBe(403);
    } finally {
      db.close();
    }
  });

  it("allows cross-repo Tier A reads when caller repo is in adminRepos", async () => {
    const { db, alphaSession, betaSession, betaTask, betaVerify } = seedFixtureDb();
    try {
      const identity = createBrokerIdentity("secret-4");
      const broker = createRelayBroker({
        identity,
        db,
        redactor: createSecretRedactor(),
        adminRepos: new Set(["alpha"])
      });
      const auth = `Bearer ${identity.bearerFor(alphaSession.id)}`;

      const health = await broker.handle({ method: "GET", url: "/broker/health", authorization: auth });
      expect((health.body as { adminGranted: boolean }).adminGranted).toBe(true);

      const allTasks = await broker.handle({
        method: "GET",
        url: "/broker/tasks?all=1",
        authorization: auth
      });
      expect(allTasks.status).toBe(200);
      expect((allTasks.body as { tasks: unknown[] }).tasks).toHaveLength(2);

      expect(
        (await broker.handle({ method: "GET", url: `/broker/tasks/${betaTask.id}`, authorization: auth })).status
      ).toBe(200);
      expect(
        (
          await broker.handle({
            method: "GET",
            url: `/broker/verifications/${betaVerify.id}`,
            authorization: auth
          })
        ).status
      ).toBe(200);
      expect(
        (
          await broker.handle({
            method: "GET",
            url: `/broker/sessions/${betaSession.id}/messages`,
            authorization: auth
          })
        ).status
      ).toBe(200);
    } finally {
      db.close();
    }
  });

  it("fails closed with 500 if redaction throws and writes broker_audit rows", async () => {
    const { db, alphaSession, betaTask } = seedFixtureDb();
    try {
      const identity = createBrokerIdentity("secret-5");
      const throwingRedactor: SecretRedactor = {
        redactText: () => {
          throw new Error("boom");
        },
        redactValue: () => {
          throw new Error("boom");
        }
      };
      const failingBroker = createRelayBroker({ identity, db, redactor: throwingRedactor });
      const auth = `Bearer ${identity.bearerFor(alphaSession.id)}`;

      const failRes = await failingBroker.handle({
        method: "GET",
        url: "/broker/tasks",
        authorization: auth
      });
      expect(failRes.status).toBe(500);
      expect(failRes.body).toEqual({
        error: "redaction_failed",
        message: "Response failed secret redaction"
      });

      const okBroker = createRelayBroker({ identity, db, redactor: createSecretRedactor() });
      await okBroker.handle({ method: "GET", url: "/broker/health", authorization: auth });
      await okBroker.handle({ method: "GET", url: `/broker/tasks/${betaTask.id}`, authorization: auth });
      await okBroker.handle({ method: "GET", url: "/broker/unknown-route", authorization: auth });

      const audit = db.listBrokerAudit({ sessionId: alphaSession.id, limit: 10 });
      expect(audit.map((row) => row.outcome)).toEqual([
        "not_found",
        "denied",
        "ok",
        "redaction_error"
      ]);
      expect(db.pruneBrokerAuditBefore("9999-01-01T00:00:00.000Z")).toBe(4);
    } finally {
      db.close();
    }
  });

  it("gates Tier C diagnostics with once/session/repo/deny grants and scrubs responses", async () => {
    const { db, alphaSession, contextSession } = seedFixtureDb();
    const alphaSecondSession = db.createSession({ repoName: "alpha", title: "Alpha two" });
    try {
      let now = 1_000_000;
      let decision: BrokerPromptDecision = "deny";
      const promptAdminRead = vi.fn(async (input: { sessionId: string; repoName: string | null }) => {
        if (decision === "approve_session") {
          db.approveToolForSession(input.sessionId, BROKER_ADMIN_SESSION_GRANT);
        } else if (decision === "approve_repo" && input.repoName) {
          const approval = db.createApproval({
            sessionId: input.sessionId,
            toolName: "relay_broker",
            tier: 2,
            title: "Allow relay-wide diagnostics access?",
            detail: {
              kind: "relay_broker",
              scope: "admin_read",
              sessionGrant: BROKER_ADMIN_SESSION_GRANT,
              repoGrant: { repoName: input.repoName, scope: "admin_read" }
            }
          });
          db.resolveApproval(input.sessionId, approval.id, "approve_repo");
        }
        return decision;
      });
      const identity = createBrokerIdentity("secret-tier-c");
      const broker = createRelayBroker({
        identity,
        db,
        redactor: createSecretRedactor(),
        now: () => now,
        promptAdminRead,
        readLogs: async (input) => {
          if (input.target === "forbidden-box") {
            throw new DockerLogError(403, "forbidden", "Container not allowlisted");
          }
          return {
            container: "system-relay-app",
            lines: ["ok line", "Authorization: Bearer super_secret_token_value"],
            truncated: false
          };
        },
        getMonitor: async () => ({
          metrics: { sampledAt: "2026-12-02T20:00:00.000Z" },
          repoImages: [],
          repoServices: []
        }),
        getBackups: async (limit) => ({
          status: { backend: "off" },
          jobs: [{ id: "j1", limit }]
        }),
        getProviders: async () => ({
          providers: [{ id: "agy", token: "ghp_abcdefghijklmnopqrstuvwxyz1234" }]
        })
      });

      const auth1 = `Bearer ${identity.bearerFor(alphaSession.id)}`;
      const auth2 = `Bearer ${identity.bearerFor(alphaSecondSession.id)}`;
      const authCtx = `Bearer ${identity.bearerFor(contextSession.id)}`;

      // Deny is remembered per session without spamming additional prompts.
      decision = "deny";
      expect((await broker.handle({ method: "GET", url: "/broker/logs", authorization: authCtx })).status).toBe(403);
      expect((await broker.handle({ method: "GET", url: "/broker/monitor", authorization: authCtx })).status).toBe(403);
      expect(promptAdminRead).toHaveBeenCalledTimes(1);

      // Timeout is NOT remembered; subsequent approval succeeds, and concurrent calls deduplicate.
      decision = "timeout";
      expect((await broker.handle({ method: "GET", url: "/broker/logs", authorization: auth1 })).status).toBe(403);
      decision = "approve";
      const concurrent = await Promise.all([
        broker.handle({ method: "GET", url: "/broker/logs", authorization: auth1 }),
        broker.handle({ method: "GET", url: "/broker/monitor", authorization: auth1 })
      ]);
      expect(concurrent.map((r) => r.status)).toEqual([200, 200]);
      expect(promptAdminRead).toHaveBeenCalledTimes(3); // ctx deny (1) + auth1 timeout (2) + auth1 once (3)
      expect(JSON.stringify(concurrent[0]!.body)).not.toContain("super_secret_token_value");
      expect(JSON.stringify(concurrent[0]!.body)).toContain("Bearer [REDACTED]");

      // Allow once expires after 10 minutes.
      now += 11 * 60_000;
      decision = "approve_session";
      expect((await broker.handle({ method: "GET", url: "/broker/backups?limit=5", authorization: auth1 })).status).toBe(200);
      expect((await broker.handle({ method: "GET", url: "/broker/providers", authorization: auth1 })).status).toBe(200);
      expect(promptAdminRead).toHaveBeenCalledTimes(4);
      expect(JSON.stringify((await broker.handle({ method: "GET", url: "/broker/providers", authorization: auth1 })).body)).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz");

      // Other session in same repo still prompts until approve_repo; then persists in DB until revoked.
      decision = "approve_repo";
      expect((await broker.handle({ method: "GET", url: "/broker/tasks?all=1", authorization: auth2 })).status).toBe(200);
      expect(db.hasBrokerGrant("alpha", "admin_read")).toBe(true);
      expect((await broker.handle({ method: "GET", url: "/broker/logs?target=forbidden-box", authorization: auth2 })).status).toBe(403);

      // Revoking removes DB grant; session 3 in same repo would prompt again.
      expect(db.deleteBrokerGrant("alpha", "admin_read")).toBe(true);
      expect(db.hasBrokerGrant("alpha", "admin_read")).toBe(false);
    } finally {
      db.close();
    }
  });

  it("serves broker requests over a real Unix socket with 0666 mode", async () => {
    const { db, alphaSession } = seedFixtureDb();
    const dir = makeTempDir("relay-broker-sock-");
    const socketPath = path.join(dir, "broker.sock");
    const identity = createBrokerIdentity("secret-sock");
    const broker = createRelayBroker({ identity, db, redactor: createSecretRedactor() });
    const server = await startBrokerSocketServer(socketPath, broker);
    try {
      const mode = fs.statSync(socketPath).mode & 0o777;
      expect(mode).toBe(0o666);

      const unauth = await unixRequest(socketPath, "GET", "/broker/health");
      expect(unauth.status).toBe(401);

      const ok = await unixRequest(socketPath, "GET", "/broker/health", {
        Authorization: `Bearer ${identity.bearerFor(alphaSession.id)}`
      });
      expect(ok.status).toBe(200);
      expect(ok.body.sessionId).toBe(alphaSession.id);
    } finally {
      await server.close();
      db.close();
    }
  });

  it("integrates Tier 2 relay_broker prompts through the HTTP approval & broker-grants endpoints", async () => {
    const dir = makeTempDir("relay-broker-app-");
    const reposRoot = path.join(dir, "repos");
    fs.mkdirSync(path.join(reposRoot, "alpha", ".git"), { recursive: true });
    const db = createDatabase(":memory:");
    const secret = "broker-app-secret-123456";
    const config: ServerConfig = {
      host: "127.0.0.1",
      port: 8787,
      dbPath: ":memory:",
      reposRoot,
      broker: { socketPath: path.join(dir, "broker.sock"), secret, adminRepos: ["trusted-admin"] },
      auth: {
        allowedTailscaleUser: "owner@example.com",
        isProduction: false,
        devAuthBypass: false,
        devAuthUser: "dev@local.tailnet"
      },
      runtimeMode: "fake-acp"
    };
    const handle = createRelayAppHandle({
      config,
      db,
      brokerLogReader: {
        readLogs: async () => ({
          container: "system-relay-app",
          lines: ["app started"],
          truncated: false
        })
      }
    });
    const authHeaders = { "Tailscale-User-Login": "owner@example.com" };
    try {
      const session = db.createSession({ repoName: "alpha", title: "Logs test" });
      const token = createBrokerIdentity(secret).bearerFor(session.id);

      const pendingLogs = handle.relayBroker!.handle({
        method: "GET",
        url: "/broker/logs?target=app",
        authorization: `Bearer ${token}`
      });

      let approvalId: string | undefined;
      for (let i = 0; i < 40; i += 1) {
        const pending = db.listPendingApprovals(session.id);
        if (pending.length > 0) {
          approvalId = pending[0]!.id;
          expect(pending[0]!.tier).toBe(2);
          expect(pending[0]!.detail.kind).toBe("relay_broker");
          break;
        }
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(approvalId).toBeDefined();

      // Raising autonomy mid-turn to Full auto must NOT auto-resolve a pending relay_broker prompt.
      const raiseRes = await handle.app.request(`/api/sessions/${session.id}`, {
        method: "PATCH",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ autonomy: "full" })
      });
      expect(raiseRes.status).toBe(200);
      expect(db.listPendingApprovals(session.id).map((a) => a.id)).toEqual([approvalId]);

      const approveRes = await handle.app.request(
        `/api/sessions/${session.id}/approvals/${approvalId}`,
        {
          method: "POST",
          headers: { ...authHeaders, "Content-Type": "application/json" },
          body: JSON.stringify({ decision: "approve_repo" })
        }
      );
      expect(approveRes.status).toBe(200);

      const logRes = await pendingLogs;
      expect(logRes.status).toBe(200);
      expect(logRes.body).toEqual({
        container: "system-relay-app",
        lines: ["app started"],
        truncated: false
      });

      const grantsRes = await handle.app.request("/api/broker-grants", { headers: authHeaders });
      expect(grantsRes.status).toBe(200);
      const grantsJson = (await grantsRes.json()) as {
        grants: Array<{ repoName: string; scope: string }>;
        envAdminRepos: string[];
      };
      expect(grantsJson.envAdminRepos).toEqual(["trusted-admin"]);
      expect(grantsJson.grants).toMatchObject([{ repoName: "alpha", scope: "admin_read" }]);

      const revokeRes = await handle.app.request("/api/broker-grants/alpha/admin_read", {
        method: "DELETE",
        headers: authHeaders
      });
      expect(revokeRes.status).toBe(200);
      expect(db.hasBrokerGrant("alpha", "admin_read")).toBe(false);

      const monitorRes = handle.relayBroker!.handle({
        method: "GET",
        url: "/broker/monitor",
        authorization: `Bearer ${createBrokerIdentity(secret).bearerFor(session.id)}`
      });
      // Resolve newly opened prompt with deny so waiter cleans up immediately.
      let monitorApprovalId: string | undefined;
      for (let i = 0; i < 40; i += 1) {
        const pending = db.listPendingApprovals(session.id);
        if (pending.length > 0) {
          monitorApprovalId = pending[0]!.id;
          break;
        }
        await new Promise((r) => setTimeout(r, 15));
      }
      if (monitorApprovalId) {
        await handle.app.request(`/api/sessions/${session.id}/approvals/${monitorApprovalId}`, {
          method: "POST",
          headers: { ...authHeaders, "Content-Type": "application/json" },
          body: JSON.stringify({ decision: "deny" })
        });
      }
      expect((await monitorRes).status).toBe(403);
    } finally {
      handle.dispose();
      db.close();
    }
  });

  it("enforces Tier B repo scoping, conflicts, cooldowns/rate limits, anti-bypass, and escalation prompts", async () => {
    const { db, alphaSession, betaSession, contextSession, alphaTask, betaTask, contextVerify } = seedFixtureDb();
    try {
      db.updateVerificationJob(contextVerify.id, { state: "passed" });
      let now = 2_000_000;
      const fullTask = db.upsertTaskFromFile("tasks/alpha-full.md", {
        title: "Full autonomy task",
        agent: "claude",
        model: null,
        repo: "alpha",
        branch: null,
        context: [],
        labels: [],
        verify: "none",
        autonomy: "full"
      });
      const askTask = db.upsertTaskFromFile("tasks/alpha-ask.md", {
        title: "Ask autonomy task",
        agent: "claude",
        model: null,
        repo: "alpha",
        branch: null,
        context: [],
        labels: [],
        verify: "none",
        autonomy: "ask"
      });
      const askSession = db.createSession({ repoName: "alpha", title: "Ask session" });

      let running = false;
      let escalationDecision: "approve" | "deny" = "deny";
      let actionDecision: BrokerPromptDecision = "deny";
      const promptAction = vi.fn(async () => actionDecision);
      const promptTaskEscalation = vi.fn(async () => escalationDecision);

      const identity = createBrokerIdentity("secret-tier-b");
      const broker = createRelayBroker({
        identity,
        db,
        redactor: createSecretRedactor(),
        now: () => now,
        startVerification: (input) =>
          db.createVerificationJob({
            sessionId: input.sessionId,
            repoName: input.repoName,
            kind: input.kind,
            taskId: input.taskId
          }),
        runTask: (id) => db.updateTaskState(id, { state: "queued" }),
        isTaskRunning: () => running,
        stopTask: async (id) => db.updateTaskState(id, { state: "failed", lastError: "Stopped" }),
        promptAction,
        promptTaskEscalation
      });

      const autoAuth = `Bearer ${identity.bearerFor(alphaSession.id)}`;
      const askAuth = `Bearer ${identity.bearerFor(askSession.id)}`;
      const ctxAuth = `Bearer ${identity.bearerFor(contextSession.id)}`;
      const betaAuth = `Bearer ${identity.bearerFor(betaSession.id)}`;

      // Context-only blocked on all Tier B actions.
      expect((await broker.handle({ method: "POST", url: "/broker/verify/run", authorization: ctxAuth })).status).toBe(403);
      expect((await broker.handle({ method: "POST", url: `/broker/tasks/${alphaTask.id}/run`, authorization: ctxAuth })).status).toBe(403);
      expect((await broker.handle({ method: "POST", url: `/broker/tasks/${alphaTask.id}/stop`, authorization: ctxAuth })).status).toBe(403);

      // Existing failed alphaVerify isn't queued/running, so first verify/run succeeds in Auto.
      const v1 = await broker.handle({
        method: "POST",
        url: "/broker/verify/run",
        authorization: autoAuth,
        body: JSON.stringify({ kind: "video" })
      });
      expect(v1.status).toBe(202);
      const v1Job = (v1.body as { job: { id: string; kind: string } }).job;
      expect(v1Job.kind).toBe("video");

      // Concurrent active verification returns 409.
      expect((await broker.handle({ method: "POST", url: "/broker/verify/run", authorization: autoAuth })).status).toBe(409);

      // Mark finished; within 30s cooldown returns 429.
      db.updateVerificationJob(v1Job.id, { state: "passed" });
      expect((await broker.handle({ method: "POST", url: "/broker/verify/run", authorization: autoAuth })).status).toBe(429);

      // Advance 31s -> succeeds; verify hourly cap (10/hr).
      for (let i = 0; i < 9; i += 1) {
        now += 31_000;
        const r = await broker.handle({ method: "POST", url: "/broker/verify/run", authorization: autoAuth });
        expect(r.status).toBe(202);
        db.updateVerificationJob((r.body as { job: { id: string } }).job.id, { state: "passed" });
      }
      now += 31_000;
      expect((await broker.handle({ method: "POST", url: "/broker/verify/run", authorization: autoAuth })).status).toBe(429);

      // Cross-repo task run/stop refused (403).
      expect((await broker.handle({ method: "POST", url: `/broker/tasks/${betaTask.id}/run`, authorization: autoAuth })).status).toBe(403);
      expect((await broker.handle({ method: "POST", url: `/broker/tasks/${betaTask.id}/stop`, authorization: autoAuth })).status).toBe(403);
      expect((await broker.handle({ method: "POST", url: `/broker/tasks/${alphaTask.id}/run`, authorization: betaAuth })).status).toBe(403);

      // Running task conflict -> 409.
      running = true;
      expect((await broker.handle({ method: "POST", url: `/broker/tasks/${alphaTask.id}/run`, authorization: autoAuth })).status).toBe(409);
      running = false;

      // Task autonomy escalation (`auto` session starting `full` task): Tier 2 prompt required!
      // Even a pending Tier 1 ACP allowance must not bypass Tier 2 escalation.
      broker.allowPendingAction(alphaSession.id, `task:run:${fullTask.id}`);
      escalationDecision = "deny";
      expect((await broker.handle({ method: "POST", url: `/broker/tasks/${fullTask.id}/run`, authorization: autoAuth })).status).toBe(403);
      expect(promptTaskEscalation).toHaveBeenCalledTimes(1);

      escalationDecision = "approve";
      expect((await broker.handle({ method: "POST", url: `/broker/tasks/${fullTask.id}/run`, authorization: autoAuth })).status).toBe(202);
      expect(promptTaskEscalation).toHaveBeenCalledTimes(2);

      // Ask first anti-bypass: raw socket call without ACP allowance prompts via promptAction.
      actionDecision = "deny";
      expect((await broker.handle({ method: "POST", url: `/broker/tasks/${askTask.id}/run`, authorization: askAuth })).status).toBe(403);
      expect(promptAction).toHaveBeenCalledTimes(1);

      // Clean ACP allowance lets one matching call pass without double prompting, then expires/consumes.
      broker.allowPendingAction(askSession.id, `task:run:${askTask.id}`);
      expect((await broker.handle({ method: "POST", url: `/broker/tasks/${askTask.id}/run`, authorization: askAuth })).status).toBe(202);
      expect(promptAction).toHaveBeenCalledTimes(1);

      // Second call without new allowance prompts again.
      expect((await broker.handle({ method: "POST", url: `/broker/tasks/${askTask.id}/run`, authorization: askAuth })).status).toBe(403);
      expect(promptAction).toHaveBeenCalledTimes(2);

      // Rate limit on task run (5 per 10 min for alphaSession: 1 fullTask already ran, 4 more allowed, 6th -> 429).
      for (let i = 0; i < 4; i += 1) {
        expect((await broker.handle({ method: "POST", url: `/broker/tasks/${askTask.id}/run`, authorization: autoAuth })).status).toBe(202);
      }
      expect((await broker.handle({ method: "POST", url: `/broker/tasks/${askTask.id}/run`, authorization: autoAuth })).status).toBe(429);

      // Task stop in Auto succeeds.
      const stopRes = await broker.handle({ method: "POST", url: `/broker/tasks/${askTask.id}/stop`, authorization: autoAuth });
      expect(stopRes.status).toBe(200);
      expect((stopRes.body as { task: { state: string } }).task.state).toBe("failed");
    } finally {
      db.close();
    }
  });

  it("wires Tier B verify/publish, verify/run, task escalation prompt, and task stop through createRelayAppHandle", async () => {
    const dir = makeTempDir("relay-broker-tierb-app-");
    const reposRoot = path.join(dir, "repos");
    fs.mkdirSync(path.join(reposRoot, "alpha", ".git", "info"), { recursive: true });
    const db = createDatabase(":memory:");
    const secret = "broker-tierb-secret-123456";
    const config: ServerConfig = {
      host: "127.0.0.1",
      port: 8787,
      dbPath: ":memory:",
      reposRoot,
      broker: { socketPath: path.join(dir, "broker.sock"), secret, adminRepos: [] },
      auth: {
        allowedTailscaleUser: "owner@example.com",
        isProduction: false,
        devAuthBypass: false,
        devAuthUser: "dev@local.tailnet"
      },
      runtimeMode: "fake-acp"
    };
    const handle = createRelayAppHandle({
      config,
      db
    });
    const authHeaders = { "Tailscale-User-Login": "owner@example.com" };
    try {
      const session = db.createSession({ repoName: "alpha", title: "Tier B app" });
      db.setSessionAutonomy(session.id, "auto");
      const token = createBrokerIdentity(secret).bearerFor(session.id);

      const secondSession = db.createSession({ repoName: "alpha", title: "Tier B run alias" });
      db.setSessionAutonomy(secondSession.id, "auto");
      const secondToken = createBrokerIdentity(secret).bearerFor(secondSession.id);

      const fullTask = db.upsertTaskFromFile("tasks/alpha-full.md", {
        title: "Deploy check",
        agent: "agy",
        model: null,
        repo: "alpha",
        branch: null,
        context: [],
        labels: [],
        verify: "none",
        autonomy: "full"
      });

      // Empty .relay/verify-output/ refuses publish with 400.
      const emptyRes = await handle.relayBroker!.handle({
        method: "POST",
        url: "/broker/verify/publish",
        authorization: `Bearer ${token}`
      });
      expect(emptyRes.status).toBe(400);

      // Save a capture and publish via /broker/verify/publish -> 200.
      const outDir = path.join(reposRoot, "alpha", ".relay", "verify-output");
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(path.join(outDir, "shot.png"), Buffer.from("89504e470d0a1a0a", "hex"));
      const publishRes = await handle.relayBroker!.handle({
        method: "POST",
        url: "/broker/verify/publish",
        authorization: `Bearer ${token}`
      });
      expect(publishRes.status).toBe(200);
      const publishedJob = (publishRes.body as { job: { id: string; state: string; media: unknown[] } }).job;
      expect(publishedJob.state).toBe("passed");
      expect(publishedJob.media).toHaveLength(1);

      // Backwards-compatible /broker/verify/run alias also collects & returns 202.
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(path.join(outDir, "shot2.png"), Buffer.from("89504e470d0a1a0a", "hex"));
      const verifyRes = await handle.relayBroker!.handle({
        method: "POST",
        url: "/broker/verify/run",
        authorization: `Bearer ${secondToken}`
      });
      expect(verifyRes.status).toBe(202);
      const jobId = (verifyRes.body as { job: { id: string } }).job.id;
      expect(db.getVerificationJob(jobId)?.state).toBe("passed");

      // Trigger Tier 2 escalation prompt for full-autonomy task from Auto chat session.
      const pendingRun = handle.relayBroker!.handle({
        method: "POST",
        url: `/broker/tasks/${fullTask.id}/run`,
        authorization: `Bearer ${token}`
      });
      let escApprovalId: string | undefined;
      for (let i = 0; i < 40; i += 1) {
        const pending = db.listPendingApprovals(session.id);
        if (pending.length > 0) {
          escApprovalId = pending[0]!.id;
          expect(pending[0]!.tier).toBe(2);
          expect(pending[0]!.detail.kind).toBe("relay_broker_escalation");
          break;
        }
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(escApprovalId).toBeDefined();

      const approveEsc = await handle.app.request(
        `/api/sessions/${session.id}/approvals/${escApprovalId}`,
        {
          method: "POST",
          headers: { ...authHeaders, "Content-Type": "application/json" },
          body: JSON.stringify({ decision: "approve" })
        }
      );
      expect(approveEsc.status).toBe(200);
      expect((await pendingRun).status).toBe(202);

      const stopRes = await handle.relayBroker!.handle({
        method: "POST",
        url: `/broker/tasks/${fullTask.id}/stop`,
        authorization: `Bearer ${token}`
      });
      expect(stopRes.status).toBe(200);

      // Let the verification container finish cleanly before closing db.
      for (let i = 0; i < 60; i += 1) {
        const j = db.getVerificationJob(jobId);
        if (j && ["passed", "failed", "error"].includes(j.state)) break;
        await new Promise((r) => setTimeout(r, 20));
      }
    } finally {
      handle.dispose();
      db.close();
    }
  });

  it("enforces Tier A/C memory scoping and unconditional Tier B approval on /broker/memory/propose (Plan 32 PR E)", async () => {
    const db = createDatabase(":memory:");
    try {
      const alphaFull = db.createSession({ repoName: "alpha", title: "Alpha full auto" });
      db.setSessionAutonomy(alphaFull.id, "full");

      const promptAdminRead = vi.fn<
        NonNullable<Parameters<typeof createRelayBroker>[0]["promptAdminRead"]>
      >(async () => "deny");
      let proposeDecision: BrokerPromptDecision = "deny";
      const promptAction = vi.fn<
        NonNullable<Parameters<typeof createRelayBroker>[0]["promptAction"]>
      >(async () => proposeDecision);

      const alphaNote = {
        id: "brain:alpha-doc",
        sourceKind: "brain_note" as const,
        authorityTier: 3 as const,
        status: "active" as const,
        sourceGroupKey: "brain:alpha-doc",
        repoName: "alpha",
        sessionId: null,
        messageId: null,
        filePath: "notes/brain/alpha.md",
        title: "Alpha Decision",
        content: "Alpha repo only pattern",
        contentSha256: "sha-alpha",
        metadata: { repos: ["alpha"] },
        createdAt: "2026-12-03T00:00:00Z",
        updatedAt: "2026-12-03T00:00:00Z"
      };
      const betaNote = {
        ...alphaNote,
        id: "brain:beta-doc",
        sourceGroupKey: "brain:beta-doc",
        repoName: "beta",
        filePath: "notes/brain/beta.md",
        title: "Beta Secret Decision",
        metadata: { repos: ["beta"] }
      };

      const proposeBrainNote = vi.fn(async (input) => ({
        note: {
          id: "brain_new",
          title: input.title,
          kind: input.kind,
          status: "active" as const,
          repos: input.repos.length ? input.repos : ["alpha"],
          tags: input.tags,
          derivedFrom: [`session:${input.sessionId}`],
          supersedes: input.supersedes,
          links: input.links,
          createdAt: "2026-12-03T00:00:00Z",
          updatedAt: "2026-12-03T00:00:00Z",
          relativePath: "notes/brain/new-decision.md",
          body: input.content,
          cleanBody: input.content,
          wikilinks: []
        },
        document: {
          id: "doc-new",
          zone: "notes" as const,
          relativePath: "notes/brain/new-decision.md",
          title: input.title,
          filename: "new-decision.md",
          mimeType: "text/markdown",
          extension: ".md",
          sizeBytes: 64,
          sha256: "sha-new",
          extractionStatus: "indexed" as const,
          createdAt: "2026-12-03T00:00:00Z",
          updatedAt: "2026-12-03T00:00:00Z"
        },
        commitHash: "abc123"
      }));

      const identity = createBrokerIdentity("secret-memory-broker");
      const broker = createRelayBroker({
        identity,
        db,
        redactor: createSecretRedactor({ secretValues: ["tok-super-secret-xyz"] }),
        promptAdminRead,
        promptAction,
        memory: {
          enabled: true,
          search: async ({ viewer }) => ({
            state: "ok",
            hits: [
              {
                id: alphaNote.id,
                sourceKind: "brain_note",
                authorityTier: 3,
                status: "active",
                sourceGroupKey: alphaNote.sourceGroupKey,
                repoName: "alpha",
                sessionId: null,
                messageId: null,
                filePath: alphaNote.filePath,
                title: alphaNote.title,
                snippet: "token leak tok-super-secret-xyz",
                score: 1,
                createdAt: alphaNote.createdAt,
                updatedAt: alphaNote.updatedAt
              },
              ...(viewer.kind === "all"
                ? [
                    {
                      id: betaNote.id,
                      sourceKind: "brain_note" as const,
                      authorityTier: 3 as const,
                      status: "active" as const,
                      sourceGroupKey: betaNote.sourceGroupKey,
                      repoName: "beta",
                      sessionId: null,
                      messageId: null,
                      filePath: betaNote.filePath,
                      title: betaNote.title,
                      snippet: "Beta secret",
                      score: 0.8,
                      createdAt: betaNote.createdAt,
                      updatedAt: betaNote.updatedAt
                    }
                  ]
                : [])
            ]
          }),
          getItem: async (id) => (id === alphaNote.id ? alphaNote : id === betaNote.id ? betaNote : null),
          getRelated: async (id) => ({
            state: "ok",
            item: id === alphaNote.id ? alphaNote : null,
            related: [{ item: betaNote, relation: "LINKS_TO", direction: "outbound", hops: 1 }]
          }),
          findSimilarBrainNotes: async () => ({ state: "ok", matches: [] }),
          proposeBrainNote
        }
      });

      const auth = `Bearer ${identity.bearerFor(alphaFull.id)}`;

      // Tier A search succeeds & scrubs secrets
      const searchRes = await broker.handle({
        method: "GET",
        url: "/broker/memory/search?q=Alpha",
        authorization: auth
      });
      expect(searchRes.status).toBe(200);
      expect(JSON.stringify(searchRes.body)).not.toContain("tok-super-secret-xyz");
      expect(JSON.stringify(searchRes.body)).toContain("[REDACTED]");

      // Cross-repo --all requires Tier C admin_read
      const allDenied = await broker.handle({
        method: "GET",
        url: "/broker/memory/search?q=Beta&all=1",
        authorization: auth
      });
      expect(allDenied.status).toBe(403);
      expect(promptAdminRead).toHaveBeenCalledTimes(1);

      // Cross-repo getItem returns 403 without admin grant; related filters out beta item unless --all granted
      expect(
        (await broker.handle({ method: "GET", url: `/broker/memory/items/${betaNote.id}`, authorization: auth }))
          .status
      ).toBe(403);
      const relAlpha = await broker.handle({
        method: "GET",
        url: `/broker/memory/items/${alphaNote.id}/related`,
        authorization: auth
      });
      expect(relAlpha.status).toBe(200);
      expect((relAlpha.body as { related: unknown[] }).related).toHaveLength(0);

      // Even under autonomy="full", /broker/memory/propose ALWAYS requires user prompt approval
      const proposeDenied = await broker.handle({
        method: "POST",
        url: "/broker/memory/propose",
        authorization: auth,
        body: JSON.stringify({
          title: "Agent Insight",
          kind: "decision",
          content: "Body with tok-super-secret-xyz"
        })
      });
      expect(proposeDenied.status).toBe(403);
      expect(promptAction).toHaveBeenCalledWith(
        expect.objectContaining({ action: "brain_note_propose" })
      );
      expect(proposeBrainNote).not.toHaveBeenCalled();

      // Approving commits & returns 201 with redacted content
      proposeDecision = "approve";
      const proposeOk = await broker.handle({
        method: "POST",
        url: "/broker/memory/propose",
        authorization: auth,
        body: JSON.stringify({
          title: "Agent Insight",
          kind: "decision",
          content: "Body with tok-super-secret-xyz"
        })
      });
      expect(proposeOk.status).toBe(201);
      expect(proposeBrainNote).toHaveBeenCalledWith(
        expect.objectContaining({ content: "Body with [REDACTED]" })
      );
    } finally {
      db.close();
    }
  });
  it("gives Ask Brain sessions memory and session reads across repos without admin_read (plan 48)", async () => {
    const db = createDatabase(":memory:");
    try {
      const askBrain = db.createSession({ repoName: null, title: "Ask Brain", memoryAccess: "all" });
      const repoSession = db.createSession({ repoName: "alpha", title: "Alpha work" });
      const betaSession = db.createSession({ repoName: "beta", title: "Beta work" });
      db.addMessage({ sessionId: betaSession.id, role: "user", content: "Beta history" });
      const promptAdminRead = vi.fn(async () => "deny" as const);
      const viewers: unknown[] = [];
      const betaMessage = {
        id: "msg:beta-1",
        sourceKind: "session_message" as const,
        authorityTier: 1 as const,
        status: "active" as const,
        sourceGroupKey: `session:${betaSession.id}`,
        repoName: "beta",
        sessionId: betaSession.id,
        messageId: "beta-1",
        filePath: null,
        title: "Beta work (User)",
        content: "Beta history",
        contentSha256: "sha-beta",
        metadata: {},
        createdAt: "2026-12-10T00:00:00Z",
        updatedAt: "2026-12-10T00:00:00Z"
      };
      const libraryDoc = {
        ...betaMessage,
        id: "doc:cv",
        sourceKind: "document" as const,
        authorityTier: 2 as const,
        sourceGroupKey: "doc:cv",
        repoName: null,
        sessionId: null,
        messageId: null,
        filePath: "notes/cv.pdf",
        title: "CV"
      };
      const identity = createBrokerIdentity("secret-ask-brain");
      const broker = createRelayBroker({
        identity,
        db,
        redactor: createSecretRedactor({ secretValues: [] }),
        promptAdminRead,
        memory: {
          enabled: true,
          search: async ({ viewer }) => {
            viewers.push(viewer);
            return { state: "ok", hits: [] };
          },
          getItem: async (id) => (id === betaMessage.id ? betaMessage : id === libraryDoc.id ? libraryDoc : null),
          getRelated: async () => ({ state: "ok", item: null, related: [] }),
          findSimilarBrainNotes: async () => ({ state: "ok", matches: [] }),
          proposeBrainNote: vi.fn()
        }
      });
      const askAuth = `Bearer ${identity.bearerFor(askBrain.id)}`;
      const repoAuth = `Bearer ${identity.bearerFor(repoSession.id)}`;

      expect((await broker.handle({ method: "GET", url: "/broker/memory/search?q=x", authorization: askAuth })).status).toBe(200);
      expect((await broker.handle({ method: "GET", url: "/broker/memory/search?q=x", authorization: repoAuth })).status).toBe(200);
      expect(viewers).toEqual([
        { kind: "all" },
        { kind: "repo", repoName: "alpha", sessionId: repoSession.id }
      ]);

      // Ask Brain reads another repo's message and session; a repo session can't, but sees library docs.
      expect((await broker.handle({ method: "GET", url: `/broker/memory/items/${betaMessage.id}`, authorization: askAuth })).status).toBe(200);
      expect((await broker.handle({ method: "GET", url: `/broker/memory/items/${betaMessage.id}`, authorization: repoAuth })).status).toBe(403);
      expect((await broker.handle({ method: "GET", url: `/broker/memory/items/${libraryDoc.id}`, authorization: repoAuth })).status).toBe(200);
      const sessions = await broker.handle({ method: "GET", url: "/broker/sessions", authorization: askAuth });
      expect((sessions.body as { sessions: Array<{ id: string }> }).sessions.map((x) => x.id)).toContain(betaSession.id);
      expect(
        (await broker.handle({ method: "GET", url: `/broker/sessions/${betaSession.id}/messages`, authorization: askAuth })).status
      ).toBe(200);
      // ...but not another repo's verification jobs: those still need admin_read.
      const job = db.createVerificationJob({ sessionId: betaSession.id, taskId: null, repoName: "beta", kind: "screenshots" });
      expect(
        (await broker.handle({ method: "GET", url: `/broker/verifications/${job.id}`, authorization: askAuth })).status
      ).toBe(403);
      expect(promptAdminRead).not.toHaveBeenCalled();
    } finally {
      db.close();
    }
  });
});
