import type {
  AnswerQuestionRequest,
  AnswerQuestionResponse,
  ApprovalDecision,
  ApprovalRecord,
  ArchiveDocumentResponse,
  ArtifactKind,
  CancelTurnResponse,
  ChatApiErrorResponse,
  CloneRepoRequest,
  CloneRepoResponse,
  CreateSessionRequest,
  CreateSessionResponse,
  TaskImageRef,
  UploadTaskImageResponse,
  DeleteArtifactResponse,
  DeleteDocumentResponse,
  DeleteNoteResponse,
  DeleteSessionAttachmentResponse,
  DeleteSessionResponse,
  AgentSettingsResponse,
  UpdateAgentSettingsRequest,
  GetTaskResponse,
  ListTasksResponse,
  SaveTaskRequest,
  TaskRecord,
  GoogleDriveHealthStatus,
  VerificationJobRecord,
  VerificationKind,
  ExtendTurnResponse,
  DeleteSkillResponse,
  DocumentArchiveFilter,
  DocumentRecord,
  DocumentSearchItem,
  DocumentZone,
  ExplorerFileResponse,
  GetDocumentContentResponse,
  GetSessionResponse,
  GetSessionUsageResponse,
  GitCommitRequest,
  GitCommitResponse,
  GitFetchRequest,
  GitFetchResponse,
  GitFileDiffResponse,
  GitHubBrokerStatusResponse,
  GitPullRequest,
  GitPullResponse,
  GitPushRequest,
  GitPushResponse,
  GitRepoStatusResponse,
  GitRevertAllResponse,
  GitRevertResponse,
  GitStageResponse,
  ImportExternalSkillRequest,
  ImportExternalSkillResponse,
  InitRepoRequest,
  InitRepoResponse,
  InstallGitHubSkillsRequest,
  InstallGitHubSkillsResponse,
  ListArtifactsResponse,
  ListDocumentsResponse,
  ListNotificationsResponse,
  ListProvidersResponse,
  ListReposResponse,
  ListResourcesResponse,
  ListSessionsResponse,
  ListSkillsResponse,
  MessageAttachmentRecord,
  NoteDiffResponse,
  NoteHistoryResponse,
  NoteRecordResponse,
  NotificationRecord,
  NotificationStreamEvent,
  PreviewGitHubSkillsRequest,
  PreviewGitHubSkillsResponse,
  ProviderCapabilitiesResponse,
  ProviderQuotaResponse,
  ProviderSettingsResponse,
  ProviderStatusResponse,
  QuestionRecord,
  RecyclePoolRequest,
  RecyclePoolResponse,
  RepoSummary,
  RepoTreeResponse,
  ResolveApprovalRequest,
  NoteImageRef,
  ResolveApprovalResponse,
  ResourceZone,
  RetryMessageResponse,
  SessionFootprint,
  RevertMessageResponse,
  RevertNoteResponse,
  SaveNoteRequest,
  SaveNoteResponse,
  SaveRepoFileRequest,
  SaveRepoFileResponse,
  QueueMessageResponse,
  RemoveQueuedMessageResponse,
  SendMessageResponse,
  SessionEvent,
  SessionRecord,
  SkillRecord,
  SyncSkillsRequest,
  SyncSkillsResponse,
  UpdateSessionRequest,
  UpdateSessionResponse,
  UpdateSkillRequest,
  UpdateSkillResponse,
  UploadDocumentResponse,
  UploadNoteImageResponse,
  UploadSessionAttachmentResponse,
  UpsertPullRequestRequest,
  UpsertPullRequestResponse
} from "../shared/chat.js";
import type {
  AdbStatusResponse,
  AuditHistoryResponse,
  AuditHistorySource,
  BrainNoteKind,
  BrainNoteRecord,
  MemoryItemRecord,
  MemoryRelatedResponse,
  MemorySearchResponse,
  MemorySearchScope,
  MemorySimilarResponse,
  UsageHistoryResponse
} from "../shared/memory.js";
import type {
  SpeechLanguage,
  SpeechStatusResponse,
  TranscribeResponse
} from "../shared/speech.js";

async function readErrorMessage(response: Response, fallback: string): Promise<string> {
  const body = (await response.json().catch(() => null)) as Partial<ChatApiErrorResponse> | null;
  if (body && typeof body.message === "string" && body.message.length > 0) {
    return body.message;
  }
  return `${fallback} (HTTP ${response.status})`;
}

async function requestJson<T>(
  url: string,
  init: RequestInit = {},
  fallbackError = "Request failed"
): Promise<T> {
  const headers = new Headers(init.headers);
  if (!headers.has("Accept")) {
    headers.set("Accept", "application/json");
  }
  if (init.body !== undefined && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }

  const response = await fetch(url, {
    ...init,
    headers
  });
  if (!response.ok) {
    throw new Error(await readErrorMessage(response, fallbackError));
  }
  return (await response.json()) as T;
}

export async function fetchRepos(signal?: AbortSignal): Promise<RepoSummary[]> {
  const data = await requestJson<ListReposResponse>(
    "/api/repos",
    { signal },
    "Failed to load repositories"
  );
  return data.repos;
}

export async function fetchProviders(signal?: AbortSignal): Promise<ListProvidersResponse> {
  return await requestJson<ListProvidersResponse>(
    "/api/providers",
    { signal },
    "Failed to load agent providers"
  );
}

export async function fetchTasks(signal?: AbortSignal): Promise<TaskRecord[]> {
  const data = await requestJson<ListTasksResponse>("/api/tasks", { signal }, "Failed to load tasks");
  return data.tasks;
}

export async function fetchTask(id: string): Promise<GetTaskResponse> {
  return await requestJson<GetTaskResponse>(`/api/tasks/${encodeURIComponent(id)}`, {}, "Failed to load task");
}

export async function createTask(input: SaveTaskRequest): Promise<GetTaskResponse> {
  return await requestJson<GetTaskResponse>(
    "/api/tasks",
    { method: "POST", body: JSON.stringify(input) },
    "Failed to create task"
  );
}

async function uploadLibraryImage(
  endpoint: string,
  file: Blob,
  filename: string
): Promise<TaskImageRef | NoteImageRef> {
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": file.type || "image/png", "X-Filename": filename, Accept: "application/json" },
    body: file
  });
  if (!response.ok) {
    throw new Error(await readErrorMessage(response, "Failed to upload image"));
  }
  return ((await response.json()) as UploadTaskImageResponse | UploadNoteImageResponse).image;
}

/** Paste an image into a task's PRD; the server optimizes and stores it once by content hash. */
export async function uploadTaskImage(file: Blob, filename: string): Promise<TaskImageRef> {
  return (await uploadLibraryImage("/api/tasks/images", file, filename)) as TaskImageRef;
}

