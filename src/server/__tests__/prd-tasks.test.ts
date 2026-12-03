import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { GetTaskResponse, ListTasksResponse, TaskFields } from "../../shared/chat.js";
import { createRelayApp } from "../app.js";
import type { ServerConfig } from "../config.js";
import { createDatabase } from "../db.js";
import { createSessionEventBus } from "../eventBus.js";
import {
  buildPrdTemplate,
  DEFAULT_TASK_FIELDS,
  parsePrd,
  PRD_TEMPLATE_BODY,
  serializePrd,
  slugifyTaskTitle,
  stripHtmlComments,
  suggestTaskAutonomy
} from "../prdTasks.js";

const AUTH = { "Tailscale-User-Login": "owner@example.com" };
const JSON_AUTH = { ...AUTH, "Content-Type": "application/json" };
const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const FIELDS: TaskFields = {
  title: "Landing page for intro-hub",
  agent: "claude",
  model: "sonnet",
  repo: "intro-hub",
  branch: null,
  context: ["context/employment hero"],
  labels: ["frontend", "cv"],
  verify: "screenshots",
  autonomy: "auto_edits"
};

describe("PRD front matter", () => {
  it("round-trips every field through serialize and parse", () => {
    const content = serializePrd(FIELDS, "## Goal\nShip a landing page.\n");
    const parsed = parsePrd(content);
    expect(parsed.fields).toEqual(FIELDS);
    expect(parsed.body).toBe("## Goal\nShip a landing page.\n");
  });

  it("parses the hand-written template format, block lists and comments", () => {
    const parsed = parsePrd(
      [
        "---",
        "title: Fix login",
        "agent: agy            # claude | agy",
        "repo: web-app",
        "labels:",
        "  - bug",
        "  - auth",
        "verify: video",
        "---",
        "",
        "## Goal",
        "Fix it."
      ].join("\n")
    );
    expect(parsed.fields).toMatchObject({ title: "Fix login", agent: "agy", repo: "web-app", labels: ["bug", "auth"], verify: "video", autonomy: "ask" });
  });

  it("falls back to the first heading and defaults when there's no front matter", () => {
    expect(parsePrd("# Idea\nSomething").fields).toEqual({ ...DEFAULT_TASK_FIELDS, title: "Idea" });
  });

  it("builds a clean template without HTML or YAML comments", () => {
    const template = buildPrdTemplate();
    for (const heading of ["## Goal", "## Context", "## Requirements", "## Acceptance criteria", "## Out of scope"]) {
      expect(template).toContain(heading);
    }
    expect(PRD_TEMPLATE_BODY).not.toContain("<!--");
    expect(template).not.toContain("<!--");
    expect(serializePrd(FIELDS, "## Goal\n")).not.toMatch(/#\s*(claude|optional|target repository|none \| screenshots)/);
    expect(parsePrd(template).fields.verify).toBe("none");
  });

  it("strips HTML comments outside fenced code blocks while preserving comments inside fences", () => {
    const raw = [
      "## Goal",
      "<!-- remove this instruction -->",
      "Ship it <!-- inline note -->.",
      "```html",
      "<!-- keep inside code block -->",
      "<div>hello</div>",
      "```"
    ].join("\n");
    const cleaned = stripHtmlComments(raw);
    expect(cleaned).not.toContain("remove this instruction");
    expect(cleaned).not.toContain("inline note");
    expect(cleaned).toContain("Ship it .");
    expect(cleaned).toContain("<!-- keep inside code block -->");
  });

  it("slugifies titles and suggests autonomy", () => {
    expect(slugifyTaskTitle("Landing page — for Intro Hub!")).toBe("landing-page-for-intro-hub");
    expect(suggestTaskAutonomy({ ...FIELDS, context: [] }, "Build the page.")).toBe("auto_edits");
    expect(suggestTaskAutonomy({ ...FIELDS, context: [] }, "Then git push to master.")).toBe("ask");
    expect(suggestTaskAutonomy(FIELDS, "Build the page.")).toBe("ask");
  });
});

function makeApp() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "relay-tasks-"));
  tempDirs.push(base);
  const reposRoot = path.join(base, "repos");
  const uploadedDocsRoot = path.join(base, "uploaded_documents");
  fs.mkdirSync(path.join(reposRoot, "intro-hub", ".git"), { recursive: true });
  fs.mkdirSync(path.join(base, "context"), { recursive: true });
  fs.mkdirSync(uploadedDocsRoot, { recursive: true });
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
  return { app: createRelayApp({ config, db, eventBus: createSessionEventBus() }), db, uploadedDocsRoot };
}

// A valid 1x1 PNG.
const PNG_1PX = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64"
);

describe("PRD images", () => {
  it("round-trips pasted image names and drops anything that isn't one", () => {
    const content = serializePrd(FIELDS, "## Goal\n", ["0123456789abcdef.png"]);
    expect(content).toContain("images: [_images/0123456789abcdef.png]");
    expect(parsePrd(content).images).toEqual(["0123456789abcdef.png"]);
    expect(parsePrd(content).fields).toEqual(FIELDS);
    const hostile = content.replace("_images/0123456789abcdef.png", "../../etc/passwd, _images/0123456789abcdef.png");
    expect(parsePrd(hostile).images).toEqual(["0123456789abcdef.png"]);
    expect(serializePrd(FIELDS, "x")).not.toContain("images:");
  });
});

