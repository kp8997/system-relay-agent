import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { VerificationJobRecord } from "../../shared/chat.js";
import { createRelayApp } from "../app.js";
import {
  installBuiltinSkills,
  RELAY_DIAGNOSTICS_SKILL,
  VERIFY_FEATURE_SKILL
} from "../builtinSkills.js";
import type { ServerConfig } from "../config.js";
import { createDatabase } from "../db.js";
import { createSessionEventBus } from "../eventBus.js";
import { formatVerificationMessage, resolveVerifyEnv, type ContainerSpec } from "../verification.js";

const AUTH = { "Tailscale-User-Login": "owner@example.com" };
const JSON_AUTH = { ...AUTH, "Content-Type": "application/json" };
const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");

/** Stands in for `docker run … relay-verify`: writes a report and media into --out. */
function fakeVerifyContainer(passed = true) {
  const calls: ContainerSpec[] = [];
  const run = async (spec: ContainerSpec) => {
    calls.push(spec);
    const workdirIndex = spec.args.indexOf("-v");
    const hostRepo = spec.args[workdirIndex + 1]!.split(":")[0]!;
    const outRel = spec.args[spec.args.indexOf("--out") + 1]!;
    const out = path.join(hostRepo, outRel);
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, "1-home-desktop.png"), PNG);
    const video = spec.args.includes("video");
    if (video) {
      fs.writeFileSync(path.join(out, "2-video.webm"), Buffer.from("webm"));
    }
    fs.writeFileSync(
      path.join(out, "report.json"),
      JSON.stringify({
        passed,
        steps: [
          { name: "Typecheck", status: "passed", durationMs: 1200, detail: "" },
          { name: "Tests", status: passed ? "passed" : "failed", durationMs: 3400, detail: passed ? "" : "1 failing test" }
        ],
        media: [
          { file: "1-home-desktop.png", kind: "screenshot" },
          ...(video ? [{ file: "2-video.webm", kind: "video" }] : [])
        ]
      })
    );
    return { code: passed ? 0 : 1, output: "" };
  };
  return { calls, run };
}