/** Attach or paste an image into a living note; the server optimizes and stores it once by content hash. */
export async function uploadNoteImage(file: Blob, filename: string): Promise<NoteImageRef> {
  return (await uploadLibraryImage("/api/documents/notes/images", file, filename)) as NoteImageRef;
}

export async function saveTask(id: string, input: SaveTaskRequest): Promise<GetTaskResponse> {
  return await requestJson<GetTaskResponse>(
    `/api/tasks/${encodeURIComponent(id)}`,
    { method: "PUT", body: JSON.stringify(input) },
    "Failed to save task"
  );
}

export async function setTaskAutoRun(id: string, autoRun: boolean): Promise<TaskRecord> {
  const data = await requestJson<{ task: TaskRecord }>(
    `/api/tasks/${encodeURIComponent(id)}`,
    { method: "PATCH", body: JSON.stringify({ autoRun }) },
    "Failed to update task"
  );
  return data.task;
}

export async function setTaskArchived(id: string, archived: boolean): Promise<TaskRecord> {
  const data = await requestJson<{ task: TaskRecord }>(
    `/api/tasks/${encodeURIComponent(id)}`,
    { method: "PATCH", body: JSON.stringify({ archived }) },
    "Failed to update task"
  );
  return data.task;
}

export async function stopTask(id: string): Promise<TaskRecord> {
  const data = await requestJson<{ task: TaskRecord }>(
    `/api/tasks/${encodeURIComponent(id)}/stop`,
    { method: "POST" },
    "Failed to stop task"
  );
  return data.task;
}

export async function runTaskAgain(id: string): Promise<TaskRecord> {
  const data = await requestJson<{ task: TaskRecord }>(
    `/api/tasks/${encodeURIComponent(id)}/run`,
    { method: "POST" },
    "Failed to start task"
  );
  return data.task;
}

export async function startVerification(
  sessionId: string,
  kind: VerificationKind
): Promise<VerificationJobRecord> {
  return await requestJson<VerificationJobRecord>(
    `/api/sessions/${encodeURIComponent(sessionId)}/verify`,
    { method: "POST", body: JSON.stringify({ kind }) },
    "Couldn't start verification"
  );
}

export async function retryVerificationDriveUpload(
  jobId: string
): Promise<VerificationJobRecord> {
  return await requestJson<VerificationJobRecord>(
    `/api/verification/jobs/${encodeURIComponent(jobId)}/retry-drive`,
    { method: "POST" },
    "Couldn't retry Google Drive upload"
  );
}

export async function fetchDriveStatus(
  signal?: AbortSignal
): Promise<GoogleDriveHealthStatus> {
  return await requestJson<GoogleDriveHealthStatus>(
    "/api/verification/drive/status",
    { signal },
    "Couldn't load Google Drive status"
  );
}

export async function testDriveConnection(): Promise<GoogleDriveHealthStatus> {
  return await requestJson<GoogleDriveHealthStatus>(
    "/api/verification/drive/test",
    { method: "POST" },
    "Couldn't test Google Drive connection"
  );
}

export async function deleteTask(id: string): Promise<void> {
  await requestJson<unknown>(`/api/tasks/${encodeURIComponent(id)}`, { method: "DELETE" }, "Failed to delete task");
}

export async function fetchTaskTemplate(): Promise<string> {
  const response = await fetch("/api/tasks/template");
  if (!response.ok) {
    throw new Error("Failed to load the template");
  }
  return await response.text();
}

export async function fetchAgentSettings(signal?: AbortSignal): Promise<AgentSettingsResponse> {
  return await requestJson<AgentSettingsResponse>("/api/settings/agents", { signal }, "Failed to load agent settings");
}

export async function updateAgentSettings(
  input: UpdateAgentSettingsRequest
): Promise<AgentSettingsResponse> {
  return await requestJson<AgentSettingsResponse>(
    "/api/settings/agents",
    { method: "PUT", body: JSON.stringify(input) },
    "Failed to save agent settings"
  );
}

export async function fetchProviderCapabilities(
  providerId: string,
  options: { refresh?: boolean; signal?: AbortSignal } = {}
): Promise<ProviderCapabilitiesResponse> {
  const query = options.refresh ? "?refresh=1" : "";
  return await requestJson<ProviderCapabilitiesResponse>(
    `/api/providers/${encodeURIComponent(providerId)}/capabilities${query}`,
    { signal: options.signal },
    "Failed to load provider capabilities"
  );
}

export async function fetchSkills(signal?: AbortSignal): Promise<SkillRecord[]> {
  const data = await fetchSkillsWithMeta(signal);
  return data.skills;
}

export async function fetchSkillsWithMeta(
  signal?: AbortSignal,
  providerId?: string
): Promise<ListSkillsResponse> {
  const query = providerId ? `?providerId=${encodeURIComponent(providerId)}` : "";
  return await requestJson<ListSkillsResponse>(
    `/api/skills${query}`,
    { signal },
    "Failed to load skills"
  );
}

export async function previewGitHubSkills(
  input: PreviewGitHubSkillsRequest
): Promise<PreviewGitHubSkillsResponse> {
  return await requestJson<PreviewGitHubSkillsResponse>(
    "/api/skills/preview-github",
    {
      method: "POST",
      body: JSON.stringify(input)
    },
    "Failed to preview GitHub skills"
  );
}

export async function installGitHubSkills(
  input: InstallGitHubSkillsRequest
): Promise<InstallGitHubSkillsResponse> {
  return await requestJson<InstallGitHubSkillsResponse>(
    "/api/skills/install-github",
    {
      method: "POST",
      body: JSON.stringify(input)
    },
    "Failed to install GitHub skills"
  );
}

export async function syncGitHubSkills(
  input: SyncSkillsRequest
): Promise<SyncSkillsResponse> {
  return await requestJson<SyncSkillsResponse>(
    "/api/skills/sync",
    {
      method: "POST",
      body: JSON.stringify(input)
    },
    "Failed to sync GitHub skills"
  );
}

export async function updateSkillSettings(
  skillName: string,
  input: UpdateSkillRequest
): Promise<UpdateSkillResponse> {
  return await requestJson<UpdateSkillResponse>(
    `/api/skills/${encodeURIComponent(skillName)}`,
    {
      method: "PATCH",
      body: JSON.stringify(input)
    },
    "Failed to update skill settings"
  );
}

export async function deleteInstalledSkill(skillName: string): Promise<DeleteSkillResponse> {
  return await requestJson<DeleteSkillResponse>(
    `/api/skills/${encodeURIComponent(skillName)}`,
    { method: "DELETE" },
    "Failed to remove skill"
  );
}

