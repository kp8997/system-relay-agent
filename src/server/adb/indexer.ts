import fs from "node:fs";
import path from "node:path";
import type {
  MemoryEdgeRecord,
  MemoryItemRecord,
  MemorySearchHit,
  MemorySearchResponse,
  MemorySearchScope
} from "../../shared/memory.js";
import {
  extractBrainEdges,
  isBrainNotePath,
  parseBrainNote,
  parseSessionRef
} from "../brainNotes.js";
import type { RelayDatabase } from "../db.js";
import { stripHtmlComments } from "../prdTasks.js";
import type { SecretRedactor } from "../redactor.js";
import type { AdbClient } from "./client.js";
import { computeContentSha256 } from "./dedup.js";
import { buildSnippet, resolveSourceKindsForScope, type MemoryIndex } from "./memoryIndex.js";
import { canViewMemoryItem, type MemoryViewer, type VisibilityItem } from "../memoryVisibility.js";

/**
 * Plan 32: fail-closed indexing pipeline from SQLite + Git notes into Oracle ADB
 * and SQLite FTS5 fallback search when ADB is off/degraded.
 */

export interface IndexerContext {
  db: RelayDatabase;
  memoryIndex: MemoryIndex;
  adbClient: AdbClient;
  redactor: SecretRedactor;
  uploadedDocsRoot: string;
}

function redactStrict(redactor: SecretRedactor, text: string): string {
  // Fail-closed: if redaction throws, the caller aborts indexing and never writes to ADB.
  return redactor.redactValue(text);
}

function buildEdgeId(srcId: string, relType: string, dstId: string): string {
  return computeContentSha256(`${srcId}\0${relType}\0${dstId}`).slice(0, 32);
}

function resolveBrainNoteRef(
  db: RelayDatabase,
  uploadedDocsRoot: string,
  ref: string
): string | null {
  const cleaned = ref.trim().replace(/^\/+/, "");
  if (!cleaned) return null;
  if (/^(?:doc|task|art|ver|msg):/.test(cleaned)) {
    return cleaned;
  }

  const stripped = cleaned.startsWith("brain:") ? cleaned.slice("brain:".length) : cleaned;
  const directDoc = db.getDocumentById(stripped);
  if (directDoc) {
    return isBrainNotePath(directDoc.document.relativePath)
      ? `brain:${directDoc.document.id}`
      : `doc:${directDoc.document.id}`;
  }

  const candidates = [
    cleaned,
    cleaned.endsWith(".md") ? cleaned : `${cleaned}.md`,
    cleaned.startsWith("notes/") ? cleaned : `notes/brain/${cleaned}`,
    cleaned.startsWith("notes/") || cleaned.endsWith(".md") ? cleaned : `notes/brain/${cleaned}.md`
  ];
  for (const rel of candidates) {
    const doc = db.getDocumentByRelativePath(rel);
    if (doc) {
      return isBrainNotePath(doc.document.relativePath)
        ? `brain:${doc.document.id}`
        : `doc:${doc.document.id}`;
    }
  }

  const normalizedSlug = stripped.toLowerCase();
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
      parsed.frontmatter.id === stripped ||
      parsed.frontmatter.title.trim().toLowerCase() === normalizedSlug
    ) {
      return `brain:${doc.id}`;
    }
  }
  return null;
}

export async function indexSessionIntoMemory(
  ctx: IndexerContext,
  sessionId: string
): Promise<{ upserted: number; deduped: number }> {
  if (!ctx.memoryIndex.enabled) return { upserted: 0, deduped: 0 };
  const snapshot = ctx.adbClient.getSnapshot();
  if (snapshot.quotaStage === "pause_index" || snapshot.quotaStage === "hard_stop") {
    return { upserted: 0, deduped: 0 };
  }

  const detail = ctx.db.getSession(sessionId, { limit: 1000 });
  if (!detail) {
    await ctx.memoryIndex.deleteBySession(sessionId);
    return { upserted: 0, deduped: 0 };
  }

  const items: MemoryItemRecord[] = [];
  for (const msg of detail.messages) {
    const attachmentNames = (msg.attachments ?? []).map((a) => a.filename).filter(Boolean);
    const attachmentPrefix =
      attachmentNames.length > 0
        ? `[Attached image${attachmentNames.length > 1 ? "s" : ""}: ${attachmentNames.join(", ")}]\n`
        : "";
    const rawText = `${attachmentPrefix}${msg.content}`.trim();
    if (!rawText) continue;
    const safeContent = redactStrict(ctx.redactor, rawText);
    const safeTitle = redactStrict(
      ctx.redactor,
      `${detail.session.title} (${msg.role === "user" ? "User" : "Assistant"})`
    );
    items.push({
      id: `msg:${msg.id}`,
      sourceKind: "session_message",
      authorityTier: 1,
      status: "active",
      sourceGroupKey: `session:${sessionId}`,
      repoName: detail.session.repoName,
      sessionId,
      messageId: msg.id,
      filePath: null,
      title: safeTitle,
      content: safeContent,
      contentSha256: computeContentSha256(safeContent),
      metadata: {
        role: msg.role,
        sessionTitle: redactStrict(ctx.redactor, detail.session.title),
        attachmentNames
      },
      createdAt: msg.createdAt,
      updatedAt: msg.createdAt
    });
  }

  if (items.length === 0) {
    return { upserted: 0, deduped: 0 };
  }
  return ctx.memoryIndex.upsertItems(items);
}

