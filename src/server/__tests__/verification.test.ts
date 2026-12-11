import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { VerificationJobRecord } from "../../shared/chat.js";
import type { AgentRuntime, RunTurnInput } from "../acpRuntime.js";
import { createRelayApp } from "../app.js";
import {
  installBuiltinSkills,
  RELAY_DIAGNOSTICS_SKILL,
  RELAY_MEMORY_SKILL,
  VERIFY_FEATURE_SKILL
} from "../builtinSkills.js";
import type { ServerConfig } from "../config.js";
import { createDatabase } from "../db.js";
import { createSessionEventBus } from "../eventBus.js";
import { createDriveClient } from "../googleDrive.js";
import {
  collectVerificationOutput,
  formatVerificationMessage,
  hasVerificationOutput,
  repoVerifyOutput,
  pruneVerificationMedia,
  VERIFY_OUTPUT_REL
} from "../verification.js";

const AUTH = { "Tailscale-User-Login": "owner@example.com" };
const JSON_AUTH = { ...AUTH, "Content-Type": "application/json" };
const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");

function makeScriptedRuntime(onTurn: (input: RunTurnInput, count: number) => Promise<string> | string): AgentRuntime {
  let count = 0;
  return {
    async runTurn(input) {
      count += 1;
      const text = await onTurn(input, count);
      await input.onDelta(text);
      return { fullText: text };
    }
  };
}

function setupApp(options: {
  runtime?: AgentRuntime;
  driveFetch?: typeof fetch;
  gitHead?: (repoHostPath: string) => Promise<string | null>;
} = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "relay-verify-"));
  tempDirs.push(base);
  const reposRoot = path.join(base, "repos");
  fs.mkdirSync(path.join(reposRoot, "intro-hub", ".git", "info"), { recursive: true });
  fs.mkdirSync(path.join(base, "context"), { recursive: true });
  fs.mkdirSync(path.join(base, "uploaded_documents", "tasks"), { recursive: true });
  const config: ServerConfig = {
    host: "127.0.0.1",
    port: 8787,
    dbPath: ":memory:",
    reposRoot,
    sessionOutputsRoot: path.join(base, "outputs"),
    auth: {
      allowedTailscaleUser: "owner@example.com",
      isProduction: false,
      devAuthBypass: false,
      devAuthUser: "dev@local.tailnet"
    },
    runtimeMode: "fake-acp",
    sandbox: {
      dockerBin: "docker",
      image: "system-relay-sandbox:latest",
      network: "system-relay-internal",
      proxyUrl: "http://relay-proxy:3128",
      oauthVolume: "v",
      contextRoot: path.join(base, "context"),
      uploadedDocsRoot: path.join(base, "uploaded_documents"),
      uid: 1001,
      gid: 1001,
      memoryLimit: "2g",
      cpus: "1.5",
      pidsLimit: 256,
      warmIdleMs: 0,
      maxWarmSessions: 1
    }
  };
  const db = createDatabase(":memory:");
  const app = createRelayApp({
    config,
    db,
    runtime: options.runtime,
    eventBus: createSessionEventBus(),
    driveFetch: options.driveFetch,
    driveRetryDelaysMs: [0, 0],
    verificationGitHead: options.gitHead ?? (async () => "abcdef1234567890")
  });
  const outputsRoot = path.join(base, "outputs");
  /** Host path of a session's own verification folder (`/workspace/outputs/.verify` inside). */
  const sessionVerifyDir = (sessionId: string) => path.join(outputsRoot, sessionId, ".verify");
  return { app, db, base, reposRoot, sessionVerifyDir };
}

