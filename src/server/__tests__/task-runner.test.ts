import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { GetTaskResponse, ListSessionsResponse, TaskFields, TaskRecord } from "../../shared/chat.js";
import { createRelayApp } from "../app.js";
import type { ServerConfig } from "../config.js";
import { createDatabase, type RelayDatabase } from "../db.js";
import { createSessionEventBus } from "../eventBus.js";
import {
  buildTaskPrompt,
  createTaskRunner,
  parseTaskResult,
  type TurnOutcome
} from "../taskRunner.js";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

const FIELDS: TaskFields = {
  title: "Landing page",
  agent: null,
  model: null,
  repo: "alpha",
  branch: null,
  context: [],
  labels: [],
  verify: "none",
  autonomy: "ask"
};

function addTask(db: RelayDatabase, name: string, repo: string | null): TaskRecord {
  const task = db.upsertTaskFromFile(`tasks/${name}.md`, { ...FIELDS, title: name, repo });
  return db.setTaskAutoRun(task.id, true)!;
}

/** Fake turns the test resolves by hand. */
function fakeTurns() {
  const pending = new Map<string, (outcome: TurnOutcome) => void>();
  const started: string[] = [];
  return {
    started,
    pending,
    start: async (task: TaskRecord) => {
      started.push(task.title);
      let resolve!: (outcome: TurnOutcome) => void;
      const outcome = new Promise<TurnOutcome>((r) => (resolve = r));
      pending.set(task.title, resolve);
      return { sessionId: `s-${task.title}`, outcome };
    }
  };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("task result parsing and prompt", () => {
  it("reads the last RESULT line", () => {
    expect(parseTaskResult("work...\nRESULT: done — Built the page")).toEqual({ status: "done", summary: "Built the page" });
    expect(parseTaskResult("RESULT: done — a\nRESULT: failed — tests broke")).toEqual({ status: "failed", summary: "tests broke" });
    expect(parseTaskResult("no result here")).toBeNull();
  });

  it("puts working rules and a task branch before the PRD, without a parsable RESULT line", () => {
    const prompt = buildTaskPrompt({ ...FIELDS, id: "t", path: "tasks/x.md", autoRun: true, state: "queued", attempts: 0, nextAttemptAt: null, lastError: null, createdAt: "", updatedAt: "" }, "## Goal\nShip.");
    expect(prompt).toContain("`task/landing-page`");
    expect(prompt.endsWith("## Goal\nShip.")).toBe(true);
    expect(parseTaskResult(prompt)).toBeNull();
  });

  it("moves a PRD's leading /skill to the very start of the prompt", () => {
    const record = { ...FIELDS, id: "t", path: "tasks/x.md", autoRun: true, state: "queued" as const, attempts: 0, nextAttemptAt: null, lastError: null, createdAt: "", updatedAt: "" };
    const prompt = buildTaskPrompt(record, "/implement the spec\n\n## Goal\nShip.");
    expect(prompt.startsWith("/implement the spec\n\nYou are working on an automated task")).toBe(true);
    expect(prompt.endsWith("## Goal\nShip.")).toBe(true);
    expect(prompt.match(/\/implement/g)).toHaveLength(1);

    // A command below the first line is ordinary PRD text.
    expect(buildTaskPrompt(record, "## Goal\n/implement").startsWith("You are working")).toBe(true);
  });

  it("includes Sandbox #1 verification guidance only when verify !== none", () => {
    const base = { ...FIELDS, id: "t", path: "tasks/x.md", autoRun: true, state: "queued" as const, attempts: 0, nextAttemptAt: null, lastError: null, createdAt: "", updatedAt: "" };
    expect(buildTaskPrompt({ ...base, verify: "none" }, "## Goal\nShip.")).not.toContain("/workspace/outputs/.verify/");
    const videoPrompt = buildTaskPrompt({ ...base, verify: "video" }, "## Goal\nShip.");
    expect(videoPrompt).toContain("Verification is enabled (`video`)");
    expect(videoPrompt).toContain("/workspace/outputs/.verify/");
    expect(videoPrompt).toContain("screen recording");
  });

  it("strips HTML comment boilerplate from PRDs while keeping comments inside fenced code blocks", () => {
    const base = { ...FIELDS, id: "t", path: "tasks/x.md", autoRun: true, state: "queued" as const, attempts: 0, nextAttemptAt: null, lastError: null, createdAt: "", updatedAt: "" };
    const prompt = buildTaskPrompt(
      base,
      "## Goal\n<!-- secret template hint -->\nBuild feature.\n```md\n<!-- code example -->\n```\n"
    );
    expect(prompt).not.toContain("secret template hint");
    expect(prompt).toContain("Build feature.");
    expect(prompt).toContain("<!-- code example -->");
  });
});

describe("task runner", () => {
  it("starts nothing new while draining and leaves an interrupted task running for the next process", async () => {
    const db = createDatabase(":memory:");
    try {
      const turns = fakeTurns();
      const runner = createTaskRunner({ db, readBody: () => "## Goal", startTaskTurn: turns.start, stopSession: async () => {}, maxConcurrent: 2, schedulerIntervalMs: 3_600_000 });
      const a = addTask(db, "a", "alpha");
      runner.handleTaskChanged(a);
      await flush();
      expect(turns.started).toEqual(["a"]);

      runner.beginDrain();
      const b = addTask(db, "b", "beta");
      runner.handleTaskChanged(b);
      await flush();
      expect(turns.started).toEqual(["a"]);

      // The relay interrupts the running turn for the restart.
      turns.pending.get("a")!({ kind: "cancelled" });
      await flush();
      await flush();
      expect(db.getTask(a.id)!.state).toBe("running");
      expect(db.getTask(b.id)!.state).toBe("queued");
      runner.dispose();
    } finally {
      db.close();
    }
  });

  it("queues on tick, runs 2 at once but one per repo, and records results", async () => {
    const db = createDatabase(":memory:");
    try {
      const turns = fakeTurns();
      const runner = createTaskRunner({ db, readBody: () => "## Goal", startTaskTurn: turns.start, stopSession: async () => {}, maxConcurrent: 2, schedulerIntervalMs: 3_600_000 });
      const a1 = addTask(db, "a1", "alpha");
      const a2 = addTask(db, "a2", "alpha");
      const b1 = addTask(db, "b1", "beta");
      const c1 = addTask(db, "c1", "gamma");
      for (const task of [a1, a2, b1, c1]) {
        runner.handleTaskChanged(task);
      }
      await flush();
      expect(turns.started).toEqual(["a1", "b1"]);
      expect(db.getTask(a2.id)!.state).toBe("queued");

      turns.pending.get("a1")!({ kind: "done", text: "Done.\nRESULT: done — Built it" });
      await flush();
      await flush();
      expect(db.getTask(a1.id)).toMatchObject({ state: "done", attempts: 1 });
      expect(db.listTaskRuns(a1.id)[0]).toMatchObject({ state: "done", summary: "Built it", sessionId: "s-a1" });
      expect(turns.started).toEqual(["a1", "b1", "a2"]);

      turns.pending.get("b1")!({ kind: "done", text: "RESULT: failed — no access" });
      turns.pending.get("a2")!({ kind: "error", error: "ACP process failed" });
      await flush();
      await flush();
      expect(db.getTask(b1.id)).toMatchObject({ state: "failed", lastError: "no access" });
      // A crash is transient: the task waits to retry instead of failing.
      expect(db.getTask(a2.id)).toMatchObject({ state: "retrying", lastError: "ACP process failed (retry 1 of 2)" });
      turns.pending.get("c1")!({ kind: "done", text: "finished without a result line" });
      await runner.idle();
      expect(db.getTask(c1.id)!.state).toBe("done");
    } finally {
      db.close();
    }
  });

  it("unticking a queued task returns it to draft; tasks without a repo fail clearly", async () => {
    const db = createDatabase(":memory:");
    try {
      const turns = fakeTurns();
      const runner = createTaskRunner({ db, readBody: () => "x", startTaskTurn: turns.start, stopSession: async () => {}, maxConcurrent: 1 });
      const busy = addTask(db, "busy", "alpha");
      const waiting = addTask(db, "waiting", "beta");
      runner.handleTaskChanged(busy);
      runner.handleTaskChanged(waiting);
      expect(db.getTask(waiting.id)!.state).toBe("queued");
      runner.handleTaskChanged(db.setTaskAutoRun(waiting.id, false)!);
      expect(db.getTask(waiting.id)!.state).toBe("draft");

      turns.pending.get("busy")!({ kind: "done", text: "RESULT: done — ok" });
      await runner.idle();
      const noRepo = addTask(db, "norepo", null);
      runner.handleTaskChanged(noRepo);
      await runner.idle();
      expect(db.getTask(noRepo.id)).toMatchObject({ state: "failed", lastError: expect.stringMatching(/Choose a repository/) });
    } finally {
      db.close();
    }
  });

  it("Stop cancels a running task; Run again re-queues; restart recovery re-queues running tasks", async () => {
    const db = createDatabase(":memory:");
    try {
      const turns = fakeTurns();
      const stopped: string[] = [];
      const runner = createTaskRunner({
        db,
        readBody: () => "x",
        startTaskTurn: turns.start,
        stopSession: async (sessionId) => {
          stopped.push(sessionId);
          turns.pending.get("t1")!({ kind: "cancelled" });
        }
      });
      const t1 = addTask(db, "t1", "alpha");
      runner.handleTaskChanged(t1);
      await flush();
      expect((await runner.stop(t1.id))!.state).toBe("cancelled");
      expect(stopped).toEqual(["s-t1"]);

      runner.runAgain(t1.id);
      await flush();
      expect(db.getTask(t1.id)).toMatchObject({ state: "running", attempts: 2 });
      turns.pending.get("t1")!({ kind: "done", text: "RESULT: done — ok" });
      await runner.idle();

      const orphan = addTask(db, "orphan", "beta");
      db.updateTaskState(orphan.id, { state: "running" });
      runner.recoverAfterRestart();
      await flush();
      expect(turns.started.at(-1)).toBe("orphan");
      turns.pending.get("orphan")!({ kind: "done", text: "RESULT: done — ok" });
      await runner.idle();
    } finally {
      db.close();
    }
  });
});

describe("task runner in the relay (fake agent)", () => {
  it("runs a ticked task in an auto session and shows it in the session list", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "relay-runner-"));
    tempDirs.push(base);
    const reposRoot = path.join(base, "repos");
    const uploadedDocsRoot = path.join(base, "uploaded_documents");
    fs.mkdirSync(path.join(reposRoot, "alpha", ".git"), { recursive: true });
    fs.mkdirSync(path.join(base, "context"), { recursive: true });
    const config: ServerConfig = {
      host: "127.0.0.1",
      port: 8787,
      dbPath: ":memory:",
      reposRoot,
      auth: { allowedTailscaleUser: "owner@example.com", isProduction: false, devAuthBypass: false, devAuthUser: "dev@local.tailnet" },
      runtimeMode: "fake-acp",
      sandbox: { contextRoot: path.join(base, "context"), uploadedDocsRoot } as ServerConfig["sandbox"]
    };
    const db = createDatabase(":memory:");
    const AUTH = { "Tailscale-User-Login": "owner@example.com" };
    try {
      const app = createRelayApp({ config, db, eventBus: createSessionEventBus() });
      // A screenshot pasted into the PRD goes to the agent with the first prompt.
      const png = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
        "base64"
      );
      const uploaded = await app.request("/api/tasks/images", {
        method: "POST",
        headers: { ...AUTH, "Content-Type": "image/png", "X-Filename": "mockup.png" },
        body: png
      });
      const { image } = (await uploaded.json()) as { image: { name: string } };
      const created = await app.request("/api/tasks", {
        method: "POST",
        headers: { ...AUTH, "Content-Type": "application/json" },
        body: JSON.stringify({ fields: FIELDS, body: "## Goal\nSay hello.\n", images: [image.name] })
      });
      const { task } = (await created.json()) as GetTaskResponse;
      await app.request(`/api/tasks/${task.id}`, {
        method: "PATCH",
        headers: { ...AUTH, "Content-Type": "application/json" },
        body: JSON.stringify({ autoRun: true })
      });

      for (let i = 0; i < 100 && db.getTask(task.id)!.state !== "done"; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(db.getTask(task.id)!.state).toBe("done");

      const sessions = (await (await app.request("/api/sessions", { headers: AUTH })).json()) as ListSessionsResponse;
      const auto = sessions.sessions.find((session) => session.origin === "auto");
      expect(auto).toMatchObject({ taskId: task.id, taskState: "done", repoName: "alpha", title: "Landing page" });

      const detail = (await (await app.request(`/api/tasks/${task.id}`, { headers: AUTH })).json()) as GetTaskResponse;
      expect(detail.runs?.[0]).toMatchObject({ state: "done", sessionId: auto!.id, attempt: 1 });

      const firstPrompt = db.getSession(auto!.id)!.messages.find((message) => message.role === "user")!;
      expect(firstPrompt.content).toContain("1 attached image");
      expect(firstPrompt.attachments?.map((item) => item.mimeType)).toEqual(["image/png"]);
    } finally {
      db.close();
    }
  });
});

