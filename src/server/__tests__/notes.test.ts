import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  GetTaskResponse,
  ListDocumentsResponse,
  NoteDiffResponse,
  NoteHistoryResponse,
  NoteRecordResponse,
  RevertNoteResponse,
  SaveNoteResponse,
  SessionEvent,
  UploadDocumentResponse,
  UploadNoteImageResponse
} from "../../shared/chat.js";
import { createRelayApp } from "../app.js";
import { loadSandboxConfig, type ServerConfig } from "../config.js";
import { createDatabase } from "../db.js";
import {
  computeProposedNoteDiff,
  NoteError,
  parseNoteFrontMatterImages,
  saveLivingNote,
  serializeNoteWithImages
} from "../notes.js";
import { buildDockerSandboxArgs } from "../sandboxLauncher.js";

const AUTH_HEADERS = {
  "Tailscale-User-Login": "owner@example.com"
};

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createTestConfig(reposRoot: string, uploadedDocsRoot: string): ServerConfig {
  return {
    host: "127.0.0.1",
    port: 8787,
    dbPath: ":memory:",
    reposRoot,
    auth: {
      allowedTailscaleUser: "owner@example.com",
      isProduction: false,
      devAuthBypass: false,
      devAuthUser: "dev@local.tailnet"
    },
    runtimeMode: "fake-acp",
    sandbox: {
      ...loadSandboxConfig({}),
      contextRoot: makeTempDir("relay-notes-context-"),
      uploadedDocsRoot
    }
  };
}

