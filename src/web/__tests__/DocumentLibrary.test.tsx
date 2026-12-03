// @vitest-environment jsdom

import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DocumentSearchItem, ProviderSummary, TaskRecord } from "../../shared/chat.js";
import { DocumentLibrary } from "../DocumentLibrary.js";

const now = "2026-12-03T06:50:00.000Z";

const providers: ProviderSummary[] = [
  {
    id: "claude",
    displayName: "Claude Code",
    transport: "acp",
    isDefault: true,
    supportsSettings: true,
    supportsSlashCommands: true,
    supportsQuota: true
  }
];

function makeDoc(overrides: Partial<DocumentSearchItem> = {}): DocumentSearchItem {
  return {
    id: "doc-1",
    zone: "notes",
    relativePath: "notes/architecture.md",
    title: "Architecture Notes",
    filename: "architecture.md",
    mimeType: "text/markdown",
    extension: ".md",
    sizeBytes: 512,
    sha256: "abc",
    extractionStatus: "indexed",
    archivedAt: null,
    createdAt: now,
    updatedAt: now,
    snippet: "Zero-trust gateway notes",
    rank: null,
    task: null,
    ...overrides
  };
}

function makeTaskRecord(overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id: "task-1",
    path: "tasks/fix-auth.md",
    title: "Fix Auth Redirect",
    agent: "claude",
    model: null,
    repo: "intro-hub",
    branch: null,
    context: [],
    labels: ["bug"],
    verify: "none",
    autonomy: "ask",
    autoRun: false,
    state: "draft",
    attempts: 0,
    nextAttemptAt: null,
    lastError: null,
    archivedAt: null,
    createdAt: now,
    updatedAt: now,
    ...overrides
  };
}

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" }
  });
}

