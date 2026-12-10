import fs from "node:fs";
import path from "node:path";
import type { Hono } from "hono";
import {
  BRAIN_NOTE_KINDS,
  type AuditHistorySource,
  type AdbJobsStatus,
  type BrainNoteKind,
  type BrainNoteRecord,
  type BrainNoteStatus,
  type MemoryItemStatus,
  type MemorySearchScope,
  type MemorySourceKind
} from "../../shared/memory.js";
import type { AuthVariables } from "../auth.js";
import {
  BRAIN_NOTES_PREFIX,
  generateBrainNoteId,
  isBrainNotePath,
  parseBrainNote,
  serializeBrainNote,
  slugifyBrainTitle
} from "../brainNotes.js";
import type { RelayDatabase } from "../db.js";
import { NoteError, saveLivingNote } from "../notes.js";
import type { AdbClient } from "./client.js";
import { lexicalCosineSimilarity } from "./dedup.js";
import type { HistoryStore } from "./historyStore.js";
import {
  indexDocumentIntoMemory,
  reindexAllIntoMemory,
  searchLocalFallback,
  type IndexerContext
} from "./indexer.js";
import type { MemoryIndex } from "./memoryIndex.js";

export interface RegisterAdbRoutesDeps {
  app: Hono<{ Variables: AuthVariables }>;
  db: RelayDatabase;
  adbClient: AdbClient;
  memoryIndex: MemoryIndex;
  historyStore: HistoryStore;
  indexerCtx: IndexerContext;
  uploadedDocsRoot: string;
  /** Brain jobs in the storage queue, shown on the ADB card. */
  adbJobs?: () => AdbJobsStatus;
  enqueueStorageJob: (
    kind: "adb_index_document" | "adb_reindex_all" | "adb_health_check",
    target?: string | null,
    options?: { runNow?: boolean }
  ) => void;
  runReindexAll?: () => Promise<void>;
}

const VALID_SCOPES: ReadonlySet<string> = new Set<MemorySearchScope>([
  "all",
  "brain",
  "sessions",
  "docs",
  "history"
]);
const VALID_KINDS: ReadonlySet<string> = new Set(BRAIN_NOTE_KINDS);

function parseStringList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return Array.from(
    new Set(
      raw
        .filter((v): v is string => typeof v === "string")
        .map((v) => v.trim())
        .filter(Boolean)
    )
  );
}

export function loadBrainNoteRecord(
  db: RelayDatabase,
  uploadedDocsRoot: string,
  idOrDocId: string
): { docId: string; note: BrainNoteRecord } | null {
  const docs = db.listDocuments({ zone: "notes", archived: "all", limit: 2000 });
  for (const doc of docs) {
    if (!isBrainNotePath(doc.relativePath)) continue;
    const abs = path.join(uploadedDocsRoot, doc.relativePath);
    const raw = fs.existsSync(abs)
      ? fs.readFileSync(abs, "utf8")
      : (db.getDocumentById(doc.id)?.extractedText ?? "");
    const parsed = parseBrainNote(raw, {
      fallbackTitle: doc.title,
      fallbackId: doc.id,
      nowIso: doc.updatedAt
    });
    if (
      doc.id === idOrDocId ||
      parsed.frontmatter.id === idOrDocId ||
      `brain:${doc.id}` === idOrDocId ||
      `brain:${parsed.frontmatter.id}` === idOrDocId ||
      doc.relativePath === idOrDocId
    ) {
      return {
        docId: doc.id,
        note: {
          ...parsed.frontmatter,
          relativePath: doc.relativePath,
          body: parsed.body,
          cleanBody: parsed.cleanBody,
          wikilinks: parsed.wikilinks,
          archivedAt: doc.archivedAt ?? null
        }
      };
    }
  }
  return null;
}