describe("task autonomy and the blocked state (fake agent)", () => {
  const AUTH = { "Tailscale-User-Login": "owner@example.com" };
  const JSON_AUTH = { ...AUTH, "Content-Type": "application/json" };

  function setup() {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "relay-autonomy-"));
    tempDirs.push(base);
    const reposRoot = path.join(base, "repos");
    const uploadedDocsRoot = path.join(base, "uploaded_documents");
    fs.mkdirSync(path.join(reposRoot, "alpha", ".git"), { recursive: true });
    fs.mkdirSync(path.join(base, "context"), { recursive: true });
    const config: ServerConfig = {
      host: "127.0.0.1",
      port: 8787,
      dbPath: ":memory:",
      reposRoot,
      auth: { allowedTailscaleUser: "owner@example.com", isProduction: false, devAuthBypass: false, devAuthUser: "dev@local.tailnet" },
      runtimeMode: "fake-acp",
      sandbox: { contextRoot: path.join(base, "context"), uploadedDocsRoot } as ServerConfig["sandbox"]
    };
    const db = createDatabase(":memory:");
    return { app: createRelayApp({ config, db, eventBus: createSessionEventBus() }), db };
  }

  async function runTask(app: ReturnType<typeof createRelayApp>, autonomy: TaskFields["autonomy"], body: string) {
    const created = await app.request("/api/tasks", {
      method: "POST",
      headers: JSON_AUTH,
      body: JSON.stringify({ fields: { ...FIELDS, autonomy }, body })
    });
    const { task } = (await created.json()) as GetTaskResponse;
    await app.request(`/api/tasks/${task.id}`, { method: "PATCH", headers: JSON_AUTH, body: JSON.stringify({ autoRun: true }) });
    return task.id;
  }

  async function waitFor(db: RelayDatabase, taskId: string, states: string[], seen?: Set<string>) {
    for (let i = 0; i < 200; i += 1) {
      const state = db.getTask(taskId)!.state;
      seen?.add(state);
      if (states.includes(state)) {
        return state;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`Task stuck in ${db.getTask(taskId)!.state}`);
  }

  it("saving the missing repository re-queues a task that failed on its settings", async () => {
    const { app, db } = setup();
    try {
      const created = await app.request("/api/tasks", {
        method: "POST",
        headers: JSON_AUTH,
        body: JSON.stringify({ fields: { ...FIELDS, repo: null }, body: "## Goal\nSay hello.\n" })
      });
      const { task } = (await created.json()) as GetTaskResponse;
      await app.request(`/api/tasks/${task.id}`, { method: "PATCH", headers: JSON_AUTH, body: JSON.stringify({ autoRun: true }) });
      expect(await waitFor(db, task.id, ["failed"])).toBe("failed");
      expect(db.getTask(task.id)!.lastError).toMatch(/Choose a repository/);

      const saved = await app.request(`/api/tasks/${task.id}`, {
        method: "PUT",
        headers: JSON_AUTH,
        body: JSON.stringify({ fields: FIELDS, body: "## Goal\nSay hello.\n" })
      });
      const savedJson = (await saved.json()) as GetTaskResponse;
      expect(["queued", "running", "done"]).toContain(savedJson.task.state);
      expect(savedJson.task.lastError).toBeNull();
      expect(await waitFor(db, task.id, ["done", "failed"])).toBe("done");
    } finally {
      db.close();
    }
  });

  it("Ask: a permission request blocks the task until the user answers", async () => {
    const { app, db } = setup();
    try {
      const taskId = await runTask(app, "ask", "## Goal\n[NEED_APPROVAL_TIER1]\n");
      expect(await waitFor(db, taskId, ["blocked"])).toBe("blocked");
      const session = db.listSessions().find((item) => item.taskId === taskId)!;
      const approval = db.getSession(session.id)!.pendingApprovals[0]!;
      await app.request(`/api/sessions/${session.id}/approvals/${approval.id}`, {
        method: "POST",
        headers: JSON_AUTH,
        body: JSON.stringify({ decision: "approve" })
      });
      expect(await waitFor(db, taskId, ["done", "failed"])).toBe("done");
    } finally {
      db.close();
    }
  });

  it("Auto-approve edits: file edits pass, shell commands still block", async () => {
    const { app, db } = setup();
    try {
      const seen = new Set<string>();
      const editTask = await runTask(app, "auto_edits", "## Goal\n[NEED_APPROVAL_TIER1]\n");
      expect(await waitFor(db, editTask, ["done", "failed"], seen)).toBe("done");
      expect(seen.has("blocked")).toBe(false);

      const pushTask = await runTask(app, "auto_edits", "## Goal\n[NEED_APPROVAL_TIER2]\n");
      expect(await waitFor(db, pushTask, ["blocked"])).toBe("blocked");
      await app.request(`/api/tasks/${pushTask}/stop`, { method: "POST", headers: AUTH });
      expect(db.getTask(pushTask)!.state).toBe("cancelled");
    } finally {
      db.close();
    }
  });

  it("Full auto never blocks on approvals", async () => {
    const { app, db } = setup();
    try {
      const seen = new Set<string>();
      const taskId = await runTask(app, "full", "## Goal\n[NEED_APPROVAL_TIER2]\n");
      expect(await waitFor(db, taskId, ["done", "failed"], seen)).toBe("done");
      expect(seen.has("blocked")).toBe(false);
    } finally {
      db.close();
    }
  });
});