describe("DocumentLibrary (reworked UI)", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("renders compact control bar, unified rows with task badges, and keeps upload collapsed initially", async () => {
    const docs: DocumentSearchItem[] = [
      makeDoc(),
      makeDoc({
        id: "doc-task-done",
        zone: "tasks",
        relativePath: "tasks/ship-ui.md",
        title: "Ship UI Polish",
        filename: "ship-ui.md",
        snippet: "Updated sidebar layout",
        task: {
          id: "t-done",
          state: "done",
          autoRun: true,
          repo: "intro-hub",
          agent: "claude",
          model: null,
          labels: ["ui"],
          attempts: 1,
          lastError: null,
          latestSessionId: "sess-done"
        }
      }),
      makeDoc({
        id: "doc-task-failed",
        zone: "tasks",
        relativePath: "tasks/fix-api.md",
        title: "Fix API Retry",
        filename: "fix-api.md",
        snippet: "Handle 429 cleanly",
        task: {
          id: "t-failed",
          state: "failed",
          autoRun: false,
          repo: "intro-hub",
          agent: "claude",
          model: null,
          labels: [],
          attempts: 1,
          lastError: "Timeout",
          latestSessionId: null
        }
      })
    ];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith("/api/documents")) {
        return json({ documents: docs, totalBytes: 1536, maxFileBytes: 25_000_000, maxTotalBytes: 500_000_000 });
      }
      return json({}, 404);
    });

    const user = userEvent.setup();
    render(
      <DocumentLibrary
        open
        hasActiveSession
        repos={[{ name: "intro-hub" }]}
        providers={providers}
        onClose={vi.fn()}
        onAttachToChat={vi.fn()}
      />
    );

    const dialog = await screen.findByRole("dialog", { name: "Document Library" });
    expect(within(dialog).getByLabelText("Search documents")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "New note" })).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Upload file" })).toBeInTheDocument();
    expect(within(dialog).queryByLabelText("Upload document")).not.toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "Download template" })).not.toBeInTheDocument();

    expect(await within(dialog).findByText("Architecture Notes")).toBeInTheDocument();
    expect(within(dialog).getByText("Ship UI Polish")).toBeInTheDocument();
    expect(within(dialog).getByText("Fix API Retry")).toBeInTheDocument();
    expect(within(dialog).getByText("Note")).toBeInTheDocument();
    expect(within(dialog).getByText("Done")).toBeInTheDocument();
    expect(within(dialog).getByText("Failed")).toBeInTheDocument();

    await user.click(within(dialog).getByRole("button", { name: "Upload file" }));
    expect(within(dialog).getByLabelText("Upload document")).toBeInTheDocument();
  });

  it("creates a new Agent Task with Auto-run and returns to the list without template boilerplate", async () => {
    const calls: Array<{ method: string; url: string; body?: unknown }> = [];
    let docs: DocumentSearchItem[] = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ method, url, body });

      if (url.startsWith("/api/documents")) {
        return json({ documents: docs, totalBytes: 0, maxFileBytes: 25_000_000, maxTotalBytes: 500_000_000 });
      }
      if (url === "/api/settings/agents") {
        return json({ defaultProviderId: "claude", defaultModels: {} });
      }
      if (url.startsWith("/api/providers/")) {
        return json({ providerId: "claude", availableCommands: [], modes: [], configOptions: [] });
      }
      if (url === "/api/skills") {
        return json({ skills: [], skillsRootConfigured: true });
      }
      if (url === "/api/tasks" && method === "POST") {
        const created = makeTaskRecord({ id: "t-created", title: body.fields.title });
        docs = [
          makeDoc({
            id: "doc-created",
            zone: "tasks",
            relativePath: created.path,
            title: created.title,
            filename: "new.md",
            snippet: "Build webhook receiver",
            task: {
              id: created.id,
              state: "draft",
              autoRun: false,
              repo: created.repo,
              agent: created.agent,
              model: null,
              labels: [],
              attempts: 0,
              lastError: null,
              latestSessionId: null
            }
          })
        ];
        return json({ task: created, body: body.body, runs: [], verifications: [], images: [] }, 201);
      }
      if (url === "/api/tasks/t-created" && method === "PATCH") {
        docs = docs.map((d) =>
          d.task ? { ...d, task: { ...d.task, state: "queued", autoRun: true } } : d
        );
        return json({ task: makeTaskRecord({ id: "t-created", autoRun: true, state: "queued" }) });
      }
      return json({}, 404);
    });

    const user = userEvent.setup();
    render(
      <DocumentLibrary
        open
        hasActiveSession={false}
        repos={[{ name: "intro-hub" }]}
        providers={providers}
        onClose={vi.fn()}
        onAttachToChat={vi.fn()}
      />
    );

    const dialog = await screen.findByRole("dialog", { name: "Document Library" });
    await user.click(within(dialog).getByRole("button", { name: "New note" }));

    const editor = await within(dialog).findByLabelText("Markdown editor");
    expect(editor).toHaveValue("");
    expect(within(dialog).queryByRole("button", { name: "History" })).not.toBeInTheDocument();

    await user.type(within(dialog).getByLabelText("Title"), "Webhook Receiver");
    await user.click(within(dialog).getByRole("checkbox", { name: "Agent task" }));

    const autoRunBox = within(dialog).getByRole("checkbox", { name: "Run automatically" });
    expect(autoRunBox).toBeChecked();

    await user.type(editor, "## Goal\nBuild webhook receiver");
    await user.click(within(dialog).getByRole("button", { name: "Create & Run" }));

    await waitFor(() => {
      expect(calls.some((c) => c.method === "POST" && c.url === "/api/tasks")).toBe(true);
      expect(
        calls.some(
          (c) =>
            c.method === "PATCH" &&
            c.url === "/api/tasks/t-created" &&
            (c.body as { autoRun?: boolean }).autoRun === true
        )
      ).toBe(true);
    });

    expect(await within(dialog).findByText("Webhook Receiver")).toBeInTheDocument();
    expect(within(dialog).getByText("Queued")).toBeInTheDocument();
  });

  it("opens Done tasks as read-only and supports Duplicate, Archive, and Note deletion via row menu", async () => {
    const calls: Array<{ method: string; url: string; body?: unknown }> = [];
    const doneDoc = makeDoc({
      id: "doc-done",
      zone: "tasks",
      relativePath: "tasks/done-task.md",
      title: "Done Task",
      filename: "done-task.md",
      task: {
        id: "t-done",
        state: "done",
        autoRun: true,
        repo: "intro-hub",
        agent: "claude",
        model: null,
        labels: [],
        attempts: 1,
        lastError: null,
        latestSessionId: "sess-1"
      }
    });
    const noteDoc = makeDoc({
      id: "doc-note",
      relativePath: "notes/backlog.md",
      title: "Backlog Idea",
      filename: "backlog.md"
    });
    let docs: DocumentSearchItem[] = [doneDoc, noteDoc];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ method, url, body });

      if (url.startsWith("/api/documents/notes/backlog.md") && method === "DELETE") {
        docs = docs.filter((d) => d.id !== "doc-note");
        return json({ deleted: true, relativePath: "notes/backlog.md", totalBytes: 512 });
      }
      if (url === "/api/documents/doc-done" && method === "PATCH") {
        docs = docs.filter((d) => d.id !== "doc-done");
        return json({ document: { ...doneDoc, archivedAt: now } });
      }
      if (url.startsWith("/api/documents")) {
        return json({ documents: docs, totalBytes: 1024, maxFileBytes: 25_000_000, maxTotalBytes: 500_000_000 });
      }
      if (url === "/api/tasks/t-done" && method === "GET") {
        return json({
          task: makeTaskRecord({ id: "t-done", title: "Done Task", state: "done", autoRun: true }),
          body: "## Goal\nFinished work.\n",
          runs: [],
          verifications: [],
          images: []
        });
      }
      if (url === "/api/settings/agents") {
        return json({ defaultProviderId: "claude", defaultModels: {} });
      }
      if (url.startsWith("/api/providers/")) {
        return json({ providerId: "claude", availableCommands: [], modes: [], configOptions: [] });
      }
      if (url === "/api/skills") {
        return json({ skills: [], skillsRootConfigured: true });
      }
      return json({}, 404);
    });

    const user = userEvent.setup();
    render(
      <DocumentLibrary
        open
        hasActiveSession
        repos={[{ name: "intro-hub" }]}
        providers={providers}
        onOpenSession={vi.fn()}
        onClose={vi.fn()}
        onAttachToChat={vi.fn()}
      />
    );

    const dialog = await screen.findByRole("dialog", { name: "Document Library" });

    // Clicking Done task opens read-only mode (no Save button, shows Duplicate)
    await user.click(await within(dialog).findByRole("button", { name: "Open Done Task" }));
    expect(await within(dialog).findByText(/Completed tasks are locked/i)).toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: /^Save/i })).not.toBeInTheDocument();

    // Duplicate opens editable draft
    await user.click(within(dialog).getByRole("button", { name: "Duplicate" }));
    expect(await within(dialog).findByLabelText("Title")).toHaveValue("Done Task (copy)");
    expect(within(dialog).getByRole("button", { name: "Create" })).toBeInTheDocument();

    // Return to list (duplicate is dirty so confirm discard)
    await user.click(within(dialog).getByRole("button", { name: "Back to list" }));
    await user.click(within(dialog).getByRole("button", { name: "Discard Edits" }));

    // Portaled row menu: Delete living note
    await user.click(await within(dialog).findByRole("button", { name: "Actions for Backlog Idea" }));
    const noteMenu = await screen.findByRole("menu", { name: "Actions for Backlog Idea" });
    await user.click(within(noteMenu).getByRole("menuitem", { name: "Delete" }));
    await user.click(within(dialog).getByRole("button", { name: "Confirm Delete" }));

    await waitFor(() => {
      expect(calls.some((c) => c.method === "DELETE" && c.url === "/api/documents/notes/backlog.md")).toBe(true);
      expect(within(dialog).queryByText("Backlog Idea")).not.toBeInTheDocument();
    });

    // Portaled row menu: Archive Done task
    await user.click(within(dialog).getByRole("button", { name: "Actions for Done Task" }));
    const taskMenu = await screen.findByRole("menu", { name: "Actions for Done Task" });
    await user.click(within(taskMenu).getByRole("menuitem", { name: "Archive" }));

    await waitFor(() => {
      expect(
        calls.some(
          (c) =>
            c.method === "PATCH" &&
            c.url === "/api/documents/doc-done" &&
            (c.body as { archived?: boolean }).archived === true
        )
      ).toBe(true);
    });
  });

  it("supports Brain filter, Distill to Brain menu item, and Image caption upload", async () => {
    const uploadedForms: FormData[] = [];
    const regularNote = makeDoc({ id: "doc-reg", relativePath: "notes/reg.md", title: "Regular Note" });
    const brainNote = makeDoc({
      id: "doc-brain",
      relativePath: "notes/brain/oracle.md",
      title: "Oracle Architecture",
      isBrainNote: true,
      brainKind: "decision",
      brainStatus: "active"
    });

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith("/api/documents/upload") && init?.method === "POST") {
        uploadedForms.push(init.body as FormData);
        return json({ document: makeDoc({ id: "doc-img", relativePath: "notes/mock.png", title: "Mockup" }) }, 201);
      }
      if (url.startsWith("/api/documents/notes/reg.md")) {
        return json({ document: regularNote, content: "Regular body text", history: [] });
      }
      if (url.startsWith("/api/documents")) {
        return json({
          documents: [regularNote, brainNote],
          totalBytes: 1024,
          maxFileBytes: 25 * 1024 * 1024,
          maxTotalBytes: 500 * 1024 * 1024
        });
      }
      return json({}, 404);
    });

    const onDistill = vi.fn();
    const user = userEvent.setup();
    render(
      <DocumentLibrary
        open
        hasActiveSession={false}
        repos={[{ name: "alpha" }]}
        providers={providers}
        onDistillToBrain={onDistill}
        onOpenSession={vi.fn()}
        onClose={vi.fn()}
        onAttachToChat={vi.fn()}
      />
    );

    const dialog = await screen.findByRole("dialog", { name: "Document Library" });
    await user.click(within(dialog).getByRole("button", { name: "Brain" }));
    expect(within(dialog).getByText("Oracle Architecture")).toBeInTheDocument();
    expect(within(dialog).getByText("Brain · decision")).toBeInTheDocument();
    expect(within(dialog).queryByText("Regular Note")).not.toBeInTheDocument();

    // Switch back to All and click Distill to Brain on Regular Note
    await user.click(within(dialog).getByRole("button", { name: "All" }));
    await user.click(await within(dialog).findByRole("button", { name: "Actions for Regular Note" }));
    const regMenu = await screen.findByRole("menu", { name: "Actions for Regular Note" });
    await user.click(within(regMenu).getByRole("menuitem", { name: "Distill to Brain" }));
    await waitFor(() => expect(onDistill).toHaveBeenCalledWith(regularNote, "Regular body text"));

    // Upload image shows caption field and posts caption in FormData
    await user.click(within(dialog).getByRole("button", { name: "Upload file" }));
    const fileInput = within(dialog).getByLabelText("Upload document") as HTMLInputElement;
    const imgFile = new File([new Uint8Array([1, 2, 3])], "arch-diagram.png", { type: "image/png" });
    await user.upload(fileInput, imgFile);
    const captionInput = await within(dialog).findByLabelText("Image caption");
    await user.type(captionInput, "Production VPC peering diagram");
    await user.click(within(dialog).getByRole("button", { name: "Upload" }));

    await waitFor(() => expect(uploadedForms).toHaveLength(1));
    expect(uploadedForms[0]!.get("caption")).toBe("Production VPC peering diagram");
  });
});