function setup(runner: ReturnType<typeof fakeVerifyContainer>) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "relay-verify-"));
  tempDirs.push(base);
  const reposRoot = path.join(base, "repos");
  fs.mkdirSync(path.join(reposRoot, "intro-hub", ".git", "info"), { recursive: true });
  fs.mkdirSync(path.join(base, "context"), { recursive: true });
  const config: ServerConfig = {
    host: "127.0.0.1",
    port: 8787,
    dbPath: ":memory:",
    reposRoot,
    auth: { allowedTailscaleUser: "owner@example.com", isProduction: false, devAuthBypass: false, devAuthUser: "dev@local.tailnet" },
    runtimeMode: "fake-acp",
    sandbox: {
      dockerBin: "docker",
      image: "system-relay-sandbox:latest",
      network: "system-relay-internal",
      proxyUrl: "http://relay-proxy:3128",
      verifyProxyUrl: "http://relay-proxy:3129",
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
  const app = createRelayApp({ config, db, eventBus: createSessionEventBus(), verificationContainerRunner: runner.run });
  return { app, db, reposRoot };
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

describe("verification jobs", () => {
  it("runs in a hardened low-priority container on the verification proxy, collects media and reports to the session", async () => {
    const container = fakeVerifyContainer(true);
    const { app, db, reposRoot } = setup(container);
    try {
      const session = db.createSession({ repoName: "intro-hub", title: "Landing" });
      db.addMessage({ sessionId: session.id, role: "user", content: "build it" });
      const started = await app.request(`/api/sessions/${session.id}/verify`, {
        method: "POST",
        headers: JSON_AUTH,
        body: JSON.stringify({ kind: "video" })
      });
      expect(started.status).toBe(202);

      const job = await waitForJob(db, session.id);
      expect(job).toMatchObject({ state: "passed", kind: "video" });
      expect(job.media.map((m) => m.kind)).toEqual(["screenshot", "video"]);

      const args = container.calls[0]!.args;
      expect(args).toEqual(
        expect.arrayContaining([
          "--label",
          "system-relay.verification=1",
          "--label",
          `system-relay.verification-job=${job.id}`,
          "--read-only",
          "--cap-drop=ALL",
          "--cpus",
          "1",
          "--cpu-shares",
          "128"
        ])
      );
      // Test suites run scripts they write to the temp folder: /tmp must be executable.
      expect(args[args.indexOf("--tmpfs") + 1]).toBe("/tmp:rw,exec,nosuid,size=1g");
      expect(args).toContain("HTTPS_PROXY=http://relay-proxy:3129");
      expect(args.slice(-5)).toEqual(["relay-verify", "--mode", "video", "--out", `.relay/verify/out-${job.id}`]);

      // Output in the repo is cleaned up and ignored by git.
      expect(fs.existsSync(path.join(reposRoot, "intro-hub", ".relay", "verify", `out-${job.id}`))).toBe(false);
      const exclude = fs.readFileSync(path.join(reposRoot, "intro-hub", ".git", "info", "exclude"), "utf8");
      expect(exclude).toContain(".relay/verify/out-*/");
      expect(exclude).toContain(".relay/verify/node_modules");

      const media = await app.request(job.media[0]!.url, { headers: AUTH });
      expect(media.headers.get("content-type")).toBe("image/png");
      expect(Buffer.from(await media.arrayBuffer())).toEqual(PNG);

      for (let i = 0; i < 50 && db.getSession(session.id)!.messages.length < 2; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      const report = db.getSession(session.id)!.messages.at(-1)!;
      expect(report.role).toBe("assistant");
      expect(report.content).toContain("### Verification passed");
      expect(report.content).toContain(`![1-home-desktop.png](${job.media[0]!.url})`);
      expect(report.content).toContain("▶ [Screen recording");
    } finally {
      db.close();
    }
  });

  it("retains up to 8,000 trailing chars of crash output when no report.json is written", async () => {
    const earlyPrefix = "EARLY_PREFIX_DROPPED:";
    const midMarker = "MID_MARKER_KEPT:";
    const endMarker = ":END_MARKER_KEPT";
    const fullOutput = `${earlyPrefix}${"a".repeat(6000)}${midMarker}${"b".repeat(5900)}${endMarker}`;
    expect(fullOutput.length).toBeGreaterThan(11_900);
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "relay-verify-crash-"));
    tempDirs.push(base);
    const reposRoot = path.join(base, "repos");
    fs.mkdirSync(path.join(reposRoot, "intro-hub", ".git", "info"), { recursive: true });
    const db = createDatabase(":memory:");
    try {
      const app = createRelayApp({
        config: {
          host: "127.0.0.1",
          port: 8787,
          dbPath: ":memory:",
          reposRoot,
          auth: { allowedTailscaleUser: "owner@example.com", isProduction: false, devAuthBypass: false, devAuthUser: "dev@local.tailnet" },
          runtimeMode: "fake-acp"
        },
        db,
        eventBus: createSessionEventBus(),
        verificationContainerRunner: async () => ({ code: 137, output: fullOutput })
      });
      const session = db.createSession({ repoName: "intro-hub", title: "Crash test" });
      db.addMessage({ sessionId: session.id, role: "user", content: "verify" });
      const res = await app.request(`/api/sessions/${session.id}/verify`, {
        method: "POST",
        headers: JSON_AUTH,
        body: "{}"
      });
      expect(res.status).toBe(202);
      const job = await waitForJob(db, session.id);
      expect(job.state).toBe("error");
      expect(job.error).toContain("Verification didn't produce a report (exit 137):");
      expect(job.error).toContain(midMarker);
      expect(job.error).toContain(endMarker);
      expect(job.error).not.toContain(earlyPrefix);
      const tailPayload = job.error!.slice(job.error!.indexOf(": ") + 2);
      expect(tailPayload.length).toBe(8_000);
    } finally {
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
      steps: [{ name: "Tests", status: "failed", durationMs: 2000, detail: "\u001b[41m\u001b[1m FAIL \u001b[22m\u001b[49m Expected 2, got 3\u001b[39m" }],
      error: null,
      createdAt: "",
      startedAt: "",
      endedAt: "",
      media: []
    });
    expect(message).toContain("### Verification failed · `abcdef1`");
    expect(message).toContain("| Tests | **Failed** | 2.0s |");
    expect(message).toContain(" FAIL  Expected 2, got 3");
    expect(message).toContain("**Tests output**");
    // Readable in the chat: no terminal colour codes, no raw HTML.
    expect(message).not.toContain("\u001b");
    expect(message).not.toContain("<details>");
  });

  it("only passes VERIFY_* test logins named by the repo", () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "relay-verify-env-"));
    tempDirs.push(repo);
    fs.mkdirSync(path.join(repo, ".relay"));
    fs.writeFileSync(path.join(repo, ".relay", "verify.json"), JSON.stringify({ env: ["VERIFY_USER", "GITHUB_PAT", "VERIFY_MISSING"] }));
    expect(resolveVerifyEnv(repo, { VERIFY_USER: "demo", GITHUB_PAT: "ghp_secret" })).toEqual({ VERIFY_USER: "demo" });
  });

  it("installs relay-managed skills without overwriting user edits", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "relay-skills-"));
    tempDirs.push(root);
    expect(installBuiltinSkills(root)).toEqual(["verify-feature", "relay-diagnostics"]);
    const verifyFile = path.join(root, "verify-feature", "SKILL.md");
    const diagFile = path.join(root, "relay-diagnostics", "SKILL.md");
    expect(fs.readFileSync(verifyFile, "utf8")).toBe(VERIFY_FEATURE_SKILL);
    expect(fs.readFileSync(diagFile, "utf8")).toBe(RELAY_DIAGNOSTICS_SKILL);
    expect(installBuiltinSkills(root)).toEqual([]);
    fs.writeFileSync(verifyFile, "---\nname: verify-feature\n---\nMy own version\n");
    fs.writeFileSync(diagFile, "---\nname: relay-diagnostics\n---\nCustom diagnostics\n");
    expect(installBuiltinSkills(root)).toEqual([]);
    expect(fs.readFileSync(verifyFile, "utf8")).toContain("My own version");
    expect(fs.readFileSync(diagFile, "utf8")).toContain("Custom diagnostics");
  });
});

