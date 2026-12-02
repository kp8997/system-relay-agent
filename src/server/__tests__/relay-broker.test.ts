import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createDatabase } from "../db.js";
import { createSecretRedactor, type SecretRedactor } from "../redactor.js";
import {
  createBrokerIdentity,
  createRelayBroker,
  startBrokerSocketServer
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
      await okBroker.handle({ method: "GET", url: "/broker/logs", authorization: auth });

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
});