async function waitForJob(db: ReturnType<typeof createDatabase>, sessionId: string): Promise<VerificationJobRecord> {
  for (let i = 0; i < 200; i += 1) {
    const job = db.listVerificationJobs({ sessionId })[0];
    if (job && ["passed", "failed", "error"].includes(job.state)) {
      return job;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("verification didn't finish");
}

async function readFetchBody(body: BodyInit | null | undefined): Promise<string> {
  if (!body) return "";
  if (typeof body === "string") return body;
  if (body instanceof URLSearchParams) return body.toString();
  if (body instanceof ReadableStream) {
    return Buffer.from(await new Response(body).arrayBuffer()).toString("utf8");
  }
  return String(body);
}

describe("Sandbox #1 verification collector", () => {
  it("collects manifest, screenshots, and video, ignores symlinks escaping output dir, and cleans up", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "relay-collect-"));
    tempDirs.push(base);
    const reposRoot = path.join(base, "repos");
    const repoPath = path.join(reposRoot, "intro-hub");
    const mediaRoot = path.join(base, "verification_media");
    fs.mkdirSync(path.join(repoPath, ".git", "info"), { recursive: true });
    const outDir = path.join(repoPath, VERIFY_OUTPUT_REL);
    fs.mkdirSync(outDir, { recursive: true });

    const secretOutside = path.join(base, "secret.png");
    fs.writeFileSync(secretOutside, PNG);
    fs.symlinkSync(secretOutside, path.join(outDir, "escape.png"));
    fs.writeFileSync(path.join(outDir, "1-home-desktop.png"), PNG);
    fs.writeFileSync(path.join(outDir, "2-flow.webm"), Buffer.from("webm-data"));
    fs.writeFileSync(
      path.join(outDir, "manifest.json"),
      JSON.stringify({
        passed: true,
        steps: [
          { name: "Typecheck", status: "passed", durationMs: 800, detail: "" },
          { name: "Playwright", status: "passed", durationMs: 2400, detail: "Captured desktop + video" }
        ],
        media: [
          { file: "escape.png", kind: "screenshot" },
          { file: "1-home-desktop.png", kind: "screenshot" },
          { file: "2-flow.webm", kind: "video" }
        ]
      })
    );

    const db = createDatabase(":memory:");
    try {
      const session = db.createSession({ repoName: "intro-hub", title: "Collector" });
      expect(hasVerificationOutput(repoVerifyOutput(repoPath))).toBe(true);

      const job = await collectVerificationOutput({
        db,
        reposRoot,
        mediaRoot,
        sessionId: session.id,
        repoName: "intro-hub",
        kind: "video",
        requireMedia: true,
        gitHead: async () => "1234567890abcdef"
      });

      expect(job.state).toBe("passed");
      expect(job.commitSha).toBe("1234567890abcdef");
      expect(job.steps).toHaveLength(2);
      expect(job.media.map((m) => [m.filename, m.kind])).toEqual([
        ["1-home-desktop.png", "screenshot"],
        ["2-flow.webm", "video"]
      ]);
      // Output folder removed and git-excluded.
      expect(fs.existsSync(outDir)).toBe(false);
      const exclude = fs.readFileSync(path.join(repoPath, ".git", "info", "exclude"), "utf8");
      expect(exclude).toContain(".relay/verify-output/");
    } finally {
      db.close();
    }
  });

  it("collects captures automatically when a manual turn writes .relay/verify-output/ and serves media via stream", async () => {
    const { app, db, reposRoot } = setupApp({
      runtime: makeScriptedRuntime((input) => {
        const outDir = path.join(input.repoPath, VERIFY_OUTPUT_REL);
        fs.mkdirSync(outDir, { recursive: true });
        fs.writeFileSync(path.join(outDir, "desktop.png"), PNG);
        fs.writeFileSync(path.join(outDir, "walkthrough.webm"), Buffer.from("webm-bytes"));
        return "Verified the UI.";
      })
    });
    try {
      const session = db.createSession({ repoName: "intro-hub", title: "Manual Verify" });
      const res = await app.request(`/api/sessions/${session.id}/verify`, {
        method: "POST",
        headers: JSON_AUTH,
        body: JSON.stringify({ kind: "video" })
      });
      expect(res.status).toBe(202);

      // While the turn or collection is active, verify rejects 409 if another turn is running,
      // and once complete the job and report land cleanly.
      const job = await waitForJob(db, session.id);
      expect(job).toMatchObject({ state: "passed", kind: "video" });
      expect(job.media.map((m) => m.kind)).toEqual(["screenshot", "video"]);
      expect(fs.existsSync(path.join(reposRoot, "intro-hub", VERIFY_OUTPUT_REL))).toBe(false);

      const mediaRes = await app.request(job.media[0]!.url, { headers: AUTH });
      expect(mediaRes.status).toBe(200);
      expect(mediaRes.headers.get("content-type")).toBe("image/png");
      expect(Buffer.from(await mediaRes.arrayBuffer())).toEqual(PNG);

      for (let i = 0; i < 60 && db.getSession(session.id)!.messages.length < 3; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      const report = db.getSession(session.id)!.messages.at(-1)!;
      expect(report.role).toBe("assistant");
      expect(report.content).toContain("### Verification passed");
      expect(report.content).toContain(`![desktop.png](${job.media[0]!.url})`);
      expect(report.content).toContain(`▶ [Screen recording: walkthrough.webm](${job.media[1]!.url})`);
    } finally {
      db.close();
    }
  });

  it("collects captures from the session's own folder, and takes the commit from the manifest", async () => {
    let verifyDir = "";
    const { app, db, reposRoot, sessionVerifyDir } = setupApp({
      runtime: makeScriptedRuntime((input) => {
        verifyDir = sessionVerifyDir(input.sessionId);
        fs.mkdirSync(verifyDir, { recursive: true });
        fs.writeFileSync(path.join(verifyDir, "desktop.png"), PNG);
        fs.writeFileSync(
          path.join(verifyDir, "manifest.json"),
          JSON.stringify({ passed: true, commitSha: "1234567ABCDEF", media: [{ file: "desktop.png", kind: "screenshot" }] })
        );
        return "Verified in a worktree.";
      })
    });
    try {
      const session = db.createSession({ repoName: "intro-hub", title: "Own folder" });
      const res = await app.request(`/api/sessions/${session.id}/verify`, {
        method: "POST",
        headers: JSON_AUTH,
        body: JSON.stringify({ kind: "screenshots" })
      });
      expect(res.status).toBe(202);
      const job = await waitForJob(db, session.id);
      expect(job).toMatchObject({ state: "passed", commitSha: "1234567abcdef" });
      expect(job.media.map((m) => m.filename)).toEqual(["desktop.png"]);
      expect(fs.existsSync(verifyDir)).toBe(false);
      expect(fs.existsSync(path.join(reposRoot, "intro-hub", VERIFY_OUTPUT_REL))).toBe(false);
    } finally {
      db.close();
    }
  });

  it("doesn't take the shared repo-root folder while another session is working in the repo", async () => {
    let releaseOther!: () => void;
    const otherHeld = new Promise<void>((resolve) => {
      releaseOther = resolve;
    });
    let otherSessionId = "";
    const { app, db, reposRoot } = setupApp({
      runtime: makeScriptedRuntime(async (input) => {
        if (input.sessionId === otherSessionId) {
          // Session B, mid-capture with an older skill: writes to the shared repo root.
          const outDir = path.join(input.repoPath, VERIFY_OUTPUT_REL);
          fs.mkdirSync(outDir, { recursive: true });
          fs.writeFileSync(path.join(outDir, "b-desktop.png"), PNG);
          await otherHeld;
        }
        return "Done";
      })
    });
    try {
      const a = db.createSession({ repoName: "intro-hub", title: "A" });
      const b = db.createSession({ repoName: "intro-hub", title: "B" });
      otherSessionId = b.id;
      const send = (sessionId: string) =>
        app.request(`/api/sessions/${sessionId}/messages`, {
          method: "POST",
          headers: JSON_AUTH,
          body: JSON.stringify({ content: "work" })
        });
      expect((await send(b.id)).status).toBe(202);
      const sharedDir = path.join(reposRoot, "intro-hub", VERIFY_OUTPUT_REL);
      for (let i = 0; i < 100 && !fs.existsSync(path.join(sharedDir, "b-desktop.png")); i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }

      // A finishes a turn while B is still capturing: A must not collect (and delete) B's files.
      expect((await send(a.id)).status).toBe(202);
      for (let i = 0; i < 100 && !db.listEventsAfter(a.id).some((e) => e.type === "turn_done"); i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(db.listVerificationJobs({ sessionId: a.id })).toEqual([]);
      expect(fs.existsSync(path.join(sharedDir, "b-desktop.png"))).toBe(true);

      // Once B is alone and finishes, it collects its own captures.
      releaseOther();
      const job = await waitForJob(db, b.id);
      expect(job.media.map((m) => m.filename)).toEqual(["b-desktop.png"]);
    } finally {
      releaseOther();
      db.close();
    }
  });

  it("finishes a turn quietly when the repository disappeared during it", async () => {
    // CI: tests delete their temp folders while a turn ends; looking for captures in the repo
    // root threw RepoPathError ("reposRoot is unavailable") as an unhandled rejection.
    const { app, db, reposRoot } = setupApp({
      runtime: makeScriptedRuntime(() => {
        fs.rmSync(reposRoot, { recursive: true, force: true });
        return "Done";
      })
    });
    try {
      const session = db.createSession({ repoName: "intro-hub", title: "Gone" });
      const res = await app.request(`/api/sessions/${session.id}/messages`, {
        method: "POST",
        headers: JSON_AUTH,
        body: JSON.stringify({ content: "work" })
      });
      expect(res.status).toBe(202);
      for (let i = 0; i < 100 && !db.listEventsAfter(session.id).some((e) => e.type === "turn_done"); i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(db.listVerificationJobs({ sessionId: session.id })).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("returns 409 from POST /api/sessions/:id/verify when a turn is already active", async () => {
    let releaseTurn!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });
    const { app, db } = setupApp({
      runtime: makeScriptedRuntime(async () => {
        await gate;
        return "Done";
      })
    });
    try {
      const session = db.createSession({ repoName: "intro-hub", title: "Busy" });
      const sendRes = await app.request(`/api/sessions/${session.id}/messages`, {
        method: "POST",
        headers: JSON_AUTH,
        body: JSON.stringify({ content: "work" })
      });
      expect(sendRes.status).toBe(202);

      const verifyRes = await app.request(`/api/sessions/${session.id}/verify`, {
        method: "POST",
        headers: JSON_AUTH,
        body: JSON.stringify({ kind: "screenshots" })
      });
      expect(verifyRes.status).toBe(409);
      releaseTurn();
      await new Promise((resolve) => setTimeout(resolve, 30));
    } finally {
      releaseTurn?.();
      db.close();
    }
  });

  it("reports failures with the failing step's output", () => {
    const message = formatVerificationMessage({
      id: "j",
      sessionId: "s",
      taskId: null,
      repoName: "r",
      kind: "screenshots",
      state: "failed",
      commitSha: "abcdef1234",
      steps: [
        {
          name: "Tests",
          status: "failed",
          durationMs: 2000,
          detail: "\u001b[41m\u001b[1m FAIL \u001b[22m\u001b[49m Expected 2, got 3\u001b[39m"
        }
      ],
      error: null,
      driveStatus: null,
      driveFolderUrl: null,
      driveError: null,
      createdAt: "",
      startedAt: "",
      endedAt: "",
      media: []
    });
    expect(message).toContain("### Verification failed · `abcdef1`");
    expect(message).toContain("| Tests | **Failed** | 2.0s |");
    expect(message).toContain(" FAIL  Expected 2, got 3");
    expect(message).toContain("**Tests output**");
    expect(message).not.toContain("\u001b");
    expect(message).not.toContain("<details>");
  });

  it("installs relay-managed skills without overwriting user edits", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "relay-skills-"));
    tempDirs.push(root);
    expect(installBuiltinSkills(root)).toEqual(["verify-feature", "relay-diagnostics", "relay-memory", "learn"]);
    const verifyFile = path.join(root, "verify-feature", "SKILL.md");
    const diagFile = path.join(root, "relay-diagnostics", "SKILL.md");
    const memFile = path.join(root, "relay-memory", "SKILL.md");
    expect(fs.readFileSync(verifyFile, "utf8")).toBe(VERIFY_FEATURE_SKILL);
    expect(fs.readFileSync(diagFile, "utf8")).toBe(RELAY_DIAGNOSTICS_SKILL);
    expect(fs.readFileSync(memFile, "utf8")).toBe(RELAY_MEMORY_SKILL);
    expect(installBuiltinSkills(root)).toEqual([]);
    fs.writeFileSync(verifyFile, "---\nname: verify-feature\n---\nMy own version\n");
    fs.writeFileSync(diagFile, "---\nname: relay-diagnostics\n---\nCustom diagnostics\n");
    expect(installBuiltinSkills(root)).toEqual([]);
    expect(fs.readFileSync(verifyFile, "utf8")).toContain("My own version");
    expect(fs.readFileSync(diagFile, "utf8")).toContain("Custom diagnostics");
  });
});