export async function indexDocumentIntoMemory(
  ctx: IndexerContext,
  docIdOrPath: string
): Promise<{ upserted: number; deduped: number }> {
  if (!ctx.memoryIndex.enabled) return { upserted: 0, deduped: 0 };
  const snapshot = ctx.adbClient.getSnapshot();
  if (snapshot.quotaStage === "pause_index" || snapshot.quotaStage === "hard_stop") {
    return { upserted: 0, deduped: 0 };
  }

  const stored =
    ctx.db.getDocumentById(docIdOrPath) ?? ctx.db.getDocumentByRelativePath(docIdOrPath);
  if (!stored) {
    await ctx.memoryIndex.deleteById(`doc:${docIdOrPath}`);
    await ctx.memoryIndex.deleteById(`brain:${docIdOrPath}`);
    return { upserted: 0, deduped: 0 };
  }

  const doc = stored.document;
  if (isBrainNotePath(doc.relativePath)) {
    const absPath = path.join(ctx.uploadedDocsRoot, doc.relativePath);
    const rawMarkdown = fs.existsSync(absPath)
      ? fs.readFileSync(absPath, "utf8")
      : stored.extractedText;
    const parsed = parseBrainNote(rawMarkdown, {
      fallbackTitle: doc.title,
      fallbackId: doc.id,
      nowIso: doc.updatedAt
    });
    const safeBody = redactStrict(ctx.redactor, parsed.cleanBody || parsed.frontmatter.title);
    const safeTitle = redactStrict(ctx.redactor, parsed.frontmatter.title);
    const itemId = `brain:${doc.id}`;
    const primaryRepo =
      parsed.frontmatter.repos.length === 1 ? parsed.frontmatter.repos[0]! : null;
    const status = doc.archivedAt
      ? "archived"
      : parsed.frontmatter.status === "superseded"
        ? "superseded"
        : "active";

    const item: MemoryItemRecord = {
      id: itemId,
      sourceKind: "brain_note",
      authorityTier: 3,
      status,
      sourceGroupKey: `brain:${doc.id}`,
      repoName: primaryRepo,
      sessionId: null,
      messageId: null,
      filePath: doc.relativePath,
      title: safeTitle,
      content: safeBody,
      contentSha256: computeContentSha256(safeBody),
      metadata: {
        brainId: parsed.frontmatter.id,
        kind: parsed.frontmatter.kind,
        repos: parsed.frontmatter.repos,
        tags: parsed.frontmatter.tags,
        derived_from: parsed.frontmatter.derivedFrom,
        supersedes: parsed.frontmatter.supersedes
      },
      createdAt: doc.createdAt,
      updatedAt: doc.updatedAt
    };

    const edgeCandidates = extractBrainEdges(
      parsed.frontmatter,
      parsed.wikilinks,
      (ref) => resolveBrainNoteRef(ctx.db, ctx.uploadedDocsRoot, ref)
    );
    const edges: MemoryEdgeRecord[] = edgeCandidates.map((c) => ({
      id: buildEdgeId(itemId, c.relType, c.dstId),
      srcId: itemId,
      dstId: c.dstId,
      relType: c.relType,
      createdAt: doc.updatedAt
    }));

    // Edges are only stored when both ends exist, and session messages are indexed later
    // (debounced after the turn), so index the source session now if its message is missing.
    for (const ref of parsed.frontmatter.derivedFrom) {
      const sessionRef = parseSessionRef(ref);
      if (sessionRef?.messageId && !(await ctx.memoryIndex.getItem(`msg:${sessionRef.messageId}`))) {
        await indexSessionIntoMemory(ctx, sessionRef.sessionId);
      }
    }

    // Keep superseded targets updated too if referenced
    for (const oldRef of parsed.frontmatter.supersedes) {
      const resolvedOldId = resolveBrainNoteRef(ctx.db, ctx.uploadedDocsRoot, oldRef);
      if (resolvedOldId?.startsWith("brain:")) {
        await ctx.memoryIndex.setStatus(resolvedOldId, "superseded").catch(() => {});
      }
    }

    return ctx.memoryIndex.upsertItems([item], edges);
  }

  // Regular document or PRD task
  const isTask = doc.zone === "tasks";
  const inBrain = !isTask && Boolean(doc.inBrainAt);
  const taskRecord = isTask ? ctx.db.getTaskByPath(doc.relativePath) : null;
  const rawBody = stripHtmlComments(stored.extractedText || "").trim();
  const textForIndex =
    rawBody.length > 0
      ? rawBody
      : `${doc.title}\nFile: ${doc.filename} (${doc.mimeType})`;
  const safeContent = redactStrict(ctx.redactor, textForIndex);
  const safeTitle = redactStrict(ctx.redactor, doc.title);

  const item: MemoryItemRecord = {
    id: isTask && taskRecord ? `task:${taskRecord.id}` : `doc:${doc.id}`,
    sourceKind: isTask ? "task" : "document",
    // Plan 48 D5: a library note included in the Brain carries Brain-note authority.
    authorityTier: inBrain ? 3 : 2,
    status: doc.archivedAt ? "archived" : "active",
    sourceGroupKey: `doc:${doc.id}`,
    repoName: taskRecord?.repo ?? null,
    sessionId: null,
    messageId: null,
    filePath: doc.relativePath,
    title: safeTitle,
    content: safeContent,
    contentSha256: computeContentSha256(safeContent),
    metadata: {
      zone: doc.zone,
      mimeType: doc.mimeType,
      extractionStatus: doc.extractionStatus,
      ...(inBrain ? { inBrain: true } : {}),
      ...(taskRecord ? { taskState: taskRecord.state, labels: taskRecord.labels } : {})
    },
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt
  };
  return ctx.memoryIndex.upsertItems([item]);
}

