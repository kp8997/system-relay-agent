import {
  MEMORY_SOURCE_KINDS,
  type AdbHealthState,
  type BrainNoteKind,
  type MemoryAlsoInRef,
  type MemoryEdgeRecord,
  type MemoryEdgeType,
  type MemoryItemRecord,
  type MemoryItemStatus,
  type MemoryRelatedItem,
  type MemoryRelatedResponse,
  type MemorySearchHit,
  type MemorySearchResponse,
  type MemorySearchScope,
  type MemorySimilarMatch,
  type MemorySimilarResponse,
  type MemorySourceKind
} from "../../shared/memory.js";
import type { AdbClient } from "./client.js";
import { ADB_INDEX_MODE_META_KEY } from "./ddl.js";
import { truncateUtf8 } from "./historyStore.js";
import { applyAuthorityAndDiversity, lexicalCosineSimilarity } from "./dedup.js";
import { buildOracleTextQuery, fuseHybridScores } from "./hybridSearch.js";
import { chunkForEmbedding } from "./chunking.js";
import {
  canViewMemoryItem,
  metadataRepos,
  viewerSqlFilter,
  type MemoryViewer
} from "../memoryVisibility.js";

/**
 * Plan 32: `MemoryIndex` port (`NoopMemoryIndex`, `MemoryMemoryIndex`, `OracleMemoryIndex`).
 */

export interface MemorySearchQuery {
  query: string;
  scope?: MemorySearchScope;
  repoName?: string | null;
  sourceKinds?: readonly MemorySourceKind[];
  /** When set, includes matching global brain notes (repos: []) alongside repoName hits. */
  includeGlobalBrain?: boolean;
  /** Plan 48: who is asking. Applied before ranking; omitted means no visibility limit. */
  viewer?: MemoryViewer;
  /** Plan 48: leave out this session's own items (the brief already has them in context). */
  excludeSessionId?: string;
  includeSuperseded?: boolean;
  includeArchived?: boolean;
  limit?: number;
}

/** How many nearest items each search leg ranks before authority and diversity rules. */
const CANDIDATE_POOL = 60;
/** hvx mode filters after ranking, so a restricted viewer needs a deeper pool. */
const HVX_FILTERED_POOL = 300;

export interface MemoryIndex {
  readonly enabled: boolean;
  upsertItems(
    items: readonly MemoryItemRecord[],
    edges?: readonly MemoryEdgeRecord[]
  ): Promise<{ upserted: number; deduped: number }>;
  deleteBySession(sessionId: string): Promise<number>;
  deleteById(id: string): Promise<number>;
  setStatus(id: string, status: MemoryItemStatus): Promise<void>;
  search(query: MemorySearchQuery): Promise<MemorySearchResponse>;
  getItem(id: string): Promise<MemoryItemRecord | null>;
  getRelated(
    id: string,
    options?: { limit?: number; includeSuperseded?: boolean; repoFilter?: string | null; includeGlobalBrain?: boolean }
  ): Promise<MemoryRelatedResponse>;
  findSimilarBrainNotes(input: {
    title: string;
    content: string;
    excludeId?: string;
    minScore?: number;
    limit?: number;
  }): Promise<MemorySimilarResponse>;
  pruneOldestSessions(batchLimit?: number): Promise<number>;
  listItems(filter?: {
    sourceKind?: MemorySourceKind;
    repoName?: string | null;
    status?: MemoryItemStatus;
    limit?: number;
  }): Promise<MemoryItemRecord[]>;
  clearAll(): Promise<void>;
  countStats(): Promise<{ items: number; brainNotes: number; edges: number }>;
}

export function resolveSourceKindsForScope(
  scope: MemorySearchScope = "all",
  explicit?: readonly MemorySourceKind[]
): MemorySourceKind[] {
  if (explicit && explicit.length > 0) {
    return [...explicit];
  }
  switch (scope) {
    case "brain":
      // Library notes included in the Brain (plan 48 D5) are documents with `metadata.inBrain`.
      return ["brain_note", "document"];
    case "sessions":
      return ["session_message"];
    case "docs":
      return ["brain_note", "document", "task"];
    case "history":
      return ["artifact", "verification", "task", "session_message"];
    case "all":
    default:
      return [...MEMORY_SOURCE_KINDS];
  }
}

export function buildSnippet(content: string, query?: string): string {
  const clean = content.replace(/\s+/g, " ").trim();
  if (clean.length <= 220) {
    return clean;
  }
  if (query && query.trim().length > 0) {
    const firstToken = query.trim().toLowerCase().split(/\s+/)[0] ?? "";
    const idx = firstToken ? clean.toLowerCase().indexOf(firstToken) : -1;
    if (idx > 60) {
      const start = Math.max(0, idx - 60);
      return `…${clean.slice(start, start + 210)}…`;
    }
  }
  return `${clean.slice(0, 218)}…`;
}

function itemMatchesFilter(
  item: MemoryItemRecord,
  query: MemorySearchQuery,
  allowedKinds: ReadonlySet<MemorySourceKind>
): boolean {
  if (!allowedKinds.has(item.sourceKind)) {
    return false;
  }
  if (query.scope === "brain" && item.sourceKind === "document" && item.metadata.inBrain !== true) {
    return false;
  }
  if (query.excludeSessionId && item.sessionId === query.excludeSessionId) {
    return false;
  }
  if (query.viewer && !canViewMemoryItem(query.viewer, item)) {
    return false;
  }
  if (!query.includeSuperseded && item.status === "superseded") {
    return false;
  }
  if (!query.includeArchived && item.status === "archived") {
    return false;
  }
  // PWA repo filter (the viewer check above is what limits sessions).
  if (query.repoName) {
    const repos = metadataRepos(item.metadata);
    const matchesRepo = item.repoName === query.repoName || repos.includes(query.repoName);
    const isGlobalBrain =
      Boolean(query.includeGlobalBrain) &&
      item.sourceKind === "brain_note" &&
      !item.repoName &&
      repos.length === 0;
    if (!matchesRepo && !isGlobalBrain) {
      return false;
    }
  }
  return true;
}

