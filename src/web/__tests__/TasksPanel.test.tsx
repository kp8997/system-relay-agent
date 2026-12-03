// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TaskRecord, VerificationJobRecord } from "../../shared/chat.js";
import { TasksPanel } from "../TasksPanel.js";

const now = new Date().toISOString();
const task = (overrides: Partial<TaskRecord>): TaskRecord => ({
  id: "t1",
  path: "tasks/landing.md",
  title: "Landing page",
  agent: "claude",
  model: null,
  repo: "intro-hub",
  branch: null,
  context: [],
  labels: ["frontend"],
  verify: "none",
  autonomy: "ask",
  autoRun: false,
  state: "draft",
  attempts: 0,
  nextAttemptAt: null,
  lastError: null,
  createdAt: now,
  updatedAt: now,
  ...overrides
});

const TEMPLATE = "---\ntitle: My task\n---\n\n## Goal\n\n## Acceptance criteria\n";

function mockApi(initial: TaskRecord[]) {
  let tasks = [...initial];
  const calls: Array<{ method: string; url: string; body?: unknown }> = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? "GET";
    const isJson = typeof init?.body === "string";
    const body = isJson ? JSON.parse(String(init!.body)) : undefined;
    calls.push({ method, url, body });
    const json = (data: unknown, status = 200) =>
      new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
    if (url === "/api/tasks" && method === "GET") {
      return json({ tasks });
    }
    if (url === "/api/settings/agents") {
      return json({ defaultProviderId: "claude", defaultModels: {} });
    }
    const caps = /^\/api\/providers\/(\w+)\/capabilities/.exec(url);
    if (caps) {
      const models =
        caps[1] === "claude"
          ? [{ value: "default", name: "Default (recommended)" }, { value: "opus", name: "Opus" }]
          : [{ value: "gemini-pro", name: "Gemini Pro" }];
      return json({ providerId: caps[1], availableCommands: [], modes: [], configOptions: [{ id: "model", name: "Model", category: "model", type: "select", currentValue: models[0]!.value, options: models }] });
    }
    if (url === "/api/tasks/images" && method === "POST") {
      return json({ image: { name: "0123456789abcdef.png", url: "/api/tasks/images/0123456789abcdef.png", sizeBytes: 2048 } }, 201);
    }
    if (url === "/api/skills") {
      const skill = (name: string, providers: string[], enabled = true) => ({ name, providers, enabled, sourceType: "github" });
      return json({ skills: [skill("tdd", ["*"]), skill("implement", ["claude"]), skill("gemini-only", ["agy"]), skill("off", ["*"], false)], skillsRootConfigured: true });
    }
    if (url === "/api/tasks/template") {
      return new Response(TEMPLATE, { status: 200 });
    }
    if (url === "/api/tasks" && method === "POST") {
      const created = task({ id: "t-new", title: body.fields.title, labels: body.fields.labels, path: "tasks/new.md", repo: body.fields.repo });
      tasks = [created, ...tasks];
      return json({ task: created, body: body.body, images: (body.images ?? []).map((name: string) => ({ name, url: `/api/tasks/images/${name}` })) }, 201);
    }
    const match = /^\/api\/tasks\/([^/]+)$/.exec(url);
    if (match && method === "PATCH") {
      tasks = tasks.map((item) => (item.id === match[1] ? { ...item, autoRun: body.autoRun } : item));
      return json({ task: tasks.find((item) => item.id === match[1]) });
    }
    if (match && method === "GET") {
      return json({ task: tasks.find((item) => item.id === match[1]), body: "## Goal\nShip it.\n" });
    }
    return json({ error: { message: "unexpected" } }, 500);
  });
  return calls;
}

const providers = [
  { id: "agy", displayName: "Antigravity CLI (agy)", transport: "acp", isDefault: true, supportsSettings: true, supportsSlashCommands: true, supportsQuota: true },
  { id: "claude", displayName: "Claude Code", transport: "acp", isDefault: false, supportsSettings: false, supportsSlashCommands: true, supportsQuota: true }
] as const;