export function listBrainNotesFromDisk(
  db: RelayDatabase,
  uploadedDocsRoot: string,
  filter: { kind?: string; repo?: string; status?: string; archived?: "active" | "archived" | "all" } = {}
): BrainNoteRecord[] {
  const docs = db.listDocuments({
    zone: "notes",
    archived: filter.archived ?? "active",
    limit: 2000
  });
  const notes: BrainNoteRecord[] = [];
  for (const doc of docs) {
    if (!isBrainNotePath(doc.relativePath)) continue;
    const abs = path.join(uploadedDocsRoot, doc.relativePath);
    const raw = fs.existsSync(abs)
      ? fs.readFileSync(abs, "utf8")
      : (db.getDocumentById(doc.id)?.extractedText ?? "");
    const parsed = parseBrainNote(raw, {
      fallbackTitle: doc.title,
      fallbackId: doc.id,
      nowIso: doc.updatedAt
    });
    if (filter.kind && parsed.frontmatter.kind !== filter.kind) continue;
    if (filter.status && parsed.frontmatter.status !== filter.status) continue;
    if (filter.repo && !parsed.frontmatter.repos.includes(filter.repo)) continue;
    notes.push({
      ...parsed.frontmatter,
      relativePath: doc.relativePath,
      body: parsed.body,
      cleanBody: parsed.cleanBody,
      wikilinks: parsed.wikilinks,
      archivedAt: doc.archivedAt ?? null
    });
  }
  return notes;
}