export async function indexArtifactIntoMemory(
  ctx: IndexerContext,
  artifactId: string
): Promise<{ upserted: number; deduped: number }> {
  if (!ctx.memoryIndex.enabled) return { upserted: 0, deduped: 0 };
  const snapshot = ctx.adbClient.getSnapshot();
  if (snapshot.quotaStage === "pause_index" || snapshot.quotaStage === "hard_stop") {
    return { upserted: 0, deduped: 0 };
  }
  const art = ctx.db.getArtifact(artifactId);
  if (!art) return { upserted: 0, deduped: 0 };

  const safeContent = redactStrict(ctx.redactor, art.content);
  const safeTitle = redactStrict(ctx.redactor, art.title);
  const item: MemoryItemRecord = {
    id: `art:${art.id}`,
    sourceKind: "artifact",
    authorityTier: 2,
    status: "active",
    sourceGroupKey: `session:${art.sessionId}`,
    repoName: art.repoName,
    sessionId: art.sessionId,
    messageId: art.messageId,
    filePath: art.filePath,
    title: safeTitle,
    content: safeContent,
    contentSha256: computeContentSha256(safeContent),
    metadata: { artifactKind: art.kind, sourceHash: art.sourceHash },
    createdAt: art.createdAt,
    updatedAt: art.createdAt
  };
  return ctx.memoryIndex.upsertItems([item]);
}