/** SQL `AND …` narrowing for search candidates: visibility, PWA repo filter, Brain scope. */
function buildCandidateFilter(
  query: MemorySearchQuery,
  alias: string
): { clause: string; binds: Record<string, unknown> } {
  let clause = "";
  const binds: Record<string, unknown> = {};
  if (query.viewer) {
    const v = viewerSqlFilter(query.viewer, alias);
    clause += v.clause;
    Object.assign(binds, v.binds);
  }
  if (query.repoName) {
    // Multi-repo Brain notes store no repo_name; the exact repos check runs in JS.
    clause += ` AND (${alias}.repo_name IS NULL OR ${alias}.repo_name = :fRepo)`;
    binds.fRepo = query.repoName;
  }
  if (query.scope === "brain") {
    clause += ` AND ${alias}.authority_tier = 3`;
  }
  if (query.excludeSessionId) {
    clause += ` AND (${alias}.session_id IS NULL OR ${alias}.session_id <> :xSid)`;
    binds.xSid = query.excludeSessionId;
  }
  return { clause, binds };
}

function keywordOverlapScore(haystack: string, query: string): number {
  const tokens = query
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_-]+/gu, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 2);
  if (tokens.length === 0) return 0;
  const lower = haystack.toLowerCase();
  let matched = 0;
  for (const tok of tokens) {
    if (lower.includes(tok)) {
      matched += 1;
    }
  }
  return matched / tokens.length;
}

function toHit(item: MemoryItemRecord, score: number, query: string): MemorySearchHit {
  const tags = Array.isArray(item.metadata.tags)
    ? (item.metadata.tags as unknown[]).filter((v): v is string => typeof v === "string")
    : undefined;
  const brainKind =
    typeof item.metadata.kind === "string" ? (item.metadata.kind as BrainNoteKind) : undefined;
  const alsoIn = Array.isArray(item.metadata.also_in)
    ? (item.metadata.also_in as MemoryAlsoInRef[])
    : undefined;
  return {
    id: item.id,
    sourceKind: item.sourceKind,
    authorityTier: item.authorityTier,
    status: item.status,
    sourceGroupKey: item.sourceGroupKey,
    repoName: item.repoName,
    sessionId: item.sessionId,
    messageId: item.messageId,
    filePath: item.filePath,
    title: item.title,
    snippet: buildSnippet(item.content, query),
    score,
    ...(brainKind ? { brainKind } : {}),
    ...(tags && tags.length > 0 ? { tags } : {}),
    ...(alsoIn && alsoIn.length > 0 ? { alsoIn } : {}),
    createdAt: item.createdAt,
    updatedAt: item.updatedAt
  };
}

export class NoopMemoryIndex implements MemoryIndex {
  readonly enabled = false;

  async upsertItems(): Promise<{ upserted: number; deduped: number }> {
    return { upserted: 0, deduped: 0 };
  }

  async deleteBySession(): Promise<number> {
    return 0;
  }

  async deleteById(): Promise<number> {
    return 0;
  }

  async setStatus(): Promise<void> {}

  async search(): Promise<MemorySearchResponse> {
    return { state: "off", hits: [] };
  }

  async getItem(): Promise<MemoryItemRecord | null> {
    return null;
  }

  async getRelated(): Promise<MemoryRelatedResponse> {
    return { state: "off", item: null, related: [] };
  }

  async findSimilarBrainNotes(): Promise<MemorySimilarResponse> {
    return { state: "off", matches: [] };
  }

  async pruneOldestSessions(): Promise<number> {
    return 0;
  }

  async listItems(): Promise<MemoryItemRecord[]> {
    return [];
  }

  async clearAll(): Promise<void> {}

  async countStats(): Promise<{ items: number; brainNotes: number; edges: number }> {
    return { items: 0, brainNotes: 0, edges: 0 };
  }
}

export class MemoryMemoryIndex implements MemoryIndex {
  readonly enabled = true;
  private readonly items = new Map<string, MemoryItemRecord>();
  private readonly edges = new Map<string, MemoryEdgeRecord>();
  private forcedError: string | null = null;

  setForcedError(message: string | null): void {
    this.forcedError = message;
  }

