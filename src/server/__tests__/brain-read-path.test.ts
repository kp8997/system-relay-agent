import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { MemoryItemRecord, MemorySearchResponse } from "../../shared/memory.js";
import { chunkForEmbedding } from "../adb/chunking.js";
import { searchLocalFallback } from "../adb/indexer.js";
import { MemoryMemoryIndex, type MemorySearchQuery } from "../adb/memoryIndex.js";
import { serializeBrainNote } from "../brainNotes.js";
import { createDatabase } from "../db.js";
import { buildMemoryBrief, shouldBrief } from "../memoryBrief.js";
import { canViewMemoryItem, viewerForSession, type MemoryViewer } from "../memoryVisibility.js";

function item(overrides: Partial<MemoryItemRecord> & { id: string }): MemoryItemRecord {
  return {
    sourceKind: "session_message",
    authorityTier: 1,
    status: "active",
    sourceGroupKey: overrides.id,
    repoName: null,
    sessionId: null,
    messageId: null,
    filePath: null,
    title: overrides.id,
    content: overrides.id,
    contentSha256: overrides.id,
    metadata: {},
    createdAt: "2026-12-10T00:00:00Z",
    updatedAt: "2026-12-10T00:00:00Z",
    ...overrides
  };
}

const cv = item({ id: "doc:cv", sourceKind: "document", authorityTier: 2, title: "CV", content: "Worked at Employment Hero as a frontend engineer" });
const globalBrain = item({ id: "brain:g", sourceKind: "brain_note", authorityTier: 3, title: "Global" });
const alphaBrain = item({ id: "brain:a", sourceKind: "brain_note", authorityTier: 3, repoName: "alpha", metadata: { repos: ["alpha"] } });
const multiBrain = item({ id: "brain:ab", sourceKind: "brain_note", authorityTier: 3, metadata: { repos: ["alpha", "beta"] } });
const alphaMsg = item({ id: "msg:a", repoName: "alpha", sessionId: "s-alpha" });
const betaMsg = item({ id: "msg:b", repoName: "beta", sessionId: "s-beta" });
const personalMsg = item({ id: "msg:p", sessionId: "s-personal" });

describe("memory visibility (plan 48 D1)", () => {
  const visible = (viewer: MemoryViewer) =>
    [cv, globalBrain, alphaBrain, multiBrain, alphaMsg, betaMsg, personalMsg]
      .filter((i) => canViewMemoryItem(viewer, i))
      .map((i) => i.id);

  it("a repo session sees its repo, Brain notes listing it, and unscoped knowledge", () => {
    expect(visible({ kind: "repo", repoName: "alpha", sessionId: "s-x" })).toEqual([
      "doc:cv",
      "brain:g",
      "brain:a",
      "brain:ab",
      "msg:a"
    ]);
  });

  it("a session with no repo sees everything with no repo, but no repo's items", () => {
    expect(visible({ kind: "personal", sessionId: "s-x" })).toEqual(["doc:cv", "brain:g", "msg:p"]);
  });

  it("a session always sees its own items; Ask Brain sees everything", () => {
    expect(visible({ kind: "repo", repoName: "gamma", sessionId: "s-beta" })).toContain("msg:b");
    expect(visible({ kind: "all" })).toHaveLength(7);
  });

  it("maps sessions to viewers", () => {
    expect(viewerForSession({ id: "s", repoName: "alpha", memoryAccess: "all" })).toEqual({ kind: "all" });
    expect(viewerForSession({ id: "s", repoName: "alpha" })).toEqual({ kind: "repo", repoName: "alpha", sessionId: "s" });
    expect(viewerForSession({ id: "s", repoName: null })).toEqual({ kind: "personal", sessionId: "s" });
  });
});