export function registerAdbRoutes({
  app,
  db,
  adbClient,
  memoryIndex,
  historyStore,
  indexerCtx,
  uploadedDocsRoot,
  adbJobs,
  enqueueStorageJob
}: RegisterAdbRoutesDeps): void {
  const enrichedSnapshot = async () => {
    const snap = { ...adbClient.getSnapshot(), ...(adbJobs ? { jobs: adbJobs() } : {}) };
    if (adbClient.config.backend === "memory") {
      const [stats, historyRows] = await Promise.all([
        memoryIndex.countStats(),
        historyStore.countRows()
      ]);
      return {
        ...snap,
        state: "ok" as const,
        usedBytes: stats.items * 2048 + historyRows * 256,
        counts: {
          items: stats.items,
          brainNotes: stats.brainNotes,
          edges: stats.edges,
          historyRows
        }
      };
    }
    return snap;
  };

  const resolveMemoryItemId = (rawId: string): string => {
    const trimmed = rawId.trim();
    if (!trimmed) return trimmed;
    if (/^(?:doc|task|art|ver|msg):/.test(trimmed)) {
      return trimmed;
    }
    if (trimmed.startsWith("brain:") && db.getDocumentById(trimmed.slice("brain:".length))) {
      return trimmed;
    }
    const found = loadBrainNoteRecord(db, uploadedDocsRoot, trimmed);
    return found ? `brain:${found.docId}` : trimmed;
  };

  app.get("/api/adb/status", async (c) => {
    c.header("Cache-Control", "no-store");
    return c.json(await enrichedSnapshot());
  });

  app.post("/api/adb/test", async (c) => {
    await adbClient.healthCheck({ bypassCircuit: true });
    return c.json(await enrichedSnapshot());
  });

  app.get("/api/memory/search", async (c) => {
    const q = c.req.query("q") ?? "";
    const rawScope = c.req.query("scope")?.trim() || "all";
    const scope: MemorySearchScope = VALID_SCOPES.has(rawScope)
      ? (rawScope as MemorySearchScope)
      : "all";
    const repo = c.req.query("repo")?.trim() || null;
    const rawKind = c.req.query("kind")?.trim();
    const includeSuperseded = c.req.query("includeSuperseded") === "1";
    const includeArchived = c.req.query("includeArchived") === "1";
    const limit = Math.min(50, Math.max(1, Number(c.req.query("limit") ?? 20) || 20));

    if (!memoryIndex.enabled) {
      return c.json(
        searchLocalFallback(db, {
          query: q,
          scope,
          repoName: repo,
          limit,
          state: "off"
        })
      );
    }

    const sourceKinds: MemorySourceKind[] | undefined =
      rawKind && ["brain_note", "artifact", "document", "task", "verification", "session_message"].includes(rawKind)
        ? [rawKind as MemorySourceKind]
        : undefined;

    const result = await memoryIndex.search({
      query: q,
      scope,
      repoName: repo,
      sourceKinds,
      includeGlobalBrain: true,
      includeSuperseded,
      includeArchived,
      limit
    });

    if (result.state !== "ok") {
      return c.json(
        searchLocalFallback(db, {
          query: q,
          scope,
          repoName: repo,
          limit,
          state: result.state,
          degradedReason: result.degradedReason
        })
      );
    }

    if (rawKind && VALID_KINDS.has(rawKind)) {
      result.hits = result.hits.filter((h) => h.brainKind === rawKind);
    }
    return c.json(result);
  });

  app.get("/api/memory/items/:id", async (c) => {
    const rawId = decodeURIComponent(c.req.param("id"));
    const resolvedId = resolveMemoryItemId(rawId);
    const item = memoryIndex.enabled ? await memoryIndex.getItem(resolvedId) : null;
    if (item) {
      return c.json({ state: adbClient.state, item });
    }
    // Local fallback when ADB is off or item is a brain note/document
    if (
      resolvedId.startsWith("brain:") ||
      rawId.startsWith("brain:") ||
      rawId.startsWith("brain_")
    ) {
      const found = loadBrainNoteRecord(db, uploadedDocsRoot, rawId);
      if (found) {
        return c.json({
          state: adbClient.state,
          item: {
            id: `brain:${found.docId}`,
            sourceKind: "brain_note" as const,
            authorityTier: 3 as const,
            status: (found.note.archivedAt ? "archived" : found.note.status) as MemoryItemStatus,
            sourceGroupKey: `brain:${found.docId}`,
            repoName: found.note.repos.length === 1 ? found.note.repos[0]! : null,
            sessionId: null,
            messageId: null,
            filePath: found.note.relativePath,
            title: found.note.title,
            content: found.note.cleanBody,
            contentSha256: "",
            metadata: {
              brainId: found.note.id,
              kind: found.note.kind,
              repos: found.note.repos,
              tags: found.note.tags,
              derived_from: found.note.derivedFrom,
              supersedes: found.note.supersedes
            },
            createdAt: found.note.createdAt,
            updatedAt: found.note.updatedAt
          }
        });
      }
    }
    return c.json({ error: "not_found", message: "Memory item not found" }, 404);
  });

  app.get("/api/memory/items/:id/related", async (c) => {
    const rawId = decodeURIComponent(c.req.param("id"));
    const resolvedId = resolveMemoryItemId(rawId);
    const includeSuperseded = c.req.query("includeSuperseded") === "1";
    const limit = Math.min(30, Math.max(1, Number(c.req.query("limit") ?? 12) || 12));
    if (!memoryIndex.enabled) {
      return c.json({ state: "off", item: null, related: [] });
    }
    const related = await memoryIndex.getRelated(resolvedId, { limit, includeSuperseded });
    return c.json(related);
  });

  app.post("/api/memory/similar", async (c) => {
    const body = await c.req
      .json<{ title?: string; content?: string; excludeId?: string }>()
      .catch(() => null);
    const title = typeof body?.title === "string" ? body.title.trim() : "";
    const content = typeof body?.content === "string" ? body.content.trim() : "";
    if (!title && !content) {
      return c.json({ state: adbClient.state, matches: [] });
    }
    const excludeId = body?.excludeId ? resolveMemoryItemId(body.excludeId) : undefined;
    if (memoryIndex.enabled) {
      const res = await memoryIndex.findSimilarBrainNotes({
        title,
        content,
        excludeId,
        minScore: 0.85,
        limit: 5
      });
      if (res.state === "ok") {
        return c.json(res);
      }
    }
    // Lightweight local fallback against Git brain notes when ADB is off/degraded
    const notes = listBrainNotesFromDisk(db, uploadedDocsRoot, { status: "active", archived: "active" });
    const probe = `${title}\n${content}`;
    const matches = notes
      .filter((n) => !excludeId || (n.id !== excludeId && `brain:${n.id}` !== excludeId && !excludeId.endsWith(n.id)))
      .map((n) => ({
        id: n.id,
        title: n.title,
        relativePath: n.relativePath,
        kind: n.kind,
        score: Number(lexicalCosineSimilarity(probe, `${n.title}\n${n.cleanBody}`).toFixed(4)),
        snippet: n.cleanBody.slice(0, 180)
      }))
      .filter((m) => m.score >= 0.85)
      .sort((a, b) => b.score - a.score)
      .slice(0, 5);
    return c.json({ state: adbClient.state, matches });
  });

  app.get("/api/memory/brain", (c) => {
    const kind = c.req.query("kind")?.trim() || undefined;
    const repo = c.req.query("repo")?.trim() || undefined;
    const status = c.req.query("status")?.trim() || undefined;
    const archivedRaw = c.req.query("archived")?.trim();
    const archived =
      archivedRaw === "archived" || archivedRaw === "all" ? archivedRaw : "active";
    const notes = listBrainNotesFromDisk(db, uploadedDocsRoot, { kind, repo, status, archived });
    return c.json({ notes });
  });

  // ---- Plan 48 D5: library notes included in the Brain --------------------------------------

  app.get("/api/memory/brain-documents", (c) => {
    c.header("Cache-Control", "no-store");
    return c.json({ documents: db.listBrainDocuments() });
  });

  const setInBrain = async (docId: string, inBrain: boolean) => {
    const stored = db.getDocumentById(docId);
    if (!stored) {
      return { status: 404 as const, body: { error: "not_found", message: "Document not found" } };
    }
    const doc = stored.document;
    if (doc.zone !== "notes" || isBrainNotePath(doc.relativePath)) {
      return {
        status: 400 as const,
        body: {
          error: "invalid_document",
          message: isBrainNotePath(doc.relativePath)
            ? "This is already a Brain note"
            : "Only library notes can be added to the Brain"
        }
      };
    }
    const updated = db.setDocumentInBrain(docId, inBrain);
    // Re-index now so Ask Brain sees the change on the next question. Best effort.
    await indexDocumentIntoMemory(indexerCtx, docId).catch((error: unknown) => {
      console.warn("[adb] brain document index failed:", error instanceof Error ? error.message : error);
    });
    return { status: 200 as const, body: { document: updated } };
  };

  app.put("/api/memory/brain-documents/:docId", async (c) => {
    const res = await setInBrain(decodeURIComponent(c.req.param("docId")), true);
    return c.json(res.body, res.status);
  });

  app.delete("/api/memory/brain-documents/:docId", async (c) => {
    const res = await setInBrain(decodeURIComponent(c.req.param("docId")), false);
    return c.json(res.body, res.status);
  });

  app.get("/api/memory/brain/:id", (c) => {
    const targetId = decodeURIComponent(c.req.param("id"));
    const found = loadBrainNoteRecord(db, uploadedDocsRoot, targetId);
    if (!found) {
      return c.json({ error: "not_found", message: "Brain note not found" }, 404);
    }
    return c.json({
      note: found.note,
      docId: found.docId,
      memoryItemId: `brain:${found.docId}`
    });
  });

  app.post("/api/memory/brain", async (c) => {
    const body = await c.req
      .json<{
        title?: string;
        content?: string;
        kind?: string;
        repos?: string[];
        tags?: string[];
        derivedFrom?: string[];
        supersedes?: string[];
        links?: string[];
      }>()
      .catch(() => null);
    const title = typeof body?.title === "string" ? body.title.trim() : "";
    const markdownBody = typeof body?.content === "string" ? body.content : "";
    if (!title) {
      return c.json({ error: "bad_request", message: "Field 'title' is required" }, 400);
    }
    const kind: BrainNoteKind =
      body?.kind && VALID_KINDS.has(body.kind) ? (body.kind as BrainNoteKind) : "til";
    const nowIso = new Date().toISOString();
    const id = generateBrainNoteId();
    const baseSlug = slugifyBrainTitle(title);
    let noteRelPath = `brain/${baseSlug}.md`;
    let suffix = 2;
    while (db.getDocumentByRelativePath(`notes/${noteRelPath}`)) {
      noteRelPath = `brain/${baseSlug}-${suffix}.md`;
      suffix += 1;
    }

    const fm = {
      id,
      title,
      kind,
      status: "active" as BrainNoteStatus,
      repos: parseStringList(body?.repos),
      tags: parseStringList(body?.tags),
      derivedFrom: parseStringList(body?.derivedFrom),
      supersedes: parseStringList(body?.supersedes),
      links: parseStringList(body?.links),
      createdAt: nowIso,
      updatedAt: nowIso
    };
    const serialized = serializeBrainNote(fm, markdownBody);
    try {
      const saved = await saveLivingNote({
        db,
        uploadedDocsRoot,
        notePath: noteRelPath,
        content: serialized,
        title,
        commitMessage: `Brain: ${title}`
      });
      if (memoryIndex.enabled) {
        await indexDocumentIntoMemory(indexerCtx, saved.document.id).catch(() => {
          enqueueStorageJob("adb_index_document", saved.document.id);
        });
      }
      const created = loadBrainNoteRecord(db, uploadedDocsRoot, saved.document.id);
      return c.json(
        {
          note: created?.note,
          document: saved.document,
          commitHash: saved.commitHash
        },
        201
      );
    } catch (error) {
      if (error instanceof NoteError) {
        return c.json({ error: error.code, message: error.message }, error.status);
      }
      throw error;
    }
  });

  app.put("/api/memory/brain/:id", async (c) => {
    const targetId = decodeURIComponent(c.req.param("id"));
    const found = loadBrainNoteRecord(db, uploadedDocsRoot, targetId);
    if (!found) {
      return c.json({ error: "not_found", message: "Brain note not found" }, 404);
    }
    const body = await c.req
      .json<{
        title?: string;
        content?: string;
        kind?: string;
        status?: string;
        repos?: string[];
        tags?: string[];
        derivedFrom?: string[];
        supersedes?: string[];
        links?: string[];
      }>()
      .catch(() => null);
    if (!body || typeof body !== "object") {
      return c.json({ error: "bad_request", message: "Invalid JSON body" }, 400);
    }
    const nextFm = {
      id: found.note.id,
      title: typeof body.title === "string" && body.title.trim() ? body.title.trim() : found.note.title,
      kind:
        body.kind && VALID_KINDS.has(body.kind) ? (body.kind as BrainNoteKind) : found.note.kind,
      status:
        body.status === "superseded" || body.status === "active"
          ? (body.status as BrainNoteStatus)
          : found.note.status,
      repos: body.repos !== undefined ? parseStringList(body.repos) : found.note.repos,
      tags: body.tags !== undefined ? parseStringList(body.tags) : found.note.tags,
      derivedFrom:
        body.derivedFrom !== undefined ? parseStringList(body.derivedFrom) : found.note.derivedFrom,
      supersedes:
        body.supersedes !== undefined ? parseStringList(body.supersedes) : found.note.supersedes,
      links: body.links !== undefined ? parseStringList(body.links) : found.note.links,
      createdAt: found.note.createdAt,
      updatedAt: new Date().toISOString()
    };
    const nextBody = typeof body.content === "string" ? body.content : found.note.body;
    const notePath = found.note.relativePath.replace(/^notes\//, "");
    const saved = await saveLivingNote({
      db,
      uploadedDocsRoot,
      notePath,
      content: serializeBrainNote(nextFm, nextBody),
      title: nextFm.title,
      commitMessage: `Brain update: ${nextFm.title}`
    });
    if (memoryIndex.enabled) {
      await indexDocumentIntoMemory(indexerCtx, saved.document.id).catch(() => {
        enqueueStorageJob("adb_index_document", saved.document.id);
      });
    }
    const updated = loadBrainNoteRecord(db, uploadedDocsRoot, saved.document.id);
    return c.json({ note: updated?.note, document: saved.document, commitHash: saved.commitHash });
  });

  app.post("/api/memory/brain/:id/supersede", async (c) => {
    const oldId = decodeURIComponent(c.req.param("id"));
    const oldFound = loadBrainNoteRecord(db, uploadedDocsRoot, oldId);
    if (!oldFound) {
      return c.json({ error: "not_found", message: "Brain note to supersede was not found" }, 404);
    }
    const body = await c.req
      .json<{
        title?: string;
        content?: string;
        kind?: string;
        repos?: string[];
        tags?: string[];
      }>()
      .catch(() => null);
    const title =
      typeof body?.title === "string" && body.title.trim()
        ? body.title.trim()
        : `${oldFound.note.title} (Updated)`;
    const content = typeof body?.content === "string" ? body.content : oldFound.note.body;
    const nowIso = new Date().toISOString();

    // 1. Mark old note superseded
    const oldNotePath = oldFound.note.relativePath.replace(/^notes\//, "");
    const oldSaved = await saveLivingNote({
      db,
      uploadedDocsRoot,
      notePath: oldNotePath,
      content: serializeBrainNote(
        { ...oldFound.note, status: "superseded", updatedAt: nowIso },
        oldFound.note.body
      ),
      title: oldFound.note.title,
      commitMessage: `Brain supersede: mark ${oldFound.note.title} superseded`
    });

    // 2. Create replacement note with supersedes link
    const newId = generateBrainNoteId();
    const baseSlug = slugifyBrainTitle(title);
    let newRelPath = `brain/${baseSlug}.md`;
    let suffix = 2;
    while (db.getDocumentByRelativePath(`notes/${newRelPath}`)) {
      newRelPath = `brain/${baseSlug}-${suffix}.md`;
      suffix += 1;
    }
    const newFm = {
      id: newId,
      title,
      kind:
        body?.kind && VALID_KINDS.has(body.kind) ? (body.kind as BrainNoteKind) : oldFound.note.kind,
      status: "active" as BrainNoteStatus,
      repos: body?.repos !== undefined ? parseStringList(body.repos) : oldFound.note.repos,
      tags: body?.tags !== undefined ? parseStringList(body.tags) : oldFound.note.tags,
      derivedFrom: Array.from(new Set([...oldFound.note.derivedFrom, `${BRAIN_NOTES_PREFIX}${oldFound.note.id}`])),
      supersedes: [oldFound.note.id],
      links: oldFound.note.links,
      createdAt: nowIso,
      updatedAt: nowIso
    };
    const newSaved = await saveLivingNote({
      db,
      uploadedDocsRoot,
      notePath: newRelPath,
      content: serializeBrainNote(newFm, content),
      title,
      commitMessage: `Brain supersede: ${title}`
    });
    if (memoryIndex.enabled) {
      await indexDocumentIntoMemory(indexerCtx, oldSaved.document.id).catch(() => {});
      await indexDocumentIntoMemory(indexerCtx, newSaved.document.id).catch(() => {});
    }
    const newRecord = loadBrainNoteRecord(db, uploadedDocsRoot, newSaved.document.id);
    const oldRecord = loadBrainNoteRecord(db, uploadedDocsRoot, oldSaved.document.id);
    return c.json({ note: newRecord?.note, superseded: oldRecord?.note, document: newSaved.document }, 201);
  });

  app.post("/api/memory/reindex", async (c) => {
    if (!memoryIndex.enabled) {
      return c.json({ error: "conflict", message: "ADB backend is off (ADB_BACKEND=off)" }, 409);
    }
    if (adbClient.config.backend === "memory") {
      const counts = await reindexAllIntoMemory(indexerCtx);
      return c.json({ queued: false, counts });
    }
    // A click must not wait out the retry delay of an earlier reindex that failed.
    enqueueStorageJob("adb_reindex_all", "all", { runNow: true });
    return c.json({ queued: true }, 202);
  });

  app.get("/api/history/usage", async (c) => {
    const rawDays = Number(c.req.query("days") ?? 30);
    const days = [7, 30, 90, 365].includes(rawDays) ? rawDays : 30;
    return c.json(await historyStore.getUsageHistory(days));
  });

  app.get("/api/history/audit", async (c) => {
    const repoName = c.req.query("repo")?.trim() || null;
    const rawSource = c.req.query("source")?.trim() || "all";
    const source: AuditHistorySource | "all" =
      rawSource === "approval" || rawSource === "git_action" || rawSource === "broker"
        ? rawSource
        : "all";
    const limit = Math.min(200, Math.max(1, Number(c.req.query("limit") ?? 100) || 100));
    return c.json(await historyStore.getAuditHistory({ repoName, source, limit }));
  });
}
