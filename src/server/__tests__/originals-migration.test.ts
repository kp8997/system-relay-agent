import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { createDatabase } from "../db.js";
import { looksLikePrd, migrateOriginalsFolder } from "../documents.js";
import { resolveAttachedResource } from "../resources.js";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeDocsRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-originals-"));
  tempDirs.push(dir);
  return path.join(dir, "uploaded_documents");
}

const PRD = "---\ntitle: Landing page\nagent: claude\nrepo: intro-hub\n---\n\n## Goal\nShip it.\n";

describe("originals/ → tasks/ + notes/ migration", () => {
  it("detects PRDs by front matter", () => {
    expect(looksLikePrd("landing.md", PRD)).toBe(true);
    expect(looksLikePrd("idea.md", "# Just an idea\n")).toBe(false);
    expect(looksLikePrd("plan.pdf", PRD)).toBe(false);
  });

  it("is a no-op that removes an empty originals/ (the production case)", () => {
    const root = makeDocsRoot();
    fs.mkdirSync(path.join(root, "originals"), { recursive: true });
    const db = createDatabase(":memory:");
    try {
      expect(migrateOriginalsFolder(db, root)).toEqual({ moved: [], removedOriginalsDir: true });
      expect(fs.existsSync(path.join(root, "originals"))).toBe(false);
      expect(migrateOriginalsFolder(db, root)).toEqual({ moved: [], removedOriginalsDir: false });
    } finally {
      db.close();
    }
  });

  it("moves PRDs to tasks/ and the rest to notes/, rewriting the index and session attachments", () => {
    const root = makeDocsRoot();
    fs.mkdirSync(path.join(root, "originals", "q4"), { recursive: true });
    fs.writeFileSync(path.join(root, "originals", "q4", "landing.md"), PRD);
    fs.writeFileSync(path.join(root, "originals", "idea.md"), "# Idea\n");

    const db = createDatabase(":memory:");
    try {
      const doc = db.upsertDocument({
        zone: "originals",
        relativePath: "originals/q4/landing.md",
        title: "Landing",
        filename: "landing.md",
        mimeType: "text/markdown",
        extension: ".md",
        sizeBytes: PRD.length,
        sha256: "x",
        extractedText: PRD,
        extractionStatus: "indexed"
      });
      const session = db.createSession({
        repoName: null,
        mode: "plan",
        attachedResources: [{ zone: "uploaded_documents", path: "originals/q4/landing.md", kind: "file" }]
      });

      const result = migrateOriginalsFolder(db, root);
      expect(result.moved).toEqual(
        expect.arrayContaining([
          { from: "originals/q4/landing.md", to: "tasks/q4/landing.md" },
          { from: "originals/idea.md", to: "notes/idea.md" }
        ])
      );
      expect(result.removedOriginalsDir).toBe(true);
      expect(fs.readFileSync(path.join(root, "tasks", "q4", "landing.md"), "utf8")).toBe(PRD);
      expect(fs.existsSync(path.join(root, "notes", "idea.md"))).toBe(true);

      const moved = db.getDocumentById(doc.id)!.document;
      expect(moved).toMatchObject({ zone: "tasks", relativePath: "tasks/q4/landing.md" });
      expect(db.searchDocuments("Ship", { zone: "tasks" }).map((item) => item.id)).toEqual([doc.id]);
      expect(db.getSession(session.id)!.session.attachedResources[0]!.path).toBe("tasks/q4/landing.md");
    } finally {
      db.close();
    }
  });

  it("still resolves old originals/ paths after the move", () => {
    const root = makeDocsRoot();
    fs.mkdirSync(path.join(root, "tasks"), { recursive: true });
    fs.writeFileSync(path.join(root, "tasks", "landing.md"), PRD);
    for (const zone of ["repos", "context"]) {
      fs.mkdirSync(path.join(path.dirname(root), zone), { recursive: true });
    }
    const roots = {
      reposRoot: path.join(path.dirname(root), "repos"),
      contextRoot: path.join(path.dirname(root), "context"),
      uploadedDocsRoot: root
    };
    const resolved = resolveAttachedResource(roots, {
      zone: "uploaded_documents",
      path: "originals/landing.md",
      kind: "file"
    });
    expect(resolved.resource.path).toBe("tasks/landing.md");
    expect(resolved.containerPath).toBe("/workspace/uploaded_documents/tasks/landing.md");
  });

  it("upgrades an existing documents table to allow the tasks zone without losing rows", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-doczone-"));
    tempDirs.push(dir);
    const dbPath = path.join(dir, "relay.db");
    const db = createDatabase(dbPath);
    db.upsertDocument({
      zone: "notes",
      relativePath: "notes/keep.md",
      title: "Keep",
      filename: "keep.md",
      mimeType: "text/markdown",
      extension: ".md",
      sizeBytes: 5,
      sha256: "k",
      extractedText: "keep me",
      extractionStatus: "indexed"
    });
    db.close();

    // Recreate the pre-Phase-13 table shape (CHECK without 'tasks').
    const raw = new Database(dbPath);
    const oldSql = (raw.prepare("SELECT sql FROM sqlite_master WHERE name = 'documents'").get() as { sql: string }).sql
      .replace("CREATE TABLE documents", "CREATE TABLE documents_old")
      .replace(/zone IN \('tasks', 'notes', 'originals'\)/, "zone IN ('originals', 'notes')");
    raw.exec(oldSql);
    raw.exec("INSERT INTO documents_old SELECT * FROM documents; DROP TABLE documents; ALTER TABLE documents_old RENAME TO documents;");
    raw.close();

    const upgraded = createDatabase(dbPath);
    try {
      expect(upgraded.listDocuments().map((item) => item.relativePath)).toEqual(["notes/keep.md"]);
      const task = upgraded.upsertDocument({
        zone: "tasks",
        relativePath: "tasks/new.md",
        title: "New",
        filename: "new.md",
        mimeType: "text/markdown",
        extension: ".md",
        sizeBytes: 3,
        sha256: "n",
        extractedText: "new",
        extractionStatus: "indexed"
      });
      expect(task.zone).toBe("tasks");
    } finally {
      upgraded.close();
    }
  });
});