describe("MemoryMemoryIndex search with a viewer", () => {
  it("a repo session finds a library document even when other repos' messages match better", async () => {
    const index = new MemoryMemoryIndex();
    const noise = Array.from({ length: 80 }, (_, i) =>
      item({ id: `msg:n${i}`, repoName: "beta", sessionId: "s-beta", content: `which company did I work at ${i}`, sourceGroupKey: `g${i}` })
    );
    await index.upsertItems([...noise, cv]);
    const res = await index.search({
      query: "which company did I work at",
      viewer: { kind: "repo", repoName: "alpha", sessionId: "s-alpha" },
      limit: 5
    });
    expect(res.hits.map((h) => h.id)).toEqual(["doc:cv"]);
  });

  it("scope brain matches Brain notes and included documents only", async () => {
    const index = new MemoryMemoryIndex();
    const included = item({ ...cv, id: "doc:inc", sourceGroupKey: "doc:inc", contentSha256: "inc", authorityTier: 3, metadata: { inBrain: true } });
    await index.upsertItems([cv, included, { ...globalBrain, content: "frontend engineer" }]);
    const res = await index.search({ query: "frontend engineer", scope: "brain", viewer: { kind: "all" } });
    expect(res.hits.map((h) => h.id).sort()).toEqual(["brain:g", "doc:inc"]);
  });

  it("leaves out the caller's own session when asked", async () => {
    const index = new MemoryMemoryIndex();
    await index.upsertItems([item({ ...alphaMsg, content: "deploy notes" }), item({ id: "msg:other", repoName: "alpha", sessionId: "s2", content: "deploy notes again" })]);
    const res = await index.search({ query: "deploy notes", viewer: { kind: "all" }, excludeSessionId: "s-alpha" });
    expect(res.hits.map((h) => h.id)).toEqual(["msg:other"]);
  });
});

describe("chunkForEmbedding (plan 48 D4)", () => {
  it("keeps short text whole", () => {
    expect(chunkForEmbedding("  short text ")).toEqual(["short text"]);
  });

  it("splits long text into overlapping windows at paragraph boundaries, capped", () => {
    const paragraphs = Array.from({ length: 80 }, (_, i) => `Paragraph ${i} ${"word ".repeat(40)}`.trim());
    const text = paragraphs.join("\n\n");
    const chunks = chunkForEmbedding(text);
    expect(chunks.length).toBe(12);
    for (const c of chunks) {
      expect(c.length).toBeLessThanOrEqual(1200);
      expect(text).toContain(c);
    }
    // Consecutive windows overlap, so a fact on a boundary lands whole in one of them.
    expect(chunks[1]!.slice(0, 40)).toSatisfy((head: string) => chunks[0]!.includes(head));
    // Cuts land on paragraph ends, not mid-word.
    expect(chunks[0]!.endsWith("word")).toBe(true);
  });

  it("covers the whole text when it fits in the cap", () => {
    const text = "Sentence number one. ".repeat(150).trim();
    const chunks = chunkForEmbedding(text);
    expect(chunks.at(-1)!.endsWith("Sentence number one.")).toBe(true);
  });
});

describe("buildMemoryBrief (plan 48 D3)", () => {
  const hit = {
    id: "doc:cv",
    sourceKind: "document" as const,
    authorityTier: 2 as const,
    status: "active" as const,
    sourceGroupKey: "doc:cv",
    repoName: null,
    sessionId: null,
    messageId: null,
    filePath: "notes/cv.pdf",
    title: "CV",
    snippet: "Worked at Employment Hero",
    score: 0.8,
    createdAt: "2026-12-10T00:00:00Z",
    updatedAt: "2026-12-10T00:00:00Z"
  };
  const okSearch = vi.fn<(q: MemorySearchQuery) => Promise<MemorySearchResponse>>(async () => ({ state: "ok", hits: [hit] }));

  it("briefs Ask Brain every turn, with recent sessions, searching all kinds minus itself", async () => {
    okSearch.mockClear();
    const brief = await buildMemoryBrief({
      session: { id: "s-ask", repoName: null, memoryAccess: "all" },
      prompt: "what company did I work at?",
      isFirstTurn: false,
      search: okSearch,
      listRecentSessions: () => [
        { id: "s-ask", title: "Ask Brain", repoName: null, updatedAt: "2026-12-10T11:00:00Z" },
        { id: "s-1", title: "Voice input", repoName: "system-relay-agent", updatedAt: "2026-12-10T10:00:00Z" }
      ],
      now: () => Date.parse("2026-12-10T12:00:00Z")
    });
    expect(okSearch).toHaveBeenCalledWith(
      expect.objectContaining({ scope: "all", viewer: { kind: "all" }, excludeSessionId: "s-ask" })
    );
    expect(brief).toContain("[Relevant memory");
    expect(brief).toContain("- [doc:cv] Doc: CV (notes/cv.pdf) — Worked at Employment Hero");
    expect(brief).toContain("[Recent sessions");
    expect(brief).toContain("- s-1 · Voice input · system-relay-agent · 2h ago");
    expect(brief).not.toContain("- s-ask ·");
  });

  it("briefs other autoBrief sessions on the first turn only", () => {
    expect(shouldBrief({ id: "s", repoName: "a", autoBrief: true }, true)).toBe(true);
    expect(shouldBrief({ id: "s", repoName: "a", autoBrief: true }, false)).toBe(false);
    expect(shouldBrief({ id: "s", repoName: "a" }, true)).toBe(false);
  });

  it("gives up quietly when the search is slow", async () => {
    const brief = await buildMemoryBrief({
      session: { id: "s", repoName: "a", autoBrief: true },
      prompt: "anything",
      isFirstTurn: true,
      search: () => new Promise(() => {}),
      timeoutMs: 10
    });
    expect(brief).toBeNull();
  });
});