export async function importExternalSkill(
  input: ImportExternalSkillRequest
): Promise<ImportExternalSkillResponse> {
  return await requestJson<ImportExternalSkillResponse>(
    "/api/skills/import-external",
    {
      method: "POST",
      body: JSON.stringify(input)
    },
    "Failed to import external skill"
  );
}

export async function fetchGitStatus(
  repoName: string,
  signal?: AbortSignal,
  sessionId?: string | null
): Promise<GitRepoStatusResponse> {
  const query = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : "";
  return requestJson<GitRepoStatusResponse>(
    `/api/repos/${encodeURIComponent(repoName)}/git/status${query}`,
    { signal },
    "Failed to load Git status"
  );
}

export async function fetchRepoRemote(
  repoName: string,
  input: GitFetchRequest = {}
): Promise<GitFetchResponse> {
  return requestJson<GitFetchResponse>(
    `/api/repos/${encodeURIComponent(repoName)}/git/fetch`,
    {
      method: "POST",
      body: JSON.stringify(input)
    },
    "Failed to fetch remote repository"
  );
}

export async function pullRepoFastForward(
  repoName: string,
  input: GitPullRequest = {}
): Promise<GitPullResponse> {
  return requestJson<GitPullResponse>(
    `/api/repos/${encodeURIComponent(repoName)}/git/pull`,
    {
      method: "POST",
      body: JSON.stringify(input)
    },
    "Failed to fast-forward pull repository"
  );
}

export async function fetchGitFileDiff(
  repoName: string,
  filePath: string,
  signal?: AbortSignal
): Promise<GitFileDiffResponse> {
  const query = new URLSearchParams({ path: filePath });
  return requestJson<GitFileDiffResponse>(
    `/api/repos/${encodeURIComponent(repoName)}/git/diff?${query.toString()}`,
    { signal },
    "Failed to load file diff"
  );
}

export async function revertGitFile(
  repoName: string,
  filePath: string
): Promise<GitRevertResponse> {
  return requestJson<GitRevertResponse>(
    `/api/repos/${encodeURIComponent(repoName)}/git/revert`,
    {
      method: "POST",
      body: JSON.stringify({ path: filePath })
    },
    "Failed to revert file"
  );
}

export async function stageGitFiles(
  repoName: string,
  paths?: string[]
): Promise<GitStageResponse> {
  return requestJson<GitStageResponse>(
    `/api/repos/${encodeURIComponent(repoName)}/git/stage`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json"
      },
      body: JSON.stringify(paths && paths.length > 0 ? { paths } : {})
    },
    "Failed to stage files"
  );
}

export async function revertAllGitFiles(repoName: string): Promise<GitRevertAllResponse> {
  return requestJson<GitRevertAllResponse>(
    `/api/repos/${encodeURIComponent(repoName)}/git/revert-all`,
    {
      method: "POST",
      headers: { Accept: "application/json" }
    },
    "Failed to revert repository changes"
  );
}

export async function fetchGitHubBrokerStatus(
  repoName: string,
  signal?: AbortSignal
): Promise<GitHubBrokerStatusResponse> {
  return requestJson<GitHubBrokerStatusResponse>(
    `/api/repos/${encodeURIComponent(repoName)}/github/status`,
    { signal },
    "Failed to load GitHub broker status"
  );
}

export async function commitRepoChanges(
  repoName: string,
  input: GitCommitRequest
): Promise<GitCommitResponse> {
  return requestJson<GitCommitResponse>(
    `/api/repos/${encodeURIComponent(repoName)}/github/commit`,
    {
      method: "POST",
      body: JSON.stringify(input)
    },
    "Failed to commit changes"
  );
}

export async function pushRepoBranch(
  repoName: string,
  input: GitPushRequest
): Promise<GitPushResponse> {
  return requestJson<GitPushResponse>(
    `/api/repos/${encodeURIComponent(repoName)}/github/push`,
    {
      method: "POST",
      body: JSON.stringify(input)
    },
    "Failed to push branch"
  );
}

export async function upsertRepoPullRequest(
  repoName: string,
  input: UpsertPullRequestRequest
): Promise<UpsertPullRequestResponse> {
  return requestJson<UpsertPullRequestResponse>(
    `/api/repos/${encodeURIComponent(repoName)}/github/pr`,
    {
      method: "POST",
      body: JSON.stringify(input)
    },
    "Failed to open or update Pull Request"
  );
}

export async function cloneGitHubRepo(input: CloneRepoRequest): Promise<CloneRepoResponse> {
  return requestJson<CloneRepoResponse>(
    "/api/repos/clone",
    {
      method: "POST",
      body: JSON.stringify(input)
    },
    "Failed to clone GitHub repository"
  );
}

export async function initGitHubRepo(input: InitRepoRequest): Promise<InitRepoResponse> {
  return requestJson<InitRepoResponse>(
    "/api/repos/init",
    {
      method: "POST",
      body: JSON.stringify(input)
    },
    "Failed to initialize repository"
  );
}

export async function fetchDocuments(
  params: { query?: string; zone?: DocumentZone; archived?: DocumentArchiveFilter } = {},
  signal?: AbortSignal
): Promise<ListDocumentsResponse> {
  const searchParams = new URLSearchParams();
  if (params.query?.trim()) {
    searchParams.set("q", params.query.trim());
  }
  if (params.zone) {
    searchParams.set("zone", params.zone);
  }
  if (params.archived && params.archived !== "active") {
    searchParams.set("archived", params.archived);
  }
  const suffix = searchParams.toString();
  return requestJson<ListDocumentsResponse>(
    `/api/documents${suffix ? `?${suffix}` : ""}`,
    { signal },
    "Failed to load documents"
  );
}

export function rawDocumentUrl(documentId: string): string {
  return `/api/documents/${encodeURIComponent(documentId)}/content?raw=1`;
}

export async function setDocumentArchived(
  documentId: string,
  archived: boolean
): Promise<DocumentRecord> {
  const data = await requestJson<ArchiveDocumentResponse>(
    `/api/documents/${encodeURIComponent(documentId)}`,
    { method: "PATCH", body: JSON.stringify({ archived }) },
    archived ? "Failed to archive document" : "Failed to unarchive document"
  );
  return data.document;
}

export async function deleteLivingNoteByPath(notePath: string): Promise<DeleteNoteResponse> {
  return requestJson<DeleteNoteResponse>(
    `/api/documents/notes/${encodeNotePathSegments(notePath)}`,
    { method: "DELETE" },
    "Failed to delete note"
  );
}