describe("TasksPanel", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("lists tasks by day with state, labels and a Run automatically toggle", async () => {
    const calls = mockApi([task({}), task({ id: "t2", title: "Fix login", labels: ["bug"], agent: "agy", state: "failed" })]);
    render(<TasksPanel repos={[{ name: "intro-hub" }]} providers={[...providers]} />);

    const list = await screen.findByLabelText("Tasks");
    expect(within(list).getByText("Today")).toBeTruthy();
    expect(within(list).getByText("Landing page")).toBeTruthy();
    expect(within(list).getByText("Failed")).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Filter by label"), { target: { value: "bug" } });
    expect(within(list).queryByText("Landing page")).toBeNull();
    expect(within(list).getByText("Fix login")).toBeTruthy();

    fireEvent.click(within(list).getByRole("checkbox", { name: "Run automatically" }));
    await waitFor(() =>
      expect(calls.some((call) => call.method === "PATCH" && call.url === "/api/tasks/t2" && (call.body as { autoRun: boolean }).autoRun)).toBe(true)
    );
  });

  it("creates a task from the template with form fields", async () => {
    const calls = mockApi([]);
    render(<TasksPanel repos={[{ name: "intro-hub" }]} providers={[...providers]} />);
    expect(await screen.findByText(/No tasks yet/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "+ New task" }));
    const description = (await screen.findByLabelText("Task description")) as HTMLTextAreaElement;
    expect(description.value).toContain("## Acceptance criteria");
    expect(description.value).not.toContain("title: My task");

    fireEvent.change(screen.getByLabelText("Task title"), { target: { value: "Landing page" } });
    fireEvent.change(screen.getByLabelText("Task repository"), { target: { value: "intro-hub" } });
    fireEvent.change(screen.getByLabelText("Task labels"), { target: { value: "frontend, cv, frontend" } });
    expect(screen.getByRole("button", { name: /Suggested: Auto-approve file edits/ })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Create task" }));

    await waitFor(() => expect(calls.some((call) => call.method === "POST")).toBe(true));
    const post = calls.find((call) => call.method === "POST")!.body as { fields: { labels: string[]; repo: string } };
    expect(post.fields).toMatchObject({ repo: "intro-hub", labels: ["frontend", "cv"] });
    expect(await screen.findByText("Saved to tasks/new.md")).toBeTruthy();
  });

  it("picks a skill by writing /skill on the PRD's first line", async () => {
    mockApi([]);
    render(<TasksPanel repos={[{ name: "intro-hub" }]} providers={[...providers]} />);
    fireEvent.click(await screen.findByRole("button", { name: "+ New task" }));
    const description = (await screen.findByLabelText("Task description")) as HTMLTextAreaElement;
    const picker = screen.getByLabelText("Task skill") as HTMLSelectElement;

    // Only enabled skills the task's agent (default: claude) can use.
    await waitFor(() => expect(Array.from(picker.options).map((option) => option.value)).toEqual(["", "implement", "tdd"]));

    fireEvent.change(picker, { target: { value: "implement" } });
    expect(description.value.startsWith("/implement\n\n## Goal")).toBe(true);

    fireEvent.change(description, { target: { value: "/tdd\n\n## Goal\n" } });
    expect(picker.value).toBe("tdd");

    fireEvent.change(picker, { target: { value: "" } });
    expect(description.value).toBe("## Goal\n");
  });

  it("pastes images into the PRD and picks the model from the chosen agent's list", async () => {
    const calls = mockApi([]);
    render(<TasksPanel repos={[{ name: "intro-hub" }]} providers={[...providers]} />);
    fireEvent.click(await screen.findByRole("button", { name: "+ New task" }));
    const description = await screen.findByLabelText("Task description");

    // Default agent is Claude (from settings), so its models are offered.
    const model = (await screen.findByLabelText("Task model")) as HTMLSelectElement;
    await waitFor(() => expect(within(model).getByRole("option", { name: "Opus" })).toBeTruthy());
    fireEvent.change(model, { target: { value: "opus" } });

    // Switching to Antigravity drops a model it doesn't have and lists its own.
    fireEvent.change(screen.getByLabelText("Task agent"), { target: { value: "agy" } });
    const agyModel = screen.getByLabelText("Task model") as HTMLSelectElement;
    expect(agyModel.value).toBe("");
    expect(within(agyModel).getByRole("option", { name: "Gemini Pro" })).toBeTruthy();

    const file = new File([new Uint8Array([137, 80, 78, 71])], "mockup.png", { type: "image/png" });
    fireEvent.paste(description, { clipboardData: { files: [file], types: ["Files"] } });
    expect(await screen.findByAltText("PRD image 0123456789abcdef.png")).toBeTruthy();
    expect(calls.some((call) => call.method === "POST" && call.url === "/api/tasks/images")).toBe(true);

    fireEvent.change(screen.getByLabelText("Task title"), { target: { value: "Landing page" } });
    fireEvent.click(screen.getByRole("button", { name: "Create task" }));
    await waitFor(() => expect(calls.some((call) => call.method === "POST" && call.url === "/api/tasks")).toBe(true));
    const post = calls.find((call) => call.method === "POST" && call.url === "/api/tasks")!.body as { images: string[]; fields: { agent: string } };
    expect(post).toMatchObject({ images: ["0123456789abcdef.png"], fields: { agent: "agy" } });

    fireEvent.click(await screen.findByRole("button", { name: "Remove 0123456789abcdef.png" }));
    expect(screen.queryByAltText("PRD image 0123456789abcdef.png")).toBeNull();
  });

  it("displays verification steps, Drive errors, and retries Drive upload via Retry Drive upload", async () => {
    let verifications: VerificationJobRecord[] = [
      {
        id: "job-1",
        sessionId: "sess-1",
        taskId: "t1",
        repoName: "intro-hub",
        kind: "screenshots",
        state: "passed",
        commitSha: "abcdef1234",
        steps: [{ name: "Playwright", status: "passed", durationMs: 1200, detail: "" }],
        error: null,
        driveStatus: "failed",
        driveFolderUrl: null,
        driveError: "Token expired (invalid_grant)",
        createdAt: now,
        startedAt: now,
        endedAt: now,
        media: [
          {
            id: "m-1",
            jobId: "job-1",
            kind: "screenshot",
            filename: "home.png",
            sizeBytes: 1234,
            url: "/api/verification/media/m-1",
            driveUrl: null,
            createdAt: now
          }
        ]
      }
    ];
    const t = task({ state: "done", verify: "screenshots" });
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      const json = (data: unknown) =>
        new Response(JSON.stringify(data), { status: 200, headers: { "Content-Type": "application/json" } });
      if (url === "/api/tasks" && method === "GET") return json({ tasks: [t] });
      if (url === "/api/settings/agents") return json({ defaultProviderId: "claude", defaultModels: {} });
      if (url.startsWith("/api/providers/")) return json({ providerId: "claude", availableCommands: [], modes: [], configOptions: [] });
      if (url === "/api/skills") return json({ skills: [], skillsRootConfigured: true });
      if (url === `/api/tasks/${t.id}` && method === "GET") return json({ task: t, body: "## Goal\nDone\n", runs: [], verifications });
      if (url === "/api/verification/jobs/job-1/retry-drive" && method === "POST") {
        verifications = [
          {
            ...verifications[0]!,
            driveStatus: "uploaded",
            driveFolderUrl: "https://drive.google.com/drive/folders/folder-ok",
            driveError: null
          }
        ];
        return json(verifications[0]);
      }
      return json({});
    });

    render(<TasksPanel repos={[{ name: "intro-hub" }]} providers={[...providers]} />);
    fireEvent.click(await screen.findByRole("button", { name: "Landing page" }));

    const verifSection = await screen.findByLabelText("Verification");
    expect(within(verifSection).getByText("Playwright: passed")).toBeTruthy();
    expect(within(verifSection).getByText("Token expired (invalid_grant)")).toBeTruthy();

    fireEvent.click(within(verifSection).getByRole("button", { name: "Retry Drive upload" }));
    const link = await within(verifSection).findByRole("link", { name: "Google Drive folder" });
    expect(link).toHaveAttribute("href", "https://drive.google.com/drive/folders/folder-ok");
  });

  it("opens PRD and verification screenshot thumbnails in MediaLightbox instead of navigating away", async () => {
    const t = task({ state: "done", verify: "screenshots" });
    const verifications: VerificationJobRecord[] = [
      {
        id: "job-1",
        sessionId: "sess-1",
        taskId: t.id,
        repoName: "intro-hub",
        kind: "screenshots",
        state: "passed",
        commitSha: "abcdef1234",
        steps: [{ name: "Playwright", status: "passed", durationMs: 800, detail: "" }],
        error: null,
        driveStatus: "uploaded",
        driveFolderUrl: "https://drive.google.com/drive/folders/folder-ok",
        driveError: null,
        createdAt: now,
        startedAt: now,
        endedAt: now,
        media: [
          {
            id: "m-1",
            jobId: "job-1",
            kind: "screenshot",
            filename: "home.png",
            sizeBytes: 1234,
            url: "/api/verification/media/m-1",
            driveUrl: "https://drive.google.com/file/d/abc/view",
            createdAt: now
          },
          {
            id: "m-2",
            jobId: "job-1",
            kind: "video",
            filename: "walkthrough.webm",
            sizeBytes: 5678,
            url: "/api/verification/media/m-2",
            driveUrl: "https://drive.google.com/file/d/vid/view",
            createdAt: now
          }
        ]
      }
    ];
    const images = [{ name: "mockup.png", url: "/api/tasks/images/mockup.png", sizeBytes: 512 }];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const json = (data: unknown) =>
        new Response(JSON.stringify(data), { status: 200, headers: { "Content-Type": "application/json" } });
      if (url === "/api/tasks") return json({ tasks: [t] });
      if (url === "/api/settings/agents") return json({ defaultProviderId: "claude", defaultModels: {} });
      if (url.startsWith("/api/providers/")) return json({ providerId: "claude", availableCommands: [], modes: [], configOptions: [] });
      if (url === "/api/skills") return json({ skills: [], skillsRootConfigured: true });
      if (url === `/api/tasks/${t.id}`) return json({ task: t, body: "## Goal\nDone\n", runs: [], verifications, images });
      return json({});
    });

    render(<TasksPanel repos={[{ name: "intro-hub" }]} providers={[...providers]} />);
    fireEvent.click(await screen.findByRole("button", { name: "Landing page" }));

    const prdTrigger = await screen.findByRole("button", { name: "Inspect PRD image mockup.png" });
    fireEvent.click(prdTrigger);
    expect(await screen.findByRole("dialog", { name: "Image preview: mockup.png" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    const verifTrigger = screen.getByRole("button", { name: "Inspect screenshot home.png" });
    expect(verifTrigger.closest("a")).toBeNull();
    fireEvent.click(verifTrigger);
    expect(await screen.findByRole("dialog", { name: "Image preview: home.png" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open in Drive" })).toHaveAttribute(
      "href",
      "https://drive.google.com/file/d/abc/view"
    );
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    const videoTrigger = screen.getByRole("button", { name: "Play recording walkthrough.webm" });
    fireEvent.click(videoTrigger);
    const videoDialog = await screen.findByRole("dialog", { name: "Video preview: walkthrough.webm" });
    expect(videoDialog.querySelector("video")).toHaveAttribute("src", "/api/verification/media/m-2");
    expect(screen.getByRole("link", { name: "Open in Drive" })).toHaveAttribute(
      "href",
      "https://drive.google.com/file/d/vid/view"
    );
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });
});
