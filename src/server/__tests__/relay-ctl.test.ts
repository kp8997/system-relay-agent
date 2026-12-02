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
      redactor: createSecretRedactor()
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
        adminGranted: false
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

      const crossRepo = await runCli(["task", betaTask.id], {
        RELAY_BROKER_SOCKET: socketPath,
        RELAY_BROKER_TOKEN: token
      });
      expect(crossRepo.code).toBe(1);
      expect(crossRepo.stderr).toContain("HTTP 403");
    } finally {
      await server.close();
      db.close();
    }
  });
});
