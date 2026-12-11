import type { BrainNoteKind, BrainNoteStatus } from "./memory.js";

export type ResourceZone = "repos" | "context" | "uploaded_documents";

export interface AttachedResource {
  zone: ResourceZone;
  path: string;
  kind?: "directory" | "file";
}

export interface ResourceEntry {
  zone: ResourceZone;
  name: string;
  path: string;
  kind: "directory" | "file";
}

export interface ListResourcesResponse {
  zone: ResourceZone;
  currentPath: string;
  entries: ResourceEntry[];
}

export const DEFAULT_PROVIDER_ID = "agy" as const;

export type ProviderTransport = "acp";

export interface ProviderSummary {
  id: string;
  displayName: string;
  transport: ProviderTransport;
  isDefault: boolean;
  supportsSettings: boolean;
  supportsSlashCommands: boolean;
  supportsQuota?: boolean;
}

export interface ListProvidersResponse {
  providers: ProviderSummary[];
  defaultProviderId: string;
}

export interface ProviderMeta {
  tier?: {
    id: string;
    name: string;
    upgradeUri?: string;
  };
  [key: string]: unknown;
}

export interface AcpConfigOptionChoice {
  value: string;
  name: string;
  description?: string;
}

export interface AcpConfigOption {
  id: string;
  name: string;
  category?: string;
  type: string;
  currentValue: string;
  options: AcpConfigOptionChoice[];
}

export interface AcpAvailableCommand {
  name: string;
  description?: string;
}

export interface AcpAgentInfo {
  name: string;
  version: string;
}

export interface AcpAuthMethod {
  id: string;
  name: string;
  description?: string;
}

export interface AcpModeInfo {
  id: string;
  name: string;
  description?: string;
}

export interface AcpModelCatalogEntry {
  modelId: string;
  name: string;
}

export interface ProviderCapabilitiesResponse {
  providerId: string;
  agentInfo: AcpAgentInfo | null;
  agentCapabilities: Record<string, unknown>;
  supportsImagePrompt?: boolean;
  authMethods: AcpAuthMethod[];
  configOptions: AcpConfigOption[];
  modes: AcpModeInfo[];
  currentModeId: string | null;
  /** Full model+effort catalog (e.g. `gemini-4-neon-high`), when the agent advertises `models.availableModels`. */
  availableModels?: AcpModelCatalogEntry[];
  availableCommands: AcpAvailableCommand[];
  providerMeta: ProviderMeta | null;
  fetchedAt: string;
  cached: boolean;
}

export interface ContextUsageSnapshot {
  used: number;
  size: number;
  /** Plan rate-limit status the agent reported with this update (Claude). */
  rateLimit?: AgentRateLimitInfo;
}

/** One plan window as reported live by the agent (Claude's rate_limit_event). */
export interface AgentRateLimitInfo {
  window: "5h" | "weekly" | "custom";
  label: string;
  /** 0–100, when the agent reports it. */
  utilization: number | null;
  resetsAt: string | null;
  status: "allowed" | "allowed_warning" | "rejected" | "unknown";
}

export interface TurnUsageSummary {
  inputTokens: number;
  outputTokens: number;
  cachedReadTokens: number;
  cachedWriteTokens: number;
  thoughtTokens: number;
  totalTokens: number;
  contextUsed: number | null;
  contextSize: number | null;
  stopReason: string | null;
  durationMs: number;
}

export interface TurnUsageRecord extends TurnUsageSummary {
  id: string;
  sessionId: string;
  messageId?: string | null;
  providerId: string;
  modelId: string | null;
  createdAt: string;
}

export interface SessionUsageTotals {
  inputTokens: number;
  outputTokens: number;
  cachedReadTokens: number;
  cachedWriteTokens: number;
  thoughtTokens: number;
  totalTokens: number;
  turnCount: number;
}

export interface SessionUsageContext extends ContextUsageSnapshot {
  percent: number;
}

export interface GetSessionUsageResponse {
  sessionId: string;
  latestContext: SessionUsageContext | null;
  totals: SessionUsageTotals;
  turns: TurnUsageRecord[];
}

export type SessionMode = "plan" | "execute";

export type ReasoningEffort = "low" | "medium" | "high" | "xhigh" | "max";

export const AGY_MODEL_PRESETS = [
  "gemini-4-neon",
  "gemini-4-carbon",
  "gemini-4-argon",
  "gemini-4-hydrogen",
  "gemini-pro-orchestrator-neon",
  "gemini-pro-orchestrator",
  "gemini-pro-orchestrator-argon",
  "gemini-3.8-flash",
  "claude-opus-5-5",
  "claude-sonnet-5-5",
  "gpt-oss-120b-medium"
] as const;

export function isOrchestratorModelId(modelId: string | null | undefined): boolean {
  return typeof modelId === "string" && /^gemini-pro-orchestrator(?:-[a-z0-9-]+)?$/i.test(modelId.trim());
}

export interface SkillSummary {
  name: string;
  description?: string;
}

export type SkillSourceType = "github" | "local";

export interface SkillRecord extends SkillSummary {
  enabled: boolean;
  providers: string[];
  sourceType: SkillSourceType;
  sourceRepo?: string;
  ref?: string;
  commitSha?: string;
  installedAt?: string;
  updatedAt?: string;
}

export interface ExternalSkillRecord {
  name: string;
  description?: string;
  sourceId: string;
  sourceLabel: string;
  alreadyInWorkspace: boolean;
}

export interface ImportExternalSkillRequest {
  sourceId: string;
  skillName: string;
  providers?: string[];
}

export interface ImportExternalSkillResponse {
  skill: SkillRecord;
  recycledCount: number;
}