function createSseReader(response: Response) {
  const body = response.body;
  if (!body) {
    throw new Error("Expected SSE stream");
  }
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const events: SessionEvent[] = [];
  let scanFrom = 0;

  const drainBuffer = () => {
    let idx = buffer.indexOf("\n\n");
    while (idx !== -1) {
      const block = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      idx = buffer.indexOf("\n\n");
      const dataLines = block
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim());
      if (dataLines.length > 0) {
        events.push(JSON.parse(dataLines.join("\n")) as SessionEvent);
      }
    }
  };

  return {
    async readUntil(predicate: (all: SessionEvent[], latest: SessionEvent) => boolean): Promise<SessionEvent[]> {
      while (true) {
        drainBuffer();
        for (let i = scanFrom; i < events.length; i += 1) {
          if (predicate(events, events[i]!)) {
            scanFrom = i + 1;
            return events;
          }
        }
        const { done, value } = await reader.read();
        if (done) {
          return events;
        }
        buffer += decoder.decode(value, { stream: true });
      }
    },
    async close() {
      await reader.cancel().catch(() => {});
    }
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Living Markdown Notes (notes/), Git snapshots, and Tier-2 AI Diff Approvals", () => {
  it("auto-initializes notes/.git, rejects non-.md/escapes/dotfiles, commits snapshots, refreshes FTS5, and reverts history", async () => {
    const baseDir = makeTempDir("relay-notes-unit-");
    const reposRoot = path.join(baseDir, "repos");
    const uploadedDocsRoot = path.join(baseDir, "uploaded_documents");
    fs.mkdirSync(path.join(reposRoot, "alpha", ".git"), { recursive: true });
    fs.mkdirSync(uploadedDocsRoot, { recursive: true });

    const outsideSecret = path.join(baseDir, "outside.md");
    fs.writeFileSync(outsideSecret, "# Outside\n", "utf8");

    const db = createDatabase(":memory:");
    const app = createRelayApp({
      config: createTestConfig(reposRoot, uploadedDocsRoot),
      db
    });

    try {
      // Non-.md rejected with 415
      const badExtRes = await app.request("/api/documents/notes/script.sh", {
        method: "PUT",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "echo hi\n" })
      });
      expect(badExtRes.status).toBe(415);

      // Hidden dotfile rejected with 403
      const dotRes = await app.request("/api/documents/notes/.env.md", {
        method: "PUT",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "SECRET=1\n" })
      });
      expect(dotRes.status).toBe(403);

      // Save first snapshot via HTTP PUT
      const save1Res = await app.request("/api/documents/notes/architecture.md", {
        method: "PUT",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({
          content: "# Architecture\nInitial zero-trust gateway design.\n",
          commitMessage: "Create architecture note"
        })
      });
      expect(save1Res.status).toBe(200);
      const save1 = (await save1Res.json()) as SaveNoteResponse;
      expect(save1.changed).toBe(true);
      expect(save1.commitHash).toMatch(/^[0-9a-f]{40}$/);
      expect(fs.existsSync(path.join(uploadedDocsRoot, "notes", ".git"))).toBe(true);

      // Symlink escape rejected cleanly inside notes/
      fs.symlinkSync(outsideSecret, path.join(uploadedDocsRoot, "notes", "escape.md"));
      await expect(
        saveLivingNote({
          db,
          uploadedDocsRoot,
          notePath: "escape.md",
          content: "# Escape attempt"
        })
      ).rejects.toMatchObject({ status: 403 } satisfies Partial<NoteError>);

      // Save second snapshot updates content and FTS5 index
      const save2Res = await app.request("/api/documents/notes/architecture.md", {
        method: "PUT",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({
          content: "# Architecture\nAdded Kubernetes multi-cluster notes.\n",
          commitMessage: "Add cluster notes"
        })
      });
      expect(save2Res.status).toBe(200);
      const save2 = (await save2Res.json()) as SaveNoteResponse;
      expect(save2.commitHash).not.toBe(save1.commitHash);

      const searchAfterSave2 = await app.request("/api/documents?q=Kubernetes&zone=notes", {
        headers: AUTH_HEADERS
      });
      const listBody = (await searchAfterSave2.json()) as ListDocumentsResponse;
      expect(listBody.documents.map((item) => item.relativePath)).toEqual(["notes/architecture.md"]);

      // History + Diff
      const historyRes = await app.request("/api/documents/notes-history?path=notes/architecture.md", {
        headers: AUTH_HEADERS
      });
      expect(historyRes.status).toBe(200);
      const historyBody = (await historyRes.json()) as NoteHistoryResponse;
      expect(historyBody.commits.map((c) => c.message)).toEqual([
        "Add cluster notes",
        "Create architecture note"
      ]);

      const diffRes = await app.request(
        `/api/documents/notes-diff?path=notes/architecture.md&commit=${save2.commitHash}`,
        { headers: AUTH_HEADERS }
      );
      expect(diffRes.status).toBe(200);
      const diffBody = (await diffRes.json()) as NoteDiffResponse;
      expect(diffBody.unifiedDiff).toContain("+Added Kubernetes multi-cluster notes.");

      // Revert back to save1 snapshot -> updates file, Git history, and FTS5
      const revertRes = await app.request("/api/documents/notes-revert", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({
          path: "notes/architecture.md",
          commitHash: save1.commitHash
        })
      });
      expect(revertRes.status).toBe(200);
      const reverted = (await revertRes.json()) as RevertNoteResponse;
      expect(reverted.content).toContain("Initial zero-trust gateway design.");
      expect(reverted.commits).toHaveLength(3);

      const loadedRes = await app.request("/api/documents/notes/architecture.md", {
        headers: AUTH_HEADERS
      });
      const loaded = (await loadedRes.json()) as NoteRecordResponse;
      expect(loaded.content).toBe(reverted.content);

      const postRevertSearch = await app.request("/api/documents?q=Kubernetes&zone=notes", {
        headers: AUTH_HEADERS
      });
      const postRevertList = (await postRevertSearch.json()) as ListDocumentsResponse;
      expect(postRevertList.documents).toEqual([]);

      // Delete living note -> removes disk file, SQLite/FTS5 index, and commits removal in notes/.git
      const deleteRes = await app.request("/api/documents/notes/architecture.md", {
        method: "DELETE",
        headers: AUTH_HEADERS
      });
      expect(deleteRes.status).toBe(200);
      expect(fs.existsSync(path.join(uploadedDocsRoot, "notes", "architecture.md"))).toBe(false);
      expect(db.getDocumentByRelativePath("notes/architecture.md")).toBeNull();
      const postDeleteSearch = await app.request("/api/documents?q=gateway&zone=notes", {
        headers: AUTH_HEADERS
      });
      expect(((await postDeleteSearch.json()) as ListDocumentsResponse).documents).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("gates AI-proposed notes/ edits behind Tier-2 approval without touching disk prematurely and auto-denies originals/ writes", async () => {
    const baseDir = makeTempDir("relay-notes-tier2-");
    const reposRoot = path.join(baseDir, "repos");
    const uploadedDocsRoot = path.join(baseDir, "uploaded_documents");
    fs.mkdirSync(path.join(reposRoot, "alpha", ".git"), { recursive: true });
    fs.mkdirSync(path.join(uploadedDocsRoot, "originals"), { recursive: true });
    fs.writeFileSync(path.join(uploadedDocsRoot, "originals", "immutable.md"), "# Immutable\n", "utf8");

    const db = createDatabase(":memory:");
    const config = createTestConfig(reposRoot, uploadedDocsRoot);
    await saveLivingNote({
      db,
      uploadedDocsRoot,
      notePath: "career-log.md",
      content: "# Career Log\n- Initial entry\n",
      commitMessage: "Seed career log"
    });

    const app = createRelayApp({ config, db });

    try {
      // Confirm sandbox docker mount stays strictly :ro on uploaded_documents
      const dockerArgs = buildDockerSandboxArgs(
        {
          reposRoot,
          contextRoot: config.sandbox!.contextRoot,
          uploadedDocsRoot
        },
        "alpha"
      );
      expect(dockerArgs).toContain(`${path.resolve(uploadedDocsRoot)}:/workspace/uploaded_documents:ro`);

      // Compute diff preview alone never writes to disk
      const previewOnly = computeProposedNoteDiff(
        uploadedDocsRoot,
        "career-log.md",
        "# Career Log\n- Preview only\n"
      );
      expect(previewOnly.unifiedDiff).toContain("+ - Preview only".replace(" ", ""));
      expect(fs.readFileSync(path.join(uploadedDocsRoot, "notes", "career-log.md"), "utf8")).toBe(
        "# Career Log\n- Initial entry\n"
      );

      // Start read-only session attached to notes/career-log.md
      const createRes = await app.request("/api/sessions", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({
          repoName: null,
          mode: "plan",
          attachedResources: [
            { zone: "uploaded_documents", path: "notes/career-log.md", kind: "file" },
            { zone: "uploaded_documents", path: "originals/immutable.md", kind: "file" }
          ]
        })
      });
      expect(createRes.status).toBe(201);
      const { session } = (await createRes.json()) as { session: { id: string } };

      const eventsRes = await app.request(`/api/sessions/${session.id}/events`, {
        headers: AUTH_HEADERS
      });
      const sse = createSseReader(eventsRes);

      const msg1Res = await app.request(`/api/sessions/${session.id}/messages`, {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "[PROPOSE_NOTE_DIFF] [WRITE_ORIGINALS_DENY]" })
      });
      expect(msg1Res.status).toBe(202);

      // Wait for Tier-2 approval request event
      const pendingEvents = await sse.readUntil((_all, latest) => latest.type === "approval_required");
      const approvalEvt = pendingEvents.find((evt) => evt.type === "approval_required");
      expect(approvalEvt).toBeDefined();
      if (approvalEvt?.type !== "approval_required") {
        throw new Error("Expected approval_required event");
      }

      expect(approvalEvt.payload.approval.tier).toBe(2);
      const proposal = approvalEvt.payload.approval.detail.noteProposal as {
        relativePath: string;
        unifiedDiff: string;
      };
      expect(proposal.relativePath).toBe("notes/career-log.md");
      expect(proposal.unifiedDiff).toContain("+- Shipped Phase 3 Living Notes");

      // While pending, disk has NOT been touched!
      expect(fs.readFileSync(path.join(uploadedDocsRoot, "notes", "career-log.md"), "utf8")).toBe(
        "# Career Log\n- Initial entry\n"
      );

      // Tap Approve -> Relay writes note, auto-commits snapshot, re-indexes FTS5
      const approveRes = await app.request(
        `/api/sessions/${session.id}/approvals/${approvalEvt.payload.approval.id}`,
        {
          method: "POST",
          headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
          body: JSON.stringify({ decision: "approve" })
        }
      );
      expect(approveRes.status).toBe(200);

      const postEvents = await sse.readUntil((_all, latest) => latest.type === "turn_done");
      const doneEvt = postEvents.find((evt) => evt.type === "turn_done");
      expect(doneEvt?.type).toBe("turn_done");
      if (doneEvt?.type === "turn_done") {
        expect(doneEvt.payload.message.content).toContain("NoteProposal=selected:allow_once");
        // originals/ write was silently auto-denied without prompting
        expect(doneEvt.payload.message.content).toContain("OriginalsWrite=selected:reject_once");
      }

      // Disk, Git history, FTS5 all updated cleanly
      expect(fs.readFileSync(path.join(uploadedDocsRoot, "notes", "career-log.md"), "utf8")).toContain(
        "Shipped Phase 3 Living Notes"
      );
      // The startup migration moved the legacy originals/ file into notes/ (no PRD front matter),
      // the old attached path still resolved, and the agent's write was still refused.
      expect(fs.readFileSync(path.join(uploadedDocsRoot, "notes", "immutable.md"), "utf8")).toBe(
        "# Immutable\n"
      );
      expect(fs.existsSync(path.join(uploadedDocsRoot, "originals"))).toBe(false);
      expect(db.searchDocuments("Shipped", { zone: "notes" })).toHaveLength(1);

      const gitLog = execFileSync("git", ["log", "--oneline", "-n", "2"], {
        cwd: path.join(uploadedDocsRoot, "notes"),
        encoding: "utf8"
      });
      expect(gitLog).toContain("AI-approved note update: career-log.md");

      // Ensure active turn map has cleared before launching second turn
      for (let attempt = 0; attempt < 20; attempt += 1) {
        const sRes = await app.request(`/api/sessions/${session.id}`, { headers: AUTH_HEADERS });
        const sBody = (await sRes.json()) as { activeTurn: boolean };
        if (!sBody.activeTurn) {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }

      // Now test DENY path: update note first, propose diff again, then deny -> disk stays unchanged
      await saveLivingNote({
        db,
        uploadedDocsRoot,
        notePath: "career-log.md",
        content: "# Career Log\n- Before denied edit\n",
        commitMessage: "Reset before deny test"
      });
      const msg2Res = await app.request(`/api/sessions/${session.id}/messages`, {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "[PROPOSE_NOTE_DIFF]" })
      });
      expect(msg2Res.status).toBe(202);
      const pending2 = await sse.readUntil((_all, latest) => latest.type === "approval_required");
      const evt2 = [...pending2].reverse().find((evt) => evt.type === "approval_required");
      if (evt2?.type !== "approval_required") {
        throw new Error("Expected second approval_required event");
      }
      await app.request(`/api/sessions/${session.id}/approvals/${evt2.payload.approval.id}`, {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ decision: "deny" })
      });
      await sse.readUntil((_all, latest) => latest.type === "turn_done");
      await sse.close();
      expect(fs.readFileSync(path.join(uploadedDocsRoot, "notes", "career-log.md"), "utf8")).toBe(
        "# Career Log\n- Before denied edit\n"
      );
    } finally {
      db.close();
    }
  });
});