  async upsertItems(
    items: readonly MemoryItemRecord[],
    edges: readonly MemoryEdgeRecord[] = []
  ): Promise<{ upserted: number; deduped: number }> {
    if (this.forcedError) {
      throw new Error(this.forcedError);
    }
    let upserted = 0;
    let deduped = 0;

    for (const incoming of items) {
      let duplicateOf: MemoryItemRecord | null = null;
      for (const existing of this.items.values()) {
        if (
          existing.id !== incoming.id &&
          existing.sourceGroupKey === incoming.sourceGroupKey &&
          existing.contentSha256 === incoming.contentSha256
        ) {
          duplicateOf = existing;
          break;
        }
      }

      if (duplicateOf && duplicateOf.authorityTier >= incoming.authorityTier) {
        const currentRefs = Array.isArray(duplicateOf.metadata.also_in)
          ? (duplicateOf.metadata.also_in as MemoryAlsoInRef[])
          : [];
        if (!currentRefs.some((r) => r.id === incoming.id)) {
          const ref: MemoryAlsoInRef = {
            id: incoming.id,
            sourceKind: incoming.sourceKind,
            title: incoming.title,
            filePath: incoming.filePath,
            sessionId: incoming.sessionId
          };
          duplicateOf.metadata = {
            ...duplicateOf.metadata,
            also_in: [...currentRefs, ref]
          };
        }
        deduped += 1;
        continue;
      }

      if (duplicateOf && duplicateOf.authorityTier < incoming.authorityTier) {
        this.items.delete(duplicateOf.id);
        const existingRefs = Array.isArray(incoming.metadata.also_in)
          ? (incoming.metadata.also_in as MemoryAlsoInRef[])
          : [];
        const mergedRefs: MemoryAlsoInRef[] = [
          ...existingRefs,
          {
            id: duplicateOf.id,
            sourceKind: duplicateOf.sourceKind,
            title: duplicateOf.title,
            filePath: duplicateOf.filePath,
            sessionId: duplicateOf.sessionId
          }
        ];
        this.items.set(incoming.id, {
          ...incoming,
          metadata: { ...incoming.metadata, also_in: mergedRefs }
        });
        upserted += 1;
        continue;
      }

      this.items.set(incoming.id, {
        ...incoming,
        metadata: { ...incoming.metadata }
      });
      upserted += 1;
    }

    for (const item of items) {
      for (const [edgeId, edge] of this.edges) {
        if (edge.srcId === item.id) {
          this.edges.delete(edgeId);
        }
      }
    }
    for (const edge of edges) {
      this.edges.set(edge.id, edge);
    }

    return { upserted, deduped };
  }

  async deleteBySession(sessionId: string): Promise<number> {
    if (this.forcedError) throw new Error(this.forcedError);
    let deleted = 0;
    for (const [id, item] of this.items) {
      if (item.sessionId === sessionId && item.sourceKind === "session_message") {
        this.items.delete(id);
        deleted += 1;
      }
    }
    this.pruneDanglingEdges();
    return deleted;
  }

  async deleteById(id: string): Promise<number> {
    if (this.forcedError) throw new Error(this.forcedError);
    const existed = this.items.delete(id);
    this.pruneDanglingEdges();
    return existed ? 1 : 0;
  }

  async setStatus(id: string, status: MemoryItemStatus): Promise<void> {
    if (this.forcedError) throw new Error(this.forcedError);
    const item = this.items.get(id);
    if (item) {
      this.items.set(id, { ...item, status, updatedAt: new Date().toISOString() });
    }
  }

  async search(query: MemorySearchQuery): Promise<MemorySearchResponse> {
    if (this.forcedError) {
      return { state: "degraded", hits: [], degradedReason: this.forcedError };
    }
    const allowedKinds = new Set(resolveSourceKindsForScope(query.scope, query.sourceKinds));
    const trimmed = query.query.trim();
    const limit = Math.min(50, Math.max(1, query.limit ?? 20));
    const candidates: MemorySearchHit[] = [];

    for (const item of this.items.values()) {
      if (!itemMatchesFilter(item, query, allowedKinds)) {
        continue;
      }
      if (!trimmed) {
        candidates.push(toHit(item, 0.5, ""));
        continue;
      }
      const combinedText = `${item.title}\n${item.content}\n${(item.filePath ?? "")}`;
      const kw = keywordOverlapScore(combinedText, trimmed);
      const vec = lexicalCosineSimilarity(combinedText, trimmed);
      // Hybrid fusion (weighted keyword + semantic similarity)
      const score = kw * 0.45 + vec * 0.55;
      if (score > 0.04) {
        candidates.push(toHit(item, score, trimmed));
      }
    }

    const ranked = applyAuthorityAndDiversity(candidates, {
      limit,
      maxPerSourceGroup: 2,
      nearDupThreshold: 0.92
    });
    return { state: "ok", hits: ranked };
  }

  async getItem(id: string): Promise<MemoryItemRecord | null> {
    return this.items.get(id) ?? null;
  }

  async getRelated(
    id: string,
    options: {
      limit?: number;
      includeSuperseded?: boolean;
      repoFilter?: string | null;
      includeGlobalBrain?: boolean;
    } = {}
  ): Promise<MemoryRelatedResponse> {
    if (this.forcedError) {
      return { state: "degraded", item: null, related: [], degradedReason: this.forcedError };
    }
    const root = this.items.get(id) ?? null;
    if (!root) {
      return { state: "ok", item: null, related: [] };
    }
    const limit = Math.min(30, Math.max(1, options.limit ?? 12));
    const related: MemoryRelatedItem[] = [];
    const seenIds = new Set<string>([id]);

    const visible = (candidate: MemoryItemRecord): boolean => {
      if (!options.includeSuperseded && candidate.status === "superseded") return false;
      if (candidate.status === "archived") return false;
      if (options.repoFilter) {
        const repos = Array.isArray(candidate.metadata.repos)
          ? (candidate.metadata.repos as unknown[]).filter((v): v is string => typeof v === "string")
          : [];
        const matchesRepo = candidate.repoName === options.repoFilter || repos.includes(options.repoFilter);
        const isGlobalBrain =
          Boolean(options.includeGlobalBrain) &&
          candidate.sourceKind === "brain_note" &&
          !candidate.repoName &&
          repos.length === 0;
        return matchesRepo || isGlobalBrain;
      }
      return true;
    };

    // 1-2 hop graph traversal over memory_edges
    const queue: Array<{ nodeId: string; hops: number }> = [{ nodeId: id, hops: 0 }];
    while (queue.length > 0 && related.length < limit) {
      const current = queue.shift()!;
      if (current.hops >= 2) continue;
      for (const edge of this.edges.values()) {
        const nextHop = current.hops + 1;
        if (edge.srcId === current.nodeId && !seenIds.has(edge.dstId)) {
          const target = this.items.get(edge.dstId);
          if (target && visible(target)) {
            seenIds.add(target.id);
            related.push({
              item: target,
              relation: edge.relType,
              direction: "outbound",
              hops: nextHop
            });
            queue.push({ nodeId: target.id, hops: nextHop });
          }
        } else if (edge.dstId === current.nodeId && !seenIds.has(edge.srcId)) {
          const source = this.items.get(edge.srcId);
          if (source && visible(source)) {
            seenIds.add(source.id);
            related.push({
              item: source,
              relation: edge.relType,
              direction: "inbound",
              hops: nextHop
            });
            queue.push({ nodeId: source.id, hops: nextHop });
          }
        }
      }
    }

    // Semantic neighbors if slots remain
    if (related.length < limit) {
      const semantic: Array<{ item: MemoryItemRecord; score: number }> = [];
      for (const candidate of this.items.values()) {
        if (seenIds.has(candidate.id) || !visible(candidate)) continue;
        const sim = lexicalCosineSimilarity(
          `${root.title}\n${root.content}`,
          `${candidate.title}\n${candidate.content}`
        );
        if (sim >= 0.15) {
          semantic.push({ item: candidate, score: sim });
        }
      }
      semantic.sort((a, b) => b.score - a.score);
      for (const entry of semantic) {
        if (related.length >= limit) break;
        related.push({
          item: entry.item,
          relation: "SEMANTIC_NEIGHBOR",
          direction: "semantic",
          hops: 1,
          score: Number(entry.score.toFixed(4))
        });
      }
    }

    return { state: "ok", item: root, related };
  }