export async function indexVerificationIntoMemory(
  ctx: IndexerContext,
  jobId: string
): Promise<{ upserted: number; deduped: number }> {
  if (!ctx.memoryIndex.enabled) return { upserted: 0, deduped: 0 };
  const snapshot = ctx.adbClient.getSnapshot();
  if (snapshot.quotaStage === "pause_index" || snapshot.quotaStage === "hard_stop") {
    return { upserted: 0, deduped: 0 };
  }
  const job = ctx.db.getVerificationJob(jobId);
  if (!job) return { upserted: 0, deduped: 0 };

  const stepLines = job.steps.map(
    (s) => `- ${s.name}: ${s.status}${s.detail ? ` (${s.detail})` : ""}`
  );
  const mediaNames = job.media.map((m) => `${m.kind}:${m.filename}`);
  const summaryLines = [
    `Verification ${job.kind} on ${job.repoName}: ${job.state}`,
    ...(job.commitSha ? [`Commit: ${job.commitSha}`] : []),
    ...(stepLines.length > 0 ? ["Steps:", ...stepLines] : []),
    ...(job.error ? [`Error: ${job.error}`] : []),
    ...(mediaNames.length > 0 ? [`Media: ${mediaNames.join(", ")}`] : []),
    ...(job.driveFolderUrl ? [`Drive: ${job.driveFolderUrl}`] : [])
  ];
  const safeContent = redactStrict(ctx.redactor, summaryLines.join("\n"));
  const item: MemoryItemRecord = {
    id: `ver:${job.id}`,
    sourceKind: "verification",
    authorityTier: 2,
    status: "active",
    sourceGroupKey: `session:${job.sessionId}`,
    repoName: job.repoName,
    sessionId: job.sessionId,
    messageId: null,
    filePath: null,
    title: `Verification ${job.state}: ${job.repoName} (${job.kind})`,
    content: safeContent,
    contentSha256: computeContentSha256(safeContent),
    metadata: {
      kind: job.kind,
      state: job.state,
      taskId: job.taskId,
      mediaCount: job.media.length,
      driveFolderUrl: job.driveFolderUrl
    },
    createdAt: job.createdAt,
    updatedAt: job.endedAt ?? job.createdAt
  };
  return ctx.memoryIndex.upsertItems([item]);
}

export async function reindexAllIntoMemory(
  ctx: IndexerContext
): Promise<{ sessions: number; documents: number; artifacts: number; verifications: number }> {
  if (!ctx.memoryIndex.enabled) {
    return { sessions: 0, documents: 0, artifacts: 0, verifications: 0 };
  }
  await ctx.memoryIndex.clearAll();
  let sessions = 0;
  let documents = 0;
  let artifacts = 0;
  let verifications = 0;

  // Index curated docs & brain notes first so Layer 2 authority wins SHA dedup cleanly
  const allDocs = [
    ...ctx.db.listDocuments({ archived: "all", limit: 2000 })
  ].sort((a, b) => Number(isBrainNotePath(b.relativePath)) - Number(isBrainNotePath(a.relativePath)));
  for (const doc of allDocs) {
    await indexDocumentIntoMemory(ctx, doc.id);
    documents += 1;
  }
  for (const art of ctx.db.listArtifacts({ limit: 500 })) {
    await indexArtifactIntoMemory(ctx, art.id);
    artifacts += 1;
  }
  for (const job of ctx.db.listVerificationJobs({ limit: 500 })) {
    await indexVerificationIntoMemory(ctx, job.id);
    verifications += 1;
  }
  for (const session of ctx.db.listSessions({ nonEmptyOnly: true })) {
    await indexSessionIntoMemory(ctx, session.id);
    sessions += 1;
  }
  return { sessions, documents, artifacts, verifications };
}

function readBrainNoteRepos(
  uploadedDocsRoot: string | undefined,
  doc: { relativePath: string; title: string; id: string; updatedAt: string }
): string[] {
  if (!uploadedDocsRoot) return [];
  const absPath = path.join(uploadedDocsRoot, doc.relativePath);
  if (!fs.existsSync(absPath)) return [];
  return parseBrainNote(fs.readFileSync(absPath, "utf8"), {
    fallbackTitle: doc.title,
    fallbackId: doc.id,
    nowIso: doc.updatedAt
  }).frontmatter.repos;
}

/** Title words that carry meaning (for the session-title leg of the SQLite fallback). */
function significantTokens(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => t.length >= 3 && !FALLBACK_STOPWORDS.has(t));
}

const FALLBACK_STOPWORDS = new Set([
  "the", "and", "for", "with", "what", "when", "where", "which", "who", "how", "did", "does",
  "was", "were", "are", "you", "your", "about", "this", "that", "from", "have", "has", "can"
]);

/**
 * Local SQLite FTS5 + session title fallback when Oracle ADB is off or degraded.
 */
