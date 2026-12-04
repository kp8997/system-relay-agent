/**
 * Plan 32: shared types for Oracle Autonomous AI DB (Second Brain, Hybrid RAG,
 * and durable usage/audit history).
 */

export type AdbBackend = "off" | "oracle" | "memory";

export type AdbHealthState = "off" | "ok" | "degraded" | "stopped";

export type AdbQuotaStage = "ok" | "warn" | "prune" | "pause_index" | "hard_stop";

export const BRAIN_NOTE_KINDS = [
  "til",
  "decision",
  "pattern",
  "postmortem",
  "reference"
] as const;
export type BrainNoteKind = (typeof BRAIN_NOTE_KINDS)[number];

export type BrainNoteStatus = "active" | "superseded";

export const MEMORY_SOURCE_KINDS = [
  "brain_note",
  "artifact",
  "document",
  "task",
  "verification",
  "session_message"
] as const;
export type MemorySourceKind = (typeof MEMORY_SOURCE_KINDS)[number];

export type MemoryItemStatus = "active" | "superseded" | "archived";

export type MemoryEdgeType =
  | "DERIVED_FROM"
  | "LINKS_TO"
  | "SUPERSEDES"
  | "APPLIES_TO"
  | "SAME_SOURCE";

export type MemorySearchScope = "all" | "brain" | "sessions" | "docs" | "history";

export interface BrainNoteFrontmatter {
  id: string;
  title: string;
  kind: BrainNoteKind;
  status: BrainNoteStatus;
  repos: string[];
  tags: string[];
  derivedFrom: string[];
  supersedes: string[];
  links: string[];
  createdAt: string;
  updatedAt: string;
}

export interface BrainNoteRecord extends BrainNoteFrontmatter {
  relativePath: string;
  body: string;
  cleanBody: string;
  wikilinks: string[];
  archivedAt?: string | null;
}

export interface MemoryAlsoInRef {
  id: string;
  sourceKind: MemorySourceKind;
  title: string;
  filePath?: string | null;
  sessionId?: string | null;
}

export interface MemoryItemRecord {
  id: string;
  sourceKind: MemorySourceKind;
  authorityTier: 1 | 2 | 3;
  status: MemoryItemStatus;
  sourceGroupKey: string;
  repoName: string | null;
  sessionId: string | null;
  messageId: string | null;
  filePath: string | null;
  title: string;
  content: string;
  contentSha256: string;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface MemoryEdgeRecord {
  id: string;
  srcId: string;
  dstId: string;
  relType: MemoryEdgeType;
  createdAt: string;
}

export interface MemorySearchHit {
  id: string;
  sourceKind: MemorySourceKind;
  authorityTier: 1 | 2 | 3;
  status: MemoryItemStatus;
  sourceGroupKey: string;
  repoName: string | null;
  sessionId: string | null;
  messageId: string | null;
  filePath: string | null;
  title: string;
  snippet: string;
  score: number;
  brainKind?: BrainNoteKind;
  tags?: string[];
  alsoIn?: MemoryAlsoInRef[];
  createdAt: string;
  updatedAt: string;
}

export interface MemorySearchResponse {
  state: AdbHealthState;
  fallback?: "sqlite_fts";
  degradedReason?: string;
  hits: MemorySearchHit[];
}

export interface MemoryRelatedItem {
  item: MemoryItemRecord;
  relation: MemoryEdgeType | "SEMANTIC_NEIGHBOR";
  direction: "outbound" | "inbound" | "semantic";
  hops: number;
  score?: number;
}

export interface MemoryRelatedResponse {
  state: AdbHealthState;
  item: MemoryItemRecord | null;
  related: MemoryRelatedItem[];
  degradedReason?: string;
}

export interface MemorySimilarMatch {
  id: string;
  title: string;
  relativePath: string | null;
  kind: BrainNoteKind | null;
  score: number;
  snippet: string;
}

export interface MemorySimilarResponse {
  state: AdbHealthState;
  matches: MemorySimilarMatch[];
  degradedReason?: string;
}

/** Brain index jobs (`adb_*`) in the storage queue. */
export interface AdbJobsStatus {
  running: number;
  queued: number;
  failed: number;
  /** Error of a job waiting to retry; null while nothing is waiting on an error. */
  lastError: string | null;
}

export interface AdbStatusResponse {
  backend: AdbBackend;
  state: AdbHealthState;
  latencyMs: number | null;
  usedBytes: number | null;
  capBytes: number;
  quotaStage: AdbQuotaStage;
  embedModel: string | null;
  counts: {
    items: number;
    brainNotes: number;
    edges: number;
    historyRows: number;
  };
  lastHealthCheckAt: string | null;
  degradedReason: string | null;
  jobs?: AdbJobsStatus;
}

export interface UsageDailyRow {
  dayUtc: string;
  providerId: string;
  modelId: string | null;
  turns: number;
  inputTokens: number;
  outputTokens: number;
  cachedReadTokens: number;
  thoughtTokens: number;
  totalTokens: number;
  totalDurationMs: number;
}

export interface UsageHistoryResponse {
  state: AdbHealthState;
  days: number;
  rows: UsageDailyRow[];
  totals: {
    turns: number;
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
  };
  degradedReason?: string;
}

export type AuditHistorySource = "approval" | "git_action" | "broker";

export interface AuditHistoryItem {
  id: string;
  source: AuditHistorySource;
  sessionId: string | null;
  repoName: string | null;
  action: string;
  decisionOrOutcome: string;
  detailSummary: string;
  url: string | null;
  createdAt: string;
}

export interface AuditHistoryResponse {
  state: AdbHealthState;
  items: AuditHistoryItem[];
  degradedReason?: string;
}