  async findSimilarBrainNotes(input: {
    title: string;
    content: string;
    excludeId?: string;
    minScore?: number;
    limit?: number;
  }): Promise<MemorySimilarResponse> {
    if (this.forcedError) {
      return { state: "degraded", matches: [], degradedReason: this.forcedError };
    }
    const minScore = input.minScore ?? 0.85;
    const limit = Math.min(10, Math.max(1, input.limit ?? 5));
    const probe = `${input.title}\n${input.content}`;
    const matches: MemorySimilarMatch[] = [];

    for (const item of this.items.values()) {
      if (item.sourceKind !== "brain_note" || item.status !== "active") {
        continue;
      }
      if (input.excludeId && (item.id === input.excludeId || item.id === `brain:${input.excludeId}`)) {
        continue;
      }
      const sim = lexicalCosineSimilarity(probe, `${item.title}\n${item.content}`);
      if (sim >= minScore) {
        matches.push({
          id: item.id,
          title: item.title,
          relativePath: item.filePath,
          kind:
            typeof item.metadata.kind === "string"
              ? (item.metadata.kind as BrainNoteKind)
              : null,
          score: Number(sim.toFixed(4)),
          snippet: buildSnippet(item.content)
        });
      }
    }
    matches.sort((a, b) => b.score - a.score);
    return { state: "ok", matches: matches.slice(0, limit) };
  }

  async pruneOldestSessions(batchLimit = 200): Promise<number> {
    if (this.forcedError) throw new Error(this.forcedError);
    const sessionItems = [...this.items.values()]
      .filter((item) => item.sourceKind === "session_message")
      .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt))
      .slice(0, batchLimit);
    for (const item of sessionItems) {
      this.items.delete(item.id);
    }
    this.pruneDanglingEdges();
    return sessionItems.length;
  }

  async listItems(
    filter: {
      sourceKind?: MemorySourceKind;
      repoName?: string | null;
      status?: MemoryItemStatus;
      limit?: number;
    } = {}
  ): Promise<MemoryItemRecord[]> {
    const limit = Math.min(500, Math.max(1, filter.limit ?? 100));
    return [...this.items.values()]
      .filter((item) => {
        if (filter.sourceKind && item.sourceKind !== filter.sourceKind) return false;
        if (filter.status && item.status !== filter.status) return false;
        if (filter.repoName && item.repoName !== filter.repoName) return false;
        return true;
      })
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, limit);
  }

  async clearAll(): Promise<void> {
    this.items.clear();
    this.edges.clear();
  }

  async countStats(): Promise<{ items: number; brainNotes: number; edges: number }> {
    let brainNotes = 0;
    for (const item of this.items.values()) {
      if (item.sourceKind === "brain_note") brainNotes += 1;
    }
    return {
      items: this.items.size,
      brainNotes,
      edges: this.edges.size
    };
  }

  private pruneDanglingEdges(): void {
    for (const [edgeId, edge] of this.edges) {
      if (!this.items.has(edge.srcId) && !this.items.has(edge.dstId)) {
        this.edges.delete(edgeId);
      }
    }
  }
}

export class OracleMemoryIndex implements MemoryIndex {
  readonly enabled = true;
  private readonly client: AdbClient;

  constructor(client: AdbClient) {
    this.client = client;
  }

  private prefixIndexText(text: string): string {
    return this.client.config.embedPrefixMode === "e5" ? `passage: ${text}` : text;
  }

  private prefixQueryText(text: string): string {
    return this.client.config.embedPrefixMode === "e5" ? `query: ${text}` : text;
  }

  private stateOnError(): AdbHealthState {
    return this.client.state === "stopped" ? "stopped" : "degraded";
  }