describe("Google Drive publisher & diagnostics", () => {
  it("streams uploads to system-relay-agent/agent-media/<day> <subject> with transient retry & Drive health check", async () => {
    const previous = { ...process.env };
    process.env.GOOGLE_DRIVE_CLIENT_ID = "cid";
    process.env.GOOGLE_DRIVE_CLIENT_SECRET = "secret";
    process.env.GOOGLE_DRIVE_REFRESH_TOKEN = "1//refresh";
    delete process.env.GOOGLE_DRIVE_FOLDER_ID;

    const requests: Array<{ url: string; method: string; body: string; isStream?: boolean }> = [];
    let folderSeq = 0;
    let putAttempts = 0;
    const driveFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const isStream = init?.body instanceof ReadableStream;
      const body = await readFetchBody(init?.body);
      requests.push({ url, method, body, isStream });
      const json = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
        new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json", ...headers } });

      if (url === "https://oauth2.googleapis.com/token") return json({ access_token: "ya29.token", expires_in: 3600 });
      if (url.startsWith("https://www.googleapis.com/drive/v3/files?q=")) return json({ files: [] });
      if (url.startsWith("https://www.googleapis.com/drive/v3/files?fields")) {
        folderSeq += 1;
        return json({ id: `folder-${folderSeq}`, webViewLink: `https://drive.google.com/drive/folders/folder-${folderSeq}` });
      }
      if (url.startsWith("https://www.googleapis.com/drive/v3/files/folder-")) {
        return json({ id: "folder-2", name: "agent-media", webViewLink: "https://drive.google.com/drive/folders/folder-2", trashed: false });
      }
      if (url.startsWith("https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable")) {
        return new Response(null, { status: 200, headers: { location: "https://upload.example/session-1" } });
      }
      if (url === "https://upload.example/session-1") {
        putAttempts += 1;
        if (putAttempts === 1) {
          return new Response("temporary outage", { status: 503 });
        }
        return json({ id: "file-1", webViewLink: "https://drive.google.com/file/d/file-1/view" });
      }
      return new Response("unexpected", { status: 500 });
    }) as typeof fetch;

    const { app, db } = setupApp({
      runtime: makeScriptedRuntime((input) => {
        const outDir = path.join(input.repoPath, VERIFY_OUTPUT_REL);
        fs.mkdirSync(outDir, { recursive: true });
        fs.writeFileSync(path.join(outDir, "1-home-desktop.png"), PNG);
        return "done";
      }),
      driveFetch
    });

    try {
      const session = db.createSession({ repoName: "intro-hub", title: "Landing page" });
      await app.request(`/api/sessions/${session.id}/verify`, { method: "POST", headers: JSON_AUTH, body: "{}" });
      const job = await waitForJob(db, session.id);

      for (let i = 0; i < 60 && !db.getVerificationJob(job.id)?.driveStatus; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }

      const updated = db.getVerificationJob(job.id)!;
      expect(updated.driveStatus).toBe("uploaded");
      expect(updated.driveFolderUrl).toBe("https://drive.google.com/drive/folders/folder-3");
      expect(updated.media[0]!.driveUrl).toBe("https://drive.google.com/file/d/file-1/view");
      expect(putAttempts).toBe(2);

      const putReq = requests.find((r) => r.url === "https://upload.example/session-1")!;
      expect(putReq.isStream).toBe(true);

      const statusRes = await app.request("/api/verification/drive/status", { headers: AUTH });
      expect(statusRes.status).toBe(200);
      expect(await statusRes.json()).toMatchObject({ configured: true, ok: true });

      const testRes = await app.request("/api/verification/drive/test", { method: "POST", headers: AUTH });
      expect(testRes.status).toBe(200);
      expect(await testRes.json()).toMatchObject({
        configured: true,
        ok: true,
        folderName: "agent-media",
        folderUrl: "https://drive.google.com/drive/folders/folder-2"
      });
    } finally {
      process.env = previous;
      db.close();
    }
  });

  it("explains invalid_grant, drive.file GOOGLE_DRIVE_FOLDER_ID 404, and self-heals trashed auto-managed root folder", async () => {
    const db = createDatabase(":memory:");
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "relay-drive-errs-"));
    tempDirs.push(tmp);
    const localFile = path.join(tmp, "shot.png");
    fs.writeFileSync(localFile, PNG);

    try {
      const invalidGrantClient = createDriveClient(
        { clientId: "cid", clientSecret: "sec", refreshToken: "old", folderId: null },
        db,
        (async () =>
          new Response(JSON.stringify({ error: "invalid_grant", error_description: "Token has been expired or revoked." }), {
            status: 400
          })) as typeof fetch,
        { retryDelaysMs: [0] }
      );
      const grantHealth = await invalidGrantClient.healthCheck();
      expect(grantHealth.ok).toBe(false);
      expect(grantHealth.error).toContain("Testing mode");
      expect(grantHealth.error).toContain("setup-relay-env.sh");

      const badFolderClient = createDriveClient(
        { clientId: "cid", clientSecret: "sec", refreshToken: "rt", folderId: "manual-folder-123" },
        db,
        (async (input: RequestInfo | URL) => {
          const url = String(input);
          if (url === "https://oauth2.googleapis.com/token") {
            return new Response(JSON.stringify({ access_token: "ya29", expires_in: 3600 }), { status: 200 });
          }
          return new Response(JSON.stringify({ error: { code: 404, message: "File not found" } }), { status: 404 });
        }) as typeof fetch,
        { retryDelaysMs: [0] }
      );
      const folderHealth = await badFolderClient.healthCheck();
      expect(folderHealth.ok).toBe(false);
      expect(folderHealth.error).toContain("drive.file scope");
      expect(folderHealth.error).toContain("GOOGLE_DRIVE_FOLDER_ID");

      // Self-healing trashed root folder when folderId is auto-managed.
      db.setRelaySetting("drive_media_folder_id", "stale-trashed-id");
      let createdSeq = 0;
      const healingClient = createDriveClient(
        { clientId: "cid", clientSecret: "sec", refreshToken: "rt", folderId: null },
        db,
        (async (input: RequestInfo | URL) => {
          const url = String(input);
          if (url === "https://oauth2.googleapis.com/token") {
            return new Response(JSON.stringify({ access_token: "ya29", expires_in: 3600 }), { status: 200 });
          }
          if (url.includes("files/stale-trashed-id")) {
            return new Response(JSON.stringify({ id: "stale-trashed-id", name: "agent-media", trashed: true }), { status: 200 });
          }
          if (url.startsWith("https://www.googleapis.com/drive/v3/files?q=")) {
            return new Response(JSON.stringify({ files: [] }), { status: 200 });
          }
          if (url.startsWith("https://www.googleapis.com/drive/v3/files?fields")) {
            createdSeq += 1;
            const id = createdSeq === 1 ? "new-top" : "new-media";
            return new Response(JSON.stringify({ id, webViewLink: `https://drive.google.com/drive/folders/${id}` }), { status: 200 });
          }
          if (url.includes("files/new-media")) {
            return new Response(
              JSON.stringify({ id: "new-media", name: "agent-media", webViewLink: "https://drive.google.com/drive/folders/new-media", trashed: false }),
              { status: 200 }
            );
          }
          return new Response("unexpected", { status: 500 });
        }) as typeof fetch,
        { retryDelaysMs: [0] }
      );
      const healed = await healingClient.healthCheck();
      expect(healed).toMatchObject({ ok: true, folderId: "new-media" });
      expect(db.getRelaySetting("drive_media_folder_id")).toBe("new-media");
    } finally {
      db.close();
    }
  });

  it("retries failed Drive uploads idempotently via POST /api/verification/jobs/:id/retry-drive", async () => {
    const previous = { ...process.env };
    process.env.GOOGLE_DRIVE_CLIENT_ID = "cid";
    process.env.GOOGLE_DRIVE_CLIENT_SECRET = "secret";
    process.env.GOOGLE_DRIVE_REFRESH_TOKEN = "1//refresh";
    delete process.env.GOOGLE_DRIVE_FOLDER_ID;

    let failDrive = true;
    const uploadedNames: string[] = [];
    const driveFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = await readFetchBody(init?.body);
      if (failDrive) {
        return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
      }
      if (url === "https://oauth2.googleapis.com/token") {
        return new Response(JSON.stringify({ access_token: "ya29", expires_in: 3600 }), { status: 200 });
      }
      if (url.startsWith("https://www.googleapis.com/drive/v3/files?q=")) {
        return new Response(JSON.stringify({ files: [] }), { status: 200 });
      }
      if (url.startsWith("https://www.googleapis.com/drive/v3/files?fields")) {
        return new Response(JSON.stringify({ id: "f1", webViewLink: "https://drive.google.com/drive/folders/f1" }), { status: 200 });
      }
      if (url.startsWith("https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable")) {
        uploadedNames.push((JSON.parse(body) as { name: string }).name);
        return new Response(null, { status: 200, headers: { location: "https://upload.example/retry" } });
      }
      if (url === "https://upload.example/retry") {
        return new Response(JSON.stringify({ id: "file-retry", webViewLink: "https://drive.google.com/file/d/file-retry/view" }), { status: 200 });
      }
      return new Response("unexpected", { status: 500 });
    }) as typeof fetch;

    const { app, db } = setupApp({
      runtime: makeScriptedRuntime((input) => {
        const outDir = path.join(input.repoPath, VERIFY_OUTPUT_REL);
        fs.mkdirSync(outDir, { recursive: true });
        fs.writeFileSync(path.join(outDir, "shot.png"), PNG);
        return "verified";
      }),
      driveFetch
    });

    try {
      const session = db.createSession({ repoName: "intro-hub", title: "Retry job" });
      await app.request(`/api/sessions/${session.id}/verify`, { method: "POST", headers: JSON_AUTH, body: "{}" });
      const job = await waitForJob(db, session.id);
      for (let i = 0; i < 60 && !db.getVerificationJob(job.id)?.driveStatus; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(db.getVerificationJob(job.id)).toMatchObject({ state: "passed", driveStatus: "failed" });

      failDrive = false;
      const retryRes = await app.request(`/api/verification/jobs/${job.id}/retry-drive`, {
        method: "POST",
        headers: AUTH
      });
      expect(retryRes.status).toBe(200);
      const retried = (await retryRes.json()) as VerificationJobRecord;
      expect(retried.driveStatus).toBe("uploaded");
      expect(retried.driveError).toBeNull();
      expect(retried.media[0]!.driveUrl).toBe("https://drive.google.com/file/d/file-retry/view");

      // Second retry does not re-upload already uploaded files.
      await app.request(`/api/verification/jobs/${job.id}/retry-drive`, { method: "POST", headers: AUTH });
      expect(uploadedNames).toHaveLength(1);
    } finally {
      process.env = previous;
      db.close();
    }
  });
});