export async function uploadOriginalDocumentFile(input: {
  file: File;
  folder?: string;
  title?: string;
  caption?: string;
  /** "task": a PRD for an agent (tasks/); "note" (default): notes/. */
  kind?: "task" | "note";
  /** Pre-uploaded image filenames to attach when uploading a .md file. */
  images?: readonly string[];
}): Promise<UploadDocumentResponse> {
  const form = new FormData();
  form.set("file", input.file);
  form.set("kind", input.kind ?? "note");
  if (input.folder?.trim()) {
    form.set("folder", input.folder.trim());
  }
  if (input.title?.trim()) {
    form.set("title", input.title.trim());
  }
  if (input.caption?.trim()) {
    form.set("caption", input.caption.trim());
  }
  if (input.images && input.images.length > 0) {
    form.set("images", JSON.stringify(input.images));
  }

  const response = await fetch("/api/documents/upload", {
    method: "POST",
    headers: { Accept: "application/json" },
    body: form
  });
  if (!response.ok) {
    throw new Error(await readErrorMessage(response, "Failed to upload document"));
  }
  return (await response.json()) as UploadDocumentResponse;
}

export async function fetchDocumentContent(
  documentId: string,
  signal?: AbortSignal
): Promise<GetDocumentContentResponse> {
  return requestJson<GetDocumentContentResponse>(
    `/api/documents/${encodeURIComponent(documentId)}/content`,
    { signal },
    "Failed to load document preview"
  );
}

export async function deleteOriginalDocumentById(
  documentId: string
): Promise<DeleteDocumentResponse> {
  return requestJson<DeleteDocumentResponse>(
    `/api/documents/${encodeURIComponent(documentId)}`,
    { method: "DELETE" },
    "Failed to delete document"
  );
}

function encodeNotePathSegments(notePath: string): string {
  const cleaned = notePath.startsWith("notes/") ? notePath.slice("notes/".length) : notePath;
  return cleaned.split("/").map((segment) => encodeURIComponent(segment)).join("/");
}

export async function fetchLivingNote(
  notePath: string,
  signal?: AbortSignal
): Promise<NoteRecordResponse> {
  return requestJson<NoteRecordResponse>(
    `/api/documents/notes/${encodeNotePathSegments(notePath)}`,
    { signal },
    "Failed to load living note"
  );
}

export async function saveLivingNote(
  notePath: string,
  input: SaveNoteRequest
): Promise<SaveNoteResponse> {
  return requestJson<SaveNoteResponse>(
    `/api/documents/notes/${encodeNotePathSegments(notePath)}`,
    {
      method: "PUT",
      body: JSON.stringify(input)
    },
    "Failed to save living note"
  );
}

export async function fetchNoteHistory(
  notePath: string,
  signal?: AbortSignal
): Promise<NoteHistoryResponse> {
  const query = new URLSearchParams({ path: notePath });
  return requestJson<NoteHistoryResponse>(
    `/api/documents/notes-history?${query.toString()}`,
    { signal },
    "Failed to load note history"
  );
}

export async function fetchNoteDiff(
  notePath: string,
  commitHash?: string,
  signal?: AbortSignal
): Promise<NoteDiffResponse> {
  const query = new URLSearchParams({ path: notePath });
  if (commitHash) {
    query.set("commit", commitHash);
  }
  return requestJson<NoteDiffResponse>(
    `/api/documents/notes-diff?${query.toString()}`,
    { signal },
    "Failed to load note diff"
  );
}

export async function revertLivingNote(
  notePath: string,
  commitHash?: string
): Promise<RevertNoteResponse> {
  return requestJson<RevertNoteResponse>(
    "/api/documents/notes-revert",
    {
      method: "POST",
      body: JSON.stringify({ path: notePath, ...(commitHash ? { commitHash } : {}) })
    },
    "Failed to revert living note"
  );
}

export async function fetchSessions(signal?: AbortSignal): Promise<SessionRecord[]> {
  const data = await requestJson<ListSessionsResponse>(
    "/api/sessions",
    { signal },
    "Failed to load sessions"
  );
  return data.sessions;
}

export async function fetchSessionFootprint(sessionId: string): Promise<SessionFootprint> {
  return await requestJson<SessionFootprint>(
    `/api/sessions/${encodeURIComponent(sessionId)}/footprint`,
    {},
    "Failed to load session size"
  );
}

export async function deleteSession(sessionId: string): Promise<DeleteSessionResponse> {
  return await requestJson<DeleteSessionResponse>(
    `/api/sessions/${encodeURIComponent(sessionId)}`,
    { method: "DELETE" },
    "Failed to delete session"
  );
}

/**
 * Delete a blank "new chat" session that never received a prompt. `keepalive` lets the request
 * finish while the page is being hidden or unloaded.
 */
export async function discardSessionIfEmpty(
  sessionId: string,
  options: { keepalive?: boolean } = {}
): Promise<{ discarded: boolean; id: string }> {
  return await requestJson<{ discarded: boolean; id: string }>(
    `/api/sessions/${encodeURIComponent(sessionId)}/discard-if-empty`,
    { method: "POST", keepalive: options.keepalive ?? false },
    "Failed to discard empty session"
  );
}

export async function createSession(input: CreateSessionRequest): Promise<SessionRecord> {
  const data = await requestJson<CreateSessionResponse>(
    "/api/sessions",
    {
      method: "POST",
      body: JSON.stringify(input)
    },
    "Failed to create session"
  );
  return data.session;
}

export interface FetchSessionDetailOptions {
  signal?: AbortSignal;
  limit?: number;
  beforeMessageId?: string;
}

export async function fetchSessionDetail(
  sessionId: string,
  signalOrOptions?: AbortSignal | FetchSessionDetailOptions
): Promise<GetSessionResponse> {
  const opts: FetchSessionDetailOptions =
    signalOrOptions && "aborted" in signalOrOptions
      ? { signal: signalOrOptions }
      : (signalOrOptions ?? {});
  const params = new URLSearchParams();
  if (opts.limit !== undefined) {
    params.set("limit", String(opts.limit));
  }
  if (opts.beforeMessageId) {
    params.set("beforeMessageId", opts.beforeMessageId);
  }
  const query = params.toString();
  const suffix = query ? `?${query}` : "";
  return await requestJson<GetSessionResponse>(
    `/api/sessions/${encodeURIComponent(sessionId)}${suffix}`,
    { signal: opts.signal },
    "Failed to load session"
  );
}