describe("task API", () => {
  it("stores pasted images with a task and serves them", async () => {
    const { app, db } = makeApp();
    try {
      const uploaded = await app.request("/api/tasks/images", {
        method: "POST",
        headers: { ...AUTH, "Content-Type": "image/png", "X-Filename": "mockup.png" },
        body: PNG_1PX
      });
      expect(uploaded.status).toBe(201);
      const { image } = (await uploaded.json()) as { image: { name: string; url: string } };
      expect(image.name).toMatch(/^[a-f0-9]{16}\.png$/);

      const created = await app.request("/api/tasks", {
        method: "POST",
        headers: JSON_AUTH,
        body: JSON.stringify({ fields: FIELDS, body: "## Goal\n", images: [image.name, "nope.png"] })
      });
      const createdJson = (await created.json()) as GetTaskResponse;
      expect(createdJson.images?.map((item) => item.name)).toEqual([image.name]);

      const served = await app.request(image.url, { headers: AUTH });
      expect(served.status).toBe(200);
      expect(served.headers.get("content-type")).toBe("image/png");
      expect((await app.request("/api/tasks/images/..%2Fsecret.png", { headers: AUTH })).status).toBe(404);

      const cleared = await app.request(`/api/tasks/${createdJson.task.id}`, {
        method: "PUT",
        headers: JSON_AUTH,
        body: JSON.stringify({ fields: FIELDS, body: "## Goal\n", images: [] })
      });
      expect(((await cleared.json()) as GetTaskResponse).images).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("creates, edits, toggles and deletes a task backed by a file in tasks/", async () => {
    const { app, db, uploadedDocsRoot } = makeApp();
    try {
      const bad = await app.request("/api/tasks", {
        method: "POST",
        headers: JSON_AUTH,
        body: JSON.stringify({ fields: { ...FIELDS, agent: "nope" }, body: "x" })
      });
      expect(bad.status).toBe(400);

      const created = await app.request("/api/tasks", {
        method: "POST",
        headers: JSON_AUTH,
        body: JSON.stringify({ fields: FIELDS, body: "## Goal\nShip it.\n" })
      });
      expect(created.status).toBe(201);
      const { task } = (await created.json()) as GetTaskResponse;
      expect(task).toMatchObject({ path: "tasks/landing-page-for-intro-hub.md", state: "draft", autoRun: false, labels: ["frontend", "cv"] });
      const onDisk = fs.readFileSync(path.join(uploadedDocsRoot, task.path), "utf8");
      expect(parsePrd(onDisk).fields).toEqual(FIELDS);
      expect(db.searchDocuments("Ship", { zone: "tasks" })).toHaveLength(1);

      const edited = await app.request(`/api/tasks/${task.id}`, {
        method: "PUT",
        headers: JSON_AUTH,
        body: JSON.stringify({ fields: { ...FIELDS, labels: ["frontend"] }, body: "## Goal\nShip it today.\n" })
      });
      const editedJson = (await edited.json()) as GetTaskResponse;
      expect(editedJson.task.labels).toEqual(["frontend"]);
      expect(editedJson.body).toBe("## Goal\nShip it today.\n");

      const toggled = await app.request(`/api/tasks/${task.id}`, {
        method: "PATCH",
        headers: JSON_AUTH,
        body: JSON.stringify({ autoRun: true })
      });
      expect(((await toggled.json()) as { task: { autoRun: boolean } }).task.autoRun).toBe(true);

      const list = (await (await app.request("/api/tasks", { headers: AUTH })).json()) as ListTasksResponse;
      expect(list.tasks.map((item) => item.id)).toEqual([task.id]);

      const removed = await app.request(`/api/tasks/${task.id}`, { method: "DELETE", headers: AUTH });
      expect(removed.status).toBe(200);
      expect(fs.existsSync(path.join(uploadedDocsRoot, task.path))).toBe(false);
      expect(db.searchDocuments("Ship", { zone: "tasks" })).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  it("serves the template and registers uploaded PRDs as tasks", async () => {
    const { app, db } = makeApp();
    try {
      const template = await app.request("/api/tasks/template", { headers: AUTH });
      expect(template.headers.get("content-disposition")).toContain("prd-template.md");
      const text = await template.text();
      expect(text).toContain("## Acceptance criteria");

      const form = new FormData();
      form.set("file", new File([serializePrd(FIELDS, "## Goal\nUploaded.\n")], "landing.md", { type: "text/markdown" }));
      form.set("kind", "task");
      const uploaded = await app.request("/api/documents/upload", { method: "POST", headers: AUTH, body: form });
      expect(uploaded.status).toBe(201);
      expect(db.getTaskByPath("tasks/landing.md")).toMatchObject({ title: FIELDS.title, agent: "claude", state: "draft" });
    } finally {
      db.close();
    }
  });

  it("registers task files already in tasks/ at startup", () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "relay-tasks-sync-"));
    tempDirs.push(base);
    const uploadedDocsRoot = path.join(base, "uploaded_documents");
    fs.mkdirSync(path.join(uploadedDocsRoot, "tasks", "q4"), { recursive: true });
    fs.writeFileSync(path.join(uploadedDocsRoot, "tasks", "q4", "plan.md"), serializePrd(FIELDS, "## Goal\nx\n"));
    fs.mkdirSync(path.join(base, "repos"), { recursive: true });
    const db = createDatabase(":memory:");
    try {
      createRelayApp({
        config: {
          host: "127.0.0.1",
          port: 8787,
          dbPath: ":memory:",
          reposRoot: path.join(base, "repos"),
          auth: { allowedTailscaleUser: "owner@example.com", isProduction: false, devAuthBypass: false, devAuthUser: "dev@local.tailnet" },
          runtimeMode: "fake-acp",
          sandbox: { contextRoot: path.join(base, "repos"), uploadedDocsRoot } as ServerConfig["sandbox"]
        },
        db,
        eventBus: createSessionEventBus()
      });
      expect(db.getTaskByPath("tasks/q4/plan.md")?.title).toBe(FIELDS.title);
    } finally {
      db.close();
    }
  });

  it("locks active and done tasks from edits while keeping failed and cancelled editable, supports archiving, and deletes via /api/documents/:id", async () => {
    const { app, db } = makeApp();
    try {
      const created = await app.request("/api/tasks", {
        method: "POST",
        headers: JSON_AUTH,
        body: JSON.stringify({ fields: FIELDS, body: "## Goal\nImplement auth.\n" })
      });
      const { task } = (await created.json()) as GetTaskResponse;
      const doc = db.getDocumentByRelativePath(task.path)!.document;

      // Snippet and FTS index exclude YAML front matter
      const listed = (await (await app.request("/api/documents", { headers: AUTH })).json()) as {
        documents: Array<{ id: string; snippet: string | null; task?: { id: string; state: string } | null }>;
      };
      expect(listed.documents[0]!.task).toMatchObject({ id: task.id, state: "draft" });
      expect(listed.documents[0]!.snippet).not.toContain("title:");
      expect(listed.documents[0]!.snippet).toContain("Implement auth.");

      // Locked when queued, running, or done
      for (const state of ["queued", "running", "done"] as const) {
        db.updateTaskState(task.id, { state });
        const blockedPut = await app.request(`/api/tasks/${task.id}`, {
          method: "PUT",
          headers: JSON_AUTH,
          body: JSON.stringify({ fields: FIELDS, body: "## Goal\nUpdated.\n" })
        });
        expect(blockedPut.status).toBe(409);
      }

      // Editable when failed or cancelled
      for (const state of ["failed", "cancelled"] as const) {
        db.updateTaskState(task.id, { state });
        const okPut = await app.request(`/api/tasks/${task.id}`, {
          method: "PUT",
          headers: JSON_AUTH,
          body: JSON.stringify({ fields: FIELDS, body: `## Goal\nRetry ${state}.\n` })
        });
        expect(okPut.status).toBe(200);
      }

      // Archive syncs documents <-> tasks and filters GET /api/documents
      const archiveRes = await app.request(`/api/documents/${doc.id}`, {
        method: "PATCH",
        headers: JSON_AUTH,
        body: JSON.stringify({ archived: true })
      });
      expect(archiveRes.status).toBe(200);
      expect(db.getTask(task.id)!.archivedAt).toBeTruthy();

      const activeDocs = (await (await app.request("/api/documents", { headers: AUTH })).json()) as {
        documents: unknown[];
      };
      expect(activeDocs.documents).toHaveLength(0);

      const archivedDocs = (await (await app.request("/api/documents?archived=archived", { headers: AUTH })).json()) as {
        documents: Array<{ id: string }>;
      };
      expect(archivedDocs.documents.map((d) => d.id)).toEqual([doc.id]);

      // Unarchive via /api/tasks/:id
      const unarchiveRes = await app.request(`/api/tasks/${task.id}`, {
        method: "PATCH",
        headers: JSON_AUTH,
        body: JSON.stringify({ archived: false })
      });
      expect(unarchiveRes.status).toBe(200);
      expect(db.getDocumentById(doc.id)!.document.archivedAt).toBeNull();

      // Cannot delete while running
      db.updateTaskState(task.id, { state: "running" });
      const busyDel = await app.request(`/api/documents/${doc.id}`, { method: "DELETE", headers: AUTH });
      expect(busyDel.status).toBe(409);

      // Deleting via /api/documents/:id deletes both document and task
      db.updateTaskState(task.id, { state: "done" });
      const okDel = await app.request(`/api/documents/${doc.id}`, { method: "DELETE", headers: AUTH });
      expect(okDel.status).toBe(200);
      expect(db.getDocumentById(doc.id)).toBeNull();
      expect(db.getTask(task.id)).toBeNull();
    } finally {
      db.close();
    }
  });
});