describe("task verification end to end", () => {
  it("nudges once when the agent forgot .relay/verify-output/, awaits Drive upload, and stays done even if Drive fails", async () => {
    const previous = { ...process.env };
    process.env.GOOGLE_DRIVE_CLIENT_ID = "cid";
    process.env.GOOGLE_DRIVE_CLIENT_SECRET = "secret";
    process.env.GOOGLE_DRIVE_REFRESH_TOKEN = "1//refresh";

    const prompts: string[] = [];
    const { app, db } = setupApp({
      runtime: makeScriptedRuntime((input, turnNumber) => {
        prompts.push(input.prompt);
        if (turnNumber === 1) {
          // First turn forgets to save captures.
          return "RESULT: done — built the feature";
        }
        // Automatic 1-shot nudge turn writes the capture.
        const outDir = path.join(input.repoPath, VERIFY_OUTPUT_REL);
        fs.mkdirSync(outDir, { recursive: true });
        fs.writeFileSync(path.join(outDir, "1-home.png"), PNG);
        return "Saved verification screenshot.";
      }),
      driveFetch: (async () => new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 })) as typeof fetch
    });

    try {
      const created = await app.request("/api/tasks", {
        method: "POST",
        headers: JSON_AUTH,
        body: JSON.stringify({
          fields: {
            title: "Landing page",
            agent: null,
            model: null,
            repo: "intro-hub",
            branch: null,
            context: [],
            labels: [],
            verify: "screenshots",
            autonomy: "ask"
          },
          body: "## Goal\nBuild it.\n"
        })
      });
      const { task } = (await created.json()) as { task: { id: string } };
      await app.request(`/api/tasks/${task.id}`, {
        method: "PATCH",
        headers: JSON_AUTH,
        body: JSON.stringify({ autoRun: true })
      });

      for (let i = 0; i < 300 && !["done", "failed"].includes(db.getTask(task.id)!.state); i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }

      // Task prompt asked for verification; 1 nudge ran; Drive failure did NOT fail the task.
      expect(prompts).toHaveLength(2);
      expect(prompts[0]).toContain("Verification is enabled (`screenshots`)");
      expect(prompts[1]).toContain("/workspace/outputs/.verify/");
      expect(db.getTask(task.id)!.state).toBe("done");

      const detail = (await (await app.request(`/api/tasks/${task.id}`, { headers: AUTH })).json()) as {
        verifications: VerificationJobRecord[];
        runs: Array<{ summary: string | null }>;
      };
      expect(detail.verifications[0]).toMatchObject({
        state: "passed",
        taskId: task.id,
        driveStatus: "failed"
      });
      expect(detail.verifications[0]!.driveError).toContain("invalid_grant");
      expect(detail.verifications[0]!.media[0]!.kind).toBe("screenshot");
      expect(detail.runs[0]!.summary).toContain("verified");
    } finally {
      process.env = previous;
      db.close();
    }
  });
});

