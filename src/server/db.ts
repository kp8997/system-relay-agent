import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import type { BenchmarkRun } from "../shared/benchmark.js";
import {
  DEFAULT_PROVIDER_ID,
  MAX_IMAGES_PER_MESSAGE,
  type ApprovalDecision,
  type ApprovalRecord,
  type ApprovalStatus,
  type ApprovalTier,
  type SessionAutonomy,
  type ArtifactKind,
  type ArtifactLocation,
  type ArtifactRecord,
  type AttachedResource,
  type BackgroundTaskRecord,
  type BackgroundTaskStatus,
  type ChatMessage,
  type ChatRole,
  type DocumentArchiveFilter,
  type DocumentExtractionStatus,
  type DocumentRecord,
  type DocumentSearchItem,
  type DocumentTaskSummary,
  type DocumentZone,
  type GetSessionResponse,
  type ListNotificationsResponse,
  type MessageAttachmentMimeType,
  type MessageAttachmentRecord,
  type QueuedMessage,
  type NotificationKind,
  type NotificationRecord,
  type NotificationStatus,
  type NotificationTurnSummary,
  type QuestionAnswer,
  type QuestionOption,
  type QuestionRecord,
  type QuestionStatus,
  type ReasoningEffort,
  type SessionEvent,
  type SessionEventPayloadMap,
  type SessionEventType,
  type SessionMode,
  type SessionRecord,
  type SessionUsageContext,
  type SessionUsageTotals,
  type GetSessionUsageResponse,
  type TurnActivityRecord,
  type TurnApprovalReceipt,
  type TurnInterruption,
  RESTART_PAUSE_REASON_PREFIX,
  RELAY_CRASH_REASON,
  formatAgentSessionReceipt,
  type TurnToolCallRecord,
  type TurnUsageRecord,
  type TurnUsageSummary,
  type SessionFootprint,
  type PushNotificationKind,
  type TaskAutonomy,
  type TaskFields,
  type TaskRecord,
  type TaskRunRecord,
  type TaskState,
  type TaskVerify,
  type VerificationDriveStatus,
  type VerificationJobRecord,
  type VerificationKind,
  type VerificationMediaRecord,
  type VerificationState,
  TASK_STATES,
  type PushSubscriptionRecord,
  PUSH_NOTIFICATION_KINDS,
  type EgressHostGrant,
  type BrokerGrant,
  type BrokerGrantScope
} from "../shared/chat.js";
import type {
  BrainNoteKind,
  BrainNoteStatus
} from "../shared/memory.js";
import { isBrainNotePath } from "./brainNotes.js";
import { createStorageJobStore, STORAGE_JOBS_TABLE_SQL, type StorageJobStore } from "./storage/jobStore.js";
import { createSessionArchiveStore, type SessionArchiveStore } from "./storage/sessionArchiveStore.js";
import { createConversationBackupStore, type ConversationBackupStore } from "./storage/conversationBackups.js";
import type {
  ApprovalExportRow,
  BrokerAuditExportRow,
  GitActionExportRow,
  HistoryExportBatch,
  TurnUsageExportRow
} from "./adb/historyStore.js";

/** Plan 23: which `.relay/` sandbox file an approval is for. */
export type RepoSandboxKind = "image" | "services";

export interface CreateSessionInput {
  repoName?: string | null;
  attachedResources?: AttachedResource[];
  providerId?: string;
  acpConfig?: Record<string, string>;
  mode?: SessionMode;
  model?: string | null;
  effort?: ReasoningEffort | null;
  title?: string;
  /** "auto": created by the task runner for a PRD task. */
  origin?: "manual" | "auto";
  taskId?: string | null;
  autoBrief?: boolean;
  /** Plan 48 D2: `all` only for Ask Brain sessions the user starts from the Brain tab. */
  memoryAccess?: "repo" | "all";
}

export interface UpsertPushSubscriptionInput {
  endpoint: string;
  p256dh: string;
  auth: string;
  deviceLabel: string;
  kinds: PushNotificationKind[];
}

/** A push subscription including its encryption keys (server-side only). */
export interface StoredPushSubscription {
  record: PushSubscriptionRecord;
  endpoint: string;
  p256dh: string;
  auth: string;
}

export interface TaskStatePatch {
  state?: TaskState;
  attempts?: number;
  nextAttemptAt?: string | null;
  lastError?: string | null;
}

export interface ListSessionsOptions {
  /** Only sessions with at least one message (empty "new chat" sessions are hidden). */
  nonEmptyOnly?: boolean;
}

export interface UpdateSessionInput {
  repoName?: string | null;
  mode?: SessionMode;
  attachedResources?: AttachedResource[];
  model?: string | null;
  effort?: ReasoningEffort | null;
  acpConfig?: Record<string, string>;
  title?: string;
  autoBrief?: boolean;
}

export interface RecordTurnUsageInput extends TurnUsageSummary {
  id?: string;
  sessionId: string;
  messageId?: string | null;
  providerId?: string;
  modelId?: string | null;
}

export type PrepareRetryOutcome =
  | { outcome: "not_found" }
  | { outcome: "not_latest_turn" }
  | {
      outcome: "ready";
      userMessage: ChatMessage;
      attachments: StoredMessageAttachment[];
      priorMessages: ChatMessage[];
      removedMessageIds: string[];
    };

export type RevertMessageOutcome =
  | { outcome: "not_found" }
  | {
      outcome: "reverted";
      revertedMessageId: string;
      removedMessageIds: string[];
      restoredContent: string;
      restoredAttachments: MessageAttachmentRecord[];
      candidateDiskDeletes: string[];
    };

export interface UpsertNotificationInput {
  id?: string;
  sessionId: string;
  kind: NotificationKind;
  approvalId?: string | null;
  questionId?: string | null;
  title: string;
  body: string;
  turnSummary?: NotificationTurnSummary;
  status?: NotificationStatus;
  createdAt?: string;
}

export interface AddMessageInput {
  sessionId: string;
  role: ChatRole;
  content: string;
  attachmentIds?: readonly string[];
}

export interface CreatePendingAttachmentInput {
  id?: string;
  sessionId: string;
  filename: string;
  storedName: string;
  mimeType: MessageAttachmentMimeType;
  sizeBytes: number;
  sha256: string;
  createdAt?: string;
}

export interface StoredMessageAttachment {
  record: MessageAttachmentRecord;
  storedName: string;
  sha256: string;
}

export type DeletePendingAttachmentOutcome =
  | { outcome: "not_found" }
  | { outcome: "already_bound" }
  | { outcome: "deleted"; attachment: StoredMessageAttachment };

export interface AppendEventInput<T extends SessionEventType = SessionEventType> {
  sessionId: string;
  type: T;
  payload: SessionEventPayloadMap[T];
}

export interface CreateApprovalInput {
  id?: string;
  sessionId: string;
  toolName: string;
  tier: ApprovalTier;
  title: string;
  detail: Record<string, unknown>;
}

export type ResolveApprovalOutcome =
  | { outcome: "not_found" }
  | { outcome: "already_resolved"; approval: ApprovalRecord }
  | { outcome: "session_not_allowed"; approval: ApprovalRecord }
  | { outcome: "resolved"; approval: ApprovalRecord };

export interface CreateQuestionInput {
  id?: string;
  sessionId: string;
  prompt: string;
  options: QuestionOption[];
  allowFreeText?: boolean;
}

export type AnswerQuestionOutcome =
  | { outcome: "not_found" }
  | { outcome: "already_resolved"; question: QuestionRecord }
  | { outcome: "resolved"; question: QuestionRecord };

export interface UpsertDocumentInput {
  id?: string;
  zone: DocumentZone;
  relativePath: string;
  title: string;
  filename: string;
  mimeType: string;
  extension: string;
  sizeBytes: number;
  sha256: string;
  extractedText: string;
  extractionStatus: DocumentExtractionStatus;
  brainKind?: BrainNoteKind | null;
  brainStatus?: BrainNoteStatus | null;
}

export interface StoredDocumentWithText {
  document: DocumentRecord;
  extractedText: string;
}

export interface GetSessionOptions {
  limit?: number;
  beforeMessageId?: string;
  /** Whether a turn is running now; false lets a turn the relay never ended show as cut off. */
  turnRunning?: boolean;
}

export interface UpsertArtifactInput {
  id?: string;
  sessionId: string;
  messageId: string | null;
  repoName: string | null;
  kind: ArtifactKind;
  title: string;
  filePath: string | null;
  content: string;
  sourceHash: string;
  /** Plan 34: `output` artifacts only. */
  location?: ArtifactLocation | null;
  sizeBytes?: number | null;
  mimeType?: string | null;
}

export interface BrokerAuditRecord {
  id: string;
  sessionId: string;
  repoName: string | null;
  action: string;
  scope: string;
  outcome: string;
  detail: Record<string, unknown>;
  createdAt: string;
}

export interface RecordBrokerAuditInput {
  sessionId: string;
  repoName: string | null;
  action: string;
  scope: string;
  outcome: string;
  detail?: Record<string, unknown>;
}

export interface RecordGitActionAuditInput {
  sessionId?: string | null;
  repoName: string;
  action: "commit" | "push" | "pr";
  branch?: string | null;
  outcome: string;
  url?: string | null;
  detail?: Record<string, unknown>;
}

export interface ListArtifactsOptions {
  sessionId?: string;
  query?: string;
  kind?: ArtifactKind;
  limit?: number;
}

export interface RelayDatabase {
  isHealthy(): boolean;
  close(): void;
  /** Plan 21: a consistent snapshot of the live database (SQLite online backup API). */
  backupTo(destinationPath: string): Promise<void>;
  /** Plan 21: the storage worker's job outbox. */
  storageJobs: StorageJobStore;
  /** Plan 21: archiving sessions' events (and, through the worker, their agent files). */
  sessionArchive: SessionArchiveStore;
  /** Plan 27: which conversations are in the bucket, and as of what. */
  conversationBackups: ConversationBackupStore;
  createSession(input: CreateSessionInput): SessionRecord;
  updateSession(sessionId: string, input: UpdateSessionInput): SessionRecord | null;
  listSessions(options?: ListSessionsOptions): SessionRecord[];
  /** User rename: sets the title and locks it against agent-provided titles. */
  renameSession(sessionId: string, title: string): SessionRecord | null;
  /** The agent's own session ID for this relay session (server-only, never sent to clients). */
  getAgentSessionId(sessionId: string): string | null;
  /** Store or (null) forget it, e.g. after a revert so the agent doesn't keep removed turns. */
  setAgentSessionId(sessionId: string, agentSessionId: string | null): void;
  /** Every agent session ID a relay session points to (the orphan sweep keeps these). */
  listAgentSessionIds(): Set<string>;
  /** Sessions with a stored agent session that haven't been updated since `cutoffIso`. */
  listIdleAgentSessions(cutoffIso: string): Array<{ sessionId: string; providerId: string; agentSessionId: string }>;
  /** Agent-provided title; ignored once the user has renamed the session. */
  applyAgentTitle(sessionId: string, title: string): boolean;
  setSessionPinned(sessionId: string, pinned: boolean): SessionRecord | null;
  /** Plan 22: not activity, so `updated_at` stays (it would also reset the archive clock). */
  setSessionAutonomy(sessionId: string, autonomy: SessionAutonomy): SessionRecord | null;
  getSessionAutonomy(sessionId: string): SessionAutonomy | null;
  getSessionFootprint(sessionId: string): SessionFootprint;
  sessionHasMessages(sessionId: string): boolean;
  listEmptySessionIdsCreatedBefore(isoTimestamp: string): string[];
  getSession(sessionId: string, options?: GetSessionOptions): GetSessionResponse | null;
  sessionExists(sessionId: string): boolean;
  deleteSession(sessionId: string): boolean;
  /** Point index rows and session attachments at files moved out of legacy originals/. */
  relocateLegacyDocuments(moves: ReadonlyArray<{ from: string; to: string }>): void;
  upsertPushSubscription(input: UpsertPushSubscriptionInput): PushSubscriptionRecord;
  listPushSubscriptions(): StoredPushSubscription[];
  deletePushSubscription(id: string): boolean;
  markPushSubscriptionSuccess(id: string, at: string): void;
  getRelaySetting(key: string): string | null;
  /** Record work to pick up after a restart (one per session; false if one is already there). */
  addPendingTurn(input: { sessionId: string; kind: PendingTurnKind; messageId?: string | null }): boolean;
  hasPendingTurn(sessionId: string): boolean;
  listPendingTurns(): PendingTurnRecord[];
  /** Plan 51: record that a session's agent is waiting on background work (kept if already set). */
  setBackgroundWait(sessionId: string): void;
  clearBackgroundWait(sessionId: string): void;
  listBackgroundWaits(): Array<{ sessionId: string; startedAt: string }>;
  /** Plan 27: images sent with a message (one per stored file), optionally created after `sinceIso`. */
  listSentAttachments(sinceIso: string | null): Array<{ sessionId: string; storedName: string }>;
  /**
   * Plan 26: chat sessions whose last turn started after `sinceIso` and never ended (no
   * turn_done / turn_cancelled / turn_error): the relay died under them. Task sessions excluded.
   */
  listOpenTurns(sinceIso: string): string[];
  deletePendingTurn(sessionId: string): void;
  /** PRD tasks: the database owns state and the auto-run checkbox; the file owns the fields. */
  upsertTaskFromFile(path: string, fields: TaskFields): TaskRecord;
  getTask(id: string): TaskRecord | null;
  getTaskByPath(path: string): TaskRecord | null;
  listTasks(): TaskRecord[];
  setTaskAutoRun(id: string, autoRun: boolean): TaskRecord | null;
  setTaskArchived(id: string, archived: boolean): TaskRecord | null;
  updateTaskState(id: string, patch: TaskStatePatch): TaskRecord | null;
  deleteTask(id: string): boolean;
  createVerificationJob(input: { sessionId: string; taskId: string | null; repoName: string; kind: VerificationKind }): VerificationJobRecord;
  updateVerificationJob(
    id: string,
    patch: Partial<
      Pick<
        VerificationJobRecord,
        "state" | "commitSha" | "steps" | "error" | "driveStatus" | "driveFolderUrl" | "driveError" | "startedAt" | "endedAt"
      >
    >
  ): VerificationJobRecord | null;
  getVerificationJob(id: string): VerificationJobRecord | null;
  listVerificationJobs(filter: {
    sessionId?: string;
    taskId?: string;
    repoName?: string;
    states?: VerificationState[];
    limit?: number;
  }): VerificationJobRecord[];
  addVerificationMedia(input: { jobId: string; sessionId: string; taskId: string | null; commitSha: string | null; kind: "screenshot" | "video"; filename: string; localPath: string; sizeBytes: number }): VerificationMediaRecord;
  getVerificationMedia(id: string): (VerificationMediaRecord & { localPath: string; driveFileId: string | null }) | null;
  listVerificationMediaForPrune(driveCutoffIso: string, localOnlyCutoffIso: string): Array<{ id: string; localPath: string }>;
  setVerificationMediaDrive(id: string, driveFileId: string, driveUrl: string): void;
  startTaskRun(input: { taskId: string; sessionId: string | null; attempt: number }): TaskRunRecord;
  finishTaskRun(id: string, patch: { state: TaskState; error?: string | null; summary?: string | null; sessionId?: string | null }): void;
  listTaskRuns(taskId: string): TaskRunRecord[];
  /** Token totals for an agent's turns since a time (usage estimates). */
  sumTurnUsageSince(providerId: string, sinceIso: string): { totalTokens: number; turns: number };
  setRelaySetting(key: string, value: string): void;
  addMessage(input: AddMessageInput): ChatMessage;
  addQueuedMessage(input: { sessionId: string; content: string; attachmentIds: string[] }): QueuedMessage;
  /** Plan 36: saves a finished benchmark run and keeps only the newest 50. */
  saveBenchmarkRun(run: BenchmarkRun): void;
  /** Newest first. */
  listBenchmarkRuns(limit: number): BenchmarkRun[];
  getBenchmarkRun(id: string): BenchmarkRun | null;
  listQueuedMessages(sessionId: string): QueuedMessage[];
  /** Drops a queued message and returns it (its attachments stay unbound). */
  removeQueuedMessage(sessionId: string, queuedId: string): QueuedMessage | null;
  /** Turns a queued message into a real user message, in one transaction. */
  promoteQueuedMessage(sessionId: string, queuedId: string): ChatMessage | null;
  createPendingAttachment(input: CreatePendingAttachmentInput): MessageAttachmentRecord;
  getAttachment(sessionId: string, attachmentId: string): StoredMessageAttachment | null;
  listPendingAttachments(sessionId: string): MessageAttachmentRecord[];
  findAttachmentBySha256(sessionId: string, sha256: string): StoredMessageAttachment | null;
  countStoredNameReferences(sessionId: string, storedName: string): number;
  deletePendingAttachment(sessionId: string, attachmentId: string): DeletePendingAttachmentOutcome;
  listMessageAttachments(sessionId: string, messageId: string): StoredMessageAttachment[];
  prepareMessageRetry(sessionId: string, userMessageId: string): PrepareRetryOutcome;
  revertToMessage(sessionId: string, userMessageId: string): RevertMessageOutcome;
  upsertNotification(input: UpsertNotificationInput): NotificationRecord | null;
  resolveApprovalNotification(approvalId: string, resolvedAt?: string): NotificationRecord | null;
  resolveQuestionNotification(questionId: string, resolvedAt?: string): NotificationRecord | null;
  resolveSessionPendingNotifications(sessionId: string, resolvedAt?: string): NotificationRecord[];
  markNotificationRead(notificationId: string): NotificationRecord | null;
  markAllNotificationsRead(): number;
  dismissNotification(notificationId: string): "not_found" | "pending_conflict" | "dismissed";
  clearResolvedNotifications(): number;
  listNotifications(options?: { limit?: number }): ListNotificationsResponse;
  appendEvent<T extends SessionEventType>(input: AppendEventInput<T>): SessionEvent<T>;
  listEventsAfter(sessionId: string, afterEventId?: number): SessionEvent[];
  createApproval(input: CreateApprovalInput): ApprovalRecord;
  resolveApproval(
    sessionId: string,
    approvalId: string,
    decision: ApprovalDecision
  ): ResolveApprovalOutcome;
  listPendingApprovals(sessionId: string): ApprovalRecord[];
  listSessionApprovals(sessionId: string, limit?: number): ApprovalRecord[];
  expirePendingApprovals(sessionId: string): ApprovalRecord[];
  recordBrokerAudit(input: RecordBrokerAuditInput): BrokerAuditRecord;
  listBrokerAudit(options?: { sessionId?: string; limit?: number }): BrokerAuditRecord[];
  pruneBrokerAuditBefore(isoTimestamp: string): number;
  recordGitActionAudit(input: RecordGitActionAuditInput): GitActionExportRow;
  collectUnexportedHistory(options?: { sessionId?: string; limit?: number }): HistoryExportBatch;
  markHistoryExported(
    ids: {
      turnUsageIds?: readonly string[];
      approvalIds?: readonly string[];
      gitActionIds?: readonly string[];
      brokerAuditIds?: readonly string[];
    },
    exportedAt?: string
  ): void;
  countUnexportedHistory(): number;
  isToolApprovedForSession(sessionId: string, toolName: string): boolean;
  approveToolForSession(sessionId: string, toolName: string): void;
  hasEgressHostGrant(repoName: string, host: string): boolean;
  listEgressHostGrants(): EgressHostGrant[];
  deleteEgressHostGrant(repoName: string, host: string): boolean;
  hasBrokerGrant(repoName: string, scope: BrokerGrantScope): boolean;
  listBrokerGrants(): BrokerGrant[];
  deleteBrokerGrant(repoName: string, scope: BrokerGrantScope): boolean;
  getRepoSandboxApproval(repoName: string, kind: RepoSandboxKind): { hash: string; content: string } | null;
  setRepoSandboxApproval(repoName: string, kind: RepoSandboxKind, hash: string, content: string): void;
  createQuestion(input: CreateQuestionInput): QuestionRecord;
  getQuestion(sessionId: string, questionId: string): QuestionRecord | null;
  answerQuestion(
    sessionId: string,
    questionId: string,
    answer: QuestionAnswer
  ): AnswerQuestionOutcome;
  listPendingQuestions(sessionId: string): QuestionRecord[];
  expirePendingQuestions(sessionId: string): QuestionRecord[];
  upsertDocument(input: UpsertDocumentInput): DocumentRecord;
  getDocumentById(id: string): StoredDocumentWithText | null;
  getDocumentByRelativePath(relativePath: string): StoredDocumentWithText | null;
  listDocuments(options?: { zone?: DocumentZone; archived?: DocumentArchiveFilter; limit?: number }): DocumentSearchItem[];
  searchDocuments(
    query: string,
    options?: { zone?: DocumentZone; archived?: DocumentArchiveFilter; limit?: number }
  ): DocumentSearchItem[];
  setDocumentArchived(id: string, archived: boolean): DocumentRecord | null;
  /** Plan 48 D5: include (or stop including) a library note in the Brain. */
  setDocumentInBrain(id: string, inBrain: boolean): DocumentRecord | null;
  listBrainDocuments(): DocumentSearchItem[];
  deleteDocument(id: string): DocumentRecord | null;
  getTotalDocumentBytes(): number;
  recordTurnUsage(input: RecordTurnUsageInput): TurnUsageRecord;
  listTurnUsage(sessionId: string): TurnUsageRecord[];
  getSessionUsageSummary(sessionId: string): GetSessionUsageResponse;
  upsertArtifact(input: UpsertArtifactInput): ArtifactRecord;
  listArtifacts(options?: ListArtifactsOptions): ArtifactRecord[];
  getArtifact(id: string): ArtifactRecord | null;
  /** Plan 34: whether the session already has an artifact with this source hash (any turn). */
  hasSessionArtifactSource(sessionId: string, sourceHash: string): boolean;
  deleteArtifact(id: string): boolean;
  countSessionArtifacts(sessionId: string): number;
}

interface SessionRow {
  id: string;
  repo_name: string | null;
  attached_resources_json: string;
  provider_id: string;
  acp_config_json: string;
  mode: SessionMode;
  model: string | null;
  effort: ReasoningEffort | null;
  title: string;
  created_at: string;
  updated_at: string;
  pinned_at?: string | null;
  origin?: string | null;
  task_id?: string | null;
  autonomy?: string | null;
  auto_brief?: number | null;
  memory_access?: string | null;
}

interface TurnUsageRow {
  id: string;
  session_id: string;
  message_id?: string | null;
  provider_id: string;
  model_id: string | null;
  input_tokens: number;
  output_tokens: number;
  cached_read_tokens: number;
  cached_write_tokens: number;
  thought_tokens: number;
  total_tokens: number;
  context_used: number | null;
  context_size: number | null;
  stop_reason: string | null;
  duration_ms: number;
  created_at: string;
}

interface MessageRow {
  id: string;
  session_id: string;
  role: ChatRole;
  content: string;
  created_at: string;
}

interface EventRow {
  id: number;
  session_id: string;
  type: SessionEventType;
  payload_json: string;
  created_at: string;
}

interface ApprovalRow {
  id: string;
  session_id: string;
  tool_name: string;
  tier: ApprovalTier;
  title: string;
  detail_json: string;
  status: ApprovalStatus;
  decision: ApprovalDecision | null;
  created_at: string;
  resolved_at: string | null;
}

interface QuestionRow {
  id: string;
  session_id: string;
  prompt: string;
  options_json: string;
  allow_free_text: number;
  status: QuestionStatus;
  answer_json: string | null;
  created_at: string;
  resolved_at: string | null;
}

interface ArtifactRow {
  id: string;
  session_id: string;
  session_title?: string | null;
  message_id: string | null;
  repo_name: string | null;
  kind: ArtifactKind;
  title: string;
  file_path: string | null;
  content: string;
  source_hash: string;
  created_at: string;
  location?: ArtifactLocation | null;
  size_bytes?: number | null;
  mime_type?: string | null;
}

interface DocumentRow {
  id: string;
  zone: DocumentZone;
  relative_path: string;
  title: string;
  filename: string;
  mime_type: string;
  extension: string;
  size_bytes: number;
  sha256: string;
  extracted_text: string;
  extraction_status: DocumentExtractionStatus;
  brain_kind?: BrainNoteKind | null;
  brain_status?: BrainNoteStatus | null;
  in_brain_at?: string | null;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
}

interface DocumentWithTaskRow extends DocumentRow {
  task_id: string | null;
  task_state: string | null;
  task_auto_run: number | null;
  task_repo: string | null;
  task_agent: string | null;
  task_model: string | null;
  task_labels_json: string | null;
  task_attempts: number | null;
  task_last_error: string | null;
  task_latest_session_id: string | null;
}

interface DocumentSearchRow extends DocumentWithTaskRow {
  snippet: string | null;
  rank: number | null;
}