describe("library notes in the Brain (plan 48 D5)", () => {
  it("flags a document, lists it, and the SQLite fallback treats it as Brain", () => {
    const db = createDatabase(":memory:");
    try {
      const doc = db.upsertDocument({
        zone: "notes",
        relativePath: "notes/cv.md",
        title: "My CV",
        filename: "cv.md",
        mimeType: "text/markdown",
        extension: ".md",
        sizeBytes: 40,
        sha256: "sha-cv",
        extractedText: "Frontend engineer at Employment Hero",
        extractionStatus: "indexed"
      });
      expect(db.listBrainDocuments()).toEqual([]);
      const brainScope = () =>
        searchLocalFallback(db, { query: "Employment Hero", scope: "brain", viewer: { kind: "personal", sessionId: "s" } });
      expect(brainScope().hits).toEqual([]);

      expect(db.setDocumentInBrain(doc.id, true)?.inBrainAt).toBeTruthy();
      expect(db.listBrainDocuments().map((d) => d.id)).toEqual([doc.id]);
      expect(brainScope().hits).toEqual([
        expect.objectContaining({ id: `doc:${doc.id}`, sourceKind: "document", authorityTier: 3 })
      ]);

      db.setDocumentInBrain(doc.id, false);
      expect(db.listBrainDocuments()).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("the SQLite fallback hides other repos' sessions from a repo session", () => {
    const db = createDatabase(":memory:");
    try {
      const beta = db.createSession({ repoName: "beta", title: "Deploy pipeline fix" });
      db.addMessage({ sessionId: beta.id, role: "user", content: "hi" });
      const personal = db.createSession({ repoName: null, title: "Deploy questions" });
      db.addMessage({ sessionId: personal.id, role: "user", content: "hi" });
      const ids = (viewer: MemoryViewer) =>
        searchLocalFallback(db, { query: "deploy", scope: "sessions", viewer }).hits.map((h) => h.sessionId);
      expect(ids({ kind: "repo", repoName: "alpha", sessionId: "x" })).toEqual([]);
      expect(ids({ kind: "personal", sessionId: "x" })).toEqual([personal.id]);
      expect(ids({ kind: "all" }).sort()).toEqual([beta.id, personal.id].sort());
    } finally {
      db.close();
    }
  });

  it("keeps a repo-scoped Brain note inside its repo (front matter repos)", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "brain-scope-"));
    const db = createDatabase(":memory:");
    try {
      const rel = "notes/brain/beta-deploy.md";
      fs.mkdirSync(path.join(root, "notes/brain"), { recursive: true });
      fs.writeFileSync(
        path.join(root, rel),
        serializeBrainNote(
          {
            id: "brain_beta",
            title: "Beta deploy",
            kind: "decision",
            status: "active",
            repos: ["beta"],
            tags: [],
            derivedFrom: [],
            supersedes: [],
            links: [],
            createdAt: "2026-12-10T00:00:00Z",
            updatedAt: "2026-12-10T00:00:00Z"
          },
          "Deploy beta with blue green"
        )
      );
      db.upsertDocument({
        zone: "notes",
        relativePath: rel,
        title: "Beta deploy",
        filename: "beta-deploy.md",
        mimeType: "text/markdown",
        extension: ".md",
        sizeBytes: 60,
        sha256: "sha-beta",
        extractedText: "Deploy beta with blue green",
        extractionStatus: "indexed"
      });
      const paths = (viewer: MemoryViewer) =>
        searchLocalFallback(db, { query: "blue green", scope: "brain", viewer, uploadedDocsRoot: root }).hits.map(
          (h) => h.filePath
        );
      expect(paths({ kind: "repo", repoName: "beta", sessionId: "s" })).toEqual([rel]);
      expect(paths({ kind: "repo", repoName: "alpha", sessionId: "s" })).toEqual([]);
      expect(paths({ kind: "personal", sessionId: "s" })).toEqual([]);
      expect(paths({ kind: "all" })).toEqual([rel]);
    } finally {
      db.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