  async upsertItems(
    items: readonly MemoryItemRecord[],
    edges: readonly MemoryEdgeRecord[] = []
  ): Promise<{ upserted: number; deduped: number }> {
    if (items.length === 0 && edges.length === 0) {
      return { upserted: 0, deduped: 0 };
    }
    return this.client.withConnection(async (conn) => {
      let upserted = 0;
      let deduped = 0;
      const modeRes = await conn.execute<{ VALUE?: string }>(
        "SELECT value AS VALUE FROM memory_meta WHERE key = :key",
        { key: ADB_INDEX_MODE_META_KEY }
      );
      const indexMode = modeRes.rows?.[0]?.VALUE === "hvx" ? "hvx" : "chunks";

      for (const item of items) {
        const dupRes = await conn.execute<{
          ID: string;
          AUTHORITY_TIER: number;
          METADATA: unknown;
        }>(
          `SELECT id AS ID, authority_tier AS AUTHORITY_TIER, metadata AS METADATA
           FROM memory_items
           WHERE source_group_key = :grp AND content_sha256 = :sha AND id <> :id
           FETCH FIRST 1 ROWS ONLY`,
          { grp: item.sourceGroupKey, sha: item.contentSha256, id: item.id }
        );
        const dup = dupRes.rows?.[0];
        if (dup && Number(dup.AUTHORITY_TIER) >= item.authorityTier) {
          deduped += 1;
          continue;
        }
        const indexedContent = this.prefixIndexText(`${item.title}\n\n${item.content}`);
        // Each bind appears once (values flow through the USING row), and long text is bound
        // as a CLOB: see AdbClient.clobBind. VARCHAR2 limits are bytes, so truncate on bytes.
        await conn.execute(
          `MERGE INTO memory_items t
           USING (
             SELECT :id AS id, :sourceKind AS source_kind, :authorityTier AS authority_tier,
                    :status AS status, :sourceGroupKey AS source_group_key, :repoName AS repo_name,
                    :sessionId AS session_id, :messageId AS message_id, :filePath AS file_path,
                    :title AS title, :content AS content, :contentSha256 AS content_sha256,
                    :metadata AS metadata, :createdAt AS created_at, :updatedAt AS updated_at
             FROM DUAL
           ) s ON (t.id = s.id)
           WHEN MATCHED THEN UPDATE SET
             t.source_kind = s.source_kind,
             t.authority_tier = s.authority_tier,
             t.status = s.status,
             t.source_group_key = s.source_group_key,
             t.repo_name = s.repo_name,
             t.session_id = s.session_id,
             t.message_id = s.message_id,
             t.file_path = s.file_path,
             t.title = s.title,
             t.content = s.content,
             t.content_sha256 = s.content_sha256,
             t.metadata = s.metadata,
             t.updated_at = s.updated_at
           WHEN NOT MATCHED THEN INSERT (
             id, source_kind, authority_tier, status, source_group_key, repo_name,
             session_id, message_id, file_path, title, content, content_sha256,
             metadata, created_at, updated_at
           ) VALUES (
             s.id, s.source_kind, s.authority_tier, s.status, s.source_group_key, s.repo_name,
             s.session_id, s.message_id, s.file_path, s.title, s.content, s.content_sha256,
             s.metadata, s.created_at, s.updated_at
           )`,
          {
            id: item.id,
            sourceKind: item.sourceKind,
            authorityTier: item.authorityTier,
            status: item.status,
            sourceGroupKey: item.sourceGroupKey,
            repoName: item.repoName,
            sessionId: item.sessionId,
            messageId: item.messageId,
            filePath: item.filePath === null ? null : truncateUtf8(item.filePath, 512),
            title: truncateUtf8(item.title, 512),
            content: this.client.clobBind(indexedContent),
            contentSha256: item.contentSha256,
            metadata: JSON.stringify(item.metadata),
            createdAt: new Date(item.createdAt),
            updatedAt: new Date(item.updatedAt)
          }
        );

        if (indexMode === "chunks") {
          await conn.execute("DELETE FROM memory_chunks WHERE item_id = :id", { id: item.id });
          const safeModel = this.client.config.embedModel.replace(/[^A-Za-z0-9_]/g, "");
          // Plan 48 D4: one embedding per window; search takes the best chunk per item.
          const windows = chunkForEmbedding(item.content || item.title);
          for (const [chunkNo, window] of windows.entries()) {
            // Every chunk carries the title so a window from the middle still says what it is.
            const embedText = this.prefixIndexText(
              chunkNo === 0 ? `${item.title}\n\n${window}` : `${item.title}\n…${window}`
            );
            await conn.execute(
              `INSERT INTO memory_chunks (id, item_id, chunk_no, content, embedding)
               SELECT :chunkId, :itemId, :chunkNo, :content,
                      VECTOR_EMBEDDING(${safeModel} USING :embedInput AS data)
               FROM DUAL`,
              {
                chunkId: `${item.id}:${chunkNo}`,
                itemId: item.id,
                chunkNo,
                content: this.client.clobBind(window),
                // Fits VARCHAR2 under either MAX_STRING_SIZE; the model reads far less than this.
                embedInput: truncateUtf8(embedText, 4000)
              }
            );
          }
        }

        await conn.execute("DELETE FROM memory_edges WHERE src_id = :id", { id: item.id });
        upserted += 1;
      }

      for (const edge of edges) {
        const existsBoth = await conn.execute<{ N?: number }>(
          "SELECT COUNT(*) AS N FROM memory_items WHERE id IN (:srcId, :dstId)",
          { srcId: edge.srcId, dstId: edge.dstId }
        );
        if (Number(existsBoth.rows?.[0]?.N ?? 0) < 2) {
          continue;
        }
        await conn.execute(
          `MERGE INTO memory_edges t
           USING (SELECT :id AS id FROM DUAL) s ON (t.id = s.id)
           WHEN MATCHED THEN UPDATE SET rel_type = :relType
           WHEN NOT MATCHED THEN INSERT (id, src_id, dst_id, rel_type, created_at)
             VALUES (:id, :srcId, :dstId, :relType, :createdAt)`,
          {
            id: edge.id,
            srcId: edge.srcId,
            dstId: edge.dstId,
            relType: edge.relType,
            createdAt: new Date(edge.createdAt)
          }
        );
      }

      if (items.length > 0) {
        const idxName = indexMode === "hvx" ? "memory_items_hvx" : "memory_items_txt";
        await conn.execute(`BEGIN CTX_DDL.SYNC_INDEX('${idxName}'); END;`).catch(() => {});
      }
      await conn.commit();
      return { upserted, deduped };
    });
  }