export interface ListSkillsResponse {
  skills: SkillRecord[];
  skillsRootConfigured?: boolean;
  externalSkills?: ExternalSkillRecord[];
}

export type SkillPreviewStatus = "new" | "update" | "conflict";

export interface SkillPreviewItem {
  name: string;
  description?: string;
  status: SkillPreviewStatus;
  existingSource?: string;
}

export interface PreviewGitHubSkillsRequest {
  repo: string;
  ref?: string;
}

export interface PreviewGitHubSkillsResponse {
  repo: string;
  ref: string | null;
  commitSha: string;
  availableSkills: SkillPreviewItem[];
}

export interface InstallGitHubSkillsRequest {
  repo: string;
  ref?: string;
  skillNames?: string[];
  providers?: string[];
}

export interface InstallGitHubSkillsResponse {
  installed: SkillRecord[];
  commitSha: string;
  recycledCount: number;
}

export interface SyncSkillsRequest {
  repo: string;
  ref?: string;
}

export interface SyncSkillsResponse {
  repo: string;
  updated: SkillRecord[];
  commitSha: string;
  recycledCount: number;
}

export interface UpdateSkillRequest {
  enabled?: boolean;
  providers?: string[];
}

export interface UpdateSkillResponse {
  skill: SkillRecord;
  recycledCount: number;
}

export interface DeleteSkillResponse {
  deleted: true;
  name: string;
  recycledCount: number;
}

export interface RepoSummary {
  name: string;
}

export interface SessionRecord {
  id: string;
  repoName: string | null;
  attachedResources: AttachedResource[];
  providerId: string;
  acpConfig: Record<string, string>;
  mode: SessionMode;
  model: string | null;
  effort: ReasoningEffort | null;
  title: string;
  createdAt: string;
  updatedAt: string;
  /** ISO timestamp when the user pinned the session; null/absent when not pinned. */
  pinnedAt?: string | null;
  /** "auto": created by the task runner for a PRD task. */
  origin?: "manual" | "auto";
  taskId?: string | null;
  /** State of the linked task (auto sessions, in session lists). */
  taskState?: TaskState | null;
  /** Plan 22: what runs without asking in this chat session (task sessions use the task's). */
  autonomy?: SessionAutonomy;
  /** Plan 32: opt-in turn-1 Second Brain memory briefing. */
  autoBrief?: boolean;
  /** Plan 48: `all` for Ask Brain sessions: memory reads across every repository. */
  memoryAccess?: "repo" | "all";
}

/** What deleting a session frees: shown in the delete confirmation. */
export interface SessionFootprint {
  messageCount: number;
  imageCount: number;
  artifactCount: number;
  /** Image bytes on disk plus artifact content bytes. */
  totalBytes: number;
}

export type ChatRole = "user" | "assistant";

export type MessageAttachmentMimeType = "image/png" | "image/jpeg" | "image/webp";

export const MAX_IMAGES_PER_MESSAGE = 20;

export interface MessageAttachmentRecord {
  id: string;
  sessionId: string;
  messageId: string | null;
  filename: string;
  mimeType: MessageAttachmentMimeType;
  sizeBytes: number;
  url: string;
  createdAt: string;
}

export interface ChatMessage {
  id: string;
  sessionId: string;
  role: ChatRole;
  content: string;
  attachments?: MessageAttachmentRecord[];
  createdAt: string;
  /**
   * Set on an assistant reply whose turn didn't finish: what the agent had written when a relay
   * update, the user's Cancel or an error stopped it. Not stored; derived from the turn's events.
   */
  interrupted?: TurnInterruption;
}

/** Why a turn stopped before finishing. */
export type TurnInterruption = "restart" | "cancelled" | "error";

/** Start of the turn_cancelled reason when a relay update paused the turn (plan 20). */
export const RESTART_PAUSE_REASON_PREFIX = "Paused for a relay update";
/**
 * Plan 26: a turn the relay never ended because it crashed (OOM, kill), closed on the next start.
 * It is resumed like a deploy interruption.
 */
export const RELAY_CRASH_REASON = "The relay restarted unexpectedly. It continues automatically.";

export type ApprovalTier = 0 | 1 | 2;
export type ApprovalStatus = "pending" | "approved" | "approved_session" | "denied" | "expired";
/** `approve_repo`: plan 23 host prompts only ("Always for this repo"); stored as `approve`. */
export type ApprovalDecision = "approve" | "approve_session" | "approve_repo" | "deny";

export interface ApprovalRecord {
  id: string;
  sessionId: string;
  toolName: string;
  tier: ApprovalTier;
  title: string;
  detail: Record<string, unknown>;
  status: ApprovalStatus;
  decision: ApprovalDecision | null;
  createdAt: string;
  resolvedAt: string | null;
}

/** Plan 23 B2: a host the user allowed for every session of a repo. */
export interface EgressHostGrant {
  repoName: string;
  host: string;
  grantedAt: string;
}

/** Plan 28 C: relay-wide diagnostics permission granted for every session of a repo. */
export type BrokerGrantScope = "admin_read";

export interface BrokerGrant {
  repoName: string;
  scope: BrokerGrantScope;
  grantedAt: string;
}

export interface ListBrokerGrantsResponse {
  grants: BrokerGrant[];
  envAdminRepos: string[];
}

export type QuestionStatus = "pending" | "answered" | "expired";

export interface QuestionOption {
  id: string;
  label: string;
  description?: string;
}

export interface QuestionAnswer {
  selectedOptionIds?: string[];
  text?: string;
}

