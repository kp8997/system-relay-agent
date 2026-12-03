import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createDatabase } from "../db.js";
import { createSecretRedactor } from "../redactor.js";
import {
  createBrokerIdentity,
  createRelayBroker,
  startBrokerSocketServer
} from "../relayBroker.js";

const SCRIPT = path.resolve("docker/relay-ctl.mjs");
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function runCli(
  args: string[],
  env: Record<string, string | undefined>
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const cleanEnv = { ...process.env };
    delete cleanEnv.RELAY_BROKER_TOKEN;
    delete cleanEnv.RELAY_BROKER_SOCKET;
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) {
        delete cleanEnv[k];
      } else {
        cleanEnv[k] = v;
      }
    }
    const child = spawn(process.execPath, [SCRIPT, ...args], {
      env: cleanEnv,
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("close", (code) => {
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

describe("relay-ctl CLI", () => {
  it("queries status, tasks, verifications, and sessions over the broker Unix socket", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-ctl-"));
    tempDirs.push(dir);
    const socketPath = path.join(dir, "broker.sock");
    const db = createDatabase(":memory:");
    const alphaSession = db.createSession({ repoName: "alpha", title: "Debug verify" });
    db.setSessionAutonomy(alphaSession.id, "auto");
    db.addMessage({
      sessionId: alphaSession.id,
      role: "assistant",
      content: "Failed with Authorization: Bearer secret_token_xyz"
    });
    const approval = db.createApproval({
      sessionId: alphaSession.id,
      toolName: "run_command",
      tier: 1,
      title: "Run tests",
      detail: { command: "pnpm test" }
    });
    db.resolveApproval(alphaSession.id, approval.id, "approve");

    const alphaTask = db.upsertTaskFromFile("tasks/alpha.md", {
      title: "Fix tests",
      agent: "claude",
      model: null,
      repo: "alpha",
      branch: null,
      context: [],
      labels: [],
      verify: "screenshots",
      autonomy: "ask"
    });
    const run = db.startTaskRun({ taskId: alphaTask.id, sessionId: alphaSession.id, attempt: 1 });
    db.finishTaskRun(run.id, { state: "failed", error: "Typecheck failed", summary: null });

    const betaTask = db.upsertTaskFromFile("tasks/beta.md", {
      title: "Other repo task",
      agent: "agy",
      model: null,
      repo: "beta",
      branch: null,
      context: [],
      labels: [],
      verify: "none",
      autonomy: "ask"
    });

    const job = db.createVerificationJob({
      sessionId: alphaSession.id,
      taskId: alphaTask.id,
      repoName: "alpha",
      kind: "screenshots"
    });
    db.updateVerificationJob(job.id, {
      state: "failed",
      steps: [{ name: "Typecheck", status: "failed", durationMs: 500, detail: "TS2322 error" }],
      error: "Step Typecheck failed"
    });
    db.addVerificationMedia({
      jobId: job.id,
      sessionId: alphaSession.id,
      taskId: alphaTask.id,
      commitSha: null,
      kind: "screenshot",
      filename: "shot.png",
      localPath: "/secret/host/path/shot.png",
      sizeBytes: 512
    });

    const identity = createBrokerIdentity("cli-test-secret");
    const token = identity.bearerFor(alphaSession.id);
    const broker = createRelayBroker({
      identity,
      db,
      redactor: createSecretRedactor(),
      adminRepos: new Set(["alpha"]),
      readLogs: async () => ({
        container: "system-relay-app",
        lines: ["server listening", "Authorization: Bearer super_secret_line"],
        truncated: false
      }),
      getMonitor: async () => ({
        metrics: {
          sampledAt: "2026-12-02T20:00:00.000Z",
          host: { cpuCount: 4, cpuPercent: 12, memory: { usedBytes: 2 * 1024 ** 3, totalBytes: 8 * 1024 ** 3 } },
          disks: [{ label: "System", usedBytes: 10 * 1024 ** 3, totalBytes: 50 * 1024 ** 3 }],
          containers: { available: true, items: [{ name: "system-relay-app", status: "Up", cpuPercent: 1.5, memoryUsedBytes: 1024 ** 3 }] }
        },
        repoImages: [],
        repoServices: []
      }),
      getBackups: async () => ({
        status: { backend: "oci", enabled: true },
        jobs: [{ kind: "backup_db", target: null, state: "done", attempts: 1, lastError: null }]
      }),
      getProviders: async () => ({
        providers: [{ id: "agy", isDefault: true, status: { authenticated: true } }]
      }),
      startVerification: (input) =>
        db.createVerificationJob({
          sessionId: input.sessionId,
          repoName: input.repoName,
          kind: input.kind,
          taskId: input.taskId
        }),
      runTask: (id) => db.updateTaskState(id, { state: "queued" }),
      stopTask: async (id) => db.updateTaskState(id, { state: "failed", lastError: "Stopped" })
    });
    const server = await startBrokerSocketServer(socketPath, broker);

    try {
      const helpRes = await runCli(["--help"], {});
      expect(helpRes.code).toBe(0);
      expect(helpRes.stdout).toContain("Usage: relay-ctl");

      const statusJson = await runCli(["status", "--json"], {
        RELAY_BROKER_SOCKET: socketPath,
        RELAY_BROKER_TOKEN: token
      });
      expect(statusJson.code).toBe(0);
      expect(JSON.parse(statusJson.stdout)).toMatchObject({
        ok: true,
        sessionId: alphaSession.id,
        repoName: "alpha",
        autonomy: "auto",
        adminGranted: true
      });

      const tasksRes = await runCli(["tasks"], {
        RELAY_BROKER_SOCKET: socketPath,
        RELAY_BROKER_TOKEN: token
      });
      expect(tasksRes.code).toBe(0);
      expect(tasksRes.stdout).toContain("Fix tests");
      expect(tasksRes.stdout).not.toContain("Other repo task");

      const taskDetail = await runCli(["task", alphaTask.id], {
        RELAY_BROKER_SOCKET: socketPath,
        RELAY_BROKER_TOKEN: token
      });
      expect(taskDetail.code).toBe(0);
      expect(taskDetail.stdout).toContain("Typecheck failed");

      const verifList = await runCli(["verifications"], {
        RELAY_BROKER_SOCKET: socketPath,
        RELAY_BROKER_TOKEN: token
      });
      expect(verifList.code).toBe(0);
      expect(verifList.stdout).toContain(job.id);

      const verifDetail = await runCli(["verification", job.id], {
        RELAY_BROKER_SOCKET: socketPath,
        RELAY_BROKER_TOKEN: token
      });
      expect(verifDetail.code).toBe(0);
      expect(verifDetail.stdout).toContain("TS2322 error");
      expect(verifDetail.stdout).toContain("shot.png");
      expect(verifDetail.stdout).not.toContain("/secret/host/path");

      const sessionsRes = await runCli(["sessions"], {
        RELAY_BROKER_SOCKET: socketPath,
        RELAY_BROKER_TOKEN: token
      });
      expect(sessionsRes.code).toBe(0);
      expect(sessionsRes.stdout).toContain("Debug verify");

      const sessionDetail = await runCli(["session", alphaSession.id], {
        RELAY_BROKER_SOCKET: socketPath,
        RELAY_BROKER_TOKEN: token
      });
      expect(sessionDetail.code).toBe(0);
      expect(sessionDetail.stdout).toContain("Bearer [REDACTED]");
      expect(sessionDetail.stdout).not.toContain("secret_token_xyz");
      expect(sessionDetail.stdout).toContain("Run tests");

      const noToken = await runCli(["status"], { RELAY_BROKER_SOCKET: socketPath });
      expect(noToken.code).toBe(1);
      expect(noToken.stderr).toContain("RELAY_BROKER_TOKEN is not set");

      const logsRes = await runCli(["logs", "app", "--tail", "50"], {
        RELAY_BROKER_SOCKET: socketPath,
        RELAY_BROKER_TOKEN: token
      });
      expect(logsRes.code).toBe(0);
      expect(logsRes.stdout).toContain("Container system-relay-app");
      expect(logsRes.stdout).toContain("Bearer [REDACTED]");
      expect(logsRes.stdout).not.toContain("super_secret_line");

      const monitorRes = await runCli(["monitor"], {
        RELAY_BROKER_SOCKET: socketPath,
        RELAY_BROKER_TOKEN: token
      });
      expect(monitorRes.code).toBe(0);
      expect(monitorRes.stdout).toContain("system-relay-app [Up]");

      const backupsRes = await runCli(["backups"], {
        RELAY_BROKER_SOCKET: socketPath,
        RELAY_BROKER_TOKEN: token
      });
      expect(backupsRes.code).toBe(0);
      expect(backupsRes.stdout).toContain("backup_db [done]");

      const providersRes = await runCli(["providers"], {
        RELAY_BROKER_SOCKET: socketPath,
        RELAY_BROKER_TOKEN: token
      });
      expect(providersRes.code).toBe(0);
      expect(providersRes.stdout).toContain("agy (default): authenticated");

      db.updateVerificationJob(job.id, { state: "passed" });
      const verifyPublishRes = await runCli(["verify", "publish"], {
        RELAY_BROKER_SOCKET: socketPath,
        RELAY_BROKER_TOKEN: token
      });
      expect(verifyPublishRes.code).toBe(0);
      expect(verifyPublishRes.stdout).toContain("Started verification");

      // Wait or test alias parsing via --help; verify publish works end-to-end above.
      expect(helpRes.stdout).toContain("verify publish");

      const taskRunRes = await runCli(["task", "run", alphaTask.id], {
        RELAY_BROKER_SOCKET: socketPath,
        RELAY_BROKER_TOKEN: token
      });
      expect(taskRunRes.code).toBe(0);
      expect(taskRunRes.stdout).toContain(`Queued task ${alphaTask.id}`);

      const taskStopRes = await runCli(["task", "stop", alphaTask.id], {
        RELAY_BROKER_SOCKET: socketPath,
        RELAY_BROKER_TOKEN: token
      });
      expect(taskStopRes.code).toBe(0);
      expect(taskStopRes.stdout).toContain(`Stopped task ${alphaTask.id}`);

      // Context-only session cannot read cross-repo task (non-admin).
      const ctxSession = db.createSession({ repoName: null, title: "Ctx" });
      const ctxToken = identity.bearerFor(ctxSession.id);
      const crossRepo = await runCli(["task", betaTask.id], {
        RELAY_BROKER_SOCKET: socketPath,
        RELAY_BROKER_TOKEN: ctxToken
      });
      expect(crossRepo.code).toBe(1);
      expect(crossRepo.stderr).toContain("HTTP 403");
    } finally {
      await server.close();
      db.close();
    }
  });
});