export async function fetchSessionUsage(
  sessionId: string,
  signal?: AbortSignal
): Promise<GetSessionUsageResponse> {
  return await requestJson<GetSessionUsageResponse>(
    `/api/sessions/${encodeURIComponent(sessionId)}/usage`,
    { signal },
    "Failed to load session usage"
  );
}

export async function sendSessionMessage(
  sessionId: string,
  content: string,
  attachmentIds?: string[]
): Promise<SendMessageResponse> {
  const payload =
    attachmentIds && attachmentIds.length > 0 ? { content, attachmentIds } : { content };
  return await requestJson<SendMessageResponse>(
    `/api/sessions/${encodeURIComponent(sessionId)}/messages`,
    {
      method: "POST",
      body: JSON.stringify(payload)
    },
    "Failed to send message"
  );
}

/** Queues a message behind the running turn; it starts by itself when the turn finishes. */
export async function queueSessionMessage(
  sessionId: string,
  content: string,
  attachmentIds?: string[]
): Promise<QueueMessageResponse> {
  const payload =
    attachmentIds && attachmentIds.length > 0 ? { content, attachmentIds } : { content };
  return await requestJson<QueueMessageResponse>(
    `/api/sessions/${encodeURIComponent(sessionId)}/queue`,
    { method: "POST", body: JSON.stringify(payload) },
    "Failed to queue message"
  );
}

/** `discard` also deletes the message's images; otherwise they come back as composer drafts. */
export async function removeQueuedMessage(
  sessionId: string,
  queuedId: string,
  options: { discard?: boolean } = {}
): Promise<RemoveQueuedMessageResponse> {
  return await requestJson<RemoveQueuedMessageResponse>(
    `/api/sessions/${encodeURIComponent(sessionId)}/queue/${encodeURIComponent(queuedId)}${
      options.discard ? "?discard=1" : ""
    }`,
    { method: "DELETE" },
    "Failed to remove queued message"
  );
}

export async function sendQueuedMessageNow(sessionId: string, queuedId: string): Promise<void> {
  await requestJson<{ started: boolean }>(
    `/api/sessions/${encodeURIComponent(sessionId)}/queue/${encodeURIComponent(queuedId)}/send`,
    { method: "POST" },
    "Failed to start queued message"
  );
}

export async function retrySessionMessage(
  sessionId: string,
  messageId: string
): Promise<RetryMessageResponse> {
  return await requestJson<RetryMessageResponse>(
    `/api/sessions/${encodeURIComponent(sessionId)}/messages/${encodeURIComponent(messageId)}/retry`,
    {
      method: "POST"
    },
    "Failed to retry message"
  );
}

export async function revertSessionMessage(
  sessionId: string,
  messageId: string
): Promise<RevertMessageResponse> {
  return await requestJson<RevertMessageResponse>(
    `/api/sessions/${encodeURIComponent(sessionId)}/messages/${encodeURIComponent(messageId)}/revert`,
    {
      method: "POST"
    },
    "Failed to revert message"
  );
}

export async function uploadSessionAttachment(
  sessionId: string,
  file: File
): Promise<MessageAttachmentRecord> {
  const form = new FormData();
  form.append("file", file, file.name);
  const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/attachments`, {
    method: "POST",
    headers: { Accept: "application/json" },
    body: form
  });
  if (!response.ok) {
    throw new Error(await readErrorMessage(response, "Failed to upload image attachment"));
  }
  const data = (await response.json()) as UploadSessionAttachmentResponse;
  return data.attachment;
}

export async function deleteSessionAttachment(
  sessionId: string,
  attachmentId: string
): Promise<DeleteSessionAttachmentResponse> {
  return await requestJson<DeleteSessionAttachmentResponse>(
    `/api/sessions/${encodeURIComponent(sessionId)}/attachments/${encodeURIComponent(attachmentId)}`,
    {
      method: "DELETE",
      headers: { Accept: "application/json" }
    },
    "Failed to delete image attachment"
  );
}

export async function fetchResources(
  zone: ResourceZone,
  subPath = "",
  signal?: AbortSignal
): Promise<ListResourcesResponse> {
  const params = new URLSearchParams({ zone });
  if (subPath) {
    params.set("path", subPath);
  }
  return await requestJson<ListResourcesResponse>(
    `/api/resources?${params.toString()}`,
    { signal },
    "Failed to load workspace resources"
  );
}

export async function updateSession(
  sessionId: string,
  input: UpdateSessionRequest
): Promise<SessionRecord> {
  const data = await requestJson<UpdateSessionResponse>(
    `/api/sessions/${encodeURIComponent(sessionId)}`,
    {
      method: "PATCH",
      body: JSON.stringify(input)
    },
    "Failed to update session"
  );
  return data.session;
}

/** "Keep going": extend the running turn's total time limit by 30 minutes. */
export async function extendSessionTurn(sessionId: string): Promise<ExtendTurnResponse> {
  return await requestJson<ExtendTurnResponse>(
    `/api/sessions/${encodeURIComponent(sessionId)}/turn/extend`,
    { method: "POST" },
    "Couldn't extend the turn"
  );
}

export async function cancelSessionTurn(sessionId: string): Promise<CancelTurnResponse> {
  return await requestJson<CancelTurnResponse>(
    `/api/sessions/${encodeURIComponent(sessionId)}/cancel`,
    { method: "POST" },
    "Failed to cancel turn"
  );
}

export async function resolveSessionApproval(
  sessionId: string,
  approvalId: string,
  decision: ApprovalDecision
): Promise<ApprovalRecord> {
  const body: ResolveApprovalRequest = { decision };
  const data = await requestJson<ResolveApprovalResponse>(
    `/api/sessions/${encodeURIComponent(sessionId)}/approvals/${encodeURIComponent(approvalId)}`,
    {
      method: "POST",
      body: JSON.stringify(body)
    },
    "Failed to submit approval decision"
  );
  return data.approval;
}

export async function answerSessionQuestion(
  sessionId: string,
  questionId: string,
  answer: AnswerQuestionRequest
): Promise<QuestionRecord> {
  const data = await requestJson<AnswerQuestionResponse>(
    `/api/sessions/${encodeURIComponent(sessionId)}/questions/${encodeURIComponent(questionId)}`,
    {
      method: "POST",
      body: JSON.stringify(answer)
    },
    "Failed to submit question answer"
  );
  return data.question;
}

function parseSseDataBlock<T>(block: string): T | null {
  const lines = block.split(/\r?\n/);
  const dataLines: string[] = [];

  for (const line of lines) {
    if (!line || line.startsWith(":")) {
      continue;
    }
    if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).replace(/^ /, ""));
    }
  }

  if (dataLines.length === 0) {
    return null;
  }
  return JSON.parse(dataLines.join("\n")) as T;
}

async function consumeSseBody<T>(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  onEvent: (event: T) => void,
  onOpen?: () => void
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let opened = false;

  const abortReader = () => {
    void reader.cancel().catch(() => {});
  };

  if (signal.aborted) {
    abortReader();
    return;
  }
  signal.addEventListener("abort", abortReader, { once: true });

  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      buffer += decoder.decode(value, { stream: true });

      let boundary = buffer.search(/\r?\n\r?\n/);
      while (boundary !== -1) {
        const match = buffer.slice(boundary).match(/^\r?\n\r?\n/);
        const separatorLength = match ? match[0].length : 2;
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + separatorLength);
        boundary = buffer.search(/\r?\n\r?\n/);

        if (!opened && block.trim().length > 0) {
          opened = true;
          onOpen?.();
        }

        const event = parseSseDataBlock<T>(block);
        if (event) {
          onEvent(event);
        }
      }
    }
  } finally {
    signal.removeEventListener("abort", abortReader);
    await reader.cancel().catch(() => {});
  }
}

export interface SubscribeSessionEventsOptions {
  sessionId: string;
  afterEventId?: number;
  signal: AbortSignal;
  onOpen?: () => void;
  onEvent: (event: SessionEvent) => void;
  onError?: (error: Error) => void;
}

export async function subscribeToSessionEvents({
  sessionId,
  afterEventId = 0,
  signal,
  onOpen,
  onEvent,
  onError
}: SubscribeSessionEventsOptions): Promise<void> {
  try {
    const query = afterEventId > 0 ? `?after=${afterEventId}` : "";
    const headers: Record<string, string> = {
      Accept: "text/event-stream"
    };
    if (afterEventId > 0) {
      headers["Last-Event-ID"] = String(afterEventId);
    }

    const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/events${query}`, {
      headers,
      signal
    });

    if (!response.ok) {
      throw new Error(await readErrorMessage(response, "Failed to open session event stream"));
    }
    if (!response.body) {
      return;
    }

    await consumeSseBody<SessionEvent>(response.body, signal, onEvent, onOpen);
  } catch (error) {
    if (signal.aborted || (error instanceof DOMException && error.name === "AbortError")) {
      return;
    }
    onError?.(error instanceof Error ? error : new Error(String(error)));
  }
}