// A valid 1x1 PNG for note/task image upload integration tests.
const PNG_1PX = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64"
);

describe("Living Note images (notes/_images/)", () => {
  it("uploads and serves note images, persists them in front matter cleanly, keeps FTS clean, and reverts snapshots", async () => {
    const baseDir = makeTempDir("relay-note-images-");
    const reposRoot = path.join(baseDir, "repos");
    const uploadedDocsRoot = path.join(baseDir, "uploaded_documents");
    fs.mkdirSync(path.join(reposRoot, "alpha", ".git"), { recursive: true });
    fs.mkdirSync(uploadedDocsRoot, { recursive: true });

    const db = createDatabase(":memory:");
    const app = createRelayApp({ config: createTestConfig(reposRoot, uploadedDocsRoot), db });

    try {
      // Non-image rejected
      const badMime = await app.request("/api/documents/notes/images", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "text/plain", "X-Filename": "not-image.txt" },
        body: "plain"
      });
      expect(badMime.status).toBe(400);

      // Reserved _images folder rejected for Markdown note paths
      const reservedRes = await app.request("/api/documents/notes/_images/bad.md", {
        method: "PUT",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "# nope\n" })
      });
      expect(reservedRes.status).toBe(403);

      // Valid image upload stored in notes/_images/
      const upRes = await app.request("/api/documents/notes/images", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "image/png", "X-Filename": "wireframe.png" },
        body: PNG_1PX
      });
      expect(upRes.status).toBe(201);
      const { image } = (await upRes.json()) as UploadNoteImageResponse;
      expect(image.name).toMatch(/^[a-f0-9]{16}\.png$/);
      expect(image.url).toBe(`/api/documents/notes/images/${image.name}`);
      expect(fs.existsSync(path.join(uploadedDocsRoot, "notes", "_images", image.name))).toBe(true);

      const getImgRes = await app.request(image.url, { headers: AUTH_HEADERS });
      expect(getImgRes.status).toBe(200);
      expect(getImgRes.headers.get("content-type")).toBe("image/png");
      expect(getImgRes.headers.get("x-content-type-options")).toBe("nosniff");
      expect(getImgRes.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
      expect((await app.request("/api/documents/notes/images/..%2Fsecret.png", { headers: AUTH_HEADERS })).status).toBe(404);

      // Save note with attached image + bogus hash (bogus dropped)
      const save1Res = await app.request("/api/documents/notes/design.md", {
        method: "PUT",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({
          title: "Design Wireframe",
          content: "# Design Wireframe\nSee layout attached.\n",
          images: [image.name, "0000000000000000.png"],
          commitMessage: "Add design note with image"
        })
      });
      expect(save1Res.status).toBe(200);
      const save1 = (await save1Res.json()) as SaveNoteResponse;
      expect(save1.content).toBe("# Design Wireframe\nSee layout attached.\n");
      expect(save1.images?.map((item) => item.name)).toEqual([image.name]);

      const rawDiskV1 = fs.readFileSync(path.join(uploadedDocsRoot, "notes", "design.md"), "utf8");
      expect(rawDiskV1).toContain(`images: [_images/${image.name}]`);
      expect(parseNoteFrontMatterImages(rawDiskV1)).toEqual({
        body: "# Design Wireframe\nSee layout attached.\n",
        images: [image.name]
      });

      // FTS indexes body text, not front-matter image metadata
      expect(db.searchDocuments("wireframe", { zone: "notes" })).toHaveLength(1);
      expect(db.searchDocuments(image.name.split(".")[0]!, { zone: "notes" })).toEqual([]);

      // GET note returns clean content and image refs
      const getNoteRes = await app.request("/api/documents/notes/design.md", { headers: AUTH_HEADERS });
      expect(getNoteRes.status).toBe(200);
      const loadedNote = (await getNoteRes.json()) as NoteRecordResponse;
      expect(loadedNote.content).toBe("# Design Wireframe\nSee layout attached.\n");
      expect(loadedNote.images?.map((item) => item.name)).toEqual([image.name]);

      // Clear images on save v2 -> strips front matter cleanly
      const save2Res = await app.request("/api/documents/notes/design.md", {
        method: "PUT",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({
          title: "Design Wireframe",
          content: "# Design Wireframe\nUpdated text without images.\n",
          images: []
        })
      });
      expect(save2Res.status).toBe(200);
      const save2 = (await save2Res.json()) as SaveNoteResponse;
      expect(save2.images).toBeUndefined();
      expect(fs.readFileSync(path.join(uploadedDocsRoot, "notes", "design.md"), "utf8")).toBe(
        "# Design Wireframe\nUpdated text without images.\n"
      );

      // Revert back to v1 -> restores both text and image attachment
      const revRes = await app.request("/api/documents/notes-revert", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ path: "notes/design.md", commitHash: save1.commitHash })
      });
      expect(revRes.status).toBe(200);
      const reverted = (await revRes.json()) as RevertNoteResponse;
      expect(reverted.content).toBe("# Design Wireframe\nSee layout attached.\n");
      expect(reverted.images?.map((item) => item.name)).toEqual([image.name]);

      // Serialize plain note without images adds no front matter
      expect(serializeNoteWithImages("# Plain\nBody\n", [])).toBe("# Plain\nBody\n");

      // Multipart upload of .md note alongside images array
      const form = new FormData();
      form.set("kind", "note");
      form.set("title", "Bundled Note");
      form.set("file", new File(["# Bundled\nWith mockup\n"], "bundled.md", { type: "text/markdown" }));
      form.set("images", JSON.stringify([image.name]));
      const uploadRes = await app.request("/api/documents/upload", {
        method: "POST",
        headers: AUTH_HEADERS,
        body: form
      });
      expect(uploadRes.status).toBe(201);
      const uploadBody = (await uploadRes.json()) as UploadDocumentResponse;
      expect(uploadBody.images?.map((item) => item.name)).toEqual([image.name]);

      // Promoting a note image into a Task copies it into tasks/_images/
      expect(fs.existsSync(path.join(uploadedDocsRoot, "tasks", "_images", image.name))).toBe(false);
      const createTaskRes = await app.request("/api/tasks", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({
          fields: {
            title: "Promoted From Note",
            agent: "claude",
            model: null,
            repo: "alpha",
            branch: null,
            context: [],
            labels: [],
            verify: "none",
            autonomy: "ask"
          },
          body: "## Goal\nCarry image over.\n",
          images: [image.name]
        })
      });
      expect(createTaskRes.status).toBe(201);
      const createdTask = (await createTaskRes.json()) as GetTaskResponse;
      expect(createdTask.images?.map((item) => item.name)).toEqual([image.name]);
      expect(fs.existsSync(path.join(uploadedDocsRoot, "tasks", "_images", image.name))).toBe(true);
      const taskImgRes = await app.request(createdTask.images![0]!.url, { headers: AUTH_HEADERS });
      expect(taskImgRes.status).toBe(200);

      // Symmetrically, uploading a task image and saving it on a note copies from tasks/_images/ to notes/_images/
      const taskOnlyUp = await app.request("/api/tasks/images", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "image/jpeg", "X-Filename": "task-shot.jpg" },
        body: PNG_1PX
      });
      expect(taskOnlyUp.status).toBe(201);
      const taskOnlyImg = ((await taskOnlyUp.json()) as { image: { name: string } }).image;
      const crossNoteRes = await app.request("/api/documents/notes/from-task.md", {
        method: "PUT",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({
          content: "# From Task\n",
          images: [taskOnlyImg.name]
        })
      });
      expect(crossNoteRes.status).toBe(200);
      expect(((await crossNoteRes.json()) as SaveNoteResponse).images?.map((i) => i.name)).toEqual([
        taskOnlyImg.name
      ]);
      expect(fs.existsSync(path.join(uploadedDocsRoot, "notes", "_images", taskOnlyImg.name))).toBe(true);
    } finally {
      db.close();
    }
  });
});

describe("Concurrent living note writes", () => {
  it("serializes git writes so parallel saves never collide on index.lock", async () => {
    const uploadedDocsRoot = makeTempDir("relay-notes-concurrent-");
    const db = createDatabase(":memory:");
    try {
      const results = await Promise.all(
        Array.from({ length: 40 }, (_, i) =>
          saveLivingNote({
            db,
            uploadedDocsRoot,
            notePath: `parallel/note-${i}.md`,
            content: `# Note ${i}\n\nBody ${i}\n`,
            commitMessage: `Add note ${i}`
          })
        )
      );
      expect(results.every((r) => r.changed)).toBe(true);
      const log = execFileSync("git", ["log", "--oneline"], {
        cwd: path.join(uploadedDocsRoot, "notes"),
        encoding: "utf8"
      });
      expect(log.trim().split("\n")).toHaveLength(40);
    } finally {
      db.close();
    }
  });
});
