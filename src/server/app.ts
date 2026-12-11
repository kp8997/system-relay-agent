import { randomUUID } from "node:crypto";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { serve, type ServerType } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono, type Context } from "hono";
import { streamSSE } from "hono/streaming";
import type {
  AcpConfigOption,
  AnswerQuestionRequest,
  AnswerQuestionResponse,
  ApprovalDecision,
  ApprovalRecord,
  ArchiveDocumentRequest,
  ArchiveDocumentResponse,
  ArtifactKind,
  AttachedResource,
  CancelTurnResponse,
  ChatApiErrorResponse,
  ChatMessage,
  CreateSessionRequest,
  CreateSessionResponse,
  DeleteArtifactResponse,
  DeleteDocumentResponse,
  DeleteSessionAttachmentResponse,
  DeleteSessionResponse,
  DeleteSkillResponse,
  DocumentArchiveFilter,
  DocumentZone,
  GetDocumentContentResponse,
  GitCommitRequest,
  GoogleDriveHealthStatus,
  GitFetchRequest,
  GitPullRequest,
  GitPushRequest,
  GitRevertRequest,
  GitStageRequest,
  ImportExternalSkillRequest,
  ImportExternalSkillResponse,
  InstallGitHubSkillsRequest,
  ListArtifactsResponse,
  ListBrokerGrantsResponse,
  ListDocumentsResponse,
  ListNotificationsResponse,
  ListProvidersResponse,
  ListReposResponse,
  ListSessionsResponse,
  ListSkillsResponse,
  NotificationStreamEvent,
  PreviewGitHubSkillsRequest,
  QuestionAnswer,
  QuestionOption,
  ReasoningEffort,
  ResolveApprovalRequest,
  ResolveApprovalResponse,
  RetryMessageResponse,
  RevertMessageResponse,
  RevertNoteRequest,
  SaveNoteRequest,
  SaveRepoFileRequest,
  QueueMessageResponse,
  QueuedMessage,
  RemoveQueuedMessageResponse,
  SendMessageRequest,
  SendMessageResponse,
  SessionEvent,
  SessionEventPayloadMap,
  SessionEventType,
  SessionMode,
  SessionRecord,
  SyncSkillsRequest,
  UpdateSessionRequest,
  UpdateSessionResponse,
  SessionFootprint,
  ExtendTurnResponse,
  AgentSettingsResponse,
  UpdateAgentSettingsRequest,
  GetTaskResponse,
  ListTasksResponse,
  SaveTaskRequest,
  ListVerificationsResponse,
  StartVerificationRequest,
  VerificationJobRecord,
  VerificationKind,
  TaskAutonomy,
  TaskFields,
  TaskRecord,
  UpdateTaskRequest,
  PushConfigResponse,
  PushNotificationKind,
  UpsertPushSubscriptionRequest,
  UpdateSkillRequest,
  UpdateSkillResponse,
  UploadSessionAttachmentResponse,
  NoteImageRef,
  UploadNoteImageResponse,
  TaskImageRef,
  UploadTaskImageResponse,
  CloneRepoRequest,
  InitRepoRequest,
  UpsertPullRequestRequest
} from "../shared/chat.js";
import {
  ARTIFACT_KINDS,
  isOrchestratorModelId,
  isTaskLocked,
  PUSH_NOTIFICATION_KINDS,
  RESTART_PAUSE_REASON_PREFIX,
  RELAY_CRASH_REASON,
  SESSION_AUTONOMY_LEVELS,
  type SessionAutonomy,
  type TurnInterruption
} from "../shared/chat.js";
import type { HealthResponse } from "../shared/health.js";
import {
  buildOutputArtifactCandidates,
  contentDispositionHeader,
  ensureSessionOutputsDir,
  findChangedOutputs,
  findChangedRepoDeliverables,
  guessMimeType,
  isInlineSafeMimeType,
  removeSessionOutputsDir,
  resolveOutputArtifactFile,
  SessionOutputsError,
  sessionOutputsDirFor
} from "./sessionOutputs.js";
import type { BrainNoteStatus, MemoryItemStatus, MemorySearchResponse } from "../shared/memory.js";
import {
  generateBrainNoteId,
  serializeBrainNote,
  slugifyBrainTitle
} from "./brainNotes.js";
import {
  AcpConfigError,
  createFakeAcpRuntime,
  findConfigOptionByRole,
  TURN_EXTENSION_MS,
  TurnCancelledError,
  type AgentRuntime,
  type AutonomousTurnAttach,
  type AutonomousTurnHandler,
  type AutonomousTurnHandlers,
  type PermissionRequestOutcome,
  type RunTurnResult,
  type TurnControls
} from "./acpRuntime.js";
import { createTailscaleAuthMiddleware, type AuthVariables } from "./auth.js";
import {
  DEFAULT_CONTEXT_ROOT,
  DEFAULT_DOC_MAX_FILE_BYTES,
  DEFAULT_DOC_MAX_TOTAL_BYTES,
  DEFAULT_UPLOADED_DOCS_ROOT,
  loadSandboxConfig,
  type ServerConfig,
  type StorageConfig,
  DEFAULT_AGENT_SESSION_RETENTION_DAYS,
  DEFAULT_STORAGE_BACKUP_HOUR
} from "./config.js";
import type { RelayDatabase, RepoSandboxKind } from "./db.js";
import {
  createDockerSocketGet,
  createServerMetricsCollector,
  type DiskTarget,
  type ServerMetricsCollector
} from "./serverMetrics.js";
import { createBenchmarkRunner, createDefaultProbes, type BenchmarkRunner } from "./benchmark.js";
import type { BenchmarkListResponse, BenchmarkStartResponse } from "../shared/benchmark.js";
import { createFsObjectStore, type ObjectStore } from "./storage/objectStore.js";
import { createOciObjectStore } from "./storage/ociObjectStore.js";
import { createStorageService, DEFAULT_STORAGE_MAX_BYTES } from "./storage/storageService.js";
import {
  createDatabaseBackupHandler,
  createAttachmentBackupHandler,
  createAttachmentSweepHandler,
  attachmentKey,
  createDockerPacker,
  createPruneHandler,
  createRestoreTestHandler,
  createVolumeBackupHandler,
  createWorkspaceBackupHandler,
  DEFAULT_PART_MAX_BYTES,
  removeOrphanedHelpers,
  removeStaleWorkDirs,
  skillsBackupSelection,
  type Packer
} from "./storage/backupJobs.js";
import { createConversationBackupHandler } from "./storage/conversationBackups.js";
import {
  createArchiveSessionHandler,
  createDockerAgentFilesArchiver,
  createRestoreSessionHandler,
  type AgentFilesArchiver
} from "./storage/sessionArchive.js";
import type { StorageBackupNowResponse, StorageStatusResponse } from "../shared/storage.js";
import {
  buildDocumentPreview,
  deleteOriginalDocument,
  migrateOriginalsFolder,
  DocumentLibraryError,
  parseMultipartBuffer,
  resolveStoredDocumentHostPath,
  uploadOriginalDocument
} from "./documents.js";
import { createSessionEventBus, type SessionEventBus } from "./eventBus.js";
import { createNotificationHub } from "./notificationHub.js";
import { autoApproves, isNewDependencyCommand, NEW_DEPENDENCY_GRANT } from "./autonomy.js";
import {
  createEgressGate,
  createProxyIdentity,
  HOST_PROMPT_TIMEOUT_MS,
  hostGrantKey,
  startEgressSocketServer,
  type EgressGate,
  type HostDecision
} from "./egressGate.js";
import {
  createDockerSocketLogReader,
  type DockerLogReader
} from "./dockerLogs.js";
import { collectSecretValues, createSecretRedactor } from "./redactor.js";
import {
  BROKER_ACTIONS_SESSION_GRANT,
  BROKER_ADMIN_SESSION_GRANT,
  BROKER_PROMPT_TIMEOUT_MS,
  BrokerRequestError,
  createBrokerIdentity,
  createRelayBroker,
  DEFAULT_SANDBOX_BROKER_VOLUME,
  startBrokerSocketServer,
  type BrokerPromptDecision,
  type RelayBroker
} from "./relayBroker.js";
import {
  createDockerImageOps,
  createRepoImageService,
  type DockerImageOps,
  type RepoImageService
} from "./repoImage.js";
import {
  createRepoServicesManager,
  createServiceDockerOps,
  type RepoServicesManager,
  type ServiceDockerOps
} from "./repoServices.js";
import { createBackgroundTaskTracker } from "./backgroundTaskTracker.js";
import {
  createDockerAgentStorageRunner,
  deleteAgentSessions,
  sweepOrphanAgentSessions,
  type AgentStorageRunner
} from "./agentStorage.js";
import { extractMarkdownPathsFromToolText, extractTurnArtifacts } from "./artifacts.js";
import {
  classifyPermissionRequest,
  type PermissionClassification,
  parseMutatingRelayCtlAction,
  type SessionPathScope
} from "./pathGuard.js";
import {
  listRepoTree,
  readRepoFile,
  readWorkspaceResourceFile,
  RepoExplorerError,
  writeRepoFile
} from "./repoExplorer.js";
import { createRepoTerminalManager, type TerminalSpawner } from "./repoTerminal.js";
import { discoverRepos, RepoPathError, resolveRepoPath } from "./repos.js";
import { excludeAgentWorktrees } from "./gitExclude.js";
import { countOtherActiveSessionsOnRepo, sharedCheckoutNote } from "./sharedCheckout.js";
import {
  getGitFileDiff,
  getGitStatus,
  GitInspectorError,
  revertAllGitFiles,
  revertGitFile,
  stageGitFiles
} from "./gitInspector.js";
import {
  cloneGitHubRepo,
  commitRepoChanges,
  fetchRepoRemote,
  getGitHubBrokerStatus,
  getRepoLastFetchedAt,
  GitHubBrokerError,
  initGitHubRepo,
  pullRepoFastForward,
  pushRepoBranch,
  upsertGitHubPullRequest,
  type GitHubBrokerOptions,
  type GitHubFetchTransport
} from "./githubBroker.js";
import {
  buildNoteImageRef,
  computeProposedNoteDiff,
  deleteLivingNote,
  getLivingNote,
  getNoteDiff,
  getNoteHistory,
  MAX_NOTE_IMAGES,
  NOTE_IMAGE_NAME,
  NoteError,
  parseNoteFrontMatterImages,
  resolveNoteImage,
  revertLivingNote,
  saveLivingNote,
  saveNoteImage,
  type ProposedNoteDiffPreview
} from "./notes.js";
import {
  listWorkspaceResources,
  ResourcePathError,
  validateAttachedResources,
  isValidResourceZone,
  type ResolvedAttachedResource,
  type WorkspaceRoots
} from "./resources.js";
import { createDefaultProviderRegistry, type ProviderRegistry } from "./providers/index.js";
import {
  createProviderControl,
  ProviderControlError,
  type ProviderControl
} from "./providerControl.js";
import { createDockerAcpRuntime } from "./sandboxLauncher.js";
import { createPushNotifier, type PushSendFn } from "./pushNotifier.js";
import { createCredentialSeeder } from "./credentialSeeder.js";
import { buildPrdTemplate, MAX_TASK_IMAGES, PRD_TEMPLATE_BODY, TASK_IMAGE_NAME } from "./prdTasks.js";
import { installBuiltinSkills } from "./builtinSkills.js";
import {
  createDriveClient,
  loadDriveConfig,
  verificationMediaMimeType
} from "./googleDrive.js";
import {
  DEFAULT_SPEECH_LANGUAGE,
  isSpeechLanguage,
  SPEECH_MAX_WAV_BYTES,
  type SpeechStatusResponse,
  type TranscribeResponse
} from "../shared/speech.js";
import { createSpeechService, SpeechError, type SpeechService } from "./speech.js";
import {
  buildVerificationNudgePrompt,
  buildVerificationTurnPrompt,
  collectVerificationOutput,
  CONTAINER_VERIFY_DIR,
  excludeVerifyOutput,
  formatVerificationMessage,
  hasVerificationOutput,
  pruneVerificationMedia,
  repoVerifyOutput,
  sessionVerifyOutput,
  uploadVerificationJobToDrive,
  type VerifyOutputLocation
} from "./verification.js";
import {
  buildBlockedToolContinuePrompt,
  MAX_BLOCKED_TOOL_CONTINUES,
  stoppedAfterBlock,
  type BlockedToolCall
} from "./blockedToolContinue.js";
import { AdbClient } from "./adb/client.js";
import { lexicalCosineSimilarity } from "./adb/dedup.js";
import {
  MemoryHistoryStore,
  NoopHistoryStore,
  OracleHistoryStore,
  type HistoryStore
} from "./adb/historyStore.js";
import {
  indexArtifactIntoMemory,
  indexDocumentIntoMemory,
  indexSessionIntoMemory,
  indexVerificationIntoMemory,
  reindexAllIntoMemory,
  searchLocalFallback,
  type IndexerContext
} from "./adb/indexer.js";
import { buildMemoryBrief } from "./memoryBrief.js";
import {
  MemoryMemoryIndex,
  NoopMemoryIndex,
  OracleMemoryIndex,
  type MemoryIndex,
  type MemorySearchQuery
} from "./adb/memoryIndex.js";
import {
  listBrainNotesFromDisk,
  loadBrainNoteRecord,
  registerAdbRoutes
} from "./adb/routes.js";
import { loadAdbConfig } from "./config.js";
import {
  createTaskRunner,
  DEFAULT_TASK_MAX_CONCURRENT,
  type StartedTaskTurn,
  type TaskRunner,
  type TurnOutcome
} from "./taskRunner.js";
import {
  createTaskFile,
  deleteTaskFile,
  readTask,
  registerTaskFile,
  saveTaskFile,
  syncTasksFromFolder,
  resolveTaskImage,
  saveTaskImage
} from "./taskLibrary.js";
import {
  createSessionAttachmentStore,
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_RAW_UPLOAD_BYTES,
  SessionAttachmentError,
  type TurnImagePayload
} from "./sessionAttachments.js";
import {
  discoverExternalSkills,
  importExternalSkill,
  previewLocalSkillSave,
  saveLocalSkill,
  installSkillsFromGitHub,
  listAllSkills,
  previewSkillsFromGitHub,
  removeSkill,
  SkillsManagerError,
  syncSkillsFromSource,
  updateSkillSettings,
  type GitCloneImpl
} from "./skillsManager.js";

export interface RelayAppDependencies {
  config: ServerConfig;
  db: RelayDatabase;
  runtime?: AgentRuntime;
  providerRegistry?: ProviderRegistry;
  providerControl?: ProviderControl;
  eventBus?: SessionEventBus;
  githubTransport?: GitHubFetchTransport;
  skillsGitCloneImpl?: GitCloneImpl;
  terminalSpawner?: TerminalSpawner;
  terminalIdleMs?: number;
  /** Web Push sender override (tests). */
  pushSend?: PushSendFn;
  /** Git HEAD lookup override for verification collector (tests). */
  verificationGitHead?: (repoHostPath: string) => Promise<string | null>;
  /** fetch override for Google Drive (tests). */
  driveFetch?: typeof fetch;
  /** Retry backoff overrides for Google Drive (tests). */
  driveRetryDelaysMs?: readonly number[];
  /** Host/container metrics for the Monitor tab (tests inject a fake). */
  serverMetrics?: ServerMetricsCollector;
  /** Plan 36: Monitor benchmark runner (tests inject one with fake probes). */
  benchmarkRunner?: BenchmarkRunner;
  /** Runs agent-volume file work (plan 20); defaults to a helper container in docker-acp mode. */
  agentStorageRunner?: AgentStorageRunner | null;
  /** Plan 21: backup/archive store override (tests); null = storage off. */
  objectStore?: ObjectStore | null;
  /** Plan 26: packs backups in a helper container (tests); null = no volume backups, folders in-process. */
  backupPacker?: Packer | null;
  /** Plan 21 PR C: moves an agent session's files to/from an archive (tests); null = events only. */
  agentFilesArchiver?: AgentFilesArchiver | null;
  /** Plan 23 C: docker image operations for repo images (tests); default in docker-acp mode. */
  repoImageDocker?: DockerImageOps | null;
  /** Plan 23 D: docker operations for repo services (tests); default in docker-acp mode. */
  repoServicesDocker?: ServiceDockerOps | null;
  /** Plan 28 C: allowlisted container log reader override (tests). */
  brokerLogReader?: DockerLogReader | null;
  /** Plan 32: Oracle ADB client, memory index, and history store overrides (tests). */
  adbClient?: AdbClient | null;
  memoryIndex?: MemoryIndex | null;
  historyStore?: HistoryStore | null;
  /** Plan 46: speech-to-text override (tests). */
  speechService?: SpeechService;
}

/** Plan 23 C: each app's repo image service, read by its runtime's launcher at spawn time. */
const repoImageServices = new WeakMap<ServerConfig, RepoImageService>();
/** Plan 23 D: each app's services manager, read by its launcher for the sandbox's extra network. */
const repoServicesManagers = new WeakMap<ServerConfig, RepoServicesManager>();

export interface RunningRelayServer {
  server: ServerType;
  port: number;
  /**
   * Graceful shutdown, step 1: start no new turns, give running ones up to `timeoutMs` to
   * finish, then interrupt the rest and record them to continue after the restart.
   */
  drain(timeoutMs: number): Promise<DrainResult>;
  close(): Promise<void>;
}

export interface DrainResult {
  /** Turns that finished on their own during the drain. */
  finished: number;
  /** Turns interrupted at the timeout; they continue after the restart. */
  interrupted: number;
}

/** Sent into a chat session whose turn a relay update interrupted (plan 20). */
export const CHAT_RESUME_PROMPT =
  "The relay restarted while you were working (an update was deployed). Continue from where you stopped.";
const RESTART_PAUSE_REASON = `${RESTART_PAUSE_REASON_PREFIX}. It continues automatically after the restart.`;
/**
 * Plans 50–51: sent after a restart (a deploy or a crash) into a chat session whose turn had ended
 * while its agent was still waiting on background work (a CI or deploy watch). The restart stopped
 * that work, so without this the agent's "I'll confirm when it's done" never arrives.
 */
export const CHAT_BACKGROUND_RESUME_PROMPT =
  "The relay restarted (an update was deployed, or it crashed) while you were still waiting on background work after your last reply, for example a CI run or a deploy watch. The restart stopped that work. Check its result now (for example with `gh run list`, `gh run view` or `gh pr checks`; if it is still running, wait for it in this turn) and tell the user how it went, including anything you said you would confirm.";
/** Background waits older than this at boot are dropped instead of woken (plan 51). */
const BACKGROUND_WAIT_RESUME_WINDOW_MS = 6 * 60 * 60_000;
/** How often background_waits is re-synced from the warm pool (plan 51). */
const BACKGROUND_WAIT_SYNC_MS = 15_000;
/** Sent into a chat session whose turn a relay crash cut off (plan 26). */
export const CHAT_CRASH_RESUME_PROMPT =
  "The relay restarted unexpectedly while you were working. Continue from where you stopped.";
/** Only turns cut off this recently are resumed after a crash; older ones are just closed. */
const CRASH_RESUME_WINDOW_MS = 60 * 60_000;

interface ActiveTurnState {
  abortController: AbortController;
  done: Promise<void>;
  /** The repository this turn works in (sessions on the same repo share its checkout). */
  repoName: string | null;
}

interface PendingApprovalWaiter {
  sessionId: string;
  resolve: (decision: ApprovalDecision) => void;
  reject: (error: Error) => void;
}

interface PendingQuestionWaiter {
  sessionId: string;
  resolve: (answer: QuestionAnswer) => void;
  reject: (error: Error) => void;
}

const SSE_HEARTBEAT_INTERVAL_MS = 15_000;
/** Plan 35: most messages that can wait behind a running turn. */
const MAX_QUEUED_MESSAGES = 20;
const MAX_SESSION_TITLE_LENGTH = 120;
const STALE_EMPTY_SESSION_MS = 10 * 60_000;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function buildPermissionOutcome(
  params: Record<string, unknown> | undefined,
  decision: ApprovalDecision
): PermissionRequestOutcome {
  const rawOptions = Array.isArray(params?.options) ? params.options : [];
  const options = rawOptions
    .filter(isPlainRecord)
    .map((entry) => ({
      optionId:
        typeof entry.optionId === "string"
          ? entry.optionId
          : typeof entry.id === "string"
            ? entry.id
            : "",
      kind: typeof entry.kind === "string" ? entry.kind.toLowerCase() : ""
    }))
    .filter((entry) => entry.optionId.length > 0);

  if (decision === "deny") {
    const rejectOpt =
      options.find((opt) => opt.kind === "reject_once" || opt.kind === "reject_always") ??
      options.find((opt) => /reject|deny|cancel/i.test(opt.optionId));
    if (rejectOpt) {
      return { outcome: { outcome: "selected", optionId: rejectOpt.optionId } };
    }
    return { outcome: { outcome: "cancelled" } };
  }

  if (decision === "approve_session") {
    const alwaysOpt =
      options.find((opt) => opt.kind === "allow_always") ??
      options.find((opt) => /always|session/i.test(opt.optionId)) ??
      options.find((opt) => opt.kind === "allow_once" || opt.kind === "allow") ??
      options.find((opt) => !/reject|deny/i.test(opt.kind || opt.optionId));
    return {
      outcome: {
        outcome: "selected",
        optionId: alwaysOpt?.optionId ?? "allow_always"
      }
    };
  }

  const onceOpt =
    options.find((opt) => opt.kind === "allow_once" || opt.kind === "allow") ??
    options.find((opt) => /once|allow|approve/i.test(opt.optionId) && !/always/i.test(opt.optionId)) ??
    options.find((opt) => !/reject|deny/i.test(opt.kind || opt.optionId));
  return {
    outcome: {
      outcome: "selected",
      optionId: onceOpt?.optionId ?? "allow_once"
    }
  };
}

function formatApprovalTitle(
  params: Record<string, unknown> | undefined,
  toolName: string,
  targetPaths: readonly string[],
  command?: string
): string {
  const toolCall = isPlainRecord(params?.toolCall) ? params.toolCall : params;
  if (typeof toolCall?.title === "string" && toolCall.title.trim().length > 0) {
    return toolCall.title.trim();
  }
  if (command) {
    return `${toolName}: ${command}`;
  }
  if (targetPaths.length > 0) {
    return `${toolName}: ${targetPaths[0]}`;
  }
  return toolName;
}

/** Turn raw "not signed in" errors into the `.env` keys to add (no SSH login needed). */
function explainSignInError(message: string, providerId: string): string {
  if (!/authentication required|not logged in|unauthenticated|invalid (bearer token|api key|x-api-key)|\b401\b/i.test(message)) {
    return message;
  }
  const keys =
    providerId === "claude"
      ? "CLAUDE_CODE_OAUTH_TOKEN (subscription) or ANTHROPIC_API_KEY"
      : providerId === "agy"
        ? "AGY_OAUTH_TOKEN_B64"
        : null;
  if (!keys) {
    return message;
  }
  return `${providerId === "claude" ? "Claude" : "Antigravity"} isn't signed in. Add ${keys} to the relay's .env and restart. (${message.split("\n")[0]?.slice(0, 160)})`;
}

function parseQuestionRequestParams(params: Record<string, unknown> | undefined): {
  prompt: string;
  options: QuestionOption[];
  allowFreeText: boolean;
} {
  const promptCandidate =
    typeof params?.prompt === "string" && params.prompt.trim().length > 0
      ? params.prompt.trim()
      : typeof params?.message === "string" && params.message.trim().length > 0
        ? params.message.trim()
        : "Agent clarification requested";

  const rawOptions = Array.isArray(params?.options) ? params.options : [];
  const options: QuestionOption[] = [];
  for (let index = 0; index < rawOptions.length; index += 1) {
    const item = rawOptions[index];
    if (!isPlainRecord(item)) {
      continue;
    }
    const id =
      typeof item.id === "string" && item.id.trim().length > 0
        ? item.id.trim()
        : typeof item.optionId === "string" && item.optionId.trim().length > 0
          ? item.optionId.trim()
          : `opt_${index + 1}`;
    const label =
      typeof item.label === "string" && item.label.trim().length > 0
        ? item.label.trim()
        : typeof item.name === "string" && item.name.trim().length > 0
          ? item.name.trim()
          : id;
    const description =
      typeof item.description === "string" && item.description.trim().length > 0
        ? item.description.trim()
        : undefined;
    options.push(description ? { id, label, description } : { id, label });
  }

  const allowFreeText = typeof params?.allowFreeText === "boolean" ? params.allowFreeText : true;
  return {
    prompt: promptCandidate,
    options,
    allowFreeText
  };
}

function parseCursorValue(raw: string | undefined): number {
  if (!raw) {
    return 0;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return 0;
  }
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
}

function errorBody(error: string, message: string): ChatApiErrorResponse {
  return { error, message };
}

const VALID_REASONING_EFFORTS = new Set<ReasoningEffort>([
  "low",
  "medium",
  "high",
  "xhigh",
  "max"
]);
const MODEL_ID_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/;

function isValidSessionMode(value: unknown): value is SessionMode {
  return value === "plan" || value === "execute";
}

function parseOptionalModelInput(
  raw: unknown
): { ok: true; value: string | null | undefined } | { ok: false; message: string } {
  if (raw === undefined) {
    return { ok: true, value: undefined };
  }
  if (raw === null) {
    return { ok: true, value: null };
  }
  if (typeof raw !== "string") {
    return { ok: false, message: "model must be a string or null" };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: true, value: null };
  }
  if (!MODEL_ID_REGEX.test(trimmed)) {
    return { ok: false, message: "Invalid model identifier" };
  }
  return { ok: true, value: trimmed };
}

function parseOptionalEffortInput(
  raw: unknown
): { ok: true; value: ReasoningEffort | null | undefined } | { ok: false; message: string } {
  if (raw === undefined) {
    return { ok: true, value: undefined };
  }
  if (raw === null || raw === "") {
    return { ok: true, value: null };
  }
  if (typeof raw === "string" && VALID_REASONING_EFFORTS.has(raw as ReasoningEffort)) {
    return { ok: true, value: raw as ReasoningEffort };
  }
  return { ok: false, message: "Invalid reasoning effort level" };
}

function resolveProviderRegistry(
  config: ServerConfig,
  providedRegistry?: ProviderRegistry,
  db?: RelayDatabase
): ProviderRegistry {
  if (providedRegistry) {
    return providedRegistry;
  }
  return createDefaultProviderRegistry({
    defaultImage: config.sandbox?.image,
    defaultOAuthVolume: config.sandbox?.oauthVolume,
    ...(db
      ? {
          settingsStore: {
            get: (key: string) => db.getRelaySetting(key),
            set: (key: string, value: string) => db.setRelaySetting(key, value)
          }
        }
      : {})
  });
}

function resolveSessionAttachmentsRoot(config: ServerConfig): string {
  const configured = config.sessionAttachmentsRoot?.trim();
  if (configured) {
    return configured;
  }
  return path.join(path.dirname(path.resolve(config.reposRoot)), "session_attachments");
}

/** Plan 34: per-session outputs folders live next to the attachments by default. */
function resolveSessionOutputsRoot(config: ServerConfig): string {
  const configured = config.sessionOutputsRoot?.trim();
  if (configured) {
    return configured;
  }
  return path.join(path.dirname(path.resolve(config.reposRoot)), "session_outputs");
}

function resolveActiveRuntime(
  config: ServerConfig,
  providedRuntime?: AgentRuntime,
  providerRegistry?: ProviderRegistry
): AgentRuntime | undefined {
  if (providedRuntime) {
    return providedRuntime;
  }
  if (config.runtimeMode === "fake-acp") {
    return createFakeAcpRuntime();
  }
  if (config.runtimeMode === "docker-acp") {
    const sandbox = config.sandbox ?? loadSandboxConfig({});
    return createDockerAcpRuntime({
      ...sandbox,
      ...(config.egress ? { proxyIdentity: createProxyIdentity(config.egress.secret) } : {}),
      ...(config.broker
        ? {
            brokerIdentity: createBrokerIdentity(config.broker.secret),
            brokerVolume:
              sandbox.brokerVolume === undefined
                ? DEFAULT_SANDBOX_BROKER_VOLUME
                : sandbox.brokerVolume
          }
        : {}),
      imageForRepo: (repoName) => repoImageServices.get(config)?.imageFor(repoName) ?? null,
      extraNetworksFor: (sessionId) => repoServicesManagers.get(config)?.networksFor(sessionId) ?? [],
      reposRoot: config.reposRoot,
      sessionAttachmentsRoot: resolveSessionAttachmentsRoot(config),
      sessionOutputsRoot: resolveSessionOutputsRoot(config),
      providerRegistry
    });
  }
  return undefined;
}

const MAX_ATTACHMENT_BODY_BYTES = MAX_RAW_UPLOAD_BYTES + 256 * 1024;

async function readBoundedRequestBuffer(req: Request, maxBytes: number): Promise<Buffer> {
  const rawLength = req.headers.get("content-length");
  if (rawLength !== null) {
    const parsedLength = Number.parseInt(rawLength, 10);
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      throw new SessionAttachmentError(
        "payload_too_large",
        `Raw image (${parsedLength} bytes) exceeds 15 MB maximum upload ceiling`,
        413
      );
    }
  }
  const body = req.body;
  if (!body) {
    return Buffer.alloc(0);
  }
  const reader = body.getReader();
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (!value || value.byteLength === 0) {
        continue;
      }
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        void reader.cancel().catch(() => {});
        throw new SessionAttachmentError(
          "payload_too_large",
          `Raw image (${totalBytes} bytes) exceeds 15 MB maximum upload ceiling`,
          413
        );
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, totalBytes);
}

/** Disks worth watching: where the repos live, where the relay keeps its data, and Docker's own. */
function serverDiskTargets(config: ServerConfig): DiskTarget[] {
  const targets: DiskTarget[] = [{ label: "Workspace", path: path.dirname(path.resolve(config.reposRoot)) }];
  if (config.dbPath !== ":memory:") {
    targets.push({ label: "Relay data", path: path.dirname(path.resolve(config.dbPath)) });
  }
  targets.push({ label: "System", path: "/" });
  return targets;
}

/** The app plus its lifecycle hooks (drain, dispose) without starting a server; for tests. */
export function createRelayAppHandle(dependencies: RelayAppDependencies): {
  app: Hono<{ Variables: AuthVariables }>;
  dispose: () => void;
  drain: (timeoutMs: number) => Promise<DrainResult>;
  egressGate: EgressGate | null;
  relayBroker: RelayBroker | null;
} {
  const providerRegistry = resolveProviderRegistry(
    dependencies.config,
    dependencies.providerRegistry,
    dependencies.db
  );
  const activeRuntime = resolveActiveRuntime(dependencies.config, dependencies.runtime, providerRegistry);
  return createRelayAppWithResolvedRuntime({ ...dependencies, providerRegistry }, activeRuntime);
}

export function createRelayApp(dependencies: RelayAppDependencies): Hono<{
  Variables: AuthVariables;
}> {
  const providerRegistry = resolveProviderRegistry(
    dependencies.config,
    dependencies.providerRegistry,
    dependencies.db
  );
  const activeRuntime = resolveActiveRuntime(
    dependencies.config,
    dependencies.runtime,
    providerRegistry
  );
  return createRelayAppWithResolvedRuntime(
    { ...dependencies, providerRegistry },
    activeRuntime
  ).app;
}