  async deleteBySession(sessionId: string): Promise<number> {
    return this.client.withConnection(async (conn) => {
      const res = await conn.execute(
        "DELETE FROM memory_items WHERE session_id = :sid AND source_kind = 'session_message'",
        { sid: sessionId }
      );
      await conn.commit();
      return Number(res.rowsAffected ?? 0);
    });
  }

  async deleteById(id: string): Promise<number> {
    return this.client.withConnection(async (conn) => {
      const res = await conn.execute("DELETE FROM memory_items WHERE id = :id", { id });
      await conn.commit();
      return Number(res.rowsAffected ?? 0);
    });
  }

  async setStatus(id: string, status: MemoryItemStatus): Promise<void> {
    await this.client.withConnection(async (conn) => {
      await conn.execute(
        "UPDATE memory_items SET status = :status, updated_at = SYSTIMESTAMP WHERE id = :id",
        { id, status }
      );
      await conn.commit();
    });
  }

  async search(query: MemorySearchQuery): Promise<MemorySearchResponse> {
    try {
      const limit = Math.min(50, Math.max(1, query.limit ?? 20));
      const allowedKinds = resolveSourceKindsForScope(query.scope, query.sourceKinds);
      const trimmed = query.query.trim();

      if (!trimmed) {
        const items = await this.listItems({
          sourceKind: allowedKinds.length === 1 ? allowedKinds[0] : undefined,
          repoName: query.repoName ?? undefined,
          status: query.includeSuperseded ? undefined : "active",
          limit
        });
        return {
          state: "ok",
          hits: items
            .filter((item) => itemMatchesFilter(item, query, new Set(allowedKinds)))
            .map((item) => toHit(item, 0.5, ""))
        };
      }

      const candidates = await this.client.withConnection(async (conn) => {
        const modeRes = await conn.execute<{ VALUE?: string }>(
          "SELECT value AS VALUE FROM memory_meta WHERE key = :key",
          { key: ADB_INDEX_MODE_META_KEY }
        );
        const indexMode = modeRes.rows?.[0]?.VALUE === "hvx" ? "hvx" : "chunks";

        const kindPlaceholders = allowedKinds.map((_, i) => `:k${i}`).join(", ");
        // Plan 48 D1: narrow to what the caller may see *before* ranking, or other repos'
        // messages fill the pool and everything visible is cut.
        const scopeFilter = buildCandidateFilter(query, "mi");
        const binds: Record<string, unknown> = {
          qText: this.prefixQueryText(trimmed),
          lim: CANDIDATE_POOL,
          ...scopeFilter.binds
        };
        allowedKinds.forEach((k, i) => {
          binds[`k${i}`] = k;
        });

        let rawHits: Array<{ id: string; score: number }> = [];
        if (indexMode === "hvx") {
          const searchJson = JSON.stringify({
            hybrid_index_name: "memory_items_hvx",
            search_text: this.prefixQueryText(trimmed),
            search_fusion: "RERANK",
            search_scorer: "WRRF",
            // hvx can't take the visibility SQL, so rank a deeper pool before the JS check.
            return: {
              values: ["id", "score"],
              topN: query.viewer && query.viewer.kind !== "all" ? HVX_FILTERED_POOL : CANDIDATE_POOL
            }
          });
          const hvxRes = await conn.execute<{ OUT_DOC?: string }>(
            `SELECT DBMS_HYBRID_VECTOR.SEARCH(JSON(:payload)) AS OUT_DOC FROM DUAL`,
            { payload: searchJson }
          );
          const rawJson = hvxRes.rows?.[0]?.OUT_DOC;
          if (rawJson) {
            const parsed = JSON.parse(rawJson) as Array<{ id?: string; score?: number }>;
            rawHits = parsed
              .filter((r): r is { id: string; score: number } => typeof r.id === "string")
              .map((r) => ({ id: r.id, score: Number(r.score ?? 0.5) }));
          }
        } else {
          const safeModel = this.client.config.embedModel.replace(/[^A-Za-z0-9_]/g, "");
          const vecRes = await conn.execute<{ ITEM_ID: string; SCORE: number }>(
            `SELECT mc.item_id AS ITEM_ID,
                    MAX(1 - VECTOR_DISTANCE(mc.embedding, VECTOR_EMBEDDING(${safeModel} USING :qText AS data), COSINE)) AS SCORE
             FROM memory_chunks mc
             JOIN memory_items mi ON mi.id = mc.item_id
             WHERE mi.source_kind IN (${kindPlaceholders})${scopeFilter.clause}
             GROUP BY mc.item_id
             ORDER BY SCORE DESC
             FETCH FIRST :lim ROWS ONLY`,
            binds
          );
          const vectorScores = new Map(
            (vecRes.rows ?? []).map((r) => [r.ITEM_ID, Number(r.SCORE ?? 0)] as const)
          );

          // Keyword leg (Oracle Text): exact terms an embedding ranks poorly. Best effort: on any
          // Oracle Text error, search stays vector-only rather than failing.
          const keywordScores = new Map<string, number>();
          const textQuery = buildOracleTextQuery(trimmed);
          if (textQuery) {
            try {
              const kwBinds: Record<string, unknown> = {
                textQuery,
                lim: CANDIDATE_POOL,
                ...scopeFilter.binds
              };
              allowedKinds.forEach((k, i) => {
                kwBinds[`k${i}`] = k;
              });
              const kwRes = await conn.execute<{ ITEM_ID: string; SCORE: number }>(
                `SELECT id AS ITEM_ID, SCORE(1) AS SCORE
                 FROM memory_items mi
                 WHERE CONTAINS(mi.content, :textQuery, 1) > 0
                   AND mi.source_kind IN (${kindPlaceholders})${scopeFilter.clause}
                 ORDER BY SCORE(1) DESC
                 FETCH FIRST :lim ROWS ONLY`,
                kwBinds
              );
              for (const row of kwRes.rows ?? []) {
                keywordScores.set(row.ITEM_ID, Number(row.SCORE ?? 0));
              }
            } catch (error) {
              console.warn(
                "[adb] keyword search skipped:",
                error instanceof Error ? error.message : String(error)
              );
            }
          }

          // Keyword-only hits still need a vector score for the fused ranking.
          const missing = [...keywordScores.keys()].filter((id) => !vectorScores.has(id));
          if (missing.length > 0) {
            const missBinds: Record<string, unknown> = { qText: binds.qText };
            const missPlaceholders = missing.map((id, i) => {
              missBinds[`m${i}`] = id;
              return `:m${i}`;
            });
            const missRes = await conn
              .execute<{ ITEM_ID: string; SCORE: number }>(
                `SELECT mc.item_id AS ITEM_ID,
                        MAX(1 - VECTOR_DISTANCE(mc.embedding, VECTOR_EMBEDDING(${safeModel} USING :qText AS data), COSINE)) AS SCORE
                 FROM memory_chunks mc
                 WHERE mc.item_id IN (${missPlaceholders.join(", ")})
                 GROUP BY mc.item_id`,
                missBinds
              )
              .catch(() => null);
            for (const row of missRes?.rows ?? []) {
              vectorScores.set(row.ITEM_ID, Number(row.SCORE ?? 0));
            }
          }

          rawHits = fuseHybridScores(vectorScores, keywordScores).slice(0, CANDIDATE_POOL);
        }

        if (rawHits.length === 0) {
          return [];
        }
        const scoreMap = new Map(rawHits.map((r) => [r.id, r.score]));
        const idBinds: Record<string, unknown> = {};
        const idPlaceholders = rawHits.map((r, i) => {
          idBinds[`id${i}`] = r.id;
          return `:id${i}`;
        });
        const itemRes = await conn.execute<Record<string, unknown>>(
          `SELECT id, source_kind, authority_tier, status, source_group_key, repo_name,
                  session_id, message_id, file_path, title, content, content_sha256,
                  metadata, created_at, updated_at
           FROM memory_items
           WHERE id IN (${idPlaceholders.join(", ")})`,
          idBinds
        );
        const mapped = (itemRes.rows ?? []).map(mapOracleMemoryRow);
        return mapped
          .filter((item) => itemMatchesFilter(item, query, new Set(allowedKinds)))
          .map((item) => toHit(item, scoreMap.get(item.id) ?? 0.4, trimmed));
      });

      const hits = applyAuthorityAndDiversity(candidates, {
        limit,
        maxPerSourceGroup: 2,
        nearDupThreshold: 0.92
      });
      return { state: "ok", hits };
    } catch (error) {
      return {
        state: this.stateOnError(),
        hits: [],
        degradedReason: error instanceof Error ? error.message : String(error)
      };
    }
  }

