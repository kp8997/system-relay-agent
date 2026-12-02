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
      await okBroker.handle({ method: "POST", url: "/broker/verify/run", authorization: auth });

      const audit = db.listBrokerAudit({ sessionId: alphaSession.id, limit: 10 });
      expect(audit.map((row) => row.outcome)).toEqual([
        "not_implemented",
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
});