export async function fetchNotifications(
  limit = 50,
  signal?: AbortSignal
): Promise<ListNotificationsResponse> {
  return requestJson<ListNotificationsResponse>(
    `/api/notifications?limit=${limit}`,
    {
      headers: { Accept: "application/json" },
      signal
    },
    "Failed to load notifications"
  );
}

export async function markNotificationRead(notificationId: string): Promise<NotificationRecord> {
  const data = await requestJson<{ notification: NotificationRecord }>(
    `/api/notifications/${encodeURIComponent(notificationId)}/read`,
    { method: "POST" },
    "Failed to mark notification read"
  );
  return data.notification;
}

export async function markAllNotificationsRead(): Promise<void> {
  await requestJson<{ updatedCount: number }>(
    "/api/notifications/read-all",
    { method: "POST" },
    "Failed to mark all notifications read"
  );
}

export async function dismissNotification(notificationId: string): Promise<void> {
  await requestJson<{ deleted: boolean }>(
    `/api/notifications/${encodeURIComponent(notificationId)}`,
    { method: "DELETE" },
    "Failed to dismiss notification"
  );
}

export async function clearResolvedNotifications(): Promise<void> {
  await requestJson<{ deletedCount: number }>(
    "/api/notifications/clear",
    { method: "POST" },
    "Failed to clear notifications"
  );
}

export interface SubscribeNotificationsOptions {
  signal: AbortSignal;
  onEvent: (event: NotificationStreamEvent) => void;
  onUnsupported?: () => void;
  onError?: (error: Error) => void;
}

export async function subscribeToNotifications({
  signal,
  onEvent,
  onUnsupported,
  onError
}: SubscribeNotificationsOptions): Promise<void> {
  try {
    const response = await fetch("/api/notifications/stream", {
      headers: { Accept: "text/event-stream" },
      signal
    });
    if (response.status === 404) {
      onUnsupported?.();
      return;
    }
    if (!response.ok) {
      throw new Error(await readErrorMessage(response, "Failed to open notification stream"));
    }
    if (!response.body) {
      return;
    }
    await consumeSseBody<NotificationStreamEvent>(response.body, signal, onEvent);
  } catch (error) {
    if (signal.aborted || (error instanceof DOMException && error.name === "AbortError")) {
      return;
    }
    onError?.(error instanceof Error ? error : new Error(String(error)));
  }
}

export async function fetchProviderStatus(
  providerId: string,
  signal?: AbortSignal
): Promise<ProviderStatusResponse> {
  return requestJson<ProviderStatusResponse>(
    `/api/providers/${encodeURIComponent(providerId)}/status`,
    {
      headers: { Accept: "application/json" },
      signal
    },
    "Failed to load provider status"
  );
}

export async function fetchProviderQuota(
  providerId: string,
  options: { refresh?: boolean; signal?: AbortSignal } = {}
): Promise<ProviderQuotaResponse | null> {
  const suffix = options.refresh ? "?refresh=1" : "";
  const response = await fetch(
    `/api/providers/${encodeURIComponent(providerId)}/quota${suffix}`,
    {
      headers: { Accept: "application/json" },
      signal: options.signal
    }
  );
  if (response.status === 404) {
    return null;
  }
  if (!response.ok) {
    throw new Error(await readErrorMessage(response, "Failed to load provider quota"));
  }
  return (await response.json()) as ProviderQuotaResponse;
}

export async function recycleProviderPool(
  providerId: string,
  payload: RecyclePoolRequest
): Promise<RecyclePoolResponse> {
  return requestJson<RecyclePoolResponse>(
    `/api/providers/${encodeURIComponent(providerId)}/pool/recycle`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json"
      },
      body: JSON.stringify(payload)
    },
    "Failed to recycle warm pool"
  );
}

export async function fetchProviderSettings(
  providerId: string,
  signal?: AbortSignal
): Promise<ProviderSettingsResponse> {
  return requestJson<ProviderSettingsResponse>(
    `/api/providers/${encodeURIComponent(providerId)}/settings`,
    {
      headers: { Accept: "application/json" },
      signal
    },
    "Failed to load provider settings"
  );
}

export async function updateProviderSettings(
  providerId: string,
  settings: Record<string, unknown>
): Promise<ProviderSettingsResponse> {
  return requestJson<ProviderSettingsResponse>(
    `/api/providers/${encodeURIComponent(providerId)}/settings`,
    {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json"
      },
      body: JSON.stringify({ settings })
    },
    "Failed to update provider settings"
  );
}