  async getItem(id: string): Promise<MemoryItemRecord | null> {
    try {
      return await this.client.withConnection(async (conn) => {
        const res = await conn.execute<Record<string, unknown>>(
          `SELECT id, source_kind, authority_tier, status, source_group_key, repo_name,
                  session_id, message_id, file_path, title, content, content_sha256,
                  metadata, created_at, updated_at
           FROM memory_items WHERE id = :id`,
          { id }
        );
        const row = res.rows?.[0];
        return row ? mapOracleMemoryRow(row) : null;
      });
    } catch {
      return null;
    }
  }

  async getRelated(
    id: string,
    options: {
      limit?: number;
      includeSuperseded?: boolean;
      repoFilter?: string | null;
      includeGlobalBrain?: boolean;
    } = {}
  ): Promise<MemoryRelatedResponse> {
    try {
      const item = await this.getItem(id);
      if (!item) {
        return { state: "ok", item: null, related: [] };
      }
      const limit = Math.min(30, Math.max(1, options.limit ?? 12));
      const related = await this.client.withConnection(async (conn) => {
        // Labels use `IS`: the thin driver parses `(a:item)` / `[e:rel]` as bind placeholders (NJS-098).
        const outRes = await conn.execute<{ DST_ID: string; REL_TYPE: MemoryEdgeType }>(
          `SELECT dst_id AS DST_ID, rel_type AS REL_TYPE
           FROM GRAPH_TABLE (
             relay_brain_graph
             MATCH (a IS item)-[e IS rel]->(b IS item)
             WHERE a.id = :id
             COLUMNS (b.id AS DST_ID, e.rel_type AS REL_TYPE)
           )`,
          { id }
        );
        const inRes = await conn.execute<{ SRC_ID: string; REL_TYPE: MemoryEdgeType }>(
          `SELECT src_id AS SRC_ID, rel_type AS REL_TYPE
           FROM GRAPH_TABLE (
             relay_brain_graph
             MATCH (a IS item)-[e IS rel]->(b IS item)
             WHERE b.id = :id
             COLUMNS (a.id AS SRC_ID, e.rel_type AS REL_TYPE)
           )`,
          { id }
        );
        const entries: Array<{ targetId: string; relType: MemoryEdgeType; direction: "outbound" | "inbound" }> = [];
        for (const r of outRes.rows ?? []) {
          entries.push({ targetId: r.DST_ID, relType: r.REL_TYPE, direction: "outbound" });
        }
        for (const r of inRes.rows ?? []) {
          entries.push({ targetId: r.SRC_ID, relType: r.REL_TYPE, direction: "inbound" });
        }
        const results: MemoryRelatedItem[] = [];
        const seen = new Set<string>([id]);
        for (const entry of entries) {
          if (seen.has(entry.targetId) || results.length >= limit) continue;
          const target = await this.getItem(entry.targetId);
          if (!target) continue;
          if (!options.includeSuperseded && target.status === "superseded") continue;
          if (target.status === "archived") continue;
          seen.add(target.id);
          results.push({
            item: target,
            relation: entry.relType,
            direction: entry.direction,
            hops: 1
          });
        }
        return results;
      });
      return { state: "ok", item, related };
    } catch (error) {
      return {
        state: this.stateOnError(),
        item: null,
        related: [],
        degradedReason: error instanceof Error ? error.message : String(error)
      };
    }
  }