/** Plan 36: how many finished benchmark runs are kept. */
const MAX_BENCHMARK_RUNS = 50;

const SESSIONS_TABLE_SQL = `
  id TEXT PRIMARY KEY,
  repo_name TEXT,
  attached_resources_json TEXT NOT NULL DEFAULT '[]',
  provider_id TEXT NOT NULL DEFAULT 'agy',
  acp_config_json TEXT NOT NULL DEFAULT '{}',
  mode TEXT NOT NULL DEFAULT 'execute' CHECK (mode IN ('plan', 'execute')),
  model TEXT,
  effort TEXT CHECK (effort IS NULL OR effort IN ('low', 'medium', 'high', 'xhigh', 'max')),
  title TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  activity_seq INTEGER NOT NULL DEFAULT 0,
  pinned_at TEXT,
  title_locked INTEGER NOT NULL DEFAULT 0,
  origin TEXT NOT NULL DEFAULT 'manual',
  task_id TEXT,
  agent_session_id TEXT,
  -- Plan 21: set while the session's events and agent files live in the archive bucket.
  archived_at TEXT,
  archive_key TEXT,
  -- Plan 22: ask | auto | full
  autonomy TEXT NOT NULL DEFAULT 'ask',
  -- Plan 32: opt-in turn-1 Second Brain memory index briefing
  auto_brief INTEGER NOT NULL DEFAULT 0
`;

interface QueuedMessageRow {
  id: string;
  session_id: string;
  content: string;
  attachment_ids_json: string;
  created_at: string;
}

const EVENTS_TABLE_SQL = `
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  type TEXT NOT NULL CHECK (
    type IN (
      'user_message',
      'assistant_delta',
      'thought_delta',
      'tool_call',
      'background_task_update',
      'plan_update',
      'approval_required',
      'approval_resolved',
      'question_required',
      'question_answered',
      'usage_update',
      'config_option_update',
      'available_commands_update',
      'session_info_update',
      'artifact_saved',
      'session_reverted',
      'queue_updated',
      'turn_done',
      'turn_error',
      'turn_cancelled',
      'turn_liveness',
      'agent_session_opened'
    )
  ),
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
`;