export interface QuestionRecord {
  id: string;
  sessionId: string;
  prompt: string;
  options: QuestionOption[];
  allowFreeText: boolean;
  status: QuestionStatus;
  answer: QuestionAnswer | null;
  createdAt: string;
  resolvedAt: string | null;
}

export type PlanStepStatus = "pending" | "in_progress" | "completed";

export interface PlanStepEntry {
  content: string;
  status: PlanStepStatus;
  priority?: "high" | "medium" | "low";
}

export type ToolCallKind = "read" | "edit" | "execute" | "search" | "think" | "subagent" | "other";

export type BackgroundTaskKind = "command" | "subagent" | "workflow" | "schedule" | "other";

export type BackgroundTaskStatus = "running" | "completed" | "failed" | "cancelled";

export interface BackgroundTaskRecord {
  id: string;
  kind: BackgroundTaskKind;
  title: string;
  subtitle?: string;
  status: BackgroundTaskStatus;
  startedAt: string;
  completedAt?: string;
  exitCode?: number;
  detail?: string;
  isDaemon?: boolean;
  parentCallId?: string;
}

/**
 * Live-turn liveness notice. "quiet": the agent has sent nothing since `quietSince` (it may be
 * writing a large file); "active": activity resumed; "near_limit": the turn reaches its total
 * time limit at `limitAt` unless extended.
 */
export type TurnLivenessPayload =
  | { state: "quiet"; quietSince: string }
  | { state: "active" }
  | { state: "near_limit"; limitAt: string };

/** Notification kinds a device can receive as OS push notifications. */
export const PUSH_NOTIFICATION_KINDS = [
  "approval_required",
  "question_required",
  "turn_done",
  "turn_error"
] as const;
export type PushNotificationKind = (typeof PUSH_NOTIFICATION_KINDS)[number];

export interface PushSubscriptionRecord {
  id: string;
  deviceLabel: string;
  kinds: PushNotificationKind[];
  createdAt: string;
  lastSuccessAt: string | null;
}

export interface PushConfigResponse {
  /** VAPID public key (base64url) for PushManager.subscribe. */
  publicKey: string;
  subscriptions: PushSubscriptionRecord[];
}

export interface UpsertPushSubscriptionRequest {
  subscription: { endpoint: string; keys: { p256dh: string; auth: string } };
  deviceLabel: string;
  kinds?: PushNotificationKind[];
}

/** Payload delivered to the service worker (encrypted by Web Push). */
export interface PushNotificationPayload {
  title: string;
  body: string;
  /** Same tag replaces the previous notification for that session and kind. */
  tag: string;
  /** Deep link opened when the notification is tapped. */
  url: string;
  notificationId: string | null;
  sessionId: string | null;
  /** `system`: relay-level alerts such as a backup that keeps failing. */
  kind: PushNotificationKind | "test" | "system";
  approvalId?: string;
  /** Approve / Always approve / Deny, in priority order (the OS may show fewer). */
  actions?: Array<{ action: "approve" | "approve_session" | "deny"; title: string }>;
}

/** Settings → Agents: the default agent for new sessions, per-agent default model/effort, and session autonomy. */
export interface AgentSettingsResponse {
  defaultProviderId: string;
  defaultModels: Record<string, string>;
  defaultEfforts?: Record<string, ReasoningEffort>;
  defaultAutonomy?: SessionAutonomy;
}

export interface UpdateAgentSettingsRequest {
  defaultProviderId?: string;
  /** Model id per agent; "" or null clears it. */
  defaultModels?: Record<string, string | null>;
  /** Reasoning effort per agent; "" or null clears it. */
  defaultEfforts?: Record<string, ReasoningEffort | null | "">;
  /** Default autonomy level applied to newly created manual sessions. */
  defaultAutonomy?: SessionAutonomy;
}

// ---- PRD tasks (Phase 13) ---------------------------------------------------------------

/** Lifecycle of a PRD task. "blocked": waiting on the user (approval, question, plan review). */
export type TaskState =
  | "draft"
  | "queued"
  | "running"
  | "blocked"
  | "retrying"
  | "waiting_quota"
  | "done"
  | "failed"
  | "cancelled";

export const TASK_STATES: readonly TaskState[] = [
  "draft",
  "queued",
  "running",
  "blocked",
  "retrying",
  "waiting_quota",
  "done",
  "failed",
  "cancelled"
];

/** Active or completed tasks cannot be edited directly; duplicate to iterate. */
export const LOCKED_TASK_STATES: readonly TaskState[] = [
  "queued",
  "running",
  "blocked",
  "retrying",
  "waiting_quota",
  "done"
];

export function isTaskLocked(state: TaskState): boolean {
  return (LOCKED_TASK_STATES as readonly string[]).includes(state);
}

export type TaskVerify = "none" | "screenshots" | "video";
/** Approvals in unattended runs: ask (push), auto-approve in-repo edits, or approve everything. */
export type TaskAutonomy = "ask" | "auto_edits" | "full";

/**
 * Plan 22: how much a chat session may do without asking. `auto` runs edits, commands, package
 * installs and commits, but still asks before deleting, rewriting history or pushing.
 */
export type SessionAutonomy = "ask" | "auto" | "full";
export const SESSION_AUTONOMY_LEVELS: readonly SessionAutonomy[] = ["ask", "auto", "full"];

/** Fields kept in the PRD's front matter. */
export interface TaskFields {
  title: string;
  agent: string | null;
  model: string | null;
  repo: string | null;
  branch: string | null;
  context: string[];
  labels: string[];
  verify: TaskVerify;
  autonomy: TaskAutonomy;
  /** Plan 32: opt-in turn-1 Second Brain memory briefing for automated task runs. */
  autoBrief?: boolean;
}