describe("Google Drive upload", () => {
  it("uploads media into system-relay-agent/agent-media/<day> <subject> with traceable names", async () => {
    const previous = { ...process.env };
    process.env.GOOGLE_DRIVE_CLIENT_ID = "cid";
    process.env.GOOGLE_DRIVE_CLIENT_SECRET = "secret";
    process.env.GOOGLE_DRIVE_REFRESH_TOKEN = "1//refresh";
    delete process.env.GOOGLE_DRIVE_FOLDER_ID;
    const requests: Array<{ url: string; method: string; body?: string }> = [];
    let folderSeq = 0;
    const driveFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? init.body : init?.body instanceof URLSearchParams ? init.body.toString() : undefined;
      requests.push({ url, method, body });
      const json = (data: unknown, headers: Record<string, string> = {}) =>
        new Response(JSON.stringify(data), { status: 200, headers: { "Content-Type": "application/json", ...headers } });
      if (url === "https://oauth2.googleapis.com/token") return json({ access_token: "ya29.token", expires_in: 3600 });
      if (url.startsWith("https://www.googleapis.com/drive/v3/files?q=")) return json({ files: [] });
      if (url.startsWith("https://www.googleapis.com/drive/v3/files?fields")) {
        folderSeq += 1;
        return json({ id: `folder-${folderSeq}`, webViewLink: `https://drive.google.com/drive/folders/folder-${folderSeq}` });
      }
      if (url.startsWith("https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable")) {
        return new Response(null, { status: 200, headers: { location: "https://upload.example/session-1" } });
      }
      if (url === "https://upload.example/session-1") return json({ id: "file-1", webViewLink: "https://drive.google.com/file/d/file-1/view" });
      return new Response("unexpected", { status: 500 });
    }) as typeof fetch;

    const container = fakeVerifyContainer(true);
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "relay-drive-"));
    tempDirs.push(base);
    const reposRoot = path.join(base, "repos");
    fs.mkdirSync(path.join(reposRoot, "intro-hub", ".git", "info"), { recursive: true });
    const db = createDatabase(":memory:");
    try {
      const app = createRelayApp({
        config: {
          host: "127.0.0.1",
          port: 8787,
          dbPath: ":memory:",
          reposRoot,
          auth: { allowedTailscaleUser: "owner@example.com", isProduction: false, devAuthBypass: false, devAuthUser: "dev@local.tailnet" },
          runtimeMode: "fake-acp"
        },
        db,
        eventBus: createSessionEventBus(),
        verificationContainerRunner: container.run,
        driveFetch
      });
      const session = db.createSession({ repoName: "intro-hub", title: "Landing page" });
      db.addMessage({ sessionId: session.id, role: "user", content: "go" });
      await app.request(`/api/sessions/${session.id}/verify`, { method: "POST", headers: JSON_AUTH, body: "{}" });
      await waitForJob(db, session.id);
      for (let i = 0; i < 100 && db.getSession(session.id)!.messages.length < 2; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }

      const folders = requests.filter((r) => r.url.startsWith("https://www.googleapis.com/drive/v3/files?fields")).map((r) => JSON.parse(r.body!).name);
      expect(folders[0]).toBe("system-relay-agent");
      expect(folders[1]).toBe("agent-media");
      expect(folders[2]).toMatch(/^\d{4}-\d{2}-\d{2} Landing page$/);
      const start = requests.find((r) => r.url.includes("uploadType=resumable"))!;
      const meta = JSON.parse(start.body!);
      expect(meta.name).toMatch(/^landing-page__nocommit__1-home-desktop\.png$/);
      expect(meta.appProperties).toMatchObject({ relaySessionId: session.id });

      const job = db.listVerificationJobs({ sessionId: session.id })[0]!;
      expect(job.media[0]!.driveUrl).toBe("https://drive.google.com/file/d/file-1/view");
      const report = db.getSession(session.id)!.messages.at(-1)!.content;
      expect(report).toContain("Saved to [Google Drive](https://drive.google.com/drive/folders/folder-3)");
      // The Drive secrets never reach the verification container: only VERIFY_* names are forwarded.
      const forwarded = container.calls[0]!.args.filter((_arg, i, all) => all[i - 1] === "-e");
      expect(forwarded.some((name) => name.startsWith("GOOGLE_DRIVE"))).toBe(false);
      expect(JSON.stringify(container.calls[0]!.args)).not.toContain("1//refresh");
    } finally {
      process.env = previous;
      db.close();
    }
  });
});