export interface FetchArtifactsOptions {
  sessionId?: string;
  query?: string;
  kind?: ArtifactKind;
  limit?: number;
  signal?: AbortSignal;
}

export async function fetchArtifacts(
  options: FetchArtifactsOptions = {}
): Promise<ListArtifactsResponse> {
  const params = new URLSearchParams();
  if (options.sessionId) {
    params.set("sessionId", options.sessionId);
  }
  if (options.query?.trim()) {
    params.set("query", options.query.trim());
  }
  if (options.kind) {
    params.set("kind", options.kind);
  }
  if (options.limit !== undefined) {
    params.set("limit", String(options.limit));
  }
  const qs = params.toString();
  return requestJson<ListArtifactsResponse>(
    qs ? `/api/artifacts?${qs}` : "/api/artifacts",
    {
      headers: { Accept: "application/json" },
      signal: options.signal
    },
    "Failed to load artifacts"
  );
}

/**
 * Plan 34: URL that downloads an artifact's file (or its captured text for non-file kinds).
 * `inline` previews safe types (PDF, images, audio/video, plain text) in the browser instead.
 */
export function artifactDownloadUrl(artifactId: string, options: { inline?: boolean } = {}): string {
  const base = `/api/artifacts/${encodeURIComponent(artifactId)}/download`;
  return options.inline ? `${base}?inline=1` : base;
}

/** Human-readable byte size, e.g. "84.2 KB". */
export function formatArtifactSize(bytes: number | undefined): string {
  if (bytes === undefined) {
    return "";
  }
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const INLINE_PREVIEW_MIME_TYPES = new Set([
  "application/pdf",
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "audio/mpeg",
  "audio/wav",
  "video/mp4",
  "video/webm",
  "text/plain",
  "text/csv"
]);

/** Whether the server will show this file inline (mirrors the server's safe-type list). */
export function canPreviewArtifactInline(mimeType: string | undefined): boolean {
  return mimeType !== undefined && INLINE_PREVIEW_MIME_TYPES.has(mimeType);
}

export async function deleteArtifact(artifactId: string): Promise<DeleteArtifactResponse> {
  return requestJson<DeleteArtifactResponse>(
    `/api/artifacts/${encodeURIComponent(artifactId)}`,
    {
      method: "DELETE",
      headers: { Accept: "application/json" }
    },
    "Failed to delete artifact"
  );
}

export async function fetchRepoTree(
  repoName: string,
  dirPath = "",
  signal?: AbortSignal
): Promise<RepoTreeResponse> {
  const params = new URLSearchParams();
  if (dirPath) {
    params.set("path", dirPath);
  }
  const qs = params.toString();
  const base = `/api/repos/${encodeURIComponent(repoName)}/tree`;
  return requestJson<RepoTreeResponse>(
    qs ? `${base}?${qs}` : base,
    {
      headers: { Accept: "application/json" },
      signal
    },
    "Failed to list repository tree"
  );
}

export async function fetchRepoFile(
  repoName: string,
  filePath: string,
  signal?: AbortSignal
): Promise<ExplorerFileResponse> {
  const params = new URLSearchParams({ path: filePath });
  return requestJson<ExplorerFileResponse>(
    `/api/repos/${encodeURIComponent(repoName)}/file?${params.toString()}`,
    {
      headers: { Accept: "application/json" },
      signal
    },
    "Failed to read repository file"
  );
}

export async function fetchResourceFile(
  zone: ResourceZone,
  filePath: string,
  signal?: AbortSignal
): Promise<ExplorerFileResponse> {
  const params = new URLSearchParams({ zone, path: filePath });
  return requestJson<ExplorerFileResponse>(
    `/api/resources/file?${params.toString()}`,
    {
      headers: { Accept: "application/json" },
      signal
    },
    "Failed to read workspace resource file"
  );
}

export async function saveRepoFile(
  repoName: string,
  payload: SaveRepoFileRequest
): Promise<SaveRepoFileResponse> {
  return requestJson<SaveRepoFileResponse>(
    `/api/repos/${encodeURIComponent(repoName)}/file`,
    {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json"
      },
      body: JSON.stringify(payload)
    },
    "Failed to save repository file"
  );
}

// ---- Plan 32: Oracle Autonomous AI DB Second Brain, Hybrid Search & History ----------------

export async function fetchAdbStatus(signal?: AbortSignal): Promise<AdbStatusResponse> {
  return requestJson<AdbStatusResponse>(
    "/api/adb/status",
    { signal },
    "Failed to load ADB status"
  );
}

export async function testAdbConnection(): Promise<AdbStatusResponse> {
  return requestJson<AdbStatusResponse>(
    "/api/adb/test",
    { method: "POST" },
    "Failed to test ADB connection"
  );
}

export async function searchMemory(
  params: {
    query: string;
    scope?: MemorySearchScope;
    repo?: string | null;
    kind?: string | null;
    includeSuperseded?: boolean;
    includeArchived?: boolean;
    limit?: number;
  },
  signal?: AbortSignal
): Promise<MemorySearchResponse> {
  const qs = new URLSearchParams();
  qs.set("q", params.query);
  if (params.scope && params.scope !== "all") {
    qs.set("scope", params.scope);
  }
  if (params.repo) {
    qs.set("repo", params.repo);
  }
  if (params.kind) {
    qs.set("kind", params.kind);
  }
  if (params.includeSuperseded) {
    qs.set("includeSuperseded", "1");
  }
  if (params.includeArchived) {
    qs.set("includeArchived", "1");
  }
  if (params.limit !== undefined) {
    qs.set("limit", String(params.limit));
  }
  return requestJson<MemorySearchResponse>(
    `/api/memory/search?${qs.toString()}`,
    { signal },
    "Failed to search memory"
  );
}

export async function fetchMemoryItem(
  id: string,
  signal?: AbortSignal
): Promise<{ state: string; item: MemoryItemRecord }> {
  return requestJson<{ state: string; item: MemoryItemRecord }>(
    `/api/memory/items/${encodeURIComponent(id)}`,
    { signal },
    "Failed to load memory item"
  );
}

export async function fetchRelatedMemory(
  id: string,
  params: { includeSuperseded?: boolean; limit?: number } = {},
  signal?: AbortSignal
): Promise<MemoryRelatedResponse> {
  const qs = new URLSearchParams();
  if (params.includeSuperseded) {
    qs.set("includeSuperseded", "1");
  }
  if (params.limit !== undefined) {
    qs.set("limit", String(params.limit));
  }
  const suffix = qs.toString();
  return requestJson<MemoryRelatedResponse>(
    `/api/memory/items/${encodeURIComponent(id)}/related${suffix ? `?${suffix}` : ""}`,
    { signal },
    "Failed to load related memory"
  );
}