export interface TaskRecord extends TaskFields {
  id: string;
  /** Path under uploaded_documents/, e.g. tasks/landing-page.md */
  path: string;
  autoRun: boolean;
  state: TaskState;
  attempts: number;
  nextAttemptAt: string | null;
  lastError: string | null;
  archivedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ListTasksResponse {
  tasks: TaskRecord[];
}

export interface TaskRunRecord {
  id: string;
  taskId: string;
  sessionId: string | null;
  attempt: number;
  state: TaskState;
  startedAt: string;
  endedAt: string | null;
  error: string | null;
  /** The agent's one-line result summary. */
  summary: string | null;
}

export interface GetTaskResponse {
  task: TaskRecord;
  /** Markdown body without front matter. */
  body: string;
  runs?: TaskRunRecord[];
  /** Verification jobs for this task (newest first), with their media. */
  verifications?: VerificationJobRecord[];
  /** Images pasted into the PRD; sent to the agent with the task's first prompt. */
  images?: TaskImageRef[];
}

export interface TaskImageRef {
  /** Content-hash file name in tasks/_images/, e.g. "3f2a9c0d1e4b5a67.png". */
  name: string;
  url: string;
  sizeBytes?: number;
}

export interface UploadTaskImageResponse {
  image: TaskImageRef;
}

export interface SaveTaskRequest {
  fields: TaskFields;
  body: string;
  /** Pasted image names (TaskImageRef.name), at most MAX_IMAGES_PER_MESSAGE. */
  images?: string[];
}

export interface UpdateTaskRequest {
  autoRun?: boolean;
  archived?: boolean;
}

// ---- Verification jobs (Phase 13) -------------------------------------------------------

export type VerificationKind = "screenshots" | "video";
export type VerificationState = "queued" | "running" | "passed" | "failed" | "error";
export type VerificationDriveStatus = "not_configured" | "uploaded" | "partial" | "failed" | "skipped";

export interface GoogleDriveHealthStatus {
  configured: boolean;
  ok: boolean;
  folderId: string | null;
  folderName: string | null;
  folderUrl: string | null;
  error: string | null;
  checkedAt: string | null;
}

export interface VerificationStep {
  name: string;
  status: "passed" | "failed" | "skipped";
  durationMs: number;
  detail: string;
}

export interface VerificationMediaRecord {
  id: string;
  jobId: string;
  kind: "screenshot" | "video";
  filename: string;
  sizeBytes: number;
  /** Relay URL that serves the file. */
  url: string;
  /** Google Drive link, once uploaded. */
  driveUrl: string | null;
  createdAt: string;
}

export interface VerificationJobRecord {
  id: string;
  sessionId: string;
  taskId: string | null;
  repoName: string;
  kind: VerificationKind;
  state: VerificationState;
  commitSha: string | null;
  steps: VerificationStep[];
  error: string | null;
  driveStatus: VerificationDriveStatus | null;
  driveFolderUrl: string | null;
  driveError: string | null;
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
  media: VerificationMediaRecord[];
}

export interface StartVerificationRequest {
  kind?: VerificationKind;
}

export interface ListVerificationsResponse {
  jobs: VerificationJobRecord[];
}

export interface ExtendTurnResponse {
  /** When the extended turn limit now ends. */
  limitAt: string;
}

export type SessionEventType =
  | "turn_liveness"
  | "user_message"
  | "assistant_delta"
  | "thought_delta"
  | "tool_call"
  | "background_task_update"
  | "plan_update"
  | "approval_required"
  | "approval_resolved"
  | "question_required"
  | "question_answered"
  | "usage_update"
  | "config_option_update"
  | "available_commands_update"
  | "session_info_update"
  | "artifact_saved"
  | "session_reverted"
  | "queue_updated"
  | "turn_done"
  | "turn_error"
  | "turn_cancelled"
  | "agent_session_opened";

export type ArtifactKind = "file" | "mermaid" | "plan" | "output";

export const ARTIFACT_KINDS: readonly ArtifactKind[] = ["file", "mermaid", "plan", "output"];

/** Where an `output` artifact's bytes live: the session outputs folder or the session repo. */
export type ArtifactLocation = "outputs" | "repo";

export interface ArtifactRecord {
  id: string;
  sessionId: string;
  sessionTitle?: string;
  messageId: string | null;
  repoName: string | null;
  kind: ArtifactKind;
  title: string;
  filePath: string | null;
  content: string;
  sourceHash: string;
  createdAt: string;
  /** Plan 34: set on `output` artifacts (files the agent produced; downloadable). */
  location?: ArtifactLocation;
  sizeBytes?: number;
  mimeType?: string;
}

export interface ListArtifactsResponse {
  artifacts: ArtifactRecord[];
}

export interface DeleteArtifactResponse {
  deleted: true;
  id: string;
}

export interface SessionEventPayloadMap {
  user_message: { message: ChatMessage };
  assistant_delta: { delta: string };
  thought_delta: { delta: string };
  tool_call: TurnToolCallRecord;
  background_task_update: { task: BackgroundTaskRecord };
  plan_update: { entries: PlanStepEntry[]; focus?: string };
  approval_required: { approval: ApprovalRecord };
  approval_resolved: { approval: ApprovalRecord };
  question_required: { question: QuestionRecord };
  question_answered: { question: QuestionRecord };
  usage_update: ContextUsageSnapshot;
  config_option_update: {
    configOptions: AcpConfigOption[];
    configValues: Record<string, string>;
  };
  available_commands_update: { availableCommands: AcpAvailableCommand[] };
  session_info_update: { title: string };
  artifact_saved: { artifact: ArtifactRecord };
  session_reverted: {
    removedMessageIds: string[];
    reason: "revert" | "retry";
    retryingMessageId?: string;
  };
  /** The session's whole message queue after any change (add, remove, start). */
  queue_updated: { queue: QueuedMessage[] };
  turn_done: { message: ChatMessage; usage?: TurnUsageRecord };
  /** `message`: what the agent had written before the error, when it wrote anything. */
  turn_error: { error: string; message?: ChatMessage };
  turn_liveness: TurnLivenessPayload;
  /** `message`: what the agent had written before it was stopped, when it wrote anything. */
  turn_cancelled: { reason: string; message?: ChatMessage };
  /**
   * Plan 26: how a cold start opened the agent's conversation. Sent only when it matters: the
   * old conversation was reopened, or one was stored but couldn't be (the agent got a summary).
   */
  agent_session_opened: { how: "resumed" | "loaded" | "new"; providerId: string };
}

export type SessionEvent<T extends SessionEventType = SessionEventType> = {
  [K in T]: {
    id: number;
    sessionId: string;
    type: K;
    payload: SessionEventPayloadMap[K];
    createdAt: string;
  };
}[T];

export interface ListReposResponse {
  repos: RepoSummary[];
}

export interface ListSessionsResponse {
  sessions: SessionRecord[];
}

export interface CreateSessionRequest {
  repoName?: string | null;
  attachedResources?: AttachedResource[];
  providerId?: string;
  mode?: SessionMode;
  model?: string | null;
  effort?: ReasoningEffort | null;
  title?: string;
  autoBrief?: boolean;
  /** Plan 48: `all` starts an Ask Brain session that reads memory across every repository. */
  memoryAccess?: "repo" | "all";
}

export interface CreateSessionResponse {
  session: SessionRecord;
}

export interface UpdateSessionRequest {
  /** User rename (1–120 chars). Locks the title against agent-provided titles. */
  title?: string;
  /** Pin or unpin the session in the session list. */
  pinned?: boolean;
  repoName?: string | null;
  mode?: SessionMode;
  attachedResources?: AttachedResource[];
  model?: string | null;
  effort?: ReasoningEffort | null;
  acpConfig?: Record<string, string>;
  /** Plan 22: what runs without asking. Not activity: doesn't move the session up the list. */
  autonomy?: SessionAutonomy;
  autoBrief?: boolean;
}

export interface UpdateSessionResponse {
  session: SessionRecord;
}

export interface TurnToolCallRecord {
  callId: string;
  title: string;
  status: string;
  detail?: string;
  kind?: ToolCallKind;
  toolName?: string;
  toolSummary?: string;
  subagentRole?: string;
  subagentType?: string;
  isBackground?: boolean;
  exitCode?: number;
  path?: string;
  lineStart?: number;
  lineEnd?: number;
  linesAdded?: number;
  linesRemoved?: number;
}

export interface TurnApprovalReceipt {
  id: string;
  kind: "approval" | "question" | "agent_session";
  label: string;
  decision?: ApprovalDecision;
}

export interface TurnActivityRecord {
  toolCalls: TurnToolCallRecord[];
  thoughtText: string;
  /** Total time spent in finished thinking segments (ms). */
  thoughtDurationMs?: number;
  /** Epoch ms when the current, still-open thinking segment started (live turns only). */
  thoughtSegmentStartedAt?: number;
  receipts: TurnApprovalReceipt[];
  planSteps?: PlanStepEntry[];
  focusText?: string;
  backgroundTasks?: BackgroundTaskRecord[];
}

export interface GetSessionResponse {
  session: SessionRecord;
  messages: ChatMessage[];
  latestEventId?: number;
  activeTurn: boolean;
  pendingApprovals: ApprovalRecord[];
  pendingQuestions: QuestionRecord[];
  latestUsage?: SessionUsageContext | null;
  usageTotals?: SessionUsageTotals;
  recentUsage?: TurnUsageRecord[];
  turnActivities?: Record<string, TurnActivityRecord>;
  activeTurnActivity?: TurnActivityRecord | null;
  /** Reply text the running turn has written so far (for a reload during a turn). */
  activeTurnText?: string;
  lastTurnError?: string | null;
  pendingAttachments?: MessageAttachmentRecord[];
  /** Messages sent while a turn was running; they start one by one when it finishes. */
  queuedMessages?: QueuedMessage[];
  hasMoreMessages?: boolean;
  totalMessageCount?: number;
  /**
   * Plan 21: set only when the session is archived and couldn't be restored yet. Its chat text
   * still shows; tool history and the agent's memory come back once it's restored.
   */
  archived?: { archivedAt: string; error: string };
  artifactCount?: number;
}

export interface RetryMessageResponse {
  status: "accepted";
  userMessage: ChatMessage;
  removedMessageIds: string[];
}

export interface RevertMessageResponse {
  revertedMessageId: string;
  removedMessageIds: string[];
  restoredContent: string;
  restoredAttachments: MessageAttachmentRecord[];
}

/** A message waiting for the running turn to finish (shown in the chat as "Queued"). */
export interface QueuedMessage {
  id: string;
  sessionId: string;
  content: string;
  attachments: MessageAttachmentRecord[];
  createdAt: string;
}

export interface QueueMessageResponse {
  queuedMessage: QueuedMessage;
  queue: QueuedMessage[];
}

/** Removing a queued message hands it back so the client can restore it into the composer. */
export interface RemoveQueuedMessageResponse {
  removed: QueuedMessage;
  queue: QueuedMessage[];
}

export interface SendMessageRequest {
  content: string;
  attachmentIds?: string[];
}

export interface UploadSessionAttachmentResponse {
  attachment: MessageAttachmentRecord;
}

export interface DeleteSessionAttachmentResponse {
  deleted: true;
  id: string;
}

export interface DeleteSessionResponse {
  deleted: true;
  id: string;
}

export interface SendMessageResponse {
  /** "queued": the relay is restarting for an update; the turn starts right after. */
  status: "accepted" | "queued";
  userMessage: ChatMessage;
}

export interface CancelTurnResponse {
  status: "cancelled";
}

export interface ResolveApprovalRequest {
  decision: ApprovalDecision;
}

export interface ResolveApprovalResponse {
  approval: ApprovalRecord;
}

export interface AnswerQuestionRequest {
  selectedOptionIds?: string[];
  text?: string;
}

export interface AnswerQuestionResponse {
  question: QuestionRecord;
}

export interface ChatApiErrorResponse {
  error: string;
  message: string;
  status?: "error";
  userMessage?: ChatMessage;
}

export type GitFileStatusKind =
  | "modified"
  | "added"
  | "deleted"
  | "renamed"
  | "copied"
  | "untracked"
  | "conflicted";

export interface GitFileEntry {
  path: string;
  oldPath?: string;
  indexStatus: string;
  workTreeStatus: string;
  kind: GitFileStatusKind;
  staged: boolean;
  unstaged: boolean;
  untracked: boolean;
  linesAdded?: number;
  linesRemoved?: number;
}

export interface GitRepoStatusResponse {
  repoName: string;
  branch: string | null;
  headCommit: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  clean: boolean;
  files: GitFileEntry[];
  lastFetchedAt?: string | null;
  /** True while any session on this repo has a running turn (stage/revert/commit are refused). */
  repoBusy?: boolean;
  /** With `?sessionId=`: repo-relative paths that session edited. Other sessions' edits aren't theirs to review. */
  sessionPaths?: string[];
}

export interface GitFetchRequest {
  remote?: string;
  force?: boolean;
}

export interface GitFetchResponse {
  repoName: string;
  remote: string;
  fetched: boolean;
  cached: boolean;
  lastFetchedAt: string | null;
  /** The repo has no such remote (a local-only repo): nothing to fetch, not an error. */
  noRemote?: boolean;
  status: GitRepoStatusResponse;
}

export interface GitPullRequest {
  remote?: string;
}

export interface GitPullResponse {
  repoName: string;
  remote: string;
  branch: string;
  updated: boolean;
  output: string;
  status: GitRepoStatusResponse;
}

export type GitDiffLineType = "context" | "add" | "del" | "meta";

export interface GitDiffLine {
  type: GitDiffLineType;
  oldLineNumber: number | null;
  newLineNumber: number | null;
  content: string;
}

export interface GitDiffHunk {
  header: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: GitDiffLine[];
}

export interface GitFileDiffResponse {
  repoName: string;
  path: string;
  kind: GitFileStatusKind | "clean";
  isBinary: boolean;
  truncated: boolean;
  unifiedDiff: string;
  hunks: GitDiffHunk[];
}

export interface GitRevertRequest {
  path: string;
}

export interface GitRevertResponse {
  repoName: string;
  path: string;
  reverted: true;
  status: GitRepoStatusResponse;
}

export interface GitStageRequest {
  paths?: string[];
}

export interface GitStageResponse {
  repoName: string;
  stagedPaths: string[];
  status: GitRepoStatusResponse;
}

export interface GitRevertAllResponse {
  repoName: string;
  revertedCount: number;
  status: GitRepoStatusResponse;
}

/** "tasks": PRDs for agents; "notes": everything else. "originals" is the legacy name of tasks. */
export type DocumentZone = "tasks" | "notes" | "originals";

export type DocumentExtractionStatus = "indexed" | "empty" | "binary" | "failed";

export type DocumentArchiveFilter = "active" | "archived" | "all";

export interface DocumentTaskSummary {
  id: string;
  state: TaskState;
  autoRun: boolean;
  repo: string | null;
  agent: string | null;
  model: string | null;
  labels: string[];
  attempts: number;
  lastError: string | null;
  latestSessionId: string | null;
}

export interface DocumentRecord {
  id: string;
  zone: DocumentZone;
  relativePath: string;
  title: string;
  filename: string;
  mimeType: string;
  extension: string;
  sizeBytes: number;
  sha256: string;
  extractionStatus: DocumentExtractionStatus;
  archivedAt?: string | null;
  /** Plan 48: set when this library note is included in the Brain. */
  inBrainAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DocumentSearchItem extends DocumentRecord {
  snippet: string | null;
  rank: number | null;
  task?: DocumentTaskSummary | null;
  isBrainNote?: boolean;
  brainKind?: BrainNoteKind;
  brainStatus?: BrainNoteStatus;
}

export interface ArchiveDocumentRequest {
  archived: boolean;
}

export interface ArchiveDocumentResponse {
  document: DocumentRecord;
}

export interface DeleteNoteResponse {
  deleted: true;
  relativePath: string;
  totalBytes: number;
}

export interface ListDocumentsResponse {
  documents: DocumentSearchItem[];
  totalBytes: number;
  maxFileBytes: number;
  maxTotalBytes: number;
}

export interface UploadDocumentResponse {
  document: DocumentRecord;
  totalBytes: number;
  maxFileBytes: number;
  maxTotalBytes: number;
  /** Attached images when uploading a .md note or task alongside images. */
  images?: Array<NoteImageRef | TaskImageRef>;
}

export interface GetDocumentContentResponse {
  document: DocumentRecord;
  previewText: string;
  isBinary: boolean;
  truncated: boolean;
}

export interface DeleteDocumentResponse {
  deleted: true;
  id: string;
  totalBytes: number;
}

export interface NoteCommitEntry {
  hash: string;
  shortHash: string;
  message: string;
  author: string;
  date: string;
}

export interface NoteImageRef {
  /** Content-hash file name in notes/_images/, e.g. "3f2a9c0d1e4b5a67.png". */
  name: string;
  url: string;
  sizeBytes?: number;
}

export interface UploadNoteImageResponse {
  image: NoteImageRef;
}

export interface NoteRecordResponse {
  document: DocumentRecord;
  content: string;
  commitHash: string;
  commits: NoteCommitEntry[];
  /** Images attached to this note (stored in notes/_images/). */
  images?: NoteImageRef[];
}

export interface SaveNoteRequest {
  content: string;
  title?: string;
  commitMessage?: string;
  /** Attached image names (NoteImageRef.name), at most MAX_IMAGES_PER_MESSAGE. */
  images?: string[];
}

export interface SaveNoteResponse {
  document: DocumentRecord;
  content: string;
  commitHash: string;
  changed: boolean;
  /** Attached images persisted with the note. */
  images?: NoteImageRef[];
}

export interface NoteHistoryResponse {
  relativePath: string;
  commits: NoteCommitEntry[];
}

export interface NoteDiffResponse {
  relativePath: string;
  fromCommit: string | null;
  toCommit: string | null;
  unifiedDiff: string;
  hunks: GitDiffHunk[];
}

export interface RevertNoteRequest {
  path: string;
  commitHash?: string;
}

export interface RevertNoteResponse {
  document: DocumentRecord;
  content: string;
  commitHash: string;
  commits: NoteCommitEntry[];
  /** Attached images from the reverted snapshot. */
  images?: NoteImageRef[];
}

export interface GitHubBrokerStatusResponse {
  configured: boolean;
  repoName: string;
  branch: string | null;
  remoteUrl: string | null;
  githubRepo: { owner: string; repo: string } | null;
  canCommit: boolean;
  canPush: boolean;
  canCreatePr: boolean;
}

export interface GitCommitRequest {
  message: string;
  confirmTier2: boolean;
}

export interface GitCommitResponse {
  repoName: string;
  branch: string | null;
  commitHash: string;
  shortHash: string;
  message: string;
  status: GitRepoStatusResponse;
}

export interface GitPushRequest {
  remote?: string;
  branch?: string;
  setUpstream?: boolean;
  confirmTier2: boolean;
}

export interface GitPushResponse {
  repoName: string;
  remote: string;
  branch: string;
  output: string;
  status: GitRepoStatusResponse;
}

export interface GitHubPullRequestSummary {
  number: number;
  title: string;
  body: string;
  state: string;
  htmlUrl: string;
  head: string;
  base: string;
  draft: boolean;
}

export interface UpsertPullRequestRequest {
  title: string;
  body?: string;
  base?: string;
  head?: string;
  draft?: boolean;
  confirmTier2: boolean;
}

export interface UpsertPullRequestResponse {
  action: "created" | "updated";
  pullRequest: GitHubPullRequestSummary;
}

export interface CloneRepoRequest {
  url: string;
  repoName?: string;
  branch?: string;
}

export interface CloneRepoResponse {
  repo: RepoSummary;
  remoteUrl: string;
  branch: string | null;
}

export interface InitRepoRequest {
  repoName: string;
  defaultBranch?: string;
  createGitHubRepo?: boolean;
  privateRepo?: boolean;
  description?: string;
  remoteUrl?: string;
  initialCommit?: boolean;
  pushInitial?: boolean;
  confirmTier2?: boolean;
}

export interface InitRepoResponse {
  repo: RepoSummary;
  branch: string;
  remoteUrl: string | null;
  githubRepo: { owner: string; repo: string } | null;
  initialCommitHash: string | null;
  pushed: boolean;
}

export interface ProviderAuthFileStatus {
  name: string;
  exists: boolean;
  sizeBytes?: number;
  modifiedAt?: string | null;
}

export interface ProviderAuthStatus {
  configured: boolean;
  activeAccount?: string | null;
  tier?: {
    id: string;
    name: string;
    upgradeUri?: string;
  } | null;
  credentialFiles: ProviderAuthFileStatus[];
  configDirConfigured: boolean;
  /** "env": signed in from `.env`; "volume": existing login in the credential volume; "none". */
  source?: "env" | "volume" | "none";
  /** `.env` keys this agent understands (shown when it isn't signed in). */
  envKeys?: string[];
  /** `.env` keys currently set and used. */
  usedEnvKeys?: string[];
  /** Problem writing credentials from `.env`, if any (never contains secret values). */
  credentialError?: string | null;
  credentialWarnings?: string[];
}

export interface ProviderProxyStatus {
  proxyUrl: string;
  healthy: boolean;
  latencyMs?: number | null;
  error?: string | null;
}

export interface ProviderImageStatus {
  image: string;
  available: boolean;
  imageId?: string | null;
  createdAt?: string | null;
  error?: string | null;
}

export interface WarmPoolEntryStatus {
  sessionId: string;
  sessionTitle?: string | null;
  providerId: string;
  busy: boolean;
  turnCount: number;
  lastUsedSeq: number;
  createdAt: string;
  lastUsedAt: string;
  idleMs: number;
}

export interface ProviderWarmPoolStatus {
  activeCount: number;
  maxWarmSessions: number;
  warmIdleMs: number;
  entries: WarmPoolEntryStatus[];
}

export interface ProviderStatusResponse {
  providerId: string;
  displayName: string;
  cliVersion: string | null;
  supportsSettings: boolean;
  checkedAt: string;
  auth: ProviderAuthStatus;
  proxy: ProviderProxyStatus;
  image: ProviderImageStatus;
  skillsCount: number;
  warmPool: ProviderWarmPoolStatus;
  capabilitiesCachedAt: string | null;
}

export interface RecyclePoolRequest {
  sessionId?: string;
  all?: boolean;
}

export interface RecyclePoolResponse {
  providerId: string;
  recycledCount: number;
  recycledSessionIds: string[];
  warmPool: ProviderWarmPoolStatus;
}

export type ProviderSettingFieldType = "boolean" | "select" | "string" | "orchestrator";

export interface ProviderSettingOption {
  value: string;
  label: string;
}

export interface OrchestratorSettings {
  planner?: string;
  executor?: string;
}

export type ProviderSettingValue = string | boolean | OrchestratorSettings;

export interface ProviderSettingFieldSchema {
  key: string;
  label: string;
  description: string;
  type: ProviderSettingFieldType;
  defaultValue?: string | boolean;
  options?: ProviderSettingOption[];
}

export interface ProviderSettingsResponse {
  providerId: string;
  supportsSettings: boolean;
  settingsPath: string | null;
  allowedKeys: string[];
  schema: ProviderSettingFieldSchema[];
  settings: Record<string, ProviderSettingValue>;
  recycledCount?: number;
}

export interface UpdateProviderSettingsRequest {
  settings: Record<string, unknown>;
}

export interface ExplorerTreeEntry {
  name: string;
  path: string;
  kind: "directory" | "file";
  sizeBytes?: number;
}

export interface RepoTreeResponse {
  repoName: string;
  path: string;
  entries: ExplorerTreeEntry[];
  truncated: boolean;
}

export interface ExplorerFileResponse {
  zone: ResourceZone;
  repoName?: string;
  path: string;
  content: string;
  language: string;
  sizeBytes: number;
  truncated: boolean;
  isBinary: boolean;
}

export interface SaveRepoFileRequest {
  path: string;
  content: string;
}

export interface SaveRepoFileResponse {
  repoName: string;
  path: string;
  sizeBytes: number;
}

export type TerminalClientMessage =
  | { type: "input"; data: string }
  | { type: "resize"; cols: number; rows: number }
  | { type: "ping" };

export type TerminalServerMessage =
  | { type: "ready"; repoName: string; containerName: string }
  | { type: "output"; data: string }
  | { type: "pong" }
  | { type: "exit"; exitCode: number | null; signal?: number | null }
  | { type: "error"; message: string };

export type NotificationKind =
  | "approval_required"
  | "question_required"
  | "turn_done"
  | "turn_error";

export type NotificationStatus = "unread" | "read" | "dismissed";

export interface NotificationTurnSummary {
  stopReason?: string | null;
  isSoftError?: boolean;
  durationMs?: number;
  preview?: string;
}

export interface NotificationRecord {
  id: string;
  sessionId: string;
  sessionTitle: string;
  repoName: string | null;
  providerId: string;
  kind: NotificationKind;
  title: string;
  body: string;
  status: NotificationStatus;
  createdAt: string;
  readAt: string | null;
  resolvedAt: string | null;
  approval?: ApprovalRecord;
  question?: QuestionRecord;
  turnSummary?: NotificationTurnSummary;
}

export interface ListNotificationsResponse {
  notifications: NotificationRecord[];
  unreadCount: number;
  pendingApprovalCount: number;
}

export type NotificationStreamEventType =
  | "notification_created"
  | "notification_updated"
  | "notifications_bulk_updated";

export type NotificationStreamEvent =
  | {
      type: "notification_created";
      notification: NotificationRecord;
      unreadCount: number;
      pendingApprovalCount: number;
    }
  | {
      type: "notification_updated";
      notification: NotificationRecord;
      unreadCount: number;
      pendingApprovalCount: number;
    }
  | {
      type: "notifications_bulk_updated";
      unreadCount: number;
      pendingApprovalCount: number;
    };

export type ProviderQuotaSupportStatus =
  | "available"
  | "unsupported"
  | "unauthenticated"
  | "error";

export type QuotaWindowKind =
  | "5h"
  | "weekly"
  | "daily"
  | "monthly"
  | "burst"
  | "credits"
  | "custom";

export interface ProviderQuotaBucket {
  id: string;
  label: string;
  window: QuotaWindowKind;
  windowLabel?: string;
  remainingFraction: number | null;
  usedValue?: number | null;
  limitValue?: number | null;
  unit?: string | null;
  resetAt?: string | null;
  description?: string;
  /** Shown instead of a percentage when there is none, e.g. "Within the limit". */
  statusLabel?: string;
}

export interface ProviderQuotaGroup {
  id: string;
  name: string;
  description?: string;
  models: string[];
  buckets: ProviderQuotaBucket[];
}

export interface ProviderQuotaResponse {
  providerId: string;
  displayName: string;
  status: ProviderQuotaSupportStatus;
  tier?: ProviderMeta["tier"] | null;
  summaryNote?: string | null;
  groups: ProviderQuotaGroup[];
  source: "cli_usage" | "api" | "mock" | "none" | "estimate";
  fetchedAt: string;
  cached: boolean;
  error?: string | null;
}

const AGENT_NAMES: Record<string, string> = { agy: "Antigravity", claude: "Claude" };

/** The note shown in a turn when the relay reopened (or couldn't reopen) the agent's conversation. */
export function formatAgentSessionReceipt(payload: SessionEventPayloadMap["agent_session_opened"]): string {
  const name = AGENT_NAMES[payload.providerId] ?? payload.providerId;
  return payload.how === "new"
    ? `Started a new ${name} conversation: the old one couldn't be reopened`
    : `Continued ${name}'s conversation`;
}