  async findSimilarBrainNotes(input: {
    title: string;
    content: string;
    excludeId?: string;
    minScore?: number;
    limit?: number;
  }): Promise<MemorySimilarResponse> {
    const minScore = input.minScore ?? 0.85;
    const res = await this.search({
      query: `${input.title} ${input.content.slice(0, 800)}`,
      scope: "brain",
      // Only real Brain notes: the duplicate guard offers "Update existing" on a match.
      sourceKinds: ["brain_note"],
      includeSuperseded: false,
      limit: input.limit ?? 5
    });
    if (res.state !== "ok") {
      return { state: res.state, matches: [], degradedReason: res.degradedReason };
    }
    const matches: MemorySimilarMatch[] = res.hits
      .filter((hit) => {
        if (input.excludeId && (hit.id === input.excludeId || hit.id === `brain:${input.excludeId}`)) {
          return false;
        }
        return hit.score >= minScore;
      })
      .map((hit) => ({
        id: hit.id,
        title: hit.title,
        relativePath: hit.filePath,
        kind: hit.brainKind ?? null,
        score: hit.score,
        snippet: hit.snippet
      }));
    return { state: "ok", matches };
  }

  async pruneOldestSessions(batchLimit = 200): Promise<number> {
    return this.client.withConnection(async (conn) => {
      const res = await conn.execute(
        `DELETE FROM memory_items
         WHERE id IN (
           SELECT id FROM memory_items
           WHERE source_kind = 'session_message'
           ORDER BY updated_at ASC
           FETCH FIRST :lim ROWS ONLY
         )`,
        { lim: batchLimit }
      );
      await conn.commit();
      return Number(res.rowsAffected ?? 0);
    });
  }

  async listItems(
    filter: {
      sourceKind?: MemorySourceKind;
      repoName?: string | null;
      status?: MemoryItemStatus;
      limit?: number;
    } = {}
  ): Promise<MemoryItemRecord[]> {
    const limit = Math.min(500, Math.max(1, filter.limit ?? 100));
    return this.client.withConnection(async (conn) => {
      const res = await conn.execute<Record<string, unknown>>(
        `SELECT id, source_kind, authority_tier, status, source_group_key, repo_name,
                session_id, message_id, file_path, title, content, content_sha256,
                metadata, created_at, updated_at
         FROM memory_items
         WHERE (:kind IS NULL OR source_kind = :kind)
           AND (:status IS NULL OR status = :status)
           AND (:repo IS NULL OR repo_name = :repo)
         ORDER BY updated_at DESC
         FETCH FIRST :lim ROWS ONLY`,
        {
          kind: filter.sourceKind ?? null,
          status: filter.status ?? null,
          repo: filter.repoName ?? null,
          lim: limit
        }
      );
      return (res.rows ?? []).map(mapOracleMemoryRow);
    });
  }

  async clearAll(): Promise<void> {
    await this.client.withConnection(async (conn) => {
      await conn.execute("DELETE FROM memory_edges");
      await conn.execute("DELETE FROM memory_items");
      await conn.commit();
    });
  }

  async countStats(): Promise<{ items: number; brainNotes: number; edges: number }> {
    const snap = this.client.getSnapshot();
    return {
      items: snap.counts.items,
      brainNotes: snap.counts.brainNotes,
      edges: snap.counts.edges
    };
  }
}

function mapOracleMemoryRow(row: Record<string, unknown>): MemoryItemRecord {
  const rawMeta = row.METADATA ?? row.metadata;
  let metadata: Record<string, unknown> = {};
  if (typeof rawMeta === "string") {
    try {
      metadata = JSON.parse(rawMeta) as Record<string, unknown>;
    } catch {
      metadata = {};
    }
  } else if (rawMeta && typeof rawMeta === "object") {
    metadata = rawMeta as Record<string, unknown>;
  }
  const toIso = (v: unknown) => (v instanceof Date ? v.toISOString() : String(v ?? ""));
  return {
    id: String(row.ID ?? row.id),
    sourceKind: String(row.SOURCE_KIND ?? row.source_kind) as MemorySourceKind,
    authorityTier: Number(row.AUTHORITY_TIER ?? row.authority_tier ?? 1) as 1 | 2 | 3,
    status: String(row.STATUS ?? row.status ?? "active") as MemoryItemStatus,
    sourceGroupKey: String(row.SOURCE_GROUP_KEY ?? row.source_group_key),
    repoName: (row.REPO_NAME ?? row.repo_name ?? null) as string | null,
    sessionId: (row.SESSION_ID ?? row.session_id ?? null) as string | null,
    messageId: (row.MESSAGE_ID ?? row.message_id ?? null) as string | null,
    filePath: (row.FILE_PATH ?? row.file_path ?? null) as string | null,
    title: String(row.TITLE ?? row.title ?? ""),
    content: String(row.CONTENT ?? row.content ?? ""),
    contentSha256: String(row.CONTENT_SHA256 ?? row.content_sha256 ?? ""),
    metadata,
    createdAt: toIso(row.CREATED_AT ?? row.created_at),
    updatedAt: toIso(row.UPDATED_AT ?? row.updated_at)
  };
}