function createRelayAppWithResolvedRuntime(
  {
    config,
    db,
    providerRegistry: providedRegistry,
    providerControl: providedControl,
    eventBus: providedEventBus,
    githubTransport,
    skillsGitCloneImpl,
    pushSend,
    verificationGitHead,
    driveFetch,
    driveRetryDelaysMs,
    serverMetrics: providedServerMetrics,
    benchmarkRunner: providedBenchmarkRunner,
    agentStorageRunner: providedAgentStorageRunner,
    objectStore: providedObjectStore,
    backupPacker: providedBackupPacker,
    agentFilesArchiver: providedAgentFilesArchiver,
    repoImageDocker: providedRepoImageDocker,
    repoServicesDocker: providedRepoServicesDocker,
    brokerLogReader: providedBrokerLogReader,
    adbClient: providedAdbClient,
    memoryIndex: providedMemoryIndex,
    historyStore: providedHistoryStore,
    speechService: providedSpeechService
  }: RelayAppDependencies,
  activeRuntime: AgentRuntime | undefined
): {
  app: Hono<{ Variables: AuthVariables }>;
  dispose: () => void;
  drain: (timeoutMs: number) => Promise<DrainResult>;
  egressGate: EgressGate | null;
  relayBroker: RelayBroker | null;
} {
  const app = new Hono<{ Variables: AuthVariables }>();
  const providerRegistry = resolveProviderRegistry(config, providedRegistry, db);
  // Agent sign-in from `.env` (seeded into credential volumes in docker mode).
  const sandboxForCredentials = config.sandbox ?? loadSandboxConfig({});
  const credentialSeeder = createCredentialSeeder({
    providers: providerRegistry.list().map((summary) => providerRegistry.require(summary.id)),
    db,
    sandbox: sandboxForCredentials
  });
  if (config.runtimeMode === "docker-acp") {
    void credentialSeeder.seedAll().then((states) => {
      for (const state of states) {
        if (state.error) {
          console.warn(`[credentials] ${state.providerId}: ${state.error}`);
        } else if (state.seeded) {
          console.log(`[credentials] ${state.providerId}: signed in from .env (${state.usedEnvKeys.join(", ")})`);
        }
        for (const warning of state.warnings) {
          console.warn(`[credentials] ${state.providerId}: ${warning}`);
        }
      }
    });
  }
  const providerControl =
    providedControl ??
    createProviderControl({
      config,
      providerRegistry,
      runtime: activeRuntime,
      db,
      getCredentialState: (providerId) => credentialSeeder.getState(providerId)
    });
  const eventBus = providedEventBus ?? createSessionEventBus();
  const notificationHub = createNotificationHub({ db, eventBus });
  const pushNotifier = createPushNotifier({ db, ...(pushSend ? { send: pushSend } : {}) });
  const unsubscribePush = notificationHub.subscribe((event) => {
    if (event.type === "notification_created") {
      void pushNotifier.notify(event.notification).catch(() => {
        // Push is best-effort; the in-app notification centre still has the record.
      });
    }
  });
  const activeTurns = new Map<string, ActiveTurnState>();
  /** Plan 36: labels benchmark runs, since each deploy restarts the relay. */
  const relayStartedAt = new Date().toISOString();
  // Plan 20: while draining for a restart, no new turn starts; interrupted ones resume after.
  let draining = false;
  const interruptedForRestart = new Set<string>();

  // ---- Plan 20: the agents' saved sessions on their home volumes -------------------------
  const agentStorageRunner: AgentStorageRunner | null =
    providedAgentStorageRunner !== undefined
      ? providedAgentStorageRunner
      : config.runtimeMode === "docker-acp" && config.sandbox
        ? createDockerAgentStorageRunner(config.sandbox)
        : null;
  const agentStorageFor = (providerId: string) =>
    providerRegistry.get(providerId)?.sessionStorage?.({ oauthVolume: config.sandbox?.oauthVolume }) ?? null;

  /** Delete an agent's saved session in the background (its relay session is gone). */
  const forgetAgentSession = (providerId: string, agentSessionId: string): void => {
    const storage = agentStorageFor(providerId);
    if (!agentStorageRunner || !storage) {
      return;
    }
    void deleteAgentSessions(agentStorageRunner, storage, [agentSessionId]).catch((error: unknown) => {
      console.warn(`Couldn't delete ${providerId} session ${agentSessionId}:`, error);
    });
  };

  /** Daily: expire idle agent sessions, then sweep orphans no relay session points to. */
  const runAgentStorageMaintenance = async (): Promise<void> => {
    if (!agentStorageRunner) {
      return;
    }
    const retentionDays = config.agentStorage?.retentionDays ?? DEFAULT_AGENT_SESSION_RETENTION_DAYS;
    // Plan 21: with backups on, idle sessions are archived (and restorable) instead of deleted.
    if (retentionDays > 0 && !storageService.enabled) {
      const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000).toISOString();
      for (const idle of db.listIdleAgentSessions(cutoff)) {
        const storage = agentStorageFor(idle.providerId);
        if (!storage) {
          continue;
        }
        try {
          await deleteAgentSessions(agentStorageRunner, storage, [idle.agentSessionId]);
          // The chat stays; reopening it later starts a new agent session with the summary.
          db.setAgentSessionId(idle.sessionId, null);
        } catch (error) {
          console.warn(`Couldn't expire ${idle.providerId} session ${idle.agentSessionId}:`, error);
        }
      }
    }
    const storages = providerRegistry
      .list()
      .map((adapter) => ({ providerId: adapter.id, storage: agentStorageFor(adapter.id) }))
      .filter((item): item is { providerId: string; storage: NonNullable<typeof item.storage> } => item.storage !== null);
    const mode = config.agentStorage?.sweep ?? "on";
    const results = await sweepOrphanAgentSessions({
      runner: agentStorageRunner,
      storages,
      referencedIds: db.listAgentSessionIds(),
      nowMs: Date.now(),
      minAgeMs: 24 * 60 * 60 * 1000,
      mode
    });
    for (const result of results) {
      if (result.orphanIds.length > 0) {
        console.log(
          `Agent storage sweep (${mode}): ${result.orphanIds.length} orphaned ${result.providerId} session(s)${mode === "dry-run" ? " would be deleted" : " deleted"}`
        );
      }
    }
  };
  let agentStorageTimers: NodeJS.Timeout[] = [];
  if (agentStorageRunner) {
    const runSafely = () => {
      void runAgentStorageMaintenance().catch((error: unknown) => {
        console.warn("Agent storage maintenance failed:", error);
      });
    };
    // A minute after startup (not during a deploy's busy start), then daily.
    const first = setTimeout(runSafely, 60_000);
    const daily = setInterval(runSafely, 24 * 60 * 60 * 1000);
    first.unref?.();
    daily.unref?.();
    agentStorageTimers = [first, daily];
  }
  // Runtime-provided controls ("Keep going") for running turns, keyed by session.
  const turnControlsBySession = new Map<string, TurnControls>();
  const pendingApprovalWaiters = new Map<string, PendingApprovalWaiter>();
  const pendingQuestionWaiters = new Map<string, PendingQuestionWaiter>();
  const workspaceRoots: WorkspaceRoots = {
    reposRoot: config.reposRoot,
    contextRoot: config.sandbox?.contextRoot ?? DEFAULT_CONTEXT_ROOT,
    uploadedDocsRoot: config.sandbox?.uploadedDocsRoot ?? DEFAULT_UPLOADED_DOCS_ROOT
  };
  const attachmentStore = createSessionAttachmentStore(resolveSessionAttachmentsRoot(config));
  const sessionOutputsRoot = resolveSessionOutputsRoot(config);

  // originals/ → tasks/ + notes/ (Phase 13). Idempotent; a no-op once originals/ is gone.
  try {
    const migration = migrateOriginalsFolder(db, workspaceRoots.uploadedDocsRoot);
    if (migration.moved.length > 0 || migration.removedOriginalsDir) {
      console.log(
        `[documents] migrated originals/: ${migration.moved.length} file(s) moved${
          migration.removedOriginalsDir ? ", folder removed" : ""
        }`
      );
    }
  } catch (error) {
    console.warn("[documents] originals/ migration failed:", error);
  }
  try {
    const synced = syncTasksFromFolder(db, workspaceRoots.uploadedDocsRoot);
    if (synced.added > 0 || synced.removed > 0) {
      console.log(`[tasks] synced tasks/: ${synced.added} added, ${synced.removed} removed`);
    }
  } catch (error) {
    console.warn("[tasks] tasks/ sync failed:", error);
  }
  const taskSandboxCpus = process.env.TASK_SANDBOX_CPUS?.trim() || "1";
  const verificationMediaRootRef = { current: "" };
  const verificationListeners = new Set<(job: VerificationJobRecord) => void>();
  const pendingManualVerificationBySession = new Map<string, { jobId: string; kind: VerificationKind }>();
  /** Continue prompts sent in a row after a turn ended on a blocked tool call. */
  const blockedContinuesBySession = new Map<string, number>();
  const publishedJobBySessionTurn = new Map<string, { jobId: string; reportNote: string }>();
  // Routes are registered before the runner exists; they reach it through this ref.
  const taskRunnerRef: { current: TaskRunner | null } = { current: null };
  const taskRunnerProxy = {
    handleTaskChanged: (task: TaskRecord) => taskRunnerRef.current?.handleTaskChanged(task),
    stop: async (taskId: string) => (taskRunnerRef.current ? taskRunnerRef.current.stop(taskId) : db.getTask(taskId)),
    runAgain: (taskId: string) => taskRunnerRef.current?.runAgain(taskId) ?? db.getTask(taskId),
    isRunning: (taskId: string) => Boolean(taskRunnerRef.current?.isRunning(taskId))
  };

  // Safety net for blank "new chat" sessions left behind by a crash or a closed tab whose
  // discard request never arrived. Normal discards happen immediately from the client.
  try {
    const cutoff = new Date(Date.now() - STALE_EMPTY_SESSION_MS).toISOString();
    for (const staleId of db.listEmptySessionIdsCreatedBefore(cutoff)) {
      if (db.deleteSession(staleId)) {
        attachmentStore.deleteSessionDirectory(staleId);
        removeSessionOutputsDir(sessionOutputsRoot, staleId);
      }
    }
  } catch {
    // Never block startup on housekeeping.
  }

  app.use("/api/*", createTailscaleAuthMiddleware(config.auth));

  app.get("/api/health", (c) => {
    const healthy = db.isHealthy();
    const user = c.get("tailscaleUser");
    const payload: HealthResponse = {
      status: healthy ? "ok" : "degraded",
      database: healthy ? "connected" : "error",
      runtimeMode: config.runtimeMode,
      user
    };
    return c.json(payload, healthy ? 200 : 503);
  });

  // Plan 46: voice input. The client sends a 16 kHz mono WAV; whisper.cpp turns it into text.
  const speechService = providedSpeechService ?? createSpeechService(config.speech);

  app.get("/api/speech", (c) => {
    const payload: SpeechStatusResponse = { available: speechService.isAvailable() };
    return c.json(payload);
  });

  app.post("/api/speech/transcribe", async (c) => {
    const languageParam = c.req.query("language") ?? DEFAULT_SPEECH_LANGUAGE;
    if (!isSpeechLanguage(languageParam)) {
      return c.json(errorBody("bad_request", `Unsupported language "${languageParam}"`), 400);
    }
    const declaredLength = Number.parseInt(c.req.header("content-length") ?? "", 10);
    if (Number.isFinite(declaredLength) && declaredLength > SPEECH_MAX_WAV_BYTES + 1024) {
      return c.json(errorBody("payload_too_large", "Recording is longer than 2 minutes"), 413);
    }
    let wav: Buffer;
    try {
      wav = await readBoundedRequestBuffer(c.req.raw, SPEECH_MAX_WAV_BYTES + 1024);
    } catch {
      return c.json(errorBody("payload_too_large", "Recording is longer than 2 minutes"), 413);
    }
    try {
      const result: TranscribeResponse = await speechService.transcribe(wav, languageParam);
      return c.json(result);
    } catch (err) {
      if (err instanceof SpeechError) {
        return c.json(errorBody(err.code, err.message), err.status);
      }
      console.warn("[speech] transcription failed", err);
      return c.json(errorBody("failed", "Transcription failed"), 502);
    }
  });

  const serverMetrics =
    providedServerMetrics ??
    createServerMetricsCollector({
      disks: serverDiskTargets(config),
      dockerGet: createDockerSocketGet(process.env.DOCKER_SOCKET?.trim() || "/var/run/docker.sock")
    });

  app.get("/api/server-metrics", async (c) => {
    c.header("Cache-Control", "no-store");
    return c.json(await serverMetrics.snapshot());
  });

  // ---- Plan 36: Monitor benchmark ----------------------------------------------------------
  const benchmarkRunner =
    providedBenchmarkRunner ??
    createBenchmarkRunner({
      store: db,
      probes: createDefaultProbes({
        dataDir: config.dbPath === ":memory:" ? os.tmpdir() : path.dirname(path.resolve(config.dbPath)),
        workspaceDir: path.dirname(path.resolve(config.reposRoot)),
        reposRoot: config.reposRoot,
        searchDocuments: (query) => db.searchDocuments(query, { limit: 20 }),
        docker:
          config.runtimeMode === "docker-acp"
            ? { bin: sandboxForCredentials.dockerBin, image: sandboxForCredentials.image }
            : null
      }),
      isContended: () => activeTurns.size > 0,
      relayStartedAt,
      buildSha: process.env.RELAY_BUILD_SHA?.trim() || null
    });

  app.get("/api/benchmarks", (c) => {
    c.header("Cache-Control", "no-store");
    const limit = Number.parseInt(c.req.query("limit") ?? "20", 10);
    const finished = benchmarkRunner.list(Number.isFinite(limit) ? limit : 20);
    const current = benchmarkRunner.current();
    const body: BenchmarkListResponse = { runs: current ? [current, ...finished] : finished };
    return c.json(body);
  });

  app.get("/api/benchmarks/:id", (c) => {
    c.header("Cache-Control", "no-store");
    const run = benchmarkRunner.get(c.req.param("id"));
    return run ? c.json(run) : c.json(errorBody("not_found", "Benchmark run not found"), 404);
  });

  app.post("/api/benchmarks", (c) => {
    const run = benchmarkRunner.start();
    if (!run) {
      return c.json(errorBody("conflict", "A benchmark is already running"), 409);
    }
    const body: BenchmarkStartResponse = { run };
    return c.json(body, 202);
  });

  // ---- Plan 32: Oracle Autonomous AI DB client, memory index & history store -----------
  const adbConfig = config.adb ?? loadAdbConfig({});
  const adbClient = providedAdbClient ?? new AdbClient({ config: adbConfig });
  const memoryIndex: MemoryIndex =
    providedMemoryIndex !== undefined && providedMemoryIndex !== null
      ? providedMemoryIndex
      : adbConfig.backend === "oracle"
        ? new OracleMemoryIndex(adbClient)
        : adbConfig.backend === "memory"
          ? new MemoryMemoryIndex()
          : new NoopMemoryIndex();
  /** Plan 48: search ADB; when it is off or failing, answer from SQLite and keep the ADB state. */
  const searchMemoryWithFallback = async (
    query: MemorySearchQuery
  ): Promise<MemorySearchResponse> => {
    const fallback = (state: "off" | "degraded" | "stopped", degradedReason?: string) =>
      searchLocalFallback(db, {
        query: query.query,
        scope: query.scope,
        viewer: query.viewer,
        excludeSessionId: query.excludeSessionId,
        limit: query.limit,
        state,
        degradedReason,
        uploadedDocsRoot: workspaceRoots.uploadedDocsRoot
      });
    if (!memoryIndex.enabled) {
      return fallback(adbClient.state === "ok" ? "off" : adbClient.state);
    }
    const res = await memoryIndex.search(query);
    return res.state === "ok" ? res : fallback(res.state, res.degradedReason);
  };
  const historyStore: HistoryStore =
    providedHistoryStore !== undefined && providedHistoryStore !== null
      ? providedHistoryStore
      : adbConfig.backend === "oracle"
        ? new OracleHistoryStore(adbClient)
        : adbConfig.backend === "memory"
          ? new MemoryHistoryStore()
          : new NoopHistoryStore();
  const adbRedactor = createSecretRedactor({
    secretValues: collectSecretValues(
      process.env,
      [config.broker?.secret, config.egress?.secret, db.getRelaySetting("vapid_private_key")].filter(
        (v): v is string => Boolean(v)
      )
    )
  });
  const indexerCtx: IndexerContext = {
    db,
    memoryIndex,
    adbClient,
    redactor: adbRedactor,
    uploadedDocsRoot: workspaceRoots.uploadedDocsRoot
  };
  const sessionIndexTimers = new Map<string, NodeJS.Timeout>();
  const SESSION_INDEX_DEBOUNCE_MS = 5 * 60_000;

  const flushSessionHistoryBeforeDelete = async (sessionId: string): Promise<void> => {
    if (!historyStore.enabled) {
      return;
    }
    try {
      const batch = db.collectUnexportedHistory({ sessionId, limit: 500 });
      const total =
        batch.turnUsage.length +
        batch.approvals.length +
        batch.gitActions.length +
        batch.brokerAudits.length;
      if (total === 0) {
        return;
      }
      await historyStore.exportBatch(batch);
      db.markHistoryExported({
        turnUsageIds: batch.turnUsage.map((r) => r.id),
        approvalIds: batch.approvals.map((r) => r.id),
        gitActionIds: batch.gitActions.map((r) => r.id),
        brokerAuditIds: batch.brokerAudits.map((r) => r.id)
      });
    } catch (error) {
      console.warn(`[adb] Pre-delete history export failed for ${sessionId}:`, error);
    }
  };

  // ---- Plan 21: backups to object storage ------------------------------------------------
  const storageConfig = config.storage;
  // Plan 26: archives are built in the data folder, so a restart can find and remove leftovers.
  const storageWorkDir =
    config.dbPath === ":memory:"
      ? path.join(os.tmpdir(), "relay-backup-work")
      : path.join(path.dirname(path.resolve(config.dbPath)), "backup-work");
  // Backups are packed in a helper container (docker mode), never in the relay's own memory.
  const dockerBackups =
    config.runtimeMode === "docker-acp" && config.sandbox && storageConfig?.workVolume ? config.sandbox : null;
  const backupPacker: Packer | null =
    providedBackupPacker !== undefined
      ? providedBackupPacker
      : dockerBackups && storageConfig?.workVolume
        ? createDockerPacker({
            ...dockerBackups,
            // The data volume is mounted at relay.db's folder; work folders live inside it.
            volumeMountPath: path.dirname(path.resolve(config.dbPath)),
            workVolume: storageConfig.workVolume
          })
        : null;
  const partMaxBytes = storageConfig?.partMaxBytes ?? DEFAULT_PART_MAX_BYTES;
  /** What each agent leaves out of its volume's backup (plan 26), by volume name. */
  const volumeBackupExcludes = (volume: string): string[] =>
    providerRegistry
      .list()
      .map((summary) => agentStorageFor(summary.id))
      .filter((storage) => storage?.volume === volume)
      .flatMap((storage) => [
        ...(storage?.backupExclude ?? []),
        // Plan 27: conversations are backed up one by one (conversations/), not in the volume.
        ...(agentFilesArchiver ? (storage?.sessionPaths ?? []).map((pattern) => pattern.replaceAll("{id}", "*")) : [])
      ]);
  /** Every agent home volume, once each (plan 20's adapter storage convention). */
  const backupVolumes = (): string[] =>
    backupPacker
      ? [
          ...new Set(
            providerRegistry
              .list()
              .map((summary) => agentStorageFor(summary.id)?.volume)
              .filter((volume): volume is string => Boolean(volume))
          )
        ]
      : [];
  /**
   * Workspace folders worth keeping. Repos are left out: they live on GitHub. So is `context`:
   * copies of the owner's own files, and large (plan 26).
   */
  const workspaceBackupParts = (): Record<string, string> => {
    // Session images are one object each (backup_attachments, plan 27), not a nightly folder copy.
    const parts: Record<string, string> = {
      uploaded_documents: workspaceRoots.uploadedDocsRoot
    };
    const skillsRoot = config.sandbox?.skillsRoot?.trim();
    if (skillsRoot) {
      parts.skills = skillsRoot;
    }
    return parts;
  };
  // PR C: sessions idle this long are archived (plan 20's retention period).
  const archiveRetentionDays = config.agentStorage?.retentionDays ?? DEFAULT_AGENT_SESSION_RETENTION_DAYS;
  const archiveCutoff = () => new Date(Date.now() - archiveRetentionDays * 24 * 60 * 60 * 1000);
  const agentFilesArchiver: AgentFilesArchiver | null =
    providedAgentFilesArchiver !== undefined
      ? providedAgentFilesArchiver
      : agentStorageRunner && config.sandbox
        ? createDockerAgentFilesArchiver({
            ...config.sandbox,
            remove: (storage, agentSessionId) => deleteAgentSessions(agentStorageRunner, storage, [agentSessionId])
          })
        : null;
  const objectStore =
    providedObjectStore !== undefined ? providedObjectStore : createConfiguredObjectStore(storageConfig);
  const archiveSessionBaseHandler = createArchiveSessionHandler({
    archive: db.sessionArchive,
    agentStorageFor,
    agentFiles: agentFilesArchiver,
    cutoff: archiveCutoff,
    isBusy: (sessionId) => activeTurns.has(sessionId) || db.hasPendingTurn(sessionId)
  });
  const storageService = createStorageService({
    backend: objectStore ? (storageConfig?.backend ?? "fs") : "off",
    store: objectStore,
    jobs: db.storageJobs,
    backupHour: storageConfig?.backupHour ?? DEFAULT_STORAGE_BACKUP_HOUR,
    backupTimeZone: storageConfig?.backupTimeZone ?? null,
    databaseEveryHours: storageConfig?.databaseEveryHours ?? 0,
    maxBytes: storageConfig?.maxBytes ?? DEFAULT_STORAGE_MAX_BYTES,
    adbEnabled: adbClient.enabled,
    nightlyTargets: () => [
      // Plan 27: changed conversations, one object each; images not yet in the bucket.
      ...(agentStorageRunner && agentFilesArchiver ? [{ kind: "backup_conversations" as const, target: "agents" }] : []),
      { kind: "backup_attachments" as const, target: "all" },
      ...backupVolumes().map((target) => ({ kind: "backup_volume" as const, target })),
      ...Object.keys(workspaceBackupParts()).map((target) => ({ kind: "backup_workspace" as const, target }))
    ],
    nightlyAdbTargets: () => [
      { kind: "adb_export_history", target: "all" },
      { kind: "adb_rollup_usage", target: "daily" },
      { kind: "adb_health_check", target: "health" }
    ],
    handlers: {
      backup_db: createDatabaseBackupHandler({
        backupTo: (destination) => db.backupTo(destination),
        tempDir: storageWorkDir
      }),
      ...(backupPacker
        ? {
            backup_volume: createVolumeBackupHandler({
              pack: backupPacker,
              maxBytes: partMaxBytes,
              tempDir: storageWorkDir,
              selectFor: (volume) => ({ except: volumeBackupExcludes(volume) })
            })
          }
        : {}),
      backup_workspace: createWorkspaceBackupHandler({
        parts: workspaceBackupParts,
        selectFor: (part, folder) => (part === "skills" ? skillsBackupSelection(folder) : {}),
        ...(backupPacker ? { pack: backupPacker } : {}),
        maxBytes: partMaxBytes,
        tempDir: storageWorkDir
      }),
      prune: createPruneHandler(),
      ...(agentStorageRunner && agentFilesArchiver
        ? {
            backup_conversations: createConversationBackupHandler({
              store: db.conversationBackups,
              agentStorageFor,
              runner: agentStorageRunner,
              agentFiles: agentFilesArchiver,
              isBusy: (sessionId) => activeTurns.has(sessionId) || db.hasPendingTurn(sessionId),
              maxBytes: partMaxBytes,
              tempDir: storageWorkDir
            })
          }
        : {}),
      backup_attachments: createAttachmentSweepHandler({
        list: (sinceIso) => db.listSentAttachments(sinceIso),
        filePath: (sessionId, storedName) => attachmentStore.attachmentFilePath(sessionId, storedName),
        lastSweep: {
          get: () => db.getRelaySetting("storage:attachments_swept_at"),
          set: (iso) => db.setRelaySetting("storage:attachments_swept_at", iso)
        }
      }),
      backup_attachment: createAttachmentBackupHandler({
        filePath: (sessionId, storedName) => attachmentStore.attachmentFilePath(sessionId, storedName)
      }),
      restore_test: createRestoreTestHandler(),
      archive_session: async (job, context) => {
        const result = await archiveSessionBaseHandler(job, context);
        if (job.target && memoryIndex.enabled) {
          storageService.enqueue("adb_index_session", { target: job.target });
        }
        return result;
      },
      restore_session: createRestoreSessionHandler({
        archive: db.sessionArchive,
        agentStorageFor,
        agentFiles: agentFilesArchiver
      }),
      adb_index_session: async (job) => {
        if (!job.target) return { upserted: 0, deduped: 0 };
        return await indexSessionIntoMemory(indexerCtx, job.target);
      },
      adb_unindex_session: async (job) => {
        if (!job.target || !memoryIndex.enabled) return { deleted: 0 };
        return { deleted: await memoryIndex.deleteBySession(job.target) };
      },
      adb_index_document: async (job) => {
        if (!job.target) return { upserted: 0, deduped: 0 };
        return await indexDocumentIntoMemory(indexerCtx, job.target);
      },
      adb_unindex_document: async (job) => {
        if (!job.target || !memoryIndex.enabled) return { deleted: 0 };
        const delDoc = await memoryIndex.deleteById(`doc:${job.target}`);
        const delBrain = await memoryIndex.deleteById(`brain:${job.target}`);
        const delTask = await memoryIndex.deleteById(`task:${job.target}`);
        return { deleted: delDoc + delBrain + delTask };
      },
      adb_index_artifact: async (job) => {
        if (!job.target) return { upserted: 0, deduped: 0 };
        return await indexArtifactIntoMemory(indexerCtx, job.target);
      },
      adb_index_verification: async (job) => {
        if (!job.target) return { upserted: 0, deduped: 0 };
        return await indexVerificationIntoMemory(indexerCtx, job.target);
      },
      adb_reindex_all: async () => await reindexAllIntoMemory(indexerCtx),
      adb_export_history: async () => {
        if (!historyStore.enabled) return { exported: 0 };
        const status = adbClient.getSnapshot();
        if (status.quotaStage === "hard_stop") return { exported: 0, skipped: "hard_stop" };
        const batch = db.collectUnexportedHistory({ limit: 500 });
        const total =
          batch.turnUsage.length +
          batch.approvals.length +
          batch.gitActions.length +
          batch.brokerAudits.length;
        if (total === 0) return { exported: 0 };
        const res = await historyStore.exportBatch(batch);
        db.markHistoryExported({
          turnUsageIds: batch.turnUsage.map((r) => r.id),
          approvalIds: batch.approvals.map((r) => r.id),
          gitActionIds: batch.gitActions.map((r) => r.id),
          brokerAuditIds: batch.brokerAudits.map((r) => r.id)
        });
        return res;
      },
      adb_rollup_usage: async () => {
        if (!historyStore.enabled) return { rows: 0 };
        return { rows: await historyStore.rollupDaily() };
      },
      adb_health_check: async () => {
        const status = await adbClient.healthCheck();
        let pruned = 0;
        if (status.quotaStage === "prune" && memoryIndex.enabled) {
          pruned = await memoryIndex.pruneOldestSessions(200);
        }
        if (status.quotaStage !== "ok") {
          void pushNotifier
            .sendSystemAlert({
              title: "Oracle ADB storage warning",
              body: `ADB storage stage: ${status.quotaStage}${pruned > 0 ? ` (pruned ${pruned} old session chunks)` : ""}`,
              tag: "adb:quota"
            })
            .catch(() => {});
        }
        return { state: status.state, quotaStage: status.quotaStage, usedBytes: status.usedBytes, pruned };
      }
    },
    archiveCandidates: () =>
      archiveRetentionDays > 0 ? db.sessionArchive.listCandidates(archiveCutoff().toISOString()) : [],
    cleanup: async () => {
      // A crash leaves the helper running and its half-written archive on disk.
      if (dockerBackups && providedBackupPacker === undefined) {
        const removed = await removeOrphanedHelpers(dockerBackups.dockerBin);
        if (removed > 0) console.log(`[storage] removed ${removed} backup helper(s) left by a crash`);
      }
      // An in-memory database (tests, local dev) has no earlier run whose leftovers it owns, and
      // its work folder is shared with every other in-memory relay on the machine: sweeping it
      // would delete another instance's half-built archive, which then fails and waits a minute
      // to retry.
      if (config.dbPath === ":memory:") return;
      const stale =
        (await removeStaleWorkDirs(storageWorkDir)) + (await removeStaleWorkDirs(os.tmpdir()));
      if (stale > 0) console.log(`[storage] removed ${stale} unfinished backup folder(s)`);
    },
    onGiveUp: (job) => {
      void pushNotifier
        .sendSystemAlert({
          title: "Backup failed",
          body: `${job.kind}${job.target ? ` ${job.target}` : ""} gave up after ${job.attempts} attempts: ${job.lastError ?? "unknown error"}`,
          tag: `storage:${job.kind}`
        })
        .catch(() => {
          // Best-effort; the Monitor card shows the failure too.
        });
    }
  });
  storageService.start();
  const scheduleSessionIndex = (sessionId: string) => {
    if (!memoryIndex.enabled) return;
    const prev = sessionIndexTimers.get(sessionId);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => {
      sessionIndexTimers.delete(sessionId);
      storageService.enqueue("adb_index_session", { target: sessionId });
    }, SESSION_INDEX_DEBOUNCE_MS);
    timer.unref?.();
    sessionIndexTimers.set(sessionId, timer);
  };
  const adbExportTimer = historyStore.enabled
    ? setInterval(() => {
        try {
          if (db.countUnexportedHistory() > 0) {
            storageService.enqueue("adb_export_history", { target: "periodic" });
          }
        } catch {
          // Ignore when DB is closed during shutdown.
        }
      }, 5 * 60_000)
    : null;
  adbExportTimer?.unref?.();

  registerAdbRoutes({
    app,
    db,
    adbClient,
    memoryIndex,
    historyStore,
    indexerCtx,
    uploadedDocsRoot: workspaceRoots.uploadedDocsRoot,
    adbJobs: () => storageService.adbJobs(),
    enqueueStorageJob: (kind, target, options) => {
      storageService.enqueue(kind, { target, ...(options?.runNow ? { runNow: true } : {}) });
    }
  });
  /** Plan 26: each image sent with a message is copied to the bucket once, right away. */
  const backUpAttachments = (sessionId: string, rows: readonly { storedName: string }[]) => {
    for (const row of rows) {
      storageService.enqueue("backup_attachment", { target: `${sessionId}/${row.storedName}` });
    }
  };

  app.get("/api/storage/status", (c) => {
    c.header("Cache-Control", "no-store");
    const payload: StorageStatusResponse = storageService.status();
    return c.json(payload);
  });

  /** How long opening an archived session may wait for its restore. */
  const RESTORE_WAIT_MS = 60_000;

  /**
   * Plan 21 PR C: bring an archived session back before it's used. Returns null when it's local,
   * or what's still wrong (the session stays readable as plain chat text meanwhile).
   */
  const ensureRestored = async (sessionId: string): Promise<{ archivedAt: string; error: string } | null> => {
    const info = db.sessionArchive.info(sessionId);
    if (!info?.archivedAt) {
      return null;
    }
    const job = await storageService.restoreSession(sessionId, RESTORE_WAIT_MS);
    const after = db.sessionArchive.info(sessionId);
    if (!after?.archivedAt) {
      return null;
    }
    const error = !objectStore
      ? "Backups are off (STORAGE_BACKEND=off), so the archive can't be read"
      : job?.lastError ?? "Still restoring from the archive; try again in a moment";
    return { archivedAt: after.archivedAt, error };
  };

  app.post("/api/storage/backup-now", (c) => {
    const job = storageService.backupNow();
    if (!job) {
      return c.json({ error: "Backups are off (STORAGE_BACKEND=off)" }, 409);
    }
    const payload: StorageBackupNowResponse = { job };
    return c.json(payload, 202);
  });

  app.get("/api/repos", (c) => {
    const payload: ListReposResponse = {
      repos: discoverRepos(config.reposRoot)
    };
    return c.json(payload);
  });

  app.get("/api/notifications", (c) => {
    const rawLimit = c.req.query("limit");
    let limit = 50;
    if (rawLimit !== undefined) {
      if (!/^\d+$/.test(rawLimit.trim())) {
        return c.json(
          errorBody("bad_request", "Query parameter 'limit' must be a positive integer"),
          400
        );
      }
      const parsed = Number(rawLimit.trim());
      if (!Number.isInteger(parsed) || parsed < 1) {
        return c.json(
          errorBody("bad_request", "Query parameter 'limit' must be at least 1"),
          400
        );
      }
      limit = Math.min(100, parsed);
    }
    const payload: ListNotificationsResponse = db.listNotifications({ limit });
    return c.json(payload);
  });

  app.get("/api/notifications/stream", (c) => {
    return streamSSE(c, async (stream) => {
      let closed = false;
      let writeQueue: Promise<void> = Promise.resolve();
      const enqueueEvent = (event: NotificationStreamEvent) => {
        if (closed) {
          return;
        }
        writeQueue = writeQueue
          .then(async () => {
            if (closed) {
              return;
            }
            await stream.writeSSE({
              event: event.type,
              data: JSON.stringify(event)
            });
          })
          .catch(() => {
            // Ignore write failures when client disconnects mid-flush.
          });
      };

      const unsubscribe = notificationHub.subscribe(enqueueEvent);
      let cleanedUp = false;
      let heartbeatTimer: NodeJS.Timeout | undefined;
      const cleanup = () => {
        if (cleanedUp) {
          return;
        }
        cleanedUp = true;
        closed = true;
        if (heartbeatTimer) {
          clearInterval(heartbeatTimer);
          heartbeatTimer = undefined;
        }
        unsubscribe();
      };

      try {
        await stream.write(": connected\n\n");
        await writeQueue;
        await new Promise<void>((resolve) => {
          let settled = false;
          const finish = () => {
            if (settled) {
              return;
            }
            settled = true;
            cleanup();
            c.req.raw.signal?.removeEventListener("abort", onReqAbort);
            resolve();
          };
          const onReqAbort = () => {
            stream.abort();
            finish();
          };
          if (stream.aborted || stream.closed || c.req.raw.signal?.aborted) {
            finish();
            return;
          }
          c.req.raw.signal?.addEventListener("abort", onReqAbort, { once: true });
          stream.onAbort(finish);
          heartbeatTimer = setInterval(() => {
            if (closed) {
              return;
            }
            writeQueue = writeQueue
              .then(async () => {
                if (!closed) {
                  await stream.write(": heartbeat\n\n");
                }
              })
              .catch(() => {
                // Ignore heartbeat write failures on closed socket.
              });
          }, SSE_HEARTBEAT_INTERVAL_MS);
          heartbeatTimer.unref?.();
        });
      } finally {
        cleanup();
      }
    });
  });

  app.post("/api/notifications/read-all", (c) => {
    const updatedCount = db.markAllNotificationsRead();
    notificationHub.emitBulkUpdate();
    return c.json({ updatedCount }, 200);
  });

  app.post("/api/notifications/clear", (c) => {
    const deletedCount = db.clearResolvedNotifications();
    notificationHub.emitBulkUpdate();
    return c.json({ deletedCount }, 200);
  });

  app.post("/api/notifications/:id/read", (c) => {
    const notificationId = c.req.param("id");
    const updated = db.markNotificationRead(notificationId);
    if (!updated) {
      return c.json(errorBody("not_found", "Notification not found"), 404);
    }
    notificationHub.emitUpdated(updated);
    return c.json({ notification: updated }, 200);
  });

  app.delete("/api/notifications/:id", (c) => {
    const notificationId = c.req.param("id");
    const outcome = db.dismissNotification(notificationId);
    if (outcome === "not_found") {
      return c.json(errorBody("not_found", "Notification not found"), 404);
    }
    if (outcome === "pending_conflict") {
      return c.json(
        errorBody("conflict", "Pending approvals or questions must be resolved before dismissing"),
        409
      );
    }
    notificationHub.emitBulkUpdate();
    return c.json({ deleted: true, id: notificationId }, 200);
  });

  // ---- Default agent, model, effort, and autonomy (Settings → Agents) ----------------------
  const DEFAULT_AGENT_SETTING = "default_provider_id";
  const DEFAULT_AUTONOMY_SETTING = "default_session_autonomy";
  const defaultModelSetting = (providerId: string) => `default_model:${providerId}`;
  const defaultEffortSetting = (providerId: string) => `default_effort:${providerId}`;
  const resolveDefaultProviderId = (): string => {
    const stored = db.getRelaySetting(DEFAULT_AGENT_SETTING);
    return stored && providerRegistry.has(stored) ? stored : providerRegistry.getDefaultId();
  };
  const resolveDefaultAutonomy = (): SessionAutonomy => {
    const stored = db.getRelaySetting(DEFAULT_AUTONOMY_SETTING);
    return stored && SESSION_AUTONOMY_LEVELS.includes(stored as SessionAutonomy)
      ? (stored as SessionAutonomy)
      : "ask";
  };
  const readAgentSettings = (): AgentSettingsResponse => {
    const defaultModels: Record<string, string> = {};
    const defaultEfforts: Record<string, ReasoningEffort> = {};
    for (const provider of providerRegistry.list()) {
      const model = db.getRelaySetting(defaultModelSetting(provider.id));
      if (model) {
        defaultModels[provider.id] = model;
      }
      const effort = db.getRelaySetting(defaultEffortSetting(provider.id));
      if (effort && VALID_REASONING_EFFORTS.has(effort as ReasoningEffort)) {
        defaultEfforts[provider.id] = effort as ReasoningEffort;
      }
    }
    return {
      defaultProviderId: resolveDefaultProviderId(),
      defaultModels,
      defaultEfforts,
      defaultAutonomy: resolveDefaultAutonomy()
    };
  };

  app.get("/api/settings/agents", (c) => c.json(readAgentSettings()));

  app.put("/api/settings/agents", async (c) => {
    const body = await c.req.json<Partial<UpdateAgentSettingsRequest>>().catch(() => null);
    if (!body || typeof body !== "object") {
      return c.json(errorBody("bad_request", "Invalid JSON payload"), 400);
    }
    if (body.defaultProviderId !== undefined) {
      if (typeof body.defaultProviderId !== "string" || !providerRegistry.has(body.defaultProviderId)) {
        return c.json(errorBody("invalid_provider", `Unknown agent "${String(body.defaultProviderId)}"`), 400);
      }
      db.setRelaySetting(DEFAULT_AGENT_SETTING, body.defaultProviderId);
    }
    if (body.defaultModels !== undefined) {
      if (!isPlainRecord(body.defaultModels)) {
        return c.json(errorBody("bad_request", "defaultModels must be an object"), 400);
      }
      for (const [providerId, model] of Object.entries(body.defaultModels)) {
        if (!providerRegistry.has(providerId)) {
          return c.json(errorBody("invalid_provider", `Unknown agent "${providerId}"`), 400);
        }
        if (model === null || model === "") {
          db.setRelaySetting(defaultModelSetting(providerId), "");
          continue;
        }
        if (typeof model !== "string" || !MODEL_ID_REGEX.test(model)) {
          return c.json(errorBody("bad_request", `Invalid model for "${providerId}"`), 400);
        }
        db.setRelaySetting(defaultModelSetting(providerId), model);
      }
    }
    if (body.defaultEfforts !== undefined) {
      if (!isPlainRecord(body.defaultEfforts)) {
        return c.json(errorBody("bad_request", "defaultEfforts must be an object"), 400);
      }
      for (const [providerId, effort] of Object.entries(body.defaultEfforts)) {
        if (!providerRegistry.has(providerId)) {
          return c.json(errorBody("invalid_provider", `Unknown agent "${providerId}"`), 400);
        }
        if (effort === null || effort === "") {
          db.setRelaySetting(defaultEffortSetting(providerId), "");
          continue;
        }
        if (typeof effort !== "string" || !VALID_REASONING_EFFORTS.has(effort as ReasoningEffort)) {
          return c.json(errorBody("bad_request", `Invalid effort level for "${providerId}"`), 400);
        }
        db.setRelaySetting(defaultEffortSetting(providerId), effort);
      }
    }
    if (body.defaultAutonomy !== undefined) {
      if (!SESSION_AUTONOMY_LEVELS.includes(body.defaultAutonomy)) {
        return c.json(
          errorBody("bad_request", 'defaultAutonomy must be "ask", "auto" or "full"'),
          400
        );
      }
      db.setRelaySetting(DEFAULT_AUTONOMY_SETTING, body.defaultAutonomy);
    }
    return c.json(readAgentSettings());
  });

  app.get("/api/providers", (c) => {
    const payload: ListProvidersResponse = {
      providers: providerRegistry.list().map((provider) => ({
        ...provider,
        isDefault: provider.id === resolveDefaultProviderId()
      })),
      defaultProviderId: resolveDefaultProviderId()
    };
    return c.json(payload);
  });

  app.get("/api/providers/:id/capabilities", async (c) => {
    const providerId = c.req.param("id");
    const refreshRaw = c.req.query("refresh");
    const refresh = refreshRaw === "1" || refreshRaw === "true";
    try {
      const capabilities = await providerControl.getCapabilities(providerId, { refresh });
      return c.json(capabilities);
    } catch (error) {
      if (error instanceof ProviderControlError) {
        return c.json(errorBody(error.code, error.message), error.status);
      }
      const message = error instanceof Error ? error.message : "Capability probe failed";
      return c.json(errorBody("probe_failed", message), 502);
    }
  });

  app.get("/api/providers/:id/status", async (c) => {
    const providerId = c.req.param("id");
    try {
      const status = await providerControl.getStatus(providerId);
      return c.json(status);
    } catch (error) {
      if (error instanceof ProviderControlError) {
        return c.json(errorBody(error.code, error.message), error.status);
      }
      const message = error instanceof Error ? error.message : "Provider status check failed";
      return c.json(errorBody("probe_failed", message), 502);
    }
  });

  app.get("/api/providers/:id/quota", async (c) => {
    const providerId = c.req.param("id");
    const refreshRaw = c.req.query("refresh");
    const refresh = refreshRaw === "1" || refreshRaw === "true";
    try {
      const quota = await providerControl.getQuota(providerId, { refresh });
      return c.json(quota, 200);
    } catch (error) {
      if (error instanceof ProviderControlError) {
        return c.json(errorBody(error.code, error.message), error.status);
      }
      const message = error instanceof Error ? error.message : "Provider quota check failed";
      return c.json(errorBody("probe_failed", message), 502);
    }
  });

  app.post("/api/providers/:id/pool/recycle", async (c) => {
    const providerId = c.req.param("id");
    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return c.json(errorBody("bad_request", "Invalid JSON request body"), 400);
    }
    if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
      return c.json(errorBody("bad_request", "Request body must be a JSON object"), 400);
    }
    const candidate = rawBody as { sessionId?: unknown; all?: unknown };
    if (candidate.sessionId !== undefined && typeof candidate.sessionId !== "string") {
      return c.json(errorBody("bad_request", "sessionId must be a string"), 400);
    }
    if (candidate.all !== undefined && typeof candidate.all !== "boolean") {
      return c.json(errorBody("bad_request", "all must be a boolean"), 400);
    }
    try {
      const result = await providerControl.recyclePool(providerId, {
        ...(typeof candidate.sessionId === "string" ? { sessionId: candidate.sessionId } : {}),
        ...(typeof candidate.all === "boolean" ? { all: candidate.all } : {})
      });
      return c.json(result);
    } catch (error) {
      if (error instanceof ProviderControlError) {
        return c.json(errorBody(error.code, error.message), error.status);
      }
      const message = error instanceof Error ? error.message : "Failed to recycle warm pool";
      return c.json(errorBody("probe_failed", message), 502);
    }
  });

  app.get("/api/providers/:id/settings", async (c) => {
    const providerId = c.req.param("id");
    try {
      const settings = await providerControl.getSettings(providerId);
      return c.json(settings);
    } catch (error) {
      if (error instanceof ProviderControlError) {
        return c.json(errorBody(error.code, error.message), error.status);
      }
      const message = error instanceof Error ? error.message : "Failed to read provider settings";
      return c.json(errorBody("config_rejected", message), 422);
    }
  });

  app.patch("/api/providers/:id/settings", async (c) => {
    const providerId = c.req.param("id");
    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return c.json(errorBody("bad_request", "Invalid JSON request body"), 400);
    }
    if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
      return c.json(errorBody("bad_request", "Settings payload must be a JSON object"), 400);
    }
    const bodyRecord = rawBody as Record<string, unknown>;
    const topKeys = Object.getOwnPropertyNames(bodyRecord);
    const patch =
      topKeys.length === 1 &&
      topKeys[0] === "settings" &&
      bodyRecord.settings !== null &&
      typeof bodyRecord.settings === "object" &&
      !Array.isArray(bodyRecord.settings)
        ? (bodyRecord.settings as Record<string, unknown>)
        : bodyRecord;

    try {
      const updated = await providerControl.updateSettings(providerId, patch);
      return c.json(updated);
    } catch (error) {
      if (error instanceof ProviderControlError) {
        return c.json(errorBody(error.code, error.message), error.status);
      }
      const message = error instanceof Error ? error.message : "Failed to update provider settings";
      return c.json(errorBody("config_rejected", message), 422);
    }
  });

  const hasActiveTurnForRepo = (repoName: string): boolean => {
    for (const activeSessionId of activeTurns.keys()) {
      const detail = db.getSession(activeSessionId);
      if (detail?.session.repoName === repoName) {
        return true;
      }
    }
    return false;
  };

  /**
   * Repo-relative paths this session edited through agent edit tool calls. Sessions on the same
   * repo share one working tree; this keeps each session's review bar to its own edits.
   */
  const sessionEditedPaths = (sessionId: string, repoName: string): string[] => {
    const marker = `/${repoName}/`;
    const found = new Set<string>();
    for (const event of db.listEventsAfter(sessionId, 0)) {
      if (event.type !== "tool_call") {
        continue;
      }
      const payload = event.payload as { kind?: string; path?: string };
      if (payload.kind !== "edit" || typeof payload.path !== "string" || !payload.path) {
        continue;
      }
      let raw = payload.path.replace(/^file:\/\//, "");
      const at = raw.indexOf(marker);
      if (at >= 0) {
        raw = raw.slice(at + marker.length);
      } else if (raw.startsWith("/")) {
        continue;
      }
      raw = raw.replace(/^\.\//, "");
      if (raw && !raw.startsWith("..")) {
        found.add(raw);
      }
    }
    return [...found];
  };

  const respondGitError = (c: Context, error: unknown) => {
    if (error instanceof GitInspectorError) {
      return c.json(errorBody(error.code, error.message), error.status);
    }
    const message = error instanceof Error ? error.message : "Git inspector failed";
    return c.json(errorBody("git_error", message), 500);
  };

  const respondExplorerError = (c: Context, error: unknown) => {
    if (error instanceof RepoExplorerError) {
      return c.json(errorBody(error.code, error.message), error.status);
    }
    const message = error instanceof Error ? error.message : "Explorer operation failed";
    return c.json(errorBody("explorer_error", message), 500);
  };

  app.get("/api/repos/:name/tree", (c) => {
    const repoName = c.req.param("name");
    const relDir = c.req.query("path") ?? "";
    try {
      return c.json(listRepoTree(config.reposRoot, repoName, relDir));
    } catch (error) {
      return respondExplorerError(c, error);
    }
  });

  app.get("/api/repos/:name/file", (c) => {
    const repoName = c.req.param("name");
    const relPath = c.req.query("path") ?? "";
    try {
      return c.json(readRepoFile(config.reposRoot, repoName, relPath));
    } catch (error) {
      return respondExplorerError(c, error);
    }
  });

  app.put("/api/repos/:name/file", async (c) => {
    const repoName = c.req.param("name");
    if (hasActiveTurnForRepo(repoName)) {
      return c.json(
        errorBody("conflict", "Cannot save file while an agent turn is active on this repository"),
        409
      );
    }
    const body = await c.req.json<Partial<SaveRepoFileRequest>>().catch(() => null);
    if (!body || typeof body.path !== "string" || typeof body.content !== "string") {
      return c.json(
        errorBody("bad_request", "Fields 'path' and 'content' must be strings"),
        400
      );
    }
    try {
      return c.json(writeRepoFile(config.reposRoot, repoName, body.path, body.content), 200);
    } catch (error) {
      return respondExplorerError(c, error);
    }
  });

  app.get("/api/resources/file", (c) => {
    const rawZone = c.req.query("zone")?.trim() ?? "";
    const relPath = c.req.query("path") ?? "";
    if (rawZone !== "repos" && rawZone !== "context" && rawZone !== "uploaded_documents") {
      return c.json(
        errorBody("bad_request", 'Query parameter \'zone\' must be "repos", "context", or "uploaded_documents"'),
        400
      );
    }
    try {
      return c.json(readWorkspaceResourceFile(workspaceRoots, rawZone, relPath));
    } catch (error) {
      return respondExplorerError(c, error);
    }
  });

  app.get("/api/repos/:name/git/status", async (c) => {
    const repoName = c.req.param("name");
    const sessionId = c.req.query("sessionId")?.trim() || undefined;
    try {
      const status = await getGitStatus(config.reposRoot, repoName);
      const lastFetchedAt = getRepoLastFetchedAt(config.reposRoot, repoName);
      return c.json({
        ...status,
        ...(lastFetchedAt ? { lastFetchedAt } : {}),
        // Any session on this repo mid-turn blocks stage/revert/commit; the UI mirrors that.
        repoBusy: hasActiveTurnForRepo(repoName),
        ...(sessionId ? { sessionPaths: sessionEditedPaths(sessionId, repoName) } : {})
      });
    } catch (error) {
      return respondGitError(c, error);
    }
  });

  app.post("/api/repos/:name/git/fetch", async (c) => {
    const repoName = c.req.param("name");
    const body = await c.req.json<Partial<GitFetchRequest>>().catch(() => ({} as Partial<GitFetchRequest>));
    try {
      const res = await fetchRepoRemote(
        config.reposRoot,
        repoName,
        {
          remote: typeof body.remote === "string" ? body.remote : undefined,
          force: Boolean(body.force)
        },
        githubBrokerOptions
      );
      return c.json(res, 200);
    } catch (error) {
      return respondGitHubBrokerError(c, error);
    }
  });

  app.post("/api/repos/:name/git/pull", async (c) => {
    const repoName = c.req.param("name");
    const body = await c.req.json<Partial<GitPullRequest>>().catch(() => ({} as Partial<GitPullRequest>));
    if (hasActiveTurnForRepo(repoName)) {
      return c.json(
        errorBody("conflict", "Cannot pull while a turn is active on this repository"),
        409
      );
    }
    try {
      const res = await pullRepoFastForward(
        config.reposRoot,
        repoName,
        {
          remote: typeof body.remote === "string" ? body.remote : undefined
        },
        githubBrokerOptions
      );
      return c.json(res, 200);
    } catch (error) {
      return respondGitHubBrokerError(c, error);
    }
  });

  app.get("/api/repos/:name/git/diff", async (c) => {
    const repoName = c.req.param("name");
    const filePath = c.req.query("path");
    if (!filePath || filePath.trim().length === 0) {
      return c.json(errorBody("invalid_path", "Query parameter 'path' is required"), 400);
    }
    try {
      const diff = await getGitFileDiff(config.reposRoot, repoName, filePath);
      return c.json(diff);
    } catch (error) {
      return respondGitError(c, error);
    }
  });

  app.post("/api/repos/:name/git/revert", async (c) => {
    const repoName = c.req.param("name");
    const body = await c.req.json<GitRevertRequest>().catch(() => null);
    if (!body || typeof body.path !== "string" || body.path.trim().length === 0) {
      return c.json(errorBody("invalid_path", "Field 'path' is required"), 400);
    }
    if (hasActiveTurnForRepo(repoName)) {
      return c.json(
        errorBody("conflict", "Cannot revert file while a turn is active on this repository"),
        409
      );
    }
    try {
      const result = await revertGitFile(config.reposRoot, repoName, body.path);
      return c.json(result, 200);
    } catch (error) {
      return respondGitError(c, error);
    }
  });

  app.post("/api/repos/:name/git/stage", async (c) => {
    const repoName = c.req.param("name");
    const rawBody = await c.req.json<GitStageRequest>().catch(() => ({} as GitStageRequest));
    if (
      rawBody.paths !== undefined &&
      (!Array.isArray(rawBody.paths) || rawBody.paths.some((item) => typeof item !== "string"))
    ) {
      return c.json(errorBody("invalid_path", "Field 'paths' must be an array of strings"), 400);
    }
    if (hasActiveTurnForRepo(repoName)) {
      return c.json(
        errorBody("conflict", "Cannot stage files while a turn is active on this repository"),
        409
      );
    }
    try {
      const result = await stageGitFiles(config.reposRoot, repoName, rawBody.paths);
      return c.json(result, 200);
    } catch (error) {
      return respondGitError(c, error);
    }
  });

  app.post("/api/repos/:name/git/revert-all", async (c) => {
    const repoName = c.req.param("name");
    if (hasActiveTurnForRepo(repoName)) {
      return c.json(
        errorBody("conflict", "Cannot revert files while a turn is active on this repository"),
        409
      );
    }
    try {
      const result = await revertAllGitFiles(config.reposRoot, repoName);
      return c.json(result, 200);
    } catch (error) {
      return respondGitError(c, error);
    }
  });

  const githubBrokerOptions: GitHubBrokerOptions = {
    pat: config.github?.pat,
    apiBaseUrl: config.github?.apiBaseUrl,
    authorName: config.github?.authorName,
    authorEmail: config.github?.authorEmail,
    transport: githubTransport
  };

  const respondGitHubBrokerError = (c: Context, error: unknown) => {
    if (error instanceof GitHubBrokerError) {
      return c.json(errorBody(error.code, error.message), error.status);
    }
    const message = error instanceof Error ? error.message : "GitHub broker failed";
    return c.json(errorBody("git_error", message), 500);
  };

  app.post("/api/repos/clone", async (c) => {
    const body = await c.req.json<CloneRepoRequest>().catch(() => null);
    if (!body || typeof body.url !== "string") {
      return c.json(errorBody("bad_request", "Field 'url' is required"), 400);
    }
    try {
      const res = await cloneGitHubRepo(
        config.reposRoot,
        {
          url: body.url,
          repoName: typeof body.repoName === "string" ? body.repoName : undefined,
          branch: typeof body.branch === "string" ? body.branch : undefined
        },
        githubBrokerOptions
      );
      return c.json(res, 201);
    } catch (error) {
      return respondGitHubBrokerError(c, error);
    }
  });

  app.post("/api/repos/init", async (c) => {
    const body = await c.req.json<InitRepoRequest>().catch(() => null);
    if (!body || typeof body.repoName !== "string") {
      return c.json(errorBody("bad_request", "Field 'repoName' is required"), 400);
    }
    try {
      const res = await initGitHubRepo(
        config.reposRoot,
        {
          repoName: body.repoName,
          defaultBranch: typeof body.defaultBranch === "string" ? body.defaultBranch : undefined,
          createGitHubRepo: Boolean(body.createGitHubRepo),
          privateRepo: body.privateRepo,
          description: typeof body.description === "string" ? body.description : undefined,
          remoteUrl: typeof body.remoteUrl === "string" ? body.remoteUrl : undefined,
          initialCommit: Boolean(body.initialCommit),
          pushInitial: Boolean(body.pushInitial),
          confirmTier2: Boolean(body.confirmTier2)
        },
        githubBrokerOptions
      );
      return c.json(res, 201);
    } catch (error) {
      return respondGitHubBrokerError(c, error);
    }
  });

  app.get("/api/repos/:name/github/status", async (c) => {
    const repoName = c.req.param("name");
    try {
      const status = await getGitHubBrokerStatus(config.reposRoot, repoName, githubBrokerOptions);
      return c.json(status);
    } catch (error) {
      return respondGitHubBrokerError(c, error);
    }
  });

  app.post("/api/repos/:name/github/commit", async (c) => {
    const repoName = c.req.param("name");
    const body = await c.req.json<GitCommitRequest>().catch(() => null);
    if (!body || typeof body.message !== "string") {
      return c.json(errorBody("bad_request", "Field 'message' is required"), 400);
    }
    if (hasActiveTurnForRepo(repoName)) {
      return c.json(
        errorBody("conflict", "Cannot commit while a turn is active on this repository"),
        409
      );
    }
    try {
      const res = await commitRepoChanges(
        config.reposRoot,
        repoName,
        { message: body.message, confirmTier2: Boolean(body.confirmTier2) },
        githubBrokerOptions
      );
      db.recordGitActionAudit({
        repoName,
        action: "commit",
        branch: res.branch,
        outcome: "ok",
        detail: { commitHash: res.commitHash, shortHash: res.shortHash, message: res.message }
      });
      return c.json(res, 200);
    } catch (error) {
      return respondGitHubBrokerError(c, error);
    }
  });

  app.post("/api/repos/:name/github/push", async (c) => {
    const repoName = c.req.param("name");
    const body = await c.req.json<GitPushRequest>().catch(() => null);
    if (!body || typeof body !== "object") {
      return c.json(errorBody("bad_request", "Invalid JSON payload"), 400);
    }
    if (hasActiveTurnForRepo(repoName)) {
      return c.json(
        errorBody("conflict", "Cannot push while a turn is active on this repository"),
        409
      );
    }
    try {
      const res = await pushRepoBranch(
        config.reposRoot,
        repoName,
        {
          remote: typeof body.remote === "string" ? body.remote : undefined,
          branch: typeof body.branch === "string" ? body.branch : undefined,
          setUpstream: body.setUpstream,
          confirmTier2: Boolean(body.confirmTier2)
        },
        githubBrokerOptions
      );
      db.recordGitActionAudit({
        repoName,
        action: "push",
        branch: res.branch,
        outcome: "ok",
        detail: { remote: res.remote, setUpstream: Boolean(body.setUpstream) }
      });
      return c.json(res, 200);
    } catch (error) {
      return respondGitHubBrokerError(c, error);
    }
  });

  app.post("/api/repos/:name/github/pr", async (c) => {
    const repoName = c.req.param("name");
    const body = await c.req.json<UpsertPullRequestRequest>().catch(() => null);
    if (!body || typeof body.title !== "string") {
      return c.json(errorBody("bad_request", "Field 'title' is required"), 400);
    }
    if (hasActiveTurnForRepo(repoName)) {
      return c.json(
        errorBody("conflict", "Cannot open Pull Request while a turn is active on this repository"),
        409
      );
    }
    try {
      const res = await upsertGitHubPullRequest(
        config.reposRoot,
        repoName,
        {
          title: body.title,
          body: typeof body.body === "string" ? body.body : undefined,
          base: typeof body.base === "string" ? body.base : undefined,
          head: typeof body.head === "string" ? body.head : undefined,
          draft: Boolean(body.draft),
          confirmTier2: Boolean(body.confirmTier2)
        },
        githubBrokerOptions
      );
      db.recordGitActionAudit({
        repoName,
        action: "pr",
        branch: res.pullRequest.head,
        outcome: res.action,
        url: res.pullRequest.htmlUrl,
        detail: {
          number: res.pullRequest.number,
          title: res.pullRequest.title,
          base: res.pullRequest.base
        }
      });
      return c.json(res, 200);
    } catch (error) {
      return respondGitHubBrokerError(c, error);
    }
  });

  const knownProviderIds = () => providerRegistry.list().map((p) => p.id);

  const recycleAfterSkillChange = async (affectedProviders?: readonly string[]): Promise<number> => {
    const ids = knownProviderIds();
    const targets =
      !affectedProviders || affectedProviders.length === 0 || affectedProviders.includes("*")
        ? ids
        : ids.filter((id) => affectedProviders.includes(id));
    let recycledCount = 0;
    for (const id of targets) {
      recycledCount += (await activeRuntime?.invalidateByProvider?.(id)) ?? 0;
      providerControl.invalidateCapabilities?.(id);
    }
    return recycledCount;
  };

  const respondSkillsError = (c: Context, error: unknown) => {
    if (error instanceof SkillsManagerError) {
      return c.json(errorBody(error.code, error.message), error.status);
    }
    const message = error instanceof Error ? error.message : "Skills management operation failed";
    return c.json(errorBody("bad_request", message), 400);
  };

  app.get("/api/skills", (c) => {
    const providerId = c.req.query("providerId")?.trim();
    const skillsRoot = config.sandbox?.skillsRoot?.trim();
    const externalSkills = providerId
      ? []
      : discoverExternalSkills({
          skillsRoot,
          agyConfigDir: config.sandbox?.agyConfigDir,
          extraSkillRoots: config.sandbox?.extraSkillRoots
        });
    const payload: ListSkillsResponse = {
      skills: listAllSkills(skillsRoot, providerId ? { providerId } : undefined),
      skillsRootConfigured: Boolean(skillsRoot),
      ...(externalSkills.length > 0 ? { externalSkills } : {})
    };
    return c.json(payload);
  });

  app.post("/api/skills/import-external", async (c) => {
    const body = await c.req.json<Partial<ImportExternalSkillRequest>>().catch(() => null);
    if (!body || typeof body.sourceId !== "string" || typeof body.skillName !== "string") {
      return c.json(errorBody("bad_request", "Fields 'sourceId' and 'skillName' are required"), 400);
    }
    if (
      body.providers !== undefined &&
      (!Array.isArray(body.providers) || body.providers.some((p) => typeof p !== "string"))
    ) {
      return c.json(errorBody("bad_request", "Field 'providers' must be an array of strings"), 400);
    }
    try {
      const skill = importExternalSkill({
        skillsRoot: config.sandbox?.skillsRoot,
        agyConfigDir: config.sandbox?.agyConfigDir,
        extraSkillRoots: config.sandbox?.extraSkillRoots,
        sourceId: body.sourceId,
        skillName: body.skillName,
        providers: body.providers,
        knownProviderIds: knownProviderIds()
      });
      const recycledCount = await recycleAfterSkillChange(skill.providers);
      const payload: ImportExternalSkillResponse = { skill, recycledCount };
      return c.json(payload, 200);
    } catch (error) {
      return respondSkillsError(c, error);
    }
  });

  app.post("/api/skills/preview-github", async (c) => {
    const body = await c.req.json<Partial<PreviewGitHubSkillsRequest>>().catch(() => null);
    if (!body || typeof body.repo !== "string") {
      return c.json(errorBody("bad_request", "Field 'repo' is required"), 400);
    }
    if (body.ref !== undefined && typeof body.ref !== "string") {
      return c.json(errorBody("bad_request", "Field 'ref' must be a string"), 400);
    }
    try {
      const preview = await previewSkillsFromGitHub({
        skillsRoot: config.sandbox?.skillsRoot,
        repo: body.repo,
        ref: body.ref,
        githubPat: config.github?.pat,
        gitCloneImpl: skillsGitCloneImpl
      });
      return c.json(preview);
    } catch (error) {
      return respondSkillsError(c, error);
    }
  });

  app.post("/api/skills/install-github", async (c) => {
    const body = await c.req.json<Partial<InstallGitHubSkillsRequest>>().catch(() => null);
    if (!body || typeof body.repo !== "string") {
      return c.json(errorBody("bad_request", "Field 'repo' is required"), 400);
    }
    if (body.ref !== undefined && typeof body.ref !== "string") {
      return c.json(errorBody("bad_request", "Field 'ref' must be a string"), 400);
    }
    if (
      body.skillNames !== undefined &&
      (!Array.isArray(body.skillNames) || body.skillNames.some((n) => typeof n !== "string"))
    ) {
      return c.json(errorBody("bad_request", "Field 'skillNames' must be an array of strings"), 400);
    }
    if (
      body.providers !== undefined &&
      (!Array.isArray(body.providers) || body.providers.some((p) => typeof p !== "string"))
    ) {
      return c.json(errorBody("bad_request", "Field 'providers' must be an array of strings"), 400);
    }
    try {
      const result = await installSkillsFromGitHub({
        skillsRoot: config.sandbox?.skillsRoot,
        repo: body.repo,
        ref: body.ref,
        skillNames: body.skillNames,
        providers: body.providers,
        knownProviderIds: knownProviderIds(),
        githubPat: config.github?.pat,
        gitCloneImpl: skillsGitCloneImpl
      });
      const recycledCount = await recycleAfterSkillChange(body.providers);
      return c.json({ ...result, recycledCount });
    } catch (error) {
      return respondSkillsError(c, error);
    }
  });

  app.post("/api/skills/sync", async (c) => {
    const body = await c.req.json<Partial<SyncSkillsRequest>>().catch(() => null);
    if (!body || typeof body.repo !== "string") {
      return c.json(errorBody("bad_request", "Field 'repo' is required"), 400);
    }
    if (body.ref !== undefined && typeof body.ref !== "string") {
      return c.json(errorBody("bad_request", "Field 'ref' must be a string"), 400);
    }
    try {
      const result = await syncSkillsFromSource({
        skillsRoot: config.sandbox?.skillsRoot,
        repo: body.repo,
        ref: body.ref,
        knownProviderIds: knownProviderIds(),
        githubPat: config.github?.pat,
        gitCloneImpl: skillsGitCloneImpl
      });
      const affected = Array.from(new Set(result.updated.flatMap((skill) => skill.providers)));
      const recycledCount = await recycleAfterSkillChange(affected);
      return c.json({ ...result, recycledCount });
    } catch (error) {
      return respondSkillsError(c, error);
    }
  });

  app.patch("/api/skills/:name", async (c) => {
    const name = c.req.param("name");
    const body = await c.req.json<Partial<UpdateSkillRequest>>().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return c.json(errorBody("bad_request", "Request body must be a JSON object"), 400);
    }
    if (body.enabled !== undefined && typeof body.enabled !== "boolean") {
      return c.json(errorBody("bad_request", "Field 'enabled' must be a boolean"), 400);
    }
    if (
      body.providers !== undefined &&
      (!Array.isArray(body.providers) || body.providers.some((p) => typeof p !== "string"))
    ) {
      return c.json(errorBody("bad_request", "Field 'providers' must be an array of strings"), 400);
    }
    try {
      const before = listAllSkills(config.sandbox?.skillsRoot).find((item) => item.name === name);
      const skill = updateSkillSettings({
        skillsRoot: config.sandbox?.skillsRoot,
        name,
        enabled: body.enabled,
        providers: body.providers,
        knownProviderIds: knownProviderIds()
      });
      const affected = Array.from(
        new Set([...(before?.providers ?? []), ...skill.providers])
      );
      const recycledCount = await recycleAfterSkillChange(affected);
      const payload: UpdateSkillResponse = { skill, recycledCount };
      return c.json(payload);
    } catch (error) {
      return respondSkillsError(c, error);
    }
  });

  app.delete("/api/skills/:name", async (c) => {
    const name = c.req.param("name");
    try {
      const before = listAllSkills(config.sandbox?.skillsRoot).find((item) => item.name === name);
      removeSkill({
        skillsRoot: config.sandbox?.skillsRoot,
        name,
        knownProviderIds: knownProviderIds()
      });
      const recycledCount = await recycleAfterSkillChange(before?.providers);
      const payload: DeleteSkillResponse = { deleted: true, name, recycledCount };
      return c.json(payload);
    } catch (error) {
      return respondSkillsError(c, error);
    }
  });

  app.get("/api/resources", (c) => {
    const zone = c.req.query("zone");
    const subPath = c.req.query("path");
    try {
      const payload = listWorkspaceResources(workspaceRoots, zone, subPath);
      return c.json(payload);
    } catch (error) {
      if (error instanceof ResourcePathError) {
        return c.json(
          errorBody(error.notFound ? "not_found" : "invalid_resource", error.message),
          error.notFound ? 404 : 400
        );
      }
      const message = error instanceof Error ? error.message : "Failed to list resources";
      return c.json(errorBody("invalid_resource", message), 400);
    }
  });

  const maxFileBytes = config.documents?.maxFileBytes ?? DEFAULT_DOC_MAX_FILE_BYTES;
  const maxTotalBytes = config.documents?.maxTotalBytes ?? DEFAULT_DOC_MAX_TOTAL_BYTES;

  const respondDocumentError = (c: Context, error: unknown) => {
    if (error instanceof DocumentLibraryError) {
      return c.json(errorBody(error.code, error.message), error.status);
    }
    const message = error instanceof Error ? error.message : "Document library operation failed";
    return c.json(errorBody("bad_request", message), 400);
  };

  app.get("/api/documents", (c) => {
    const rawQuery = c.req.query("q")?.trim() ?? "";
    const rawZone = c.req.query("zone")?.trim();
    const rawArchived = c.req.query("archived")?.trim();
    let zone: DocumentZone | undefined;
    if (rawZone) {
      if (rawZone !== "originals" && rawZone !== "notes" && rawZone !== "tasks") {
        return c.json(errorBody("bad_request", `Invalid document zone "${rawZone}"`), 400);
      }
      // "originals" is the legacy name of tasks.
      zone = rawZone === "originals" ? "tasks" : rawZone;
    }

    let archived: DocumentArchiveFilter = "active";
    if (rawArchived) {
      if (rawArchived !== "active" && rawArchived !== "archived" && rawArchived !== "all") {
        return c.json(errorBody("bad_request", `Invalid archived filter "${rawArchived}"`), 400);
      }
      archived = rawArchived;
    }

    const documents = rawQuery
      ? db.searchDocuments(rawQuery, { zone, archived })
      : db.listDocuments({ zone, archived });

    const payload: ListDocumentsResponse = {
      documents,
      totalBytes: db.getTotalDocumentBytes(),
      maxFileBytes,
      maxTotalBytes
    };
    return c.json(payload);
  });

  const taskImageRef = (name: string): TaskImageRef => {
    const file = resolveTaskImage(workspaceRoots.uploadedDocsRoot, name);
    let sizeBytes: number | undefined;
    try {
      sizeBytes = file ? fs.statSync(file).size : undefined;
    } catch {
      sizeBytes = undefined;
    }
    return {
      name,
      url: `/api/tasks/images/${encodeURIComponent(name)}`,
      ...(sizeBytes !== undefined ? { sizeBytes } : {})
    };
  };

  const parseUploadedImageNames = (rawValues: string[], pattern: RegExp): string[] => {
    const out: string[] = [];
    for (const raw of rawValues) {
      const trimmed = raw.trim();
      if (!trimmed) {
        continue;
      }
      if (trimmed.startsWith("[")) {
        try {
          const parsed = JSON.parse(trimmed);
          if (Array.isArray(parsed)) {
            for (const item of parsed) {
              if (typeof item === "string" && pattern.test(item.trim())) {
                out.push(item.trim());
              }
            }
            continue;
          }
        } catch {
          // Fall through to comma-separated parsing.
        }
      }
      for (const part of trimmed.split(",")) {
        const cleaned = part.trim();
        if (cleaned && pattern.test(cleaned)) {
          out.push(cleaned);
        }
      }
    }
    return Array.from(new Set(out)).slice(0, MAX_TASK_IMAGES);
  };

  // Upload a task (PRD, Markdown, into tasks/) or a note (anything, into notes/).
  // `/api/documents/originals` is kept as a legacy alias of `/api/documents/upload`.
  const handleDocumentUpload = async (c: Context) => {
    const contentType = c.req.header("content-type") ?? "";
    const rawClone = c.req.raw.clone();

    let filename = "";
    let mimeType = "";
    let buffer: Buffer | null = null;
    let folder: string | undefined;
    let title: string | undefined;
    let caption: string | undefined;
    let kind: "task" | "note" = "note";
    let rawImages: string[] = [];

    try {
      const formData = await c.req.formData();
      void rawClone.body?.cancel().catch(() => {});

      const fileEntry = formData.get("file");
      if (!fileEntry || typeof fileEntry === "string") {
        return c.json(errorBody("bad_request", "Multipart field 'file' is required"), 400);
      }
      if (fileEntry.size > maxFileBytes) {
        return c.json(
          errorBody(
            "payload_too_large",
            `File size (${fileEntry.size} bytes) exceeds limit of ${maxFileBytes} bytes`
          ),
          413
        );
      }
      const rawFolder = formData.get("folder");
      const rawTitle = formData.get("title");
      const rawCaption = formData.get("caption");
      kind = formData.get("kind") === "task" ? "task" : "note";
      folder = typeof rawFolder === "string" ? rawFolder : undefined;
      title = typeof rawTitle === "string" ? rawTitle : undefined;
      caption = typeof rawCaption === "string" ? rawCaption : undefined;
      rawImages = formData.getAll("images").filter((item): item is string => typeof item === "string");
      filename = typeof (fileEntry as File).name === "string" ? (fileEntry as File).name : "";
      mimeType = fileEntry.type;
      buffer = Buffer.from(await fileEntry.arrayBuffer());
    } catch {
      if (!contentType.toLowerCase().includes("multipart/form-data")) {
        void rawClone.body?.cancel().catch(() => {});
        return c.json(errorBody("bad_request", "Expected multipart/form-data upload body"), 400);
      }
      try {
        const rawBuf = Buffer.from(await rawClone.arrayBuffer());
        const parsed = parseMultipartBuffer(rawBuf, contentType);
        if (!parsed.file) {
          return c.json(errorBody("bad_request", "Multipart field 'file' is required"), 400);
        }
        filename = parsed.file.name;
        mimeType = parsed.file.type;
        buffer = parsed.file.buffer;
        folder = parsed.fields.folder;
        title = parsed.fields.title;
        caption = parsed.fields.caption;
        kind = parsed.fields.kind === "task" ? "task" : "note";
        rawImages = typeof parsed.fields.images === "string" ? [parsed.fields.images] : [];
      } catch (fallbackError) {
        return respondDocumentError(c, fallbackError);
      }
    }

    if (!buffer) {
      return c.json(errorBody("bad_request", "Multipart field 'file' is required"), 400);
    }

    try {
      // Markdown notes go through the versioned notes repo, so they stay editable with history.
      if (kind === "note" && filename.toLowerCase().endsWith(".md")) {
        const notePath = [folder?.trim().replace(/^\/+|\/+$/g, ""), filename]
          .filter((part) => part)
          .join("/");
        if (db.getDocumentByRelativePath(`notes/${notePath}`)) {
          return c.json(errorBody("conflict", `A file already exists at "notes/${notePath}"`), 409);
        }
        if (buffer.length > maxFileBytes) {
          return c.json(errorBody("payload_too_large", "File too large"), 413);
        }
        const markdownText = buffer.toString("utf8");
        const requestedNoteImages = parseUploadedImageNames(rawImages, NOTE_IMAGE_NAME);
        const mergedNoteImages =
          requestedNoteImages.length > 0
            ? Array.from(
                new Set([...parseNoteFrontMatterImages(markdownText).images, ...requestedNoteImages])
              ).slice(0, MAX_NOTE_IMAGES)
            : undefined;
        const saved = await saveLivingNote({
          db,
          uploadedDocsRoot: workspaceRoots.uploadedDocsRoot,
          notePath,
          content: markdownText,
          title,
          commitMessage: `Upload ${notePath}`,
          images: mergedNoteImages
        });
        storageService.enqueue("adb_index_document", { target: saved.document.id });
        return c.json(
          {
            document: saved.document,
            totalBytes: db.getTotalDocumentBytes(),
            maxFileBytes,
            maxTotalBytes,
            ...(saved.images && saved.images.length > 0 ? { images: saved.images } : {})
          },
          201
        );
      }
      const { document, totalBytes } = uploadOriginalDocument({
        db,
        uploadedDocsRoot: workspaceRoots.uploadedDocsRoot,
        kind,
        filename,
        mimeType,
        folder,
        title,
        caption,
        buffer,
        maxFileBytes,
        maxTotalBytes
      });
      let taskImages: TaskImageRef[] = [];
      let responseDoc = document;
      if (kind === "task") {
        // An uploaded PRD becomes a task (draft until "Run automatically" is ticked).
        const task = registerTaskFile(db, workspaceRoots.uploadedDocsRoot, document.relativePath);
        const requestedTaskImages = parseUploadedImageNames(rawImages, TASK_IMAGE_NAME);
        if (requestedTaskImages.length > 0) {
          const existing = readTask(workspaceRoots.uploadedDocsRoot, task);
          const merged = Array.from(new Set([...existing.images, ...requestedTaskImages])).slice(0, MAX_TASK_IMAGES);
          const taskFields: TaskFields = {
            title: task.title,
            agent: task.agent,
            model: task.model,
            repo: task.repo,
            branch: task.branch,
            context: task.context,
            labels: task.labels,
            verify: task.verify,
            autonomy: task.autonomy
          };
          saveTaskFile(db, workspaceRoots.uploadedDocsRoot, task, taskFields, existing.body, merged);
          responseDoc = db.getDocumentByRelativePath(document.relativePath)?.document ?? document;
          taskImages = readTask(workspaceRoots.uploadedDocsRoot, task).images.map(taskImageRef);
        }
      }
      storageService.enqueue("adb_index_document", { target: document.id });

      return c.json(
        {
          document: responseDoc,
          totalBytes: kind === "task" ? db.getTotalDocumentBytes() : totalBytes,
          maxFileBytes,
          maxTotalBytes,
          ...(taskImages.length > 0 ? { images: taskImages } : {})
        },
        201
      );
    } catch (error) {
      if (error instanceof NoteError) {
        return c.json(errorBody(error.code, error.message), error.status);
      }
      return respondDocumentError(c, error);
    }
  };
  app.post("/api/documents/upload", handleDocumentUpload);

  // ---- PRD tasks -------------------------------------------------------------------------
  const parseTaskFields = (raw: unknown): { ok: true; fields: TaskFields } | { ok: false; message: string } => {
    if (!isPlainRecord(raw)) {
      return { ok: false, message: "fields must be an object" };
    }
    const text = (value: unknown, max: number): string | null => {
      if (value === null || value === undefined) {
        return null;
      }
      if (typeof value !== "string") {
        throw new Error("Expected text");
      }
      const trimmed = value.trim();
      if (trimmed.length > max || trimmed.includes("\0")) {
        throw new Error("Value too long");
      }
      return trimmed.length > 0 ? trimmed : null;
    };
    const list = (value: unknown, maxItems: number, maxLen: number): string[] => {
      if (value === undefined || value === null) {
        return [];
      }
      if (!Array.isArray(value) || value.length > maxItems) {
        throw new Error("Expected a short list");
      }
      return Array.from(new Set(value.map((item) => text(item, maxLen)).filter((item): item is string => Boolean(item))));
    };
    try {
      const title = text(raw.title, 120);
      if (!title) {
        return { ok: false, message: "A task needs a title" };
      }
      const agent = text(raw.agent, 40);
      if (agent && !providerRegistry.has(agent)) {
        return { ok: false, message: `Unknown agent "${agent}"` };
      }
      const repo = text(raw.repo, 100);
      if (repo) {
        try {
          resolveRepoPath(config.reposRoot, repo);
        } catch {
          return { ok: false, message: `Unknown repository "${repo}"` };
        }
      }
      const model = text(raw.model, 128);
      if (model && !MODEL_ID_REGEX.test(model)) {
        return { ok: false, message: `Invalid model "${model}"` };
      }
      const branch = text(raw.branch, 120);
      if (branch && !/^[A-Za-z0-9._/-]+$/.test(branch)) {
        return { ok: false, message: `Invalid branch name "${branch}"` };
      }
      const verify = raw.verify === "screenshots" || raw.verify === "video" ? raw.verify : "none";
      const autonomy = raw.autonomy === "auto_edits" || raw.autonomy === "full" ? raw.autonomy : "ask";
      return {
        ok: true,
        fields: {
          title,
          agent,
          model,
          repo,
          branch,
          context: list(raw.context, 10, 200),
          labels: list(raw.labels, 12, 32),
          verify,
          autonomy,
          ...(typeof raw.autoBrief === "boolean" ? { autoBrief: raw.autoBrief } : {})
        }
      };
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : "Invalid task fields" };
    }
  };

  const taskResponse = (task: TaskRecord): GetTaskResponse => {
    const file = readTask(workspaceRoots.uploadedDocsRoot, task);
    return {
      task,
      body: file.body,
      runs: db.listTaskRuns(task.id),
      verifications: db.listVerificationJobs({ taskId: task.id }),
      images: file.images.map(taskImageRef)
    };
  };

  const parseTaskImages = (raw: unknown): string[] =>
    Array.isArray(raw) ? raw.filter((item): item is string => typeof item === "string" && TASK_IMAGE_NAME.test(item)) : [];

  const handleLibraryImageUpload = async (
    c: Context,
    saveImageFn: (docsRoot: string, buffer: Buffer, extension: string) => string,
    refFn: (name: string) => TaskImageRef | NoteImageRef
  ) => {
    const contentType = (c.req.header("content-type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
    if (!contentType.startsWith("image/")) {
      return c.json(errorBody("bad_request", "Expected an image/* body"), 400);
    }
    try {
      const buffer = await readBoundedRequestBuffer(c.req.raw, MAX_RAW_UPLOAD_BYTES);
      const optimized = await attachmentStore.optimizeAndHashUpload({
        buffer,
        filename: c.req.header("x-filename")?.trim() || "pasted-image",
        declaredMime: contentType
      });
      const name = saveImageFn(workspaceRoots.uploadedDocsRoot, optimized.buffer, optimized.extension);
      const payload: UploadTaskImageResponse | UploadNoteImageResponse = { image: refFn(name) };
      return c.json(payload, 201);
    } catch (error) {
      if (error instanceof DocumentLibraryError) {
        return respondDocumentError(c, error);
      }
      if (error instanceof NoteError) {
        return respondNoteError(c, error);
      }
      return respondAttachmentError(c, error);
    }
  };

  const serveHashedLibraryImage = (
    c: Context,
    resolveImageFn: (docsRoot: string, name: string) => string | null
  ) => {
    const name = c.req.param("name");
    if (!name) {
      return c.json(errorBody("not_found", "Image not found"), 404);
    }
    const file = resolveImageFn(workspaceRoots.uploadedDocsRoot, name);
    if (!file || !fs.existsSync(file)) {
      return c.json(errorBody("not_found", "Image not found"), 404);
    }
    const ext = name.split(".").pop()!;
    const mime = ext === "jpg" || ext === "jpeg" ? "image/jpeg" : `image/${ext}`;
    return new Response(new Uint8Array(fs.readFileSync(file)), {
      status: 200,
      headers: {
        "Content-Type": mime,
        "Cache-Control": "private, max-age=31536000, immutable",
        "X-Content-Type-Options": "nosniff"
      }
    });
  };

  /** Paste an image into a PRD: optimized like chat images, stored once by content hash. */
  app.post("/api/tasks/images", (c) => handleLibraryImageUpload(c, saveTaskImage, taskImageRef));

  app.get("/api/tasks/images/:name", (c) => serveHashedLibraryImage(c, resolveTaskImage));

  app.get("/api/tasks", (c) => {
    const payload: ListTasksResponse = { tasks: db.listTasks() };
    return c.json(payload);
  });

  app.get("/api/tasks/template", () => {
    return new Response(buildPrdTemplate(), {
      status: 200,
      headers: {
        "Content-Type": "text/markdown; charset=utf-8",
        "Content-Disposition": 'attachment; filename="prd-template.md"',
        "X-Content-Type-Options": "nosniff"
      }
    });
  });

  app.post("/api/tasks", async (c) => {
    const body = await c.req.json<Partial<SaveTaskRequest>>().catch(() => null);
    const parsed = parseTaskFields(body?.fields);
    if (!parsed.ok) {
      return c.json(errorBody("bad_request", parsed.message), 400);
    }
    const markdown = typeof body?.body === "string" ? body.body : PRD_TEMPLATE_BODY;
    const task = createTaskFile(db, workspaceRoots.uploadedDocsRoot, parsed.fields, markdown, parseTaskImages(body?.images));
    const taskDoc = db.getDocumentByRelativePath(task.path);
    if (taskDoc) {
      storageService.enqueue("adb_index_document", { target: taskDoc.document.id });
    }
    return c.json(taskResponse(task), 201);
  });

  app.get("/api/tasks/:id", (c) => {
    const task = db.getTask(c.req.param("id"));
    if (!task) {
      return c.json(errorBody("not_found", "Task not found"), 404);
    }
    try {
      return c.json(taskResponse(task));
    } catch (error) {
      return respondDocumentError(c, error);
    }
  });

  app.put("/api/tasks/:id", async (c) => {
    const task = db.getTask(c.req.param("id"));
    if (!task) {
      return c.json(errorBody("not_found", "Task not found"), 404);
    }
    if (isTaskLocked(task.state)) {
      const message =
        task.state === "done"
          ? "Completed tasks are read-only. Duplicate this task to make changes."
          : "Stop this task before editing it.";
      return c.json(errorBody("conflict", message), 409);
    }
    const body = await c.req.json<Partial<SaveTaskRequest>>().catch(() => null);
    const parsed = parseTaskFields(body?.fields);
    if (!parsed.ok || typeof body?.body !== "string") {
      return c.json(errorBody("bad_request", parsed.ok ? "body must be Markdown text" : parsed.message), 400);
    }
    const saved = saveTaskFile(db, workspaceRoots.uploadedDocsRoot, task, parsed.fields, body.body, parseTaskImages(body.images));
    const savedDoc = db.getDocumentByRelativePath(saved.path);
    if (savedDoc) {
      storageService.enqueue("adb_index_document", { target: savedDoc.document.id });
    }
    // A task that failed on its settings (e.g. no repository) never reached the agent. Saving the fix
    // with "Run automatically" on queues it again, instead of leaving the old error in place.
    const lastRun = db.listTaskRuns(saved.id)[0];
    if (
      saved.autoRun &&
      saved.state === "failed" &&
      lastRun &&
      lastRun.sessionId === null &&
      !taskRunnerProxy.isRunning(saved.id)
    ) {
      return c.json(taskResponse(taskRunnerProxy.runAgain(saved.id) ?? saved));
    }
    return c.json(taskResponse(saved));
  });

  app.patch("/api/tasks/:id", async (c) => {
    const body = await c.req.json<Partial<UpdateTaskRequest>>().catch(() => null);
    if (!body || (typeof body.autoRun !== "boolean" && typeof body.archived !== "boolean")) {
      return c.json(errorBody("bad_request", "autoRun or archived must be true or false"), 400);
    }
    const existing = db.getTask(c.req.param("id"));
    if (!existing) {
      return c.json(errorBody("not_found", "Task not found"), 404);
    }
    if (body.archived === true && (existing.state === "running" || existing.state === "blocked")) {
      return c.json(errorBody("conflict", "Stop the task before archiving it"), 409);
    }
    let updated: TaskRecord | null = existing;
    if (typeof body.autoRun === "boolean") {
      updated = db.setTaskAutoRun(existing.id, body.autoRun);
      if (updated) {
        taskRunnerProxy.handleTaskChanged(updated);
      }
    }
    if (typeof body.archived === "boolean") {
      updated = db.setTaskArchived(existing.id, body.archived);
      const taskDoc = db.getDocumentByRelativePath(existing.path);
      if (taskDoc) {
        storageService.enqueue("adb_index_document", { target: taskDoc.document.id });
      }
    }
    return c.json({ task: db.getTask(existing.id) ?? updated });
  });

  app.post("/api/tasks/:id/stop", async (c) => {
    if (!db.getTask(c.req.param("id"))) {
      return c.json(errorBody("not_found", "Task not found"), 404);
    }
    const task = await taskRunnerProxy.stop(c.req.param("id"));
    return c.json({ task });
  });

  app.post("/api/tasks/:id/run", (c) => {
    const task = db.getTask(c.req.param("id"));
    if (!task) {
      return c.json(errorBody("not_found", "Task not found"), 404);
    }
    if (taskRunnerProxy.isRunning(task.id)) {
      return c.json(errorBody("conflict", "This task is already running"), 409);
    }
    return c.json({ task: taskRunnerProxy.runAgain(task.id) });
  });

  app.delete("/api/tasks/:id", (c) => {
    const task = db.getTask(c.req.param("id"));
    if (!task) {
      return c.json(errorBody("not_found", "Task not found"), 404);
    }
    if (task.state === "running" || task.state === "blocked") {
      return c.json(errorBody("conflict", "Stop the task before deleting it"), 409);
    }
    const existingTaskDoc = db.getDocumentByRelativePath(task.path);
    deleteTaskFile(db, workspaceRoots.uploadedDocsRoot, task);
    if (existingTaskDoc) {
      storageService.enqueue("adb_unindex_document", { target: existingTaskDoc.document.id });
    }
    return c.json({ deleted: true, id: task.id });
  });
  app.post("/api/documents/originals", handleDocumentUpload);

  app.get("/api/documents/:id/content", (c) => {
    const id = c.req.param("id");
    const stored = db.getDocumentById(id);
    if (!stored) {
      return c.json(errorBody("not_found", "Document not found"), 404);
    }

    const wantRaw = c.req.query("raw") === "1";
    if (wantRaw) {
      try {
        const hostPath = resolveStoredDocumentHostPath(
          workspaceRoots.uploadedDocsRoot,
          stored.document
        );
        const bytes = fs.readFileSync(hostPath);
        return new Response(bytes, {
          status: 200,
          headers: {
            "Content-Type": stored.document.mimeType,
            "X-Content-Type-Options": "nosniff"
          }
        });
      } catch (error) {
        return respondDocumentError(c, error);
      }
    }

    const preview = buildDocumentPreview(stored.document, stored.extractedText);
    const payload: GetDocumentContentResponse = {
      document: stored.document,
      ...preview
    };
    return c.json(payload);
  });

  const respondNoteError = (c: Context, error: unknown) => {
    if (error instanceof NoteError) {
      return c.json(errorBody(error.code, error.message), error.status);
    }
    const message = error instanceof Error ? error.message : "Living note operation failed";
    return c.json(errorBody("bad_request", message), 400);
  };

  const extractNotesRoutePath = (requestPath: string): string => {
    const prefix = "/api/documents/notes/";
    if (!requestPath.startsWith(prefix)) {
      return "";
    }
    return decodeURIComponent(requestPath.slice(prefix.length));
  };

  app.delete("/api/documents/notes/*", async (c) => {
    const notePath = extractNotesRoutePath(c.req.path);
    try {
      const existingNote = db.getDocumentByRelativePath(`notes/${notePath.replace(/^notes\//, "")}`);
      const result = await deleteLivingNote({
        db,
        uploadedDocsRoot: workspaceRoots.uploadedDocsRoot,
        notePath
      });
      if (existingNote) {
        storageService.enqueue("adb_unindex_document", { target: existingNote.document.id });
      }
      return c.json(result, 200);
    } catch (error) {
      return respondNoteError(c, error);
    }
  });

  app.patch("/api/documents/:id", async (c) => {
    const id = c.req.param("id");
    const body = await c.req.json<Partial<ArchiveDocumentRequest>>().catch(() => null);
    if (!body || typeof body.archived !== "boolean") {
      return c.json(errorBody("bad_request", "Field 'archived' must be true or false"), 400);
    }
    const existing = db.getDocumentById(id);
    if (!existing) {
      return c.json(errorBody("not_found", "Document not found"), 404);
    }
    if (body.archived) {
      const linkedTask = db.getTaskByPath(existing.document.relativePath);
      if (linkedTask && (linkedTask.state === "running" || linkedTask.state === "blocked")) {
        return c.json(errorBody("conflict", "Stop the running task before archiving it"), 409);
      }
    }
    const document = db.setDocumentArchived(id, body.archived);
    if (!document) {
      return c.json(errorBody("not_found", "Document not found"), 404);
    }
    storageService.enqueue("adb_index_document", { target: document.id });
    const payload: ArchiveDocumentResponse = { document };
    return c.json(payload, 200);
  });

  app.delete("/api/documents/:id", (c) => {
    const id = c.req.param("id");
    const existing = db.getDocumentById(id);
    if (!existing) {
      return c.json(errorBody("not_found", "Document not found"), 404);
    }
    if (existing.document.zone === "tasks") {
      const linkedTask = db.getTaskByPath(existing.document.relativePath);
      if (linkedTask) {
        if (linkedTask.state === "running" || linkedTask.state === "blocked") {
          return c.json(errorBody("conflict", "Stop the task before deleting it"), 409);
        }
        try {
          deleteTaskFile(db, workspaceRoots.uploadedDocsRoot, linkedTask);
          storageService.enqueue("adb_unindex_document", { target: id });
          const payload: DeleteDocumentResponse = {
            deleted: true,
            id,
            totalBytes: db.getTotalDocumentBytes()
          };
          return c.json(payload, 200);
        } catch (error) {
          return respondDocumentError(c, error);
        }
      }
    }
    try {
      const result = deleteOriginalDocument(db, workspaceRoots.uploadedDocsRoot, id);
      storageService.enqueue("adb_unindex_document", { target: result.id });
      const payload: DeleteDocumentResponse = {
        deleted: true,
        id: result.id,
        totalBytes: result.totalBytes
      };
      return c.json(payload, 200);
    } catch (error) {
      return respondDocumentError(c, error);
    }
  });

  app.get("/api/artifacts", (c) => {
    const sessionId = c.req.query("sessionId")?.trim() || undefined;
    const query = c.req.query("query")?.trim() || undefined;
    const rawKind = c.req.query("kind")?.trim() || undefined;
    const rawLimit = c.req.query("limit");

    let kind: ArtifactKind | undefined;
    if (rawKind !== undefined) {
      if (!(ARTIFACT_KINDS as readonly string[]).includes(rawKind)) {
        return c.json(
          errorBody(
            "bad_request",
            `Query parameter 'kind' must be one of: ${ARTIFACT_KINDS.map((k) => `"${k}"`).join(", ")}`
          ),
          400
        );
      }
      kind = rawKind as ArtifactKind;
    }

    let limit: number | undefined;
    if (rawLimit !== undefined) {
      if (!/^\d+$/.test(rawLimit.trim()) || Number(rawLimit.trim()) < 1) {
        return c.json(errorBody("bad_request", "Query parameter 'limit' must be a positive integer"), 400);
      }
      limit = Math.min(200, Number(rawLimit.trim()));
    }

    const artifacts = db.listArtifacts({ sessionId, query, kind, limit });
    const payload: ListArtifactsResponse = { artifacts };
    return c.json(payload);
  });

  /**
   * Plan 34: download (or, for safe types, preview inline) the file behind an `output` artifact.
   * Other artifact kinds download their captured text. Script-capable types (HTML, SVG…) are
   * always sent as attachments, with a sandboxing CSP.
   */
  app.get("/api/artifacts/:id/download", async (c) => {
    const artifact = db.getArtifact(c.req.param("id"));
    if (!artifact) {
      return c.json(errorBody("not_found", "Artifact not found"), 404);
    }
    const wantsInline = c.req.query("inline") === "1";
    const safeHeaders = {
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'",
      "Cache-Control": "private, no-store"
    };

    if (artifact.kind !== "output") {
      const fileName =
        artifact.filePath?.split("/").pop() ||
        `${artifact.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "artifact"}.md`;
      return new Response(artifact.content, {
        status: 200,
        headers: {
          ...safeHeaders,
          "Content-Type": "text/markdown; charset=utf-8",
          "Content-Disposition": contentDispositionHeader("attachment", fileName)
        }
      });
    }

    let hostPath: string;
    try {
      let repoPath: string | null = null;
      if (artifact.location === "repo" && artifact.repoName) {
        try {
          repoPath = resolveRepoPath(config.reposRoot, artifact.repoName);
        } catch {
          repoPath = null;
        }
      }
      hostPath = resolveOutputArtifactFile(artifact, { outputsRoot: sessionOutputsRoot, repoPath });
    } catch (error) {
      if (error instanceof SessionOutputsError) {
        return c.json(
          errorBody(error.status === 410 ? "gone" : error.status === 404 ? "not_found" : "bad_request", error.message),
          error.status
        );
      }
      throw error;
    }

    const stat = await fs.promises.stat(hostPath);
    const fileName = path.posix.basename(artifact.filePath ?? "download");
    const mimeType = artifact.mimeType ?? guessMimeType(fileName);
    const inline = wantsInline && isInlineSafeMimeType(mimeType);
    const nodeStream = fs.createReadStream(hostPath);
    const body = Readable.toWeb(nodeStream) as unknown as ReadableStream<Uint8Array>;
    // Chrome's PDF viewer refuses to render under a `sandbox` CSP; PDFs can't script the page.
    const { "Content-Security-Policy": sandboxCsp, ...baseHeaders } = safeHeaders;
    return new Response(body, {
      status: 200,
      headers: {
        ...baseHeaders,
        ...(inline && mimeType === "application/pdf" ? {} : { "Content-Security-Policy": sandboxCsp }),
        "Content-Type": inline ? mimeType : mimeType.startsWith("text/") ? `${mimeType}; charset=utf-8` : mimeType,
        "Content-Length": String(stat.size),
        "Content-Disposition": contentDispositionHeader(inline ? "inline" : "attachment", fileName)
      }
    });
  });

  app.delete("/api/artifacts/:id", (c) => {
    const id = c.req.param("id");
    const deleted = db.deleteArtifact(id);
    if (!deleted) {
      return c.json(errorBody("not_found", "Artifact not found"), 404);
    }
    const payload: DeleteArtifactResponse = {
      deleted: true,
      id
    };
    return c.json(payload, 200);
  });

  app.get("/api/documents/notes-history", async (c) => {
    const notePath = c.req.query("path");
    if (!notePath || notePath.trim().length === 0) {
      return c.json(errorBody("bad_request", "Query parameter 'path' is required"), 400);
    }
    try {
      const history = await getNoteHistory(workspaceRoots.uploadedDocsRoot, notePath);
      return c.json(history);
    } catch (error) {
      return respondNoteError(c, error);
    }
  });

  app.get("/api/documents/notes-diff", async (c) => {
    const notePath = c.req.query("path");
    const commitHash = c.req.query("commit")?.trim() || undefined;
    if (!notePath || notePath.trim().length === 0) {
      return c.json(errorBody("bad_request", "Query parameter 'path' is required"), 400);
    }
    try {
      const diff = await getNoteDiff(workspaceRoots.uploadedDocsRoot, notePath, commitHash);
      return c.json(diff);
    } catch (error) {
      return respondNoteError(c, error);
    }
  });

  app.post("/api/documents/notes-revert", async (c) => {
    const body = await c.req.json<RevertNoteRequest>().catch(() => null);
    if (!body || typeof body.path !== "string" || body.path.trim().length === 0) {
      return c.json(errorBody("bad_request", "Field 'path' is required"), 400);
    }
    const commitHash =
      typeof body.commitHash === "string" && body.commitHash.trim().length > 0
        ? body.commitHash.trim()
        : undefined;
    try {
      const reverted = await revertLivingNote({
        db,
        uploadedDocsRoot: workspaceRoots.uploadedDocsRoot,
        notePath: body.path,
        commitHash
      });
      storageService.enqueue("adb_index_document", { target: reverted.document.id });
      return c.json(reverted, 200);
    } catch (error) {
      return respondNoteError(c, error);
    }
  });

  /** Paste/upload an image alongside a living note: optimized and stored by content hash. */
  app.post("/api/documents/notes/images", (c) =>
    handleLibraryImageUpload(c, saveNoteImage, (name) => buildNoteImageRef(workspaceRoots.uploadedDocsRoot, name))
  );

  app.get("/api/documents/notes/images/:name", (c) => serveHashedLibraryImage(c, resolveNoteImage));

  app.get("/api/documents/notes/*", async (c) => {
    const notePath = extractNotesRoutePath(c.req.path);
    try {
      const note = await getLivingNote(db, workspaceRoots.uploadedDocsRoot, notePath);
      return c.json(note);
    } catch (error) {
      return respondNoteError(c, error);
    }
  });

  app.put("/api/documents/notes/*", async (c) => {
    const notePath = extractNotesRoutePath(c.req.path);
    const body = await c.req.json<SaveNoteRequest>().catch(() => null);
    if (!body || typeof body.content !== "string") {
      return c.json(errorBody("bad_request", "Field 'content' must be a string"), 400);
    }
    const requestedImages = Array.isArray(body.images)
      ? body.images.filter((item): item is string => typeof item === "string" && NOTE_IMAGE_NAME.test(item))
      : undefined;
    try {
      const saved = await saveLivingNote({
        db,
        uploadedDocsRoot: workspaceRoots.uploadedDocsRoot,
        notePath,
        content: body.content,
        title: typeof body.title === "string" ? body.title : undefined,
        commitMessage: typeof body.commitMessage === "string" ? body.commitMessage : undefined,
        images: requestedImages
      });
      storageService.enqueue("adb_index_document", { target: saved.document.id });
      return c.json(saved, 200);
    } catch (error) {
      return respondNoteError(c, error);
    }
  });

  app.get("/api/sessions", (c) => {
    // Empty "new chat" sessions stay out of the list until their first prompt (Antigravity-style).
    const includeEmpty = c.req.query("includeEmpty") === "1";
    const payload: ListSessionsResponse = {
      sessions: db.listSessions({ nonEmptyOnly: !includeEmpty }).map((session) =>
        session.taskId ? { ...session, taskState: db.getTask(session.taskId)?.state ?? null } : session
      )
    };
    return c.json(payload);
  });

  app.get("/api/sessions/:id/footprint", (c) => {
    const sessionId = c.req.param("id");
    if (!db.sessionExists(sessionId)) {
      return c.json(errorBody("not_found", "Session not found"), 404);
    }
    const footprint: SessionFootprint = db.getSessionFootprint(sessionId);
    return c.json(footprint, 200);
  });

  app.post("/api/sessions", async (c) => {
    const body = await c.req.json<Partial<CreateSessionRequest>>().catch(() => null);
    if (!body || typeof body !== "object") {
      return c.json(errorBody("bad_request", "Invalid JSON payload"), 400);
    }

    let repoName: string | null = null;
    if (body.repoName !== undefined && body.repoName !== null) {
      if (typeof body.repoName !== "string") {
        return c.json(errorBody("bad_request", "repoName must be a string or null"), 400);
      }
      try {
        resolveRepoPath(config.reposRoot, body.repoName);
      } catch (error) {
        const message =
          error instanceof RepoPathError ? error.message : "Invalid repository selection";
        return c.json(errorBody("invalid_repo", message), 400);
      }
      repoName = body.repoName;
    }

    let attachedResources: AttachedResource[] = [];
    if (body.memoryAccess === "all") {
      // Ask Brain attaches the notes library; on a fresh install it doesn't exist yet.
      fs.mkdirSync(path.join(workspaceRoots.uploadedDocsRoot, "notes"), { recursive: true });
    }
    if (body.attachedResources !== undefined) {
      if (!Array.isArray(body.attachedResources)) {
        return c.json(errorBody("bad_request", "attachedResources must be an array"), 400);
      }
      try {
        attachedResources = validateAttachedResources(
          workspaceRoots,
          body.attachedResources
        ).map((item) => item.resource);
      } catch (error) {
        const message =
          error instanceof ResourcePathError ? error.message : "Invalid attached resource";
        return c.json(errorBody("invalid_resource", message), 400);
      }
    }

    if (repoName === null && attachedResources.length === 0) {
      return c.json(
        errorBody("bad_request", "Provide repoName or at least one attached resource"),
        400
      );
    }

    let mode: SessionMode;
    if (body.mode !== undefined) {
      if (!isValidSessionMode(body.mode)) {
        return c.json(errorBody("bad_request", "Invalid session mode"), 400);
      }
      if (repoName === null && body.mode === "execute") {
        return c.json(
          errorBody("bad_request", "Context-only sessions must run in plan mode"),
          400
        );
      }
      mode = body.mode;
    } else {
      mode = repoName === null ? "plan" : "execute";
    }

    const parsedModel = parseOptionalModelInput(body.model);
    if (!parsedModel.ok) {
      return c.json(errorBody("bad_request", parsedModel.message), 400);
    }
    const parsedEffort = parseOptionalEffortInput(body.effort);
    if (!parsedEffort.ok) {
      return c.json(errorBody("bad_request", parsedEffort.message), 400);
    }

    let providerId = resolveDefaultProviderId();
    if (body.providerId !== undefined) {
      if (typeof body.providerId !== "string" || body.providerId.trim().length === 0) {
        return c.json(errorBody("invalid_provider", "providerId must be a non-empty string"), 400);
      }
      const requestedProviderId = body.providerId.trim();
      if (!providerRegistry.has(requestedProviderId)) {
        return c.json(
          errorBody("invalid_provider", `Unknown provider "${requestedProviderId}"`),
          400
        );
      }
      providerId = requestedProviderId;
    }

    const defaultModel = db.getRelaySetting(defaultModelSetting(providerId)) || null;
    const effectiveModel = parsedModel.value ?? defaultModel;
    if (isOrchestratorModelId(effectiveModel) && typeof parsedEffort.value === "string") {
      return c.json(
        errorBody(
          "bad_request",
          "Orchestrator models configure Planner and Executor effort in Orchestrator Settings instead of a single session effort level."
        ),
        400
      );
    }
    const storedDefaultEffortRaw = db.getRelaySetting(defaultEffortSetting(providerId));
    const storedDefaultEffort =
      storedDefaultEffortRaw && VALID_REASONING_EFFORTS.has(storedDefaultEffortRaw as ReasoningEffort)
        ? (storedDefaultEffortRaw as ReasoningEffort)
        : null;
    const effectiveEffort = isOrchestratorModelId(effectiveModel)
      ? null
      : (parsedEffort.value ?? storedDefaultEffort);
    const created = db.createSession({
      repoName,
      attachedResources,
      providerId,
      mode,
      model: effectiveModel,
      effort: effectiveEffort,
      title: typeof body.title === "string" ? body.title : undefined,
      autoBrief: typeof body.autoBrief === "boolean" ? body.autoBrief : false,
      // Plan 48 D2: only the PWA (you) can start a session that reads all memory.
      ...(body.memoryAccess === "all" ? { memoryAccess: "all" as const } : {})
    });
    const defaultAutonomy = resolveDefaultAutonomy();
    const session =
      defaultAutonomy !== "ask"
        ? (db.setSessionAutonomy(created.id, defaultAutonomy) ?? {
            ...created,
            autonomy: defaultAutonomy
          })
        : created;
    const payload: CreateSessionResponse = { session };
    return c.json(payload, 201);
  });

  app.patch("/api/sessions/:id", async (c) => {
    const sessionId = c.req.param("id");
    const detail = db.getSession(sessionId);
    if (!detail) {
      return c.json(errorBody("not_found", "Session not found"), 404);
    }
    const body = await c.req.json<Partial<UpdateSessionRequest>>().catch(() => null);
    if (!body || typeof body !== "object") {
      return c.json(errorBody("bad_request", "Invalid JSON payload"), 400);
    }

    // Rename and pin are list-presentation changes: they are allowed while a turn runs.
    let nextTitle: string | undefined;
    if (body.title !== undefined) {
      const trimmed = typeof body.title === "string" ? body.title.trim() : "";
      if (trimmed.length === 0 || trimmed.length > MAX_SESSION_TITLE_LENGTH || trimmed.includes("\0")) {
        return c.json(
          errorBody("bad_request", `title must be 1–${MAX_SESSION_TITLE_LENGTH} characters`),
          400
        );
      }
      nextTitle = trimmed;
    }
    if (body.pinned !== undefined && typeof body.pinned !== "boolean") {
      return c.json(errorBody("bad_request", "pinned must be a boolean"), 400);
    }
    // A session keeps its agent: the conversation lives inside that agent's own session.
    const requestedProvider = (body as { providerId?: unknown }).providerId;
    if (requestedProvider !== undefined && requestedProvider !== detail.session.providerId) {
      return c.json(
        errorBody(
          "agent_locked",
          "A session keeps its agent. Start a new session to use a different agent."
        ),
        409
      );
    }
    if (body.autonomy !== undefined) {
      if (!SESSION_AUTONOMY_LEVELS.includes(body.autonomy)) {
        return c.json(errorBody("bad_request", 'autonomy must be "ask", "auto" or "full"'), 400);
      }
      if (detail.session.origin === "auto") {
        return c.json(errorBody("bad_request", "Task sessions follow their task's autonomy"), 400);
      }
    }
    // Autonomy may change mid-turn too: switching to Auto is how you stop the prompts.
    const presentationOnly = Object.keys(body).every(
      (key) => key === "title" || key === "pinned" || key === "providerId" || key === "autonomy"
    );

    if (!presentationOnly && activeTurns.has(sessionId)) {
      return c.json(errorBody("conflict", "Cannot update session while a turn is active"), 409);
    }

    if (nextTitle !== undefined) {
      db.renameSession(sessionId, nextTitle);
      safeAppendAndPublish(sessionId, "session_info_update", { title: nextTitle });
    }
    if (typeof body.pinned === "boolean") {
      db.setSessionPinned(sessionId, body.pinned);
    }
    if (body.autonomy !== undefined) {
      db.setSessionAutonomy(sessionId, body.autonomy);
      approvePendingByAutonomy(sessionId, body.autonomy);
    }
    if (presentationOnly) {
      const refreshed = db.getSession(sessionId, { limit: 1 });
      if (!refreshed) {
        return c.json(errorBody("not_found", "Session not found"), 404);
      }
      const payload: UpdateSessionResponse = { session: refreshed.session };
      return c.json(payload, 200);
    }

    let nextRepoName: string | null | undefined;
    if (body.repoName !== undefined) {
      if (body.repoName === null) {
        nextRepoName = null;
      } else if (typeof body.repoName === "string") {
        try {
          resolveRepoPath(config.reposRoot, body.repoName);
        } catch (error) {
          const message =
            error instanceof RepoPathError ? error.message : "Invalid repository selection";
          return c.json(errorBody("invalid_repo", message), 400);
        }
        nextRepoName = body.repoName;
      } else {
        return c.json(errorBody("bad_request", "repoName must be a string or null"), 400);
      }
    }

    const effectiveRepoName =
      nextRepoName !== undefined ? nextRepoName : detail.session.repoName;

    let nextMode: SessionMode | undefined;
    if (body.mode !== undefined) {
      if (!isValidSessionMode(body.mode)) {
        return c.json(errorBody("bad_request", "Invalid session mode"), 400);
      }
      if (effectiveRepoName === null && body.mode === "execute") {
        return c.json(
          errorBody("bad_request", "Context-only sessions must run in plan mode"),
          400
        );
      }
      nextMode = body.mode;
    } else if (effectiveRepoName === null && detail.session.mode !== "plan") {
      nextMode = "plan";
    }

    let nextAttachedResources: AttachedResource[] | undefined;
    if (body.attachedResources !== undefined) {
      if (!Array.isArray(body.attachedResources)) {
        return c.json(errorBody("bad_request", "attachedResources must be an array"), 400);
      }
      try {
        nextAttachedResources = validateAttachedResources(
          workspaceRoots,
          body.attachedResources
        ).map((item) => item.resource);
      } catch (error) {
        const message =
          error instanceof ResourcePathError ? error.message : "Invalid attached resource";
        return c.json(errorBody("invalid_resource", message), 400);
      }
    }

    const effectiveAttachments = nextAttachedResources ?? detail.session.attachedResources;
    if (effectiveRepoName === null && effectiveAttachments.length === 0) {
      return c.json(
        errorBody("bad_request", "Context-only sessions require at least one attached resource"),
        400
      );
    }

    const parsedModel = parseOptionalModelInput(body.model);
    if (!parsedModel.ok) {
      return c.json(errorBody("bad_request", parsedModel.message), 400);
    }
    const parsedEffort = parseOptionalEffortInput(body.effort);
    if (!parsedEffort.ok) {
      return c.json(errorBody("bad_request", parsedEffort.message), 400);
    }

    const effectiveTargetModel =
      parsedModel.value !== undefined ? parsedModel.value : detail.session.model;
    let nextEffortValue = parsedEffort.value;
    if (isOrchestratorModelId(effectiveTargetModel)) {
      if (typeof nextEffortValue === "string") {
        return c.json(
          errorBody(
            "bad_request",
            "Orchestrator models configure Planner and Executor effort in Orchestrator Settings instead of a single session effort level."
          ),
          400
        );
      }
      if (parsedModel.value !== undefined && nextEffortValue === undefined) {
        nextEffortValue = null;
      }
    }

    let parsedAcpConfigPatch: Record<string, string> | undefined;
    if (body.acpConfig !== undefined) {
      if (!isPlainRecord(body.acpConfig)) {
        return c.json(errorBody("bad_request", "acpConfig must be a plain key/value object"), 400);
      }
      parsedAcpConfigPatch = {};
      for (const [key, value] of Object.entries(body.acpConfig)) {
        if (!MODEL_ID_REGEX.test(key)) {
          return c.json(errorBody("bad_request", `Invalid config option key "${key}"`), 400);
        }
        if (typeof value !== "string" || value.trim().length === 0 || value.includes("\0")) {
          return c.json(
            errorBody("bad_request", `Config option "${key}" value must be a non-empty string`),
            400
          );
        }
        parsedAcpConfigPatch[key] = value.trim();
      }
    }

    const configPatch: Record<string, string> = {};
    if (parsedAcpConfigPatch) {
      for (const [k, v] of Object.entries(parsedAcpConfigPatch)) {
        configPatch[k] = v;
      }
    }
    if (typeof parsedModel.value === "string") {
      configPatch.model = parsedModel.value;
    }
    if (typeof nextEffortValue === "string") {
      configPatch.thought_level = nextEffortValue;
    }

    const hasStructuralChange =
      nextRepoName !== undefined || nextMode !== undefined || nextAttachedResources !== undefined;

    let liveConfigResult: { configOptions: AcpConfigOption[]; configValues: Record<string, string> } | null =
      null;
    if (!hasStructuralChange && Object.keys(configPatch).length > 0) {
      try {
        liveConfigResult =
          (await activeRuntime?.setSessionConfigOptions?.(sessionId, configPatch)) ?? null;
      } catch (error) {
        if (error instanceof AcpConfigError) {
          return c.json(errorBody(error.code, error.message), 422);
        }
        const message = error instanceof Error ? error.message : "Failed to apply config option";
        return c.json(errorBody("config_rejected", message), 422);
      }
    }

    if (!liveConfigResult && Object.keys(configPatch).length > 0) {
      const cachedCaps = providerControl.getCachedCapabilities(detail.session.providerId);
      if (cachedCaps && cachedCaps.configOptions.length > 0) {
        for (const [rawKey, rawVal] of Object.entries(configPatch)) {
          const matched =
            cachedCaps.configOptions.find((opt) => opt.id === rawKey) ??
            (rawKey === "model" || rawKey === "thought_level" || rawKey === "mode"
              ? findConfigOptionByRole(cachedCaps.configOptions, rawKey)
              : undefined);
          if (
            matched &&
            matched.options.length > 0 &&
            !matched.options.some((choice) => choice.value === rawVal)
          ) {
            return c.json(
              errorBody(
                "invalid_config_option",
                `Value "${rawVal}" is not supported for config option "${matched.name}"`
              ),
              400
            );
          }
        }
      }
    }

    const nextAcpConfig: Record<string, string> = {
      ...detail.session.acpConfig,
      ...(parsedAcpConfigPatch ?? {}),
      ...(liveConfigResult?.configValues ?? {})
    };
    if (parsedModel.value === null) {
      delete nextAcpConfig.model;
    } else if (parsedModel.value !== undefined) {
      nextAcpConfig.model = parsedModel.value;
    }
    if (nextEffortValue === null) {
      delete nextAcpConfig.thought_level;
    } else if (nextEffortValue !== undefined) {
      nextAcpConfig.thought_level = nextEffortValue;
    }

    const persistedModel =
      parsedModel.value !== undefined
        ? parsedModel.value
        : liveConfigResult?.configValues.model !== undefined
          ? liveConfigResult.configValues.model
          : parsedAcpConfigPatch?.model;
    const syncedEffortRaw =
      liveConfigResult?.configValues.thought_level ??
      parsedAcpConfigPatch?.thought_level ??
      parsedAcpConfigPatch?.reasoning_effort;
    const persistedEffort =
      nextEffortValue !== undefined
        ? nextEffortValue
        : syncedEffortRaw && VALID_REASONING_EFFORTS.has(syncedEffortRaw as ReasoningEffort)
          ? (syncedEffortRaw as ReasoningEffort)
          : undefined;

    const updated = db.updateSession(sessionId, {
      repoName: nextRepoName,
      mode: nextMode,
      attachedResources: nextAttachedResources,
      model: persistedModel,
      effort: persistedEffort,
      acpConfig: nextAcpConfig,
      ...(typeof body.autoBrief === "boolean" ? { autoBrief: body.autoBrief } : {})
    });
    if (!updated) {
      return c.json(errorBody("not_found", "Session not found"), 404);
    }

    if (liveConfigResult) {
      safeAppendAndPublish(sessionId, "config_option_update", {
        configOptions: liveConfigResult.configOptions,
        configValues: nextAcpConfig
      });
    } else if (
      hasStructuralChange ||
      parsedModel.value !== undefined ||
      nextEffortValue !== undefined ||
      parsedAcpConfigPatch !== undefined
    ) {
      await activeRuntime?.invalidateSession?.(sessionId);
    }
    // Another repo or folders means another working directory: the old agent session can't
    // be reopened there (Claude files transcripts by directory).
    if (nextRepoName !== undefined || nextAttachedResources !== undefined) {
      db.setAgentSessionId(sessionId, null);
    }

    const payload: UpdateSessionResponse = { session: updated };
    return c.json(payload);
  });

  app.get("/api/sessions/:id", async (c) => {
    const sessionId = c.req.param("id");
    const rawLimit = c.req.query("limit");
    const rawBefore = c.req.query("beforeMessageId");

    let limit: number | undefined;
    if (rawLimit !== undefined) {
      if (!/^\d+$/.test(rawLimit.trim())) {
        return c.json(errorBody("bad_request", "Query parameter 'limit' must be a positive integer"), 400);
      }
      const parsedLimit = Number(rawLimit.trim());
      if (!Number.isInteger(parsedLimit) || parsedLimit < 1) {
        return c.json(errorBody("bad_request", "Query parameter 'limit' must be at least 1"), 400);
      }
      limit = Math.min(200, parsedLimit);
    }

    const beforeMessageId = rawBefore?.trim() || undefined;
    const archived = await ensureRestored(sessionId);
    const turnRunning = activeTurns.has(sessionId);
    const detail = db.getSession(sessionId, {
      turnRunning,
      ...(limit !== undefined ? { limit, ...(beforeMessageId ? { beforeMessageId } : {}) } : {})
    });
    if (!detail) {
      return c.json(errorBody("not_found", "Session not found"), 404);
    }
    return c.json({
      ...detail,
      activeTurn: turnRunning,
      artifactCount: db.countSessionArtifacts(sessionId),
      ...(archived ? { archived } : {})
    });
  });

  /**
   * Delete a session only if it never received a prompt. Used by the client when the user leaves
   * a blank "new chat" (switching sessions or closing the tab), so empty sessions never pile up.
   */
  app.post("/api/sessions/:id/discard-if-empty", async (c) => {
    const sessionId = c.req.param("id");
    if (!db.sessionExists(sessionId)) {
      return c.json({ discarded: false, id: sessionId }, 200);
    }
    if (activeTurns.has(sessionId) || db.sessionHasMessages(sessionId)) {
      return c.json({ discarded: false, id: sessionId }, 200);
    }
    await activeRuntime?.invalidateSession?.(sessionId);
    const discarded = db.deleteSession(sessionId);
    if (discarded) {
      attachmentStore.deleteSessionDirectory(sessionId);
      removeSessionOutputsDir(sessionOutputsRoot, sessionId);
    }
    return c.json({ discarded, id: sessionId }, 200);
  });

  app.delete("/api/sessions/:id", async (c) => {
    const sessionId = c.req.param("id");
    const detail = db.getSession(sessionId);
    if (!detail) {
      return c.json(errorBody("not_found", "Session not found"), 404);
    }
    if (activeTurns.has(sessionId)) {
      return c.json(errorBody("conflict", "Cannot delete a session while a turn is active"), 409);
    }

    await activeRuntime?.invalidateSession?.(sessionId);
    await flushSessionHistoryBeforeDelete(sessionId);
    const agentSessionId = db.getAgentSessionId(sessionId);
    const archiveKey = db.sessionArchive.archiveKey(sessionId);
    const deleted = db.deleteSession(sessionId);
    if (!deleted) {
      return c.json(errorBody("not_found", "Session not found"), 404);
    }
    const pendingIdxTimer = sessionIndexTimers.get(sessionId);
    if (pendingIdxTimer) {
      clearTimeout(pendingIdxTimer);
      sessionIndexTimers.delete(sessionId);
    }
    storageService.enqueue("adb_unindex_session", { target: sessionId });
    attachmentStore.deleteSessionDirectory(sessionId);
    removeSessionOutputsDir(sessionOutputsRoot, sessionId);
    if (agentSessionId) {
      forgetAgentSession(detail.session.providerId, agentSessionId);
    }
    if (archiveKey && objectStore) {
      void objectStore.delete(archiveKey).catch((error: unknown) => {
        console.warn(`Couldn't delete archive ${archiveKey}:`, error);
      });
    }
    if (objectStore && storageService.enabled) {
      // Plan 26: the session's images in the bucket go with it.
      const prefix = attachmentKey(sessionId, "");
      void objectStore
        .list(prefix)
        .then(async (objects) => {
          for (const object of objects) await objectStore.delete(object.key);
        })
        .catch((error: unknown) => {
          console.warn(`Couldn't delete ${prefix} from the bucket:`, error);
        });
    }
    const payload: DeleteSessionResponse = { deleted: true, id: sessionId };
    return c.json(payload, 200);
  });

  const respondAttachmentError = (c: Context, error: unknown) => {
    if (error instanceof SessionAttachmentError) {
      return c.json(errorBody(error.code, error.message), error.status);
    }
    const message = error instanceof Error ? error.message : "Image attachment operation failed";
    return c.json(errorBody("bad_request", message), 400);
  };

  app.post("/api/sessions/:id/attachments", async (c) => {
    const sessionId = c.req.param("id");
    const detail = db.getSession(sessionId);
    if (!detail) {
      return c.json(errorBody("not_found", "Session not found"), 404);
    }

    const contentType = c.req.header("content-type") ?? "";
    const contentLengthHeader = c.req.header("content-length");
    if (contentLengthHeader !== undefined) {
      const parsedLength = Number.parseInt(contentLengthHeader, 10);
      const ceiling = contentType.toLowerCase().startsWith("image/")
        ? MAX_RAW_UPLOAD_BYTES
        : MAX_ATTACHMENT_BODY_BYTES;
      if (Number.isFinite(parsedLength) && parsedLength > ceiling) {
        return c.json(
          errorBody(
            "payload_too_large",
            `Raw image (${parsedLength} bytes) exceeds 15 MB maximum upload ceiling`
          ),
          413
        );
      }
    }

    let filename = "";
    let declaredMime = "";
    let buffer: Buffer | null = null;

    if (contentType.toLowerCase().startsWith("image/")) {
      declaredMime = contentType.split(";")[0]?.trim() ?? "";
      filename = c.req.header("x-filename")?.trim() ?? "";
      try {
        buffer = await readBoundedRequestBuffer(c.req.raw, MAX_RAW_UPLOAD_BYTES);
      } catch (err) {
        return respondAttachmentError(c, err);
      }
    } else if (contentType.toLowerCase().includes("multipart/form-data")) {
      let rawBuf: Buffer;
      try {
        rawBuf = await readBoundedRequestBuffer(c.req.raw, MAX_ATTACHMENT_BODY_BYTES);
      } catch (err) {
        return respondAttachmentError(c, err);
      }
      try {
        const formData = await new Response(new Uint8Array(rawBuf), {
          headers: { "content-type": contentType }
        }).formData();
        const fileEntry = formData.get("file");
        if (!fileEntry || typeof fileEntry === "string") {
          return c.json(errorBody("bad_request", "Multipart field 'file' is required"), 400);
        }
        if (fileEntry.size > MAX_RAW_UPLOAD_BYTES) {
          return c.json(
            errorBody(
              "payload_too_large",
              `Raw image (${fileEntry.size} bytes) exceeds 15 MB maximum upload ceiling`
            ),
            413
          );
        }
        filename = typeof (fileEntry as File).name === "string" ? (fileEntry as File).name : "";
        declaredMime = fileEntry.type;
        buffer = Buffer.from(await fileEntry.arrayBuffer());
      } catch {
        try {
          const parsed = parseMultipartBuffer(rawBuf, contentType);
          if (!parsed.file) {
            return c.json(errorBody("bad_request", "Multipart field 'file' is required"), 400);
          }
          filename = parsed.file.name;
          declaredMime = parsed.file.type;
          buffer = parsed.file.buffer;
        } catch (err) {
          return respondAttachmentError(c, err);
        }
      }
    } else {
      return c.json(
        errorBody("bad_request", "Expected multipart/form-data or image/* upload body"),
        400
      );
    }

    if (!buffer) {
      return c.json(errorBody("bad_request", "Uploaded image payload is missing"), 400);
    }

    try {
      const optimized = await attachmentStore.optimizeAndHashUpload({
        buffer,
        filename,
        declaredMime
      });
      const existing = db.findAttachmentBySha256(sessionId, optimized.sha256);
      if (existing && attachmentStore.attachmentFileExists(sessionId, existing.storedName)) {
        if (existing.record.messageId === null) {
          const payload: UploadSessionAttachmentResponse = { attachment: existing.record };
          return c.json(payload, 200);
        }
        const reusedAttachment = db.createPendingAttachment({
          id: randomUUID(),
          sessionId,
          filename: optimized.filename,
          storedName: existing.storedName,
          mimeType: existing.record.mimeType,
          sizeBytes: existing.record.sizeBytes,
          sha256: existing.sha256,
          createdAt: new Date().toISOString()
        });
        const payload: UploadSessionAttachmentResponse = { attachment: reusedAttachment };
        return c.json(payload, 201);
      }

      const id = randomUUID();
      const storedName = `${id}${optimized.extension}`;
      const createdAt = new Date().toISOString();
      attachmentStore.writeOptimizedUpload({
        sessionId,
        storedName,
        buffer: optimized.buffer
      });
      const attachment = db.createPendingAttachment({
        id,
        sessionId,
        filename: optimized.filename,
        storedName,
        mimeType: optimized.mimeType,
        sizeBytes: optimized.sizeBytes,
        sha256: optimized.sha256,
        createdAt
      });
      const payload: UploadSessionAttachmentResponse = { attachment };
      return c.json(payload, 201);
    } catch (error) {
      return respondAttachmentError(c, error);
    }
  });

  app.get("/api/sessions/:id/attachments/:attachmentId", (c) => {
    const sessionId = c.req.param("id");
    const attachmentId = c.req.param("attachmentId");
    const stored = db.getAttachment(sessionId, attachmentId);
    if (!stored) {
      return c.json(errorBody("not_found", "Attachment not found"), 404);
    }

    try {
      const bytes = attachmentStore.readAttachmentBytes(sessionId, stored.storedName);
      return new Response(new Uint8Array(bytes), {
        status: 200,
        headers: {
          "Content-Type": stored.record.mimeType,
          "Content-Length": String(bytes.length),
          "X-Content-Type-Options": "nosniff",
          "Cache-Control": "private, max-age=3600"
        }
      });
    } catch (error) {
      return respondAttachmentError(c, error);
    }
  });

  app.delete("/api/sessions/:id/attachments/:attachmentId", (c) => {
    const sessionId = c.req.param("id");
    const attachmentId = c.req.param("attachmentId");
    const outcome = db.deletePendingAttachment(sessionId, attachmentId);
    if (outcome.outcome === "not_found") {
      return c.json(errorBody("not_found", "Attachment not found"), 404);
    }
    if (outcome.outcome === "already_bound") {
      return c.json(
        errorBody("conflict", "Committed message attachments cannot be deleted individually"),
        409
      );
    }

    if (db.countStoredNameReferences(sessionId, outcome.attachment.storedName) === 0) {
      attachmentStore.deleteAttachmentFile(sessionId, outcome.attachment.storedName);
    }
    const payload: DeleteSessionAttachmentResponse = { deleted: true, id: attachmentId };
    return c.json(payload, 200);
  });

  app.get("/api/sessions/:id/usage", (c) => {
    const sessionId = c.req.param("id");
    const detail = db.getSession(sessionId);
    if (!detail) {
      return c.json(errorBody("not_found", "Session not found"), 404);
    }
    return c.json(db.getSessionUsageSummary(sessionId));
  });

  app.get("/api/sessions/:id/events", (c) => {
    const sessionId = c.req.param("id");
    if (!db.sessionExists(sessionId)) {
      return c.json(errorBody("not_found", "Session not found"), 404);
    }

    const afterId = Math.max(
      parseCursorValue(c.req.header("Last-Event-ID")),
      parseCursorValue(c.req.query("after"))
    );

    return streamSSE(c, async (stream) => {
      let replaying = true;
      let lastSentId = afterId;
      const buffered: SessionEvent[] = [];
      let writeQueue = Promise.resolve();

      const enqueueEvent = (event: SessionEvent) => {
        if (event.id <= lastSentId || stream.aborted || stream.closed) {
          return;
        }
        lastSentId = event.id;
        writeQueue = writeQueue
          .then(async () => {
            if (stream.aborted || stream.closed) {
              return;
            }
            await stream.writeSSE({
              id: String(event.id),
              event: event.type,
              data: JSON.stringify(event)
            });
          })
          .catch(() => {
            // Ignore write failures when the client disconnects mid-flush.
          });
      };

      const unsubscribe = eventBus.subscribe(sessionId, (event) => {
        if (replaying) {
          buffered.push(event);
        } else {
          enqueueEvent(event);
        }
      });

      let cleanedUp = false;
      let heartbeatTimer: NodeJS.Timeout | undefined;
      const cleanupSubscription = () => {
        if (cleanedUp) {
          return;
        }
        cleanedUp = true;
        if (heartbeatTimer) {
          clearInterval(heartbeatTimer);
          heartbeatTimer = undefined;
        }
        unsubscribe();
      };

      try {
        await stream.write(": connected\n\n");

        const missed = db.listEventsAfter(sessionId, afterId);
        for (const event of missed) {
          enqueueEvent(event);
        }
        replaying = false;

        for (const event of buffered) {
          enqueueEvent(event);
        }
        buffered.length = 0;

        await writeQueue;

        await new Promise<void>((resolve) => {
          let settled = false;
          const finish = () => {
            if (settled) {
              return;
            }
            settled = true;
            cleanupSubscription();
            c.req.raw.signal?.removeEventListener("abort", onReqAbort);
            resolve();
          };
          const onReqAbort = () => {
            stream.abort();
            finish();
          };

          if (stream.aborted || stream.closed || c.req.raw.signal?.aborted) {
            finish();
            return;
          }

          stream.onAbort(finish);
          c.req.raw.signal?.addEventListener("abort", onReqAbort, { once: true });

          heartbeatTimer = setInterval(() => {
            if (stream.aborted || stream.closed) {
              finish();
              return;
            }
            writeQueue = writeQueue
              .then(async () => {
                if (stream.aborted || stream.closed) {
                  return;
                }
                await stream.write(": keepalive\n\n");
              })
              .catch(() => {
                // Ignore write failures when the client disconnects.
              });
          }, SSE_HEARTBEAT_INTERVAL_MS);
          heartbeatTimer.unref?.();
        });
      } finally {
        cleanupSubscription();
      }
    });
  });

  const safeAppendAndPublish = <T extends SessionEventType>(
    sessionId: string,
    type: T,
    payload: SessionEventPayloadMap[T]
  ) => {
    try {
      const event = db.appendEvent({ sessionId, type, payload });
      eventBus.publish(sessionId, event as SessionEvent);
    } catch {
      // Database may already be closed during shutdown.
    }
  };

  /**
   * Auto-denied requests never reach the user, so record them as already-denied approvals with
   * the reason. Only `approval_resolved` is published: no prompt, notification, or push.
   */
  function recordAutoDeny(
    sessionId: string,
    params: Record<string, unknown> | undefined,
    classification: PermissionClassification
  ): void {
    const reason = classification.denyReason ?? "Blocked by the session's path policy";
    console.warn(
      `[relay] session ${sessionId}: auto-denied ${classification.toolName} (${classification.accessMode}): ${reason}`
    );
    try {
      const approval = db.createApproval({
        sessionId,
        toolName: classification.toolName,
        tier: classification.tier,
        title: formatApprovalTitle(
          params,
          classification.toolName,
          classification.targetPaths,
          classification.command
        ),
        detail: {
          tier: classification.tier,
          accessMode: classification.accessMode,
          targetPaths: classification.targetPaths,
          resolvedPaths: classification.resolvedPaths,
          ...(classification.command ? { command: classification.command } : {}),
          autoDenied: true,
          denyReason: reason
        }
      });
      const outcome = db.resolveApproval(sessionId, approval.id, "deny");
      if (outcome.outcome === "resolved") {
        safeAppendAndPublish(sessionId, "approval_resolved", { approval: outcome.approval });
      }
    } catch {
      // Database may already be closed during shutdown.
    }
  }

  function awaitApprovalDecision(
    approval: ApprovalRecord,
    timeoutMs: number
  ): Promise<ApprovalDecision | "timeout"> {
    safeAppendAndPublish(approval.sessionId, "approval_required", { approval });
    return new Promise((resolve) => {
      const finish = (decision: ApprovalDecision | "timeout") => {
        clearTimeout(timer);
        pendingApprovalWaiters.delete(approval.id);
        resolve(decision);
      };
      // Prompts stay open after the caller stops waiting; a later UI answer still applies.
      const timer = setTimeout(() => finish("timeout"), timeoutMs);
      timer.unref?.();
      pendingApprovalWaiters.set(approval.id, {
        sessionId: approval.sessionId,
        resolve: finish,
        reject: () => finish("timeout")
      });
    });
  }

  /**
   * Plan 23 B2: the proxy asks about a host outside its list for this session. Shows a prompt
   * and waits up to HOST_PROMPT_TIMEOUT_MS; autonomy levels never answer it.
   */
  function promptForHost(input: {
    sessionId: string;
    host: string;
    repoName: string | null;
  }): Promise<HostDecision> {
    const approval = db.createApproval({
      sessionId: input.sessionId,
      toolName: "network",
      tier: 1,
      title: `Allow network access to ${input.host}?`,
      detail: {
        kind: "network_host",
        host: input.host,
        accessMode: "read",
        sessionGrant: hostGrantKey(input.host),
        ...(input.repoName ? { repoGrant: { repoName: input.repoName, host: input.host } } : {})
      }
    });
    return awaitApprovalDecision(approval, HOST_PROMPT_TIMEOUT_MS);
  }

  /**
   * Plan 28 C: asks the user before granting Tier C relay-wide diagnostics (`admin_read`).
   * Autonomy levels never answer this prompt.
   */
  function promptForBrokerAdmin(input: {
    sessionId: string;
    repoName: string | null;
    reason: string;
  }): Promise<BrokerPromptDecision> {
    const approval = db.createApproval({
      sessionId: input.sessionId,
      toolName: "relay_broker",
      tier: 2,
      title: "Allow relay-wide diagnostics access?",
      detail: {
        kind: "relay_broker",
        scope: "admin_read",
        reason: input.reason,
        accessMode: "read",
        sessionGrant: BROKER_ADMIN_SESSION_GRANT,
        ...(input.repoName ? { repoGrant: { repoName: input.repoName, scope: "admin_read" } } : {})
      }
    });
    return awaitApprovalDecision(approval, BROKER_PROMPT_TIMEOUT_MS);
  }

  function promptForBrokerAction(input: {
    sessionId: string;
    repoName: string | null;
    action: string;
    summary: string;
    preview?: { relativePath: string; unifiedDiff: string; files?: string[] };
  }): Promise<BrokerPromptDecision> {
    if (input.action === "skill_save") {
      // Tier 2 with its own kind: autonomy never approves it and there's no "for this session".
      const approval = db.createApproval({
        sessionId: input.sessionId,
        toolName: "relay_broker",
        tier: 2,
        title: `${input.summary}?`,
        detail: {
          kind: "relay_skill_save",
          action: input.action,
          reason: input.summary,
          accessMode: "write",
          ...(input.preview
            ? {
                targetPaths: (input.preview.files ?? []).map(
                  (file) => `${path.posix.dirname(input.preview!.relativePath)}/${file}`
                ),
                noteProposal: {
                  relativePath: input.preview.relativePath,
                  unifiedDiff: input.preview.unifiedDiff
                }
              }
            : {})
        }
      });
      return awaitApprovalDecision(approval, BROKER_PROMPT_TIMEOUT_MS);
    }
    const isBrainPropose = input.action === "brain_note_propose";
    const approval = db.createApproval({
      sessionId: input.sessionId,
      toolName: "relay_broker",
      tier: isBrainPropose ? 2 : 1,
      title: `${input.summary}?`,
      detail: {
        kind: "relay_broker_action",
        action: input.action,
        reason: input.summary,
        accessMode: "write",
        ...(isBrainPropose ? {} : { sessionGrant: BROKER_ACTIONS_SESSION_GRANT })
      }
    });
    return awaitApprovalDecision(approval, BROKER_PROMPT_TIMEOUT_MS);
  }

  function promptForTaskEscalation(input: {
    sessionId: string;
    repoName: string;
    taskId: string;
    taskTitle: string;
    taskAutonomy: TaskAutonomy;
    sessionAutonomy: SessionAutonomy | TaskAutonomy;
  }): Promise<"approve" | "deny" | "timeout"> {
    const approval = db.createApproval({
      sessionId: input.sessionId,
      toolName: "relay_broker",
      tier: 2,
      title: `Allow starting higher-autonomy task "${input.taskTitle}"?`,
      detail: {
        kind: "relay_broker_escalation",
        taskId: input.taskId,
        taskAutonomy: input.taskAutonomy,
        sessionAutonomy: input.sessionAutonomy,
        reason: `Task autonomy (${input.taskAutonomy}) exceeds current session (${input.sessionAutonomy})`
      }
    });
    return awaitApprovalDecision(approval, BROKER_PROMPT_TIMEOUT_MS).then((decision) =>
      decision === "approve" ? "approve" : decision === "timeout" ? "timeout" : "deny"
    );
  }

  const egressGate: EgressGate | null = config.egress
    ? createEgressGate({
        identity: createProxyIdentity(config.egress.secret),
        sessionRepo: (sessionId) => {
          const detail = db.getSession(sessionId, { limit: 1 });
          return detail ? detail.session.repoName : undefined;
        },
        hasSessionGrant: (sessionId, key) => db.isToolApprovedForSession(sessionId, key),
        hasRepoGrant: (repoName, host) => db.hasEgressHostGrant(repoName, host),
        prompt: promptForHost
      })
    : null;

  // ---- Verification collector & Google Drive publisher (Plan 29) ------------------------
  const verificationMediaRoot = path.join(
    path.dirname(resolveSessionAttachmentsRoot(config)),
    "verification_media"
  );
  verificationMediaRootRef.current = verificationMediaRoot;
  const driveConfig = loadDriveConfig();
  const driveClient = driveConfig
    ? createDriveClient(
        driveConfig,
        db,
        driveFetch ?? fetch,
        driveRetryDelaysMs ? { retryDelaysMs: driveRetryDelaysMs } : {}
      )
    : null;
  const initialDriveFolderId =
    driveConfig?.folderId ?? (db.getRelaySetting("drive_media_folder_id")?.trim() || null);
  let driveHealthCache: GoogleDriveHealthStatus = driveConfig
    ? {
        configured: true,
        ok: true,
        folderId: initialDriveFolderId,
        folderName: driveConfig.folderId ? null : "agent-media",
        folderUrl: initialDriveFolderId
          ? `https://drive.google.com/drive/folders/${initialDriveFolderId}`
          : null,
        error: null,
        checkedAt: null
      }
    : {
        configured: false,
        ok: false,
        folderId: null,
        folderName: null,
        folderUrl: null,
        error:
          "Google Drive is not configured. Add GOOGLE_DRIVE_CLIENT_ID, GOOGLE_DRIVE_CLIENT_SECRET, and GOOGLE_DRIVE_REFRESH_TOKEN to .env.",
        checkedAt: null
      };

  const updateDriveHealthCache = (next: GoogleDriveHealthStatus) => {
    const folderId =
      next.folderId ?? driveConfig?.folderId ?? (db.getRelaySetting("drive_media_folder_id")?.trim() || null);
    driveHealthCache = {
      ...next,
      folderId,
      folderUrl:
        next.folderUrl ?? (folderId ? `https://drive.google.com/drive/folders/${folderId}` : null)
    };
  };

  const postVerificationReportMessage = (
    sessionId: string,
    job: VerificationJobRecord,
    driveNote: string
  ) => {
    if (!db.getSession(sessionId)) {
      return;
    }
    const content = [formatVerificationMessage(job), driveNote].filter(Boolean).join("\n\n");
    const message = db.addMessage({ sessionId, role: "assistant", content });
    safeAppendAndPublish(sessionId, "turn_done", { message });
  };

  /**
   * Where this session's verification captures are: its own outputs folder first. The repo root's
   * `.relay/verify-output/` (older skill copies) is shared by every session on that checkout, so
   * it is only taken when no other session is working in the repo; otherwise one session would
   * collect, and then delete, another's captures.
   */
  const findVerificationOutput = (sessionId: string, repoName: string): VerifyOutputLocation | null => {
    try {
      const own = sessionVerifyOutput(sessionOutputsDirFor(sessionOutputsRoot, sessionId));
      if (hasVerificationOutput(own)) {
        return own;
      }
    } catch {
      // No outputs folder for this session; fall through to the repo root.
    }
    let legacy: VerifyOutputLocation;
    try {
      legacy = repoVerifyOutput(resolveRepoPath(config.reposRoot, repoName));
    } catch {
      // The repository (or the repos root) is gone: nothing to collect there.
      return null;
    }
    if (
      hasVerificationOutput(legacy) &&
      countOtherActiveSessionsOnRepo(activeTurns, sessionId, repoName) === 0
    ) {
      return legacy;
    }
    return null;
  };

  const collectAndPublishVerification = async (input: {
    sessionId: string;
    repoName: string;
    kind: VerificationKind;
    taskId?: string | null;
    existingJobId?: string | null;
    requireMedia?: boolean;
    postToSession?: boolean;
  }): Promise<{ job: VerificationJobRecord; driveNote: string }> => {
    // Nothing found: collect the session's own (empty) folder, never the shared repo root.
    const output =
      findVerificationOutput(input.sessionId, input.repoName) ??
      sessionVerifyOutput(sessionOutputsDirFor(sessionOutputsRoot, input.sessionId));
    const collected = await collectVerificationOutput({
      output,
      db,
      reposRoot: config.reposRoot,
      mediaRoot: verificationMediaRoot,
      sessionId: input.sessionId,
      repoName: input.repoName,
      kind: input.kind,
      taskId: input.taskId ?? null,
      existingJobId: input.existingJobId ?? null,
      requireMedia: input.requireMedia,
      gitHead: verificationGitHead
    });
    const driveNote = await uploadVerificationJobToDrive(collected.id, {
      db,
      driveClient,
      onDriveHealth: updateDriveHealthCache
    });
    const updated = db.getVerificationJob(collected.id) ?? collected;
    storageService.enqueue("adb_index_verification", { target: updated.id });
    if (input.postToSession !== false) {
      postVerificationReportMessage(input.sessionId, updated, driveNote);
    }
    verificationListeners.forEach((listener) => listener(updated));
    return { job: updated, driveNote };
  };

  const publishVerificationFromSandbox = async (input: {
    sessionId: string;
    repoName: string;
    kind: VerificationKind;
    taskId: string | null;
  }): Promise<VerificationJobRecord> => {
    if (!findVerificationOutput(input.sessionId, input.repoName)) {
      throw new BrokerRequestError(
        400,
        "bad_request",
        `No verification media found in ${CONTAINER_VERIFY_DIR}/. Save screenshots or video there before publishing.`
      );
    }
    const pending = pendingManualVerificationBySession.get(input.sessionId);
    const turnActive = activeTurns.has(input.sessionId);
    if (pending && turnActive) {
      pendingManualVerificationBySession.delete(input.sessionId);
    }
    const { job, driveNote } = await collectAndPublishVerification({
      sessionId: input.sessionId,
      repoName: input.repoName,
      kind: input.kind,
      taskId: input.taskId,
      existingJobId: turnActive ? pending?.jobId ?? null : null,
      requireMedia: true,
      postToSession: !turnActive
    });
    if (turnActive) {
      publishedJobBySessionTurn.set(input.sessionId, { jobId: job.id, reportNote: driveNote });
    }
    return job;
  };

  const brokerLogs =
    providedBrokerLogReader !== undefined
      ? providedBrokerLogReader
      : createDockerSocketLogReader(process.env.DOCKER_SOCKET?.trim() || "/var/run/docker.sock");

  const relayBroker: RelayBroker | null = config.broker
    ? (() => {
        const vapidPrivate = db.getRelaySetting("vapid_private_key");
        const extraSecrets = [
          config.broker.secret,
          ...(config.egress ? [config.egress.secret] : []),
          ...(vapidPrivate ? [vapidPrivate] : [])
        ];
        return createRelayBroker({
          identity: createBrokerIdentity(config.broker.secret),
          db,
          redactor: createSecretRedactor({
            secretValues: collectSecretValues(process.env, extraSecrets)
          }),
          adminRepos: new Set(config.broker.adminRepos),
          promptAdminRead: promptForBrokerAdmin,
          promptAction: promptForBrokerAction,
          skills: {
            preview: ({ name, files }) =>
              previewLocalSkillSave({ skillsRoot: config.sandbox?.skillsRoot, name, files }),
            async save({ name, files }) {
              const skill = saveLocalSkill({
                skillsRoot: config.sandbox?.skillsRoot,
                name,
                files,
                knownProviderIds: knownProviderIds()
              });
              // Idle sandboxes restart to pick it up; busy ones on their next start.
              const recycledCount = await recycleAfterSkillChange(skill.providers);
              return { name: skill.name, recycledCount };
            }
          },
          promptTaskEscalation: promptForTaskEscalation,
          startVerification: publishVerificationFromSandbox,
          runTask: (taskId) => taskRunnerProxy.runAgain(taskId),
          isTaskRunning: (taskId) => taskRunnerProxy.isRunning(taskId),
          stopTask: (taskId) => taskRunnerProxy.stop(taskId),
          ...(brokerLogs ? { readLogs: (input) => brokerLogs.readLogs(input) } : {}),
          getMonitor: async () => ({
            metrics: await serverMetrics.snapshot(),
            repoImages: repoImageService?.statuses() ?? [],
            repoServices: repoServices?.statuses() ?? []
          }),
          getBackups: async (limit) => ({
            status: storageService.status(),
            jobs: db.storageJobs.recent(limit)
          }),
          getProviders: async () => {
            const providers = await Promise.all(
              providerRegistry.list().map(async (provider) => {
                const status = await providerControl
                  .getStatus(provider.id)
                  .catch((error: unknown) => ({
                    error: error instanceof Error ? error.message : String(error)
                  }));
                const quota = provider.supportsQuota
                  ? await providerControl
                      .getQuota(provider.id, { refresh: false })
                      .catch((error: unknown) => ({
                        error: error instanceof Error ? error.message : String(error)
                      }))
                  : null;
                return {
                  id: provider.id,
                  displayName: provider.displayName,
                  isDefault: provider.id === resolveDefaultProviderId(),
                  status,
                  quota
                };
              })
            );
            return { providers };
          },
          memory: {
            enabled: memoryIndex.enabled,
            search: (params) =>
              searchMemoryWithFallback({
                query: params.query,
                scope: params.scope,
                viewer: params.viewer,
                includeSuperseded: params.includeSuperseded,
                includeArchived: false,
                limit: params.limit
              }),
            async getItem(rawId) {
              const found = loadBrainNoteRecord(db, workspaceRoots.uploadedDocsRoot, rawId);
              const resolvedId = found ? `brain:${found.docId}` : rawId;
              if (memoryIndex.enabled) {
                const item = await memoryIndex.getItem(resolvedId);
                if (item) return item;
              }
              if (found) {
                return {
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
                    tags: found.note.tags
                  },
                  createdAt: found.note.createdAt,
                  updatedAt: found.note.updatedAt
                };
              }
              return null;
            },
            async getRelated(rawId, options) {
              const found = loadBrainNoteRecord(db, workspaceRoots.uploadedDocsRoot, rawId);
              const resolvedId = found ? `brain:${found.docId}` : rawId;
              if (!memoryIndex.enabled) {
                return { state: "off" as const, item: null, related: [] };
              }
              return memoryIndex.getRelated(resolvedId, options);
            },
            async findSimilarBrainNotes(input) {
              if (memoryIndex.enabled) {
                const res = await memoryIndex.findSimilarBrainNotes({
                  title: input.title,
                  content: input.content,
                  minScore: 0.85,
                  limit: input.limit ?? 3
                });
                if (res.state === "ok") return res;
              }
              const notes = listBrainNotesFromDisk(db, workspaceRoots.uploadedDocsRoot, {
                status: "active",
                archived: "active"
              });
              const probe = `${input.title}\n${input.content}`;
              return {
                state: adbClient.state,
                matches: notes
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
                  .slice(0, input.limit ?? 3)
              };
            },
            async proposeBrainNote(input) {
              const nowIso = new Date().toISOString();
              const id = generateBrainNoteId();
              const baseSlug = slugifyBrainTitle(input.title);
              let noteRelPath = `brain/${baseSlug}.md`;
              let suffix = 2;
              while (db.getDocumentByRelativePath(`notes/${noteRelPath}`)) {
                noteRelPath = `brain/${baseSlug}-${suffix}.md`;
                suffix += 1;
              }
              const safeRepos =
                input.repos.length > 0
                  ? input.repos
                  : input.repoName
                    ? [input.repoName]
                    : [];
              // Point at the session's latest message (`session:<id>#<messageId>`, as the PWA's
              // "Save to Brain" does) so the DERIVED_FROM edge has a `msg:` item to land on.
              const latestMessageId = db.getSession(input.sessionId, { limit: 1 })?.messages.at(-1)?.id;
              const sessionRef = latestMessageId
                ? `session:${input.sessionId}#${latestMessageId}`
                : `session:${input.sessionId}`;
              const safeDerived = Array.from(new Set([sessionRef, ...input.derivedFrom]));
              const fm = {
                id,
                title: adbRedactor.redactValue(input.title),
                kind: input.kind,
                status: "active" as BrainNoteStatus,
                repos: safeRepos,
                tags: adbRedactor.redactValue(input.tags),
                derivedFrom: safeDerived,
                supersedes: input.supersedes,
                links: input.links,
                createdAt: nowIso,
                updatedAt: nowIso
              };
              const safeBody = adbRedactor.redactValue(input.content);
              const saved = await saveLivingNote({
                db,
                uploadedDocsRoot: workspaceRoots.uploadedDocsRoot,
                notePath: noteRelPath,
                content: serializeBrainNote(fm, safeBody),
                title: fm.title,
                commitMessage: `Brain (agent-proposed): ${fm.title}`
              });
              if (memoryIndex.enabled) {
                await indexDocumentIntoMemory(indexerCtx, saved.document.id).catch(() => {
                  storageService.enqueue("adb_index_document", { target: saved.document.id });
                });
              }
              const created = loadBrainNoteRecord(db, workspaceRoots.uploadedDocsRoot, saved.document.id);
              return {
                note: created!.note,
                document: saved.document,
                commitHash: saved.commitHash
              };
            }
          }
        });
      })()
    : null;

  /** Plan 23 C: repos' `.relay/sandbox.Dockerfile`, approved per content and built in the background. */
  const repoServicesDocker =
    providedRepoServicesDocker !== undefined
      ? providedRepoServicesDocker
      : config.runtimeMode === "docker-acp" && config.sandbox?.repoServices !== false
        ? createServiceDockerOps(config.sandbox?.dockerBin)
        : null;
  const repoImageDocker =
    providedRepoImageDocker !== undefined
      ? providedRepoImageDocker
      : config.runtimeMode === "docker-acp" && config.sandbox?.repoImages !== false
        ? createDockerImageOps(config.sandbox?.dockerBin)
        : null;
  /**
   * Plan 23 C/D: one tier 2 prompt per `.relay/` file content (image or services), never answered
   * by autonomy. A denied content isn't asked about again until the file changes.
   */
  const openSandboxPrompts = new Map<string, { approvalId: string; sessionId: string }>();
  const deniedSandboxFiles = new Set<string>();
  const SANDBOX_FILE_PROMPTS = {
    image: { toolName: "sandbox_image", detailKind: "repo_image", what: "a custom sandbox image", verb: "Build and use it?" },
    services: { toolName: "sandbox_services", detailKind: "repo_services", what: "services", verb: "Run them for its sessions?" }
  } as const;
  function requestSandboxFileApproval(
    kind: RepoSandboxKind,
    input: { sessionId: string; repoName: string; hash: string; content: string; previous: string | null; summary?: string }
  ): "asked" | "denied" {
    const key = `${kind}\n${input.repoName}\n${input.hash}`;
    if (deniedSandboxFiles.has(key)) {
      return "denied";
    }
    const open = openSandboxPrompts.get(key);
    if (open && db.listPendingApprovals(open.sessionId).some((a) => a.id === open.approvalId)) {
      return "asked";
    }
    const prompt = SANDBOX_FILE_PROMPTS[kind];
    const what = input.summary ? `${prompt.what}: ${input.summary}` : prompt.what;
    const approval = db.createApproval({
      sessionId: input.sessionId,
      toolName: prompt.toolName,
      tier: 2,
      title: input.previous
        ? `${input.repoName} changed its ${what}. ${prompt.verb}`
        : `${input.repoName} asks for ${what}. ${prompt.verb}`,
      detail: {
        kind: prompt.detailKind,
        repoName: input.repoName,
        hash: input.hash,
        // Shown as the command, so the card displays the whole file.
        command: input.content,
        ...(input.previous ? { previousContent: input.previous } : {})
      }
    });
    openSandboxPrompts.set(key, { approvalId: approval.id, sessionId: input.sessionId });
    safeAppendAndPublish(input.sessionId, "approval_required", { approval });
    return "asked";
  }

  const repoImageService: RepoImageService | null = repoImageDocker
    ? createRepoImageService({
        reposRoot: config.reposRoot,
        baseImage: config.sandbox?.image ?? "system-relay-sandbox:latest",
        docker: repoImageDocker,
        getApproval: (repoName) => {
          const approval = db.getRepoSandboxApproval(repoName, "image");
          return approval ? { hash: approval.hash, dockerfile: approval.content } : null;
        },
        requestApproval: ({ dockerfile, ...rest }) =>
          requestSandboxFileApproval("image", { ...rest, content: dockerfile })
      })
    : null;
  let servicesSweepTimer: NodeJS.Timeout | null = null;
  // Plan 51: background_waits is synced from boot (after the leftovers are woken) until the drain.
  let backgroundWaitsLive = false;
  let backgroundWaitTimer: NodeJS.Timeout | null = null;
  const syncBackgroundWaitsRef: { current: () => void } = { current: () => {} };
  const repoServices: RepoServicesManager | null = repoServicesDocker
    ? createRepoServicesManager({
        reposRoot: config.reposRoot,
        docker: repoServicesDocker,
        getApproval: (repoName) => db.getRepoSandboxApproval(repoName, "services"),
        requestApproval: (input) => requestSandboxFileApproval("services", input),
        restartSandbox: async (sessionId) => {
          await activeRuntime?.invalidateSession?.(sessionId);
        }
      })
    : null;
  if (repoServices) {
    repoServicesManagers.set(config, repoServices);
    // Leftovers from before a restart: their sandboxes are gone too.
    void repoServices.removeAll().catch(() => {});
    const liveSessions = () => new Set([
      ...activeTurns.keys(),
      ...(activeRuntime?.getPoolSnapshot?.() ?? []).map((entry) => entry.sessionId)
    ]);
    const servicesSweep = setInterval(() => {
      const live = liveSessions();
      void repoServices.sweep((sessionId) => live.has(sessionId)).catch(() => {});
    }, 60_000);
    servicesSweep.unref?.();
    servicesSweepTimer = servicesSweep;
  }
  if (repoImageService) {
    repoImageServices.set(config, repoImageService);
  }

  app.get("/api/repo-images", (c) =>
    c.json({ images: repoImageService?.statuses() ?? [], services: repoServices?.statuses() ?? [] }, 200)
  );

  app.get("/api/egress-hosts", (c) => c.json({ grants: db.listEgressHostGrants() }, 200));

  app.delete("/api/egress-hosts/:repoName/:host", (c) => {
    const removed = db.deleteEgressHostGrant(c.req.param("repoName"), c.req.param("host"));
    return removed
      ? c.json({ ok: true }, 200)
      : c.json(errorBody("not_found", "No such host grant"), 404);
  });

  app.get("/api/broker-grants", (c) => {
    const payload: ListBrokerGrantsResponse = {
      grants: db.listBrokerGrants(),
      envAdminRepos: config.broker?.adminRepos ?? []
    };
    return c.json(payload, 200);
  });

  app.delete("/api/broker-grants/:repoName/:scope", (c) => {
    const scope = c.req.param("scope");
    if (scope !== "admin_read") {
      return c.json(errorBody("bad_request", `Unknown broker scope "${scope}"`), 400);
    }
    const removed = db.deleteBrokerGrant(c.req.param("repoName"), scope);
    return removed
      ? c.json({ ok: true }, 200)
      : c.json(errorBody("not_found", "No such broker grant"), 404);
  });

  const rejectSessionWaiters = (sessionId: string, error: Error) => {
    for (const [approvalId, waiter] of pendingApprovalWaiters.entries()) {
      if (waiter.sessionId === sessionId) {
        pendingApprovalWaiters.delete(approvalId);
        waiter.reject(error);
      }
    }
    for (const [questionId, waiter] of pendingQuestionWaiters.entries()) {
      if (waiter.sessionId === sessionId) {
        pendingQuestionWaiters.delete(questionId);
        waiter.reject(error);
      }
    }
  };

  const expirePendingPrompts = (sessionId: string) => {
    try {
      for (const approval of db.expirePendingApprovals(sessionId)) {
        const event = db.appendEvent({
          sessionId,
          type: "approval_resolved",
          payload: { approval }
        });
        eventBus.publish(sessionId, event);
      }
      for (const question of db.expirePendingQuestions(sessionId)) {
        const event = db.appendEvent({
          sessionId,
          type: "question_answered",
          payload: { question }
        });
        eventBus.publish(sessionId, event);
      }
    } catch {
      // Database may already be closed during shutdown.
    }
  };

  const failImmediate = (
    c: Context<{ Variables: AuthVariables }>,
    sessionId: string,
    userMessage: ChatMessage,
    errorCode: "runtime_unavailable" | "runtime_error",
    message: string
  ) => {
    safeAppendAndPublish(sessionId, "turn_error", { error: message });
    return c.json(
      {
        error: errorCode,
        message,
        status: "error",
        userMessage
      } satisfies ChatApiErrorResponse,
      502
    );
  };

  const resolveSessionTurnTargets = (session: SessionRecord) => {
    let resolvedRepoPath: string | null = null;
    if (session.repoName !== null) {
      try {
        resolvedRepoPath = resolveRepoPath(config.reposRoot, session.repoName);
      } catch (error) {
        const message =
          error instanceof RepoPathError ? error.message : "Session repository is unavailable";
        return { ok: false as const, body: errorBody("invalid_repo", message) };
      }
    }

    let resolvedAttachments: ResolvedAttachedResource[] = [];
    try {
      resolvedAttachments = validateAttachedResources(workspaceRoots, session.attachedResources);
    } catch (error) {
      const message =
        error instanceof ResourcePathError ? error.message : "Session attached resource is unavailable";
      return { ok: false as const, body: errorBody("invalid_resource", message) };
    }

    if (resolvedRepoPath === null && resolvedAttachments.length === 0) {
      return {
        ok: false as const,
        body: errorBody("invalid_resource", "Session has no valid repo or attached resource")
      };
    }

    return { ok: true as const, resolvedRepoPath, resolvedAttachments };
  };

  interface StartTurnExecutionInput {
    sessionId: string;
    detail: NonNullable<ReturnType<RelayDatabase["getSession"]>>;
    resolvedRepoPath: string | null;
    resolvedAttachments: ResolvedAttachedResource[];
    runtimePromptText: string;
    turnImages: TurnImagePayload[];
    priorMessages: ChatMessage[];
  }

  type ManagedTurnSource =
    | {
        kind: "prompt";
        resolvedAttachments: ResolvedAttachedResource[];
        runtimePromptText: string;
        turnImages: TurnImagePayload[];
        priorMessages: ChatMessage[];
      }
    | {
        kind: "autonomous";
        attach: AutonomousTurnAttach;
      };

  const runManagedTurn = ({
    sessionId,
    detail,
    resolvedRepoPath,
    source
  }: {
    sessionId: string;
    detail: NonNullable<ReturnType<RelayDatabase["getSession"]>>;
    resolvedRepoPath: string | null;
    source: ManagedTurnSource;
  }): void => {
    if (!activeRuntime) {
      throw new Error("Active runtime is required to start turn execution");
    }

    const abortController = new AbortController();
    let turnOutputsDir: string | undefined;
    try {
      turnOutputsDir = ensureSessionOutputsDir(sessionOutputsRoot, sessionId);
    } catch (error) {
      console.warn("Couldn't prepare the session outputs folder", error);
    }
    const pathScope: SessionPathScope = {
      roots: workspaceRoots,
      repoName: detail.session.repoName,
      attachedResources: detail.session.attachedResources,
      ...(turnOutputsDir ? { sessionOutputsDir: turnOutputsDir } : {})
    };
    // Auto (task) sessions: autonomy is read fresh, so changing it mid-run applies at once.
    const linkedTaskId = detail.session.origin === "auto" ? detail.session.taskId ?? null : null;
    const currentTaskAutonomy = (): TaskAutonomy | null =>
      linkedTaskId ? db.getTask(linkedTaskId)?.autonomy ?? null : null;
    let humanWaits = 0;
    /** blocked while the run waits on the user (push notification already sent); running after. */
    const setTaskBlocked = (blocked: boolean) => {
      if (!linkedTaskId) {
        return;
      }
      humanWaits = Math.max(0, humanWaits + (blocked ? 1 : -1));
      const task = db.getTask(linkedTaskId);
      if (!task) {
        return;
      }
      if (humanWaits > 0 && task.state === "running") {
        db.updateTaskState(linkedTaskId, { state: "blocked" });
      } else if (humanWaits === 0 && task.state === "blocked") {
        db.updateTaskState(linkedTaskId, { state: "running" });
      }
    };

    // Free the session's active-turn slot as soon as the turn's outcome is known, so clients that
    // react to turn_done/turn_error/turn_cancelled never hit a stale "turn is active" conflict.
    // Only release our own entry: a follow-up turn may already have registered a new one.
    const releaseActiveTurn = () => {
      if (activeTurns.get(sessionId)?.abortController === abortController) {
        activeTurns.delete(sessionId);
      }
    };

    const done = (async () => {
      const turnWrittenPaths = new Set<string>();
      const turnStartedAtMs = Date.now();
      // What the agent has written so far, kept as its reply if the turn is cut off.
      let streamedText = "";
      let hadOutput = false;
      // Tool calls the path guard blocked this turn, and how much reply text existed at the last one.
      const turnBlockedCalls: BlockedToolCall[] = [];
      let streamedLengthAtLastBlock = 0;
      const turnOutcome: { kind: "completed" | "failed" | "cancelled" } = { kind: "failed" };
      const savePartialReply = (kind: TurnInterruption): ChatMessage | undefined => {
        if (!streamedText.trim() && !hadOutput) {
          return undefined;
        }
        try {
          const saved = db.addMessage({ sessionId, role: "assistant", content: streamedText });
          return { ...saved, interrupted: kind };
        } catch {
          // Database may already be closed during shutdown.
          return undefined;
        }
      };
      const endCancelled = () => {
        turnOutcome.kind = "cancelled";
        const restart = interruptedForRestart.has(sessionId);
        tracker.onTurnSettled("cancelled");
        const message = savePartialReply(restart ? "restart" : "cancelled");
        releaseActiveTurn();
        safeAppendAndPublish(sessionId, "turn_cancelled", {
          reason: restart ? RESTART_PAUSE_REASON : "Cancelled by user",
          ...(message ? { message } : {})
        });
      };
      const recordWrittenPaths = (paths: readonly string[]) => {
        for (const p of paths) {
          if (p.trim()) {
            turnWrittenPaths.add(p.trim());
          }
        }
      };
      const tracker = createBackgroundTaskTracker({
        onTaskUpdate(task) {
          if (abortController.signal.aborted) {
            return;
          }
          safeAppendAndPublish(sessionId, "background_task_update", { task });
        }
      });

      const turnHandlers: AutonomousTurnHandlers = {
        signal: abortController.signal,
        hasRunningBackgroundTasks: () => tracker.hasRunningTasks(),
        onLiveness(update) {
          if (abortController.signal.aborted) {
            return;
          }
          safeAppendAndPublish(sessionId, "turn_liveness", update);
        },
        registerTurnControls(controls) {
          if (controls) {
            turnControlsBySession.set(sessionId, controls);
          } else {
            turnControlsBySession.delete(sessionId);
          }
        },
        onDelta(delta) {
          if (!delta || abortController.signal.aborted) {
            return;
          }
          tracker.onAssistantDelta();
          streamedText += delta;
          safeAppendAndPublish(sessionId, "assistant_delta", { delta });
        },
        onThoughtDelta(delta) {
          if (!delta || abortController.signal.aborted) {
            return;
          }
          hadOutput = true;
          safeAppendAndPublish(sessionId, "thought_delta", { delta });
        },
        onToolCall(update, rawMeta) {
          if (abortController.signal.aborted) {
            return;
          }
          tracker.onToolCall(rawMeta ?? update);
          hadOutput = true;
          const combined = `${update.title} ${update.detail ?? ""}`;
          if (/write|edit|create|save|patch/i.test(combined)) {
            recordWrittenPaths(extractMarkdownPathsFromToolText(combined));
          }
          safeAppendAndPublish(sessionId, "tool_call", update);
        },
        onBackgroundTaskUpdate(task) {
          if (abortController.signal.aborted) {
            return;
          }
          tracker.onNativeBackgroundUpdate(task);
        },
        onPlanUpdate(planUpdate) {
          if (abortController.signal.aborted) {
            return;
          }
          safeAppendAndPublish(sessionId, "plan_update", planUpdate);
        },
        onUsageUpdate(usageUpdate) {
          if (abortController.signal.aborted) {
            return;
          }
          safeAppendAndPublish(sessionId, "usage_update", usageUpdate);
          if (usageUpdate.rateLimit) {
            providerControl.noteRateLimit?.(detail.session.providerId, usageUpdate.rateLimit);
          }
        },
        onConfigOptionUpdate(update) {
          if (abortController.signal.aborted) {
            return;
          }
          try {
            const latest = db.getSession(sessionId);
            if (latest) {
              const mergedAcpConfig = { ...latest.session.acpConfig, ...update.configValues };
              const effortVal = mergedAcpConfig.thought_level;
              db.updateSession(sessionId, {
                acpConfig: mergedAcpConfig,
                ...(mergedAcpConfig.model ? { model: mergedAcpConfig.model } : {}),
                ...(effortVal && VALID_REASONING_EFFORTS.has(effortVal as ReasoningEffort)
                  ? { effort: effortVal as ReasoningEffort }
                  : {})
              });
            }
          } catch {
            // Ignore DB errors if closed mid-shutdown.
          }
          safeAppendAndPublish(sessionId, "config_option_update", update);
        },
        onAvailableCommandsUpdate(commands) {
          if (abortController.signal.aborted) {
            return;
          }
          const existingCaps = providerControl.getCachedCapabilities(detail.session.providerId);
          const hadCommands = Boolean(existingCaps && existingCaps.availableCommands.length > 0);
          const changed =
            hadCommands &&
            JSON.stringify(existingCaps!.availableCommands) !== JSON.stringify(commands);
          if (existingCaps) {
            providerControl.recordCapabilities(detail.session.providerId, {
              ...existingCaps,
              availableCommands: commands
            });
          }
          if (changed) {
            safeAppendAndPublish(sessionId, "available_commands_update", {
              availableCommands: commands
            });
          }
        },
        onSessionInfoUpdate(title) {
          if (abortController.signal.aborted || !title.trim()) {
            return;
          }
          try {
            if (!db.applyAgentTitle(sessionId, title.trim())) {
              // The user renamed this session: keep their title.
              return;
            }
          } catch {
            // Ignore DB errors if closed mid-shutdown.
            return;
          }
          safeAppendAndPublish(sessionId, "session_info_update", { title: title.trim() });
        },
        async onPermissionRequest(params) {
          if (abortController.signal.aborted) {
            throw new TurnCancelledError();
          }

          const classification = classifyPermissionRequest(params, pathScope);
          if (classification.action === "auto_deny") {
            recordAutoDeny(sessionId, params, classification);
            turnBlockedCalls.push({
              title: formatApprovalTitle(
                params,
                classification.toolName,
                classification.targetPaths,
                classification.command
              ),
              reason: classification.denyReason ?? "Blocked by the session's path policy"
            });
            streamedLengthAtLastBlock = streamedText.length;
            return buildPermissionOutcome(params, "deny");
          }
          if (classification.action === "allow") {
            if (classification.accessMode === "write") {
              recordWrittenPaths(classification.targetPaths);
              recordWrittenPaths(classification.resolvedPaths);
            }
            return buildPermissionOutcome(params, "approve");
          }
          if (
            classification.tier === 1 &&
            db.isToolApprovedForSession(sessionId, classification.toolName)
          ) {
            if (classification.accessMode === "write") {
              recordWrittenPaths(classification.targetPaths);
              recordWrittenPaths(classification.resolvedPaths);
            }
            return buildPermissionOutcome(params, "approve_session");
          }

          let notePreview: ProposedNoteDiffPreview | null = null;
          if (classification.noteProposal) {
            const proposal = classification.noteProposal;
            let proposedContent = proposal.proposedContent;
            if (
              proposedContent === undefined &&
              proposal.oldText !== undefined &&
              proposal.newText !== undefined
            ) {
              const currentPath = path.resolve(
                workspaceRoots.uploadedDocsRoot,
                "notes",
                proposal.noteRelPath
              );
              const existing = fs.existsSync(currentPath)
                ? fs.readFileSync(currentPath, "utf8")
                : "";
              if (!existing.includes(proposal.oldText)) {
                return buildPermissionOutcome(params, "deny");
              }
              proposedContent = existing.replace(proposal.oldText, proposal.newText);
            }
            if (proposedContent === undefined) {
              return buildPermissionOutcome(params, "deny");
            }
            try {
              notePreview = computeProposedNoteDiff(
                workspaceRoots.uploadedDocsRoot,
                proposal.noteRelPath,
                proposedContent
              );
            } catch {
              return buildPermissionOutcome(params, "deny");
            }
          }

          // Task sessions follow the task's autonomy; chat sessions their own (plan 22).
          // Both are read fresh, so changing them mid-turn applies to the next request.
          const taskAutonomy = currentTaskAutonomy();
          const newDependency = Boolean(
            classification.command && isNewDependencyCommand(classification.command)
          );
          const autoApproved = autoApproves(
            {
              task: taskAutonomy,
              session: taskAutonomy === null ? db.getSessionAutonomy(sessionId) : null
            },
            classification,
            { newDependencies: db.isToolApprovedForSession(sessionId, NEW_DEPENDENCY_GRANT) }
          );

          let decision: ApprovalDecision;
          if (autoApproved) {
            decision = "approve";
          } else {
            const approval = db.createApproval({
              sessionId,
              toolName: classification.toolName,
              tier: classification.tier,
              title: formatApprovalTitle(
                params,
                classification.toolName,
                classification.targetPaths,
                classification.command
              ),
              detail: {
                tier: classification.tier,
                accessMode: classification.accessMode,
                targetPaths: classification.targetPaths,
                resolvedPaths: classification.resolvedPaths,
                ...(classification.command ? { command: classification.command } : {}),
                // "Allow for this session" on an install grants installs only (plan 23).
                ...(newDependency ? { newDependency: true, sessionGrant: NEW_DEPENDENCY_GRANT } : {}),
                ...(notePreview
                  ? {
                      noteProposal: {
                        relativePath: notePreview.docRelativePath,
                        unifiedDiff: notePreview.unifiedDiff,
                        hunks: notePreview.hunks
                      }
                    }
                  : {})
              }
            });
            safeAppendAndPublish(sessionId, "approval_required", { approval });
            setTaskBlocked(true);

            decision = await new Promise<ApprovalDecision>((resolve, reject) => {
              const onAbort = () => {
                pendingApprovalWaiters.delete(approval.id);
                reject(new TurnCancelledError());
              };
              pendingApprovalWaiters.set(approval.id, {
                sessionId,
                resolve(chosen) {
                  abortController.signal.removeEventListener("abort", onAbort);
                  pendingApprovalWaiters.delete(approval.id);
                  resolve(chosen);
                },
                reject(err) {
                  abortController.signal.removeEventListener("abort", onAbort);
                  pendingApprovalWaiters.delete(approval.id);
                  reject(err);
                }
              });
              abortController.signal.addEventListener("abort", onAbort, { once: true });
            }).finally(() => setTaskBlocked(false));
          }

          if (decision === "approve" || decision === "approve_session") {
            if (classification.command) {
              const brokerAction = parseMutatingRelayCtlAction(classification.command);
              if (brokerAction) {
                relayBroker?.allowPendingAction(sessionId, brokerAction);
              }
            }
            if (classification.accessMode === "write") {
              recordWrittenPaths(classification.targetPaths);
              recordWrittenPaths(classification.resolvedPaths);
            }
            if (notePreview) {
              const saved = await saveLivingNote({
                db,
                uploadedDocsRoot: workspaceRoots.uploadedDocsRoot,
                notePath: notePreview.noteRelPath,
                content: notePreview.proposedContent,
                commitMessage: `AI-approved note update: ${notePreview.noteRelPath}`
              });
              storageService.enqueue("adb_index_document", { target: saved.document.id });
            }
          }

          // A narrow session grant is kept by the relay; the agent is told "once" so it keeps
          // asking, instead of remembering "always" for the whole tool.
          return buildPermissionOutcome(
            params,
            decision === "approve_session" && newDependency ? "approve" : decision
          );
        },
        async onQuestionRequest(params) {
          if (abortController.signal.aborted) {
            throw new TurnCancelledError();
          }

          const parsed = parseQuestionRequestParams(params);
          const question = db.createQuestion({
            sessionId,
            prompt: parsed.prompt,
            options: parsed.options,
            allowFreeText: parsed.allowFreeText
          });
          safeAppendAndPublish(sessionId, "question_required", { question });
          setTaskBlocked(true);

          return await new Promise<QuestionAnswer>((resolve, reject) => {
            const onAbort = () => {
              pendingQuestionWaiters.delete(question.id);
              reject(new TurnCancelledError());
            };
            pendingQuestionWaiters.set(question.id, {
              sessionId,
              resolve(answer) {
                abortController.signal.removeEventListener("abort", onAbort);
                pendingQuestionWaiters.delete(question.id);
                resolve(answer);
              },
              reject(err) {
                abortController.signal.removeEventListener("abort", onAbort);
                pendingQuestionWaiters.delete(question.id);
                reject(err);
              }
            });
            abortController.signal.addEventListener("abort", onAbort, { once: true });
          }).finally(() => setTaskBlocked(false));
        }
      };

      try {
        let turnResult: RunTurnResult;
        if (source.kind === "autonomous") {
          turnResult = await source.attach(turnHandlers);
        } else {
          const attachedScopePaths = source.resolvedAttachments.map((item) =>
            config.runtimeMode === "docker-acp" ? item.containerPath : item.hostPath
          );
          const primaryAttachment = source.resolvedAttachments[0];
          const turnRepoPath =
            resolvedRepoPath ??
            (primaryAttachment!.resource.kind === "file"
              ? path.dirname(primaryAttachment!.hostPath)
              : primaryAttachment!.hostPath);

          // Plan 23 C: notice a new or changed repo image (asks; never waits for a build).
          if (repoImageService && detail.session.repoName) {
            await repoImageService
              .prepare({ repoName: detail.session.repoName, sessionId })
              .catch((error: unknown) => console.warn("Repo image check failed", error));
          }
          // Plan 23 D: start or update this session's services before its sandbox starts.
          if (repoServices && detail.session.repoName) {
            await repoServices
              .prepare({ repoName: detail.session.repoName, sessionId })
              .catch((error: unknown) => console.warn("Repo services check failed", error));
          }
          if (resolvedRepoPath) {
            excludeVerifyOutput(resolvedRepoPath);
            excludeAgentWorktrees(resolvedRepoPath);
          }
          let effectivePromptText = source.runtimePromptText;
          // Plan 48 D3: memory brief (first turn for autoBrief sessions, every turn in Ask Brain).
          const brief = await buildMemoryBrief({
            session: detail.session,
            prompt: source.runtimePromptText,
            isFirstTurn: source.priorMessages.length === 0,
            search: searchMemoryWithFallback,
            listRecentSessions: () =>
              db
                .listSessions({ nonEmptyOnly: true })
                .sort((x, y) => y.updatedAt.localeCompare(x.updatedAt))
          });
          if (brief) {
            effectivePromptText = `${brief}\n\n${source.runtimePromptText}`;
          }
          // Another session running in the same checkout: steer this agent into its own worktree.
          const checkoutNote = sharedCheckoutNote(
            countOtherActiveSessionsOnRepo(activeTurns, sessionId, detail.session.repoName)
          );
          if (checkoutNote) {
            effectivePromptText = `${checkoutNote}\n\n${effectivePromptText}`;
          }
          turnResult = await activeRuntime.runTurn({
            ...turnHandlers,
            sessionId,
            providerId: detail.session.providerId,
            repoName: detail.session.repoName,
            repoPath: turnRepoPath,
            attachedResources: detail.session.attachedResources,
            attachedScopePaths,
            mode: detail.session.mode,
            model: detail.session.model,
            effort: detail.session.effort,
            acpConfig: detail.session.acpConfig,
            prompt: effectivePromptText,
            ...(source.turnImages.length > 0 ? { images: source.turnImages } : {}),
            priorMessages: source.priorMessages,
            // Auto (task) sandboxes get less CPU so manual sessions stay responsive.
            ...(detail.session.origin === "auto" ? { sandboxCpus: taskSandboxCpus } : {}),
            // Reopen the agent's own session after a restart or recycle (plan 20).
            agentSessionId: db.getAgentSessionId(sessionId),
            onAgentSession(info) {
              try {
                const stored = db.getAgentSessionId(sessionId);
                db.setAgentSessionId(sessionId, info.agentSessionId);
                console.log(
                  `[relay] session ${sessionId}: ${info.how} ${detail.session.providerId} conversation ${info.agentSessionId}` +
                    (stored && info.how === "new" ? ` (could not reopen ${stored})` : "")
                );
                // Plan 26: show it when it matters (reopened, or a stored one couldn't be).
                if (info.how !== "new" || stored) {
                  safeAppendAndPublish(sessionId, "agent_session_opened", {
                    how: info.how,
                    providerId: detail.session.providerId
                  });
                }
              } catch {
                // Database may already be closed during shutdown.
              }
            },
            onCapabilitiesObserved(snapshot) {
              providerControl.recordCapabilities(detail.session.providerId, snapshot);
            }
          });
        }
        const { fullText, usage } = turnResult;

        if (abortController.signal.aborted) {
          rejectSessionWaiters(sessionId, new TurnCancelledError());
          expirePendingPrompts(sessionId);
          endCancelled();
          return;
        }

        turnOutcome.kind = "completed";
        tracker.onTurnSettled("completed");
        const assistantMessage = db.addMessage({
          sessionId,
          role: "assistant",
          content: fullText
        });
        const recordedUsage = usage
          ? db.recordTurnUsage({
              sessionId,
              messageId: assistantMessage.id,
              providerId: detail.session.providerId,
              modelId: detail.session.model,
              ...usage
            })
          : undefined;
        const capturedArtifacts = extractTurnArtifacts({
          sessionMode: detail.session.mode,
          repoName: detail.session.repoName,
          repoPath: resolvedRepoPath,
          fullText,
          writtenPaths: [...turnWrittenPaths]
        });
        for (const candidate of capturedArtifacts) {
          const artifact = db.upsertArtifact({
            sessionId,
            messageId: assistantMessage.id,
            repoName: detail.session.repoName,
            ...candidate
          });
          safeAppendAndPublish(sessionId, "artifact_saved", { artifact });
          storageService.enqueue("adb_index_artifact", { target: artifact.id });
        }
        releaseActiveTurn();
        safeAppendAndPublish(sessionId, "turn_done", {
          message: assistantMessage,
          ...(recordedUsage ? { usage: recordedUsage } : {})
        });
        scheduleSessionIndex(sessionId);
        // Plan 34: files the agent made for the user become downloadable `output` artifacts —
        // anything new or changed in the session outputs folder (including from earlier,
        // cut-off turns) plus deliverable types (PDFs, images, office docs…) it wrote to the repo.
        // Runs after turn_done so the scan never delays the end of the turn.
        void (async () => {
          try {
            const changedFiles = [
              ...(turnOutputsDir ? findChangedOutputs(turnOutputsDir, 0) : []),
              ...(resolvedRepoPath
                ? await findChangedRepoDeliverables(resolvedRepoPath, turnStartedAtMs)
                : [])
            ];
            for (const candidate of buildOutputArtifactCandidates(changedFiles)) {
              if (db.hasSessionArtifactSource(sessionId, candidate.sourceHash)) {
                continue;
              }
              const artifact = db.upsertArtifact({
                sessionId,
                messageId: assistantMessage.id,
                repoName: detail.session.repoName,
                ...candidate
              });
              safeAppendAndPublish(sessionId, "artifact_saved", { artifact });
              storageService.enqueue("adb_index_artifact", { target: artifact.id });
            }
          } catch (error) {
            console.warn("Couldn't capture the turn's output files", error);
          }
        })();
      } catch (error) {
        const err = error instanceof Error ? error : new Error(String(error));
        rejectSessionWaiters(sessionId, err);
        expirePendingPrompts(sessionId);
        if (
          interruptedForRestart.has(sessionId) ||
          error instanceof TurnCancelledError ||
          abortController.signal.aborted
        ) {
          endCancelled();
          return;
        }
        tracker.onTurnSettled("failed");
        const message = savePartialReply("error");
        releaseActiveTurn();
        safeAppendAndPublish(sessionId, "turn_error", {
          error: explainSignInError(err.message, detail.session.providerId),
          ...(message ? { message } : {})
        });
      } finally {
        tracker.dispose();
        releaseActiveTurn();
        providerControl.invalidateQuota?.(detail.session.providerId);
        if (detail.session.origin !== "auto") {
          const published = publishedJobBySessionTurn.get(sessionId);
          const pending = pendingManualVerificationBySession.get(sessionId);
          if (published) {
            publishedJobBySessionTurn.delete(sessionId);
            pendingManualVerificationBySession.delete(sessionId);
            const publishedJob = db.getVerificationJob(published.jobId);
            if (publishedJob) {
              postVerificationReportMessage(sessionId, publishedJob, published.reportNote);
            }
          } else if (pending && turnOutcome.kind !== "completed") {
            pendingManualVerificationBySession.delete(sessionId);
            try {
              const failedJob = db.updateVerificationJob(pending.jobId, {
                state: turnOutcome.kind === "cancelled" ? "error" : "failed",
                error:
                  turnOutcome.kind === "cancelled"
                    ? "Verification turn was cancelled."
                    : "Verification turn failed before completing.",
                endedAt: new Date().toISOString()
              });
              if (failedJob) {
                verificationListeners.forEach((listener) => listener(failedJob));
              }
            } catch {
              // Database closed during shutdown.
            }
          } else if (turnOutcome.kind === "completed" && resolvedRepoPath && detail.session.repoName) {
            if (pending) {
              pendingManualVerificationBySession.delete(sessionId);
              await collectAndPublishVerification({
                sessionId,
                repoName: detail.session.repoName,
                kind: pending.kind,
                taskId: detail.session.taskId ?? null,
                existingJobId: pending.jobId,
                requireMedia: true
              }).catch((err: unknown) => console.warn("[verify] post-turn verification failed:", err));
            } else if (findVerificationOutput(sessionId, detail.session.repoName)) {
              await collectAndPublishVerification({
                sessionId,
                repoName: detail.session.repoName,
                kind: "screenshots",
                taskId: detail.session.taskId ?? null,
                requireMedia: false
              }).catch((err: unknown) => console.warn("[verify] auto-collect failed:", err));
            }
          }
        }
      }
      // Plan 35: a finished turn hands over to the next queued message. A cancelled or failed
      // turn holds the queue (the user decides: "Send now" or delete) so one failure can't
      // cascade through everything waiting.
      if (turnOutcome.kind === "completed") {
        let startedQueued = false;
        try {
          startedQueued = drainQueue(sessionId);
        } catch (error) {
          console.warn("Couldn't start the next queued message", error);
        }
        // An agent that ended its turn on a blocked tool call gets told what happened and carries
        // on (or asks the user). A queued message from the user goes first; tasks have their own loop.
        const stopped = stoppedAfterBlock({
          blockedCount: turnBlockedCalls.length,
          textAfterLastBlock: streamedText.slice(streamedLengthAtLastBlock)
        });
        const continues = blockedContinuesBySession.get(sessionId) ?? 0;
        if (!stopped || startedQueued || detail.session.origin === "auto") {
          blockedContinuesBySession.delete(sessionId);
        } else if (continues >= MAX_BLOCKED_TOOL_CONTINUES) {
          blockedContinuesBySession.delete(sessionId);
        } else {
          blockedContinuesBySession.set(sessionId, continues + 1);
          void runPromptInSession(sessionId, buildBlockedToolContinuePrompt(turnBlockedCalls)).catch(
            (error: unknown) => console.warn("Couldn't continue the turn after a blocked tool call", error)
          );
        }
      }
    })();

    // Plan 51: the agent is working again, so it isn't waiting; recheck once the turn has ended.
    db.clearBackgroundWait(sessionId);
    void done.then(
      () => setTimeout(() => syncBackgroundWaitsRef.current(), 0),
      () => setTimeout(() => syncBackgroundWaitsRef.current(), 0)
    );
    activeTurns.set(sessionId, { abortController, done, repoName: detail.session.repoName });
  };

  const startTurnExecution = ({
    sessionId,
    detail,
    resolvedRepoPath,
    resolvedAttachments,
    runtimePromptText,
    turnImages,
    priorMessages
  }: StartTurnExecutionInput): void => {
    runManagedTurn({
      sessionId,
      detail,
      resolvedRepoPath,
      source: {
        kind: "prompt",
        resolvedAttachments,
        runtimePromptText,
        turnImages,
        priorMessages
      }
    });
  };

  const handleAutonomousTurn: AutonomousTurnHandler = (sessionId, attach) => {
    if (draining || !activeRuntime || activeTurns.has(sessionId) || db.hasPendingTurn(sessionId)) {
      return false;
    }
    const detail = db.getSession(sessionId);
    if (!detail) {
      return false;
    }
    const resolvedTargets = resolveSessionTurnTargets(detail.session);
    if (!resolvedTargets.ok) {
      return false;
    }
    runManagedTurn({
      sessionId,
      detail,
      resolvedRepoPath: resolvedTargets.resolvedRepoPath,
      source: {
        kind: "autonomous",
        attach
      }
    });
    return true;
  };
  activeRuntime?.onAutonomousTurn?.(handleAutonomousTurn);

  // ---- Task runner: PRD tasks run in auto sessions with no browser attached --------------
  const startTaskTurn = async (task: TaskRecord, prompt: string): Promise<StartedTaskTurn> => {
    if (!activeRuntime) {
      throw new Error(`Runtime mode "${config.runtimeMode}" is not configured`);
    }
    const providerId = task.agent && providerRegistry.has(task.agent) ? task.agent : resolveDefaultProviderId();
    const attachedResources = validateAttachedResources(
      workspaceRoots,
      task.context.map((entry) => {
        const [zone, ...rest] = entry.replace(/^\/+/, "").split("/");
        if (!zone || !isValidResourceZone(zone)) {
          throw new Error(`Context "${entry}" must start with context/, repos/ or uploaded_documents/`);
        }
        const resource: AttachedResource = { zone, path: rest.join("/"), kind: "directory" };
        return resource;
      })
    ).map((item) => item.resource);
    resolveRepoPath(config.reposRoot, task.repo ?? "");
    const session = db.createSession({
      repoName: task.repo,
      attachedResources,
      providerId,
      mode: "execute",
      model: task.model ?? (db.getRelaySetting(defaultModelSetting(providerId)) || null),
      title: task.title,
      origin: "auto",
      taskId: task.id,
      autoBrief: Boolean(task.autoBrief)
    });
    let images: string[] = [];
    try {
      images = readTask(workspaceRoots.uploadedDocsRoot, task).images.slice(0, MAX_TASK_IMAGES);
    } catch {
      images = [];
    }
    const promptWithImages =
      images.length > 0
        ? `${prompt}\n\nThe PRD includes ${images.length} attached image${images.length === 1 ? "" : "s"} (screenshots or mockups); use them as part of the requirements.`
        : prompt;
    return await runPromptInSession(session.id, promptWithImages, images);
  };

  /** Copy a task's pasted images into the session as attachments of its next message. */
  const attachTaskImages = async (sessionId: string, names: readonly string[]): Promise<string[]> => {
    const ids: string[] = [];
    for (const name of names.slice(0, MAX_ATTACHMENTS_PER_MESSAGE)) {
      const file = resolveTaskImage(workspaceRoots.uploadedDocsRoot, name);
      if (!file || !fs.existsSync(file)) {
        continue;
      }
      const optimized = await attachmentStore.optimizeAndHashUpload({
        buffer: fs.readFileSync(file),
        filename: name,
        declaredMime: name.endsWith(".jpg") || name.endsWith(".jpeg") ? "image/jpeg" : `image/${name.split(".").pop()}`
      });
      const id = randomUUID();
      const storedName = `${id}${optimized.extension}`;
      attachmentStore.writeOptimizedUpload({ sessionId, storedName, buffer: optimized.buffer });
      db.createPendingAttachment({
        id,
        sessionId,
        filename: optimized.filename,
        storedName,
        mimeType: optimized.mimeType,
        sizeBytes: optimized.sizeBytes,
        sha256: optimized.sha256,
        createdAt: new Date().toISOString()
      });
      ids.push(id);
    }
    return ids;
  };

  /** Add a user prompt to a session and run it, resolving with how the turn ended. */
  const runPromptInSession = async (
    sessionId: string,
    prompt: string,
    imageNames: readonly string[] = []
  ): Promise<StartedTaskTurn> => {
    const detail = db.getSession(sessionId);
    if (!detail) {
      throw new Error("The task's session no longer exists");
    }
    if (activeTurns.has(sessionId)) {
      throw new Error("The task's session is already running a turn");
    }
    const session = detail.session;
    const resolvedTargets = resolveSessionTurnTargets(detail.session);
    if (!resolvedTargets.ok) {
      throw new Error("The task's repository or context couldn't be opened");
    }
    // Watch for the turn's end before starting it.
    const outcome = new Promise<TurnOutcome>((resolve) => {
      const unsubscribe = eventBus.subscribe(session.id, (event) => {
        if (event.type === "turn_done") {
          unsubscribe();
          resolve({ kind: "done", text: event.payload.message.content });
        } else if (event.type === "turn_error") {
          unsubscribe();
          resolve({ kind: "error", error: event.payload.error });
        } else if (event.type === "turn_cancelled") {
          unsubscribe();
          resolve({ kind: "cancelled" });
        }
      });
    });
    const attachmentIds = imageNames.length > 0 ? await attachTaskImages(session.id, imageNames) : [];
    const userMessage = db.addMessage({
      sessionId: session.id,
      role: "user",
      content: prompt,
      ...(attachmentIds.length > 0 ? { attachmentIds } : {})
    });
    const turnImages =
      attachmentIds.length > 0 ? attachmentStore.loadTurnImages(db.listMessageAttachments(session.id, userMessage.id)) : [];
    safeAppendAndPublish(session.id, "user_message", { message: userMessage });
    startTurnExecution({
      sessionId: session.id,
      detail,
      resolvedRepoPath: resolvedTargets.resolvedRepoPath,
      resolvedAttachments: resolvedTargets.resolvedAttachments,
      runtimePromptText: prompt,
      turnImages,
      priorMessages: detail.messages
    });
    return { sessionId: session.id, outcome };
  };

  // ---- Verification startup maintenance & task verification hook (Plan 29) ----------------
  queueMicrotask(() => {
    try {
      for (const stale of db.listVerificationJobs({ states: ["queued", "running"] })) {
        db.updateVerificationJob(stale.id, {
          state: "error",
          error: "Verification was interrupted when the relay restarted.",
          endedAt: new Date().toISOString()
        });
      }
      db.pruneBrokerAuditBefore(new Date(Date.now() - 30 * 86_400_000).toISOString());
    } catch {
      // The database may already be closed (shutdown, or an app created only briefly).
    }
  });
  try {
    // Only for real sandboxes: the skills folder belongs to the user's agents.
    const installed =
      config.runtimeMode === "docker-acp"
        ? installBuiltinSkills((config.sandbox ?? loadSandboxConfig({})).skillsRoot)
        : [];
    if (installed.length > 0) {
      console.log(`[skills] installed relay skills: ${installed.join(", ")}`);
    }
  } catch (error) {
    console.warn("[skills] couldn't install relay skills:", error);
  }

  const taskRunner = createTaskRunner({
    db,
    maxConcurrent: Number.parseInt(process.env.TASK_MAX_CONCURRENT ?? "", 10) || DEFAULT_TASK_MAX_CONCURRENT,
    readBody: (task) => readTask(workspaceRoots.uploadedDocsRoot, task).body,
    startTaskTurn,
    async resumeTaskTurn(sessionId, prompt) {
      if (!db.getSession(sessionId) || !activeRuntime) {
        return null;
      }
      return runPromptInSession(sessionId, prompt);
    },
    verifyTask: async (task, sessionId) => {
      const repoName = task.repo ?? "";
      resolveRepoPath(config.reposRoot, repoName);
      const kind: VerificationKind = task.verify === "video" ? "video" : "screenshots";

      const consumePublished = () => {
        const published = publishedJobBySessionTurn.get(sessionId);
        if (!published) {
          return null;
        }
        publishedJobBySessionTurn.delete(sessionId);
        const job = db.getVerificationJob(published.jobId);
        if (!job) {
          return null;
        }
        postVerificationReportMessage(sessionId, job, published.reportNote);
        const failedStep = job.steps.find((step) => step.status === "failed");
        return {
          state: job.state,
          reason: failedStep ? `${failedStep.name} failed` : job.error
        };
      };

      const alreadyPublished = consumePublished();
      if (alreadyPublished) {
        return alreadyPublished;
      }

      if (!findVerificationOutput(sessionId, repoName) && activeRuntime) {
        try {
          const nudge = await runPromptInSession(sessionId, buildVerificationNudgePrompt(kind));
          const nudgeOutcome = await nudge.outcome;
          if (nudgeOutcome.kind === "cancelled") {
            return { state: "error", reason: "Verification was cancelled." };
          }
          if (nudgeOutcome.kind === "error" && !findVerificationOutput(sessionId, repoName)) {
            const failedJob = db.createVerificationJob({
              sessionId,
              taskId: task.id,
              repoName,
              kind
            });
            db.updateVerificationJob(failedJob.id, {
              state: "error",
              error: nudgeOutcome.error,
              endedAt: new Date().toISOString()
            });
            return { state: "error", reason: nudgeOutcome.error };
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          const failedJob = db.createVerificationJob({
            sessionId,
            taskId: task.id,
            repoName,
            kind
          });
          db.updateVerificationJob(failedJob.id, {
            state: "error",
            error: message,
            endedAt: new Date().toISOString()
          });
          return { state: "error", reason: message };
        }
      }

      const publishedAfterNudge = consumePublished();
      if (publishedAfterNudge) {
        return publishedAfterNudge;
      }

      const { job } = await collectAndPublishVerification({
        sessionId,
        repoName,
        kind,
        taskId: task.id,
        requireMedia: true
      });
      const failedStep = job.steps.find((step) => step.status === "failed");
      return {
        state: job.state,
        reason: failedStep ? `${failedStep.name} failed` : job.error
      };
    },
    quotaResetAt: (task) =>
      providerControl.latestRateLimitReset?.(
        task.agent && providerRegistry.has(task.agent) ? task.agent : resolveDefaultProviderId()
      ) ?? null,
    async stopSession(sessionId) {
      const active = activeTurns.get(sessionId);
      if (active) {
        active.abortController.abort();
        await active.done;
      }
    }
  });
  taskRunnerRef.current = taskRunner;

  /** Start a turn for a message that was saved while the relay was draining. */
  const startTurnForSavedMessage = (sessionId: string, messageId: string): void => {
    const detail = db.getSession(sessionId);
    const index = detail ? detail.messages.findIndex((message) => message.id === messageId) : -1;
    if (!detail || index < 0 || !activeRuntime) {
      return;
    }
    const message = detail.messages[index]!;
    const resolvedTargets = resolveSessionTurnTargets(detail.session);
    if (!resolvedTargets.ok) {
      safeAppendAndPublish(sessionId, "turn_error", {
        error: "The session's repository or context couldn't be opened after the restart"
      });
      return;
    }
    const storedRows = db.listMessageAttachments(sessionId, message.id);
    startTurnExecution({
      sessionId,
      detail,
      resolvedRepoPath: resolvedTargets.resolvedRepoPath,
      resolvedAttachments: resolvedTargets.resolvedAttachments,
      runtimePromptText:
        message.content.trim().length > 0 ? message.content : "Please inspect the attached image(s).",
      turnImages: storedRows.length > 0 ? attachmentStore.loadTurnImages(storedRows) : [],
      priorMessages: detail.messages.slice(0, index)
    });
  };

  /** After a restart: continue interrupted chat turns and start messages sent during the drain. */
  const resumePendingTurns = (): void => {
    for (const pending of db.listPendingTurns()) {
      db.deletePendingTurn(pending.sessionId);
      if (activeTurns.has(pending.sessionId) || !db.getSession(pending.sessionId)) {
        continue;
      }
      const reportFailure = (error: unknown) => {
        safeAppendAndPublish(pending.sessionId, "turn_error", {
          error: `Couldn't continue after the restart: ${error instanceof Error ? error.message : String(error)}`
        });
      };
      try {
        if (pending.kind === "message" && pending.messageId) {
          startTurnForSavedMessage(pending.sessionId, pending.messageId);
        } else if (pending.kind === "resume") {
          void runPromptInSession(pending.sessionId, CHAT_RESUME_PROMPT).catch(reportFailure);
        } else if (pending.kind === "background") {
          void runPromptInSession(pending.sessionId, CHAT_BACKGROUND_RESUME_PROMPT).catch(reportFailure);
        }
      } catch (error) {
        reportFailure(error);
      }
    }
  };

  /**
   * Plan 26: a crash (OOM, kill) ends no turn. Close each turn it left open, keeping what the
   * agent wrote, and continue it in the same agent session, as after a deploy. A turn that was
   * itself a crash resume is closed but not resumed again, so a turn that crashes the relay
   * can't loop.
   */
  const recoverCrashedTurns = (): void => {
    const since = new Date(Date.now() - CRASH_RESUME_WINDOW_MS).toISOString();
    for (const sessionId of db.listOpenTurns(since)) {
      if (activeTurns.has(sessionId) || db.hasPendingTurn(sessionId)) {
        continue;
      }
      const detail = db.getSession(sessionId, { turnRunning: true });
      if (!detail) {
        continue;
      }
      const text = detail.activeTurnText ?? "";
      let message: ChatMessage | undefined;
      if (text.trim() || detail.activeTurnActivity) {
        message = { ...db.addMessage({ sessionId, role: "assistant", content: text }), interrupted: "restart" };
      }
      safeAppendAndPublish(sessionId, "turn_cancelled", {
        reason: RELAY_CRASH_REASON,
        ...(message ? { message } : {})
      });
      const lastUser = [...detail.messages].reverse().find((item) => item.role === "user");
      if (lastUser?.content === CHAT_CRASH_RESUME_PROMPT) {
        console.warn(`[relay] not resuming session ${sessionId}: its crash resume was cut off by another crash`);
        continue;
      }
      void runPromptInSession(sessionId, CHAT_CRASH_RESUME_PROMPT).catch((error: unknown) => {
        safeAppendAndPublish(sessionId, "turn_error", {
          error: `Couldn't continue after the restart: ${error instanceof Error ? error.message : String(error)}`
        });
      });
    }
  };

  /**
   * Plan 51: keep `background_waits` equal to the warm sessions whose turn has ended but whose agent
   * is still waiting on background work (a CI or deploy watch). Because it is written while the
   * wait is open, a crash leaves it behind just like a deploy does, and the next boot wakes them.
   */
  const syncBackgroundWaits = (): void => {
    if (!backgroundWaitsLive || !activeRuntime?.getPoolSnapshot) {
      return;
    }
    try {
      const waiting = new Set<string>();
      for (const entry of activeRuntime.getPoolSnapshot()) {
        if (!entry.openBackgroundWork || activeTurns.has(entry.sessionId)) {
          continue;
        }
        const session = db.getSession(entry.sessionId, { limit: 1 })?.session;
        if (!session || session.taskId) {
          continue;
        }
        waiting.add(entry.sessionId);
        db.setBackgroundWait(entry.sessionId);
      }
      for (const wait of db.listBackgroundWaits()) {
        if (!waiting.has(wait.sessionId)) {
          db.clearBackgroundWait(wait.sessionId);
        }
      }
    } catch {
      // The database may already be closed.
    }
  };
  syncBackgroundWaitsRef.current = syncBackgroundWaits;

  /** Plan 51: after any restart, wake the sessions that were waiting on background work. */
  const resumeBackgroundWaits = (): void => {
    const cutoff = Date.now() - BACKGROUND_WAIT_RESUME_WINDOW_MS;
    for (const wait of db.listBackgroundWaits()) {
      db.clearBackgroundWait(wait.sessionId);
      if (activeTurns.has(wait.sessionId) || db.hasPendingTurn(wait.sessionId)) {
        continue;
      }
      if (!db.getSession(wait.sessionId) || Date.parse(wait.startedAt) < cutoff) {
        continue;
      }
      void runPromptInSession(wait.sessionId, CHAT_BACKGROUND_RESUME_PROMPT).catch((error: unknown) => {
        safeAppendAndPublish(wait.sessionId, "turn_error", {
          error: `Couldn't continue after the restart: ${error instanceof Error ? error.message : String(error)}`
        });
      });
    }
  };

  queueMicrotask(() => {
    try {
      taskRunner.recoverAfterRestart();
      recoverCrashedTurns();
      resumePendingTurns();
      resumeBackgroundWaits();
      backgroundWaitsLive = true;
      // Only a runtime with a warm pool can have background work to watch.
      if (activeRuntime?.getPoolSnapshot) {
        const timer = setInterval(syncBackgroundWaits, BACKGROUND_WAIT_SYNC_MS);
        timer.unref?.();
        backgroundWaitTimer = timer;
      }
    } catch {
      // The database may already be closed (shutdown, or an app created only briefly).
    }
  });

  const drain = async (timeoutMs: number): Promise<DrainResult> => {
    draining = true;
    taskRunner.beginDrain();
    storageService.pause();
    const startedWith = activeTurns.size;
    const deadline = Date.now() + Math.max(0, timeoutMs);
    while (activeTurns.size > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, Math.min(250, Math.max(1, deadline - Date.now()))));
    }
    const remaining = [...activeTurns.entries()];
    // Plan 51: record sessions still waiting on background work before the sandboxes close, then
    // stop syncing (a closed pool would look like every wait had ended).
    syncBackgroundWaits();
    backgroundWaitsLive = false;
    for (const [sessionId, turn] of remaining) {
      interruptedForRestart.add(sessionId);
      // Task sessions resume through the task runner (the task stays "running").
      if (!db.getSession(sessionId)?.session.taskId) {
        db.addPendingTurn({ sessionId, kind: "resume" });
      }
      turn.abortController.abort();
    }
    // Let the interrupted turns record their outcome before the database closes.
    await Promise.race([
      Promise.allSettled(remaining.map(([, turn]) => turn.done)),
      new Promise((resolve) => setTimeout(resolve, 10_000))
    ]);
    return { finished: startedWith - remaining.length, interrupted: remaining.length };
  };


  app.post("/api/sessions/:id/messages", async (c) => {
    const sessionId = c.req.param("id");
    const stillArchived = await ensureRestored(sessionId);
    if (stillArchived) {
      return c.json(errorBody("conflict", `This session is archived: ${stillArchived.error}`), 409);
    }
    const detail = db.getSession(sessionId);
    if (!detail) {
      return c.json(errorBody("not_found", "Session not found"), 404);
    }

    const body = await c.req.json<Partial<SendMessageRequest>>().catch(() => null);
    if (!body || typeof body.content !== "string") {
      return c.json(errorBody("bad_request", "Message content is required"), 400);
    }
    let attachmentIds: string[] = [];
    if (body.attachmentIds !== undefined) {
      if (
        !Array.isArray(body.attachmentIds) ||
        body.attachmentIds.some((id) => typeof id !== "string" || id.trim().length === 0)
      ) {
        return c.json(errorBody("bad_request", "attachmentIds must be an array of non-empty strings"), 400);
      }
      attachmentIds = Array.from(new Set(body.attachmentIds.map((id) => id.trim())));
      if (attachmentIds.length > MAX_ATTACHMENTS_PER_MESSAGE) {
        return c.json(
          errorBody(
            "bad_request",
            `At most ${MAX_ATTACHMENTS_PER_MESSAGE} image attachments may be sent per message`
          ),
          400
        );
      }
    }
    if (body.content.trim().length === 0 && attachmentIds.length === 0) {
      return c.json(errorBody("bad_request", "Message content is required"), 400);
    }
    const promptContent = body.content;
    const runtimePromptText =
      promptContent.trim().length > 0 ? promptContent : "Please inspect the attached image(s).";

    if (activeTurns.has(sessionId)) {
      return c.json(errorBody("conflict", "A turn is already active for this session"), 409);
    }
    if (db.hasPendingTurn(sessionId)) {
      return c.json(
        errorBody("conflict", "This session already has a message waiting for the relay update"),
        409
      );
    }

    const resolvedTargets = resolveSessionTurnTargets(detail.session);
    if (!resolvedTargets.ok) {
      return c.json(resolvedTargets.body, 400);
    }
    const { resolvedRepoPath, resolvedAttachments } = resolvedTargets;

    let userMessage: ChatMessage;
    let turnImages: TurnImagePayload[] = [];
    try {
      userMessage = db.addMessage({
        sessionId,
        role: "user",
        content: promptContent,
        ...(attachmentIds.length > 0 ? { attachmentIds } : {})
      });
      if (attachmentIds.length > 0) {
        const storedRows = db.listMessageAttachments(sessionId, userMessage.id);
        turnImages = attachmentStore.loadTurnImages(storedRows);
        backUpAttachments(sessionId, storedRows);
      }
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Failed to bind image attachments to message";
      return c.json(errorBody("bad_request", message), 400);
    }
    safeAppendAndPublish(sessionId, "user_message", { message: userMessage });

    if (draining) {
      // The relay is restarting for an update: keep the message and start it afterwards.
      db.addPendingTurn({ sessionId, kind: "message", messageId: userMessage.id });
      const queued: SendMessageResponse = { status: "queued", userMessage };
      return c.json(queued, 202);
    }

    if (!activeRuntime) {
      return failImmediate(
        c,
        sessionId,
        userMessage,
        "runtime_unavailable",
        `Runtime mode "${config.runtimeMode}" is not configured`
      );
    }

    startTurnExecution({
      sessionId,
      detail,
      resolvedRepoPath,
      resolvedAttachments,
      runtimePromptText,
      turnImages,
      priorMessages: detail.messages
    });

    const payload: SendMessageResponse = {
      status: "accepted",
      userMessage
    };
    return c.json(payload, 202);
  });

  // ---- Plan 35: message queue --------------------------------------------------------------
  const publishQueue = (sessionId: string): QueuedMessage[] => {
    const queue = db.listQueuedMessages(sessionId);
    safeAppendAndPublish(sessionId, "queue_updated", { queue });
    return queue;
  };

  /**
   * Starts the oldest queued message as a normal turn. No-op while a turn runs, a restart is
   * pending, or nothing is queued. Returns whether a turn was started.
   */
  const drainQueue = (sessionId: string, onlyQueuedId?: string): boolean => {
    if (draining || !activeRuntime || activeTurns.has(sessionId) || db.hasPendingTurn(sessionId)) {
      return false;
    }
    const next = onlyQueuedId
      ? db.listQueuedMessages(sessionId).find((item) => item.id === onlyQueuedId)
      : db.listQueuedMessages(sessionId)[0];
    if (!next) {
      return false;
    }
    const message = db.promoteQueuedMessage(sessionId, next.id);
    if (!message) {
      return false;
    }
    const storedRows = message.attachments?.length ? db.listMessageAttachments(sessionId, message.id) : [];
    if (storedRows.length > 0) {
      backUpAttachments(sessionId, storedRows);
    }
    safeAppendAndPublish(sessionId, "user_message", { message });
    publishQueue(sessionId);
    startTurnForSavedMessage(sessionId, message.id);
    return true;
  };

  app.post("/api/sessions/:id/queue", async (c) => {
    const sessionId = c.req.param("id");
    const stillArchived = await ensureRestored(sessionId);
    if (stillArchived) {
      return c.json(errorBody("conflict", `This session is archived: ${stillArchived.error}`), 409);
    }
    if (!db.getSession(sessionId)) {
      return c.json(errorBody("not_found", "Session not found"), 404);
    }
    const body = await c.req.json<Partial<SendMessageRequest>>().catch(() => null);
    if (!body || typeof body.content !== "string") {
      return c.json(errorBody("bad_request", "Message content is required"), 400);
    }
    const rawIds = body.attachmentIds ?? [];
    if (!Array.isArray(rawIds) || rawIds.some((id) => typeof id !== "string" || id.trim().length === 0)) {
      return c.json(errorBody("bad_request", "attachmentIds must be an array of non-empty strings"), 400);
    }
    const attachmentIds = Array.from(new Set(rawIds.map((id) => id.trim())));
    if (attachmentIds.length > MAX_ATTACHMENTS_PER_MESSAGE) {
      return c.json(
        errorBody("bad_request", `At most ${MAX_ATTACHMENTS_PER_MESSAGE} image attachments may be sent per message`),
        400
      );
    }
    if (body.content.trim().length === 0 && attachmentIds.length === 0) {
      return c.json(errorBody("bad_request", "Message content is required"), 400);
    }
    if (db.listQueuedMessages(sessionId).length >= MAX_QUEUED_MESSAGES) {
      return c.json(errorBody("conflict", `At most ${MAX_QUEUED_MESSAGES} messages can wait in the queue`), 409);
    }
    let queuedMessage: QueuedMessage;
    try {
      queuedMessage = db.addQueuedMessage({ sessionId, content: body.content, attachmentIds });
    } catch (error) {
      return c.json(
        errorBody("bad_request", error instanceof Error ? error.message : "Couldn't queue the message"),
        400
      );
    }
    const queue = publishQueue(sessionId);
    // The turn may have ended between the client's check and this request: don't strand it.
    if (!activeTurns.has(sessionId)) {
      drainQueue(sessionId);
    }
    const payload: QueueMessageResponse = { queuedMessage, queue };
    return c.json(payload, 202);
  });

  app.delete("/api/sessions/:id/queue/:queuedId", (c) => {
    const sessionId = c.req.param("id");
    const removed = db.removeQueuedMessage(sessionId, c.req.param("queuedId"));
    if (!removed) {
      return c.json(errorBody("not_found", "Queued message not found (it may have just started)"), 404);
    }
    // discard=1 deletes its images too; without it they return to the composer with the text.
    if (c.req.query("discard") === "1") {
      for (const attachment of removed.attachments) {
        const outcome = db.deletePendingAttachment(sessionId, attachment.id);
        if (
          outcome.outcome === "deleted" &&
          db.countStoredNameReferences(sessionId, outcome.attachment.storedName) === 0
        ) {
          attachmentStore.deleteAttachmentFile(sessionId, outcome.attachment.storedName);
        }
      }
    }
    const queue = publishQueue(sessionId);
    const payload: RemoveQueuedMessageResponse = { removed, queue };
    return c.json(payload, 200);
  });

  // "Send now": starts a held queued message (e.g. after the turn before it was cancelled).
  app.post("/api/sessions/:id/queue/:queuedId/send", (c) => {
    const sessionId = c.req.param("id");
    const queuedId = c.req.param("queuedId");
    if (activeTurns.has(sessionId)) {
      return c.json(errorBody("conflict", "A turn is already active for this session"), 409);
    }
    if (!db.listQueuedMessages(sessionId).some((item) => item.id === queuedId)) {
      return c.json(errorBody("not_found", "Queued message not found"), 404);
    }
    if (!drainQueue(sessionId, queuedId)) {
      return c.json(errorBody("conflict", "The queued message can't start right now"), 409);
    }
    return c.json({ started: true }, 202);
  });

  app.post("/api/sessions/:id/messages/:messageId/retry", async (c) => {
    const sessionId = c.req.param("id");
    const stillArchived = await ensureRestored(sessionId);
    if (stillArchived) {
      return c.json(errorBody("conflict", `This session is archived: ${stillArchived.error}`), 409);
    }
    const messageId = c.req.param("messageId");
    const detail = db.getSession(sessionId);
    if (!detail) {
      return c.json(errorBody("not_found", "Session not found"), 404);
    }
    if (activeTurns.has(sessionId)) {
      return c.json(errorBody("conflict", "A turn is already active for this session"), 409);
    }

    const resolvedTargets = resolveSessionTurnTargets(detail.session);
    if (!resolvedTargets.ok) {
      return c.json(resolvedTargets.body, 400);
    }
    const { resolvedRepoPath, resolvedAttachments } = resolvedTargets;

    const outcome = db.prepareMessageRetry(sessionId, messageId);
    if (outcome.outcome === "not_found") {
      return c.json(errorBody("not_found", "User message not found"), 404);
    }
    if (outcome.outcome === "not_latest_turn") {
      return c.json(
        errorBody("conflict", "Only the latest user turn can be retried in-place"),
        409
      );
    }

    let turnImages: TurnImagePayload[] = [];
    if (outcome.attachments.length > 0) {
      try {
        turnImages = attachmentStore.loadTurnImages(outcome.attachments);
      } catch (error) {
        return respondAttachmentError(c, error);
      }
    }

    await activeRuntime?.invalidateSession?.(sessionId);
    // The agent's transcript still has the removed replies: start fresh with the summary. A
    // retry that removes nothing, or only a cut-off reply, keeps the agent's session (plan 26):
    // its transcript holds exactly the work the user wants continued.
    const removed = new Set(outcome.removedMessageIds);
    const removesFinishedReply = detail.messages.some((item) => removed.has(item.id) && !item.interrupted);
    if (removesFinishedReply) {
      db.setAgentSessionId(sessionId, null);
    }
    safeAppendAndPublish(sessionId, "session_reverted", {
      removedMessageIds: outcome.removedMessageIds,
      reason: "retry",
      retryingMessageId: outcome.userMessage.id
    });

    if (!activeRuntime) {
      return failImmediate(
        c,
        sessionId,
        outcome.userMessage,
        "runtime_unavailable",
        `Runtime mode "${config.runtimeMode}" is not configured`
      );
    }

    const runtimePromptText =
      outcome.userMessage.content.trim().length > 0
        ? outcome.userMessage.content
        : "Please inspect the attached image(s).";

    startTurnExecution({
      sessionId,
      detail,
      resolvedRepoPath,
      resolvedAttachments,
      runtimePromptText,
      turnImages,
      priorMessages: outcome.priorMessages
    });

    const payload: RetryMessageResponse = {
      status: "accepted",
      userMessage: outcome.userMessage,
      removedMessageIds: outcome.removedMessageIds
    };
    return c.json(payload, 202);
  });

  app.post("/api/sessions/:id/messages/:messageId/revert", async (c) => {
    const sessionId = c.req.param("id");
    const stillArchived = await ensureRestored(sessionId);
    if (stillArchived) {
      return c.json(errorBody("conflict", `This session is archived: ${stillArchived.error}`), 409);
    }
    const messageId = c.req.param("messageId");
    if (!db.sessionExists(sessionId)) {
      return c.json(errorBody("not_found", "Session not found"), 404);
    }
    if (activeTurns.has(sessionId)) {
      return c.json(errorBody("conflict", "Cannot revert a message while a turn is active"), 409);
    }

    const outcome = db.revertToMessage(sessionId, messageId);
    if (outcome.outcome === "not_found") {
      return c.json(errorBody("not_found", "User message not found"), 404);
    }

    for (const storedName of outcome.candidateDiskDeletes) {
      if (db.countStoredNameReferences(sessionId, storedName) === 0) {
        attachmentStore.deleteAttachmentFile(sessionId, storedName);
      }
    }

    await activeRuntime?.invalidateSession?.(sessionId);
    // The agent's transcript still has the removed turns: start fresh with the summary.
    db.setAgentSessionId(sessionId, null);
    safeAppendAndPublish(sessionId, "session_reverted", {
      removedMessageIds: outcome.removedMessageIds,
      reason: "revert"
    });

    const payload: RevertMessageResponse = {
      revertedMessageId: outcome.revertedMessageId,
      removedMessageIds: outcome.removedMessageIds,
      restoredContent: outcome.restoredContent,
      restoredAttachments: outcome.restoredAttachments
    };
    return c.json(payload, 200);
  });

  /** Plan 22: after autonomy is raised, answer the waiting prompts it now covers. */
  function approvePendingByAutonomy(sessionId: string, autonomy: SessionAutonomy): void {
    for (const approval of db.getSession(sessionId, { limit: 1 })?.pendingApprovals ?? []) {
      const detail = approval.detail ?? {};
      if (
        detail.kind === "network_host" ||
        detail.kind === "repo_image" ||
        detail.kind === "repo_services" ||
        detail.kind === "relay_broker" ||
        detail.kind === "relay_broker_escalation" ||
        detail.kind === "relay_skill_save"
      ) {
        continue; // Hosts, sandbox images, and Tier 2 broker prompts are always the user's call.
      }
      const request = {
        tier: approval.tier,
        accessMode: detail.accessMode === "read" ? ("read" as const) : ("write" as const),
        ...(typeof detail.command === "string" ? { command: detail.command } : {}),
        ...(detail.noteProposal ? { noteProposal: detail.noteProposal } : {})
      };
      const grants = { newDependencies: db.isToolApprovedForSession(sessionId, NEW_DEPENDENCY_GRANT) };
      if (!autoApproves({ task: null, session: autonomy }, request, grants)) {
        continue;
      }
      const outcome = db.resolveApproval(sessionId, approval.id, "approve");
      if (outcome.outcome === "resolved") {
        safeAppendAndPublish(sessionId, "approval_resolved", { approval: outcome.approval });
        pendingApprovalWaiters.get(approval.id)?.resolve("approve");
      }
    }
  }

  app.post("/api/sessions/:id/approvals/:approvalId", async (c) => {
    const sessionId = c.req.param("id");
    const approvalId = c.req.param("approvalId");
    const detail = db.getSession(sessionId);
    if (!detail) {
      return c.json(errorBody("not_found", "Session not found"), 404);
    }

    const body = await c.req.json<Partial<ResolveApprovalRequest>>().catch(() => null);
    if (
      !body ||
      (body.decision !== "approve" &&
        body.decision !== "approve_session" &&
        body.decision !== "approve_repo" &&
        body.decision !== "deny")
    ) {
      return c.json(
        errorBody(
          "bad_request",
          'decision must be "approve", "approve_session", "approve_repo", or "deny"'
        ),
        400
      );
    }

    const outcome = db.resolveApproval(sessionId, approvalId, body.decision);
    if (outcome.outcome === "not_found") {
      return c.json(errorBody("not_found", "Approval not found"), 404);
    }
    if (outcome.outcome === "already_resolved") {
      return c.json(errorBody("conflict", "Approval has already been resolved"), 409);
    }
    if (outcome.outcome === "session_not_allowed") {
      return c.json(
        errorBody(
          "bad_request",
          body.decision === "approve_repo"
            ? "Only host or relay-access prompts in a repo session can be allowed for the repo"
            : "Tier 2 approvals require explicit per-call approval and cannot be approved for the session"
        ),
        400
      );
    }

    safeAppendAndPublish(sessionId, "approval_resolved", { approval: outcome.approval });
    const resolvedDetail = outcome.approval.detail;
    if (resolvedDetail.kind === "network_host" && typeof resolvedDetail.host === "string") {
      egressGate?.record(sessionId, resolvedDetail.host, body.decision);
    }
    if (resolvedDetail.kind === "relay_broker" && resolvedDetail.scope === "admin_read") {
      relayBroker?.recordDecision(sessionId, "admin_read", body.decision);
    }
    if (resolvedDetail.kind === "relay_broker_action") {
      relayBroker?.recordDecision(sessionId, "actions", body.decision);
    }
    if (
      (resolvedDetail.kind === "repo_image" || resolvedDetail.kind === "repo_services") &&
      typeof resolvedDetail.repoName === "string" &&
      typeof resolvedDetail.hash === "string" &&
      typeof resolvedDetail.command === "string"
    ) {
      const kind: RepoSandboxKind = resolvedDetail.kind === "repo_image" ? "image" : "services";
      const fileKey = `${kind}\n${resolvedDetail.repoName}\n${resolvedDetail.hash}`;
      openSandboxPrompts.delete(fileKey);
      if (body.decision === "approve") {
        db.setRepoSandboxApproval(resolvedDetail.repoName, kind, resolvedDetail.hash, resolvedDetail.command);
        // Images build now; services start at the session's next message (never mid-turn).
        if (kind === "image") void repoImageService?.approved(resolvedDetail.repoName);
      } else {
        deniedSandboxFiles.add(fileKey);
      }
    }
    pendingApprovalWaiters.get(approvalId)?.resolve(body.decision);

    const payload: ResolveApprovalResponse = { approval: outcome.approval };
    return c.json(payload, 200);
  });

  app.post("/api/sessions/:id/questions/:questionId", async (c) => {
    const sessionId = c.req.param("id");
    const questionId = c.req.param("questionId");
    const detail = db.getSession(sessionId);
    if (!detail) {
      return c.json(errorBody("not_found", "Session not found"), 404);
    }

    const body = await c.req.json<Partial<AnswerQuestionRequest>>().catch(() => null);
    if (!body || !isPlainRecord(body)) {
      return c.json(errorBody("bad_request", "Invalid JSON payload"), 400);
    }

    const existing = db.getQuestion(sessionId, questionId);
    if (!existing) {
      return c.json(errorBody("not_found", "Question not found"), 404);
    }
    if (existing.status !== "pending") {
      return c.json(errorBody("conflict", "Question has already been resolved"), 409);
    }

    let selectedOptionIds: string[] = [];
    if (body.selectedOptionIds !== undefined) {
      if (!Array.isArray(body.selectedOptionIds)) {
        return c.json(errorBody("bad_request", "selectedOptionIds must be an array"), 400);
      }
      const validIds = new Set(existing.options.map((option) => option.id));
      const deduped = new Set<string>();
      for (const rawId of body.selectedOptionIds) {
        if (typeof rawId !== "string" || !validIds.has(rawId)) {
          return c.json(errorBody("bad_request", `Invalid option selection: "${String(rawId)}"`), 400);
        }
        deduped.add(rawId);
      }
      selectedOptionIds = [...deduped];
    }

    let normalizedText: string | undefined;
    if (body.text !== undefined) {
      if (typeof body.text !== "string") {
        return c.json(errorBody("bad_request", "Answer text must be a string"), 400);
      }
      const trimmed = body.text.trim();
      if (trimmed.length > 0) {
        if (!existing.allowFreeText) {
          return c.json(
            errorBody("bad_request", "Free-text answers are not permitted for this question"),
            400
          );
        }
        normalizedText = trimmed;
      }
    }

    if (selectedOptionIds.length === 0 && !normalizedText) {
      return c.json(
        errorBody("bad_request", "Provide at least one selected option or answer text"),
        400
      );
    }

    const answer: QuestionAnswer = {
      ...(selectedOptionIds.length > 0 ? { selectedOptionIds } : {}),
      ...(normalizedText ? { text: normalizedText } : {})
    };

    const outcome = db.answerQuestion(sessionId, questionId, answer);
    if (outcome.outcome === "not_found") {
      return c.json(errorBody("not_found", "Question not found"), 404);
    }
    if (outcome.outcome === "already_resolved") {
      return c.json(errorBody("conflict", "Question has already been resolved"), 409);
    }

    safeAppendAndPublish(sessionId, "question_answered", { question: outcome.question });
    pendingQuestionWaiters.get(questionId)?.resolve(answer);

    const payload: AnswerQuestionResponse = { question: outcome.question };
    return c.json(payload, 200);
  });

  // ---- OS push notifications -------------------------------------------------------------

  app.get("/api/push/config", (c) => {
    const payload: PushConfigResponse = {
      publicKey: pushNotifier.publicKey,
      subscriptions: db.listPushSubscriptions().map((item) => item.record)
    };
    return c.json(payload);
  });

  app.post("/api/push/subscriptions", async (c) => {
    const body = await c.req.json<Partial<UpsertPushSubscriptionRequest>>().catch(() => null);
    const sub = body?.subscription;
    const endpoint = typeof sub?.endpoint === "string" ? sub.endpoint.trim() : "";
    const p256dh = typeof sub?.keys?.p256dh === "string" ? sub.keys.p256dh.trim() : "";
    const auth = typeof sub?.keys?.auth === "string" ? sub.keys.auth.trim() : "";
    if (!/^https:\/\//.test(endpoint) || !p256dh || !auth) {
      return c.json(errorBody("bad_request", "A push subscription with endpoint and keys is required"), 400);
    }
    const kinds =
      Array.isArray(body?.kinds) && body.kinds.length > 0
        ? body.kinds.filter((kind): kind is PushNotificationKind =>
            (PUSH_NOTIFICATION_KINDS as readonly string[]).includes(kind)
          )
        : [...PUSH_NOTIFICATION_KINDS];
    const deviceLabel =
      typeof body?.deviceLabel === "string" && body.deviceLabel.trim()
        ? body.deviceLabel.trim().slice(0, 80)
        : "This device";
    const record = db.upsertPushSubscription({ endpoint, p256dh, auth, deviceLabel, kinds });
    return c.json(record, 201);
  });

  app.delete("/api/push/subscriptions/:id", (c) => {
    const deleted = db.deletePushSubscription(c.req.param("id"));
    return deleted
      ? c.json({ deleted: true }, 200)
      : c.json(errorBody("not_found", "Device not found"), 404);
  });

  app.post("/api/push/subscriptions/:id/test", async (c) => {
    const delivered = await pushNotifier.sendTest(c.req.param("id"));
    return delivered
      ? c.json({ delivered: true }, 200)
      : c.json(errorBody("push_failed", "The push service didn't accept the test notification"), 502);
  });

  /** Heartbeat from a device with the app on screen: its pushes are skipped meanwhile. */
  app.post("/api/push/presence", async (c) => {
    const body = await c.req
      .json<{ subscriptionId?: unknown; visible?: unknown }>()
      .catch(() => null);
    if (!body || typeof body.subscriptionId !== "string") {
      return c.json(errorBody("bad_request", "subscriptionId is required"), 400);
    }
    pushNotifier.notePresence(body.subscriptionId, body.visible !== false);
    return c.body(null, 204);
  });

  app.post("/api/sessions/:id/verify", async (c) => {
    const detail = db.getSession(c.req.param("id"));
    if (!detail) {
      return c.json(errorBody("not_found", "Session not found"), 404);
    }
    if (!detail.session.repoName) {
      return c.json(errorBody("bad_request", "Verification needs a session with a repository"), 400);
    }
    if (activeTurns.has(detail.session.id) || pendingManualVerificationBySession.has(detail.session.id)) {
      return c.json(
        errorBody("conflict", "A turn is already running in this session; wait for it to finish before verifying."),
        409
      );
    }
    const body = await c.req.json<StartVerificationRequest>().catch(() => ({}) as StartVerificationRequest);
    const kind: VerificationKind = body.kind === "video" ? "video" : "screenshots";
    if (findVerificationOutput(detail.session.id, detail.session.repoName)) {
      const job = db.createVerificationJob({
        sessionId: detail.session.id,
        repoName: detail.session.repoName,
        kind,
        taskId: detail.session.taskId ?? null
      });
      queueMicrotask(() => {
        void collectAndPublishVerification({
          sessionId: detail.session.id,
          repoName: detail.session.repoName!,
          kind,
          taskId: detail.session.taskId ?? null,
          existingJobId: job.id,
          requireMedia: true
        }).catch((err: unknown) => console.warn("[verify] immediate collection failed:", err));
      });
      return c.json(job, 202);
    }

    if (!activeRuntime) {
      return c.json(errorBody("service_unavailable", "Agent runtime is unavailable to run verification"), 503);
    }

    const job = db.createVerificationJob({
      sessionId: detail.session.id,
      repoName: detail.session.repoName,
      kind,
      taskId: detail.session.taskId ?? null
    });
    const running =
      db.updateVerificationJob(job.id, {
        state: "running",
        startedAt: new Date().toISOString()
      }) ?? job;
    pendingManualVerificationBySession.set(detail.session.id, { jobId: job.id, kind });
    try {
      await runPromptInSession(detail.session.id, buildVerificationTurnPrompt(kind));
    } catch (error) {
      pendingManualVerificationBySession.delete(detail.session.id);
      const message = error instanceof Error ? error.message : String(error);
      db.updateVerificationJob(job.id, {
        state: "error",
        error: message,
        endedAt: new Date().toISOString()
      });
      return c.json(errorBody("internal_error", message), 500);
    }
    return c.json(running, 202);
  });

  app.get("/api/sessions/:id/verifications", (c) => {
    const payload: ListVerificationsResponse = { jobs: db.listVerificationJobs({ sessionId: c.req.param("id") }) };
    return c.json(payload);
  });

  app.get("/api/verification/drive/status", (c) => {
    c.header("Cache-Control", "no-store");
    return c.json(driveHealthCache);
  });

  app.post("/api/verification/drive/test", async (c) => {
    if (!driveClient) {
      return c.json(driveHealthCache, 200);
    }
    const status = await driveClient.healthCheck();
    updateDriveHealthCache(status);
    return c.json(driveHealthCache, 200);
  });

  app.post("/api/verification/jobs/:id/retry-drive", async (c) => {
    const job = db.getVerificationJob(c.req.param("id"));
    if (!job) {
      return c.json(errorBody("not_found", "Verification job not found"), 404);
    }
    if (!driveClient) {
      return c.json(errorBody("bad_request", "Google Drive is not configured in .env"), 400);
    }
    await uploadVerificationJobToDrive(job.id, {
      db,
      driveClient,
      onDriveHealth: updateDriveHealthCache
    });
    return c.json(db.getVerificationJob(job.id)!, 200);
  });

  const parseByteRange = (rangeHeader: string, totalSize: number): { start: number; end: number } | "unsatisfiable" | null => {
    const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
    if (!match) return null;
    const [, rawStart, rawEnd] = match;
    if (!rawStart && !rawEnd) return "unsatisfiable";
    let start: number;
    let end: number;
    if (!rawStart) {
      const suffix = Number.parseInt(rawEnd!, 10);
      if (!Number.isFinite(suffix) || suffix <= 0) return "unsatisfiable";
      start = Math.max(0, totalSize - suffix);
      end = totalSize - 1;
    } else {
      start = Number.parseInt(rawStart, 10);
      end = rawEnd ? Math.min(Number.parseInt(rawEnd, 10), totalSize - 1) : totalSize - 1;
    }
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= totalSize || start > end) {
      return "unsatisfiable";
    }
    return { start, end };
  };

  app.get("/api/verification/media/:id", async (c) => {
    const media = db.getVerificationMedia(c.req.param("id"));
    if (!media) {
      return c.json(errorBody("not_found", "Media not found"), 404);
    }
    const contentType = verificationMediaMimeType(media.filename, media.kind);
    const rangeHeader = c.req.header("range");
    const root = path.resolve(verificationMediaRootRef.current);
    const file = path.resolve(media.localPath);

    if (file.startsWith(`${root}${path.sep}`) && fs.existsSync(file)) {
      const size = fs.statSync(file).size;
      if (rangeHeader && size > 0) {
        const parsed = parseByteRange(rangeHeader, size);
        if (parsed === "unsatisfiable") {
          return new Response(null, {
            status: 416,
            headers: { "Content-Range": `bytes */${size}` }
          });
        }
        if (parsed) {
          const stream = fs.createReadStream(file, { start: parsed.start, end: parsed.end });
          return new Response(
            Readable.toWeb(stream) as unknown as ConstructorParameters<typeof Response>[0],
            {
              status: 206,
              headers: {
                "Content-Type": contentType,
                "Content-Length": String(parsed.end - parsed.start + 1),
                "Content-Range": `bytes ${parsed.start}-${parsed.end}/${size}`,
                "Accept-Ranges": "bytes",
                "Cache-Control": "private, max-age=86400",
                "X-Content-Type-Options": "nosniff"
              }
            }
          );
        }
      }
      const stream = fs.createReadStream(file);
      return new Response(
        Readable.toWeb(stream) as unknown as ConstructorParameters<typeof Response>[0],
        {
          status: 200,
          headers: {
            "Content-Type": contentType,
            "Content-Length": String(size),
            "Accept-Ranges": "bytes",
            "Cache-Control": "private, max-age=86400",
            "X-Content-Type-Options": "nosniff"
          }
        }
      );
    }

    if (media.driveFileId && driveClient) {
      try {
        const driveRes = await driveClient.download(media.driveFileId, rangeHeader);
        if (driveRes.status === 404) {
          return c.json(
            errorBody("gone", "Local copy expired and the file was deleted from Google Drive"),
            410
          );
        }
        const headers: Record<string, string> = {
          "Content-Type": driveRes.headers.get("content-type") || contentType,
          "Accept-Ranges": driveRes.headers.get("accept-ranges") || "bytes",
          "Cache-Control": "private, max-age=86400",
          "X-Content-Type-Options": "nosniff"
        };
        const contentLength = driveRes.headers.get("content-length");
        if (contentLength) {
          headers["Content-Length"] = contentLength;
        }
        const contentRange = driveRes.headers.get("content-range");
        if (contentRange) {
          headers["Content-Range"] = contentRange;
        }
        return new Response(driveRes.body as unknown as ConstructorParameters<typeof Response>[0], {
          status: driveRes.status,
          headers
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return c.json(
          errorBody(
            "bad_gateway",
            media.driveUrl
              ? `Couldn't stream from Google Drive (${message}). Open directly: ${media.driveUrl}`
              : `Couldn't stream from Google Drive (${message})`
          ),
          502
        );
      }
    }

    return c.json(
      errorBody("gone", media.driveUrl ? `Local copy expired; it's on Google Drive: ${media.driveUrl}` : "Local copy expired"),
      410
    );
  });

  /** "Keep going": push the running turn's total time limit out by 30 minutes. */
  app.post("/api/sessions/:id/turn/extend", (c) => {
    const sessionId = c.req.param("id");
    if (!db.sessionExists(sessionId)) {
      return c.json(errorBody("not_found", "Session not found"), 404);
    }
    const controls = activeTurns.has(sessionId) ? turnControlsBySession.get(sessionId) : undefined;
    const limitAt = controls?.extend(TURN_EXTENSION_MS) ?? null;
    if (!limitAt) {
      return c.json(errorBody("conflict", "No running turn to extend"), 409);
    }
    const payload: ExtendTurnResponse = { limitAt };
    return c.json(payload, 200);
  });

  app.post("/api/sessions/:id/cancel", async (c) => {
    const sessionId = c.req.param("id");
    const detail = db.getSession(sessionId);
    if (!detail) {
      return c.json(errorBody("not_found", "Session not found"), 404);
    }

    const activeTurn = activeTurns.get(sessionId);
    if (!activeTurn) {
      return c.json(errorBody("conflict", "No active turn to cancel"), 409);
    }

    activeTurn.abortController.abort();
    await activeTurn.done;

    const payload: CancelTurnResponse = { status: "cancelled" };
    return c.json(payload, 200);
  });

  if (config.staticDir && fs.existsSync(path.join(config.staticDir, "index.html"))) {
    const staticDir = config.staticDir;
    const relativeRoot = path.relative(process.cwd(), staticDir) || ".";
    const STATIC_ASSET_EXTENSION_RE =
      /\.(?:js|mjs|cjs|css|map|json|webmanifest|wasm|svg|png|jpe?g|webp|gif|ico|woff2?|ttf|otf)$/i;
    // The page, service worker and manifest must be checked on every load, or a browser (iOS
    // home screen apps especially) keeps running the old app after a deploy. Bundles are hashed.
    // Set after serveStatic builds its response: its onFound hook runs too late for headers.
    app.use("/*", async (c, next) => {
      await next();
      if (c.res.status >= 400) {
        return;
      }
      const isHtml = c.res.headers.get("Content-Type")?.startsWith("text/html") ?? false;
      if (isHtml || /(^|\/)sw\.js$|\.webmanifest$/.test(c.req.path)) {
        c.res.headers.set("Cache-Control", "no-cache");
      } else if (c.res.status === 200 && c.req.path.startsWith("/assets/")) {
        c.res.headers.set("Cache-Control", "public, max-age=31536000, immutable");
      }
    });
    app.use(
      "/*",
      serveStatic({
        root: relativeRoot
      })
    );
    app.get("*", (c) => {
      if (
        c.req.path.startsWith("/api/") ||
        c.req.path.startsWith("/assets/") ||
        STATIC_ASSET_EXTENSION_RE.test(c.req.path)
      ) {
        c.header("Cache-Control", "no-store");
        return c.notFound();
      }
      c.header("Cache-Control", "no-cache");
      return c.html(fs.readFileSync(path.join(staticDir, "index.html"), "utf8"));
    });
  }

  return {
    app,
    drain,
    egressGate,
    relayBroker,
    dispose: () => {
      for (const timer of agentStorageTimers) {
        clearTimeout(timer);
      }
      for (const timer of sessionIndexTimers.values()) {
        clearTimeout(timer);
      }
      sessionIndexTimers.clear();
      if (adbExportTimer) clearInterval(adbExportTimer);
      storageService.stop();
      if (servicesSweepTimer) clearInterval(servicesSweepTimer);
      if (backgroundWaitTimer) clearInterval(backgroundWaitTimer);
      backgroundWaitsLive = false;
      taskRunnerRef.current?.dispose();
      unsubscribePush();
      notificationHub.dispose();
      activeRuntime?.onAutonomousTurn?.(null);
      void adbClient.close();
    }
  };
}

export async function startRelayServer({
  config,
  db,
  runtime,
  providerRegistry: providedRegistry,
  eventBus,
  githubTransport,
  terminalSpawner,
  terminalIdleMs,
  adbClient,
  memoryIndex,
  historyStore
}: RelayAppDependencies): Promise<RunningRelayServer> {
  const providerRegistry = resolveProviderRegistry(config, providedRegistry, db);
  const activeRuntime = resolveActiveRuntime(config, runtime, providerRegistry);
  const { app, dispose, drain, egressGate, relayBroker } = createRelayAppWithResolvedRuntime(
    { config, db, runtime: activeRuntime, providerRegistry, eventBus, githubTransport, adbClient, memoryIndex, historyStore },
    activeRuntime
  );
  const verificationMediaRoot = path.join(
    path.dirname(resolveSessionAttachmentsRoot(config)),
    "verification_media"
  );
  let mediaPruneInFlight = false;
  const runMediaPruneSafely = () => {
    if (mediaPruneInFlight) {
      return;
    }
    mediaPruneInFlight = true;
    try {
      pruneVerificationMedia(db, verificationMediaRoot, {
        driveRetentionDays: 1,
        localRetentionDays: 14
      });
    } catch (error) {
      console.warn("[verify-prune] sweep failed:", error);
    } finally {
      mediaPruneInFlight = false;
    }
  };
  const mediaPruneStartup = setTimeout(runMediaPruneSafely, 60_000);
  const mediaPruneInterval = setInterval(runMediaPruneSafely, 6 * 60 * 60 * 1000);
  mediaPruneStartup.unref?.();
  mediaPruneInterval.unref?.();
  // Plan 23 B2: the proxy's questions about hosts (a socket only the relay and proxy mount).
  const egressServer =
    config.egress && egressGate
      ? await startEgressSocketServer(config.egress.socketPath, egressGate).catch((error: unknown) => {
          console.error(`Host prompts are off: could not listen on ${config.egress!.socketPath}`, error);
          return null;
        })
      : null;
  // Plan 28: brokered diagnostics and safe actions for sandboxes (separate socket from egress).
  const brokerServer =
    config.broker && relayBroker
      ? await startBrokerSocketServer(config.broker.socketPath, relayBroker).catch((error: unknown) => {
          console.error(`Relay broker is off: could not listen on ${config.broker!.socketPath}`, error);
          return null;
        })
      : null;
  const terminalManager = createRepoTerminalManager({
    config,
    ...(terminalSpawner ? { spawner: terminalSpawner } : {}),
    ...(terminalIdleMs !== undefined ? { idleTimeoutMs: terminalIdleMs } : {})
  });

  return await new Promise<RunningRelayServer>((resolve, reject) => {
    const server = serve(
      {
        fetch: app.fetch,
        hostname: config.host,
        port: config.port
      },
      (info: AddressInfo) => {
        terminalManager.attachToServer(server);
        resolve({
          server,
          port: info.port,
          drain,
          close: () =>
            new Promise<void>((resolveClose) => {
              const finishClose = () => {
                clearTimeout(mediaPruneStartup);
                clearInterval(mediaPruneInterval);
                void egressServer?.close();
                void brokerServer?.close();
                try {
                  dispose();
                } catch {
                  // Ignore notification hub teardown errors on shutdown.
                }
                void terminalManager
                  .closeAll()
                  .catch(() => {})
                  .then(() => Promise.resolve(activeRuntime?.close?.()))
                  .finally(() => {
                    db.close();
                    resolveClose();
                  });
              };
              server.close(() => {
                finishClose();
              });
              if (
                "closeAllConnections" in server &&
                typeof server.closeAllConnections === "function"
              ) {
                server.closeAllConnections();
              }
            })
        });
      }
    );

    // Prevent Node's default 5-minute requestTimeout from tearing down healthy long-lived SSE streams.
    if ("requestTimeout" in server) {
      server.requestTimeout = 0;
    }
    if ("headersTimeout" in server) {
      server.headersTimeout = 60_000;
    }
    if ("keepAliveTimeout" in server) {
      server.keepAliveTimeout = 65_000;
    }

    server.on("error", reject);
  });
}


/** Plan 21: the object store chosen by STORAGE_BACKEND, or null when backups are off. */
function createConfiguredObjectStore(storage: StorageConfig | undefined): ObjectStore | null {
  switch (storage?.backend) {
    case "fs":
      return createFsObjectStore(storage.fsRoot);
    case "oci":
      return createOciObjectStore({
        bucket: storage.ociBucket,
        namespace: storage.ociNamespace,
        region: storage.ociRegion
      });
    default:
      return null;
  }
}