export function searchLocalFallback(
  db: RelayDatabase,
  options: {
    query: string;
    scope?: MemorySearchScope;
    /** PWA repo filter. */
    repoName?: string | null;
    /** Plan 48 D1: what the caller may see. */
    viewer?: MemoryViewer;
    excludeSessionId?: string;
    limit?: number;
    state?: "off" | "degraded" | "stopped";
    degradedReason?: string;
    /** Lets the viewer check read a Brain note's `repos` front matter. */
    uploadedDocsRoot?: string;
  }
): MemorySearchResponse {
  const limit = Math.min(50, Math.max(1, options.limit ?? 20));
  const scope = options.scope ?? "all";
  const allowedKinds = new Set(resolveSourceKindsForScope(scope));
  const trimmed = options.query.trim();
  const hits: MemorySearchHit[] = [];
  const visible = (item: VisibilityItem): boolean =>
    (!options.viewer || canViewMemoryItem(options.viewer, item)) &&
    !(options.excludeSessionId && item.sessionId === options.excludeSessionId);

  if (allowedKinds.has("brain_note") || allowedKinds.has("document") || allowedKinds.has("task")) {
    const docs = trimmed
      ? db.searchDocuments(trimmed, { archived: "active", limit: limit * 2 })
      : db.listDocuments({ archived: "active", limit });
    for (const doc of docs) {
      const isBrain = isBrainNotePath(doc.relativePath);
      const isTask = doc.zone === "tasks";
      const inBrain = !isBrain && !isTask && Boolean(doc.inBrainAt);
      const sourceKind = isBrain ? "brain_note" : isTask ? "task" : "document";
      if (!allowedKinds.has(sourceKind)) continue;
      if (scope === "brain" && sourceKind === "document" && !inBrain) continue;
      // A Brain note's scope lives in its front matter, as it does in the ADB index.
      const brainRepos = isBrain ? readBrainNoteRepos(options.uploadedDocsRoot, doc) : [];
      const repoName = doc.task?.repo ?? (brainRepos.length === 1 ? brainRepos[0]! : null);
      if (options.repoName && repoName && repoName !== options.repoName) continue;
      if (!visible({ sourceKind, repoName, sessionId: null, metadata: { repos: brainRepos } })) continue;
      hits.push({
        id: isBrain ? `brain:${doc.id}` : isTask && doc.task ? `task:${doc.task.id}` : `doc:${doc.id}`,
        sourceKind,
        authorityTier: isBrain || inBrain ? 3 : 2,
        status: doc.brainStatus ?? "active",
        sourceGroupKey: isBrain ? `brain:${doc.id}` : `doc:${doc.id}`,
        repoName,
        sessionId: null,
        messageId: null,
        filePath: doc.relativePath,
        title: doc.title,
        snippet: doc.snippet ?? doc.relativePath,
        score: isBrain || inBrain ? 0.9 : 0.7,
        ...(doc.brainKind ? { brainKind: doc.brainKind } : {}),
        createdAt: doc.createdAt,
        updatedAt: doc.updatedAt
      });
    }
  }

  if (allowedKinds.has("artifact")) {
    for (const art of db.listArtifacts({ query: trimmed || undefined, limit })) {
      if (options.repoName && art.repoName !== options.repoName) continue;
      if (!visible({ sourceKind: "artifact", repoName: art.repoName, sessionId: art.sessionId })) {
        continue;
      }
      hits.push({
        id: `art:${art.id}`,
        sourceKind: "artifact",
        authorityTier: 2,
        status: "active",
        sourceGroupKey: `session:${art.sessionId}`,
        repoName: art.repoName,
        sessionId: art.sessionId,
        messageId: art.messageId,
        filePath: art.filePath,
        title: art.title,
        snippet: buildSnippet(art.content, trimmed),
        score: 0.65,
        createdAt: art.createdAt,
        updatedAt: art.createdAt
      });
    }
  }

  if (allowedKinds.has("session_message")) {
    const queryTokens = significantTokens(trimmed);
    for (const session of db.listSessions({ nonEmptyOnly: true })) {
      if (hits.length >= limit) break;
      if (options.repoName && session.repoName !== options.repoName) continue;
      if (
        !visible({ sourceKind: "session_message", repoName: session.repoName, sessionId: session.id })
      ) {
        continue;
      }
      const titleTokens = new Set(significantTokens(session.title));
      const matches = queryTokens.length === 0 || queryTokens.some((t) => titleTokens.has(t));
      if (!matches) continue;
      hits.push({
        id: `session:${session.id}`,
        sourceKind: "session_message",
        authorityTier: 1,
        status: "active",
        sourceGroupKey: `session:${session.id}`,
        repoName: session.repoName,
        sessionId: session.id,
        messageId: null,
        filePath: null,
        title: session.title,
        snippet: `${session.repoName ?? "Context session"} · ${session.providerId}`,
        score: 0.45,
        createdAt: session.createdAt,
        updatedAt: session.updatedAt
      });
    }
  }

  return {
    state: options.state ?? "off",
    fallback: "sqlite_fts",
    ...(options.degradedReason ? { degradedReason: options.degradedReason } : {}),
    hits: hits.slice(0, limit)
  };
}