describe("task verification end to end", () => {
  it("a task with verify set is done only after verification, and its media is on the task", async () => {
    const container = fakeVerifyContainer(true);
    const { app, db } = setup(container);
    try {
      const created = await app.request("/api/tasks", {
        method: "POST",
        headers: JSON_AUTH,
        body: JSON.stringify({
          fields: { title: "Landing page", agent: null, model: null, repo: "intro-hub", branch: null, context: [], labels: [], verify: "screenshots", autonomy: "ask" },
          body: "## Goal\nBuild it.\n"
        })
      });
      const { task } = (await created.json()) as { task: { id: string } };
      await app.request(`/api/tasks/${task.id}`, { method: "PATCH", headers: JSON_AUTH, body: JSON.stringify({ autoRun: true }) });
      for (let i = 0; i < 300 && !["done", "failed"].includes(db.getTask(task.id)!.state); i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(db.getTask(task.id)!.state).toBe("done");
      expect(container.calls).toHaveLength(1);
      const detail = (await (await app.request(`/api/tasks/${task.id}`, { headers: AUTH })).json()) as {
        verifications: VerificationJobRecord[];
        runs: Array<{ summary: string | null }>;
      };
      expect(detail.verifications[0]).toMatchObject({ state: "passed", taskId: task.id });
      expect(detail.verifications[0]!.media[0]!.kind).toBe("screenshot");
      expect(detail.runs[0]!.summary).toContain("verified");
    } finally {
      db.close();
    }
  });
});
