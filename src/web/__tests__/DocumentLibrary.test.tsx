// @vitest-environment jsdom

import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DocumentSearchItem, ProviderSummary, TaskRecord } from "../../shared/chat.js";
import { DocumentLibrary } from "../DocumentLibrary.js";

vi.mock("../CodeMirrorViewer.js", () => import("./codeMirrorTextareaMock.js"));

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

    // The lazy editor replaces its loading fallback, so look it up again.
    await user.type(within(dialog).getByLabelText("Markdown editor"), "## Goal\nBuild webhook receiver");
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

    // Notes is the other half: regular notes only, Brain notes stay in their own tab.
    await user.click(within(dialog).getByRole("button", { name: "Notes" }));
    expect(await within(dialog).findByText("Regular Note")).toBeInTheDocument();
    expect(within(dialog).queryByText("Oracle Architecture")).not.toBeInTheDocument();

    // All still shows both.
    await user.click(within(dialog).getByRole("button", { name: "All" }));
    expect(await within(dialog).findByText("Oracle Architecture")).toBeInTheDocument();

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

  it("supports attaching, inserting, previewing, and saving images on living notes and promoting them to tasks", async () => {
    const calls: Array<{ method: string; url: string; body?: unknown }> = [];
    const imgName = "a1b2c3d4e5f60718.png";
    const imgUrl = `/api/documents/notes/images/${imgName}`;
    let docs: DocumentSearchItem[] = [];
    let savedNoteContent = "";
    let savedNoteImages: Array<{ name: string; url: string; sizeBytes?: number }> = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ method, url, body });

      if (url === "/api/documents/notes/images" && method === "POST") {
        return json({ image: { name: imgName, url: imgUrl, sizeBytes: 128 } }, 201);
      }
      if (url === "/api/documents/notes/visual-spec.md" && method === "PUT") {
        const reqBody = body as { content: string; title?: string; images?: string[] };
        savedNoteContent = reqBody.content;
        savedNoteImages = (reqBody.images ?? []).map((name) => ({ name, url: `/api/documents/notes/images/${name}`, sizeBytes: 128 }));
        const savedDoc = makeDoc({
          id: "doc-visual",
          relativePath: "notes/visual-spec.md",
          title: reqBody.title ?? "Visual Spec",
          filename: "visual-spec.md",
          snippet: reqBody.content
        });
        docs = [savedDoc];
        return json({
          document: savedDoc,
          content: savedNoteContent,
          commitHash: "11111112222222",
          changed: true,
          images: savedNoteImages
        });
      }
      if (url === "/api/documents/notes/visual-spec.md" && method === "GET") {
        return json({
          document: docs[0],
          content: savedNoteContent,
          commitHash: "11111112222222",
          commits: [{ hash: "11111112222222", shortHash: "1111111", message: "Save", author: "Relay", date: now }],
          images: savedNoteImages
        });
      }
      if (url === "/api/tasks" && method === "POST") {
        const reqBody = body as { fields: { title: string }; body: string; images?: string[] };
        return json({
          task: makeTaskRecord({ id: "t-promoted", title: reqBody.fields.title, repo: "intro-hub" }),
          body: reqBody.body,
          runs: [],
          verifications: [],
          images: (reqBody.images ?? []).map((name) => ({ name, url: `/api/tasks/images/${name}`, sizeBytes: 128 }))
        }, 201);
      }
      if (url === "/api/documents/notes/visual-spec.md" && method === "DELETE") {
        return json({ deleted: true, relativePath: "notes/visual-spec.md", totalBytes: 0 });
      }
      if (url.startsWith("/api/documents")) {
        return json({ documents: docs, totalBytes: 512, maxFileBytes: 25_000_000, maxTotalBytes: 500_000_000 });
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
    await user.click(within(dialog).getByRole("button", { name: "New note" }));

    await user.type(within(dialog).getByLabelText("Title"), "Visual Spec");
    const editor = within(dialog).getByLabelText("Markdown editor");
    await user.type(editor, "Architecture diagram:");

    const imageInput = within(dialog).getByLabelText("Add images to note") as HTMLInputElement;
    const pngFile = new File([new Uint8Array([137, 80, 78, 71])], "diagram.png", { type: "image/png" });
    await user.upload(imageInput, pngFile);

    const strip = await within(dialog).findByLabelText("Note images");
    expect(within(strip).getByText(imgName)).toBeInTheDocument();

    // Insert Markdown image reference and check Preview rendering
    await user.click(within(strip).getByRole("button", { name: `Insert ${imgName}` }));
    expect((editor as HTMLTextAreaElement).value).toContain(`![${imgName}](${imgUrl})`);

    await user.click(within(dialog).getByRole("button", { name: "Preview" }));
    const preview = await within(dialog).findByLabelText("Markdown preview");
    const renderedImg = within(preview).getByRole("img");
    expect(renderedImg).toHaveAttribute("src", imgUrl);

    // Save new note -> PUT includes images array and returns to list
    await user.click(within(dialog).getByRole("button", { name: "Create" }));
    await waitFor(() => {
      const putCall = calls.find((c) => c.method === "PUT" && c.url === "/api/documents/notes/visual-spec.md");
      expect(putCall?.body).toMatchObject({ images: [imgName] });
    });

    // Reopen saved note -> thumbnail reloads, then promote to Agent Task carrying image over
    await user.click(await within(dialog).findByRole("button", { name: "Open Visual Spec" }));
    expect(await within(dialog).findByLabelText("Note images")).toBeInTheDocument();
    await user.click(within(dialog).getByRole("checkbox", { name: "Agent task" }));
    // Uncheck Run automatically to create draft cleanly
    await user.click(within(dialog).getByRole("checkbox", { name: "Run automatically" }));
    await user.click(within(dialog).getByRole("button", { name: "Save" }));

    await waitFor(() => {
      const taskCreate = calls.find((c) => c.method === "POST" && c.url === "/api/tasks");
      expect(taskCreate?.body).toMatchObject({ images: [imgName] });
    });
  });

  it("bundles .md and image files in the upload form for notes", async () => {
    const imgName = "f0e1d2c3b4a59687.png";
    const capturedFormImages: string[] = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";

      if (url === "/api/documents/notes/images" && method === "POST") {
        return json({ image: { name: imgName, url: `/api/documents/notes/images/${imgName}`, sizeBytes: 64 } }, 201);
      }
      if (url === "/api/documents/upload" && method === "POST") {
        const form = init?.body as FormData;
        const imagesField = form.get("images");
        if (typeof imagesField === "string") {
          capturedFormImages.push(imagesField);
        }
        return json(
          {
            document: makeDoc({ id: "doc-bundled", title: "Bundled Spec", filename: "bundled.md", relativePath: "notes/bundled.md" }),
            totalBytes: 256,
            maxFileBytes: 25_000_000,
            maxTotalBytes: 500_000_000,
            images: [{ name: imgName, url: `/api/documents/notes/images/${imgName}`, sizeBytes: 64 }]
          },
          201
        );
      }
      if (url.startsWith("/api/documents")) {
        return json({ documents: [], totalBytes: 0, maxFileBytes: 25_000_000, maxTotalBytes: 500_000_000 });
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
    await user.click(within(dialog).getByRole("button", { name: "Upload file" }));

    const fileInput = within(dialog).getByLabelText("Upload document") as HTMLInputElement;
    const mdFile = new File(["# Bundled Spec\nHello\n"], "bundled.md", { type: "text/markdown" });
    const pngFile = new File([new Uint8Array([137, 80, 78, 71])], "shot.png", { type: "image/png" });
    await user.upload(fileInput, [mdFile, pngFile]);

    expect(within(dialog).getByText(/2 files selected/i)).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Upload" }));

    expect(await within(dialog).findByText('Uploaded "Bundled Spec" with 1 image.')).toBeInTheDocument();
    expect(capturedFormImages).toEqual([JSON.stringify([imgName])]);
  });
});