describe("retries, usage-limit waits and restart recovery", () => {
  it("classifies failures", async () => {
    const { classifyTaskFailure } = await import("../taskRunner.js");
    expect(classifyTaskFailure("ACP process failed (exit code 137)")).toEqual({ kind: "transient", maxRetries: 2 });
    expect(classifyTaskFailure("ACP turn timed out: no activity from the agent for 20 min")).toEqual({ kind: "transient", maxRetries: 1 });
    expect(classifyTaskFailure("Claude usage limit reached (429)")).toEqual({ kind: "quota" });
    expect(classifyTaskFailure("Claude isn't signed in. Add CLAUDE_CODE_OAUTH_TOKEN")).toMatchObject({ kind: "fatal" });
    expect(classifyTaskFailure("ACP turn stopped: reached the 60 min turn limit")).toMatchObject({
      kind: "fatal",
      message: expect.stringMatching(/Took longer than the turn limit/)
    });
  });

  it("retries transient failures twice with backoff, then fails", async () => {
    const db = createDatabase(":memory:");
    let clock = Date.parse("2026-11-30T10:00:00.000Z");
    try {
      const turns = fakeTurns();
      const runner = createTaskRunner({
        db,
        readBody: () => "x",
        startTaskTurn: turns.start,
        stopSession: async () => {},
        retryDelaysMs: [60_000, 300_000],
        schedulerIntervalMs: 3_600_000,
        now: () => clock
      });
      const task = addTask(db, "flaky", "alpha");
      runner.handleTaskChanged(task);
      await flush();

      turns.pending.get("flaky")!({ kind: "error", error: "ACP process failed (exit 1)" });
      await runner.idle();
      expect(db.getTask(task.id)).toMatchObject({ state: "retrying", nextAttemptAt: "2026-11-30T10:01:00.000Z" });

      runner.releaseDueTasks();
      expect(db.getTask(task.id)!.state).toBe("retrying");
      clock += 60_000;
      runner.releaseDueTasks();
      await flush();
      turns.pending.get("flaky")!({ kind: "error", error: "ECONNRESET from proxy" });
      await runner.idle();
      expect(db.getTask(task.id)).toMatchObject({ state: "retrying", nextAttemptAt: "2026-11-30T10:06:00.000Z" });

      clock += 300_000;
      runner.releaseDueTasks();
      await flush();
      turns.pending.get("flaky")!({ kind: "error", error: "ACP process failed again" });
      await runner.idle();
      expect(db.getTask(task.id)).toMatchObject({ state: "failed", attempts: 3, lastError: expect.stringMatching(/gave up after 2 retries/) });
      expect(db.listTaskRuns(task.id).map((run) => run.state)).toEqual(["failed", "retrying", "retrying"]);
      runner.dispose();
    } finally {
      db.close();
    }
  });

  it("waits for the usage-limit reset, then continues", async () => {
    const db = createDatabase(":memory:");
    let clock = Date.parse("2026-11-30T10:00:00.000Z");
    try {
      const turns = fakeTurns();
      const runner = createTaskRunner({
        db,
        readBody: () => "x",
        startTaskTurn: turns.start,
        stopSession: async () => {},
        quotaResetAt: () => "2026-11-30T12:30:00.000Z",
        schedulerIntervalMs: 3_600_000,
        now: () => clock
      });
      const task = addTask(db, "big", "alpha");
      runner.handleTaskChanged(task);
      await flush();
      turns.pending.get("big")!({ kind: "error", error: "rate_limit: 5-hour usage limit reached" });
      await runner.idle();
      expect(db.getTask(task.id)).toMatchObject({ state: "waiting_quota", nextAttemptAt: "2026-11-30T12:30:00.000Z" });

      clock = Date.parse("2026-11-30T12:31:00.000Z");
      runner.releaseDueTasks();
      await flush();
      expect(db.getTask(task.id)!.state).toBe("running");
      turns.pending.get("big")!({ kind: "done", text: "RESULT: done — ok" });
      await runner.idle();
      runner.dispose();
    } finally {
      db.close();
    }
  });

  it("resumes an interrupted task in its own session after a restart", async () => {
    const db = createDatabase(":memory:");
    try {
      const task = addTask(db, "interrupted", "alpha");
      db.updateTaskState(task.id, { state: "running", attempts: 1 });
      const run = db.startTaskRun({ taskId: task.id, sessionId: "s-old", attempt: 1 });
      const resumed: Array<{ sessionId: string; prompt: string }> = [];
      const runner = createTaskRunner({
        db,
        readBody: () => "x",
        startTaskTurn: async () => {
          throw new Error("should resume, not start fresh");
        },
        async resumeTaskTurn(sessionId, prompt) {
          resumed.push({ sessionId, prompt });
          return { sessionId, outcome: Promise.resolve({ kind: "done", text: "RESULT: done — finished" } as TurnOutcome) };
        },
        stopSession: async () => {}
      });
      runner.recoverAfterRestart();
      await runner.idle();
      expect(resumed).toEqual([{ sessionId: "s-old", prompt: expect.stringMatching(/Continue from where you stopped/) }]);
      expect(db.getTask(task.id)).toMatchObject({ state: "done", attempts: 1 });
      expect(db.listTaskRuns(task.id).find((item) => item.id === run.id)?.state).toBe("cancelled");
      runner.dispose();
    } finally {
      db.close();
    }
  });

  /** Tasks left running by the previous process, each with a run in its own session. */
  function interruptedTasks(db: RelayDatabase, specs: Array<[name: string, repo: string]>) {
    return specs.map(([name, repo]) => {
      const task = addTask(db, name, repo);
      db.updateTaskState(task.id, { state: "running", attempts: 1 });
      db.startTaskRun({ taskId: task.id, sessionId: `s-old-${name}`, attempt: 1 });
      return task;
    });
  }

  function resumableTurns() {
    const resumed: string[] = [];
    const pending = new Map<string, (outcome: TurnOutcome) => void>();
    const deps = {
      readBody: () => "x",
      startTaskTurn: async (task: TaskRecord): Promise<{ sessionId: string; outcome: Promise<TurnOutcome> }> => {
        throw new Error(`${task.title} should resume, not start fresh`);
      },
      async resumeTaskTurn(sessionId: string) {
        resumed.push(sessionId);
        const outcome = new Promise<TurnOutcome>((resolve) => pending.set(sessionId, resolve));
        return { sessionId, outcome };
      },
      stopSession: async () => {},
      schedulerIntervalMs: 3_600_000
    };
    return { resumed, pending, deps };
  }

  it("resumes interrupted tasks beyond the run slots in their own sessions once a slot frees", async () => {
    const db = createDatabase(":memory:");
    try {
      const [a, b, c] = interruptedTasks(db, [["a", "alpha"], ["b", "beta"], ["c", "gamma"]]);
      const turns = resumableTurns();
      const runner = createTaskRunner({ db, ...turns.deps, maxConcurrent: 2 });
      runner.recoverAfterRestart();
      await flush();
      expect(turns.resumed).toHaveLength(2);
      expect([a, b, c].filter((task) => db.getTask(task!.id)!.state === "queued")).toHaveLength(1);

      turns.pending.get(turns.resumed[0]!)!({ kind: "done", text: "RESULT: done — ok" });
      await flush();
      await flush();
      expect([...turns.resumed].sort()).toEqual(["s-old-a", "s-old-b", "s-old-c"]);

      turns.pending.get(turns.resumed[1]!)!({ kind: "done", text: "RESULT: done — ok" });
      turns.pending.get(turns.resumed[2]!)!({ kind: "done", text: "RESULT: done — ok" });
      await runner.idle();
      for (const task of [a, b, c]) {
        expect(db.getTask(task!.id)).toMatchObject({ state: "done", attempts: 1 });
      }
      runner.dispose();
    } finally {
      db.close();
    }
  });

  it("resumes one interrupted task per repository at a time, the other later in its own session", async () => {
    const db = createDatabase(":memory:");
    try {
      const [first, second] = interruptedTasks(db, [["first", "alpha"], ["second", "alpha"]]);
      const turns = resumableTurns();
      const runner = createTaskRunner({ db, ...turns.deps, maxConcurrent: 2 });
      runner.recoverAfterRestart();
      await flush();
      expect(turns.resumed).toHaveLength(1);
      expect([first, second].filter((task) => db.getTask(task!.id)!.state === "queued")).toHaveLength(1);

      turns.pending.get(turns.resumed[0]!)!({ kind: "done", text: "RESULT: done — ok" });
      await flush();
      await flush();
      expect([...turns.resumed].sort()).toEqual(["s-old-first", "s-old-second"]);
      turns.pending.get(turns.resumed[1]!)!({ kind: "done", text: "RESULT: done — ok" });
      await runner.idle();
      expect(db.getTask(first!.id)!.state).toBe("done");
      expect(db.getTask(second!.id)!.state).toBe("done");
      runner.dispose();
    } finally {
      db.close();
    }
  });

  it("still resumes a task in its own session when a second restart comes before it got a slot", async () => {
    const db = createDatabase(":memory:");
    try {
      interruptedTasks(db, [["a", "alpha"], ["b", "beta"]]);
      const before = resumableTurns();
      const first = createTaskRunner({ db, ...before.deps, maxConcurrent: 1 });
      first.recoverAfterRestart();
      await flush();
      expect(before.resumed).toHaveLength(1);
      // The relay restarts again: one is interrupted again, the other is still waiting in the queue.
      first.beginDrain();
      before.pending.get(before.resumed[0]!)!({ kind: "cancelled" });
      await first.idle();
      first.dispose();

      const after = resumableTurns();
      const second = createTaskRunner({ db, ...after.deps, maxConcurrent: 2 });
      second.recoverAfterRestart();
      await flush();
      expect([...after.resumed].sort()).toEqual(["s-old-a", "s-old-b"]);
      for (const resolve of after.pending.values()) {
        resolve({ kind: "done", text: "RESULT: done — ok" });
      }
      await second.idle();
      second.dispose();
    } finally {
      db.close();
    }
  });
});