export async function checkSimilarMemory(
  input: { title: string; content: string; excludeId?: string },
  signal?: AbortSignal
): Promise<MemorySimilarResponse> {
  return requestJson<MemorySimilarResponse>(
    "/api/memory/similar",
    {
      method: "POST",
      body: JSON.stringify(input),
      signal
    },
    "Failed to check similar brain notes"
  );
}

export async function fetchBrainNotes(
  params: {
    kind?: BrainNoteKind;
    repo?: string;
    status?: string;
    archived?: "active" | "archived" | "all";
  } = {},
  signal?: AbortSignal
): Promise<BrainNoteRecord[]> {
  const qs = new URLSearchParams();
  if (params.kind) qs.set("kind", params.kind);
  if (params.repo) qs.set("repo", params.repo);
  if (params.status) qs.set("status", params.status);
  if (params.archived && params.archived !== "active") qs.set("archived", params.archived);
  const suffix = qs.toString();
  const data = await requestJson<{ notes: BrainNoteRecord[] }>(
    `/api/memory/brain${suffix ? `?${suffix}` : ""}`,
    { signal },
    "Failed to load brain notes"
  );
  return data.notes;
}

/** Plan 48 D5: library notes included in the Brain. */
export async function fetchBrainDocuments(signal?: AbortSignal): Promise<DocumentSearchItem[]> {
  const data = await requestJson<{ documents: DocumentSearchItem[] }>(
    "/api/memory/brain-documents",
    { signal },
    "Failed to load Brain documents"
  );
  return data.documents;
}

export async function setDocumentInBrain(docId: string, inBrain: boolean): Promise<DocumentRecord> {
  const data = await requestJson<{ document: DocumentRecord }>(
    `/api/memory/brain-documents/${encodeURIComponent(docId)}`,
    { method: inBrain ? "PUT" : "DELETE" },
    inBrain ? "Failed to add the note to the Brain" : "Failed to remove the note from the Brain"
  );
  return data.document;
}

export async function fetchBrainNote(
  id: string,
  signal?: AbortSignal
): Promise<{ note: BrainNoteRecord; docId: string; memoryItemId: string }> {
  return requestJson<{ note: BrainNoteRecord; docId: string; memoryItemId: string }>(
    `/api/memory/brain/${encodeURIComponent(id)}`,
    { signal },
    "Failed to load brain note"
  );
}

export async function createBrainNote(input: {
  title: string;
  content: string;
  kind?: BrainNoteKind;
  repos?: string[];
  tags?: string[];
  derivedFrom?: string[];
  supersedes?: string[];
  links?: string[];
}): Promise<{ note: BrainNoteRecord; document: DocumentRecord; commitHash: string }> {
  return requestJson<{ note: BrainNoteRecord; document: DocumentRecord; commitHash: string }>(
    "/api/memory/brain",
    {
      method: "POST",
      body: JSON.stringify(input)
    },
    "Failed to create brain note"
  );
}

export async function updateBrainNote(
  id: string,
  input: {
    title?: string;
    content?: string;
    kind?: BrainNoteKind;
    status?: "active" | "superseded";
    repos?: string[];
    tags?: string[];
    derivedFrom?: string[];
    supersedes?: string[];
    links?: string[];
  }
): Promise<{ note: BrainNoteRecord; document: DocumentRecord; commitHash: string }> {
  return requestJson<{ note: BrainNoteRecord; document: DocumentRecord; commitHash: string }>(
    `/api/memory/brain/${encodeURIComponent(id)}`,
    {
      method: "PUT",
      body: JSON.stringify(input)
    },
    "Failed to update brain note"
  );
}

export async function supersedeBrainNote(
  id: string,
  input: {
    title?: string;
    content?: string;
    kind?: BrainNoteKind;
    repos?: string[];
    tags?: string[];
  }
): Promise<{ note: BrainNoteRecord; superseded: BrainNoteRecord; document: DocumentRecord }> {
  return requestJson<{ note: BrainNoteRecord; superseded: BrainNoteRecord; document: DocumentRecord }>(
    `/api/memory/brain/${encodeURIComponent(id)}/supersede`,
    {
      method: "POST",
      body: JSON.stringify(input)
    },
    "Failed to supersede brain note"
  );
}

export async function triggerMemoryReindex(): Promise<{
  queued: boolean;
  counts?: { sessions: number; docs: number; artifacts: number; verifications: number };
}> {
  return requestJson<{
    queued: boolean;
    counts?: { sessions: number; docs: number; artifacts: number; verifications: number };
  }>("/api/memory/reindex", { method: "POST" }, "Failed to trigger memory reindex");
}

export async function fetchUsageHistory(
  days: 7 | 30 | 90 | 365 = 30,
  signal?: AbortSignal
): Promise<UsageHistoryResponse> {
  return requestJson<UsageHistoryResponse>(
    `/api/history/usage?days=${days}`,
    { signal },
    "Failed to load usage history"
  );
}

export async function fetchAuditHistory(
  params: { repo?: string; source?: "all" | AuditHistorySource; limit?: number } = {},
  signal?: AbortSignal
): Promise<AuditHistoryResponse> {
  const qs = new URLSearchParams();
  if (params.repo) qs.set("repo", params.repo);
  if (params.source && params.source !== "all") qs.set("source", params.source);
  if (params.limit !== undefined) qs.set("limit", String(params.limit));
  const suffix = qs.toString();
  return requestJson<AuditHistoryResponse>(
    `/api/history/audit${suffix ? `?${suffix}` : ""}`,
    { signal },
    "Failed to load audit history"
  );
}

/** Plan 46: is server-side speech-to-text running? */
export async function fetchSpeechStatus(signal?: AbortSignal): Promise<SpeechStatusResponse> {
  return requestJson<SpeechStatusResponse>(
    "/api/speech",
    signal ? { signal } : {},
    "Failed to check voice input"
  );
}

/** Plan 46: turns a 16 kHz mono WAV into text on the relay (whisper.cpp). */
export async function transcribeSpeech(
  wav: Blob,
  language: SpeechLanguage,
  signal?: AbortSignal
): Promise<TranscribeResponse> {
  return requestJson<TranscribeResponse>(
    `/api/speech/transcribe?language=${encodeURIComponent(language)}`,
    {
      method: "POST",
      headers: { "Content-Type": "audio/wav" },
      body: wav,
      ...(signal ? { signal } : {})
    },
    "Transcription failed"
  );
}