const AUXILIARY_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
    content TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_messages_session_created
    ON messages(session_id, created_at, id);

  CREATE INDEX IF NOT EXISTS idx_events_session_id
    ON events(session_id, id);

  CREATE TABLE IF NOT EXISTS approvals (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    tool_name TEXT NOT NULL,
    tier INTEGER NOT NULL CHECK (tier IN (0, 1, 2)),
    title TEXT NOT NULL,
    detail_json TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'approved_session', 'denied', 'expired')),
    decision TEXT CHECK (decision IS NULL OR decision IN ('approve', 'approve_session', 'deny')),
    created_at TEXT NOT NULL,
    resolved_at TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_approvals_session_status
    ON approvals(session_id, status, created_at);

  CREATE TABLE IF NOT EXISTS session_approved_tools (
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    tool_name TEXT NOT NULL,
    approved_at TEXT NOT NULL,
    PRIMARY KEY (session_id, tool_name)
  );

  -- Plan 23 B2: hosts the user allowed for every session of a repo ("Always for this repo").
  CREATE TABLE IF NOT EXISTS egress_host_grants (
    repo_name TEXT NOT NULL,
    host TEXT NOT NULL,
    granted_at TEXT NOT NULL,
    PRIMARY KEY (repo_name, host)
  );

  -- Plan 28 C: relay-wide diagnostics scopes allowed for every session of a repo.
  CREATE TABLE IF NOT EXISTS relay_broker_grants (
    repo_name TEXT NOT NULL,
    scope TEXT NOT NULL,
    granted_at TEXT NOT NULL,
    PRIMARY KEY (repo_name, scope)
  );

  -- Plan 23 C/D: the .relay/ sandbox files the user approved, per repo and kind
  -- ("image" = sandbox.Dockerfile, "services" = services.json).
  CREATE TABLE IF NOT EXISTS repo_sandbox_approvals (
    repo_name TEXT NOT NULL,
    kind TEXT NOT NULL,
    hash TEXT NOT NULL,
    content TEXT NOT NULL,
    approved_at TEXT NOT NULL,
    PRIMARY KEY (repo_name, kind)
  );

  CREATE TABLE IF NOT EXISTS questions (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    prompt TEXT NOT NULL,
    options_json TEXT NOT NULL,
    allow_free_text INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL CHECK (status IN ('pending', 'answered', 'expired')),
    answer_json TEXT,
    created_at TEXT NOT NULL,
    resolved_at TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_questions_session_status
    ON questions(session_id, status, created_at);

  CREATE TABLE IF NOT EXISTS documents (
    id TEXT PRIMARY KEY,
    zone TEXT NOT NULL CHECK (zone IN ('tasks', 'notes', 'originals')),
    relative_path TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    filename TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    extension TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    extracted_text TEXT NOT NULL DEFAULT '',
    extraction_status TEXT NOT NULL CHECK (extraction_status IN ('indexed', 'empty', 'binary', 'failed')),
    archived_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_documents_zone_updated
    ON documents(zone, updated_at DESC);

  CREATE VIRTUAL TABLE IF NOT EXISTS documents_fts USING fts5(
    document_id UNINDEXED,
    zone,
    title,
    relative_path,
    extracted_text,
    tokenize = 'unicode61'
  );

  CREATE TABLE IF NOT EXISTS turn_usage (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    message_id TEXT REFERENCES messages(id) ON DELETE CASCADE,
    provider_id TEXT NOT NULL DEFAULT 'agy',
    model_id TEXT,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cached_read_tokens INTEGER NOT NULL DEFAULT 0,
    cached_write_tokens INTEGER NOT NULL DEFAULT 0,
    thought_tokens INTEGER NOT NULL DEFAULT 0,
    total_tokens INTEGER NOT NULL DEFAULT 0,
    context_used INTEGER,
    context_size INTEGER,
    stop_reason TEXT,
    duration_ms INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_turn_usage_session_created
    ON turn_usage(session_id, created_at);

  CREATE TABLE IF NOT EXISTS artifacts (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    message_id TEXT REFERENCES messages(id) ON DELETE SET NULL,
    repo_name TEXT,
    kind TEXT NOT NULL CHECK (kind IN ('file', 'mermaid', 'plan', 'output')),
    title TEXT NOT NULL,
    file_path TEXT,
    content TEXT NOT NULL,
    source_hash TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE UNIQUE INDEX IF NOT EXISTS idx_artifacts_dedupe
    ON artifacts(session_id, COALESCE(message_id, ''), source_hash);

  CREATE INDEX IF NOT EXISTS idx_artifacts_session_created
    ON artifacts(session_id, created_at DESC);

  CREATE VIRTUAL TABLE IF NOT EXISTS artifacts_fts USING fts5(
    artifact_id UNINDEXED,
    title,
    file_path,
    content,
    tokenize = 'unicode61'
  );

  CREATE TABLE IF NOT EXISTS message_attachments (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    message_id TEXT NULL REFERENCES messages(id) ON DELETE CASCADE,
    filename TEXT NOT NULL,
    stored_name TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_message_attachments_session_msg
    ON message_attachments(session_id, message_id, created_at);

  CREATE INDEX IF NOT EXISTS idx_message_attachments_session_sha256
    ON message_attachments(session_id, sha256);

  CREATE TABLE IF NOT EXISTS notifications (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('approval_required', 'question_required', 'turn_done', 'turn_error')),
    approval_id TEXT REFERENCES approvals(id) ON DELETE CASCADE,
    question_id TEXT REFERENCES questions(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    metadata_json TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'unread' CHECK (status IN ('unread', 'read', 'dismissed')),
    created_at TEXT NOT NULL,
    read_at TEXT,
    resolved_at TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_notifications_created
    ON notifications(created_at DESC);

  CREATE INDEX IF NOT EXISTS idx_notifications_status_created
    ON notifications(status, created_at DESC);

  CREATE UNIQUE INDEX IF NOT EXISTS idx_notifications_approval_id
    ON notifications(approval_id) WHERE approval_id IS NOT NULL;

  CREATE UNIQUE INDEX IF NOT EXISTS idx_notifications_question_id
    ON notifications(question_id) WHERE question_id IS NOT NULL;

  CREATE TABLE IF NOT EXISTS push_subscriptions (
    id TEXT PRIMARY KEY,
    endpoint TEXT NOT NULL UNIQUE,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    device_label TEXT NOT NULL,
    kinds_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    last_success_at TEXT
  );

  CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY,
    path TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    agent TEXT,
    model TEXT,
    repo TEXT,
    branch TEXT,
    context_json TEXT NOT NULL DEFAULT '[]',
    labels_json TEXT NOT NULL DEFAULT '[]',
    verify TEXT NOT NULL DEFAULT 'none',
    autonomy TEXT NOT NULL DEFAULT 'ask',
    auto_run INTEGER NOT NULL DEFAULT 0,
    state TEXT NOT NULL DEFAULT 'draft',
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at TEXT,
    last_error TEXT,
    archived_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_tasks_state ON tasks(state, updated_at);

  CREATE TABLE IF NOT EXISTS task_runs (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    session_id TEXT,
    attempt INTEGER NOT NULL,
    state TEXT NOT NULL,
    started_at TEXT NOT NULL,
    ended_at TEXT,
    error TEXT,
    summary TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_task_runs_task ON task_runs(task_id, started_at);

  CREATE TABLE IF NOT EXISTS verification_jobs (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    task_id TEXT,
    repo_name TEXT NOT NULL,
    kind TEXT NOT NULL,
    state TEXT NOT NULL,
    commit_sha TEXT,
    steps_json TEXT NOT NULL DEFAULT '[]',
    error TEXT,
    drive_status TEXT,
    drive_folder_url TEXT,
    drive_error TEXT,
    created_at TEXT NOT NULL,
    started_at TEXT,
    ended_at TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_verification_jobs_state ON verification_jobs(state, created_at);

  CREATE TABLE IF NOT EXISTS verification_media (
    id TEXT PRIMARY KEY,
    job_id TEXT NOT NULL REFERENCES verification_jobs(id) ON DELETE CASCADE,
    session_id TEXT NOT NULL,
    task_id TEXT,
    commit_sha TEXT,
    kind TEXT NOT NULL,
    filename TEXT NOT NULL,
    local_path TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    drive_file_id TEXT,
    drive_url TEXT,
    created_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_verification_media_job ON verification_media(job_id);

  CREATE TABLE IF NOT EXISTS relay_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  -- Plan 35: messages sent while a turn runs. They start one by one once it finishes.
  -- Their image attachments stay unbound (message_id NULL) until the message starts.
  CREATE TABLE IF NOT EXISTS queued_messages (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    content TEXT NOT NULL,
    attachment_ids_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_queued_messages_session ON queued_messages(session_id, created_at);

  -- Plan 36: finished Monitor benchmark runs (the run in progress lives in memory). Last 50 kept.
  CREATE TABLE IF NOT EXISTS benchmark_runs (
    id TEXT PRIMARY KEY,
    started_at TEXT NOT NULL,
    run_json TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_benchmark_runs_started ON benchmark_runs(started_at);

  -- Plan 51: sessions whose turn ended while the agent was still waiting on background work (a CI
  -- or deploy watch). Written while the wait is open, so it survives a crash as well as a deploy.
  CREATE TABLE IF NOT EXISTS background_waits (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    started_at TEXT NOT NULL
  );

  -- Plan 20: work to pick up after a relay restart. 'resume' = a turn the shutdown interrupted;
  -- 'message' = a message sent while the relay was draining; 'background' = a session whose turn
  -- had ended but whose agent was still waiting on background work (a CI or deploy watch).
  CREATE TABLE IF NOT EXISTS pending_turns (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('resume', 'message', 'background')),
    message_id TEXT,
    created_at TEXT NOT NULL
  );

  -- Plan 28: broker request audit log (kept bounded via pruneBrokerAuditBefore).
  CREATE TABLE IF NOT EXISTS broker_audit (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    repo_name TEXT,
    action TEXT NOT NULL,
    scope TEXT NOT NULL,
    outcome TEXT NOT NULL,
    detail_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_broker_audit_created
    ON broker_audit(created_at DESC);

  CREATE INDEX IF NOT EXISTS idx_broker_audit_session
    ON broker_audit(session_id, created_at DESC);

  CREATE TABLE IF NOT EXISTS git_action_audit (
    id TEXT PRIMARY KEY,
    session_id TEXT,
    repo_name TEXT NOT NULL,
    action TEXT NOT NULL,
    branch TEXT,
    outcome TEXT NOT NULL,
    url TEXT,
    detail_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    exported_at TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_git_action_audit_created
    ON git_action_audit(created_at DESC);
${STORAGE_JOBS_TABLE_SQL}
`;

export type PendingTurnKind = "resume" | "message" | "background";

export interface PendingTurnRecord {
  sessionId: string;
  kind: PendingTurnKind;
  messageId: string | null;
  createdAt: string;
}

interface MessageAttachmentRow {
  id: string;
  session_id: string;
  message_id: string | null;
  filename: string;
  stored_name: string;
  mime_type: MessageAttachmentMimeType;
  size_bytes: number;
  sha256: string;
  created_at: string;
}

function buildAttachmentUrl(sessionId: string, attachmentId: string): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}/attachments/${encodeURIComponent(attachmentId)}`;
}

function mapAttachmentRow(row: MessageAttachmentRow): StoredMessageAttachment {
  return {
    record: {
      id: row.id,
      sessionId: row.session_id,
      messageId: row.message_id ?? null,
      filename: row.filename,
      mimeType: row.mime_type,
      sizeBytes: row.size_bytes,
      url: buildAttachmentUrl(row.session_id, row.id),
      createdAt: row.created_at
    },
    storedName: row.stored_name,
    sha256: row.sha256
  };
}

function parseAttachedResourcesJson(raw: string): AttachedResource[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as AttachedResource[]) : [];
  } catch {
    return [];
  }
}

function parseAcpConfigJson(raw: string): Record<string, string> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const result: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === "string") {
        result[key] = value;
      }
    }
    return result;
  } catch {
    return {};
  }
}

interface TaskRow {
  id: string;
  path: string;
  title: string;
  agent: string | null;
  model: string | null;
  repo: string | null;
  branch: string | null;
  context_json: string;
  labels_json: string;
  verify: string;
  autonomy: string;
  auto_run: number;
  auto_brief?: number | null;
  state: string;
  attempts: number;
  next_attempt_at: string | null;
  last_error: string | null;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
}

function parseStringArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function mapTaskRow(row: TaskRow): TaskRecord {
  return {
    id: row.id,
    path: row.path,
    title: row.title,
    agent: row.agent,
    model: row.model,
    repo: row.repo,
    branch: row.branch,
    context: parseStringArray(row.context_json),
    labels: parseStringArray(row.labels_json),
    verify: (row.verify === "screenshots" || row.verify === "video" ? row.verify : "none") as TaskVerify,
    autonomy: (row.autonomy === "auto_edits" || row.autonomy === "full" ? row.autonomy : "ask") as TaskAutonomy,
    autoBrief: row.auto_brief === 1,
    autoRun: row.auto_run === 1,
    state: (TASK_STATES as readonly string[]).includes(row.state) ? (row.state as TaskState) : "draft",
    attempts: row.attempts,
    nextAttemptAt: row.next_attempt_at,
    lastError: row.last_error,
    archivedAt: row.archived_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

interface VerificationMediaRow {
  id: string;
  job_id: string;
  kind: string;
  filename: string;
  local_path: string;
  size_bytes: number;
  drive_file_id: string | null;
  drive_url: string | null;
  created_at: string;
}

function mapVerificationMediaRow(row: VerificationMediaRow): VerificationMediaRecord {
  return {
    id: row.id,
    jobId: row.job_id,
    kind: row.kind === "video" ? "video" : "screenshot",
    filename: row.filename,
    sizeBytes: row.size_bytes,
    url: `/api/verification/media/${row.id}`,
    driveUrl: row.drive_url,
    createdAt: row.created_at
  };
}

interface PushSubscriptionRow {
  id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  device_label: string;
  kinds_json: string;
  created_at: string;
  last_success_at: string | null;
}

function parsePushKinds(raw: string): PushNotificationKind[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      return parsed.filter((kind): kind is PushNotificationKind =>
        (PUSH_NOTIFICATION_KINDS as readonly string[]).includes(kind as string)
      );
    }
  } catch {
    // Fall through to defaults.
  }
  return [...PUSH_NOTIFICATION_KINDS];
}

function mapPushSubscriptionRow(row: PushSubscriptionRow): StoredPushSubscription {
  return {
    record: {
      id: row.id,
      deviceLabel: row.device_label,
      kinds: parsePushKinds(row.kinds_json),
      createdAt: row.created_at,
      lastSuccessAt: row.last_success_at
    },
    endpoint: row.endpoint,
    p256dh: row.p256dh,
    auth: row.auth
  };
}

function mapSessionRow(row: SessionRow): SessionRecord {
  return {
    id: row.id,
    repoName: row.repo_name ?? null,
    attachedResources: parseAttachedResourcesJson(row.attached_resources_json),
    providerId: row.provider_id || DEFAULT_PROVIDER_ID,
    acpConfig: parseAcpConfigJson(row.acp_config_json),
    mode: row.mode === "plan" ? "plan" : "execute",
    model: row.model ?? null,
    effort: row.effort ?? null,
    title: row.title,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    pinnedAt: row.pinned_at ?? null,
    origin: row.origin === "auto" ? "auto" : "manual",
    taskId: row.task_id ?? null,
    autonomy: row.autonomy === "auto" || row.autonomy === "full" ? row.autonomy : "ask",
    autoBrief: row.auto_brief === 1,
    ...(row.memory_access === "all" ? { memoryAccess: "all" as const } : {})
  };
}

function mapTurnUsageRow(row: TurnUsageRow): TurnUsageRecord {
  return {
    id: row.id,
    sessionId: row.session_id,
    messageId: row.message_id ?? null,
    providerId: row.provider_id || DEFAULT_PROVIDER_ID,
    modelId: row.model_id ?? null,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    cachedReadTokens: row.cached_read_tokens,
    cachedWriteTokens: row.cached_write_tokens,
    thoughtTokens: row.thought_tokens,
    totalTokens: row.total_tokens,
    contextUsed: row.context_used ?? null,
    contextSize: row.context_size ?? null,
    stopReason: row.stop_reason ?? null,
    durationMs: row.duration_ms,
    createdAt: row.created_at
  };
}

function mapMessageRow(row: MessageRow): ChatMessage {
  return {
    id: row.id,
    sessionId: row.session_id,
    role: row.role,
    content: row.content,
    createdAt: row.created_at
  };
}

function mapEventRow(row: EventRow): SessionEvent {
  return {
    id: row.id,
    sessionId: row.session_id,
    type: row.type,
    payload: JSON.parse(row.payload_json),
    createdAt: row.created_at
  } as SessionEvent;
}

function mapApprovalRow(row: ApprovalRow): ApprovalRecord {
  return {
    id: row.id,
    sessionId: row.session_id,
    toolName: row.tool_name,
    tier: row.tier,
    title: row.title,
    detail: JSON.parse(row.detail_json) as Record<string, unknown>,
    status: row.status,
    decision: row.decision,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at
  };
}

function mapQuestionRow(row: QuestionRow): QuestionRecord {
  return {
    id: row.id,
    sessionId: row.session_id,
    prompt: row.prompt,
    options: JSON.parse(row.options_json) as QuestionOption[],
    allowFreeText: row.allow_free_text !== 0,
    status: row.status,
    answer: row.answer_json ? (JSON.parse(row.answer_json) as QuestionAnswer) : null,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at
  };
}

function mapDocumentRow(row: DocumentRow): DocumentRecord {
  return {
    id: row.id,
    zone: row.zone,
    relativePath: row.relative_path,
    title: row.title,
    filename: row.filename,
    mimeType: row.mime_type,
    extension: row.extension,
    sizeBytes: row.size_bytes,
    sha256: row.sha256,
    extractionStatus: row.extraction_status,
    archivedAt: row.archived_at ?? null,
    ...(row.in_brain_at ? { inBrainAt: row.in_brain_at } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function mapDocumentTaskSummary(row: DocumentWithTaskRow): DocumentTaskSummary | null {
  if (!row.task_id) {
    return null;
  }
  const state = (TASK_STATES as readonly string[]).includes(row.task_state ?? "")
    ? (row.task_state as TaskState)
    : "draft";
  return {
    id: row.task_id,
    state,
    autoRun: row.task_auto_run === 1,
    repo: row.task_repo ?? null,
    agent: row.task_agent ?? null,
    model: row.task_model ?? null,
    labels: row.task_labels_json ? parseStringArray(row.task_labels_json) : [],
    attempts: row.task_attempts ?? 0,
    lastError: row.task_last_error ?? null,
    latestSessionId: row.task_latest_session_id ?? null
  };
}

function buildDocumentSnippet(extractedText: string): string | null {
  if (!extractedText) {
    return null;
  }
  const clean = extractedText
    .replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
  return clean ? clean.slice(0, 180) : null;
}

function mapArtifactRow(row: ArtifactRow): ArtifactRecord {
  return {
    id: row.id,
    sessionId: row.session_id,
    ...(row.session_title ? { sessionTitle: row.session_title } : {}),
    messageId: row.message_id ?? null,
    repoName: row.repo_name ?? null,
    kind: row.kind,
    title: row.title,
    filePath: row.file_path ?? null,
    content: row.content,
    sourceHash: row.source_hash,
    createdAt: row.created_at,
    ...(row.location ? { location: row.location } : {}),
    ...(typeof row.size_bytes === "number" ? { sizeBytes: row.size_bytes } : {}),
    ...(row.mime_type ? { mimeType: row.mime_type } : {})
  };
}

interface NotificationJoinRow {
  id: string;
  session_id: string;
  session_title: string;
  repo_name: string | null;
  provider_id: string;
  kind: NotificationKind;
  approval_id: string | null;
  question_id: string | null;
  title: string;
  body: string;
  metadata_json: string;
  status: NotificationStatus;
  created_at: string;
  read_at: string | null;
  resolved_at: string | null;
  appr_id: string | null;
  appr_tool_name: string | null;
  appr_tier: ApprovalTier | null;
  appr_title: string | null;
  appr_detail_json: string | null;
  appr_status: ApprovalStatus | null;
  appr_decision: ApprovalDecision | null;
  appr_created_at: string | null;
  appr_resolved_at: string | null;
  q_id: string | null;
  q_prompt: string | null;
  q_options_json: string | null;
  q_allow_free_text: number | null;
  q_status: QuestionStatus | null;
  q_answer_json: string | null;
  q_created_at: string | null;
  q_resolved_at: string | null;
}

function mapNotificationRow(row: NotificationJoinRow): NotificationRecord {
  let turnSummary: NotificationTurnSummary | undefined;
  try {
    const parsedMeta = JSON.parse(row.metadata_json) as unknown;
    if (
      parsedMeta &&
      typeof parsedMeta === "object" &&
      !Array.isArray(parsedMeta) &&
      "turnSummary" in parsedMeta &&
      parsedMeta.turnSummary &&
      typeof parsedMeta.turnSummary === "object"
    ) {
      turnSummary = parsedMeta.turnSummary as NotificationTurnSummary;
    }
  } catch {
    turnSummary = undefined;
  }

  const approval: ApprovalRecord | undefined =
    row.appr_id &&
    row.appr_tool_name &&
    row.appr_tier !== null &&
    row.appr_title &&
    row.appr_detail_json &&
    row.appr_status &&
    row.appr_created_at
      ? {
          id: row.appr_id,
          sessionId: row.session_id,
          toolName: row.appr_tool_name,
          tier: row.appr_tier,
          title: row.appr_title,
          detail: JSON.parse(row.appr_detail_json) as Record<string, unknown>,
          status: row.appr_status,
          decision: row.appr_decision ?? null,
          createdAt: row.appr_created_at,
          resolvedAt: row.appr_resolved_at ?? null
        }
      : undefined;

  const question: QuestionRecord | undefined =
    row.q_id && row.q_prompt && row.q_options_json && row.q_status && row.q_created_at
      ? {
          id: row.q_id,
          sessionId: row.session_id,
          prompt: row.q_prompt,
          options: JSON.parse(row.q_options_json) as QuestionOption[],
          allowFreeText: row.q_allow_free_text !== 0,
          status: row.q_status,
          answer: row.q_answer_json ? (JSON.parse(row.q_answer_json) as QuestionAnswer) : null,
          createdAt: row.q_created_at,
          resolvedAt: row.q_resolved_at ?? null
        }
      : undefined;

  return {
    id: row.id,
    sessionId: row.session_id,
    sessionTitle: row.session_title,
    repoName: row.repo_name ?? null,
    providerId: row.provider_id || DEFAULT_PROVIDER_ID,
    kind: row.kind,
    title: row.title,
    body: row.body,
    status: row.status,
    createdAt: row.created_at,
    readAt: row.read_at ?? null,
    resolvedAt: row.resolved_at ?? null,
    ...(approval ? { approval } : {}),
    ...(question ? { question } : {}),
    ...(turnSummary ? { turnSummary } : {})
  };
}

function formatApprovalReceiptLabel(approval: ApprovalRecord): string {
  if (approval.decision === "approve_session") {
    return `Approved for session · ${approval.toolName}`;
  }
  if (approval.decision === "deny") {
    const reason = approval.detail.autoDenied ? approval.detail.denyReason : null;
    return typeof reason === "string" && reason
      ? `Blocked · ${approval.toolName} · ${reason}`
      : `Denied · ${approval.toolName}`;
  }
  if (approval.decision === "approve") {
    return `Approved · ${approval.toolName}`;
  }
  if (approval.status === "expired") {
    return `Expired · ${approval.toolName}`;
  }
  return `Approved · ${approval.toolName}`;
}

function createEmptyTurnActivity(): TurnActivityRecord {
  return {
    toolCalls: [],
    thoughtText: "",
    receipts: []
  };
}

function isTurnActivityNonEmpty(activity: TurnActivityRecord): boolean {
  return (
    activity.toolCalls.length > 0 ||
    activity.thoughtText.length > 0 ||
    activity.receipts.length > 0 ||
    Boolean(activity.planSteps && activity.planSteps.length > 0) ||
    Boolean(activity.focusText) ||
    Boolean(activity.backgroundTasks && activity.backgroundTasks.length > 0)
  );
}

function upsertTurnToolCall(
  existing: TurnToolCallRecord[],
  incoming: TurnToolCallRecord
): TurnToolCallRecord[] {
  const index = existing.findIndex((item) => item.callId === incoming.callId);
  if (index === -1) {
    return [...existing, incoming];
  }
  const prev = existing[index]!;
  const next = [...existing];
  next[index] = {
    ...prev,
    ...incoming,
    detail: incoming.detail ?? prev.detail,
    ...(incoming.kind !== undefined || prev.kind !== undefined
      ? { kind: incoming.kind ?? prev.kind }
      : {}),
    ...(incoming.toolName !== undefined || prev.toolName !== undefined
      ? { toolName: incoming.toolName ?? prev.toolName }
      : {}),
    ...(incoming.toolSummary !== undefined || prev.toolSummary !== undefined
      ? { toolSummary: incoming.toolSummary ?? prev.toolSummary }
      : {}),
    ...(incoming.subagentRole !== undefined || prev.subagentRole !== undefined
      ? { subagentRole: incoming.subagentRole ?? prev.subagentRole }
      : {}),
    ...(incoming.subagentType !== undefined || prev.subagentType !== undefined
      ? { subagentType: incoming.subagentType ?? prev.subagentType }
      : {}),
    ...(incoming.isBackground !== undefined || prev.isBackground !== undefined
      ? { isBackground: incoming.isBackground ?? prev.isBackground }
      : {}),
    ...(incoming.exitCode !== undefined || prev.exitCode !== undefined
      ? { exitCode: incoming.exitCode ?? prev.exitCode }
      : {}),
    ...(incoming.path !== undefined || prev.path !== undefined
      ? { path: incoming.path ?? prev.path }
      : {}),
    ...(incoming.lineStart !== undefined || prev.lineStart !== undefined
      ? { lineStart: incoming.lineStart ?? prev.lineStart }
      : {}),
    ...(incoming.lineEnd !== undefined || prev.lineEnd !== undefined
      ? { lineEnd: incoming.lineEnd ?? prev.lineEnd }
      : {}),
    ...(incoming.linesAdded !== undefined || prev.linesAdded !== undefined
      ? { linesAdded: incoming.linesAdded ?? prev.linesAdded }
      : {}),
    ...(incoming.linesRemoved !== undefined || prev.linesRemoved !== undefined
      ? { linesRemoved: incoming.linesRemoved ?? prev.linesRemoved }
      : {})
  };
  return next;
}

function upsertTurnBackgroundTask(
  existing: BackgroundTaskRecord[] | undefined,
  incoming: BackgroundTaskRecord
): BackgroundTaskRecord[] {
  const list = existing ? [...existing] : [];
  const index = list.findIndex((item) => item.id === incoming.id);
  if (index === -1) {
    return [...list, incoming];
  }
  const prev = list[index]!;
  list[index] = {
    ...prev,
    ...incoming,
    detail: incoming.detail ?? prev.detail,
    subtitle: incoming.subtitle ?? prev.subtitle
  };
  return list;
}

function settleBackgroundTasks(
  tasks: readonly BackgroundTaskRecord[] | undefined,
  terminalStatus: Exclude<BackgroundTaskStatus, "running">,
  completedAt: string
): BackgroundTaskRecord[] | undefined {
  if (!tasks || tasks.length === 0) {
    return undefined;
  }
  return tasks.map((task) =>
    task.status === "running"
      ? {
          ...task,
          status: terminalStatus,
          completedAt: task.completedAt ?? completedAt
        }
      : task
  );
}

function upsertTurnReceipt(
  existing: TurnApprovalReceipt[],
  incoming: TurnApprovalReceipt
): TurnApprovalReceipt[] {
  const index = existing.findIndex((item) => item.id === incoming.id);
  if (index === -1) {
    return [...existing, incoming];
  }
  const next = [...existing];
  next[index] = incoming;
  return next;
}

/**
 * Reconstructs per-turn tool calls, reasoning text, background tasks, resolved decision receipts,
 * and trailing error status from ordered `events` rows.
 */
/** A cut-off turn with no saved reply (before replies were saved, or a crash): display only. */
export interface RebuiltInterruptedTurn {
  /** The message it followed (its user message), or null when the events don't say. */
  afterMessageId: string | null;
  message: ChatMessage;
}

export function interruptionFromCancelReason(reason: string | undefined): TurnInterruption {
  return reason?.startsWith(RESTART_PAUSE_REASON_PREFIX) || reason === RELAY_CRASH_REASON ? "restart" : "cancelled";
}

export interface ReconstructOptions {
  /**
   * False when no turn is running: a turn left open at the end of the events then stopped
   * without an end event (the relay was killed) and is rebuilt as cut off. Default true.
   */
  turnRunning?: boolean;
}

export function reconstructTurnActivities(
  events: readonly SessionEvent[],
  options: ReconstructOptions = {}
): {
  turnActivities: Record<string, TurnActivityRecord>;
  activeTurnActivity: TurnActivityRecord | null;
  /** Reply text of the turn still open at the end of the events. */
  activeTurnText: string;
  lastTurnError: string | null;
  /** Cut-off turns without a saved reply, in event order. */
  interruptedTurns: RebuiltInterruptedTurn[];
  /** Saved replies of cut-off turns, and why each stopped. */
  interruptedMessageIds: Map<string, TurnInterruption>;
} {
  const turnActivities: Record<string, TurnActivityRecord> = {};
  const interruptedTurns: RebuiltInterruptedTurn[] = [];
  const interruptedMessageIds = new Map<string, TurnInterruption>();
  /** Saved cut-off replies, so a retry that deletes one can still show it (plan 26). */
  const savedCutOffReplies = new Map<string, ChatMessage>();
  let current = createEmptyTurnActivity();
  let currentText = "";
  let lastTurnError: string | null = null;
  // The latest message the events mention: a cut-off turn is shown right after it.
  let anchorMessageId: string | null = null;
  let lastTurnEvent: SessionEvent | null = null;
  // Thinking time: a segment runs from a thought_delta to the next event of another kind.
  let thoughtSegmentStart: number | null = null;
  let thoughtTotalMs = 0;
  const closeThoughtSegment = (endIso: string) => {
    if (thoughtSegmentStart === null) {
      return;
    }
    const end = Date.parse(endIso);
    if (Number.isFinite(end)) {
      thoughtTotalMs += Math.max(0, end - thoughtSegmentStart);
    }
    thoughtSegmentStart = null;
  };
  const resetTurn = () => {
    thoughtSegmentStart = null;
    thoughtTotalMs = 0;
    current = createEmptyTurnActivity();
    currentText = "";
    lastTurnEvent = null;
  };
  const snapshot = (
    backgroundStatus: Exclude<BackgroundTaskStatus, "running">,
    endedAt: string
  ): TurnActivityRecord | null => {
    const settledTasks = settleBackgroundTasks(current.backgroundTasks, backgroundStatus, endedAt);
    if (settledTasks) {
      current.backgroundTasks = settledTasks;
    }
    if (!isTurnActivityNonEmpty(current)) {
      return null;
    }
    return {
      toolCalls: [...current.toolCalls],
      thoughtText: current.thoughtText,
      ...(current.thoughtText && thoughtTotalMs > 0 ? { thoughtDurationMs: thoughtTotalMs } : {}),
      receipts: [...current.receipts],
      ...(current.planSteps ? { planSteps: [...current.planSteps] } : {}),
      ...(current.focusText ? { focusText: current.focusText } : {}),
      ...(current.backgroundTasks && current.backgroundTasks.length > 0
        ? { backgroundTasks: [...current.backgroundTasks] }
        : {})
    };
  };
  const hasTurnOutput = () =>
    currentText.trim().length > 0 || current.toolCalls.length > 0 || current.thoughtText.length > 0;
  /** End a turn that stopped early: keep what it produced. */
  const closeInterrupted = (
    kind: TurnInterruption,
    endEvent: SessionEvent,
    savedMessage: ChatMessage | undefined
  ) => {
    const activity = snapshot(kind === "error" ? "failed" : "cancelled", endEvent.createdAt);
    if (savedMessage) {
      interruptedMessageIds.set(savedMessage.id, kind);
      savedCutOffReplies.set(savedMessage.id, { ...savedMessage, interrupted: kind });
      if (activity) {
        turnActivities[savedMessage.id] = activity;
      }
      anchorMessageId = savedMessage.id;
    } else if (hasTurnOutput()) {
      const message: ChatMessage = {
        id: `interrupted-${endEvent.id}`,
        sessionId: endEvent.sessionId,
        role: "assistant",
        content: currentText,
        createdAt: endEvent.createdAt,
        interrupted: kind
      };
      if (activity) {
        turnActivities[message.id] = activity;
      }
      interruptedTurns.push({ afterMessageId: anchorMessageId, message });
    }
    resetTurn();
  };

  for (const event of events) {
    if (event.type === "thought_delta") {
      if (thoughtSegmentStart === null) {
        const start = Date.parse(event.createdAt);
        thoughtSegmentStart = Number.isFinite(start) ? start : null;
      }
    } else if (event.type !== "usage_update" && event.type !== "turn_liveness") {
      closeThoughtSegment(event.createdAt);
    }

    switch (event.type) {
      case "user_message": {
        // The previous turn never recorded an end (the relay was killed mid-turn).
        if (hasTurnOutput() && lastTurnEvent) {
          closeInterrupted("restart", lastTurnEvent, undefined);
        }
        resetTurn();
        lastTurnError = null;
        anchorMessageId = event.payload.message?.id ?? anchorMessageId;
        break;
      }
      case "assistant_delta": {
        if (typeof event.payload.delta === "string") {
          currentText += event.payload.delta;
          lastTurnEvent = event;
        }
        break;
      }
      case "thought_delta": {
        if (typeof event.payload.delta === "string" && event.payload.delta.length > 0) {
          current.thoughtText += event.payload.delta;
          lastTurnEvent = event;
        }
        break;
      }
      case "tool_call": {
        current.toolCalls = upsertTurnToolCall(current.toolCalls, event.payload);
        lastTurnEvent = event;
        break;
      }
      case "background_task_update": {
        if (event.payload.task) {
          current.backgroundTasks = upsertTurnBackgroundTask(
            current.backgroundTasks,
            event.payload.task
          );
        }
        break;
      }
      case "plan_update": {
        if (Array.isArray(event.payload.entries) && event.payload.entries.length > 0) {
          current.planSteps = event.payload.entries;
        }
        if (typeof event.payload.focus === "string" && event.payload.focus.trim().length > 0) {
          current.focusText = event.payload.focus.trim();
        }
        break;
      }
      case "agent_session_opened": {
        current.receipts = upsertTurnReceipt(current.receipts, {
          id: `agent-session-${event.id}`,
          kind: "agent_session",
          label: formatAgentSessionReceipt(event.payload)
        });
        break;
      }
      case "approval_resolved": {
        const approval = event.payload.approval;
        current.receipts = upsertTurnReceipt(current.receipts, {
          id: approval.id,
          kind: "approval",
          label: formatApprovalReceiptLabel(approval),
          ...(approval.decision ? { decision: approval.decision } : {})
        });
        break;
      }
      case "question_answered": {
        const question = event.payload.question;
        current.receipts = upsertTurnReceipt(current.receipts, {
          id: question.id,
          kind: "question",
          label:
            question.status === "expired"
              ? "Expired clarification"
              : "Answered clarification"
        });
        break;
      }
      case "session_reverted": {
        const removed = new Set(event.payload.removedMessageIds ?? []);
        // A retry keeps its user message and adds a new reply. What a cut-off attempt did stays
        // visible above it (plan 26), rebuilt from events when Retry deleted its saved reply.
        const retried = event.payload.reason === "retry" ? event.payload.retryingMessageId : undefined;
        for (const removedId of removed) {
          const cutOff = retried ? savedCutOffReplies.get(removedId) : undefined;
          if (cutOff) {
            const kept: ChatMessage = { ...cutOff, id: `interrupted-${event.id}-${removedId}` };
            const activity = turnActivities[removedId];
            if (activity) {
              turnActivities[kept.id] = activity;
            }
            interruptedTurns.push({ afterMessageId: retried!, message: kept });
          }
          delete turnActivities[removedId];
          interruptedMessageIds.delete(removedId);
          savedCutOffReplies.delete(removedId);
        }
        // A retry can only start when no turn is running, so a turn still open here was cut off
        // by a relay crash.
        if (retried && lastTurnEvent && hasTurnOutput()) {
          closeInterrupted("restart", lastTurnEvent, undefined);
        }
        for (let index = interruptedTurns.length - 1; index >= 0; index -= 1) {
          const anchor = interruptedTurns[index]!.afterMessageId;
          if (anchor !== null && removed.has(anchor)) {
            delete turnActivities[interruptedTurns[index]!.message.id];
            interruptedTurns.splice(index, 1);
          }
        }
        if (retried) {
          anchorMessageId = retried;
        } else if (anchorMessageId !== null && removed.has(anchorMessageId)) {
          anchorMessageId = null;
        }
        resetTurn();
        lastTurnError = null;
        break;
      }
      case "turn_done": {
        const messageId = event.payload.message?.id;
        const activity = snapshot("completed", event.createdAt);
        if (messageId && activity) {
          turnActivities[messageId] = activity;
        }
        anchorMessageId = messageId ?? anchorMessageId;
        resetTurn();
        lastTurnError = null;
        break;
      }
      case "turn_error": {
        closeInterrupted("error", event, event.payload.message);
        lastTurnError = typeof event.payload.error === "string" ? event.payload.error : "Turn error";
        break;
      }
      case "turn_cancelled": {
        closeInterrupted(interruptionFromCancelReason(event.payload.reason), event, event.payload.message);
        lastTurnError = null;
        break;
      }
      default:
        break;
    }
  }

  if (options.turnRunning === false && hasTurnOutput() && lastTurnEvent) {
    closeInterrupted("restart", lastTurnEvent, undefined);
  }

  // A live turn carries its timing so a reconnecting client can keep the timer running.
  const activeTurnActivity: TurnActivityRecord | null = isTurnActivityNonEmpty(current)
    ? {
        ...current,
        ...(thoughtTotalMs > 0 ? { thoughtDurationMs: thoughtTotalMs } : {}),
        ...(thoughtSegmentStart !== null ? { thoughtSegmentStartedAt: thoughtSegmentStart } : {})
      }
    : null;

  return {
    turnActivities,
    activeTurnActivity,
    activeTurnText: currentText,
    lastTurnError,
    interruptedTurns,
    interruptedMessageIds
  };
}

/**
 * Put rebuilt cut-off turns right after the message each followed, and mark saved cut-off
 * replies. A turn whose message isn't on this page is left out. A turn with no known message
 * goes by its time, if that time falls within this page.
 */
export function placeInterruptedTurns(
  messages: readonly ChatMessage[],
  interruptedTurns: readonly RebuiltInterruptedTurn[],
  interruptedMessageIds: ReadonlyMap<string, TurnInterruption>,
  page: { isEarliest: boolean; isLatest: boolean }
): ChatMessage[] {
  const byAnchor = new Map<string, ChatMessage[]>();
  const unanchored: ChatMessage[] = [];
  for (const turn of interruptedTurns) {
    if (turn.afterMessageId === null) {
      unanchored.push(turn.message);
      continue;
    }
    const list = byAnchor.get(turn.afterMessageId) ?? [];
    list.push(turn.message);
    byAnchor.set(turn.afterMessageId, list);
  }
  const placed: ChatMessage[] = [];
  for (const message of messages) {
    const kind = interruptedMessageIds.get(message.id);
    placed.push(kind ? { ...message, interrupted: kind } : message);
    placed.push(...(byAnchor.get(message.id) ?? []));
  }
  for (const turn of unanchored) {
    const index = placed.findIndex((message) => message.createdAt > turn.createdAt);
    if (index === 0 && !page.isEarliest) {
      continue;
    }
    if (index === -1) {
      if (page.isLatest) {
        placed.push(turn);
      }
      continue;
    }
    placed.splice(index, 0, turn);
  }
  return placed;
}

function buildSafeFtsQuery(rawQuery: string): string | null {
  const tokens = rawQuery
    .trim()
    .split(/\s+/)
    .map((part) => part.replace(/["'()*^:[\]{}]+/g, "").trim())
    .filter((part) => part.length > 0);
  if (tokens.length === 0) {
    return null;
  }
  return tokens.map((token) => `"${token}"*`).join(" ");
}

function deriveDefaultSessionTitle(
  repoName: string | null,
  attachedResources: readonly AttachedResource[]
): string {
  if (repoName) {
    return `${repoName} session`;
  }
  const first = attachedResources[0];
  if (first) {
    return first.path ? `${first.zone}/${first.path} session` : `${first.zone} session`;
  }
  return "workspace session";
}

function tableExists(db: Database.Database, tableName: string): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(tableName) as { name: string } | undefined;
  return Boolean(row);
}

function getColumnNames(db: Database.Database, tableName: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info('${tableName}')`).all() as Array<{ name: string }>;
  return new Set(rows.map((row) => row.name));
}

function getSchemaVersion(db: Database.Database): string | null {
  if (!tableExists(db, "schema_meta")) {
    return null;
  }
  const row = db
    .prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'")
    .get() as { value: string } | undefined;
  return row?.value ?? null;
}

/**
 * v11: session pinning and user-locked titles. Additive columns, so existing v10 databases
 * are upgraded in place without a table rebuild.
 */
const CURRENT_SCHEMA_VERSION = "11";

/**
 * Plan 26: rebuild only `events` so its type CHECK lists every current event type. Rows keep
 * their ids (clients resume their event streams by id). Never goes through the full rebuild
 * below: that one copies `sessions` with a fixed, older column list and would drop newer
 * columns such as `agent_session_id`.
 */
function ensureEventsTableTypes(db: Database.Database): void {
  if (
    !tableExists(db, "events") ||
    (eventsTableAllows(db, "agent_session_opened") && eventsTableAllows(db, "queue_updated"))
  ) {
    return;
  }
  db.pragma("foreign_keys = OFF");
  db.transaction(() => {
    db.exec(`
      CREATE TABLE events_v12 (${EVENTS_TABLE_SQL});
      INSERT INTO events_v12 (id, session_id, type, payload_json, created_at)
      SELECT id, session_id, type, payload_json, created_at FROM events ORDER BY id ASC;
      DROP TABLE events;
      ALTER TABLE events_v12 RENAME TO events;
      CREATE INDEX IF NOT EXISTS idx_events_session_id ON events(session_id, id);
    `);
  })();
}

/** Whether the events table's type CHECK constraint already lists `eventType`. */
function eventsTableAllows(db: Database.Database, eventType: string): boolean {
  const row = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'events'")
    .get() as { sql: string } | undefined;
  return Boolean(row?.sql.includes(`'${eventType}'`));
}

/**
 * Phase 13: the documents table gains the 'tasks' zone ('originals' stays allowed for legacy
 * rows). SQLite can't alter a CHECK constraint, so rebuild the table once, losslessly.
 */
function ensureDocumentsTasksZone(db: Database.Database): void {
  const row = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'documents'")
    .get() as { sql: string } | undefined;
  if (!row || row.sql.includes("'tasks'")) {
    return;
  }
  const createSql = row.sql
    .replace(/CREATE TABLE\s+"?documents"?/i, "CREATE TABLE documents_v13")
    .replace(/zone IN \('originals',\s*'notes'\)/, "zone IN ('tasks', 'notes', 'originals')");
  const rebuild = db.transaction(() => {
    db.exec(createSql);
    db.exec(`
      INSERT INTO documents_v13 SELECT * FROM documents;
      DROP TABLE documents;
      ALTER TABLE documents_v13 RENAME TO documents;
      CREATE INDEX IF NOT EXISTS idx_documents_zone_updated ON documents(zone, updated_at DESC);
    `);
  });
  rebuild();
}

function ensureDocumentArchiveColumns(db: Database.Database): void {
  const docCols = getColumnNames(db, "documents");
  const taskCols = getColumnNames(db, "tasks");
  const upgrade = db.transaction(() => {
    if (docCols.size > 0 && !docCols.has("archived_at")) {
      db.exec("ALTER TABLE documents ADD COLUMN archived_at TEXT;");
    }
    if (taskCols.size > 0 && !taskCols.has("archived_at")) {
      db.exec("ALTER TABLE tasks ADD COLUMN archived_at TEXT;");
    }
  });
  upgrade();
}

function ensureSessionV11Columns(db: Database.Database): void {
  const columns = getColumnNames(db, "sessions");
  const upgrade = db.transaction(() => {
    if (!columns.has("pinned_at")) {
      db.exec("ALTER TABLE sessions ADD COLUMN pinned_at TEXT;");
    }
    if (!columns.has("title_locked")) {
      db.exec("ALTER TABLE sessions ADD COLUMN title_locked INTEGER NOT NULL DEFAULT 0;");
    }
    // Phase 13: auto sessions created by the task runner.
    if (!columns.has("origin")) {
      db.exec("ALTER TABLE sessions ADD COLUMN origin TEXT NOT NULL DEFAULT 'manual';");
    }
    if (!columns.has("task_id")) {
      db.exec("ALTER TABLE sessions ADD COLUMN task_id TEXT;");
    }
    // Plan 20: the agent's own session ID, so a cold start reopens it instead of starting fresh.
    if (!columns.has("agent_session_id")) {
      db.exec("ALTER TABLE sessions ADD COLUMN agent_session_id TEXT;");
    }
    // Plan 21: archived sessions.
    if (!columns.has("archived_at")) {
      db.exec("ALTER TABLE sessions ADD COLUMN archived_at TEXT;");
    }
    if (!columns.has("archive_key")) {
      db.exec("ALTER TABLE sessions ADD COLUMN archive_key TEXT;");
    }
    // Plan 22: chat session autonomy.
    if (!columns.has("autonomy")) {
      db.exec("ALTER TABLE sessions ADD COLUMN autonomy TEXT NOT NULL DEFAULT 'ask';");
    }
    db.exec(`
      INSERT INTO schema_meta (key, value) VALUES ('schema_version', '${CURRENT_SCHEMA_VERSION}')
        ON CONFLICT(key) DO UPDATE SET value = excluded.value;
    `);
  });
  upgrade();
}

function ensureVerificationJobColumns(db: Database.Database): void {
  const columns = getColumnNames(db, "verification_jobs");
  const upgrade = db.transaction(() => {
    if (!columns.has("drive_status")) {
      db.exec("ALTER TABLE verification_jobs ADD COLUMN drive_status TEXT;");
    }
    if (!columns.has("drive_folder_url")) {
      db.exec("ALTER TABLE verification_jobs ADD COLUMN drive_folder_url TEXT;");
    }
    if (!columns.has("drive_error")) {
      db.exec("ALTER TABLE verification_jobs ADD COLUMN drive_error TEXT;");
    }
  });
  upgrade();
}

function ensurePlan32Columns(db: Database.Database): void {
  const upgrade = db.transaction(() => {
    const addIfMissing = (table: string, col: string, ddlType: string) => {
      const cols = getColumnNames(db, table);
      if (cols.size > 0 && !cols.has(col)) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddlType};`);
      }
    };
    addIfMissing("sessions", "auto_brief", "INTEGER NOT NULL DEFAULT 0");
    addIfMissing("tasks", "auto_brief", "INTEGER NOT NULL DEFAULT 0");
    addIfMissing("turn_usage", "exported_at", "TEXT");
    addIfMissing("approvals", "exported_at", "TEXT");
    addIfMissing("broker_audit", "exported_at", "TEXT");
    addIfMissing("git_action_audit", "exported_at", "TEXT");
    addIfMissing("documents", "brain_kind", "TEXT");
    addIfMissing("documents", "brain_status", "TEXT");
    // Plan 48 D5: a library note included in the Brain (indexed as authority tier 3).
    addIfMissing("documents", "in_brain_at", "TEXT");
    // Plan 48 D2: `all` lets an Ask Brain session read memory across every repository.
    addIfMissing("sessions", "memory_access", "TEXT NOT NULL DEFAULT 'repo'");
  });
  upgrade();
}

/**
 * Plan 34: artifacts gain the 'output' kind (files the agent produced, downloadable) plus
 * location/size/MIME columns. SQLite can't alter a CHECK constraint, so the table is rebuilt
 * once, losslessly (ids are kept, so artifacts_fts rows stay valid).
 */
/** Plan 50: let pending_turns hold 'background' (rebuilds the table to widen its CHECK). */
function ensurePendingTurnBackgroundKind(db: Database.Database): void {
  const row = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'pending_turns'")
    .get() as { sql: string } | undefined;
  if (!row || row.sql.includes("'background'")) {
    return;
  }
  const createSql = row.sql
    .replace(/CREATE TABLE\s+(IF NOT EXISTS\s+)?"?pending_turns"?/i, "CREATE TABLE pending_turns_v50")
    .replace(/kind IN \('resume',\s*'message'\)/, "kind IN ('resume', 'message', 'background')");
  db.transaction(() => {
    db.exec(createSql);
    db.exec(`
      INSERT INTO pending_turns_v50 SELECT * FROM pending_turns;
      DROP TABLE pending_turns;
      ALTER TABLE pending_turns_v50 RENAME TO pending_turns;
    `);
  })();
}

function ensureArtifactOutputs(db: Database.Database): void {
  const row = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'artifacts'")
    .get() as { sql: string } | undefined;
  if (!row) {
    return;
  }
  const upgrade = db.transaction(() => {
    if (!row.sql.includes("'output'")) {
      const createSql = row.sql
        .replace(/CREATE TABLE\s+"?artifacts"?/i, "CREATE TABLE artifacts_v34")
        .replace(
          /kind IN \('file',\s*'mermaid',\s*'plan'\)/,
          "kind IN ('file', 'mermaid', 'plan', 'output')"
        );
      db.exec(createSql);
      db.exec(`
        INSERT INTO artifacts_v34 SELECT * FROM artifacts;
        DROP TABLE artifacts;
        ALTER TABLE artifacts_v34 RENAME TO artifacts;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_artifacts_dedupe
          ON artifacts(session_id, COALESCE(message_id, ''), source_hash);
        CREATE INDEX IF NOT EXISTS idx_artifacts_session_created
          ON artifacts(session_id, created_at DESC);
      `);
    }
    const cols = getColumnNames(db, "artifacts");
    if (!cols.has("location")) {
      db.exec("ALTER TABLE artifacts ADD COLUMN location TEXT;");
    }
    if (!cols.has("size_bytes")) {
      db.exec("ALTER TABLE artifacts ADD COLUMN size_bytes INTEGER;");
    }
    if (!cols.has("mime_type")) {
      db.exec("ALTER TABLE artifacts ADD COLUMN mime_type TEXT;");
    }
  });
  upgrade();
}

function initializeOrMigrateSchema(db: Database.Database): void {
  const hasSessions = tableExists(db, "sessions");
  const version = getSchemaVersion(db);

  if (!hasSessions) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS schema_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE sessions (${SESSIONS_TABLE_SQL});
      CREATE TABLE events (${EVENTS_TABLE_SQL});
      ${AUXILIARY_TABLES_SQL}
      INSERT INTO schema_meta (key, value) VALUES ('schema_version', '${CURRENT_SCHEMA_VERSION}')
        ON CONFLICT(key) DO UPDATE SET value = excluded.value;
    `);
    ensurePlan32Columns(db);
    ensureArtifactOutputs(db);
    ensurePendingTurnBackgroundKind(db);
    db.pragma("foreign_keys = ON");
    return;
  }

  const sessionColumns = getColumnNames(db, "sessions");
  const hasLatestColumns =
    sessionColumns.has("mode") &&
    sessionColumns.has("attached_resources_json") &&
    sessionColumns.has("provider_id") &&
    sessionColumns.has("acp_config_json") &&
    sessionColumns.has("model") &&
    sessionColumns.has("effort");

  if (
    (version === "10" || version === CURRENT_SCHEMA_VERSION) &&
    hasLatestColumns &&
    tableExists(db, "turn_usage") &&
    getColumnNames(db, "turn_usage").has("message_id") &&
    tableExists(db, "documents") &&
    tableExists(db, "documents_fts") &&
    tableExists(db, "artifacts") &&
    tableExists(db, "artifacts_fts") &&
    tableExists(db, "message_attachments") &&
    tableExists(db, "notifications") &&
    eventsTableAllows(db, "turn_liveness")
  ) {
    ensureEventsTableTypes(db);
    db.exec(AUXILIARY_TABLES_SQL);
    ensureDocumentsTasksZone(db);
    ensureDocumentArchiveColumns(db);
    ensureSessionV11Columns(db);
    ensureVerificationJobColumns(db);
    ensurePlan32Columns(db);
    ensureArtifactOutputs(db);
    ensurePendingTurnBackgroundKind(db);
    db.pragma("foreign_keys = ON");
    return;
  }

  // PRAGMA foreign_keys cannot be toggled inside a transaction; disable around lossless table rebuilds.
  db.pragma("foreign_keys = OFF");
  const migrateTx = db.transaction(() => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS schema_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE sessions_v6 (${SESSIONS_TABLE_SQL});
    `);

    const modeExpr = sessionColumns.has("mode") ? "mode" : "'execute'";
    const attachedExpr = sessionColumns.has("attached_resources_json")
      ? "attached_resources_json"
      : "'[]'";
    const providerExpr = sessionColumns.has("provider_id")
      ? "COALESCE(NULLIF(provider_id, ''), 'agy')"
      : "'agy'";
    const acpConfigExpr = sessionColumns.has("acp_config_json")
      ? "COALESCE(NULLIF(acp_config_json, ''), '{}')"
      : "'{}'";
    const modelExpr = sessionColumns.has("model") ? "model" : "NULL";
    const effortExpr = sessionColumns.has("effort") ? "effort" : "NULL";
    const activityExpr = sessionColumns.has("activity_seq") ? "activity_seq" : "0";
    const pinnedExpr = sessionColumns.has("pinned_at") ? "pinned_at" : "NULL";
    const titleLockedExpr = sessionColumns.has("title_locked") ? "title_locked" : "0";
    const originExpr = sessionColumns.has("origin") ? "origin" : "'manual'";
    const taskIdExpr = sessionColumns.has("task_id") ? "task_id" : "NULL";

    db.exec(`
      INSERT INTO sessions_v6 (
        id, repo_name, attached_resources_json, provider_id, acp_config_json,
        mode, model, effort, title, created_at, updated_at, activity_seq,
        pinned_at, title_locked, origin, task_id
      )
      SELECT
        id, repo_name, ${attachedExpr}, ${providerExpr}, ${acpConfigExpr},
        ${modeExpr}, ${modelExpr}, ${effortExpr}, title, created_at, updated_at, ${activityExpr},
        ${pinnedExpr}, ${titleLockedExpr}, ${originExpr}, ${taskIdExpr}
      FROM sessions;
      DROP TABLE sessions;
      ALTER TABLE sessions_v6 RENAME TO sessions;
    `);

    if (tableExists(db, "events")) {
      db.exec(`
        CREATE TABLE events_v6 (${EVENTS_TABLE_SQL});
        INSERT INTO events_v6 (id, session_id, type, payload_json, created_at)
        SELECT id, session_id, type, payload_json, created_at
        FROM events
        ORDER BY id ASC;
        DROP TABLE events;
        ALTER TABLE events_v6 RENAME TO events;
      `);
    } else {
      db.exec(`CREATE TABLE events (${EVENTS_TABLE_SQL});`);
    }

    db.exec(`${AUXILIARY_TABLES_SQL}`);
    ensureDocumentsTasksZone(db);
    ensureDocumentArchiveColumns(db);
    ensureVerificationJobColumns(db);
    ensurePlan32Columns(db);
    ensureArtifactOutputs(db);
    ensurePendingTurnBackgroundKind(db);

    const turnUsageColumns = getColumnNames(db, "turn_usage");
    if (!turnUsageColumns.has("message_id")) {
      db.exec(`
        ALTER TABLE turn_usage ADD COLUMN message_id TEXT REFERENCES messages(id) ON DELETE CASCADE;
      `);
    }

    db.exec(`
      INSERT INTO schema_meta (key, value) VALUES ('schema_version', '${CURRENT_SCHEMA_VERSION}')
        ON CONFLICT(key) DO UPDATE SET value = excluded.value;
    `);
  });

  migrateTx();
  db.pragma("foreign_keys = ON");

  const fkViolations = db.pragma("foreign_key_check") as unknown[];
  if (fkViolations.length > 0) {
    throw new Error(`SQLite v10 migration foreign key integrity failure: ${JSON.stringify(fkViolations)}`);
  }
}

export function createDatabase(dbPath: string): RelayDatabase {
  if (dbPath !== ":memory:") {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  initializeOrMigrateSchema(db);

  const insertSessionStmt = db.prepare(`
    INSERT INTO sessions (
      id, repo_name, attached_resources_json, provider_id, acp_config_json,
      mode, model, effort, title, created_at, updated_at, origin, task_id, auto_brief, memory_access, activity_seq
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE((SELECT MAX(activity_seq) FROM sessions), 0) + 1)
  `);
  const listSessionsStmt = db.prepare(`
    SELECT id, repo_name, attached_resources_json, provider_id, acp_config_json,
           mode, model, effort, title, created_at, updated_at, pinned_at, origin, task_id, autonomy, auto_brief, memory_access
    FROM sessions
    ORDER BY (pinned_at IS NULL) ASC, pinned_at DESC, updated_at DESC, activity_seq DESC
  `);
  const listNonEmptySessionsStmt = db.prepare(`
    SELECT id, repo_name, attached_resources_json, provider_id, acp_config_json,
           mode, model, effort, title, created_at, updated_at, pinned_at, origin, task_id, autonomy, auto_brief, memory_access
    FROM sessions s
    WHERE EXISTS (SELECT 1 FROM messages m WHERE m.session_id = s.id)
    ORDER BY (pinned_at IS NULL) ASC, pinned_at DESC, updated_at DESC, activity_seq DESC
  `);
  const getSessionStmt = db.prepare(`
    SELECT id, repo_name, attached_resources_json, provider_id, acp_config_json,
           mode, model, effort, title, created_at, updated_at, pinned_at, origin, task_id, autonomy, auto_brief, memory_access
    FROM sessions
    WHERE id = ?
  `);
  const upsertPushSubscriptionStmt = db.prepare(`
    INSERT INTO push_subscriptions (id, endpoint, p256dh, auth, device_label, kinds_json, created_at)
    VALUES (@id, @endpoint, @p256dh, @auth, @device_label, @kinds_json, @created_at)
    ON CONFLICT(endpoint) DO UPDATE SET
      p256dh = excluded.p256dh,
      auth = excluded.auth,
      device_label = excluded.device_label,
      kinds_json = excluded.kinds_json
  `);
  const getPushSubscriptionByEndpointStmt = db.prepare(`
    SELECT * FROM push_subscriptions WHERE endpoint = ?
  `);
  const listPushSubscriptionsStmt = db.prepare(`
    SELECT * FROM push_subscriptions ORDER BY created_at ASC
  `);
  const deletePushSubscriptionStmt = db.prepare(`DELETE FROM push_subscriptions WHERE id = ?`);
  const markPushSuccessStmt = db.prepare(
    `UPDATE push_subscriptions SET last_success_at = ? WHERE id = ?`
  );
  const getRelaySettingStmt = db.prepare(`SELECT value FROM relay_settings WHERE key = ?`);
  const addPendingTurnStmt = db.prepare(`
    INSERT OR IGNORE INTO pending_turns (session_id, kind, message_id, created_at) VALUES (?, ?, ?, ?)
  `);
  const hasPendingTurnStmt = db.prepare(`SELECT 1 FROM pending_turns WHERE session_id = ?`);
  const setBackgroundWaitStmt = db.prepare(`
    INSERT OR IGNORE INTO background_waits (session_id, started_at) VALUES (?, ?)
  `);
  const clearBackgroundWaitStmt = db.prepare(`DELETE FROM background_waits WHERE session_id = ?`);
  const listBackgroundWaitsStmt = db.prepare(`
    SELECT session_id, started_at FROM background_waits ORDER BY started_at, session_id
  `);
  // The latest turn boundary per session; a turn is open when that boundary starts one.
  const listOpenTurnsStmt = db.prepare(`
    SELECT e.session_id, e.type, e.payload_json
    FROM events e
    JOIN sessions s ON s.id = e.session_id
    WHERE s.task_id IS NULL
      AND e.created_at > ?
      AND e.id = (
        SELECT MAX(id) FROM events
        WHERE session_id = e.session_id
          AND type IN ('user_message', 'session_reverted', 'assistant_delta', 'thought_delta', 'tool_call', 'turn_done', 'turn_cancelled', 'turn_error')
      )
      AND e.type IN ('user_message', 'session_reverted', 'assistant_delta', 'thought_delta', 'tool_call')
  `);
  const listPendingTurnsStmt = db.prepare(`
    SELECT session_id, kind, message_id, created_at FROM pending_turns ORDER BY created_at, session_id
  `);
  const deletePendingTurnStmt = db.prepare(`DELETE FROM pending_turns WHERE session_id = ?`);
  const setRelaySettingStmt = db.prepare(`
    INSERT INTO relay_settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `);
  const VALID_DRIVE_STATUSES: ReadonlySet<string> = new Set([
    "not_configured",
    "uploaded",
    "partial",
    "failed",
    "skipped"
  ]);
  const fetchVerificationJob = (id: string): VerificationJobRecord | null => {
    const row = db.prepare("SELECT * FROM verification_jobs WHERE id = ?").get(id) as
      | {
          id: string;
          session_id: string;
          task_id: string | null;
          repo_name: string;
          kind: string;
          state: string;
          commit_sha: string | null;
          steps_json: string;
          error: string | null;
          drive_status: string | null;
          drive_folder_url: string | null;
          drive_error: string | null;
          created_at: string;
          started_at: string | null;
          ended_at: string | null;
        }
      | undefined;
    if (!row) {
      return null;
    }
    let steps: VerificationJobRecord["steps"] = [];
    try {
      const parsed = JSON.parse(row.steps_json) as unknown;
      steps = Array.isArray(parsed) ? (parsed as VerificationJobRecord["steps"]) : [];
    } catch {
      steps = [];
    }
    const media = (
      db.prepare("SELECT * FROM verification_media WHERE job_id = ? ORDER BY created_at, filename").all(id) as VerificationMediaRow[]
    ).map(mapVerificationMediaRow);
    const driveStatus =
      row.drive_status && VALID_DRIVE_STATUSES.has(row.drive_status)
        ? (row.drive_status as VerificationDriveStatus)
        : null;
    return {
      id: row.id,
      sessionId: row.session_id,
      taskId: row.task_id,
      repoName: row.repo_name,
      kind: row.kind === "video" ? "video" : "screenshots",
      state: (["queued", "running", "passed", "failed", "error"].includes(row.state) ? row.state : "error") as VerificationState,
      commitSha: row.commit_sha,
      steps,
      error: row.error,
      driveStatus,
      driveFolderUrl: row.drive_folder_url ?? null,
      driveError: row.drive_error ?? null,
      createdAt: row.created_at,
      startedAt: row.started_at,
      endedAt: row.ended_at,
      media
    };
  };
  const fetchTask = (id: string): TaskRecord | null => {
    const row = db.prepare("SELECT * FROM tasks WHERE id = ?").get(id) as TaskRow | undefined;
    return row ? mapTaskRow(row) : null;
  };
  const getAgentSessionIdStmt = db.prepare(`SELECT agent_session_id FROM sessions WHERE id = ?`);
  const setAgentSessionIdStmt = db.prepare(`UPDATE sessions SET agent_session_id = ? WHERE id = ?`);
  const listAgentSessionIdsStmt = db.prepare(
    `SELECT agent_session_id FROM sessions WHERE agent_session_id IS NOT NULL`
  );
  const listIdleAgentSessionsStmt = db.prepare(`
    SELECT id, provider_id, agent_session_id FROM sessions
    WHERE agent_session_id IS NOT NULL AND updated_at < ?
  `);
  const renameSessionStmt = db.prepare(`
    UPDATE sessions SET title = ?, title_locked = 1 WHERE id = ?
  `);
  const applyAgentTitleStmt = db.prepare(`
    UPDATE sessions SET title = ?, updated_at = ? WHERE id = ? AND title_locked = 0
  `);
  const setSessionPinnedStmt = db.prepare(`
    UPDATE sessions SET pinned_at = ? WHERE id = ?
  `);
  const sessionFootprintStmt = db.prepare(`
    SELECT
      (SELECT COUNT(*) FROM messages WHERE session_id = @id) AS message_count,
      (SELECT COUNT(*) FROM message_attachments WHERE session_id = @id) AS image_count,
      (SELECT COALESCE(SUM(size_bytes), 0) FROM message_attachments WHERE session_id = @id) AS image_bytes,
      (SELECT COUNT(*) FROM artifacts WHERE session_id = @id) AS artifact_count,
      (SELECT COALESCE(SUM(LENGTH(content)), 0) FROM artifacts WHERE session_id = @id) AS artifact_bytes
  `);
  const listEmptySessionIdsStmt = db.prepare(`
    SELECT id FROM sessions s
    WHERE s.created_at < ?
      AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.session_id = s.id)
  `);
  const sessionHasMessagesStmt = db.prepare(`
    SELECT EXISTS (SELECT 1 FROM messages WHERE session_id = ?) AS has_messages
  `);
  const updateSessionStmt = db.prepare(`
    UPDATE sessions
    SET repo_name = ?,
        mode = ?,
        attached_resources_json = ?,
        acp_config_json = ?,
        model = ?,
        effort = ?,
        title = ?,
        auto_brief = ?,
        updated_at = ?,
        activity_seq = COALESCE((SELECT MAX(activity_seq) FROM sessions), 0) + 1
    WHERE id = ?
  `);
  const listMessagesStmt = db.prepare(`
    SELECT id, session_id, role, content, created_at
    FROM messages
    WHERE session_id = ?
    ORDER BY rowid ASC
  `);
  const countMessagesStmt = db.prepare(`
    SELECT COUNT(*) AS count
    FROM messages
    WHERE session_id = ?
  `);
  const getMessageRowIdStmt = db.prepare(`
    SELECT rowid
    FROM messages
    WHERE session_id = ? AND id = ?
  `);
  const listLatestMessagesStmt = db.prepare(`
    SELECT id, session_id, role, content, created_at
    FROM messages
    WHERE session_id = ?
    ORDER BY rowid DESC
    LIMIT ?
  `);
  const listMessagesBeforeRowIdStmt = db.prepare(`
    SELECT id, session_id, role, content, created_at
    FROM messages
    WHERE session_id = ? AND rowid < ?
    ORDER BY rowid DESC
    LIMIT ?
  `);
  const insertMessageStmt = db.prepare(`
    INSERT INTO messages (id, session_id, role, content, created_at)
    VALUES (?, ?, ?, ?, ?)
  `);
  const deleteSessionArtifactsFtsStmt = db.prepare(`
    DELETE FROM artifacts_fts
    WHERE artifact_id IN (SELECT id FROM artifacts WHERE session_id = ?)
  `);
  const getMessageWithRowIdStmt = db.prepare(`
    SELECT rowid, id, session_id, role, content, created_at
    FROM messages
    WHERE session_id = ? AND id = ?
  `);
  const listMessagesAfterRowIdStmt = db.prepare(`
    SELECT rowid, id, session_id, role, content, created_at
    FROM messages
    WHERE session_id = ? AND rowid > ?
    ORDER BY rowid ASC
  `);
  const listMessagesAtOrAfterRowIdStmt = db.prepare(`
    SELECT rowid, id, session_id, role, content, created_at
    FROM messages
    WHERE session_id = ? AND rowid >= ?
    ORDER BY rowid ASC
  `);
  const listPriorMessagesStmt = db.prepare(`
    SELECT id, session_id, role, content, created_at
    FROM messages
    WHERE session_id = ? AND rowid < ?
    ORDER BY rowid ASC
  `);
  const deleteMessageByIdStmt = db.prepare(`
    DELETE FROM messages
    WHERE session_id = ? AND id = ?
  `);
  const deleteMessagesFromRowIdStmt = db.prepare(`
    DELETE FROM messages
    WHERE session_id = ? AND rowid >= ?
  `);
  const unbindMessageAttachmentsStmt = db.prepare(`
    UPDATE message_attachments
    SET message_id = NULL
    WHERE session_id = ? AND message_id = ?
  `);
  const listStoredNamesAfterRowIdStmt = db.prepare(`
    SELECT DISTINCT ma.stored_name
    FROM message_attachments ma
    JOIN messages m ON m.id = ma.message_id
    WHERE ma.session_id = ? AND m.session_id = ? AND m.rowid > ?
  `);
  const NOTIFICATION_SELECT_SQL = `
    SELECT n.id, n.session_id, s.title AS session_title, s.repo_name, s.provider_id,
           n.kind, n.approval_id, n.question_id, n.title, n.body, n.metadata_json,
           n.status, n.created_at, n.read_at, n.resolved_at,
           a.id AS appr_id, a.tool_name AS appr_tool_name, a.tier AS appr_tier,
           a.title AS appr_title, a.detail_json AS appr_detail_json,
           a.status AS appr_status, a.decision AS appr_decision,
           a.created_at AS appr_created_at, a.resolved_at AS appr_resolved_at,
           q.id AS q_id, q.prompt AS q_prompt, q.options_json AS q_options_json,
           q.allow_free_text AS q_allow_free_text, q.status AS q_status,
           q.answer_json AS q_answer_json, q.created_at AS q_created_at, q.resolved_at AS q_resolved_at
    FROM notifications n
    JOIN sessions s ON s.id = n.session_id
    LEFT JOIN approvals a ON a.id = n.approval_id
    LEFT JOIN questions q ON q.id = n.question_id
  `;
  const getNotificationByIdStmt = db.prepare(`${NOTIFICATION_SELECT_SQL} WHERE n.id = ?`);
  const getNotificationByApprovalIdStmt = db.prepare(
    `${NOTIFICATION_SELECT_SQL} WHERE n.approval_id = ?`
  );
  const getNotificationByQuestionIdStmt = db.prepare(
    `${NOTIFICATION_SELECT_SQL} WHERE n.question_id = ?`
  );
  const insertNotificationStmt = db.prepare(`
    INSERT INTO notifications (
      id, session_id, kind, approval_id, question_id, title, body, metadata_json, status, created_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const upsertApprovalNotificationStmt = db.prepare(`
    INSERT INTO notifications (
      id, session_id, kind, approval_id, question_id, title, body, metadata_json, status, created_at
    )
    VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)
    ON CONFLICT(approval_id) WHERE approval_id IS NOT NULL DO UPDATE SET
      title = excluded.title,
      body = excluded.body,
      metadata_json = excluded.metadata_json
  `);
  const upsertQuestionNotificationStmt = db.prepare(`
    INSERT INTO notifications (
      id, session_id, kind, approval_id, question_id, title, body, metadata_json, status, created_at
    )
    VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(question_id) WHERE question_id IS NOT NULL DO UPDATE SET
      title = excluded.title,
      body = excluded.body,
      metadata_json = excluded.metadata_json
  `);
  const resolveApprovalNotificationStmt = db.prepare(`
    UPDATE notifications
    SET resolved_at = ?, status = 'read', read_at = COALESCE(read_at, ?)
    WHERE approval_id = ?
  `);
  const resolveQuestionNotificationStmt = db.prepare(`
    UPDATE notifications
    SET resolved_at = ?, status = 'read', read_at = COALESCE(read_at, ?)
    WHERE question_id = ?
  `);
  const listPendingSessionNotificationIdsStmt = db.prepare(`
    SELECT id FROM notifications
    WHERE session_id = ? AND resolved_at IS NULL AND kind IN ('approval_required', 'question_required')
  `);
  const resolveSessionPendingNotificationsStmt = db.prepare(`
    UPDATE notifications
    SET resolved_at = ?, status = 'read', read_at = COALESCE(read_at, ?)
    WHERE session_id = ? AND resolved_at IS NULL AND kind IN ('approval_required', 'question_required')
  `);
  const markNotificationReadStmt = db.prepare(`
    UPDATE notifications
    SET status = 'read', read_at = COALESCE(read_at, ?)
    WHERE id = ? AND status != 'dismissed'
  `);
  const markAllNotificationsReadStmt = db.prepare(`
    UPDATE notifications
    SET status = 'read', read_at = COALESCE(read_at, ?)
    WHERE status = 'unread'
  `);
  const deleteNotificationByIdStmt = db.prepare(`
    DELETE FROM notifications WHERE id = ?
  `);
  const clearResolvedNotificationsStmt = db.prepare(`
    DELETE FROM notifications
    WHERE id IN (
      SELECT n.id
      FROM notifications n
      LEFT JOIN approvals a ON a.id = n.approval_id
      LEFT JOIN questions q ON q.id = n.question_id
      WHERE (n.approval_id IS NULL OR COALESCE(a.status, 'expired') != 'pending')
        AND (n.question_id IS NULL OR COALESCE(q.status, 'expired') != 'pending')
    )
  `);
  const pruneResolvedNotificationsStmt = db.prepare(`
    DELETE FROM notifications
    WHERE id IN (
      SELECT n.id
      FROM notifications n
      LEFT JOIN approvals a ON a.id = n.approval_id
      LEFT JOIN questions q ON q.id = n.question_id
      WHERE (n.approval_id IS NULL OR COALESCE(a.status, 'expired') != 'pending')
        AND (n.question_id IS NULL OR COALESCE(q.status, 'expired') != 'pending')
      ORDER BY n.created_at DESC, n.rowid DESC
      LIMIT -1 OFFSET 100
    )
  `);
  const listNotificationsStmt = db.prepare(`
    ${NOTIFICATION_SELECT_SQL}
    WHERE n.status != 'dismissed'
    ORDER BY
      CASE
        WHEN (n.kind = 'approval_required' AND a.status = 'pending')
          OR (n.kind = 'question_required' AND q.status = 'pending')
        THEN 0 ELSE 1
      END ASC,
      n.created_at DESC,
      n.rowid DESC
    LIMIT ?
  `);
  const countUnreadNotificationsStmt = db.prepare(`
    SELECT COUNT(*) AS count
    FROM notifications
    WHERE status = 'unread'
  `);
  const countPendingApprovalNotificationsStmt = db.prepare(`
    SELECT COUNT(*) AS count
    FROM notifications n
    LEFT JOIN approvals a ON a.id = n.approval_id
    LEFT JOIN questions q ON q.id = n.question_id
    WHERE n.status != 'dismissed'
      AND (
        (n.kind = 'approval_required' AND a.status = 'pending')
        OR (n.kind = 'question_required' AND q.status = 'pending')
      )
  `);
  const deleteSessionStmt = db.prepare(`
    DELETE FROM sessions
    WHERE id = ?
  `);
  const insertAttachmentStmt = db.prepare(`
    INSERT INTO message_attachments (
      id, session_id, message_id, filename, stored_name, mime_type, size_bytes, sha256, created_at
    )
    VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?)
  `);
  const getAttachmentStmt = db.prepare(`
    SELECT id, session_id, message_id, filename, stored_name, mime_type, size_bytes, sha256, created_at
    FROM message_attachments
    WHERE id = ? AND session_id = ?
  `);
  const bindAttachmentToMessageStmt = db.prepare(`
    UPDATE message_attachments
    SET message_id = ?
    WHERE id = ? AND session_id = ? AND message_id IS NULL
  `);
  const deletePendingAttachmentStmt = db.prepare(`
    DELETE FROM message_attachments
    WHERE id = ? AND session_id = ? AND message_id IS NULL
  `);
  const listBoundAttachmentsBySessionStmt = db.prepare(`
    SELECT id, session_id, message_id, filename, stored_name, mime_type, size_bytes, sha256, created_at
    FROM message_attachments
    WHERE session_id = ? AND message_id IS NOT NULL
    ORDER BY created_at ASC, rowid ASC
  `);
  const listAttachmentsByMessageStmt = db.prepare(`
    SELECT id, session_id, message_id, filename, stored_name, mime_type, size_bytes, sha256, created_at
    FROM message_attachments
    WHERE session_id = ? AND message_id = ?
    ORDER BY created_at ASC, rowid ASC
  `);
  const insertQueuedStmt = db.prepare(`
    INSERT INTO queued_messages (id, session_id, content, attachment_ids_json, created_at)
    VALUES (?, ?, ?, ?, ?)
  `);
  const listQueuedStmt = db.prepare(`
    SELECT id, session_id, content, attachment_ids_json, created_at
    FROM queued_messages WHERE session_id = ? ORDER BY created_at ASC, rowid ASC
  `);
  const getQueuedStmt = db.prepare(`
    SELECT id, session_id, content, attachment_ids_json, created_at
    FROM queued_messages WHERE id = ? AND session_id = ?
  `);
  const deleteQueuedStmt = db.prepare(`DELETE FROM queued_messages WHERE id = ? AND session_id = ?`);
  const upsertBenchmarkStmt = db.prepare(`
    INSERT INTO benchmark_runs (id, started_at, run_json) VALUES (?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET started_at = excluded.started_at, run_json = excluded.run_json
  `);
  const pruneBenchmarksStmt = db.prepare(`
    DELETE FROM benchmark_runs WHERE id NOT IN (
      SELECT id FROM benchmark_runs ORDER BY started_at DESC, rowid DESC LIMIT ?
    )
  `);
  const listBenchmarksStmt = db.prepare(
    `SELECT run_json FROM benchmark_runs ORDER BY started_at DESC, rowid DESC LIMIT ?`
  );
  const getBenchmarkStmt = db.prepare(`SELECT run_json FROM benchmark_runs WHERE id = ?`);
  const hydrateQueued = (row: QueuedMessageRow): QueuedMessage => {
    let ids: string[] = [];
    try {
      const parsed: unknown = JSON.parse(row.attachment_ids_json);
      ids = Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : [];
    } catch {
      ids = [];
    }
    const attachments: MessageAttachmentRecord[] = [];
    for (const id of ids) {
      const att = getAttachmentStmt.get(id, row.session_id) as MessageAttachmentRow | undefined;
      if (att) {
        attachments.push(mapAttachmentRow(att).record);
      }
    }
    return {
      id: row.id,
      sessionId: row.session_id,
      content: row.content,
      attachments,
      createdAt: row.created_at
    };
  };
  const queuedAttachmentIds = (sessionId: string): Set<string> => {
    const ids = new Set<string>();
    for (const row of listQueuedStmt.all(sessionId) as QueuedMessageRow[]) {
      for (const att of hydrateQueued(row).attachments) {
        ids.add(att.id);
      }
    }
    return ids;
  };
  const listPendingAttachmentsStmt = db.prepare(`
    SELECT id, session_id, message_id, filename, stored_name, mime_type, size_bytes, sha256, created_at
    FROM message_attachments
    WHERE session_id = ? AND message_id IS NULL
    ORDER BY created_at ASC, rowid ASC
  `);
  const findAttachmentBySha256Stmt = db.prepare(`
    SELECT id, session_id, message_id, filename, stored_name, mime_type, size_bytes, sha256, created_at
    FROM message_attachments
    WHERE session_id = ? AND sha256 = ?
    ORDER BY CASE WHEN message_id IS NULL THEN 0 ELSE 1 END ASC, created_at DESC, rowid DESC
    LIMIT 1
  `);
  const countStoredNameRefsStmt = db.prepare(`
    SELECT COUNT(*) AS count
    FROM message_attachments
    WHERE session_id = ? AND stored_name = ?
  `);
  const touchSessionStmt = db.prepare(`
    UPDATE sessions
    SET updated_at = ?,
        activity_seq = COALESCE((SELECT MAX(activity_seq) FROM sessions), 0) + 1
    WHERE id = ?
  `);
  const insertEventStmt = db.prepare(`
    INSERT INTO events (session_id, type, payload_json, created_at)
    VALUES (?, ?, ?, ?)
  `);
  const listEventsAfterStmt = db.prepare(`
    SELECT id, session_id, type, payload_json, created_at
    FROM events
    WHERE session_id = ? AND id > ?
    ORDER BY id ASC
  `);
  const sessionExistsStmt = db.prepare(`
    SELECT 1 FROM sessions WHERE id = ? LIMIT 1
  `);
  const getLatestEventIdStmt = db.prepare(`
    SELECT COALESCE(MAX(id), 0) AS latest_id
    FROM events
    WHERE session_id = ?
  `);

  const insertApprovalStmt = db.prepare(`
    INSERT INTO approvals (
      id, session_id, tool_name, tier, title, detail_json, status, decision, created_at, resolved_at
    )
    VALUES (?, ?, ?, ?, ?, ?, 'pending', NULL, ?, NULL)
  `);
  const getApprovalStmt = db.prepare(`
    SELECT id, session_id, tool_name, tier, title, detail_json, status, decision, created_at, resolved_at
    FROM approvals
    WHERE id = ? AND session_id = ?
  `);
  const updateApprovalStmt = db.prepare(`
    UPDATE approvals
    SET status = ?, decision = ?, resolved_at = ?
    WHERE id = ? AND session_id = ? AND status = 'pending'
  `);
  const listPendingApprovalsStmt = db.prepare(`
    SELECT id, session_id, tool_name, tier, title, detail_json, status, decision, created_at, resolved_at
    FROM approvals
    WHERE session_id = ? AND status = 'pending'
    ORDER BY rowid ASC
  `);
  const listSessionApprovalsStmt = db.prepare(`
    SELECT id, session_id, tool_name, tier, title, detail_json, status, decision, created_at, resolved_at
    FROM approvals
    WHERE session_id = ?
    ORDER BY created_at DESC, rowid DESC
    LIMIT ?
  `);
  const insertBrokerAuditStmt = db.prepare(`
    INSERT INTO broker_audit (id, session_id, repo_name, action, scope, outcome, detail_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const listBrokerAuditStmt = db.prepare(`
    SELECT id, session_id, repo_name, action, scope, outcome, detail_json, created_at
    FROM broker_audit
    ORDER BY created_at DESC, rowid DESC
    LIMIT ?
  `);
  const listBrokerAuditBySessionStmt = db.prepare(`
    SELECT id, session_id, repo_name, action, scope, outcome, detail_json, created_at
    FROM broker_audit
    WHERE session_id = ?
    ORDER BY created_at DESC, rowid DESC
    LIMIT ?
  `);
  const pruneBrokerAuditStmt = db.prepare(`
    DELETE FROM broker_audit
    WHERE created_at < ?
  `);
  const expirePendingApprovalsStmt = db.prepare(`
    UPDATE approvals
    SET status = 'expired', resolved_at = ?
    WHERE session_id = ? AND status = 'pending'
  `);

  const getApprovedToolStmt = db.prepare(`
    SELECT 1 AS present
    FROM session_approved_tools
    WHERE session_id = ? AND tool_name = ?
  `);
  const upsertApprovedToolStmt = db.prepare(`
    INSERT INTO session_approved_tools (session_id, tool_name, approved_at)
    VALUES (?, ?, ?)
    ON CONFLICT(session_id, tool_name) DO NOTHING
  `);
  const clearApprovedToolsStmt = db.prepare(`
    DELETE FROM session_approved_tools
    WHERE session_id = ?
  `);

  const insertQuestionStmt = db.prepare(`
    INSERT INTO questions (
      id, session_id, prompt, options_json, allow_free_text, status, answer_json, created_at, resolved_at
    )
    VALUES (?, ?, ?, ?, ?, 'pending', NULL, ?, NULL)
  `);
  const getQuestionStmt = db.prepare(`
    SELECT id, session_id, prompt, options_json, allow_free_text, status, answer_json, created_at, resolved_at
    FROM questions
    WHERE id = ? AND session_id = ?
  `);
  const updateQuestionStmt = db.prepare(`
    UPDATE questions
    SET status = 'answered', answer_json = ?, resolved_at = ?
    WHERE id = ? AND session_id = ? AND status = 'pending'
  `);
  const listPendingQuestionsStmt = db.prepare(`
    SELECT id, session_id, prompt, options_json, allow_free_text, status, answer_json, created_at, resolved_at
    FROM questions
    WHERE session_id = ? AND status = 'pending'
    ORDER BY rowid ASC
  `);
  const expirePendingQuestionsStmt = db.prepare(`
    UPDATE questions
    SET status = 'expired', resolved_at = ?
    WHERE session_id = ? AND status = 'pending'
  `);

  const getDocumentByIdStmt = db.prepare(`
    SELECT id, zone, relative_path, title, filename, mime_type, extension, size_bytes, sha256,
           extracted_text, extraction_status, brain_kind, brain_status, in_brain_at, archived_at, created_at, updated_at
    FROM documents
    WHERE id = ?
  `);
  const getDocumentByPathStmt = db.prepare(`
    SELECT id, zone, relative_path, title, filename, mime_type, extension, size_bytes, sha256,
           extracted_text, extraction_status, brain_kind, brain_status, in_brain_at, archived_at, created_at, updated_at
    FROM documents
    WHERE relative_path = ?
  `);
  const insertDocumentStmt = db.prepare(`
    INSERT INTO documents (
      id, zone, relative_path, title, filename, mime_type, extension, size_bytes, sha256,
      extracted_text, extraction_status, brain_kind, brain_status, created_at, updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(relative_path) DO UPDATE SET
      zone = excluded.zone,
      title = excluded.title,
      filename = excluded.filename,
      mime_type = excluded.mime_type,
      extension = excluded.extension,
      size_bytes = excluded.size_bytes,
      sha256 = excluded.sha256,
      extracted_text = excluded.extracted_text,
      extraction_status = excluded.extraction_status,
      brain_kind = excluded.brain_kind,
      brain_status = excluded.brain_status,
      updated_at = excluded.updated_at
  `);
  const deleteDocumentFtsStmt = db.prepare(`
    DELETE FROM documents_fts WHERE document_id = ?
  `);
  const insertDocumentFtsStmt = db.prepare(`
    INSERT INTO documents_fts (document_id, zone, title, relative_path, extracted_text)
    VALUES (?, ?, ?, ?, ?)
  `);
  const deleteDocumentStmt = db.prepare(`
    DELETE FROM documents WHERE id = ?
  `);
  const DOCUMENT_WITH_TASK_SELECT = `
    d.id, d.zone, d.relative_path, d.title, d.filename, d.mime_type, d.extension, d.size_bytes,
    d.sha256, d.extracted_text, d.extraction_status, d.brain_kind, d.brain_status, d.in_brain_at, d.archived_at, d.created_at, d.updated_at,
    t.id AS task_id, t.state AS task_state, t.auto_run AS task_auto_run, t.repo AS task_repo,
    t.agent AS task_agent, t.model AS task_model, t.labels_json AS task_labels_json,
    t.attempts AS task_attempts, t.last_error AS task_last_error,
    (
      SELECT tr.session_id
      FROM task_runs tr
      WHERE tr.task_id = t.id AND tr.session_id IS NOT NULL
      ORDER BY tr.started_at DESC
      LIMIT 1
    ) AS task_latest_session_id
  `;
  const sumDocumentBytesStmt = db.prepare(`
    SELECT COALESCE(SUM(size_bytes), 0) AS total_bytes FROM documents
  `);
  const insertTurnUsageStmt = db.prepare(`
    INSERT INTO turn_usage (
      id, session_id, message_id, provider_id, model_id,
      input_tokens, output_tokens, cached_read_tokens, cached_write_tokens,
      thought_tokens, total_tokens, context_used, context_size,
      stop_reason, duration_ms, created_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const listTurnUsageStmt = db.prepare(`
    SELECT id, session_id, message_id, provider_id, model_id,
           input_tokens, output_tokens, cached_read_tokens, cached_write_tokens,
           thought_tokens, total_tokens, context_used, context_size,
           stop_reason, duration_ms, created_at
    FROM turn_usage
    WHERE session_id = ?
    ORDER BY created_at ASC, rowid ASC
  `);
  const findExistingArtifactStmt = db.prepare(`
    SELECT id, session_id, message_id, repo_name, kind, title, file_path, content, source_hash, created_at
    FROM artifacts
    WHERE session_id = ? AND COALESCE(message_id, '') = COALESCE(?, '') AND source_hash = ?
  `);
  const insertArtifactStmt = db.prepare(`
    INSERT INTO artifacts (
      id, session_id, message_id, repo_name, kind, title, file_path, content, source_hash, created_at,
      location, size_bytes, mime_type
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const deleteArtifactFtsStmt = db.prepare(`
    DELETE FROM artifacts_fts WHERE artifact_id = ?
  `);
  const insertArtifactFtsStmt = db.prepare(`
    INSERT INTO artifacts_fts (artifact_id, title, file_path, content)
    VALUES (?, ?, ?, ?)
  `);
  const getArtifactStmt = db.prepare(`
    SELECT a.id, a.session_id, s.title AS session_title, a.message_id, a.repo_name,
           a.kind, a.title, a.file_path, a.content, a.source_hash, a.created_at,
           a.location, a.size_bytes, a.mime_type
    FROM artifacts a
    LEFT JOIN sessions s ON s.id = a.session_id
    WHERE a.id = ?
  `);
  const deleteArtifactStmt = db.prepare(`
    DELETE FROM artifacts WHERE id = ?
  `);
  const hasSessionArtifactSourceStmt = db.prepare(`
    SELECT 1 AS found FROM artifacts WHERE session_id = ? AND source_hash = ? LIMIT 1
  `);
  const countSessionArtifactsStmt = db.prepare(`
    SELECT COUNT(*) AS count
    FROM artifacts
    WHERE session_id = ?
  `);

  const listTurnUsageRows = (sessionId: string): TurnUsageRecord[] =>
    (listTurnUsageStmt.all(sessionId) as TurnUsageRow[]).map(mapTurnUsageRow);

  const buildSessionUsageSummary = (sessionId: string): GetSessionUsageResponse => {
    const turns = listTurnUsageRows(sessionId);
    const totals: SessionUsageTotals = {
      inputTokens: 0,
      outputTokens: 0,
      cachedReadTokens: 0,
      cachedWriteTokens: 0,
      thoughtTokens: 0,
      totalTokens: 0,
      turnCount: turns.length
    };
    let latestContext: SessionUsageContext | null = null;
    for (const turn of turns) {
      totals.inputTokens += turn.inputTokens;
      totals.outputTokens += turn.outputTokens;
      totals.cachedReadTokens += turn.cachedReadTokens;
      totals.cachedWriteTokens += turn.cachedWriteTokens;
      totals.thoughtTokens += turn.thoughtTokens;
      totals.totalTokens += turn.totalTokens;
      if (
        turn.contextUsed !== null &&
        turn.contextSize !== null &&
        turn.contextSize > 0
      ) {
        const percent = Math.min(100, Math.round((turn.contextUsed / turn.contextSize) * 1000) / 10);
        latestContext = {
          used: turn.contextUsed,
          size: turn.contextSize,
          percent
        };
      }
    }
    return {
      sessionId,
      latestContext,
      totals,
      turns
    };
  };

  const upsertDocumentTx = db.transaction((input: UpsertDocumentInput): DocumentRecord => {
    const existing = getDocumentByPathStmt.get(input.relativePath) as DocumentRow | undefined;
    const id = existing?.id ?? input.id ?? randomUUID();
    const now = new Date().toISOString();
    const createdAt = existing?.created_at ?? now;

    insertDocumentStmt.run(
      id,
      input.zone,
      input.relativePath,
      input.title,
      input.filename,
      input.mimeType,
      input.extension,
      input.sizeBytes,
      input.sha256,
      input.extractedText,
      input.extractionStatus,
      input.brainKind ?? null,
      input.brainStatus ?? null,
      createdAt,
      now
    );

    deleteDocumentFtsStmt.run(id);
    insertDocumentFtsStmt.run(
      id,
      input.zone,
      input.title,
      input.relativePath,
      input.extractedText
    );

    const saved = getDocumentByIdStmt.get(id) as DocumentRow;
    return mapDocumentRow(saved);
  });

  const deleteDocumentTx = db.transaction((id: string): DocumentRecord | null => {
    const existing = getDocumentByIdStmt.get(id) as DocumentRow | undefined;
    if (!existing) {
      return null;
    }
    deleteDocumentFtsStmt.run(id);
    deleteDocumentStmt.run(id);
    return mapDocumentRow(existing);
  });

  const upsertArtifactTx = db.transaction((input: UpsertArtifactInput): ArtifactRecord => {
    const existing = findExistingArtifactStmt.get(
      input.sessionId,
      input.messageId,
      input.sourceHash
    ) as ArtifactRow | undefined;
    if (existing) {
      const fullExisting = getArtifactStmt.get(existing.id) as ArtifactRow | undefined;
      return mapArtifactRow(fullExisting ?? existing);
    }

    const id = input.id ?? randomUUID();
    const createdAt = new Date().toISOString();
    insertArtifactStmt.run(
      id,
      input.sessionId,
      input.messageId,
      input.repoName,
      input.kind,
      input.title,
      input.filePath,
      input.content,
      input.sourceHash,
      createdAt,
      input.location ?? null,
      input.sizeBytes ?? null,
      input.mimeType ?? null
    );
    deleteArtifactFtsStmt.run(id);
    insertArtifactFtsStmt.run(id, input.title, input.filePath ?? "", input.content);
    const saved = getArtifactStmt.get(id) as ArtifactRow;
    return mapArtifactRow(saved);
  });

  const deleteArtifactTx = db.transaction((id: string): boolean => {
    deleteArtifactFtsStmt.run(id);
    const info = deleteArtifactStmt.run(id);
    return info.changes > 0;
  });

  const updateSessionTx = db.transaction(
    (sessionId: string, input: UpdateSessionInput): SessionRecord | null => {
      const existing = getSessionStmt.get(sessionId) as SessionRow | undefined;
      if (!existing) {
        return null;
      }
      const nextRepoName =
        input.repoName !== undefined ? input.repoName : existing.repo_name ?? null;
      const nextMode: SessionMode = input.mode ?? (existing.mode === "plan" ? "plan" : "execute");
      const nextAttached =
        input.attachedResources !== undefined
          ? input.attachedResources
          : parseAttachedResourcesJson(existing.attached_resources_json);
      const nextAcpConfig =
        input.acpConfig !== undefined
          ? input.acpConfig
          : parseAcpConfigJson(existing.acp_config_json);
      const nextModel = input.model !== undefined ? input.model : existing.model ?? null;
      const nextEffort = input.effort !== undefined ? input.effort : existing.effort ?? null;
      const trimmedTitle = input.title?.trim();
      const nextTitle = trimmedTitle && trimmedTitle.length > 0 ? trimmedTitle : existing.title;
      const nextAutoBrief =
        input.autoBrief !== undefined ? (input.autoBrief ? 1 : 0) : (existing.auto_brief ?? 0);
      const now = new Date().toISOString();
      updateSessionStmt.run(
        nextRepoName,
        nextMode,
        JSON.stringify(nextAttached),
        JSON.stringify(nextAcpConfig),
        nextModel,
        nextEffort,
        nextTitle,
        nextAutoBrief,
        now,
        sessionId
      );
      if (nextRepoName !== (existing.repo_name ?? null)) {
        clearApprovedToolsStmt.run(sessionId);
      }
      const updated = getSessionStmt.get(sessionId) as SessionRow;
      return mapSessionRow(updated);
    }
  );

  const addMessageTx = db.transaction((input: AddMessageInput): ChatMessage => {
    const id = randomUUID();
    const now = new Date().toISOString();
    const attachmentIds = input.attachmentIds ? Array.from(new Set(input.attachmentIds)) : [];
    if (attachmentIds.length > MAX_IMAGES_PER_MESSAGE) {
      throw new Error(
        `A single message cannot include more than ${MAX_IMAGES_PER_MESSAGE} image attachments`
      );
    }

    const boundRecords: MessageAttachmentRecord[] = [];
    for (const attachmentId of attachmentIds) {
      const existing = getAttachmentStmt.get(attachmentId, input.sessionId) as
        | MessageAttachmentRow
        | undefined;
      if (!existing) {
        throw new Error(`Attachment "${attachmentId}" was not found for this session`);
      }
      if (existing.message_id !== null) {
        throw new Error(`Attachment "${attachmentId}" is already attached to a message`);
      }
    }

    insertMessageStmt.run(id, input.sessionId, input.role, input.content, now);
    for (const attachmentId of attachmentIds) {
      bindAttachmentToMessageStmt.run(id, attachmentId, input.sessionId);
      const updated = getAttachmentStmt.get(attachmentId, input.sessionId) as MessageAttachmentRow;
      boundRecords.push(mapAttachmentRow(updated).record);
    }

    touchSessionStmt.run(now, input.sessionId);
    return {
      id,
      sessionId: input.sessionId,
      role: input.role,
      content: input.content,
      ...(boundRecords.length > 0 ? { attachments: boundRecords } : {}),
      createdAt: now
    };
  });

  const deleteSessionTx = db.transaction((sessionId: string): boolean => {
    deleteSessionArtifactsFtsStmt.run(sessionId);
    const info = deleteSessionStmt.run(sessionId);
    return info.changes > 0;
  });

  const hydrateMessagesWithAttachments = (
    sessionId: string,
    rows: readonly MessageRow[]
  ): ChatMessage[] => {
    if (rows.length === 0) {
      return [];
    }
    const attachmentRows = listBoundAttachmentsBySessionStmt.all(
      sessionId
    ) as MessageAttachmentRow[];
    const attachmentsByMessageId = new Map<string, MessageAttachmentRecord[]>();
    for (const attRow of attachmentRows) {
      if (!attRow.message_id) {
        continue;
      }
      const list = attachmentsByMessageId.get(attRow.message_id) ?? [];
      list.push(mapAttachmentRow(attRow).record);
      attachmentsByMessageId.set(attRow.message_id, list);
    }
    return rows.map((msgRow) => {
      const msg = mapMessageRow(msgRow);
      const msgAttachments = attachmentsByMessageId.get(msg.id);
      return msgAttachments && msgAttachments.length > 0
        ? { ...msg, attachments: msgAttachments }
        : msg;
    });
  };

  const deleteArtifactsAndUsageForMessages = (
    sessionId: string,
    messageIds: readonly string[],
    legacyStartCreatedAt: string
  ): void => {
    if (messageIds.length === 0) {
      return;
    }
    const placeholders = messageIds.map(() => "?").join(", ");
    db.prepare(
      `DELETE FROM artifacts_fts WHERE artifact_id IN (SELECT id FROM artifacts WHERE session_id = ? AND message_id IN (${placeholders}))`
    ).run(sessionId, ...messageIds);
    db.prepare(
      `DELETE FROM artifacts WHERE session_id = ? AND message_id IN (${placeholders})`
    ).run(sessionId, ...messageIds);
    db.prepare(
      `DELETE FROM turn_usage WHERE session_id = ? AND (message_id IN (${placeholders}) OR (message_id IS NULL AND created_at >= ?))`
    ).run(sessionId, ...messageIds, legacyStartCreatedAt);
  };

  const prepareMessageRetryTx = db.transaction(
    (sessionId: string, userMessageId: string): PrepareRetryOutcome => {
      const targetRow = getMessageWithRowIdStmt.get(sessionId, userMessageId) as
        | (MessageRow & { rowid: number })
        | undefined;
      if (!targetRow || targetRow.role !== "user") {
        return { outcome: "not_found" };
      }

      const afterRows = listMessagesAfterRowIdStmt.all(sessionId, targetRow.rowid) as Array<
        MessageRow & { rowid: number }
      >;
      if (afterRows.some((row) => row.role === "user") || afterRows.length > 1) {
        return { outcome: "not_latest_turn" };
      }

      const removedMessageIds: string[] = [];
      if (afterRows.length === 1) {
        const trailingAssistant = afterRows[0]!;
        removedMessageIds.push(trailingAssistant.id);
        deleteArtifactsAndUsageForMessages(
          sessionId,
          [trailingAssistant.id],
          targetRow.created_at
        );
        deleteMessageByIdStmt.run(sessionId, trailingAssistant.id);
      }

      const priorRows = listPriorMessagesStmt.all(sessionId, targetRow.rowid) as MessageRow[];
      const priorMessages = hydrateMessagesWithAttachments(sessionId, priorRows);
      const attachments = (
        listAttachmentsByMessageStmt.all(sessionId, targetRow.id) as MessageAttachmentRow[]
      ).map(mapAttachmentRow);
      const userMessage: ChatMessage = {
        ...mapMessageRow(targetRow),
        ...(attachments.length > 0
          ? { attachments: attachments.map((item) => item.record) }
          : {})
      };

      touchSessionStmt.run(new Date().toISOString(), sessionId);
      return {
        outcome: "ready",
        userMessage,
        attachments,
        priorMessages,
        removedMessageIds
      };
    }
  );

  const revertToMessageTx = db.transaction(
    (sessionId: string, userMessageId: string): RevertMessageOutcome => {
      const targetRow = getMessageWithRowIdStmt.get(sessionId, userMessageId) as
        | (MessageRow & { rowid: number })
        | undefined;
      if (!targetRow || targetRow.role !== "user") {
        return { outcome: "not_found" };
      }

      const rowsToRemove = listMessagesAtOrAfterRowIdStmt.all(
        sessionId,
        targetRow.rowid
      ) as Array<MessageRow & { rowid: number }>;
      const removedMessageIds = rowsToRemove.map((row) => row.id);

      const restoredAttachments = (
        listAttachmentsByMessageStmt.all(sessionId, targetRow.id) as MessageAttachmentRow[]
      ).map((row) => ({
        ...mapAttachmentRow(row).record,
        messageId: null
      }));

      const candidateRows = listStoredNamesAfterRowIdStmt.all(
        sessionId,
        sessionId,
        targetRow.rowid
      ) as Array<{ stored_name: string }>;
      const candidateDiskDeletes = candidateRows.map((row) => row.stored_name);

      // CRITICAL ORDERING: Unbind reverted message's attachments BEFORE deleting messages so
      // ON DELETE CASCADE on messages never removes the reverted message's draft attachments.
      unbindMessageAttachmentsStmt.run(sessionId, targetRow.id);
      deleteArtifactsAndUsageForMessages(sessionId, removedMessageIds, targetRow.created_at);
      deleteMessagesFromRowIdStmt.run(sessionId, targetRow.rowid);
      touchSessionStmt.run(new Date().toISOString(), sessionId);

      return {
        outcome: "reverted",
        revertedMessageId: targetRow.id,
        removedMessageIds,
        restoredContent: targetRow.content,
        restoredAttachments,
        candidateDiskDeletes
      };
    }
  );

  const deletePendingAttachmentTx = db.transaction(
    (sessionId: string, attachmentId: string): DeletePendingAttachmentOutcome => {
      const existing = getAttachmentStmt.get(attachmentId, sessionId) as
        | MessageAttachmentRow
        | undefined;
      if (!existing) {
        return { outcome: "not_found" };
      }
      if (existing.message_id !== null) {
        return { outcome: "already_bound" };
      }
      deletePendingAttachmentStmt.run(attachmentId, sessionId);
      return { outcome: "deleted", attachment: mapAttachmentRow(existing) };
    }
  );

  const insertEgressGrantStmt = db.prepare(
    `INSERT OR IGNORE INTO egress_host_grants (repo_name, host, granted_at) VALUES (?, ?, ?)`
  );
  const getEgressGrantStmt = db.prepare(
    `SELECT 1 AS present FROM egress_host_grants WHERE repo_name = ? AND host = ?`
  );
  const listEgressGrantsStmt = db.prepare(
    `SELECT repo_name, host, granted_at FROM egress_host_grants ORDER BY repo_name, host`
  );
  const deleteEgressGrantStmt = db.prepare(
    `DELETE FROM egress_host_grants WHERE repo_name = ? AND host = ?`
  );
  const insertBrokerGrantStmt = db.prepare(
    `INSERT OR IGNORE INTO relay_broker_grants (repo_name, scope, granted_at) VALUES (?, ?, ?)`
  );
  const getBrokerGrantStmt = db.prepare(
    `SELECT 1 AS present FROM relay_broker_grants WHERE repo_name = ? AND scope = ?`
  );
  const listBrokerGrantsStmt = db.prepare(
    `SELECT repo_name, scope, granted_at FROM relay_broker_grants ORDER BY repo_name, scope`
  );
  const deleteBrokerGrantStmt = db.prepare(
    `DELETE FROM relay_broker_grants WHERE repo_name = ? AND scope = ?`
  );
  const updateApprovalDetailStmt = db.prepare(
    `UPDATE approvals SET detail_json = ? WHERE id = ? AND session_id = ?`
  );

  const resolveApprovalTx = db.transaction(
    (sessionId: string, approvalId: string, decision: ApprovalDecision): ResolveApprovalOutcome => {
      const existing = getApprovalStmt.get(approvalId, sessionId) as ApprovalRow | undefined;
      if (!existing) {
        return { outcome: "not_found" };
      }
      if (existing.status !== "pending") {
        return { outcome: "already_resolved", approval: mapApprovalRow(existing) };
      }
      // Tier 2 can't be approved for the session, except through a narrow grant (plan 23 / plan 28).
      const parsedDetail = JSON.parse(existing.detail_json) as Record<string, unknown>;
      const narrowGrant = parsedDetail.sessionGrant;
      if (decision === "approve_session" && existing.tier >= 2 && typeof narrowGrant !== "string") {
        return { outcome: "session_not_allowed", approval: mapApprovalRow(existing) };
      }
      // "Always for this repo" exists only on host or relay-broker prompts that name a repo.
      const repoGrant = parsedDetail.repoGrant as
        | { repoName?: unknown; host?: unknown; scope?: unknown }
        | undefined;
      const isHostRepoGrant =
        typeof repoGrant?.repoName === "string" && typeof repoGrant.host === "string";
      const isBrokerRepoGrant =
        parsedDetail.kind === "relay_broker" &&
        typeof repoGrant?.repoName === "string" &&
        repoGrant.scope === "admin_read";
      if (decision === "approve_repo" && !isHostRepoGrant && !isBrokerRepoGrant) {
        return { outcome: "session_not_allowed", approval: mapApprovalRow(existing) };
      }

      const now = new Date().toISOString();
      const nextStatus: ApprovalStatus =
        decision === "approve" || decision === "approve_repo"
          ? "approved"
          : decision === "approve_session"
            ? "approved_session"
            : "denied";

      if (decision === "approve_repo") {
        if (isBrokerRepoGrant) {
          insertBrokerGrantStmt.run(repoGrant!.repoName, repoGrant!.scope, now);
        } else {
          insertEgressGrantStmt.run(repoGrant!.repoName, repoGrant!.host, now);
        }
        updateApprovalDetailStmt.run(
          JSON.stringify({ ...parsedDetail, resolvedScope: "repo" }),
          approvalId,
          sessionId
        );
      }
      // The table's decision column predates approve_repo: it is stored as approve + resolvedScope.
      const storedDecision = decision === "approve_repo" ? "approve" : decision;
      updateApprovalStmt.run(nextStatus, storedDecision, now, approvalId, sessionId);
      if (decision === "approve_session") {
        // A narrower grant (e.g. "@new-dependency") when the request names one, else the tool.
        const grantKey =
          typeof narrowGrant === "string" && narrowGrant ? narrowGrant : existing.tool_name;
        upsertApprovedToolStmt.run(sessionId, grantKey, now);
      }

      const updated = getApprovalStmt.get(approvalId, sessionId) as ApprovalRow;
      return { outcome: "resolved", approval: mapApprovalRow(updated) };
    }
  );

  const expirePendingApprovalsTx = db.transaction((sessionId: string): ApprovalRecord[] => {
    const pending = listPendingApprovalsStmt.all(sessionId) as ApprovalRow[];
    if (pending.length === 0) {
      return [];
    }
    const now = new Date().toISOString();
    expirePendingApprovalsStmt.run(now, sessionId);
    return pending.map((row) =>
      mapApprovalRow({
        ...row,
        status: "expired",
        resolved_at: now
      })
    );
  });

  const answerQuestionTx = db.transaction(
    (sessionId: string, questionId: string, answer: QuestionAnswer): AnswerQuestionOutcome => {
      const existing = getQuestionStmt.get(questionId, sessionId) as QuestionRow | undefined;
      if (!existing) {
        return { outcome: "not_found" };
      }
      if (existing.status !== "pending") {
        return { outcome: "already_resolved", question: mapQuestionRow(existing) };
      }
      const now = new Date().toISOString();
      updateQuestionStmt.run(JSON.stringify(answer), now, questionId, sessionId);
      const updated = getQuestionStmt.get(questionId, sessionId) as QuestionRow;
      return { outcome: "resolved", question: mapQuestionRow(updated) };
    }
  );

  const expirePendingQuestionsTx = db.transaction((sessionId: string): QuestionRecord[] => {
    const pending = listPendingQuestionsStmt.all(sessionId) as QuestionRow[];
    if (pending.length === 0) {
      return [];
    }
    const now = new Date().toISOString();
    expirePendingQuestionsStmt.run(now, sessionId);
    return pending.map((row) =>
      mapQuestionRow({
        ...row,
        status: "expired",
        resolved_at: now
      })
    );
  });

  return {
    isHealthy(): boolean {
      try {
        db.prepare("SELECT 1").get();
        return true;
      } catch {
        return false;
      }
    },
    close(): void {
      if (db.open) {
        db.close();
      }
    },
    async backupTo(destinationPath: string): Promise<void> {
      await db.backup(destinationPath);
    },
    storageJobs: createStorageJobStore(db),
    sessionArchive: createSessionArchiveStore(db),
    conversationBackups: createConversationBackupStore(db),
    createSession(input: CreateSessionInput): SessionRecord {
      const id = randomUUID();
      const now = new Date().toISOString();
      const repoName = input.repoName ?? null;
      const attachedResources = input.attachedResources ?? [];
      const providerId = input.providerId?.trim() || DEFAULT_PROVIDER_ID;
      const acpConfig = input.acpConfig ?? {};
      const mode: SessionMode = input.mode ?? (repoName === null ? "plan" : "execute");
      const model = input.model ?? null;
      const effort = input.effort ?? null;
      const trimmedTitle = input.title?.trim();
      const title =
        trimmedTitle && trimmedTitle.length > 0
          ? trimmedTitle
          : deriveDefaultSessionTitle(repoName, attachedResources);

      const autoBrief = Boolean(input.autoBrief);
      const memoryAccess = input.memoryAccess === "all" ? "all" : "repo";
      insertSessionStmt.run(
        id,
        repoName,
        JSON.stringify(attachedResources),
        providerId,
        JSON.stringify(acpConfig),
        mode,
        model,
        effort,
        title,
        now,
        now,
        input.origin === "auto" ? "auto" : "manual",
        input.taskId ?? null,
        autoBrief ? 1 : 0,
        memoryAccess
      );

      return {
        id,
        repoName,
        attachedResources,
        providerId,
        acpConfig,
        mode,
        model,
        effort,
        title,
        createdAt: now,
        updatedAt: now,
        pinnedAt: null,
        origin: input.origin === "auto" ? "auto" : "manual",
        taskId: input.taskId ?? null,
        autonomy: "ask",
        autoBrief,
        ...(memoryAccess === "all" ? { memoryAccess } : {})
      };
    },
    updateSession(sessionId: string, input: UpdateSessionInput): SessionRecord | null {
      return updateSessionTx(sessionId, input);
    },
    listSessions(options?: ListSessionsOptions): SessionRecord[] {
      const stmt = options?.nonEmptyOnly ? listNonEmptySessionsStmt : listSessionsStmt;
      const rows = stmt.all() as SessionRow[];
      return rows.map(mapSessionRow);
    },
    getAgentSessionId(sessionId: string): string | null {
      const row = getAgentSessionIdStmt.get(sessionId) as { agent_session_id: string | null } | undefined;
      return row?.agent_session_id ?? null;
    },
    setAgentSessionId(sessionId: string, agentSessionId: string | null): void {
      setAgentSessionIdStmt.run(agentSessionId, sessionId);
    },
    listAgentSessionIds(): Set<string> {
      const rows = listAgentSessionIdsStmt.all() as Array<{ agent_session_id: string }>;
      return new Set(rows.map((row) => row.agent_session_id));
    },
    listIdleAgentSessions(cutoffIso: string) {
      const rows = listIdleAgentSessionsStmt.all(cutoffIso) as Array<{
        id: string;
        provider_id: string;
        agent_session_id: string;
      }>;
      return rows.map((row) => ({
        sessionId: row.id,
        providerId: row.provider_id || DEFAULT_PROVIDER_ID,
        agentSessionId: row.agent_session_id
      }));
    },
    setSessionAutonomy(sessionId: string, autonomy: SessionAutonomy): SessionRecord | null {
      if (db.prepare("UPDATE sessions SET autonomy = ? WHERE id = ?").run(autonomy, sessionId).changes === 0) {
        return null;
      }
      const row = getSessionStmt.get(sessionId) as SessionRow | undefined;
      return row ? mapSessionRow(row) : null;
    },
    getSessionAutonomy(sessionId: string): SessionAutonomy | null {
      const row = db.prepare("SELECT autonomy FROM sessions WHERE id = ?").get(sessionId) as
        | { autonomy: string }
        | undefined;
      if (!row) return null;
      return row.autonomy === "auto" || row.autonomy === "full" ? row.autonomy : "ask";
    },
    renameSession(sessionId: string, title: string): SessionRecord | null {
      const result = renameSessionStmt.run(title, sessionId);
      if (result.changes === 0) {
        return null;
      }
      const row = getSessionStmt.get(sessionId) as SessionRow | undefined;
      return row ? mapSessionRow(row) : null;
    },
    applyAgentTitle(sessionId: string, title: string): boolean {
      return applyAgentTitleStmt.run(title, new Date().toISOString(), sessionId).changes > 0;
    },
    setSessionPinned(sessionId: string, pinned: boolean): SessionRecord | null {
      const result = setSessionPinnedStmt.run(pinned ? new Date().toISOString() : null, sessionId);
      if (result.changes === 0) {
        return null;
      }
      const row = getSessionStmt.get(sessionId) as SessionRow | undefined;
      return row ? mapSessionRow(row) : null;
    },
    getSessionFootprint(sessionId: string): SessionFootprint {
      const row = sessionFootprintStmt.get({ id: sessionId }) as {
        message_count: number;
        image_count: number;
        image_bytes: number;
        artifact_count: number;
        artifact_bytes: number;
      };
      return {
        messageCount: row.message_count,
        imageCount: row.image_count,
        artifactCount: row.artifact_count,
        totalBytes: row.image_bytes + row.artifact_bytes
      };
    },
    sessionHasMessages(sessionId: string): boolean {
      const row = sessionHasMessagesStmt.get(sessionId) as { has_messages: number } | undefined;
      return Boolean(row?.has_messages);
    },
    listEmptySessionIdsCreatedBefore(isoTimestamp: string): string[] {
      return (listEmptySessionIdsStmt.all(isoTimestamp) as Array<{ id: string }>).map((r) => r.id);
    },
    getSession(sessionId: string, options?: GetSessionOptions): GetSessionResponse | null {
      const row = getSessionStmt.get(sessionId) as SessionRow | undefined;
      if (!row) {
        return null;
      }

      const rawLimit = options?.limit;
      const beforeMessageId = options?.beforeMessageId?.trim() || undefined;
      const isPaginated = rawLimit !== undefined;
      const limit = isPaginated ? Math.min(200, Math.max(1, Math.trunc(rawLimit))) : 0;

      let messageRows: MessageRow[];
      let hasMoreMessages = false;
      let totalMessageCount: number | undefined;

      if (!isPaginated) {
        messageRows = listMessagesStmt.all(sessionId) as MessageRow[];
      } else {
        const countRow = countMessagesStmt.get(sessionId) as { count: number } | undefined;
        totalMessageCount = countRow?.count ?? 0;

        if (beforeMessageId) {
          const cursorRow = getMessageRowIdStmt.get(sessionId, beforeMessageId) as
            | { rowid: number }
            | undefined;
          if (!cursorRow) {
            messageRows = [];
            hasMoreMessages = false;
          } else {
            const descRows = listMessagesBeforeRowIdStmt.all(
              sessionId,
              cursorRow.rowid,
              limit + 1
            ) as MessageRow[];
            hasMoreMessages = descRows.length > limit;
            messageRows = descRows.slice(0, limit).reverse();
          }
        } else {
          const descRows = listLatestMessagesStmt.all(sessionId, limit + 1) as MessageRow[];
          hasMoreMessages = descRows.length > limit;
          messageRows = descRows.slice(0, limit).reverse();
        }
      }

      const eventRows = listEventsAfterStmt.all(sessionId, 0) as EventRow[];
      const {
        turnActivities: allTurnActivities,
        activeTurnActivity,
        activeTurnText,
        lastTurnError,
        interruptedTurns,
        interruptedMessageIds
      } = reconstructTurnActivities(
        eventRows.map(mapEventRow),
        options?.turnRunning === undefined ? {} : { turnRunning: options.turnRunning }
      );
      const messages = placeInterruptedTurns(
        hydrateMessagesWithAttachments(sessionId, messageRows),
        interruptedTurns,
        interruptedMessageIds,
        { isEarliest: !hasMoreMessages, isLatest: !beforeMessageId }
      );

      let turnActivities = allTurnActivities;
      if (isPaginated) {
        const includedMessageIds = new Set(messages.map((m) => m.id));
        const filteredActivities: Record<string, TurnActivityRecord> = {};
        for (const [msgId, activity] of Object.entries(allTurnActivities)) {
          if (includedMessageIds.has(msgId)) {
            filteredActivities[msgId] = activity;
          }
        }
        turnActivities = filteredActivities;
      }

      const latestRow = getLatestEventIdStmt.get(sessionId) as { latest_id: number } | undefined;
      const pendingApprovals = (listPendingApprovalsStmt.all(sessionId) as ApprovalRow[]).map(
        mapApprovalRow
      );
      const pendingQuestions = (listPendingQuestionsStmt.all(sessionId) as QuestionRow[]).map(
        mapQuestionRow
      );
      const usageSummary = buildSessionUsageSummary(sessionId);
      const queuedIds = queuedAttachmentIds(sessionId);
      const pendingAttachments = (
        listPendingAttachmentsStmt.all(sessionId) as MessageAttachmentRow[]
      )
        .map((attRow) => mapAttachmentRow(attRow).record)
        .filter((record) => !queuedIds.has(record.id));
      const queuedMessages = (listQueuedStmt.all(sessionId) as QueuedMessageRow[]).map(hydrateQueued);

      return {
        session: mapSessionRow(row),
        messages,
        latestEventId: latestRow?.latest_id ?? 0,
        activeTurn: false,
        pendingApprovals,
        pendingQuestions,
        latestUsage: usageSummary.latestContext,
        usageTotals: usageSummary.totals,
        recentUsage: usageSummary.turns,
        turnActivities,
        activeTurnActivity: beforeMessageId ? null : activeTurnActivity,
        ...(beforeMessageId || !activeTurnText ? {} : { activeTurnText }),
        lastTurnError,
        pendingAttachments,
        queuedMessages,
        ...(isPaginated ? { hasMoreMessages, totalMessageCount } : {})
      };
    },
    relocateLegacyDocuments(moves) {
      const relocate = db.transaction(() => {
        for (const move of moves) {
          const zone = move.to.split("/")[0] === "tasks" ? "tasks" : "notes";
          const doc = db
            .prepare("SELECT id FROM documents WHERE relative_path = ?")
            .get(move.from) as { id: string } | undefined;
          if (doc) {
            db.prepare("UPDATE documents SET zone = ?, relative_path = ? WHERE id = ?").run(
              zone,
              move.to,
              doc.id
            );
            db.prepare(
              "UPDATE documents_fts SET zone = ?, relative_path = ? WHERE document_id = ?"
            ).run(zone, move.to, doc.id);
          }
        }
        if (moves.length === 0) {
          return;
        }
        const byFrom = new Map(moves.map((move) => [move.from, move.to]));
        const rows = db
          .prepare(
            "SELECT id, attached_resources_json FROM sessions WHERE attached_resources_json LIKE '%originals%'"
          )
          .all() as Array<{ id: string; attached_resources_json: string }>;
        for (const row of rows) {
          const resources = parseAttachedResourcesJson(row.attached_resources_json);
          let changed = false;
          const next = resources.map((resource) => {
            const moved = resource.zone === "uploaded_documents" ? byFrom.get(resource.path) : undefined;
            if (moved) {
              changed = true;
              return { ...resource, path: moved };
            }
            return resource;
          });
          if (changed) {
            db.prepare("UPDATE sessions SET attached_resources_json = ? WHERE id = ?").run(
              JSON.stringify(next),
              row.id
            );
          }
        }
      });
      relocate();
    },
    upsertPushSubscription(input: UpsertPushSubscriptionInput): PushSubscriptionRecord {
      upsertPushSubscriptionStmt.run({
        id: randomUUID(),
        endpoint: input.endpoint,
        p256dh: input.p256dh,
        auth: input.auth,
        device_label: input.deviceLabel,
        kinds_json: JSON.stringify(input.kinds),
        created_at: new Date().toISOString()
      });
      const row = getPushSubscriptionByEndpointStmt.get(input.endpoint) as PushSubscriptionRow;
      return mapPushSubscriptionRow(row).record;
    },
    listPushSubscriptions(): StoredPushSubscription[] {
      return (listPushSubscriptionsStmt.all() as PushSubscriptionRow[]).map(mapPushSubscriptionRow);
    },
    deletePushSubscription(id: string): boolean {
      return deletePushSubscriptionStmt.run(id).changes > 0;
    },
    markPushSubscriptionSuccess(id: string, at: string): void {
      markPushSuccessStmt.run(at, id);
    },
    sumTurnUsageSince(providerId: string, sinceIso: string) {
      const row = db
        .prepare(
          "SELECT COALESCE(SUM(total_tokens), 0) AS total, COUNT(*) AS turns FROM turn_usage WHERE provider_id = ? AND created_at >= ?"
        )
        .get(providerId, sinceIso) as { total: number; turns: number };
      return { totalTokens: row.total, turns: row.turns };
    },
    upsertTaskFromFile(taskPath: string, fields: TaskFields): TaskRecord {
      const now = new Date().toISOString();
      db.prepare(`
        INSERT INTO tasks (id, path, title, agent, model, repo, branch, context_json, labels_json, verify, autonomy, auto_brief, created_at, updated_at)
        VALUES (@id, @path, @title, @agent, @model, @repo, @branch, @context, @labels, @verify, @autonomy, @autoBrief, @now, @now)
        ON CONFLICT(path) DO UPDATE SET
          title = excluded.title, agent = excluded.agent, model = excluded.model, repo = excluded.repo,
          branch = excluded.branch, context_json = excluded.context_json, labels_json = excluded.labels_json,
          verify = excluded.verify, autonomy = excluded.autonomy, auto_brief = excluded.auto_brief, updated_at = excluded.updated_at
      `).run({
        id: randomUUID(),
        path: taskPath,
        title: fields.title || taskPath.split("/").pop() || "Task",
        agent: fields.agent,
        model: fields.model,
        repo: fields.repo,
        branch: fields.branch,
        context: JSON.stringify(fields.context),
        labels: JSON.stringify(fields.labels),
        verify: fields.verify,
        autonomy: fields.autonomy,
        autoBrief: fields.autoBrief ? 1 : 0,
        now
      });
      return mapTaskRow(db.prepare("SELECT * FROM tasks WHERE path = ?").get(taskPath) as TaskRow);
    },
    getTask(id: string): TaskRecord | null {
      const row = db.prepare("SELECT * FROM tasks WHERE id = ?").get(id) as TaskRow | undefined;
      return row ? mapTaskRow(row) : null;
    },
    getTaskByPath(taskPath: string): TaskRecord | null {
      const row = db.prepare("SELECT * FROM tasks WHERE path = ?").get(taskPath) as TaskRow | undefined;
      return row ? mapTaskRow(row) : null;
    },
    listTasks(): TaskRecord[] {
      return (db.prepare("SELECT * FROM tasks ORDER BY created_at DESC").all() as TaskRow[]).map(mapTaskRow);
    },
    setTaskAutoRun(id: string, autoRun: boolean): TaskRecord | null {
      const result = db
        .prepare("UPDATE tasks SET auto_run = ?, updated_at = ? WHERE id = ?")
        .run(autoRun ? 1 : 0, new Date().toISOString(), id);
      return result.changes > 0 ? fetchTask(id) : null;
    },
    setTaskArchived(id: string, archived: boolean): TaskRecord | null {
      const tx = db.transaction(() => {
        const current = fetchTask(id);
        if (!current) {
          return null;
        }
        const now = new Date().toISOString();
        const nextArchivedAt = archived ? (current.archivedAt ?? now) : null;
        db.prepare("UPDATE tasks SET archived_at = ?, updated_at = ? WHERE id = ?").run(
          nextArchivedAt,
          now,
          id
        );
        db.prepare("UPDATE documents SET archived_at = ?, updated_at = ? WHERE relative_path = ?").run(
          nextArchivedAt,
          now,
          current.path
        );
        return fetchTask(id);
      });
      return tx();
    },
    updateTaskState(id: string, patch: TaskStatePatch): TaskRecord | null {
      const current = fetchTask(id);
      if (!current) {
        return null;
      }
      db.prepare(`
        UPDATE tasks SET state = ?, attempts = ?, next_attempt_at = ?, last_error = ?, updated_at = ? WHERE id = ?
      `).run(
        patch.state ?? current.state,
        patch.attempts ?? current.attempts,
        patch.nextAttemptAt !== undefined ? patch.nextAttemptAt : current.nextAttemptAt,
        patch.lastError !== undefined ? patch.lastError : current.lastError,
        new Date().toISOString(),
        id
      );
      return fetchTask(id);
    },
    startTaskRun(input) {
      const run = {
        id: randomUUID(),
        task_id: input.taskId,
        session_id: input.sessionId,
        attempt: input.attempt,
        state: "running",
        started_at: new Date().toISOString()
      };
      db.prepare(
        "INSERT INTO task_runs (id, task_id, session_id, attempt, state, started_at) VALUES (@id, @task_id, @session_id, @attempt, @state, @started_at)"
      ).run(run);
      return {
        id: run.id,
        taskId: run.task_id,
        sessionId: run.session_id,
        attempt: run.attempt,
        state: "running",
        startedAt: run.started_at,
        endedAt: null,
        error: null,
        summary: null
      };
    },
    finishTaskRun(id, patch) {
      db.prepare(
        "UPDATE task_runs SET state = ?, ended_at = ?, error = ?, summary = ?, session_id = COALESCE(?, session_id) WHERE id = ?"
      ).run(
        patch.state,
        patch.state === "running" ? null : new Date().toISOString(),
        patch.error ?? null,
        patch.summary ?? null,
        patch.sessionId ?? null,
        id
      );
    },
    listTaskRuns(taskId) {
      const rows = db
        .prepare("SELECT * FROM task_runs WHERE task_id = ? ORDER BY started_at DESC")
        .all(taskId) as Array<{
        id: string;
        task_id: string;
        session_id: string | null;
        attempt: number;
        state: string;
        started_at: string;
        ended_at: string | null;
        error: string | null;
        summary: string | null;
      }>;
      return rows.map((row) => ({
        id: row.id,
        taskId: row.task_id,
        sessionId: row.session_id,
        attempt: row.attempt,
        state: (TASK_STATES as readonly string[]).includes(row.state) ? (row.state as TaskState) : "failed",
        startedAt: row.started_at,
        endedAt: row.ended_at,
        error: row.error,
        summary: row.summary
      }));
    },
    createVerificationJob(input) {
      const id = randomUUID();
      db.prepare(
        "INSERT INTO verification_jobs (id, session_id, task_id, repo_name, kind, state, created_at) VALUES (?, ?, ?, ?, ?, 'queued', ?)"
      ).run(id, input.sessionId, input.taskId, input.repoName, input.kind, new Date().toISOString());
      return fetchVerificationJob(id)!;
    },
    updateVerificationJob(id, patch) {
      const current = fetchVerificationJob(id);
      if (!current) {
        return null;
      }
      db.prepare(
        "UPDATE verification_jobs SET state = ?, commit_sha = ?, steps_json = ?, error = ?, drive_status = ?, drive_folder_url = ?, drive_error = ?, started_at = ?, ended_at = ? WHERE id = ?"
      ).run(
        patch.state ?? current.state,
        patch.commitSha !== undefined ? patch.commitSha : current.commitSha,
        JSON.stringify(patch.steps ?? current.steps),
        patch.error !== undefined ? patch.error : current.error,
        patch.driveStatus !== undefined ? patch.driveStatus : current.driveStatus,
        patch.driveFolderUrl !== undefined ? patch.driveFolderUrl : current.driveFolderUrl,
        patch.driveError !== undefined ? patch.driveError : current.driveError,
        patch.startedAt !== undefined ? patch.startedAt : current.startedAt,
        patch.endedAt !== undefined ? patch.endedAt : current.endedAt,
        id
      );
      return fetchVerificationJob(id);
    },
    getVerificationJob(id) {
      return fetchVerificationJob(id);
    },
    listVerificationJobs(filter) {
      const clauses: string[] = [];
      const params: Array<string | number> = [];
      if (filter.sessionId) {
        clauses.push("session_id = ?");
        params.push(filter.sessionId);
      }
      if (filter.taskId) {
        clauses.push("task_id = ?");
        params.push(filter.taskId);
      }
      if (filter.repoName) {
        clauses.push("repo_name = ?");
        params.push(filter.repoName);
      }
      if (filter.states && filter.states.length > 0) {
        clauses.push(`state IN (${filter.states.map(() => "?").join(", ")})`);
        params.push(...filter.states);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const limitClause =
        filter.limit !== undefined
          ? (() => {
              params.push(Math.min(200, Math.max(1, Math.trunc(filter.limit))));
              return " LIMIT ?";
            })()
          : "";
      const rows = db
        .prepare(`SELECT id FROM verification_jobs ${where} ORDER BY created_at DESC${limitClause}`)
        .all(...params) as Array<{ id: string }>;
      return rows.map((row) => fetchVerificationJob(row.id)!).filter(Boolean);
    },
    addVerificationMedia(input) {
      const id = randomUUID();
      const createdAt = new Date().toISOString();
      db.prepare(
        "INSERT INTO verification_media (id, job_id, session_id, task_id, commit_sha, kind, filename, local_path, size_bytes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
      ).run(id, input.jobId, input.sessionId, input.taskId, input.commitSha, input.kind, input.filename, input.localPath, input.sizeBytes, createdAt);
      return {
        id,
        jobId: input.jobId,
        kind: input.kind,
        filename: input.filename,
        sizeBytes: input.sizeBytes,
        url: `/api/verification/media/${id}`,
        driveUrl: null,
        createdAt
      };
    },
    getVerificationMedia(id) {
      const row = db.prepare("SELECT * FROM verification_media WHERE id = ?").get(id) as VerificationMediaRow | undefined;
      return row ? { ...mapVerificationMediaRow(row), localPath: row.local_path, driveFileId: row.drive_file_id } : null;
    },
    listVerificationMediaForPrune(driveCutoffIso, localOnlyCutoffIso) {
      return db
        .prepare(
          `SELECT id, local_path AS localPath
           FROM verification_media
           WHERE (drive_file_id IS NOT NULL AND created_at < ?)
              OR (drive_file_id IS NULL AND created_at < ?)`
        )
        .all(driveCutoffIso, localOnlyCutoffIso) as Array<{ id: string; localPath: string }>;
    },
    setVerificationMediaDrive(id, driveFileId, driveUrl) {
      db.prepare("UPDATE verification_media SET drive_file_id = ?, drive_url = ? WHERE id = ?").run(driveFileId, driveUrl, id);
    },
    deleteTask(id: string): boolean {
      return db.prepare("DELETE FROM tasks WHERE id = ?").run(id).changes > 0;
    },
    addPendingTurn(input: { sessionId: string; kind: PendingTurnKind; messageId?: string | null }): boolean {
      const result = addPendingTurnStmt.run(input.sessionId, input.kind, input.messageId ?? null, new Date().toISOString());
      return result.changes > 0;
    },
    hasPendingTurn(sessionId: string): boolean {
      return Boolean(hasPendingTurnStmt.get(sessionId));
    },
    setBackgroundWait(sessionId: string): void {
      setBackgroundWaitStmt.run(sessionId, new Date().toISOString());
    },
    clearBackgroundWait(sessionId: string): void {
      clearBackgroundWaitStmt.run(sessionId);
    },
    listBackgroundWaits(): Array<{ sessionId: string; startedAt: string }> {
      return (listBackgroundWaitsStmt.all() as Array<{ session_id: string; started_at: string }>).map(
        (row) => ({ sessionId: row.session_id, startedAt: row.started_at })
      );
    },
    listOpenTurns(sinceIso: string): string[] {
      const rows = listOpenTurnsStmt.all(sinceIso) as Array<{ session_id: string; type: string; payload_json: string }>;
      return rows
        .filter((row) => {
          if (row.type !== "session_reverted") return true;
          // A retry starts a turn; a plain revert doesn't.
          try {
            return (JSON.parse(row.payload_json) as { reason?: string }).reason === "retry";
          } catch {
            return false;
          }
        })
        .map((row) => row.session_id);
    },
    listSentAttachments(sinceIso) {
      const rows = db
        .prepare(
          `SELECT DISTINCT session_id, stored_name FROM message_attachments
           WHERE message_id IS NOT NULL ${sinceIso ? "AND created_at > ?" : ""}
           ORDER BY session_id, stored_name`
        )
        .all(...(sinceIso ? [sinceIso] : [])) as Array<{ session_id: string; stored_name: string }>;
      return rows.map((row) => ({ sessionId: row.session_id, storedName: row.stored_name }));
    },
    listPendingTurns(): PendingTurnRecord[] {
      const rows = listPendingTurnsStmt.all() as Array<{
        session_id: string;
        kind: PendingTurnKind;
        message_id: string | null;
        created_at: string;
      }>;
      return rows.map((row) => ({
        sessionId: row.session_id,
        kind: row.kind,
        messageId: row.message_id,
        createdAt: row.created_at
      }));
    },
    deletePendingTurn(sessionId: string): void {
      deletePendingTurnStmt.run(sessionId);
    },
    getRelaySetting(key: string): string | null {
      const row = getRelaySettingStmt.get(key) as { value: string } | undefined;
      return row?.value ?? null;
    },
    setRelaySetting(key: string, value: string): void {
      setRelaySettingStmt.run(key, value);
    },
    deleteSession(sessionId: string): boolean {
      return deleteSessionTx(sessionId);
    },
    addMessage(input: AddMessageInput): ChatMessage {
      return addMessageTx(input);
    },
    saveBenchmarkRun(run) {
      db.transaction(() => {
        upsertBenchmarkStmt.run(run.id, run.startedAt, JSON.stringify(run));
        pruneBenchmarksStmt.run(MAX_BENCHMARK_RUNS);
      })();
    },
    listBenchmarkRuns(limit) {
      const rows = listBenchmarksStmt.all(Math.max(1, Math.min(limit, MAX_BENCHMARK_RUNS))) as { run_json: string }[];
      return rows.map((row) => JSON.parse(row.run_json) as BenchmarkRun);
    },
    getBenchmarkRun(id) {
      const row = getBenchmarkStmt.get(id) as { run_json: string } | undefined;
      return row ? (JSON.parse(row.run_json) as BenchmarkRun) : null;
    },
    addQueuedMessage(input) {
      const ids = Array.from(new Set(input.attachmentIds));
      if (ids.length > MAX_IMAGES_PER_MESSAGE) {
        throw new Error(
          `A single message cannot include more than ${MAX_IMAGES_PER_MESSAGE} image attachments`
        );
      }
      const alreadyQueued = queuedAttachmentIds(input.sessionId);
      for (const id of ids) {
        const att = getAttachmentStmt.get(id, input.sessionId) as MessageAttachmentRow | undefined;
        if (!att) {
          throw new Error(`Attachment "${id}" was not found for this session`);
        }
        if (att.message_id !== null || alreadyQueued.has(id)) {
          throw new Error(`Attachment "${id}" is already attached to a message`);
        }
      }
      const id = randomUUID();
      insertQueuedStmt.run(id, input.sessionId, input.content, JSON.stringify(ids), new Date().toISOString());
      return hydrateQueued(getQueuedStmt.get(id, input.sessionId) as QueuedMessageRow);
    },
    listQueuedMessages(sessionId) {
      return (listQueuedStmt.all(sessionId) as QueuedMessageRow[]).map(hydrateQueued);
    },
    removeQueuedMessage(sessionId, queuedId) {
      const row = getQueuedStmt.get(queuedId, sessionId) as QueuedMessageRow | undefined;
      if (!row) {
        return null;
      }
      const item = hydrateQueued(row);
      deleteQueuedStmt.run(queuedId, sessionId);
      return item;
    },
    promoteQueuedMessage(sessionId, queuedId) {
      return db.transaction((): ChatMessage | null => {
        const row = getQueuedStmt.get(queuedId, sessionId) as QueuedMessageRow | undefined;
        if (!row) {
          return null;
        }
        const item = hydrateQueued(row);
        deleteQueuedStmt.run(queuedId, sessionId);
        return addMessageTx({
          sessionId,
          role: "user",
          content: item.content,
          ...(item.attachments.length > 0 ? { attachmentIds: item.attachments.map((a) => a.id) } : {})
        });
      })();
    },
    createPendingAttachment(input: CreatePendingAttachmentInput): MessageAttachmentRecord {
      const id = input.id ?? randomUUID();
      const createdAt = input.createdAt ?? new Date().toISOString();
      insertAttachmentStmt.run(
        id,
        input.sessionId,
        input.filename,
        input.storedName,
        input.mimeType,
        input.sizeBytes,
        input.sha256,
        createdAt
      );
      const saved = getAttachmentStmt.get(id, input.sessionId) as MessageAttachmentRow;
      return mapAttachmentRow(saved).record;
    },
    getAttachment(sessionId: string, attachmentId: string): StoredMessageAttachment | null {
      const row = getAttachmentStmt.get(attachmentId, sessionId) as
        | MessageAttachmentRow
        | undefined;
      return row ? mapAttachmentRow(row) : null;
    },
    listPendingAttachments(sessionId: string): MessageAttachmentRecord[] {
      const rows = listPendingAttachmentsStmt.all(sessionId) as MessageAttachmentRow[];
      const queuedIds = queuedAttachmentIds(sessionId);
      return rows.map((row) => mapAttachmentRow(row).record).filter((r) => !queuedIds.has(r.id));
    },
    findAttachmentBySha256(sessionId: string, sha256: string): StoredMessageAttachment | null {
      const row = findAttachmentBySha256Stmt.get(sessionId, sha256) as
        | MessageAttachmentRow
        | undefined;
      return row ? mapAttachmentRow(row) : null;
    },
    countStoredNameReferences(sessionId: string, storedName: string): number {
      const row = countStoredNameRefsStmt.get(sessionId, storedName) as
        | { count: number }
        | undefined;
      return row?.count ?? 0;
    },
    deletePendingAttachment(sessionId: string, attachmentId: string): DeletePendingAttachmentOutcome {
      return deletePendingAttachmentTx(sessionId, attachmentId);
    },
    listMessageAttachments(sessionId: string, messageId: string): StoredMessageAttachment[] {
      const rows = listAttachmentsByMessageStmt.all(
        sessionId,
        messageId
      ) as MessageAttachmentRow[];
      return rows.map(mapAttachmentRow);
    },
    prepareMessageRetry(sessionId: string, userMessageId: string): PrepareRetryOutcome {
      return prepareMessageRetryTx(sessionId, userMessageId);
    },
    revertToMessage(sessionId: string, userMessageId: string): RevertMessageOutcome {
      return revertToMessageTx(sessionId, userMessageId);
    },
    upsertNotification(input: UpsertNotificationInput): NotificationRecord | null {
      if (!sessionExistsStmt.get(input.sessionId)) {
        return null;
      }
      const id = input.id ?? randomUUID();
      const createdAt = input.createdAt ?? new Date().toISOString();
      const status: NotificationStatus = input.status ?? "unread";
      const metadataJson = JSON.stringify(
        input.turnSummary ? { turnSummary: input.turnSummary } : {}
      );
      let row: NotificationJoinRow | undefined;
      if (input.approvalId) {
        upsertApprovalNotificationStmt.run(
          id,
          input.sessionId,
          input.kind,
          input.approvalId,
          input.title,
          input.body,
          metadataJson,
          status,
          createdAt
        );
        row = getNotificationByApprovalIdStmt.get(input.approvalId) as
          | NotificationJoinRow
          | undefined;
      } else if (input.questionId) {
        upsertQuestionNotificationStmt.run(
          id,
          input.sessionId,
          input.kind,
          input.questionId,
          input.title,
          input.body,
          metadataJson,
          status,
          createdAt
        );
        row = getNotificationByQuestionIdStmt.get(input.questionId) as
          | NotificationJoinRow
          | undefined;
      } else {
        insertNotificationStmt.run(
          id,
          input.sessionId,
          input.kind,
          null,
          null,
          input.title,
          input.body,
          metadataJson,
          status,
          createdAt
        );
        row = getNotificationByIdStmt.get(id) as NotificationJoinRow | undefined;
      }
      pruneResolvedNotificationsStmt.run();
      return row ? mapNotificationRow(row) : null;
    },
    resolveApprovalNotification(approvalId: string, resolvedAt?: string): NotificationRecord | null {
      const ts = resolvedAt ?? new Date().toISOString();
      resolveApprovalNotificationStmt.run(ts, ts, approvalId);
      const row = getNotificationByApprovalIdStmt.get(approvalId) as
        | NotificationJoinRow
        | undefined;
      return row ? mapNotificationRow(row) : null;
    },
    resolveQuestionNotification(questionId: string, resolvedAt?: string): NotificationRecord | null {
      const ts = resolvedAt ?? new Date().toISOString();
      resolveQuestionNotificationStmt.run(ts, ts, questionId);
      const row = getNotificationByQuestionIdStmt.get(questionId) as
        | NotificationJoinRow
        | undefined;
      return row ? mapNotificationRow(row) : null;
    },
    resolveSessionPendingNotifications(
      sessionId: string,
      resolvedAt?: string
    ): NotificationRecord[] {
      const ids = (
        listPendingSessionNotificationIdsStmt.all(sessionId) as Array<{ id: string }>
      ).map((r) => r.id);
      if (ids.length === 0) {
        return [];
      }
      const ts = resolvedAt ?? new Date().toISOString();
      resolveSessionPendingNotificationsStmt.run(ts, ts, sessionId);
      const updated: NotificationRecord[] = [];
      for (const id of ids) {
        const row = getNotificationByIdStmt.get(id) as NotificationJoinRow | undefined;
        if (row) {
          updated.push(mapNotificationRow(row));
        }
      }
      return updated;
    },
    markNotificationRead(notificationId: string): NotificationRecord | null {
      const ts = new Date().toISOString();
      const info = markNotificationReadStmt.run(ts, notificationId);
      if (info.changes === 0) {
        const existing = getNotificationByIdStmt.get(notificationId) as
          | NotificationJoinRow
          | undefined;
        return existing ? mapNotificationRow(existing) : null;
      }
      const row = getNotificationByIdStmt.get(notificationId) as NotificationJoinRow | undefined;
      return row ? mapNotificationRow(row) : null;
    },
    markAllNotificationsRead(): number {
      const info = markAllNotificationsReadStmt.run(new Date().toISOString());
      return info.changes;
    },
    dismissNotification(notificationId: string): "not_found" | "pending_conflict" | "dismissed" {
      const existing = getNotificationByIdStmt.get(notificationId) as
        | NotificationJoinRow
        | undefined;
      if (!existing) {
        return "not_found";
      }
      if (
        (existing.kind === "approval_required" && existing.appr_status === "pending") ||
        (existing.kind === "question_required" && existing.q_status === "pending")
      ) {
        return "pending_conflict";
      }
      deleteNotificationByIdStmt.run(notificationId);
      return "dismissed";
    },
    clearResolvedNotifications(): number {
      const info = clearResolvedNotificationsStmt.run();
      return info.changes;
    },
    listNotifications(options: { limit?: number } = {}): ListNotificationsResponse {
      const limit = Math.max(1, Math.min(200, options.limit ?? 60));
      const rows = listNotificationsStmt.all(limit) as NotificationJoinRow[];
      const unreadRow = countUnreadNotificationsStmt.get() as { count: number } | undefined;
      const pendingRow = countPendingApprovalNotificationsStmt.get() as
        | { count: number }
        | undefined;
      return {
        notifications: rows.map(mapNotificationRow),
        unreadCount: unreadRow?.count ?? 0,
        pendingApprovalCount: pendingRow?.count ?? 0
      };
    },
    appendEvent<T extends SessionEventType>(input: AppendEventInput<T>): SessionEvent<T> {
      const now = new Date().toISOString();
      const info = insertEventStmt.run(
        input.sessionId,
        input.type,
        JSON.stringify(input.payload),
        now
      );
      return {
        id: Number(info.lastInsertRowid),
        sessionId: input.sessionId,
        type: input.type,
        payload: input.payload,
        createdAt: now
      } as SessionEvent<T>;
    },
    listEventsAfter(sessionId: string, afterEventId = 0): SessionEvent[] {
      const rows = listEventsAfterStmt.all(sessionId, afterEventId) as EventRow[];
      return rows.map(mapEventRow);
    },
    sessionExists(sessionId: string): boolean {
      return Boolean(sessionExistsStmt.get(sessionId));
    },
    createApproval(input: CreateApprovalInput): ApprovalRecord {
      const id = input.id ?? randomUUID();
      const now = new Date().toISOString();
      insertApprovalStmt.run(
        id,
        input.sessionId,
        input.toolName,
        input.tier,
        input.title,
        JSON.stringify(input.detail),
        now
      );
      return {
        id,
        sessionId: input.sessionId,
        toolName: input.toolName,
        tier: input.tier,
        title: input.title,
        detail: input.detail,
        status: "pending",
        decision: null,
        createdAt: now,
        resolvedAt: null
      };
    },
    resolveApproval(
      sessionId: string,
      approvalId: string,
      decision: ApprovalDecision
    ): ResolveApprovalOutcome {
      return resolveApprovalTx(sessionId, approvalId, decision);
    },
    listPendingApprovals(sessionId: string): ApprovalRecord[] {
      return (listPendingApprovalsStmt.all(sessionId) as ApprovalRow[]).map(mapApprovalRow);
    },
    listSessionApprovals(sessionId: string, limit = 20): ApprovalRecord[] {
      const clamped = Math.min(100, Math.max(1, Math.trunc(limit)));
      return (listSessionApprovalsStmt.all(sessionId, clamped) as ApprovalRow[]).map(mapApprovalRow);
    },
    expirePendingApprovals(sessionId: string): ApprovalRecord[] {
      return expirePendingApprovalsTx(sessionId);
    },
    recordBrokerAudit(input: RecordBrokerAuditInput): BrokerAuditRecord {
      const id = randomUUID();
      const createdAt = new Date().toISOString();
      const detail = input.detail ?? {};
      insertBrokerAuditStmt.run(
        id,
        input.sessionId,
        input.repoName,
        input.action,
        input.scope,
        input.outcome,
        JSON.stringify(detail),
        createdAt
      );
      return {
        id,
        sessionId: input.sessionId,
        repoName: input.repoName,
        action: input.action,
        scope: input.scope,
        outcome: input.outcome,
        detail,
        createdAt
      };
    },
    listBrokerAudit(options?: { sessionId?: string; limit?: number }): BrokerAuditRecord[] {
      const limit = Math.min(500, Math.max(1, Math.trunc(options?.limit ?? 50)));
      const rows = (
        options?.sessionId
          ? listBrokerAuditBySessionStmt.all(options.sessionId, limit)
          : listBrokerAuditStmt.all(limit)
      ) as Array<{
        id: string;
        session_id: string;
        repo_name: string | null;
        action: string;
        scope: string;
        outcome: string;
        detail_json: string;
        created_at: string;
      }>;
      return rows.map((row) => ({
        id: row.id,
        sessionId: row.session_id,
        repoName: row.repo_name,
        action: row.action,
        scope: row.scope,
        outcome: row.outcome,
        detail: JSON.parse(row.detail_json) as Record<string, unknown>,
        createdAt: row.created_at
      }));
    },
    pruneBrokerAuditBefore(isoTimestamp: string): number {
      return pruneBrokerAuditStmt.run(isoTimestamp).changes;
    },
    isToolApprovedForSession(sessionId: string, toolName: string): boolean {
      const row = getApprovedToolStmt.get(sessionId, toolName) as { present: number } | undefined;
      return Boolean(row);
    },
    approveToolForSession(sessionId: string, toolName: string): void {
      upsertApprovedToolStmt.run(sessionId, toolName, new Date().toISOString());
    },
    hasEgressHostGrant(repoName: string, host: string): boolean {
      return Boolean(getEgressGrantStmt.get(repoName, host));
    },
    listEgressHostGrants(): EgressHostGrant[] {
      return (
        listEgressGrantsStmt.all() as Array<{ repo_name: string; host: string; granted_at: string }>
      ).map((row) => ({ repoName: row.repo_name, host: row.host, grantedAt: row.granted_at }));
    },
    deleteEgressHostGrant(repoName: string, host: string): boolean {
      return deleteEgressGrantStmt.run(repoName, host).changes > 0;
    },
    hasBrokerGrant(repoName: string, scope: BrokerGrantScope): boolean {
      return Boolean(getBrokerGrantStmt.get(repoName, scope));
    },
    listBrokerGrants(): BrokerGrant[] {
      return (
        listBrokerGrantsStmt.all() as Array<{
          repo_name: string;
          scope: BrokerGrantScope;
          granted_at: string;
        }>
      ).map((row) => ({ repoName: row.repo_name, scope: row.scope, grantedAt: row.granted_at }));
    },
    deleteBrokerGrant(repoName: string, scope: BrokerGrantScope): boolean {
      return deleteBrokerGrantStmt.run(repoName, scope).changes > 0;
    },
    getRepoSandboxApproval(repoName: string, kind: RepoSandboxKind): { hash: string; content: string } | null {
      return (
        (db
          .prepare(`SELECT hash, content FROM repo_sandbox_approvals WHERE repo_name = ? AND kind = ?`)
          .get(repoName, kind) as { hash: string; content: string } | undefined) ?? null
      );
    },
    setRepoSandboxApproval(repoName: string, kind: RepoSandboxKind, hash: string, content: string): void {
      db.prepare(
        `INSERT INTO repo_sandbox_approvals (repo_name, kind, hash, content, approved_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(repo_name, kind) DO UPDATE SET hash = excluded.hash, content = excluded.content,
           approved_at = excluded.approved_at`
      ).run(repoName, kind, hash, content, new Date().toISOString());
    },
    createQuestion(input: CreateQuestionInput): QuestionRecord {
      const id = input.id ?? randomUUID();
      const now = new Date().toISOString();
      const allowFreeText = input.allowFreeText ?? true;
      insertQuestionStmt.run(
        id,
        input.sessionId,
        input.prompt,
        JSON.stringify(input.options),
        allowFreeText ? 1 : 0,
        now
      );
      return {
        id,
        sessionId: input.sessionId,
        prompt: input.prompt,
        options: input.options,
        allowFreeText,
        status: "pending",
        answer: null,
        createdAt: now,
        resolvedAt: null
      };
    },
    getQuestion(sessionId: string, questionId: string): QuestionRecord | null {
      const row = getQuestionStmt.get(questionId, sessionId) as QuestionRow | undefined;
      return row ? mapQuestionRow(row) : null;
    },
    answerQuestion(
      sessionId: string,
      questionId: string,
      answer: QuestionAnswer
    ): AnswerQuestionOutcome {
      return answerQuestionTx(sessionId, questionId, answer);
    },
    listPendingQuestions(sessionId: string): QuestionRecord[] {
      return (listPendingQuestionsStmt.all(sessionId) as QuestionRow[]).map(mapQuestionRow);
    },
    expirePendingQuestions(sessionId: string): QuestionRecord[] {
      return expirePendingQuestionsTx(sessionId);
    },
    upsertDocument(input: UpsertDocumentInput): DocumentRecord {
      return upsertDocumentTx(input);
    },
    getDocumentById(id: string): StoredDocumentWithText | null {
      const row = getDocumentByIdStmt.get(id) as DocumentRow | undefined;
      return row
        ? { document: mapDocumentRow(row), extractedText: row.extracted_text }
        : null;
    },
    getDocumentByRelativePath(relativePath: string): StoredDocumentWithText | null {
      const row = getDocumentByPathStmt.get(relativePath) as DocumentRow | undefined;
      return row
        ? { document: mapDocumentRow(row), extractedText: row.extracted_text }
        : null;
    },
    listDocuments(
      options: { zone?: DocumentZone; archived?: DocumentArchiveFilter; limit?: number } = {}
    ): DocumentSearchItem[] {
      const limit = options.limit ?? 100;
      const archived = options.archived ?? "active";
      const clauses: string[] = [];
      const params: Array<string | number> = [];
      if (options.zone) {
        clauses.push("d.zone = ?");
        params.push(options.zone);
      }
      if (archived === "active") {
        clauses.push("d.archived_at IS NULL");
      } else if (archived === "archived") {
        clauses.push("d.archived_at IS NOT NULL");
      }
      const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      params.push(limit);
      const rows = db
        .prepare(
          `SELECT ${DOCUMENT_WITH_TASK_SELECT}
           FROM documents d
           LEFT JOIN tasks t ON t.path = d.relative_path
           ${whereSql}
           ORDER BY d.updated_at DESC, d.rowid DESC
           LIMIT ?`
        )
        .all(...params) as DocumentWithTaskRow[];
      return rows.map((row) => ({
        ...mapDocumentRow(row),
        snippet: buildDocumentSnippet(row.extracted_text),
        rank: null,
        task: mapDocumentTaskSummary(row),
        ...(isBrainNotePath(row.relative_path)
          ? {
              isBrainNote: true,
              brainKind: row.brain_kind ?? "til",
              brainStatus: row.brain_status ?? "active"
            }
          : {})
      }));
    },
    searchDocuments(
      query: string,
      options: { zone?: DocumentZone; archived?: DocumentArchiveFilter; limit?: number } = {}
    ): DocumentSearchItem[] {
      const limit = options.limit ?? 100;
      const safeQuery = buildSafeFtsQuery(query);
      if (!safeQuery) {
        return this.listDocuments(options);
      }
      const archived = options.archived ?? "active";
      const clauses: string[] = ["documents_fts MATCH ?"];
      const params: Array<string | number> = [safeQuery];
      if (options.zone) {
        clauses.push("d.zone = ?");
        params.push(options.zone);
      }
      if (archived === "active") {
        clauses.push("d.archived_at IS NULL");
      } else if (archived === "archived") {
        clauses.push("d.archived_at IS NOT NULL");
      }
      params.push(limit);
      const rows = db
        .prepare(
          `SELECT ${DOCUMENT_WITH_TASK_SELECT},
                  snippet(documents_fts, 4, '', '', '…', 24) AS snippet,
                  bm25(documents_fts, 0.0, 1.0, 2.0, 1.5, 1.0) AS rank
           FROM documents_fts
           JOIN documents d ON d.id = documents_fts.document_id
           LEFT JOIN tasks t ON t.path = d.relative_path
           WHERE ${clauses.join(" AND ")}
           ORDER BY rank ASC, d.updated_at DESC
           LIMIT ?`
        )
        .all(...params) as DocumentSearchRow[];
      return rows.map((row) => ({
        ...mapDocumentRow(row),
        snippet: row.snippet ?? null,
        rank: row.rank ?? null,
        task: mapDocumentTaskSummary(row),
        ...(isBrainNotePath(row.relative_path)
          ? {
              isBrainNote: true,
              brainKind: row.brain_kind ?? "til",
              brainStatus: row.brain_status ?? "active"
            }
          : {})
      }));
    },
    setDocumentInBrain(id: string, inBrain: boolean): DocumentRecord | null {
      const existing = getDocumentByIdStmt.get(id) as DocumentRow | undefined;
      if (!existing) {
        return null;
      }
      const next = inBrain ? (existing.in_brain_at ?? new Date().toISOString()) : null;
      db.prepare("UPDATE documents SET in_brain_at = ? WHERE id = ?").run(next, id);
      return mapDocumentRow({ ...existing, in_brain_at: next });
    },
    listBrainDocuments(): DocumentSearchItem[] {
      const rows = db
        .prepare(
          `SELECT ${DOCUMENT_WITH_TASK_SELECT}
           FROM documents d
           LEFT JOIN tasks t ON t.path = d.relative_path
           WHERE d.in_brain_at IS NOT NULL AND d.archived_at IS NULL
           ORDER BY d.in_brain_at DESC`
        )
        .all() as DocumentWithTaskRow[];
      return rows.map((row) => ({
        ...mapDocumentRow(row),
        snippet: buildDocumentSnippet(row.extracted_text),
        rank: null,
        task: mapDocumentTaskSummary(row)
      }));
    },
    setDocumentArchived(id: string, archived: boolean): DocumentRecord | null {
      const tx = db.transaction(() => {
        const existing = getDocumentByIdStmt.get(id) as DocumentRow | undefined;
        if (!existing) {
          return null;
        }
        const now = new Date().toISOString();
        const nextArchivedAt = archived ? (existing.archived_at ?? now) : null;
        db.prepare("UPDATE documents SET archived_at = ?, updated_at = ? WHERE id = ?").run(
          nextArchivedAt,
          now,
          id
        );
        db.prepare("UPDATE tasks SET archived_at = ?, updated_at = ? WHERE path = ?").run(
          nextArchivedAt,
          now,
          existing.relative_path
        );
        const updated = getDocumentByIdStmt.get(id) as DocumentRow;
        return mapDocumentRow(updated);
      });
      return tx();
    },
    deleteDocument(id: string): DocumentRecord | null {
      return deleteDocumentTx(id);
    },
    getTotalDocumentBytes(): number {
      const row = sumDocumentBytesStmt.get() as { total_bytes: number } | undefined;
      return row?.total_bytes ?? 0;
    },
    recordTurnUsage(input: RecordTurnUsageInput): TurnUsageRecord {
      const id = input.id ?? randomUUID();
      const createdAt = new Date().toISOString();
      const sessionRow = getSessionStmt.get(input.sessionId) as SessionRow | undefined;
      const providerId = input.providerId?.trim() || sessionRow?.provider_id || DEFAULT_PROVIDER_ID;
      const modelId = input.modelId ?? sessionRow?.model ?? null;
      const messageId = input.messageId ?? null;

      insertTurnUsageStmt.run(
        id,
        input.sessionId,
        messageId,
        providerId,
        modelId,
        input.inputTokens,
        input.outputTokens,
        input.cachedReadTokens,
        input.cachedWriteTokens,
        input.thoughtTokens,
        input.totalTokens,
        input.contextUsed,
        input.contextSize,
        input.stopReason,
        input.durationMs,
        createdAt
      );

      return {
        id,
        sessionId: input.sessionId,
        messageId,
        providerId,
        modelId,
        inputTokens: input.inputTokens,
        outputTokens: input.outputTokens,
        cachedReadTokens: input.cachedReadTokens,
        cachedWriteTokens: input.cachedWriteTokens,
        thoughtTokens: input.thoughtTokens,
        totalTokens: input.totalTokens,
        contextUsed: input.contextUsed,
        contextSize: input.contextSize,
        stopReason: input.stopReason,
        durationMs: input.durationMs,
        createdAt
      };
    },
    listTurnUsage(sessionId: string): TurnUsageRecord[] {
      return listTurnUsageRows(sessionId);
    },
    getSessionUsageSummary(sessionId: string): GetSessionUsageResponse {
      return buildSessionUsageSummary(sessionId);
    },
    upsertArtifact(input: UpsertArtifactInput): ArtifactRecord {
      return upsertArtifactTx(input);
    },
    listArtifacts(options: ListArtifactsOptions = {}): ArtifactRecord[] {
      const limit = Math.max(1, Math.min(200, options.limit ?? 100));
      const whereClauses: string[] = [];
      const params: Array<string | number> = [];

      if (options.sessionId) {
        whereClauses.push("a.session_id = ?");
        params.push(options.sessionId);
      }
      if (options.kind) {
        whereClauses.push("a.kind = ?");
        params.push(options.kind);
      }

      const rawQuery = options.query?.trim() ?? "";
      const safeFts = rawQuery ? buildSafeFtsQuery(rawQuery) : null;

      if (safeFts) {
        whereClauses.unshift("artifacts_fts MATCH ?");
        params.unshift(safeFts);
        const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(" AND ")}` : "";
        const stmt = db.prepare(`
          SELECT a.id, a.session_id, s.title AS session_title, a.message_id, a.repo_name,
                 a.kind, a.title, a.file_path, a.content, a.source_hash, a.created_at,
           a.location, a.size_bytes, a.mime_type
          FROM artifacts_fts
          JOIN artifacts a ON a.id = artifacts_fts.artifact_id
          LEFT JOIN sessions s ON s.id = a.session_id
          ${whereSql}
          ORDER BY bm25(artifacts_fts, 0.0, 2.0, 1.5, 1.0) ASC, a.created_at DESC, a.rowid DESC
          LIMIT ?
        `);
        const rows = stmt.all(...params, limit) as ArtifactRow[];
        return rows.map(mapArtifactRow);
      }

      if (rawQuery) {
        const likePattern = `%${rawQuery}%`;
        whereClauses.push(
          "(a.title LIKE ? OR COALESCE(a.file_path, '') LIKE ? OR a.content LIKE ?)"
        );
        params.push(likePattern, likePattern, likePattern);
      }

      const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(" AND ")}` : "";
      const stmt = db.prepare(`
        SELECT a.id, a.session_id, s.title AS session_title, a.message_id, a.repo_name,
               a.kind, a.title, a.file_path, a.content, a.source_hash, a.created_at,
           a.location, a.size_bytes, a.mime_type
        FROM artifacts a
        LEFT JOIN sessions s ON s.id = a.session_id
        ${whereSql}
        ORDER BY a.created_at DESC, a.rowid DESC
        LIMIT ?
      `);
      const rows = stmt.all(...params, limit) as ArtifactRow[];
      return rows.map(mapArtifactRow);
    },
    getArtifact(id: string): ArtifactRecord | null {
      const row = getArtifactStmt.get(id) as ArtifactRow | undefined;
      return row ? mapArtifactRow(row) : null;
    },
    hasSessionArtifactSource(sessionId: string, sourceHash: string): boolean {
      return hasSessionArtifactSourceStmt.get(sessionId, sourceHash) !== undefined;
    },
    deleteArtifact(id: string): boolean {
      return deleteArtifactTx(id);
    },
    countSessionArtifacts(sessionId: string): number {
      const row = countSessionArtifactsStmt.get(sessionId) as { count: number } | undefined;
      return row?.count ?? 0;
    },
    recordGitActionAudit(input: RecordGitActionAuditInput): GitActionExportRow {
      const id = randomUUID();
      const createdAt = new Date().toISOString();
      const detailJson = JSON.stringify(input.detail ?? {});
      db.prepare(`
        INSERT INTO git_action_audit (id, session_id, repo_name, action, branch, outcome, url, detail_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        input.sessionId ?? null,
        input.repoName,
        input.action,
        input.branch ?? null,
        input.outcome,
        input.url ?? null,
        detailJson,
        createdAt
      );
      return {
        id,
        sessionId: input.sessionId ?? null,
        repoName: input.repoName,
        action: input.action,
        branch: input.branch ?? null,
        outcome: input.outcome,
        url: input.url ?? null,
        detailJson,
        createdAt
      };
    },
    collectUnexportedHistory(options?: { sessionId?: string; limit?: number }): HistoryExportBatch {
      const limit = Math.min(500, Math.max(1, Math.trunc(options?.limit ?? 200)));
      const sid = options?.sessionId ?? null;
      const turnRows = (
        sid
          ? db
              .prepare(
                `SELECT id, session_id, message_id, provider_id, model_id,
                        input_tokens, output_tokens, cached_read_tokens, cached_write_tokens,
                        thought_tokens, total_tokens, stop_reason, duration_ms, created_at
                 FROM turn_usage
                 WHERE exported_at IS NULL AND session_id = ?
                 ORDER BY created_at ASC LIMIT ?`
              )
              .all(sid, limit)
          : db
              .prepare(
                `SELECT id, session_id, message_id, provider_id, model_id,
                        input_tokens, output_tokens, cached_read_tokens, cached_write_tokens,
                        thought_tokens, total_tokens, stop_reason, duration_ms, created_at
                 FROM turn_usage
                 WHERE exported_at IS NULL
                 ORDER BY created_at ASC LIMIT ?`
              )
              .all(limit)
      ) as Array<{
        id: string;
        session_id: string;
        message_id: string | null;
        provider_id: string;
        model_id: string | null;
        input_tokens: number;
        output_tokens: number;
        cached_read_tokens: number;
        cached_write_tokens: number;
        thought_tokens: number;
        total_tokens: number;
        stop_reason: string | null;
        duration_ms: number;
        created_at: string;
      }>;
      const approvalRows = (
        sid
          ? db
              .prepare(
                `SELECT a.id, a.session_id, s.repo_name, a.tool_name, a.tier, a.title,
                        a.status, a.decision, a.detail_json, a.created_at, a.resolved_at
                 FROM approvals a
                 LEFT JOIN sessions s ON s.id = a.session_id
                 WHERE a.exported_at IS NULL AND a.session_id = ?
                 ORDER BY a.created_at ASC LIMIT ?`
              )
              .all(sid, limit)
          : db
              .prepare(
                `SELECT a.id, a.session_id, s.repo_name, a.tool_name, a.tier, a.title,
                        a.status, a.decision, a.detail_json, a.created_at, a.resolved_at
                 FROM approvals a
                 LEFT JOIN sessions s ON s.id = a.session_id
                 WHERE a.exported_at IS NULL
                 ORDER BY a.created_at ASC LIMIT ?`
              )
              .all(limit)
      ) as Array<{
        id: string;
        session_id: string;
        repo_name: string | null;
        tool_name: string;
        tier: number;
        title: string;
        status: string;
        decision: string | null;
        detail_json: string;
        created_at: string;
        resolved_at: string | null;
      }>;
      const gitRows = (
        sid
          ? db
              .prepare(
                `SELECT id, session_id, repo_name, action, branch, outcome, url, detail_json, created_at
                 FROM git_action_audit
                 WHERE exported_at IS NULL AND session_id = ?
                 ORDER BY created_at ASC LIMIT ?`
              )
              .all(sid, limit)
          : db
              .prepare(
                `SELECT id, session_id, repo_name, action, branch, outcome, url, detail_json, created_at
                 FROM git_action_audit
                 WHERE exported_at IS NULL
                 ORDER BY created_at ASC LIMIT ?`
              )
              .all(limit)
      ) as Array<{
        id: string;
        session_id: string | null;
        repo_name: string;
        action: string;
        branch: string | null;
        outcome: string;
        url: string | null;
        detail_json: string;
        created_at: string;
      }>;
      const brokerRows = (
        sid
          ? db
              .prepare(
                `SELECT id, session_id, repo_name, action, scope, outcome, detail_json, created_at
                 FROM broker_audit
                 WHERE exported_at IS NULL AND session_id = ?
                 ORDER BY created_at ASC LIMIT ?`
              )
              .all(sid, limit)
          : db
              .prepare(
                `SELECT id, session_id, repo_name, action, scope, outcome, detail_json, created_at
                 FROM broker_audit
                 WHERE exported_at IS NULL
                 ORDER BY created_at ASC LIMIT ?`
              )
              .all(limit)
      ) as Array<{
        id: string;
        session_id: string;
        repo_name: string | null;
        action: string;
        scope: string;
        outcome: string;
        detail_json: string;
        created_at: string;
      }>;
      return {
        turnUsage: turnRows.map(
          (r): TurnUsageExportRow => ({
            id: r.id,
            sessionId: r.session_id,
            messageId: r.message_id,
            providerId: r.provider_id || DEFAULT_PROVIDER_ID,
            modelId: r.model_id,
            inputTokens: r.input_tokens,
            outputTokens: r.output_tokens,
            cachedReadTokens: r.cached_read_tokens,
            cachedWriteTokens: r.cached_write_tokens,
            thoughtTokens: r.thought_tokens,
            totalTokens: r.total_tokens,
            stopReason: r.stop_reason,
            durationMs: r.duration_ms,
            createdAt: r.created_at
          })
        ),
        approvals: approvalRows.map(
          (r): ApprovalExportRow => ({
            id: r.id,
            sessionId: r.session_id,
            repoName: r.repo_name,
            toolName: r.tool_name,
            tier: r.tier,
            title: r.title,
            status: r.status,
            decision: r.decision,
            detailJson: r.detail_json,
            createdAt: r.created_at,
            resolvedAt: r.resolved_at
          })
        ),
        gitActions: gitRows.map(
          (r): GitActionExportRow => ({
            id: r.id,
            sessionId: r.session_id,
            repoName: r.repo_name,
            action: r.action,
            branch: r.branch,
            outcome: r.outcome,
            url: r.url,
            detailJson: r.detail_json,
            createdAt: r.created_at
          })
        ),
        brokerAudits: brokerRows.map(
          (r): BrokerAuditExportRow => ({
            id: r.id,
            sessionId: r.session_id,
            repoName: r.repo_name,
            action: r.action,
            scope: r.scope,
            outcome: r.outcome,
            detailJson: r.detail_json,
            createdAt: r.created_at
          })
        )
      };
    },
    markHistoryExported(ids, exportedAt = new Date().toISOString()): void {
      const mark = (table: string, rowIds: readonly string[] | undefined) => {
        if (!rowIds || rowIds.length === 0) return;
        const placeholders = rowIds.map(() => "?").join(", ");
        db.prepare(`UPDATE ${table} SET exported_at = ? WHERE id IN (${placeholders})`).run(
          exportedAt,
          ...rowIds
        );
      };
      const tx = db.transaction(() => {
        mark("turn_usage", ids.turnUsageIds);
        mark("approvals", ids.approvalIds);
        mark("git_action_audit", ids.gitActionIds);
        mark("broker_audit", ids.brokerAuditIds);
      });
      tx();
    },
    countUnexportedHistory(): number {
      const row = db
        .prepare(
          `SELECT
             (SELECT COUNT(*) FROM turn_usage WHERE exported_at IS NULL)
           + (SELECT COUNT(*) FROM approvals WHERE exported_at IS NULL)
           + (SELECT COUNT(*) FROM git_action_audit WHERE exported_at IS NULL)
           + (SELECT COUNT(*) FROM broker_audit WHERE exported_at IS NULL) AS total`
        )
        .get() as { total: number } | undefined;
      return row?.total ?? 0;
    }
  };
}