describe("tasks verify before they're done", () => {
  it("marks a task done only when verification passes, and failed with the reason otherwise", async () => {
    const db = createDatabase(":memory:");
    try {
      const turns = fakeTurns();
      const verdicts: Array<{ state: string; reason: string | null }> = [
        { state: "passed", reason: null },
        { state: "failed", reason: "Tests failed" }
      ];
      const verified: string[] = [];
      const runner = createTaskRunner({
        db,
        readBody: () => "x",
        startTaskTurn: turns.start,
        stopSession: async () => {},
        schedulerIntervalMs: 3_600_000,
        async verifyTask(task, sessionId) {
          verified.push(`${task.title}@${sessionId}`);
          return verdicts.shift()!;
        }
      });
      const good = db.upsertTaskFromFile("tasks/good.md", { ...FIELDS, title: "good", repo: "alpha", verify: "screenshots" });
      const bad = db.upsertTaskFromFile("tasks/bad.md", { ...FIELDS, title: "bad", repo: "beta", verify: "video" });
      const plain = db.upsertTaskFromFile("tasks/plain.md", { ...FIELDS, title: "plain", repo: "gamma" });
      for (const task of [good, bad, plain]) {
        runner.handleTaskChanged(db.setTaskAutoRun(task.id, true)!);
      }
      await flush();
      // Two run at once (different repos); the third starts when one finishes.
      turns.pending.get("good")!({ kind: "done", text: "RESULT: done — built" });
      turns.pending.get("bad")!({ kind: "done", text: "RESULT: done — built" });
      for (let i = 0; i < 20 && !turns.pending.has("plain"); i += 1) {
        await flush();
      }
      turns.pending.get("plain")!({ kind: "done", text: "RESULT: done — ok" });
      await runner.idle();

      expect(verified).toEqual(["good@s-good", "bad@s-bad"]);
      expect(db.listTaskRuns(good.id)[0]).toMatchObject({ state: "done", summary: "built · verified" });
      expect(db.getTask(bad.id)).toMatchObject({ state: "failed", lastError: "Verification failed: Tests failed" });
      expect(db.getTask(plain.id)!.state).toBe("done");
      runner.dispose();
    } finally {
      db.close();
    }
  });
});