describe("verification media pruning & Drive streaming (Plan 30)", () => {
  it("prunes Drive-backed local files after 1 day while keeping local-only files for 14 days", () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "relay-prune-"));
    tempDirs.push(base);
    const db = createDatabase(path.join(base, "relay.db"));
    const mediaRoot = path.join(base, "verification_media");
    try {
      const session = db.createSession({ repoName: "intro-hub", title: "Prune test" });
      const jobDrive = db.createVerificationJob({ sessionId: session.id, taskId: null, repoName: "intro-hub", kind: "video" });
      const jobLocal = db.createVerificationJob({ sessionId: session.id, taskId: null, repoName: "intro-hub", kind: "screenshots" });

      const driveFile = path.join(mediaRoot, jobDrive.id, "walkthrough.webm");
      const localFile = path.join(mediaRoot, jobLocal.id, "shot.png");
      fs.mkdirSync(path.dirname(driveFile), { recursive: true });
      fs.mkdirSync(path.dirname(localFile), { recursive: true });
      fs.writeFileSync(driveFile, Buffer.from("webm-bytes"));
      fs.writeFileSync(localFile, PNG);

      const mDrive = db.addVerificationMedia({
        jobId: jobDrive.id,
        sessionId: session.id,
        taskId: null,
        commitSha: "abc1234",
        kind: "video",
        filename: "walkthrough.webm",
        localPath: driveFile,
        sizeBytes: 10
      });
      db.setVerificationMediaDrive(mDrive.id, "drive-id-1", "https://drive.google.com/file/d/drive-id-1/view");

      const mLocal = db.addVerificationMedia({
        jobId: jobLocal.id,
        sessionId: session.id,
        taskId: null,
        commitSha: "abc1234",
        kind: "screenshot",
        filename: "shot.png",
        localPath: localFile,
        sizeBytes: PNG.length
      });

      const orphanDir = path.join(mediaRoot, "orphan-old");
      fs.mkdirSync(orphanDir, { recursive: true });
      const sixteenDaysAgo = new Date(Date.now() - 16 * 86_400_000);
      fs.utimesSync(orphanDir, sixteenDaysAgo, sixteenDaysAgo);

      // 25 hours later: Drive-backed file is deleted locally (and its empty dir removed),
      // while local-only file stays and orphan > 14d is swept.
      const res1 = pruneVerificationMedia(db, mediaRoot, {
        driveRetentionDays: 1,
        localRetentionDays: 14,
        nowMs: Date.now() + 25 * 3600_000
      });
      expect(res1.deletedFiles).toBe(1);
      expect(fs.existsSync(driveFile)).toBe(false);
      expect(fs.existsSync(path.dirname(driveFile))).toBe(false);
      expect(fs.existsSync(localFile)).toBe(true);
      expect(fs.existsSync(orphanDir)).toBe(false);

      // SQLite row for Drive-backed media is preserved so Drive streaming still works.
      expect(db.getVerificationMedia(mDrive.id)).toMatchObject({
        id: mDrive.id,
        driveFileId: "drive-id-1",
        driveUrl: "https://drive.google.com/file/d/drive-id-1/view"
      });

      // 15 days later: local-only file is also pruned.
      const res2 = pruneVerificationMedia(db, mediaRoot, {
        driveRetentionDays: 1,
        localRetentionDays: 14,
        nowMs: Date.now() + 15 * 86_400_000
      });
      expect(res2.deletedFiles).toBe(1);
      expect(fs.existsSync(localFile)).toBe(false);
      expect(db.getVerificationMedia(mLocal.id)).not.toBeNull();
    } finally {
      db.close();
    }
  });

  it("streams Range requests locally and falls back to Google Drive when local file is pruned", async () => {
    const previous = { ...process.env };
    process.env.GOOGLE_DRIVE_CLIENT_ID = "cid";
    process.env.GOOGLE_DRIVE_CLIENT_SECRET = "secret";
    process.env.GOOGLE_DRIVE_REFRESH_TOKEN = "1//refresh";

    const driveRequests: Array<{ url: string; range: string | null; auth: string | null }> = [];
    let tokenCalls = 0;
    let force401Once = true;
    const drivePayload = Buffer.from("0123456789abcdef");

    const driveFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      if (url === "https://oauth2.googleapis.com/token") {
        tokenCalls += 1;
        return new Response(JSON.stringify({ access_token: `tok-${tokenCalls}`, expires_in: 3600 }), { status: 200 });
      }
      if (url.includes("/files/drive-vid-1?alt=media")) {
        driveRequests.push({ url, range: headers.get("range"), auth: headers.get("authorization") });
        if (force401Once) {
          force401Once = false;
          return new Response("unauthorized", { status: 401 });
        }
        return new Response(drivePayload.subarray(0, 8), {
          status: 206,
          headers: {
            "Content-Type": "video/webm",
            "Content-Length": "8",
            "Content-Range": "bytes 0-7/16",
            "Accept-Ranges": "bytes"
          }
        });
      }
      if (url.includes("/files/drive-gone?alt=media")) {
        return new Response("not found", { status: 404 });
      }
      return new Response("unexpected", { status: 500 });
    }) as typeof fetch;

    const { app, db, base } = setupApp({ driveFetch });
    const mediaRoot = path.join(base, "verification_media");
    try {
      const session = db.createSession({ repoName: "intro-hub", title: "Stream test" });
      const job = db.createVerificationJob({ sessionId: session.id, taskId: null, repoName: "intro-hub", kind: "video" });
      const localPath = path.join(mediaRoot, job.id, "clip.webm");
      fs.mkdirSync(path.dirname(localPath), { recursive: true });
      fs.writeFileSync(localPath, drivePayload);

      const media = db.addVerificationMedia({
        jobId: job.id,
        sessionId: session.id,
        taskId: null,
        commitSha: "abc1234",
        kind: "video",
        filename: "clip.webm",
        localPath,
        sizeBytes: drivePayload.length
      });
      db.setVerificationMediaDrive(media.id, "drive-vid-1", "https://drive.google.com/file/d/drive-vid-1/view");

      // 1. Local Range request serves 206 Partial Content from disk.
      const localRangeRes = await app.request(media.url, {
        headers: { ...AUTH, Range: "bytes=0-3" }
      });
      expect(localRangeRes.status).toBe(206);
      expect(localRangeRes.headers.get("content-range")).toBe("bytes 0-3/16");
      expect(Buffer.from(await localRangeRes.arrayBuffer()).toString()).toBe("0123");

      // 2. Delete local copy (simulating 1-day prune) -> streams from Drive with Range + 401 refresh.
      fs.unlinkSync(localPath);
      const driveRangeRes = await app.request(media.url, {
        headers: { ...AUTH, Range: "bytes=0-7" }
      });
      expect(driveRangeRes.status).toBe(206);
      expect(driveRangeRes.headers.get("content-type")).toBe("video/webm");
      expect(driveRangeRes.headers.get("content-range")).toBe("bytes 0-7/16");
      expect(Buffer.from(await driveRangeRes.arrayBuffer()).toString()).toBe("01234567");
      expect(driveRequests).toHaveLength(2);
      expect(driveRequests[1]!.range).toBe("bytes=0-7");
      expect(driveRequests[1]!.auth).toBe("Bearer tok-2");

      // 3. Drive returns 404 -> relay returns 410 Gone.
      db.setVerificationMediaDrive(media.id, "drive-gone", "https://drive.google.com/file/d/drive-gone/view");
      const goneRes = await app.request(media.url, { headers: AUTH });
      expect(goneRes.status).toBe(410);
    } finally {
      process.env = previous;
      db.close();
    }
  });
});
