import { type FormEvent, Fragment, lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { defaultChoiceLabel, groupModelChoices, selectValue, withoutAgentDefault } from "./modelLabels.js";
import { pairTurnUsages } from "./turnUsagePairing.js";
import {
  EFFORT_DISPLAY_LABELS,
  formatConcreteModelLabel,
  resolveEffortOptionsForModel,
  resolveOrchestratorDisplay
} from "./orchestratorModels.js";
import { OrchestratorSettingsCard } from "./OrchestratorSettingsCard.js";
import {
  AGY_MODEL_PRESETS,
  DEFAULT_PROVIDER_ID,
  RESTART_PAUSE_REASON_PREFIX,
  type AcpConfigOption,
  type AnswerQuestionRequest,
  type ApprovalDecision,
  type ApprovalRecord,
  type ArtifactRecord,
  type AttachedResource,
  type BackgroundTaskRecord,
  type ChatMessage,
  type ContextUsageSnapshot,
  type GitRepoStatusResponse,
  type MessageAttachmentRecord,
  type NotificationRecord,
  type OrchestratorSettings,
  type ProviderCapabilitiesResponse,
  type ProviderSettingValue,
  type ProviderSummary,
  type QueuedMessage,
  type QuestionRecord,
  type ReasoningEffort,
  type RepoSummary,
  type SessionEvent,
  type SessionAutonomy,
  type SessionMode,
  type SessionRecord,
  type SessionUsageContext,
  type SkillRecord,
  type TurnActivityRecord,
  type TurnApprovalReceipt,
  type TurnToolCallRecord,
  type TurnUsageRecord,
  formatAgentSessionReceipt,
  isOrchestratorModelId
} from "../shared/chat.js";

/** Plan 22: what each autonomy level lets the agent do in a chat session without asking. */
const AUTONOMY_HINTS: Record<SessionAutonomy, string> = {
  ask: "Ask first: approve edits and commands yourself",
  auto: "Auto: edits, commands, package installs and commits run without asking; deletes, pushes and PRs still ask",
  full: "Full auto: everything runs without asking (still inside the sandbox)"
};
import {
  answerSessionQuestion,
  cancelSessionTurn,
  clearResolvedNotifications,
  createSession,
  deleteSession,
  discardSessionIfEmpty,
  extendSessionTurn,
  fetchArtifacts,
  startVerification,
  fetchSessionFootprint,
  deleteSessionAttachment,
  dismissNotification,
  fetchGitStatus,
  fetchNotifications,
  fetchProviderCapabilities,
  fetchProviderSettings,
  fetchProviders,
  updateProviderSettings,
  fetchRepoRemote,
  fetchRepos,
  fetchSessionDetail,
  fetchSessions,
  fetchSkills,
  markAllNotificationsRead,
  markNotificationRead,
  pullRepoFastForward,
  resolveSessionApproval,
  queueSessionMessage,
  removeQueuedMessage,
  retrySessionMessage,
  sendQueuedMessageNow,
  revertGitFile,
  revertSessionMessage,
  sendSessionMessage,
  stageGitFiles,
  subscribeToNotifications,
  subscribeToSessionEvents,
  updateSession,
  uploadSessionAttachment
} from "./chatClient.js";
import { ActivityRail, type ActivityRailTab } from "./ActivityRail.js";
import type { BrainCaptureDraft } from "./BrainSidebar.js";
import { getCursorStore } from "./cursorStore.js";
import { useEscapeLayer } from "./keyboardLayers.js";
import { IconButton } from "./IconButton.js";
import { ExpandedPromptEditor } from "./ExpandedPromptEditor.js";
import { PromptInput, type PromptInputHandle } from "./PromptInput.js";
import {
  useVoiceConversation,
  VoiceConversationButton,
  VoiceConversationPanel
} from "./voiceConversation.js";
import {
  insertTranscript,
  useDictation,
  useSpeechAvailable,
  useVoiceLanguage,
  VoiceErrorNotice,
  VoiceInputButton,
  VoiceLanguageSelect,
  VoiceRecordingBar
} from "./voiceInput.js";
import {
  BellIcon,
  ColumnsIcon,
  PanelTopIcon,
  ExpandWideIcon,
  ShrinkWideIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  ImageIcon,
  MaximizeIcon,
  MessageSquareIcon,
  PanelLeftIcon,
  PlusIcon,
  RotateCcwIcon,
  SlidersIcon,
  Undo2Icon,
  XIcon,
  ZapIcon
} from "./icons.js";
import {
  CLIENT_MAX_IMAGES_PER_MESSAGE,
  formatBytesCompact,
  isDirectAcpImageFile,
  isSupportedImageFile
} from "./imageMeta.js";
import { optimizeImageForUpload } from "./imageOptimizer.js";
import { PermissionCard, QuestionCard } from "./InteractiveCards.js";
import { isAssistantErrorReply, LiveTurnView, MessageTurnItem } from "./MessageTurnItem.js";
import type { WorkspaceEditorTarget } from "./WorkspaceEditorView.js";
import { QueuedMessageList } from "./QueuedMessages.js";
import type { ProviderInspectorTab } from "./ProviderInspector.js";
import { isSameResource } from "./ResourceChips.js";
import { formatFullTimestamp, formatRelativeTimeShort } from "./relativeTime.js";
import { getSkillPackInfo } from "./skillGroups.js";
import { applySlashCompletion, findSlashTokenAtCaret } from "./slashToken.js";
import { SessionListItem } from "./SessionListItem.js";
import { QuestionDock } from "./QuestionDock.js";
import { VerifyButton } from "./VerifyButton.js";
import { getStoredSubscriptionId, parseDeepLink, reportPresence } from "./pushClient.js";
import { TurnLivenessBar, type TurnLivenessState } from "./TurnLivenessBar.js";
import { detectAssistantQuestion } from "./questionDetection.js";
import { useAutoFollowScroll } from "./useAutoFollowScroll.js";
import { WorkspaceScopePopover } from "./WorkspaceScopePopover.js";
import { OutputFileChips } from "./OutputFileChips.js";
import type { ExplorerFileTarget } from "./workspaceLinks.js";

const SidebarSkillsSection = lazy(() =>
  import("./SidebarSkillsSection.js").then((mod) => ({ default: mod.SidebarSkillsSection }))
);

const DocumentLibrary = lazy(() =>
  import("./DocumentLibrary.js").then((mod) => ({ default: mod.DocumentLibrary }))
);
const ArtifactsDrawer = lazy(() =>
  import("./ArtifactsDrawer.js").then((mod) => ({ default: mod.ArtifactsDrawer }))
);
const NewSessionModal = lazy(() =>
  import("./NewSessionModal.js").then((mod) => ({ default: mod.NewSessionModal }))
);
const AddRepoModal = lazy(() =>
  import("./AddRepoModal.js").then((mod) => ({ default: mod.AddRepoModal }))
);
const ProviderInspector = lazy(() =>
  import("./ProviderInspector.js").then((mod) => ({ default: mod.ProviderInspector }))
);
const SourceControlSidebar = lazy(() =>
  import("./SourceControlSidebar.js").then((mod) => ({ default: mod.SourceControlSidebar }))
);
const WorkspaceEditorView = lazy(() =>
  import("./WorkspaceEditorView.js").then((mod) => ({ default: mod.WorkspaceEditorView }))
);
const WorkspaceFilesSidebar = lazy(() =>
  import("./WorkspaceFilesSidebar.js").then((mod) => ({ default: mod.WorkspaceFilesSidebar }))
);
const ChangedFilesSummaryBar = lazy(() =>
  import("./ChangedFilesSummaryBar.js").then((mod) => ({ default: mod.ChangedFilesSummaryBar }))
);
const LazyMediaLightbox = lazy(() =>
  import("./MediaLightbox.js").then((mod) => ({ default: mod.MediaLightbox }))
);
const LazyNotificationCenter = lazy(() =>
  import("./NotificationCenter.js").then((mod) => ({ default: mod.NotificationCenter }))
);
const LazyNotificationToastStack = lazy(() =>
  import("./NotificationToastStack.js").then((mod) => ({ default: mod.NotificationToastStack }))
);
const BrainSidebar = lazy(() =>
  import("./BrainSidebar.js").then((mod) => ({ default: mod.BrainSidebar }))
);
const BrainNoteView = lazy(() =>
  import("./BrainNoteView.js").then((mod) => ({ default: mod.BrainNoteView }))
);

interface DraftImageUpload {
  localId: string;
  filename: string;
  previewUrl: string;
  originalBytes: number;
  optimizedBytes: number;
  wasOptimized: boolean;
  status: "uploading" | "ready" | "error";
  attachment?: MessageAttachmentRecord;
  error?: string;
}

const INITIAL_SSE_RECONNECT_DELAY_MS = 250;
const MAX_SSE_RECONNECT_DELAY_MS = 10_000;
const INITIAL_MESSAGE_PAGE_LIMIT = 60;
const REPO_BREAK_SYNC_MS = 180_000;
const APPROVE_PLAN_PROMPT = "Approved. Please proceed with executing the plan.";
const REASONING_EFFORT_OPTIONS: readonly ReasoningEffort[] = [
  "low",
  "medium",
  "high",
  "xhigh",
  "max"
];

/** Phones and tablets with no mouse or trackpad: Enter there should insert a newline. */
/** A pointer that moves further than this between down and up was a scroll, not a tap. */
const TAP_SLOP_PX = 10;
const WIDE_MODE_KEY = "relay:chatWide";
const SPLIT_VIEW_KEY = "relay:chatSplit";

function readLayoutFlag(key: string): boolean {
  try {
    return window.localStorage?.getItem(key) === "1";
  } catch {
    return false;
  }
}

function writeLayoutFlag(key: string, on: boolean): void {
  try {
    if (on) {
      window.localStorage?.setItem(key, "1");
    } else {
      window.localStorage?.removeItem(key);
    }
  } catch {
    // Layout preference is best effort.
  }
}

function isTouchOnlyDevice(): boolean {
  return (
    typeof window.matchMedia === "function" &&
    window.matchMedia("(pointer: coarse)").matches &&
    !window.matchMedia("(any-pointer: fine)").matches
  );
}

function readSessionDraft(sessionId: string): string {
  try {
    return window.localStorage?.getItem(`relay:draft:${sessionId}`) ?? "";
  } catch {
    return "";
  }
}

function writeSessionDraft(sessionId: string, content: string): void {
  try {
    if (!window.localStorage) {
      return;
    }
    if (content.length > 0) {
      window.localStorage.setItem(`relay:draft:${sessionId}`, content);
    } else {
      window.localStorage.removeItem(`relay:draft:${sessionId}`);
    }
  } catch {
    // Ignore storage quota or privacy-mode errors
  }
}

function formatApprovalReceiptLabel(approval: ApprovalRecord): string {
  if (approval.detail.resolvedScope === "repo") {
    return `Allowed for repo · ${String(approval.detail.host ?? approval.toolName)}`;
  }
  if (approval.decision === "approve_session") {
    return `Approved for session · ${approval.toolName}`;
  }
  if (approval.decision === "deny") {
    const reason = approval.detail.autoDenied ? approval.detail.denyReason : null;
    return typeof reason === "string" && reason
      ? `Blocked · ${approval.toolName} · ${reason}`
      : `Denied · ${approval.toolName}`;
  }
  return `Approved · ${approval.toolName}`;
}

function formatCompactTokens(value: number): string {
  if (value >= 1_000_000) {
    return `${(value / 1_000_000).toFixed(1)}M`;
  }
  if (value >= 1_000) {
    return `${(value / 1_000).toFixed(1)}k`;
  }
  return String(value);
}

function computeContextUsage(snapshot: ContextUsageSnapshot): SessionUsageContext {
  const percent =
    snapshot.size > 0
      ? Math.min(100, Math.round((snapshot.used / snapshot.size) * 1000) / 10)
      : 0;
  return {
    ...snapshot,
    percent
  };
}

function upsertTurnUsage(
  existing: TurnUsageRecord[],
  incoming: TurnUsageRecord
): TurnUsageRecord[] {
  if (existing.some((item) => item.id === incoming.id)) {
    return existing;
  }
  return [...existing, incoming];
}

function upsertMessage(existing: ChatMessage[], incoming: ChatMessage): ChatMessage[] {
  if (existing.some((msg) => msg.id === incoming.id)) {
    return existing;
  }
  return [...existing, incoming];
}

function mergeMessages(existing: ChatMessage[], incoming: ChatMessage[]): ChatMessage[] {
  const byId = new Map<string, ChatMessage>();
  for (const msg of incoming) {
    byId.set(msg.id, msg);
  }
  for (const msg of existing) {
    if (!byId.has(msg.id)) {
      byId.set(msg.id, msg);
    }
  }
  return Array.from(byId.values());
}

function createEmptyTurnActivity(): TurnActivityRecord {
  return {
    toolCalls: [],
    thoughtText: "",
    receipts: []
  };
}

const EMPTY_TURN_ACTIVITY: TurnActivityRecord = createEmptyTurnActivity();

function upsertToolCall(
  existing: readonly TurnToolCallRecord[],
  incoming: TurnToolCallRecord
): TurnToolCallRecord[] {
  const idx = existing.findIndex((item) => item.callId === incoming.callId);
  if (idx === -1) {
    return [...existing, incoming];
  }
  const prev = existing[idx]!;
  const updated = [...existing];
  updated[idx] = {
    ...prev,
    ...incoming,
    detail: incoming.detail ?? prev.detail,
    ...(incoming.kind !== undefined || prev.kind !== undefined
      ? { kind: incoming.kind ?? prev.kind }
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
  return updated;
}

function upsertReceipt(
  existing: readonly TurnApprovalReceipt[],
  incoming: TurnApprovalReceipt
): TurnApprovalReceipt[] {
  const idx = existing.findIndex((item) => item.id === incoming.id);
  if (idx === -1) {
    return [...existing, incoming];
  }
  const updated = [...existing];
  updated[idx] = incoming;
  return updated;
}

function upsertBackgroundTask(
  existing: readonly BackgroundTaskRecord[] | undefined,
  incoming: BackgroundTaskRecord
): BackgroundTaskRecord[] {
  const list = existing ?? [];
  const idx = list.findIndex((item) => item.id === incoming.id);
  if (idx === -1) {
    return [...list, incoming];
  }
  const updated = [...list];
  updated[idx] = incoming;
  return updated;
}

function upsertPendingApproval(
  existing: ApprovalRecord[],
  incoming: ApprovalRecord
): ApprovalRecord[] {
  if (incoming.status !== "pending") {
    return existing.filter((item) => item.id !== incoming.id);
  }
  if (existing.some((item) => item.id === incoming.id)) {
    return existing;
  }
  return [...existing, incoming];
}

function upsertPendingQuestion(
  existing: QuestionRecord[],
  incoming: QuestionRecord
): QuestionRecord[] {
  if (incoming.status !== "pending") {
    return existing.filter((item) => item.id !== incoming.id);
  }
  if (existing.some((item) => item.id === incoming.id)) {
    return existing;
  }
  return [...existing, incoming];
}

function waitWithAbortAndWake(
  ms: number,
  signal: AbortSignal,
  registerWake: (wake: (() => void) | null) => void
): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      registerWake(null);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    registerWake(finish);
    signal.addEventListener("abort", finish, { once: true });
  });
}

/** "Claude · sonnet", "Antigravity" (short agent name plus model, when set). */
function formatAgentBadge(displayName: string, model: string | null): string {
  const short = displayName.replace(/\s*\(.*\)\s*$/, "").replace(/\s+(CLI|Code)$/i, "").trim() || displayName;
  return model ? `${short} · ${model}` : short;
}

export interface SessionStreamIndicator {
  status: "idle" | "live" | "reconnecting";
  afterEventId: number | null;
}

export interface ChatWorkspaceProps {
  onStreamStatusChange?: (indicator: SessionStreamIndicator) => void;
  /** Called when read mode starts or ends so the app shell can hide its own chrome. */
  onReadModeChange?: (readMode: boolean) => void;
  /** Read mode toolbars: pinned in the layout, or auto-hidden and revealed from the top edge. */
  toolbarPinned?: boolean;
  onToggleToolbarPinned?: () => void;
  chromeAutoHide?: boolean;
  chromeRevealed?: boolean;
  /** Height of the revealed app header, so the chat header slides in beneath it. */
  chromeOffset?: number;
  onHideChrome?: () => void;
}

export function ChatWorkspace({
  onStreamStatusChange,
  onReadModeChange,
  toolbarPinned = false,
  onToggleToolbarPinned,
  chromeAutoHide = false,
  chromeRevealed = false,
  chromeOffset = 0,
  onHideChrome
}: ChatWorkspaceProps = {}) {
  const [repos, setRepos] = useState<RepoSummary[]>([]);
  const [providers, setProviders] = useState<ProviderSummary[]>([]);
  const [selectedProviderId, setSelectedProviderId] = useState<string>(DEFAULT_PROVIDER_ID);
  const [capabilitiesByProvider, setCapabilitiesByProvider] = useState<
    Record<string, ProviderCapabilitiesResponse>
  >({});
  const [sessionConfigOptionsById, setSessionConfigOptionsById] = useState<
    Record<string, AcpConfigOption[]>
  >({});
  const [agyOrchestrator, setAgyOrchestrator] = useState<OrchestratorSettings | null>(null);
  const [orchestratorPopoverOpen, setOrchestratorPopoverOpen] = useState(false);
  const [orchestratorDraft, setOrchestratorDraft] = useState<OrchestratorSettings>({});
  const [isSavingOrchestrator, setIsSavingOrchestrator] = useState(false);
  const [orchestratorError, setOrchestratorError] = useState<string | null>(null);
  const [orchestratorNotice, setOrchestratorNotice] = useState<string | null>(null);
  const [skills, setSkills] = useState<SkillRecord[]>([]);
  const [selectedRepo, setSelectedRepo] = useState<string>("");
  const [draftMode, setDraftMode] = useState<SessionMode>("execute");
  const [draftModel, setDraftModel] = useState<string>("");
  const [draftEffort, setDraftEffort] = useState<ReasoningEffort | "">("");
  const [draftAttachments, setDraftAttachments] = useState<AttachedResource[]>([]);
  const [newSessionOpen, setNewSessionOpen] = useState<boolean>(false);
  const [addRepoOpen, setAddRepoOpen] = useState<boolean>(false);
  const [activeRailTab, setActiveRailTab] = useState<ActivityRailTab>("sessions");
  const [sessionSearch, setSessionSearch] = useState<string>("");
  const [slashMenuOpen, setSlashMenuOpen] = useState<boolean>(false);

  const [sessions, setSessions] = useState<SessionRecord[]>([]);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  // Sessions that exist on the server but never received a prompt ("new chat"). They stay out of
  // the session list (Antigravity-style) and are discarded as soon as the user leaves them.
  const [blankSessionIds, setBlankSessionIds] = useState<ReadonlySet<string>>(() => new Set());
  // Session panel filter: manual sessions by default; auto sessions are created by the task runner.
  const [sessionOriginFilter, setSessionOriginFilter] = useState<"manual" | "auto" | "all">("manual");
  const [turnLiveness, setTurnLiveness] = useState<TurnLivenessState | null>(null);
  const [isExtendingTurn, setIsExtendingTurn] = useState(false);
  // Assistant replies whose detected question form was answered or dismissed.
  const [dismissedQuestionMessageIds, setDismissedQuestionMessageIds] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const [sessionTitleInput, setSessionTitleInput] = useState<string>("");
  const [workspaceScopeOpen, setWorkspaceScopeOpen] = useState<boolean>(false);
  const [workspacePickerOpen, setWorkspacePickerOpen] = useState<boolean>(false);
  const [documentLibraryOpen, setDocumentLibraryOpen] = useState<boolean>(false);
  const [documentLibraryInitialFilter, setDocumentLibraryInitialFilter] = useState<
    "all" | "notes" | "brain" | "tasks" | "archived" | undefined
  >(undefined);
  const [artifactsOpen, setArtifactsOpen] = useState<boolean>(false);
  const [mainView, setMainView] = useState<"chat" | "editor" | "brain">("chat");
  const [selectedBrainNoteId, setSelectedBrainNoteId] = useState<string | null>(null);
  const [brainCaptureDraft, setBrainCaptureDraft] = useState<BrainCaptureDraft | null>(null);
  const [brainRefreshToken, setBrainRefreshToken] = useState<number>(0);
  const [draftAutoBrief, setDraftAutoBrief] = useState<boolean>(false);
  const [editorTarget, setEditorTarget] = useState<WorkspaceEditorTarget | null>(null);
  const [terminalOpen, setTerminalOpen] = useState<boolean>(false);
  const [activeEditorFileKey, setActiveEditorFileKey] = useState<string | null>(null);
  const [activeDiffPath, setActiveDiffPath] = useState<string | null>(null);
  const [explorerToast, setExplorerToast] = useState<string | null>(null);
  const [sessionArtifactCount, setSessionArtifactCount] = useState<number>(0);
  /** Plan 34: the session's downloadable files, shown under the reply that made them. */
  const [sessionOutputFiles, setSessionOutputFiles] = useState<ArtifactRecord[]>([]);
  const outputFilesByMessageId = useMemo(() => {
    const grouped = new Map<string, ArtifactRecord[]>();
    for (const file of sessionOutputFiles) {
      if (!file.messageId) {
        continue;
      }
      const list = grouped.get(file.messageId) ?? [];
      list.push(file);
      grouped.set(file.messageId, list);
    }
    for (const list of grouped.values()) {
      list.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    }
    return grouped;
  }, [sessionOutputFiles]);
  const [pendingJumpMessageId, setPendingJumpMessageId] = useState<string | null>(null);
  const [providerInspectorOpen, setProviderInspectorOpen] = useState<boolean>(false);
  const [providerInspectorTab, setProviderInspectorTab] = useState<ProviderInspectorTab>("overview");
  const [wideMode, setWideMode] = useState<boolean>(() => readLayoutFlag(WIDE_MODE_KEY));
  const [splitView, setSplitView] = useState<boolean>(
    () => readLayoutFlag(WIDE_MODE_KEY) && readLayoutFlag(SPLIT_VIEW_KEY)
  );
  const splitScrollRef = useRef<HTMLDivElement | null>(null);
  const toggleWideMode = () => {
    const next = !wideMode;
    setWideMode(next);
    writeLayoutFlag(WIDE_MODE_KEY, next);
    if (next) {
      setSidebarOpen(false);
    }
    if (!next && splitView) {
      setSplitView(false);
      writeLayoutFlag(SPLIT_VIEW_KEY, false);
    }
  };
  const toggleSplitView = () => {
    const next = !splitView;
    setSplitView(next);
    writeLayoutFlag(SPLIT_VIEW_KEY, next);
  };
  const [sidebarOpen, setSidebarOpen] = useState<boolean>(() =>
    typeof window === "undefined" ? true : window.innerWidth >= 1024
  );
  const [copiedMessageId, setCopiedMessageId] = useState<string | null>(null);
  const [gitRefreshToken, setGitRefreshToken] = useState<number>(0);
  const [repoSyncStatus, setRepoSyncStatus] = useState<GitRepoStatusResponse | null>(null);
  // Paths this session edited. Sessions on one repo share a working tree, so the review bar
  // only lists these; null until loaded (the bar stays hidden rather than show others' edits).
  const [sessionEditedPaths, setSessionEditedPaths] = useState<string[] | null>(null);
  const [isSyncingRepo, setIsSyncingRepo] = useState<boolean>(false);
  const [syncNotice, setSyncNotice] = useState<string | null>(null);
  const [isUpdatingSession, setIsUpdatingSession] = useState<boolean>(false);
  const [mobileHeaderControlsOpen, setMobileHeaderControlsOpen] = useState<boolean>(false);
  const [mobileComposerOptionsOpen, setMobileComposerOptionsOpen] = useState<boolean>(false);
  const [dismissedChangedFilesBySession, setDismissedChangedFilesBySession] = useState<
    Record<string, string>
  >({});

  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [hasMoreMessages, setHasMoreMessages] = useState<boolean>(false);
  const [isLoadingEarlier, setIsLoadingEarlier] = useState<boolean>(false);
  const [turnActivitiesByMessageId, setTurnActivitiesByMessageId] = useState<
    Record<string, TurnActivityRecord>
  >({});
  const [liveActivity, setLiveActivity] = useState<TurnActivityRecord>(EMPTY_TURN_ACTIVITY);
  const [streamingText, setStreamingText] = useState<string>("");
  const [pendingApprovals, setPendingApprovals] = useState<ApprovalRecord[]>([]);
  const [pendingQuestions, setPendingQuestions] = useState<QuestionRecord[]>([]);
  const [contextUsage, setContextUsage] = useState<SessionUsageContext | null>(null);
  const [turnUsages, setTurnUsages] = useState<TurnUsageRecord[]>([]);
  const [resolvingPromptIds, setResolvingPromptIds] = useState<Record<string, boolean>>({});

  const [promptInput, setPromptInput] = useState<string>("");
  const [activeSlashIndex, setActiveSlashIndex] = useState<number>(0);
  const [promptCaret, setPromptCaret] = useState<number>(0);
  const [dismissedSlashStart, setDismissedSlashStart] = useState<number | null>(null);
  const [streamStatus, setStreamStatus] = useState<"idle" | "live" | "reconnecting">("idle");
  const [reconnectingAfterId, setReconnectingAfterId] = useState<number | null>(null);
  const onStreamStatusChangeRef = useRef(onStreamStatusChange);
  onStreamStatusChangeRef.current = onStreamStatusChange;

  useEffect(() => {
    onStreamStatusChange?.({ status: streamStatus, afterEventId: reconnectingAfterId });
  }, [onStreamStatusChange, reconnectingAfterId, streamStatus]);

  useEffect(() => {
    return () => {
      onStreamStatusChangeRef.current?.({ status: "idle", afterEventId: null });
    };
  }, []);
  const [workspaceError, setWorkspaceError] = useState<string | null>(null);
  const [turnError, setTurnError] = useState<string | null>(null);
  /** Relay update in progress: a paused turn or a message waiting for the restart (plan 20). */
  const [relayNotice, setRelayNotice] = useState<string | null>(null);
  const [isCreatingSession, setIsCreatingSession] = useState<boolean>(false);
  const [isSending, setIsSending] = useState<boolean>(false);
  const [queuedMessages, setQueuedMessages] = useState<QueuedMessage[]>([]);
  const [queueBusyId, setQueueBusyId] = useState<string | null>(null);
  const [isCancelling, setIsCancelling] = useState<boolean>(false);
  const [isRetryingOrReverting, setIsRetryingOrReverting] = useState<boolean>(false);
  const [notifications, setNotifications] = useState<NotificationRecord[]>([]);
  const [notificationUnreadCount, setNotificationUnreadCount] = useState<number>(0);
  const [pendingApprovalCount, setPendingApprovalCount] = useState<number>(0);
  const [notificationsOpen, setNotificationsOpen] = useState<boolean>(false);
  const [notificationToasts, setNotificationToasts] = useState<NotificationRecord[]>([]);
  const [resolvingNotificationIds, setResolvingNotificationIds] = useState<Record<string, boolean>>({});
  const [browserAlertsEnabled, setBrowserAlertsEnabled] = useState<boolean>(() => {
    try {
      return (
        typeof Notification !== "undefined" &&
        Notification.permission === "granted" &&
        window.localStorage?.getItem("relay:browserAlerts") === "1"
      );
    } catch {
      return false;
    }
  });

  const lastEventIdRef = useRef<number>(0);
  const activeSessionIdRef = useRef<string | null>(null);
  const isSendingRef = useRef<boolean>(false);
  const promptInputRef = useRef<string>(promptInput);
  const mainViewRef = useRef<"chat" | "editor" | "brain">(mainView);
  const browserAlertsEnabledRef = useRef<boolean>(browserAlertsEnabled);
  const notificationsRef = useRef<NotificationRecord[]>(notifications);
  const notificationBellRef = useRef<HTMLButtonElement | null>(null);
  const toastTimersRef = useRef<Map<string, number>>(new Map());
  const lastHiddenAtRef = useRef<number | null>(null);
  const promptEditorRef = useRef<PromptInputHandle | null>(null);
  const [promptExpanded, setPromptExpanded] = useState<boolean>(false);
  const expandedTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const handleCancelTurnRef = useRef<() => Promise<void> | void>(() => {});
  const liveActivityRef = useRef<TurnActivityRecord>(EMPTY_TURN_ACTIVITY);
  activeSessionIdRef.current = activeSessionId;
  const sessionsRef = useRef<SessionRecord[]>(sessions);
  sessionsRef.current = sessions;
  const blankSessionIdsRef = useRef<ReadonlySet<string>>(blankSessionIds);
  blankSessionIdsRef.current = blankSessionIds;
  isSendingRef.current = isSending;
  promptInputRef.current = promptInput;
  mainViewRef.current = mainView;
  browserAlertsEnabledRef.current = browserAlertsEnabled;
  notificationsRef.current = notifications;

  const {
    scrollContainerRef,
    contentRef,
    showJumpToLatest,
    handleScroll,
    jumpToLatest,
    pinToBottom
  } = useAutoFollowScroll(activeSessionId);
  // Open the reference pane one screen above where the main pane is (same relative position),
  // rather than at the very top: it shows earlier messages straight away, and a first drag
  // has room to scroll either way instead of bouncing the page.
  useLayoutEffect(() => {
    if (!splitView) {
      return;
    }
    const split = splitScrollRef.current;
    const primary = scrollContainerRef.current;
    if (!split || !primary) {
      return;
    }
    const primaryRange = primary.scrollHeight - primary.clientHeight;
    const splitRange = split.scrollHeight - split.clientHeight;
    if (primaryRange > 0 && splitRange > 0) {
      const matched = (primary.scrollTop / primaryRange) * splitRange;
      split.scrollTop = Math.round(Math.max(0, matched - split.clientHeight));
    }
    // Only when the pane opens; afterwards the two panes scroll independently.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [splitView]);

  const updateLiveActivity = useCallback(
    (updater: (prev: TurnActivityRecord) => TurnActivityRecord) => {
      const next = updater(liveActivityRef.current);
      liveActivityRef.current = next;
      setLiveActivity(next);
    },
    []
  );

  const resetLiveActivity = useCallback(() => {
    const empty = createEmptyTurnActivity();
    liveActivityRef.current = empty;
    setLiveActivity(empty);
  }, []);

  const refreshSkills = useCallback(async (signal?: AbortSignal) => {
    try {
      const skillList = await fetchSkills(signal);
      if (!signal?.aborted) {
        setSkills(skillList);
      }
    } catch {
      // Ignore transient skills fetch failure
    }
  }, []);

  const syncRepository = useCallback(
    async (
      repoName: string,
      options: { force?: boolean; allowAutoPull?: boolean; showErrors?: boolean } = {}
    ) => {
      if (!repoName) {
        return;
      }
      setIsSyncingRepo(true);
      if (options.showErrors) {
        setSyncNotice(null);
      }
      try {
        const fetchRes = await fetchRepoRemote(repoName, { force: Boolean(options.force) });
        let nextStatus = fetchRes.status;
        if (
          options.allowAutoPull !== false &&
          !isSendingRef.current &&
          nextStatus.clean &&
          nextStatus.behind > 0 &&
          nextStatus.upstream
        ) {
          try {
            const pullRes = await pullRepoFastForward(repoName);
            nextStatus = pullRes.status;
            if (pullRes.updated) {
              setGitRefreshToken((prev) => prev + 1);
            }
            if (options.showErrors) {
              setSyncNotice(pullRes.updated ? "Pulled latest commits." : "Repository is up to date.");
            }
          } catch (pullErr) {
            if (options.showErrors) {
              setSyncNotice(
                pullErr instanceof Error ? pullErr.message : "Auto-pull skipped due to conflict."
              );
            }
          }
        } else if (options.showErrors) {
          if (nextStatus.behind > 0 && !nextStatus.clean) {
            setSyncNotice(`Dirty tree — fetched only (↓${nextStatus.behind} behind).`);
          } else if (nextStatus.behind > 0 && nextStatus.ahead > 0) {
            setSyncNotice(`Diverged (↑${nextStatus.ahead} ↓${nextStatus.behind}).`);
          } else if (nextStatus.behind > 0) {
            setSyncNotice(`↓${nextStatus.behind} behind upstream.`);
          } else {
            setSyncNotice("Up to date.");
          }
        }
        setRepoSyncStatus(nextStatus);
      } catch (err) {
        if (options.showErrors) {
          setSyncNotice(err instanceof Error ? err.message : "Sync failed");
        }
      } finally {
        setIsSyncingRepo(false);
      }
    },
    []
  );

  const markSessionBlank = useCallback((sessionId: string, blank: boolean) => {
    setBlankSessionIds((prev) => {
      if (prev.has(sessionId) === blank) {
        return prev;
      }
      const next = new Set(prev);
      if (blank) {
        next.add(sessionId);
      } else {
        next.delete(sessionId);
      }
      return next;
    });
  }, []);

  /** Drop a blank session the user is leaving: server-side delete plus local list cleanup. */
  const discardBlankSession = useCallback(
    (sessionId: string) => {
      if (!blankSessionIdsRef.current.has(sessionId)) {
        return;
      }
      markSessionBlank(sessionId, false);
      setSessions((prev) => prev.filter((item) => item.id !== sessionId));
      void discardSessionIfEmpty(sessionId).catch(() => {
        // Server startup housekeeping removes any blank session this misses.
      });
    },
    [markSessionBlank]
  );

  const selectSession = useCallback((nextId: string | null) => {
    const previousId = activeSessionIdRef.current;
    if (previousId && previousId !== nextId) {
      discardBlankSession(previousId);
    }
    setActiveSessionId(nextId);
    setWorkspaceScopeOpen(false);
    setWorkspacePickerOpen(false);
    setSlashMenuOpen(false);
    setMainView("chat");
    setEditorTarget(null);
    setTerminalOpen(false);
    if (typeof window !== "undefined" && window.innerWidth < 1024) {
      setSidebarOpen(false);
    }
    void getCursorStore().setActiveSessionId(nextId);
  }, [discardBlankSession]);
  // Closing or reloading the tab on a blank chat discards it too (keepalive survives unload).
  useEffect(() => {
    const handlePageHide = () => {
      const currentId = activeSessionIdRef.current;
      if (currentId && blankSessionIdsRef.current.has(currentId)) {
        void discardSessionIfEmpty(currentId, { keepalive: true }).catch(() => {});
      }
    };
    window.addEventListener("pagehide", handlePageHide);
    return () => window.removeEventListener("pagehide", handlePageHide);
  }, []);

  // Auto sessions appear and change state without a browser prompt: refresh the list while shown.
  useEffect(() => {
    if (sessionOriginFilter === "manual") {
      return;
    }
    const timer = window.setInterval(() => {
      void fetchSessions()
        .then((list) =>
          setSessions((prev) => {
            const byId = new Map(list.map((item) => [item.id, item]));
            const kept = prev.filter((item) => !byId.has(item.id));
            return [...list, ...kept.filter((item) => blankSessionIdsRef.current.has(item.id))];
          })
        )
        .catch(() => {});
    }, 15_000);
    return () => window.clearInterval(timer);
  }, [sessionOriginFilter]);

  // OS push: tell the relay while this device has the app on screen (so it skips pushing here),
  // and open the session a tapped notification points at.
  useEffect(() => {
    const report = () => void reportPresence(document.visibilityState === "visible");
    report();
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") {
        report();
      }
    }, 15_000);
    document.addEventListener("visibilitychange", report);
    window.addEventListener("pagehide", report);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", report);
      window.removeEventListener("pagehide", report);
    };
  }, []);

  const openDeepLink = useCallback((url: string) => {
    const link = parseDeepLink(url);
    if (!link) {
      return;
    }
    selectSessionRef.current(link.sessionId);
    setNotificationsOpen(false);
    if (link.notificationId) {
      void markNotificationRead(link.notificationId).catch(() => {});
    }
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    if (window.location.search.includes("session=")) {
      openDeepLink(window.location.href);
      // Drop the query so a reload doesn't jump back to this session.
      window.history.replaceState(null, "", window.location.pathname);
    }
    if (typeof navigator === "undefined" || !navigator.serviceWorker) {
      return;
    }
    const handleMessage = (event: MessageEvent) => {
      const data = event.data as { type?: string; url?: string } | null;
      if (data?.type === "relay-open" && typeof data.url === "string") {
        openDeepLink(data.url);
      }
    };
    navigator.serviceWorker.addEventListener("message", handleMessage);
    return () => navigator.serviceWorker.removeEventListener("message", handleMessage);
  }, [openDeepLink]);

  const handleRenameSession = useCallback(async (sessionId: string, title: string) => {
    const updated = await updateSession(sessionId, { title });
    setSessions((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
  }, []);

  const handleToggleSessionPin = useCallback(async (session: SessionRecord) => {
    const updated = await updateSession(session.id, { pinned: !session.pinnedAt });
    setSessions((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
  }, []);

  const handleDeleteSession = useCallback(async (sessionId: string) => {
    await deleteSession(sessionId);
    writeSessionDraft(sessionId, "");
    if (activeSessionIdRef.current === sessionId) {
      const nextId =
        sessionsRef.current.find(
          (item) => item.id !== sessionId && !blankSessionIdsRef.current.has(item.id)
        )?.id ?? null;
      selectSessionRef.current(nextId);
    }
    setSessions((prev) => prev.filter((item) => item.id !== sessionId));
  }, []);

  const selectSessionRef = useRef(selectSession);
  selectSessionRef.current = selectSession;

  const refreshNotificationSummary = useCallback(async (signal?: AbortSignal) => {
    try {
      const summary = await fetchNotifications(50, signal);
      if (!summary || !Array.isArray(summary.notifications)) {
        return;
      }
      setNotifications(summary.notifications);
      setNotificationUnreadCount(
        typeof summary.unreadCount === "number" ? summary.unreadCount : 0
      );
      setPendingApprovalCount(
        typeof summary.pendingApprovalCount === "number" ? summary.pendingApprovalCount : 0
      );
    } catch {
      // Notifications API is optional during partial mocks or reconnect backoff.
    }
  }, []);

  const handleDismissNotificationToast = useCallback((notificationId: string) => {
    const existingTimer = toastTimersRef.current.get(notificationId);
    if (existingTimer !== undefined) {
      window.clearTimeout(existingTimer);
      toastTimersRef.current.delete(notificationId);
    }
    setNotificationToasts((prev) => prev.filter((item) => item.id !== notificationId));
  }, []);

  const handleMarkNotificationRead = useCallback(async (notificationId: string) => {
    const wasUnread = notificationsRef.current.some(
      (item) => item.id === notificationId && item.status === "unread"
    );
    try {
      const updated = await markNotificationRead(notificationId);
      setNotifications((prev) =>
        prev.map((item) => (item.id === updated.id ? updated : item))
      );
      if (wasUnread) {
        setNotificationUnreadCount((prev) => Math.max(0, prev - 1));
      }
    } catch {
      // Ignore transient mark-read failures.
    }
  }, []);

  const handleMarkAllNotificationsRead = useCallback(async () => {
    try {
      await markAllNotificationsRead();
      const nowIso = new Date().toISOString();
      setNotifications((prev) =>
        prev.map((item) =>
          item.status === "unread" ? { ...item, status: "read", readAt: item.readAt ?? nowIso } : item
        )
      );
      setNotificationUnreadCount(0);
    } catch {
      // Ignore transient mark-all failures.
    }
  }, []);

  const handleDismissNotification = useCallback(
    async (notificationId: string) => {
      try {
        await dismissNotification(notificationId);
        setNotifications((prev) => prev.filter((item) => item.id !== notificationId));
        handleDismissNotificationToast(notificationId);
        await refreshNotificationSummary();
      } catch {
        // Pending approval conflict or missing item keeps list intact.
      }
    },
    [handleDismissNotificationToast, refreshNotificationSummary]
  );

  const handleClearResolvedNotifications = useCallback(async () => {
    try {
      await clearResolvedNotifications();
      await refreshNotificationSummary();
    } catch {
      // Ignore transient clear failures.
    }
  }, [refreshNotificationSummary]);

  const handleResolveNotificationApproval = useCallback(
    async (targetSessionId: string, approvalId: string, decision: ApprovalDecision) => {
      setResolvingNotificationIds((prev) => ({ ...prev, [approvalId]: true }));
      try {
        const updatedApproval = await resolveSessionApproval(targetSessionId, approvalId, decision);
        const nowIso = updatedApproval.resolvedAt ?? new Date().toISOString();
        setNotifications((prev) =>
          prev.map((item) =>
            item.approval?.id === updatedApproval.id
              ? {
                  ...item,
                  status: "read",
                  readAt: item.readAt ?? nowIso,
                  resolvedAt: nowIso,
                  approval: updatedApproval
                }
              : item
          )
        );
        setNotificationToasts((prev) =>
          prev.filter((item) => item.approval?.id !== updatedApproval.id)
        );
        if (targetSessionId === activeSessionIdRef.current) {
          setPendingApprovals((prev) => prev.filter((item) => item.id !== updatedApproval.id));
          const label = formatApprovalReceiptLabel(updatedApproval);
          updateLiveActivity((prev) => ({
            ...prev,
            receipts: upsertReceipt(prev.receipts, {
              id: updatedApproval.id,
              kind: "approval",
              label,
              ...(updatedApproval.decision ? { decision: updatedApproval.decision } : {})
            })
          }));
        }
        await refreshNotificationSummary();
      } catch (error) {
        if (targetSessionId === activeSessionIdRef.current) {
          setTurnError(error instanceof Error ? error.message : "Failed to resolve approval");
        }
      } finally {
        setResolvingNotificationIds((prev) => ({ ...prev, [approvalId]: false }));
      }
    },
    [refreshNotificationSummary, updateLiveActivity]
  );

  const handleToggleBrowserAlerts = useCallback(async () => {
    if (typeof Notification === "undefined") {
      return;
    }
    if (browserAlertsEnabledRef.current) {
      setBrowserAlertsEnabled(false);
      try {
        window.localStorage?.setItem("relay:browserAlerts", "0");
      } catch {
        // Ignore storage restrictions.
      }
      return;
    }
    let permission = Notification.permission;
    if (permission === "default" && typeof Notification.requestPermission === "function") {
      permission = await Notification.requestPermission();
    }
    const enabled = permission === "granted";
    setBrowserAlertsEnabled(enabled);
    try {
      window.localStorage?.setItem("relay:browserAlerts", enabled ? "1" : "0");
    } catch {
      // Ignore storage restrictions.
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    let reconnectAttempt = 0;

    void refreshNotificationSummary(controller.signal);

    void (async () => {
      let unsupported = false;
      while (!controller.signal.aborted && !unsupported) {
        await subscribeToNotifications({
          signal: controller.signal,
          onUnsupported: () => {
            unsupported = true;
          },
          onEvent: (event) => {
            reconnectAttempt = 0;
            if (event.type === "notifications_bulk_updated") {
              setNotificationUnreadCount(event.unreadCount);
              setPendingApprovalCount(event.pendingApprovalCount);
              void refreshNotificationSummary(controller.signal);
              return;
            }
            const record = event.notification;
            setNotifications((prev) => [record, ...prev.filter((n) => n.id !== record.id)]);
            setNotificationUnreadCount(event.unreadCount);
            setPendingApprovalCount(event.pendingApprovalCount);

            if (event.type === "notification_updated") {
              setNotificationToasts((prev) => {
                if (record.kind === "approval_required" && record.approval?.status !== "pending") {
                  return prev.filter((item) => item.id !== record.id);
                }
                return prev.map((item) => (item.id === record.id ? record : item));
              });
              if (
                record.sessionId === activeSessionIdRef.current &&
                record.approval &&
                record.approval.status !== "pending"
              ) {
                const resolvedApprovalId = record.approval.id;
                setPendingApprovals((prev) =>
                  prev.filter((item) => item.id !== resolvedApprovalId)
                );
              }
              return;
            }

            if (
              record.sessionId !== activeSessionIdRef.current ||
              mainViewRef.current !== "chat"
            ) {
              setNotificationToasts((prev) =>
                [record, ...prev.filter((item) => item.id !== record.id)].slice(0, 2)
              );
              if (record.kind === "turn_done" || record.kind === "turn_error") {
                const existingTimer = toastTimersRef.current.get(record.id);
                if (existingTimer !== undefined) {
                  window.clearTimeout(existingTimer);
                }
                const timerId = window.setTimeout(() => {
                  toastTimersRef.current.delete(record.id);
                  setNotificationToasts((prev) => prev.filter((item) => item.id !== record.id));
                }, 6_000);
                toastTimersRef.current.set(record.id, timerId);
              }
            }

            if (
              browserAlertsEnabledRef.current &&
              // With OS push on, the service worker shows the notification instead.
              !getStoredSubscriptionId() &&
              typeof Notification !== "undefined" &&
              Notification.permission === "granted" &&
              typeof document !== "undefined" &&
              document.hidden
            ) {
              try {
                const nativeNotice = new Notification(record.title, {
                  body: `${record.sessionTitle}: ${record.body}`
                });
                nativeNotice.onclick = () => {
                  window.focus();
                  selectSessionRef.current(record.sessionId);
                  void handleMarkNotificationRead(record.id);
                };
              } catch {
                // Ignore Notification constructor errors in restricted browsers.
              }
            }
          }
        });

        if (controller.signal.aborted || unsupported) {
          break;
        }
        const delayMs = Math.min(
          INITIAL_SSE_RECONNECT_DELAY_MS * 2 ** reconnectAttempt,
          MAX_SSE_RECONNECT_DELAY_MS
        );
        reconnectAttempt = Math.min(reconnectAttempt + 1, 10);
        await waitWithAbortAndWake(delayMs, controller.signal, () => {});
      }
    })();

    const timersMap = toastTimersRef.current;
    return () => {
      controller.abort();
      for (const timerId of timersMap.values()) {
        window.clearTimeout(timerId);
      }
      timersMap.clear();
    };
  }, [handleMarkNotificationRead, refreshNotificationSummary]);

  useEffect(() => {
    const timerId = window.setInterval(() => {
      setNowMs(Date.now());
    }, 60_000);
    return () => window.clearInterval(timerId);
  }, []);

  useEffect(() => {
    if (!sidebarOpen) {
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key === "Escape" &&
        typeof window !== "undefined" &&
        window.innerWidth < 1024 &&
        !document.querySelector('[role="dialog"]')
      ) {
        setSidebarOpen(false);
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [sidebarOpen]);

  const loadWorkspaceLists = useCallback(async (signal?: AbortSignal) => {
    try {
      const cursorStore = getCursorStore();
      const [repoList, sessionList, skillList, providerList, savedActiveId] = await Promise.all([
        fetchRepos(signal),
        fetchSessions(signal),
        fetchSkills(signal).catch(() => []),
        fetchProviders(signal).catch(() => null),
        cursorStore.getActiveSessionId()
      ]);
      if (signal?.aborted) {
        return;
      }
      setRepos(repoList);
      setSessions(sessionList);
      setSkills(skillList);
      if (providerList) {
        setProviders(providerList.providers);
        setSelectedProviderId((current) => {
          if (current && providerList.providers.some((p) => p.id === current)) {
            return current;
          }
          return providerList.defaultProviderId || DEFAULT_PROVIDER_ID;
        });
      }
      setSelectedRepo((current) => {
        if (current && repoList.some((r) => r.name === current)) {
          return current;
        }
        return repoList[0]?.name ?? "";
      });
      if (
        savedActiveId &&
        activeSessionIdRef.current === null &&
        sessionList.some((s) => s.id === savedActiveId)
      ) {
        setActiveSessionId(savedActiveId);
      }
    } catch (error) {
      if (signal?.aborted || (error instanceof DOMException && error.name === "AbortError")) {
        return;
      }
      setWorkspaceError(error instanceof Error ? error.message : "Failed to load workspace");
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void loadWorkspaceLists(controller.signal);
    return () => {
      controller.abort();
    };
  }, [loadWorkspaceLists]);

  useEffect(() => {
    if (!activeSessionId) {
      setQueuedMessages([]);
      setMessages([]);
      setHasMoreMessages(false);
      setIsLoadingEarlier(false);
      setTurnActivitiesByMessageId({});
      resetLiveActivity();
      setStreamingText("");
      setPendingApprovals([]);
      setPendingQuestions([]);
      setContextUsage(null);
      setTurnUsages([]);
      setTurnError(null);
      setRelayNotice(null);
      setStreamStatus("idle");
      setReconnectingAfterId(null);
      setPromptInput("");
      setIsSending(false);
      setIsCancelling(false);
      setIsRetryingOrReverting(false);
      lastEventIdRef.current = 0;
      return;
    }

    const sessionId = activeSessionId;
    const cursorStore = getCursorStore();
    const controller = new AbortController();
    const seenEventIds = new Set<number>();
    setTurnLiveness(null);
    const resolvedApprovalIds = new Set<string>();
    const resolvedQuestionIds = new Set<string>();

    let detailLatestEventId = 0;
    let detailCompletedAssistantTurn = false;
    let highestAppliedLiveEventId = 0;
    let liveTurnOpen = false;
    // Live events wait until the session has loaded: the snapshot already contains every event
    // up to its latestEventId (including a running turn's text and activity), so only newer
    // events apply. Otherwise a slow load loses the snapshot or repeats text (plan 24).
    let detailSettled = false;
    const heldEvents: SessionEvent[] = [];
    let attemptController: AbortController | null = null;
    let wakeBackoff: (() => void) | null = null;
    let wakeRequested = false;
    let pendingAssistantDelta = "";
    let pendingThoughtDelta = "";
    let deltaFrameId: number | null = null;

    const cancelDeltaFrame = () => {
      if (
        deltaFrameId !== null &&
        typeof window !== "undefined" &&
        typeof window.cancelAnimationFrame === "function"
      ) {
        window.cancelAnimationFrame(deltaFrameId);
        deltaFrameId = null;
      }
    };

    const flushPendingDeltas = () => {
      cancelDeltaFrame();
      if (pendingThoughtDelta) {
        const thoughtChunk = pendingThoughtDelta;
        pendingThoughtDelta = "";
        updateLiveActivity((prev) => ({
          ...prev,
          thoughtText: prev.thoughtText + thoughtChunk
        }));
      }
      if (pendingAssistantDelta) {
        const textChunk = pendingAssistantDelta;
        pendingAssistantDelta = "";
        setStreamingText((prev) => prev + textChunk);
      }
    };

    const scheduleDeltaFlush = () => {
      if (deltaFrameId !== null) {
        return;
      }
      if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
        deltaFrameId = window.requestAnimationFrame(() => {
          deltaFrameId = null;
          flushPendingDeltas();
        });
      } else {
        flushPendingDeltas();
      }
    };

    lastEventIdRef.current = 0;
    setQueuedMessages([]);
    setMessages([]);
    setHasMoreMessages(false);
    setIsLoadingEarlier(false);
    setSessionArtifactCount(0);
    setSessionOutputFiles([]);
    setTurnActivitiesByMessageId({});
    resetLiveActivity();
    setPendingApprovals([]);
    setPendingQuestions([]);
    setContextUsage(null);
    setTurnUsages([]);
    setResolvingPromptIds({});
    setTurnError(null);
    setRelayNotice(null);
    setStreamStatus("idle");
    setReconnectingAfterId(null);
    setPromptInput(readSessionDraft(sessionId));
    setStreamingText("");
    setIsSending(false);
    setIsCancelling(false);

    const recordCursor = (eventId: number) => {
      lastEventIdRef.current = Math.max(lastEventIdRef.current, eventId);
      void cursorStore.setLastEventId(sessionId, eventId);
    };

    const ensureLiveTurnActive = () => {
      if (liveTurnOpen) {
        return;
      }
      liveTurnOpen = true;
      markSessionBlank(sessionId, false);
      setTurnError(null);
      setIsSending(true);
    };

    /** Move the live turn's tool calls and thinking onto its saved reply, then clear them. */
    const keepLiveActivityFor = (messageId: string) => {
      flushPendingDeltas();
      const snapshot = liveActivityRef.current;
      if (
        snapshot.toolCalls.length > 0 ||
        snapshot.thoughtText.length > 0 ||
        snapshot.receipts.length > 0 ||
        Boolean(snapshot.backgroundTasks && snapshot.backgroundTasks.length > 0) ||
        Boolean(snapshot.planSteps && snapshot.planSteps.length > 0) ||
        Boolean(snapshot.focusText)
      ) {
        setTurnActivitiesByMessageId((prev) => ({ ...prev, [messageId]: snapshot }));
      }
      resetLiveActivity();
    };

    const handleSessionEvent = (event: SessionEvent) => {
      if (!detailSettled) {
        heldEvents.push(event);
        return;
      }
      if (seenEventIds.has(event.id)) {
        return;
      }
      seenEventIds.add(event.id);
      recordCursor(event.id);
      highestAppliedLiveEventId = Math.max(highestAppliedLiveEventId, event.id);
      const isHistoricalAlreadyLoaded = event.id <= detailLatestEventId;

      if (
        event.type === "user_message" ||
        event.type === "turn_done" ||
        event.type === "turn_error" ||
        event.type === "turn_cancelled"
      ) {
        setTurnLiveness(null);
      }

      // Reasoning timer: a thinking segment starts at the first thought_delta and ends at the
      // next event of another kind (answer text, tool call, approval, turn end…).
      if (!isHistoricalAlreadyLoaded && event.type !== "user_message") {
        const current = liveActivityRef.current;
        if (event.type === "thought_delta") {
          if (current.thoughtSegmentStartedAt === undefined) {
            updateLiveActivity((prev) => ({ ...prev, thoughtSegmentStartedAt: Date.now() }));
          }
        } else if (
          current.thoughtSegmentStartedAt !== undefined &&
          event.type !== "usage_update" &&
          event.type !== "queue_updated" &&
          event.type !== "turn_liveness"
        ) {
          updateLiveActivity((prev) => {
            if (prev.thoughtSegmentStartedAt === undefined) {
              return prev;
            }
            const { thoughtSegmentStartedAt, ...rest } = prev;
            return {
              ...rest,
              thoughtDurationMs:
                (prev.thoughtDurationMs ?? 0) + Math.max(0, Date.now() - thoughtSegmentStartedAt)
            };
          });
        }
      }

      if (event.type === "turn_liveness") {
        if (!isHistoricalAlreadyLoaded) {
          const payload = event.payload;
          setTurnLiveness((prev) => {
            const base: TurnLivenessState = prev ?? { quietSince: null, limitAt: null };
            if (payload.state === "quiet") {
              return { ...base, quietSince: payload.quietSince };
            }
            if (payload.state === "near_limit") {
              return { ...base, limitAt: payload.limitAt };
            }
            return { quietSince: null, limitAt: base.limitAt };
          });
        }
      } else if (event.type === "user_message") {
        markSessionBlank(sessionId, false);
        pendingAssistantDelta = "";
        pendingThoughtDelta = "";
        cancelDeltaFrame();
        setMessages((prev) => upsertMessage(prev, event.payload.message));
        if (!isHistoricalAlreadyLoaded) {
          liveTurnOpen = true;
          setStreamingText("");
          resetLiveActivity();
          setTurnError(null);
          setIsSending(true);
          pinToBottom();
        }
      } else if (event.type === "thought_delta") {
        if (!isHistoricalAlreadyLoaded) {
          ensureLiveTurnActive();
          pendingThoughtDelta += event.payload.delta;
          scheduleDeltaFlush();
        }
      } else if (event.type === "tool_call") {
        if (!isHistoricalAlreadyLoaded) {
          ensureLiveTurnActive();
          flushPendingDeltas();
          updateLiveActivity((prev) => ({
            ...prev,
            toolCalls: upsertToolCall(prev.toolCalls, event.payload)
          }));
        }
      } else if (event.type === "background_task_update") {
        if (!isHistoricalAlreadyLoaded) {
          ensureLiveTurnActive();
          flushPendingDeltas();
          updateLiveActivity((prev) => ({
            ...prev,
            backgroundTasks: upsertBackgroundTask(prev.backgroundTasks, event.payload.task)
          }));
        }
      } else if (event.type === "plan_update") {
        if (!isHistoricalAlreadyLoaded) {
          ensureLiveTurnActive();
          flushPendingDeltas();
          updateLiveActivity((prev) => ({
            ...prev,
            ...(event.payload.entries.length > 0 ? { planSteps: event.payload.entries } : {}),
            ...(event.payload.focus ? { focusText: event.payload.focus } : {})
          }));
        }
      } else if (event.type === "assistant_delta") {
        if (!isHistoricalAlreadyLoaded) {
          ensureLiveTurnActive();
          pendingAssistantDelta += event.payload.delta;
          scheduleDeltaFlush();
        }
      } else if (event.type === "approval_required") {
        const approval = event.payload.approval;
        if (!isHistoricalAlreadyLoaded && !resolvedApprovalIds.has(approval.id)) {
          ensureLiveTurnActive();
          flushPendingDeltas();
          setPendingApprovals((prev) => upsertPendingApproval(prev, approval));
        }
      } else if (event.type === "approval_resolved") {
        const approval = event.payload.approval;
        resolvedApprovalIds.add(approval.id);
        setPendingApprovals((prev) => prev.filter((item) => item.id !== approval.id));
        if (!isHistoricalAlreadyLoaded) {
          flushPendingDeltas();
          const label = formatApprovalReceiptLabel(approval);
          updateLiveActivity((prev) => ({
            ...prev,
            receipts: upsertReceipt(prev.receipts, {
              id: approval.id,
              kind: "approval",
              label,
              ...(approval.decision ? { decision: approval.decision } : {})
            })
          }));
        }
      } else if (event.type === "agent_session_opened") {
        if (!isHistoricalAlreadyLoaded) {
          updateLiveActivity((prev) => ({
            ...prev,
            receipts: upsertReceipt(prev.receipts, {
              id: `agent-session-${event.id}`,
              kind: "agent_session",
              label: formatAgentSessionReceipt(event.payload)
            })
          }));
        }
      } else if (event.type === "question_required") {
        const question = event.payload.question;
        if (!isHistoricalAlreadyLoaded && !resolvedQuestionIds.has(question.id)) {
          ensureLiveTurnActive();
          flushPendingDeltas();
          setPendingQuestions((prev) => upsertPendingQuestion(prev, question));
        }
      } else if (event.type === "question_answered") {
        const question = event.payload.question;
        resolvedQuestionIds.add(question.id);
        setPendingQuestions((prev) => prev.filter((item) => item.id !== question.id));
        if (!isHistoricalAlreadyLoaded) {
          flushPendingDeltas();
          updateLiveActivity((prev) => ({
            ...prev,
            receipts: upsertReceipt(prev.receipts, {
              id: question.id,
              kind: "question",
              label: "Answered clarification"
            })
          }));
        }
      } else if (event.type === "config_option_update") {
        const { configOptions, configValues } = event.payload;
        setSessions((prev) =>
          prev.map((item) => {
            if (item.id !== sessionId) {
              return item;
            }
            const nextAcpConfig = { ...item.acpConfig, ...configValues };
            const nextModel = configValues.model ?? item.model;
            const effortVal = configValues.thought_level;
            const clearEffortForOrchestrator = isOrchestratorModelId(nextModel) && !effortVal;
            return {
              ...item,
              acpConfig: nextAcpConfig,
              ...(configValues.model ? { model: configValues.model } : {}),
              ...(effortVal && REASONING_EFFORT_OPTIONS.includes(effortVal as ReasoningEffort)
                ? { effort: effortVal as ReasoningEffort }
                : clearEffortForOrchestrator
                  ? { effort: null }
                  : {})
            };
          })
        );
        if (configOptions.length > 0) {
          setSessionConfigOptionsById((prev) => ({
            ...prev,
            [sessionId]: configOptions
          }));
        }
      } else if (event.type === "available_commands_update") {
        const commands = event.payload.availableCommands;
        setCapabilitiesByProvider((prev) => {
          const targetProviderId =
            sessionsRef.current.find((s) => s.id === sessionId)?.providerId ?? DEFAULT_PROVIDER_ID;
          const currentCaps = prev[targetProviderId];
          if (!currentCaps) {
            return prev;
          }
          return {
            ...prev,
            [targetProviderId]: { ...currentCaps, availableCommands: commands }
          };
        });
      } else if (event.type === "session_info_update") {
        const nextTitle = event.payload.title;
        if (nextTitle) {
          setSessions((prev) =>
            prev.map((item) => (item.id === sessionId ? { ...item, title: nextTitle } : item))
          );
        }
      } else if (event.type === "artifact_saved") {
        if (!isHistoricalAlreadyLoaded) {
          setSessionArtifactCount((prev) => prev + 1);
        }
        const savedArtifact = event.payload.artifact;
        if (savedArtifact.kind === "output") {
          setSessionOutputFiles((prev) =>
            prev.some((item) => item.id === savedArtifact.id) ? prev : [...prev, savedArtifact]
          );
        }
      } else if (event.type === "usage_update") {
        if (!isHistoricalAlreadyLoaded) {
          setContextUsage(computeContextUsage(event.payload));
        }
      } else if (event.type === "turn_done") {
        liveTurnOpen = false;
        setRelayNotice(null);
        if (!isHistoricalAlreadyLoaded) {
          keepLiveActivityFor(event.payload.message.id);
        }
        pendingAssistantDelta = "";
        pendingThoughtDelta = "";
        cancelDeltaFrame();
        setStreamingText("");
        setTurnError(null);
        setPendingApprovals([]);
        setPendingQuestions([]);
        setMessages((prev) => upsertMessage(prev, event.payload.message));
        const turnUsage = event.payload.usage;
        if (turnUsage) {
          setTurnUsages((prev) => upsertTurnUsage(prev, turnUsage));
          if (
            turnUsage.contextUsed !== null &&
            turnUsage.contextSize !== null &&
            turnUsage.contextSize > 0
          ) {
            setContextUsage(
              computeContextUsage({
                used: turnUsage.contextUsed,
                size: turnUsage.contextSize
              })
            );
          }
        }
        setGitRefreshToken((prev) => prev + 1);
        setIsSending(false);
        setIsCancelling(false);
      } else if (event.type === "turn_error") {
        liveTurnOpen = false;
        // The reply written before the error is saved: keep it instead of clearing it.
        const partialReply = event.payload.message;
        if (!isHistoricalAlreadyLoaded && partialReply) {
          keepLiveActivityFor(partialReply.id);
        }
        if (partialReply) {
          setMessages((prev) => upsertMessage(prev, partialReply));
        }
        pendingAssistantDelta = "";
        pendingThoughtDelta = "";
        cancelDeltaFrame();
        setStreamingText("");
        if (!isHistoricalAlreadyLoaded) {
          resetLiveActivity();
          setTurnError(event.payload.error);
        }
        setPendingApprovals([]);
        setPendingQuestions([]);
        setIsSending(false);
        setIsCancelling(false);
      } else if (event.type === "turn_cancelled") {
        liveTurnOpen = false;
        // Paused by a relay update (not the user): say it continues by itself.
        setRelayNotice(
          !isHistoricalAlreadyLoaded && event.payload.reason?.startsWith(RESTART_PAUSE_REASON_PREFIX)
            ? event.payload.reason
            : null
        );
        // The reply written before the stop is saved: keep it instead of clearing it.
        const partialReply = event.payload.message;
        if (!isHistoricalAlreadyLoaded && partialReply) {
          keepLiveActivityFor(partialReply.id);
        }
        if (partialReply) {
          setMessages((prev) => upsertMessage(prev, partialReply));
        }
        pendingAssistantDelta = "";
        pendingThoughtDelta = "";
        cancelDeltaFrame();
        setStreamingText("");
        if (!isHistoricalAlreadyLoaded) {
          resetLiveActivity();
        }
        setPendingApprovals([]);
        setPendingQuestions([]);
        setIsSending(false);
        setIsCancelling(false);
      } else if (event.type === "queue_updated") {
        if (!isHistoricalAlreadyLoaded) {
          setQueuedMessages(event.payload.queue);
        }
      } else if (event.type === "session_reverted") {
        const removedSet = new Set(event.payload.removedMessageIds);
        // Plan 26: a retried cut-off reply stays on screen above the new attempt, with its steps
        // (the server rebuilds it the same way after a reload).
        const isRetry = event.payload.reason === "retry";
        if (removedSet.size > 0) {
          setMessages((prev) => prev.filter((msg) => !removedSet.has(msg.id) || (isRetry && Boolean(msg.interrupted))));
          setTurnActivitiesByMessageId((prev) => {
            if (isRetry) {
              return prev;
            }
            const next = { ...prev };
            for (const id of removedSet) {
              delete next[id];
            }
            return next;
          });
          setTurnUsages((prev) =>
            prev.filter((usage) => !usage.messageId || !removedSet.has(usage.messageId))
          );
        }
        setTurnError(null);
        setPendingApprovals([]);
        setPendingQuestions([]);
        setIsCancelling(false);
        if (event.payload.reason === "retry" && !isHistoricalAlreadyLoaded) {
          liveTurnOpen = true;
          pendingAssistantDelta = "";
          pendingThoughtDelta = "";
          cancelDeltaFrame();
          setStreamingText("");
          resetLiveActivity();
          setIsSending(true);
        } else if (!isHistoricalAlreadyLoaded) {
          liveTurnOpen = false;
          setIsSending(false);
        }
      }
    };

    void (async () => {
      try {
        const detail = await fetchSessionDetail(sessionId, {
          signal: controller.signal,
          limit: INITIAL_MESSAGE_PAGE_LIMIT
        });
        if (controller.signal.aborted) {
          return;
        }
        detailLatestEventId = detail.latestEventId ?? 0;
        detailCompletedAssistantTurn =
          !detail.activeTurn && detail.messages.at(-1)?.role === "assistant";
        recordCursor(detailLatestEventId);

        const isListedSession = sessionsRef.current.some((item) => item.id === detail.session.id);
        setSessions((prev) => {
          const exists = prev.some((item) => item.id === detail.session.id);
          if (!exists) {
            return [detail.session, ...prev];
          }
          return prev.map((item) => (item.id === detail.session.id ? detail.session : item));
        });
        if (detail.messages.length > 0 || detail.activeTurn) {
          markSessionBlank(detail.session.id, false);
        } else if (!isListedSession) {
          // Reopened (e.g. after a reload) a blank chat the server list doesn't include.
          markSessionBlank(detail.session.id, true);
        }
        setMessages((prev) => mergeMessages(prev, detail.messages));
        setHasMoreMessages(Boolean(detail.hasMoreMessages));
        setQueuedMessages(detail.queuedMessages ?? []);
        setSessionArtifactCount(detail.artifactCount ?? 0);
        void fetchArtifacts({ sessionId, kind: "output", limit: 200, signal: controller.signal })
          .then((res) => {
            const loaded = Array.isArray(res?.artifacts) ? res.artifacts : [];
            setSessionOutputFiles((prev) => {
              const byId = new Map(prev.map((item) => [item.id, item]));
              for (const item of loaded) {
                byId.set(item.id, item);
              }
              return [...byId.values()];
            });
          })
          .catch(() => {
            // Download chips are a convenience; the Artifacts drawer still lists the files.
          });
        if (detail.turnActivities) {
          setTurnActivitiesByMessageId((prev) => ({
            ...detail.turnActivities,
            ...prev
          }));
        }
        if (
          detail.activeTurnActivity &&
          !detailCompletedAssistantTurn &&
          highestAppliedLiveEventId <= detailLatestEventId
        ) {
          liveActivityRef.current = detail.activeTurnActivity;
          setLiveActivity(detail.activeTurnActivity);
        }
        if (detail.latestUsage !== undefined) {
          setContextUsage(detail.latestUsage);
        }
        if (detail.recentUsage) {
          setTurnUsages(detail.recentUsage);
        }
        setPendingApprovals((prev) => {
          let merged = [...prev];
          for (const approval of detail.pendingApprovals) {
            if (!resolvedApprovalIds.has(approval.id)) {
              merged = upsertPendingApproval(merged, approval);
            }
          }
          return merged;
        });
        setPendingQuestions((prev) => {
          let merged = [...prev];
          for (const question of detail.pendingQuestions) {
            if (!resolvedQuestionIds.has(question.id)) {
              merged = upsertPendingQuestion(merged, question);
            }
          }
          return merged;
        });

        if (highestAppliedLiveEventId <= detailLatestEventId) {
          liveTurnOpen = detail.activeTurn;
          setIsSending(detail.activeTurn);
          if (detail.activeTurn) {
            // Reloaded mid-turn: show what the reply has written so far; new deltas append.
            setStreamingText(detail.activeTurnText ?? "");
          } else {
            setStreamingText("");
            setTurnError(
              detail.archived
                ? `This session is archived and couldn't be restored yet (${detail.archived.error}). Its messages are shown; tool history and the agent's memory return once it's restored.`
                : (detail.lastTurnError ?? null)
            );
          }
        }
        if (
          detail.pendingAttachments &&
          detail.pendingAttachments.length > 0 &&
          activeSessionIdRef.current === sessionId
        ) {
          const pendingList = detail.pendingAttachments;
          setDraftImages((prev) => {
            const seenIds = new Set(
              prev.map((item) => item.attachment?.id).filter((id): id is string => Boolean(id))
            );
            const restored: DraftImageUpload[] = [];
            for (const att of pendingList) {
              if (!seenIds.has(att.id)) {
                seenIds.add(att.id);
                restored.push({
                  localId: `pending-${att.id}`,
                  filename: att.filename,
                  previewUrl: att.url,
                  originalBytes: att.sizeBytes,
                  optimizedBytes: att.sizeBytes,
                  wasOptimized: false,
                  status: "ready",
                  attachment: att
                });
              }
            }
            return restored.length > 0
              ? [...prev, ...restored].slice(0, CLIENT_MAX_IMAGES_PER_MESSAGE)
              : prev;
          });
        }
      } catch (error) {
        if (
          controller.signal.aborted ||
          (error instanceof DOMException && error.name === "AbortError")
        ) {
          return;
        }
        setTurnError(error instanceof Error ? error.message : "Failed to load session");
      } finally {
        if (!controller.signal.aborted) {
          detailSettled = true;
          for (const event of heldEvents.splice(0)) {
            handleSessionEvent(event);
          }
        }
      }
    })();

    let reconnectAttempt = 0;

    const triggerImmediateReconnect = () => {
      if (controller.signal.aborted) {
        return;
      }
      reconnectAttempt = 0;
      wakeRequested = true;
      if (wakeBackoff) {
        const wake = wakeBackoff;
        wakeBackoff = null;
        wake();
      } else if (attemptController) {
        attemptController.abort();
      }
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        triggerImmediateReconnect();
      }
    };
    const onOnline = () => {
      triggerImmediateReconnect();
    };

    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("online", onOnline);

    void (async () => {
      const persistedCursor = await cursorStore.getLastEventId(sessionId);
      if (controller.signal.aborted) {
        return;
      }
      lastEventIdRef.current = Math.max(lastEventIdRef.current, persistedCursor);

      let hadStreamConnectionError = false;

      while (!controller.signal.aborted) {
        wakeRequested = false;
        const perAttemptController = new AbortController();
        attemptController = perAttemptController;
        const onOuterAbort = () => {
          perAttemptController.abort();
        };
        controller.signal.addEventListener("abort", onOuterAbort, { once: true });

        let streamError: Error | null = null;
        await subscribeToSessionEvents({
          sessionId,
          afterEventId: lastEventIdRef.current,
          signal: perAttemptController.signal,
          onOpen: () => {
            reconnectAttempt = 0;
            setStreamStatus("live");
            setReconnectingAfterId(null);
            hadStreamConnectionError = false;
          },
          onEvent: (event) => {
            reconnectAttempt = 0;
            setStreamStatus("live");
            setReconnectingAfterId(null);
            if (hadStreamConnectionError) {
              hadStreamConnectionError = false;
            }
            handleSessionEvent(event);
          },
          onError: (err) => {
            streamError = err;
          }
        });

        controller.signal.removeEventListener("abort", onOuterAbort);
        if (attemptController === perAttemptController) {
          attemptController = null;
        }

        if (controller.signal.aborted) {
          break;
        }

        if (streamError && !perAttemptController.signal.aborted) {
          hadStreamConnectionError = true;
          setStreamStatus("reconnecting");
          setReconnectingAfterId(lastEventIdRef.current);
        }

        if (wakeRequested) {
          continue;
        }

        const delayMs = Math.min(
          INITIAL_SSE_RECONNECT_DELAY_MS * 2 ** reconnectAttempt,
          MAX_SSE_RECONNECT_DELAY_MS
        );
        reconnectAttempt = Math.min(reconnectAttempt + 1, 10);
        await waitWithAbortAndWake(delayMs, controller.signal, (wake) => {
          wakeBackoff = wake;
        });
      }
    })();

    return () => {
      cancelDeltaFrame();
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("online", onOnline);
      controller.abort();
    };
  }, [activeSessionId, markSessionBlank, pinToBottom, resetLiveActivity, updateLiveActivity]);

  const effectiveDraftMode: SessionMode = selectedRepo === "" ? "plan" : draftMode;
  const canCreateSession =
    (selectedRepo !== "" || draftAttachments.length > 0) && !isCreatingSession;

  const handleAttachDraft = (resource: AttachedResource) => {
    setDraftAttachments((prev) =>
      prev.some((item) => isSameResource(item, resource)) ? prev : [...prev, resource]
    );
  };

  const handleRemoveDraft = (resource: AttachedResource) => {
    setDraftAttachments((prev) => prev.filter((item) => !isSameResource(item, resource)));
  };

  const handleCreateSession = async (): Promise<boolean> => {
    if (!canCreateSession) {
      return false;
    }
    setWorkspaceError(null);
    setIsCreatingSession(true);
    try {
      // Reuse instead of piling up: a blank chat being replaced by a new one is discarded.
      const previousId = activeSessionIdRef.current;
      if (previousId) {
        discardBlankSession(previousId);
      }
      const created = await createSession({
        repoName: selectedRepo || null,
        providerId: selectedProviderId,
        mode: effectiveDraftMode,
        model: draftModel || null,
        effort: draftEffort || null,
        attachedResources: draftAttachments,
        autoBrief: draftAutoBrief,
        title: sessionTitleInput.trim() || undefined
      });
      setSessionTitleInput("");
      setDraftModel("");
      setDraftEffort("");
      setDraftAttachments([]);
      setDraftAutoBrief(false);
      markSessionBlank(created.id, true);
      setSessions((prev) => [created, ...prev.filter((s) => s.id !== created.id)]);
      selectSession(created.id);
      if (created.repoName) {
        void syncRepository(created.repoName, {
          force: false,
          allowAutoPull: true,
          showErrors: false
        });
      }
      return true;
    } catch (error) {
      setWorkspaceError(error instanceof Error ? error.message : "Failed to create session");
      return false;
    } finally {
      setIsCreatingSession(false);
    }
  };

  const [draftImages, setDraftImages] = useState<DraftImageUpload[]>([]);
  const [imageUploadError, setImageUploadError] = useState<string | null>(null);
  const [isDraggingImages, setIsDraggingImages] = useState(false);
  const [previewDraftImage, setPreviewDraftImage] = useState<DraftImageUpload | null>(null);
  const imageInputRef = useRef<HTMLInputElement | null>(null);

  // Plan 46: voice input. Dictated text goes in at the caret of whichever prompt is showing
  // (the composer or the full-screen editor). It is never sent by itself.
  const speechAvailable = useSpeechAvailable();
  const voiceLanguage = useVoiceLanguage();
  const dictation = useDictation({
    language: voiceLanguage,
    onTranscript: (text) => {
      const current = promptInputRef.current;
      let start = current.length;
      let end = current.length;
      let target: {
        isFocused: () => boolean;
        setSelectionRange: (s: number, e: number) => void;
      } | null = null;
      if (promptExpanded) {
        const textarea = expandedTextareaRef.current;
        if (textarea && textarea.value === current) {
          start = textarea.selectionStart;
          end = textarea.selectionEnd;
        }
        if (textarea) {
          target = {
            isFocused: () => document.activeElement === textarea,
            setSelectionRange: (s, e) => textarea.setSelectionRange(s, e)
          };
        }
      } else {
        const editor = promptEditorRef.current;
        if (editor && editor.getValue() === current) {
          const sel = editor.getSelection();
          start = sel.start;
          end = sel.end;
        }
        target = editor;
      }
      const result = insertTranscript(current, start, end, text);
      promptInputRef.current = result.value;
      setPromptInput(result.value);
      setPromptCaret(result.caret);
      if (activeSessionId) {
        writeSessionDraft(activeSessionId, result.value);
      }
      if (target) {
        requestAnimationFrame(() => {
          // Only move the caret of a focused field: focusing would pop the iOS keyboard.
          if (target.isFocused()) {
            target.setSelectionRange(result.caret, result.caret);
          }
        });
      }
    }
  });
  const cancelDictation = dictation.cancel;
  useEffect(() => {
    cancelDictation();
  }, [activeSessionId, cancelDictation]);
  const draftImagesRef = useRef<DraftImageUpload[]>(draftImages);
  draftImagesRef.current = draftImages;
  const activeBlobUrlsRef = useRef<Set<string>>(new Set());

  const revokeDraftBlobUrl = useCallback((url: string) => {
    if (url.startsWith("blob:")) {
      activeBlobUrlsRef.current.delete(url);
      if (typeof URL.revokeObjectURL === "function") {
        URL.revokeObjectURL(url);
      }
    }
  }, []);

  useEffect(() => {
    for (const item of draftImagesRef.current) {
      revokeDraftBlobUrl(item.previewUrl);
    }
    setImageUploadError(null);
    setPreviewDraftImage(null);
    setDraftImages([]);
  }, [activeSessionId, revokeDraftBlobUrl]);

  useEffect(() => {
    const blobUrls = activeBlobUrlsRef.current;
    return () => {
      for (const url of blobUrls) {
        if (typeof URL.revokeObjectURL === "function") {
          URL.revokeObjectURL(url);
        }
      }
      blobUrls.clear();
    };
  }, []);

  const handleUploadImageFiles = useCallback(
    async (files: readonly File[]) => {
      const targetSessionId = activeSessionIdRef.current;
      if (!targetSessionId || files.length === 0) {
        return;
      }
      setImageUploadError(null);

      const imageFiles = files.filter((file) => isSupportedImageFile(file));
      if (imageFiles.length === 0) {
        setImageUploadError("Only PNG, JPEG, WebP, HEIC, AVIF, and GIF images can be attached.");
        return;
      }

      const existingCount = draftImagesRef.current.filter((item) => item.status !== "error").length;
      const availableSlots = Math.max(0, CLIENT_MAX_IMAGES_PER_MESSAGE - existingCount);
      if (availableSlots === 0) {
        setImageUploadError(`Maximum ${CLIENT_MAX_IMAGES_PER_MESSAGE} images per message.`);
        return;
      }
      if (imageFiles.length > availableSlots) {
        setImageUploadError(
          `Only attached the first ${availableSlots} image(s); max ${CLIENT_MAX_IMAGES_PER_MESSAGE} per message.`
        );
      }

      const filesToUpload = imageFiles.slice(0, availableSlots);
      const queuedEntries = filesToUpload.map((rawFile) => {
        const localId = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
        const previewUrl =
          typeof URL.createObjectURL === "function" ? URL.createObjectURL(rawFile) : "";
        if (previewUrl.startsWith("blob:")) {
          activeBlobUrlsRef.current.add(previewUrl);
        }
        return { localId, rawFile, previewUrl };
      });

      setDraftImages((prev) => [
        ...prev,
        ...queuedEntries.map((entry) => ({
          localId: entry.localId,
          filename: entry.rawFile.name,
          previewUrl: entry.previewUrl,
          originalBytes: entry.rawFile.size,
          optimizedBytes: entry.rawFile.size,
          wasOptimized: false,
          status: "uploading" as const
        }))
      ]);

      const seenAttachmentIds = new Set<string>(
        draftImagesRef.current
          .map((item) => item.attachment?.id)
          .filter((id): id is string => Boolean(id))
      );

      const UPLOAD_CONCURRENCY = 3;
      let nextIndex = 0;

      const uploadOne = async (entry: (typeof queuedEntries)[number]) => {
        const { localId, rawFile, previewUrl } = entry;
        try {
          const optimized = await optimizeImageForUpload(rawFile);
          if (activeSessionIdRef.current !== targetSessionId) {
            revokeDraftBlobUrl(previewUrl);
            return;
          }
          const uploaded = await uploadSessionAttachment(targetSessionId, optimized.file);
          if (activeSessionIdRef.current !== targetSessionId) {
            revokeDraftBlobUrl(previewUrl);
            void deleteSessionAttachment(targetSessionId, uploaded.id).catch(() => {});
            return;
          }
          const isDuplicatePending =
            seenAttachmentIds.has(uploaded.id) ||
            draftImagesRef.current.some(
              (item) => item.localId !== localId && item.attachment?.id === uploaded.id
            );
          if (isDuplicatePending) {
            revokeDraftBlobUrl(previewUrl);
            setDraftImages((prev) => prev.filter((item) => item.localId !== localId));
            return;
          }
          seenAttachmentIds.add(uploaded.id);
          const needsServerPreviewUrl = !isDirectAcpImageFile(rawFile);
          if (needsServerPreviewUrl) {
            revokeDraftBlobUrl(previewUrl);
          }
          setDraftImages((prev) => {
            if (prev.some((item) => item.localId !== localId && item.attachment?.id === uploaded.id)) {
              return prev.filter((item) => item.localId !== localId);
            }
            return prev.map((item) =>
              item.localId === localId
                ? {
                    ...item,
                    filename: uploaded.filename,
                    ...(needsServerPreviewUrl ? { previewUrl: uploaded.url } : {}),
                    originalBytes: optimized.originalBytes,
                    optimizedBytes: uploaded.sizeBytes,
                    wasOptimized: optimized.wasOptimized,
                    status: "ready",
                    attachment: uploaded
                  }
                : item
            );
          });
        } catch (error) {
          if (activeSessionIdRef.current !== targetSessionId) {
            revokeDraftBlobUrl(previewUrl);
            return;
          }
          const message = error instanceof Error ? error.message : "Failed to upload image";
          setImageUploadError(message);
          setDraftImages((prev) =>
            prev.map((item) =>
              item.localId === localId ? { ...item, status: "error", error: message } : item
            )
          );
        }
      };

      const workerCount = Math.min(UPLOAD_CONCURRENCY, queuedEntries.length);
      await Promise.all(
        Array.from({ length: workerCount }, async () => {
          while (nextIndex < queuedEntries.length) {
            const current = queuedEntries[nextIndex];
            nextIndex += 1;
            if (!current) {
              continue;
            }
            if (activeSessionIdRef.current !== targetSessionId) {
              revokeDraftBlobUrl(current.previewUrl);
              continue;
            }
            await uploadOne(current);
          }
        })
      );
    },
    [revokeDraftBlobUrl]
  );

  const handleRemoveDraftImage = useCallback(
    (localId: string) => {
      const targetSessionId = activeSessionIdRef.current;
      const item = draftImagesRef.current.find((entry) => entry.localId === localId);
      if (!item) {
        return;
      }
      revokeDraftBlobUrl(item.previewUrl);
      if (targetSessionId && item.attachment) {
        void deleteSessionAttachment(targetSessionId, item.attachment.id).catch(() => {});
      }
      setDraftImages((prev) => prev.filter((entry) => entry.localId !== localId));
    },
    [revokeDraftBlobUrl]
  );

  const readyAttachmentIds = Array.from(
    new Set(
      draftImages
        .filter((entry): entry is DraftImageUpload & { attachment: MessageAttachmentRecord } =>
          entry.status === "ready" && Boolean(entry.attachment)
        )
        .map((entry) => entry.attachment.id)
    )
  );
  const hasUploadingImages = draftImages.some((entry) => entry.status === "uploading");

  const sendPromptText = async (rawContent: string, clearComposer = false) => {
    const content = rawContent.trim();
    const attachmentIdsToSend = clearComposer ? readyAttachmentIds : [];
    if (
      !activeSessionId ||
      isSending ||
      hasUploadingImages ||
      (!content && attachmentIdsToSend.length === 0)
    ) {
      return;
    }

    const targetSessionId = activeSessionId;
    const previousDraftImages = draftImages;
    setTurnError(null);
    setImageUploadError(null);
    setStreamingText("");
    resetLiveActivity();
    setIsSending(true);
    pinToBottom();
    if (clearComposer) {
      setPromptInput("");
      setDraftImages([]);
    }

    try {
      const result = await sendSessionMessage(
        targetSessionId,
        content,
        attachmentIdsToSend.length > 0 ? attachmentIdsToSend : undefined
      );
      if (clearComposer) {
        for (const item of previousDraftImages) {
          revokeDraftBlobUrl(item.previewUrl);
        }
      }
      writeSessionDraft(targetSessionId, "");
      markSessionBlank(targetSessionId, false);
      if (activeSessionIdRef.current !== targetSessionId) {
        return;
      }
      setMessages((prev) => upsertMessage(prev, result.userMessage));
      if (result.status === "queued") {
        setRelayNotice("The relay is restarting for an update. Your message starts automatically right after.");
      }
    } catch (error) {
      if (activeSessionIdRef.current !== targetSessionId) {
        return;
      }
      if (clearComposer) {
        setPromptInput(rawContent);
        setDraftImages(previousDraftImages);
        writeSessionDraft(targetSessionId, rawContent);
      }
      const message = error instanceof Error ? error.message : "Failed to run turn";
      setTurnError((current) => current ?? message);
      setIsSending(false);
    }
  };
  const sendPromptTextRef = useRef(sendPromptText);
  sendPromptTextRef.current = sendPromptText;

  const pendingFollowUpRef = useRef<{ sessionId: string; instruction: string } | null>(null);
  const [hasPendingFollowUp, setHasPendingFollowUp] = useState(false);

  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (event.defaultPrevented || !(event.metaKey || event.ctrlKey) || event.altKey) {
        return;
      }
      const key = event.key.toLowerCase();
      if (key === "b" && !event.shiftKey) {
        event.preventDefault();
        setSidebarOpen((prev) => !prev);
      } else if (key === "o" && event.shiftKey) {
        event.preventDefault();
        setNewSessionOpen(true);
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, []);

  useEffect(() => {
    const queued = pendingFollowUpRef.current;
    if (!queued || isSending) {
      return;
    }
    if (queued.sessionId !== activeSessionId) {
      return;
    }
    pendingFollowUpRef.current = null;
    setHasPendingFollowUp(false);
    void sendPromptTextRef.current(queued.instruction, false);
  }, [activeSessionId, hasPendingFollowUp, isSending]);

  /** Plan 35: a message typed while the agent works waits in the queue and starts afterwards. */
  const queuePromptText = async () => {
    const content = promptInput.trim();
    const attachmentIdsToSend = readyAttachmentIds;
    if (!activeSessionId || hasUploadingImages || (!content && attachmentIdsToSend.length === 0)) {
      return;
    }
    const targetSessionId = activeSessionId;
    const rawContent = promptInput;
    const previousDraftImages = draftImages;
    setPromptInput("");
    setDraftImages([]);
    writeSessionDraft(targetSessionId, "");
    pinToBottom();
    try {
      const result = await queueSessionMessage(
        targetSessionId,
        content,
        attachmentIdsToSend.length > 0 ? attachmentIdsToSend : undefined
      );
      for (const item of previousDraftImages) {
        revokeDraftBlobUrl(item.previewUrl);
      }
      if (activeSessionIdRef.current === targetSessionId) {
        setQueuedMessages(result.queue);
      }
    } catch (error) {
      if (activeSessionIdRef.current !== targetSessionId) {
        return;
      }
      setPromptInput(rawContent);
      setDraftImages(previousDraftImages);
      writeSessionDraft(targetSessionId, rawContent);
      const message = error instanceof Error ? error.message : "Failed to queue message";
      setTurnError((current) => current ?? message);
    }
  };

  const submitComposer = () => {
    if (isSending) {
      void queuePromptText();
    } else {
      void sendPromptText(promptInput, true);
    }
  };

  const handleSubmitPrompt = async (event: FormEvent) => {
    event.preventDefault();
    submitComposer();
  };

  /** Moves a queued message back into the composer (text and images) so it can be edited. */
  const handleEditQueued = async (item: QueuedMessage) => {
    if (!activeSessionId) {
      return;
    }
    const targetSessionId = activeSessionId;
    setQueueBusyId(item.id);
    try {
      const result = await removeQueuedMessage(targetSessionId, item.id);
      if (activeSessionIdRef.current !== targetSessionId) {
        return;
      }
      setQueuedMessages(result.queue);
      setPromptInput((prev) =>
        prev.trim() ? `${result.removed.content}\n\n${prev}` : result.removed.content
      );
      setDraftImages((prev) =>
        [
          ...prev,
          ...result.removed.attachments.map(
            (att): DraftImageUpload => ({
              localId: `pending-${att.id}`,
              filename: att.filename,
              previewUrl: att.url,
              originalBytes: att.sizeBytes,
              optimizedBytes: att.sizeBytes,
              wasOptimized: false,
              status: "ready",
              attachment: att
            })
          )
        ].slice(0, CLIENT_MAX_IMAGES_PER_MESSAGE)
      );
    } catch (error) {
      setTurnError(
        error instanceof Error ? error.message : "That queued message already started"
      );
    } finally {
      setQueueBusyId(null);
    }
  };

  const handleDeleteQueued = async (item: QueuedMessage) => {
    if (!activeSessionId) {
      return;
    }
    const targetSessionId = activeSessionId;
    setQueueBusyId(item.id);
    try {
      const result = await removeQueuedMessage(targetSessionId, item.id, { discard: true });
      if (activeSessionIdRef.current === targetSessionId) {
        setQueuedMessages(result.queue);
      }
    } catch (error) {
      setTurnError(
        error instanceof Error ? error.message : "That queued message already started"
      );
    } finally {
      setQueueBusyId(null);
    }
  };

  const handleSendQueuedNow = async (item: QueuedMessage) => {
    if (!activeSessionId) {
      return;
    }
    setQueueBusyId(item.id);
    try {
      await sendQueuedMessageNow(activeSessionId, item.id);
    } catch (error) {
      setTurnError(error instanceof Error ? error.message : "Couldn't start the queued message");
    } finally {
      setQueueBusyId(null);
    }
  };

  const activeSession = sessions.find((s) => s.id === activeSessionId) ?? null;
  /** Read mode: wide chat with the sidebar rail and app header tucked away. */
  const readMode = wideMode && Boolean(activeSession) && mainView === "chat";
  // Read mode keeps the composer to one line until it's used, so the chat gets the screen.
  const [composerActive, setComposerActive] = useState<boolean>(false);
  const composerFormRef = useRef<HTMLFormElement | null>(null);
  const composerCompact =
    readMode &&
    !composerActive &&
    !isSending &&
    !promptExpanded &&
    promptInput.trim().length === 0 &&
    draftImages.length === 0;
  useEffect(() => {
    if (!composerActive) {
      return;
    }
    // Collapse on a tap elsewhere, not on blur: iOS blurs before a tap on Attach or Send lands.
    // Only a real tap (finger lifted without moving) counts. Collapsing on pointerdown resized the
    // chat pane as a swipe started, and iOS ends a touch scroll when its scroller resizes.
    let down: { id: number; x: number; y: number } | null = null;
    const insideComposer = (target: EventTarget | null) => {
      const form = composerFormRef.current;
      return Boolean(form && target instanceof Node && form.contains(target));
    };
    const onDown = (event: PointerEvent) => {
      down = insideComposer(event.target)
        ? null
        : { id: event.pointerId, x: event.clientX, y: event.clientY };
    };
    const onCancel = () => {
      // The browser took the gesture over for scrolling: not a tap.
      down = null;
    };
    const onUp = (event: PointerEvent) => {
      const start = down;
      down = null;
      if (!start || start.id !== event.pointerId || insideComposer(event.target)) {
        return;
      }
      // Written as !(<=) so an unknown distance (NaN) never counts as a tap.
      if (!(Math.hypot(event.clientX - start.x, event.clientY - start.y) <= TAP_SLOP_PX)) {
        return;
      }
      // Let go of the prompt too, so the iPad keyboard closes and the chat takes touches again.
      if (promptEditorRef.current?.isFocused()) {
        promptEditorRef.current.blur();
      }
      setComposerActive(false);
    };
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("pointercancel", onCancel, true);
    document.addEventListener("pointerup", onUp, true);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("pointercancel", onCancel, true);
      document.removeEventListener("pointerup", onUp, true);
    };
  }, [composerActive]);
  const readModeRef = useRef(false);
  useEffect(() => {
    if (readMode && !readModeRef.current) {
      setSidebarOpen(false);
    }
    readModeRef.current = readMode;
    onReadModeChange?.(readMode);
  }, [readMode, onReadModeChange]);
  useEffect(() => () => onReadModeChange?.(false), [onReadModeChange]);
  const prevSidebarOpenRef = useRef(sidebarOpen);
  useEffect(() => {
    if (sidebarOpen && !prevSidebarOpenRef.current && readMode && chromeAutoHide) {
      onHideChrome?.();
    }
    prevSidebarOpenRef.current = sidebarOpen;
  }, [sidebarOpen, readMode, chromeAutoHide, onHideChrome]);
  // Esc leaves read mode, like leaving browser fullscreen. Low priority: open dialogs and menus close first.
  useEscapeLayer(readMode, () => {
    if (wideMode) {
      toggleWideMode();
    }
  }, 10);
  const activeAgentBadgeLabel = activeSession
    ? formatAgentBadge(
        providers.find((provider) => provider.id === activeSession.providerId)?.displayName ??
          activeSession.providerId,
        activeSession.model
      )
    : null;

  // A question the agent asked in plain text (or a relay-question block) in its latest reply.
  const lastMessage = messages.at(-1) ?? null;
  const latestAssistantMessage =
    lastMessage && lastMessage.role === "assistant" ? lastMessage : null;
  const latestAssistantContent = latestAssistantMessage?.content ?? "";

  // Plan 47: hands-free voice conversation with this session's agent (either provider).
  const voiceAgentName = activeSession
    ? formatAgentBadge(
        providers.find((provider) => provider.id === activeSession.providerId)?.displayName ??
          activeSession.providerId,
        null
      )
    : "Agent";
  const voiceConvo = useVoiceConversation({
    language: voiceLanguage,
    agentName: voiceAgentName,
    agentBusy: isSending,
    latestReply: latestAssistantMessage
      ? { id: latestAssistantMessage.id, content: latestAssistantMessage.content }
      : null,
    needsAttention: pendingApprovals.length > 0 || pendingQuestions.length > 0,
    turnError,
    send: (text) => sendPromptTextRef.current(text),
    cancelTurn: () => void handleCancelTurnRef.current()
  });
  const stopVoiceConvo = voiceConvo.stop;
  useEffect(() => {
    stopVoiceConvo();
  }, [activeSessionId, stopVoiceConvo]);
  const detectedQuestionCandidate = useMemo(
    () => (latestAssistantContent ? detectAssistantQuestion(latestAssistantContent) : null),
    [latestAssistantContent]
  );
  const detectedQuestion =
    detectedQuestionCandidate &&
    latestAssistantMessage &&
    !isSending &&
    pendingQuestions.length === 0 &&
    pendingApprovals.length === 0 &&
    !dismissedQuestionMessageIds.has(latestAssistantMessage.id)
      ? detectedQuestionCandidate
      : null;

  const activeRepoName = activeSession?.repoName ?? null;
  useEffect(() => {
    setRepoSyncStatus(null);
    setSyncNotice(null);
    if (!activeRepoName) {
      return;
    }
    void syncRepository(activeRepoName, {
      force: false,
      allowAutoPull: !isSendingRef.current,
      showErrors: false
    });
  }, [activeSessionId, activeRepoName, syncRepository]);

  // While another session holds the repo, poll until it's free so the review bar re-enables itself.
  const repoBusy = Boolean(repoSyncStatus?.repoBusy) && repoSyncStatus?.repoName === activeRepoName;
  useEffect(() => {
    if (!activeRepoName || !repoBusy) {
      return;
    }
    const timer = window.setInterval(() => setGitRefreshToken((prev) => prev + 1), 3000);
    return () => window.clearInterval(timer);
  }, [activeRepoName, repoBusy]);

  useEffect(() => {
    if (!activeRepoName || gitRefreshToken === 0) {
      return;
    }
    let cancelled = false;
    void fetchGitStatus(activeRepoName)
      .then((nextStatus) => {
        if (!cancelled) {
          setRepoSyncStatus((prev) =>
            !prev || prev.repoName === nextStatus.repoName ? nextStatus : prev
          );
        }
      })
      .catch(() => {
        // Ignore transient status refresh errors (e.g. partial test mocks)
      });
    return () => {
      cancelled = true;
    };
  }, [activeRepoName, gitRefreshToken]);

  useEffect(() => {
    setSessionEditedPaths(null);
  }, [activeSessionId, activeRepoName]);

  const reviewStatusKey = repoSyncStatus?.files
    .map((file) => `${file.path}:${file.indexStatus}${file.workTreeStatus}`)
    .join("|");
  useEffect(() => {
    if (!activeRepoName || !activeSessionId || repoSyncStatus?.repoName !== activeRepoName) {
      return;
    }
    let cancelled = false;
    void fetchGitStatus(activeRepoName, undefined, activeSessionId)
      .then((res) => {
        if (!cancelled) {
          setSessionEditedPaths(res.sessionPaths ?? []);
        }
      })
      .catch(() => {
        // Keep the previous list on transient errors.
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeRepoName, activeSessionId, reviewStatusKey, isSending]);

  useEffect(() => {
    if (!activeRepoName) {
      return;
    }
    const onVisibility = () => {
      if (document.visibilityState === "hidden") {
        lastHiddenAtRef.current = Date.now();
        return;
      }
      if (document.visibilityState === "visible") {
        const hiddenAt = lastHiddenAtRef.current;
        lastHiddenAtRef.current = null;
        if (
          hiddenAt !== null &&
          Date.now() - hiddenAt >= REPO_BREAK_SYNC_MS &&
          !isSendingRef.current
        ) {
          void syncRepository(activeRepoName, {
            force: false,
            allowAutoPull: true,
            showErrors: false
          });
        }
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [activeRepoName, syncRepository]);

  const activeProviderId = activeSession?.providerId ?? selectedProviderId;

  useEffect(() => {
    const idsToFetch = Array.from(new Set([selectedProviderId, activeProviderId].filter(Boolean)));
    const missing = idsToFetch.filter((id) => !capabilitiesByProvider[id]);
    if (missing.length === 0) {
      return;
    }
    const controller = new AbortController();
    for (const id of missing) {
      void fetchProviderCapabilities(id, { signal: controller.signal })
        .then((caps) => {
          if (controller.signal.aborted) {
            return;
          }
          setCapabilitiesByProvider((prev) => ({
            ...prev,
            [id]: caps
          }));
        })
        .catch(() => {
          // Fallback gracefully to static presets when runtime probe is unavailable.
        });
    }
    return () => {
      controller.abort();
    };
  }, [selectedProviderId, activeProviderId, capabilitiesByProvider]);

  useEscapeLayer(orchestratorPopoverOpen, () => {
    setOrchestratorPopoverOpen(false);
    setOrchestratorError(null);
  }, 160);

  useEffect(() => {
    setOrchestratorPopoverOpen(false);
    setOrchestratorError(null);
    setOrchestratorNotice(null);
  }, [activeSession?.id]);

  const draftCapabilities = capabilitiesByProvider[selectedProviderId] ?? null;
  const draftConfigOptions: AcpConfigOption[] = draftCapabilities?.configOptions ?? [];
  const draftModelOpt = draftConfigOptions.find(
    (opt) => opt.category === "model" || opt.id === "model"
  );
  const draftEffortOpt = draftConfigOptions.find(
    (opt) =>
      opt.category === "thought_level" ||
      opt.id === "thought_level" ||
      opt.id === "reasoning_effort" ||
      opt.id === "effort"
  );
  const draftModelChoices =
    draftModelOpt && draftModelOpt.options.length > 0
      ? draftModelOpt.options
      : AGY_MODEL_PRESETS.map((preset) => ({ value: preset, name: preset }));
  const resolvedDraftEfforts = resolveEffortOptionsForModel(
    draftModel,
    draftCapabilities,
    draftEffortOpt
  );
  const draftEffortChoices = resolvedDraftEfforts ?? [];
  const draftIsOrchestratorSelected =
    selectedProviderId === "agy" && resolvedDraftEfforts === null;

  const activeCapabilities = capabilitiesByProvider[activeProviderId] ?? null;
  const configOptions: AcpConfigOption[] = activeSession
    ? (sessionConfigOptionsById[activeSession.id] ?? activeCapabilities?.configOptions ?? [])
    : (activeCapabilities?.configOptions ?? []);
  const modelConfigOption = configOptions.find(
    (opt) => opt.category === "model" || opt.id === "model"
  );
  const effortConfigOption = configOptions.find(
    (opt) =>
      opt.category === "thought_level" ||
      opt.id === "thought_level" ||
      opt.id === "reasoning_effort" ||
      opt.id === "effort"
  );
  const extraConfigOptions = configOptions.filter(
    (opt) =>
      opt.type === "select" &&
      opt.id !== modelConfigOption?.id &&
      opt.id !== effortConfigOption?.id &&
      opt.category !== "mode" &&
      opt.id !== "mode"
  );
  const modelChoices =
    modelConfigOption && modelConfigOption.options.length > 0
      ? modelConfigOption.options
      : AGY_MODEL_PRESETS.map((preset) => ({ value: preset, name: preset }));
  const effectiveActiveModelId = activeSession?.model ?? modelConfigOption?.currentValue ?? null;
  const resolvedActiveEfforts = resolveEffortOptionsForModel(
    effectiveActiveModelId,
    activeCapabilities,
    effortConfigOption
  );
  const activeIsOrchestrator = activeProviderId === "agy" && resolvedActiveEfforts === null;
  const effortChoices = resolvedActiveEfforts ?? [];

  const extractOrchestrator = (value: ProviderSettingValue | undefined): OrchestratorSettings =>
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as OrchestratorSettings)
      : {};

  useEffect(() => {
    const needsAgyOrchestratorSettings =
      (activeProviderId === "agy" && (activeIsOrchestrator || orchestratorPopoverOpen)) ||
      (newSessionOpen && selectedProviderId === "agy" && draftIsOrchestratorSelected);
    if (!needsAgyOrchestratorSettings || agyOrchestrator !== null) {
      return;
    }
    const controller = new AbortController();
    void fetchProviderSettings("agy", controller.signal)
      .then((res) => {
        if (!controller.signal.aborted) {
          setAgyOrchestrator(extractOrchestrator(res.settings.orchestrator));
        }
      })
      .catch(() => {
        // Ignore transient or mocked fetch errors and keep default orchestrator labels.
      });
    return () => controller.abort();
  }, [
    activeProviderId,
    activeIsOrchestrator,
    orchestratorPopoverOpen,
    newSessionOpen,
    selectedProviderId,
    draftIsOrchestratorSelected,
    agyOrchestrator
  ]);

  const agyAvailableModels =
    capabilitiesByProvider.agy?.availableModels ?? activeCapabilities?.availableModels;
  const orchestratorDisplay = resolveOrchestratorDisplay(
    agyOrchestrator ?? undefined,
    activeIsOrchestrator ? effectiveActiveModelId : draftModel || null
  );
  const orchestratorCompactSummary = `Plan: ${formatConcreteModelLabel(
    orchestratorDisplay.plannerId,
    agyAvailableModels,
    true
  )} · Exec: ${formatConcreteModelLabel(
    orchestratorDisplay.executorId,
    agyAvailableModels,
    true
  )}`;

  const handleSaveOrchestratorSettings = async () => {
    setIsSavingOrchestrator(true);
    setOrchestratorError(null);
    setOrchestratorNotice(null);
    try {
      const updated = await updateProviderSettings("agy", {
        orchestrator: orchestratorDraft
      });
      setAgyOrchestrator(extractOrchestrator(updated.settings.orchestrator));
      setOrchestratorPopoverOpen(false);
      setOrchestratorNotice("Orchestrator models saved.");
    } catch (err) {
      setOrchestratorError(
        err instanceof Error ? err.message : "Failed to save Orchestrator settings"
      );
    } finally {
      setIsSavingOrchestrator(false);
    }
  };

  const activeProviderSkills = skills.filter(
    (skill) =>
      skill.enabled !== false &&
      (!skill.providers ||
        skill.providers.includes("*") ||
        skill.providers.includes(activeProviderId))
  );

  const availableCommands = activeCapabilities?.availableCommands ?? [];
  const mergedSlashItems = (() => {
    const items: Array<{
      name: string;
      description?: string;
      kind: "command" | "skill";
      packLabel?: string;
      sourceRepo?: string;
    }> = [];
    const seenNames = new Set<string>();
    for (const cmd of availableCommands) {
      if (!seenNames.has(cmd.name)) {
        seenNames.add(cmd.name);
        items.push({ name: cmd.name, description: cmd.description, kind: "command" });
      }
    }
    for (const skill of activeProviderSkills) {
      if (!seenNames.has(skill.name)) {
        seenNames.add(skill.name);
        const pack = getSkillPackInfo(skill);
        items.push({
          name: skill.name,
          description: skill.description,
          kind: "skill",
          packLabel: pack.shortLabel,
          sourceRepo: pack.label
        });
      }
    }
    return items;
  })();

  const caretSlashToken = findSlashTokenAtCaret(promptInput, promptCaret);
  const activeSlashToken =
    caretSlashToken && caretSlashToken.start !== dismissedSlashStart ? caretSlashToken : null;
  const slashQuery = activeSlashToken ? activeSlashToken.query : "";
  const isSlashMenuVisible =
    mergedSlashItems.length > 0 && (slashMenuOpen || activeSlashToken !== null);
  const filteredCommands = slashQuery
    ? mergedSlashItems.filter(
        (cmd) =>
          cmd.name.toLowerCase().includes(slashQuery) ||
          (cmd.description?.toLowerCase().includes(slashQuery) ?? false) ||
          (cmd.packLabel?.toLowerCase().includes(slashQuery) ?? false) ||
          (cmd.sourceRepo?.toLowerCase().includes(slashQuery) ?? false)
      )
    : mergedSlashItems;
  const safeSlashIndex =
    filteredCommands.length > 0 ? Math.min(activeSlashIndex, filteredCommands.length - 1) : 0;

  useEffect(() => {
    setActiveSlashIndex(0);
  }, [slashQuery, isSlashMenuVisible]);

  // Keep the keyboard-highlighted command visible inside the scrolling menu.
  const activeSlashOptionId =
    isSlashMenuVisible && filteredCommands[safeSlashIndex]
      ? `slash-option-${filteredCommands[safeSlashIndex]!.name}`
      : null;
  useEffect(() => {
    if (!activeSlashOptionId) {
      return;
    }
    const option = document.getElementById(activeSlashOptionId);
    if (option && typeof option.scrollIntoView === "function") {
      option.scrollIntoView({ block: "nearest" });
    }
  }, [activeSlashOptionId]);

  // A dismissed (Esc) slash token stays dismissed only while the caret remains in it.
  useEffect(() => {
    if (dismissedSlashStart !== null && caretSlashToken?.start !== dismissedSlashStart) {
      setDismissedSlashStart(null);
    }
  }, [caretSlashToken?.start, dismissedSlashStart]);

  const applySlashCommand = (name: string) => {
    const caret = promptEditorRef.current?.isFocused()
      ? promptEditorRef.current.getSelection().start
      : promptCaret;
    const token = findSlashTokenAtCaret(promptInput, caret);
    let baseText = promptInput;
    let insertAt = caret;
    if (!token && caret > 0 && !/\s/.test(promptInput[caret - 1]!)) {
      // Opened from the "/" button mid-word: keep the new command as its own word.
      baseText = `${promptInput.slice(0, caret)} ${promptInput.slice(caret)}`;
      insertAt = caret + 1;
    }
    const completion = applySlashCompletion(
      baseText,
      token ?? { start: insertAt, end: insertAt },
      name
    );
    setPromptInput(completion.value);
    setPromptCaret(completion.caret);
    if (activeSessionId) {
      writeSessionDraft(activeSessionId, completion.value);
    }
    setSlashMenuOpen(false);
    requestAnimationFrame(() => {
      const el = promptEditorRef.current;
      if (!el) {
        return;
      }
      el.focus();
      el.setSelectionRange(completion.caret, completion.caret);
    });
  };

  useEffect(() => {
    if (!pendingJumpMessageId || !activeSessionId) {
      return;
    }
    const container = scrollContainerRef.current;
    if (!container) {
      return;
    }
    const escapedId =
      typeof CSS !== "undefined" && typeof CSS.escape === "function"
        ? CSS.escape(pendingJumpMessageId)
        : pendingJumpMessageId.replace(/"/g, '\\"');
    const targetEl = container.querySelector(`[data-turn-message-id="${escapedId}"]`);
    if (targetEl && typeof targetEl.scrollIntoView === "function") {
      targetEl.scrollIntoView({ behavior: "smooth", block: "center" });
      setPendingJumpMessageId(null);
    }
  }, [pendingJumpMessageId, activeSessionId, messages, scrollContainerRef]);

  /** Scroll to the closest user prompt above the current viewport (escapes long open sections). */
  const jumpToPreviousUserMessage = () => {
    const container = scrollContainerRef.current;
    if (!container) {
      return;
    }
    const containerTop = container.getBoundingClientRect().top;
    const prompts = Array.from(container.querySelectorAll<HTMLElement>("[data-user-turn]"));
    let target: HTMLElement | null = null;
    for (const el of prompts) {
      if (el.getBoundingClientRect().top < containerTop - 8) {
        target = el;
      } else {
        break;
      }
    }
    const destination = target ?? prompts[0] ?? null;
    if (destination && typeof destination.scrollIntoView === "function") {
      destination.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  };

  const handleUpdateActiveSession = async (patch: {
    repoName?: string | null;
    mode?: SessionMode;
    attachedResources?: AttachedResource[];
    model?: string | null;
    effort?: ReasoningEffort | null;
    acpConfig?: Record<string, string>;
  }): Promise<SessionRecord | null> => {
    if (!activeSession || isSending || isUpdatingSession) {
      return null;
    }
    setWorkspaceError(null);
    setIsUpdatingSession(true);
    try {
      const updated = await updateSession(activeSession.id, patch);
      setSessions((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
      return updated;
    } catch (error) {
      setWorkspaceError(error instanceof Error ? error.message : "Failed to update session");
      return null;
    } finally {
      setIsUpdatingSession(false);
    }
  };

  /** Plan 22: allowed mid-turn, since switching to Auto is how you stop the prompts. */
  const handleSetAutonomy = async (autonomy: SessionAutonomy) => {
    if (!activeSession) {
      return;
    }
    setWorkspaceError(null);
    try {
      const updated = await updateSession(activeSession.id, { autonomy });
      setSessions((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
    } catch (error) {
      setWorkspaceError(error instanceof Error ? error.message : "Failed to change autonomy");
    }
  };

  const handleAttachActive = (resource: AttachedResource) => {
    if (!activeSession) {
      return;
    }
    if (activeSession.attachedResources.some((item) => isSameResource(item, resource))) {
      return;
    }
    void handleUpdateActiveSession({
      attachedResources: [...activeSession.attachedResources, resource]
    });
  };

  const handleRemoveActiveAttachment = (resource: AttachedResource) => {
    if (!activeSession) {
      return;
    }
    void handleUpdateActiveSession({
      attachedResources: activeSession.attachedResources.filter(
        (item) => !isSameResource(item, resource)
      )
    });
  };

  const handleApprovePlanAndExecute = async () => {
    if (!activeSession || activeSession.repoName === null || isSending || isUpdatingSession) {
      return;
    }
    const updated = await handleUpdateActiveSession({ mode: "execute" });
    if (!updated) {
      return;
    }
    setTurnError(null);
    setStreamingText("");
    resetLiveActivity();
    setIsSending(true);
    pinToBottom();
    try {
      const result = await sendSessionMessage(updated.id, APPROVE_PLAN_PROMPT);
      if (activeSessionIdRef.current === updated.id) {
        setMessages((prev) => upsertMessage(prev, result.userMessage));
      }
    } catch (error) {
      setTurnError(error instanceof Error ? error.message : "Failed to start execution turn");
      setIsSending(false);
    }
  };

  const handleCancelTurn = async () => {
    if (!activeSession || !isSending || isCancelling) {
      return;
    }
    setIsCancelling(true);
    try {
      await cancelSessionTurn(activeSession.id);
    } catch (error) {
      setTurnError(error instanceof Error ? error.message : "Failed to cancel turn");
      setIsCancelling(false);
    }
  };
  handleCancelTurnRef.current = handleCancelTurn;

  const handleResolveApproval = async (approvalId: string, decision: ApprovalDecision) => {
    if (!activeSession) {
      return;
    }
    setResolvingPromptIds((prev) => ({ ...prev, [approvalId]: true }));
    try {
      const updated = await resolveSessionApproval(activeSession.id, approvalId, decision);
      setPendingApprovals((prev) => prev.filter((item) => item.id !== updated.id));
      const label = formatApprovalReceiptLabel(updated);
      updateLiveActivity((prev) => ({
        ...prev,
        receipts: upsertReceipt(prev.receipts, {
          id: updated.id,
          kind: "approval",
          label,
          ...(updated.decision ? { decision: updated.decision } : {})
        })
      }));
    } catch (error) {
      setTurnError(error instanceof Error ? error.message : "Failed to submit approval");
    } finally {
      setResolvingPromptIds((prev) => ({ ...prev, [approvalId]: false }));
    }
  };

  const handleDenyAndInstruct = async (approvalId: string, instruction: string) => {
    const trimmed = instruction.trim();
    if (!activeSession || !trimmed) {
      return;
    }
    pendingFollowUpRef.current = { sessionId: activeSession.id, instruction: trimmed };
    setHasPendingFollowUp(true);
    await handleResolveApproval(approvalId, "deny");
  };

  const handleAnswerQuestion = async (questionId: string, answer: AnswerQuestionRequest) => {
    if (!activeSession) {
      return;
    }
    setResolvingPromptIds((prev) => ({ ...prev, [questionId]: true }));
    try {
      const updated = await answerSessionQuestion(activeSession.id, questionId, answer);
      setPendingQuestions((prev) => prev.filter((item) => item.id !== updated.id));
      updateLiveActivity((prev) => ({
        ...prev,
        receipts: upsertReceipt(prev.receipts, {
          id: updated.id,
          kind: "question",
          label: "Answered clarification"
        })
      }));
    } catch (error) {
      setTurnError(error instanceof Error ? error.message : "Failed to submit answer");
    } finally {
      setResolvingPromptIds((prev) => ({ ...prev, [questionId]: false }));
    }
  };

  const showApprovePlanCta = Boolean(
    activeSession &&
      activeSession.repoName !== null &&
      activeSession.mode === "plan" &&
      !isSending &&
      !isUpdatingSession &&
      messages.at(-1)?.role === "assistant" &&
      pendingApprovals.length === 0 &&
      pendingQuestions.length === 0
  );

  const contextThreshold =
    contextUsage === null
      ? "normal"
      : contextUsage.percent >= 90
        ? "critical"
        : contextUsage.percent >= 75
          ? "warning"
          : "normal";
  const supportsCompactCommand = availableCommands.some((cmd) => cmd.name === "compact");

  const handleCopyMessage = useCallback((messageId: string, text: string) => {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopiedMessageId(messageId);
      setTimeout(() => {
        setCopiedMessageId((current) => (current === messageId ? null : current));
      }, 1800);
    });
  }, []);

  const handleRetryMessage = useCallback(
    async (userMessageId: string) => {
      const targetSessionId = activeSessionIdRef.current;
      if (!targetSessionId || isSendingRef.current) {
        return;
      }
      setTurnError(null);
      setStreamingText("");
      resetLiveActivity();
      setIsRetryingOrReverting(true);
      setIsSending(true);
      pinToBottom();

      try {
        const result = await retrySessionMessage(targetSessionId, userMessageId);
        if (activeSessionIdRef.current !== targetSessionId) {
          return;
        }
        if (result.removedMessageIds.length > 0) {
          const removedSet = new Set(result.removedMessageIds);
          setMessages((prev) => prev.filter((msg) => !removedSet.has(msg.id)));
          setTurnActivitiesByMessageId((prev) => {
            const next = { ...prev };
            for (const id of removedSet) {
              delete next[id];
            }
            return next;
          });
          setTurnUsages((prev) =>
            prev.filter((usage) => !usage.messageId || !removedSet.has(usage.messageId))
          );
        }
      } catch (error) {
        if (activeSessionIdRef.current === targetSessionId) {
          setTurnError(error instanceof Error ? error.message : "Failed to retry message");
          setIsSending(false);
        }
      } finally {
        setIsRetryingOrReverting(false);
      }
    },
    [pinToBottom, resetLiveActivity]
  );

  const handleRevertMessage = useCallback(async (userMessageId: string) => {
    const targetSessionId = activeSessionIdRef.current;
    if (!targetSessionId || isSendingRef.current) {
      return;
    }
    setTurnError(null);
    setIsRetryingOrReverting(true);

    try {
      const result = await revertSessionMessage(targetSessionId, userMessageId);
      if (activeSessionIdRef.current !== targetSessionId) {
        return;
      }
      if (result.removedMessageIds.length > 0) {
        const removedSet = new Set(result.removedMessageIds);
        setMessages((prev) => prev.filter((msg) => !removedSet.has(msg.id)));
        setTurnActivitiesByMessageId((prev) => {
          const next = { ...prev };
          for (const id of removedSet) {
            delete next[id];
          }
          return next;
        });
        setTurnUsages((prev) =>
          prev.filter((usage) => !usage.messageId || !removedSet.has(usage.messageId))
        );
      }

      const currentInput = promptInputRef.current;
      const nextText =
        currentInput.trim().length > 0 && result.restoredContent.trim().length > 0
          ? `${result.restoredContent}\n\n${currentInput}`
          : result.restoredContent || currentInput;
      setPromptInput(nextText);
      writeSessionDraft(targetSessionId, nextText);

      const previousDrafts = draftImagesRef.current;
      const nextDrafts: DraftImageUpload[] = [];
      const seenIds = new Set<string>();
      for (const att of result.restoredAttachments) {
        if (!seenIds.has(att.id)) {
          seenIds.add(att.id);
          nextDrafts.push({
            localId: `reverted-${att.id}`,
            filename: att.filename,
            previewUrl: att.url,
            originalBytes: att.sizeBytes,
            optimizedBytes: att.sizeBytes,
            wasOptimized: false,
            status: "ready",
            attachment: att
          });
        }
      }
      const keptLocalIds = new Set<string>();
      for (const item of previousDrafts) {
        if (
          nextDrafts.length < CLIENT_MAX_IMAGES_PER_MESSAGE &&
          item.status === "ready" &&
          item.attachment &&
          !seenIds.has(item.attachment.id)
        ) {
          seenIds.add(item.attachment.id);
          keptLocalIds.add(item.localId);
          nextDrafts.push(item);
        }
      }
      for (const item of previousDrafts) {
        if (!keptLocalIds.has(item.localId)) {
          revokeDraftBlobUrl(item.previewUrl);
        }
      }
      setDraftImages(nextDrafts.slice(0, CLIENT_MAX_IMAGES_PER_MESSAGE));
      setImageUploadError(null);
      promptEditorRef.current?.focus();
    } catch (error) {
      if (activeSessionIdRef.current === targetSessionId) {
        setTurnError(error instanceof Error ? error.message : "Failed to revert message");
      }
    } finally {
      setIsRetryingOrReverting(false);
    }
  }, [revokeDraftBlobUrl]);

  const handleLoadEarlierMessages = useCallback(async () => {
    if (!activeSessionId || isLoadingEarlier || messages.length === 0) {
      return;
    }
    const oldestMessageId = messages[0]?.id;
    if (!oldestMessageId) {
      return;
    }
    setIsLoadingEarlier(true);
    try {
      const older = await fetchSessionDetail(activeSessionId, {
        limit: INITIAL_MESSAGE_PAGE_LIMIT,
        beforeMessageId: oldestMessageId
      });
      if (activeSessionIdRef.current !== activeSessionId) {
        return;
      }
      setMessages((prev) => mergeMessages(prev, older.messages));
      if (older.turnActivities) {
        setTurnActivitiesByMessageId((prev) => ({
          ...older.turnActivities,
          ...prev
        }));
      }
      setHasMoreMessages(Boolean(older.hasMoreMessages));
    } catch (error) {
      setTurnError(error instanceof Error ? error.message : "Failed to load earlier messages");
    } finally {
      setIsLoadingEarlier(false);
    }
  }, [activeSessionId, isLoadingEarlier, messages]);

  const handleOpenExplorerFile = useCallback((target: ExplorerFileTarget) => {
    setExplorerToast(null);
    const currentSession = sessionsRef.current.find((s) => s.id === activeSessionIdRef.current);
    let resolvedTarget: ExplorerFileTarget = target;
    if (currentSession && !currentSession.repoName && target.zone === "context") {
      const hasContextAttachment = currentSession.attachedResources.some(
        (res) => res.zone === "context"
      );
      if (!hasContextAttachment && currentSession.attachedResources.length > 0) {
        const firstAttached = currentSession.attachedResources[0]!;
        if (firstAttached.zone === "uploaded_documents") {
          resolvedTarget = { ...target, zone: "uploaded_documents" };
        } else if (firstAttached.zone === "repos") {
          const attachedRepoName = firstAttached.path.split("/")[0];
          resolvedTarget = {
            ...target,
            zone: "repos",
            ...(attachedRepoName ? { repoName: attachedRepoName } : {})
          };
        }
      }
    }
    setEditorTarget({
      ...resolvedTarget,
      mode: resolvedTarget.mode ?? "code",
      requestId: Date.now()
    });
    setActiveRailTab("files");
    setMainView("editor");
    if (typeof window !== "undefined" && window.innerWidth < 1024) {
      setSidebarOpen(false);
    }
  }, []);

  const handleSelectRailTab = (tab: ActivityRailTab) => {
    if (tab === "documents") {
      setDocumentLibraryInitialFilter(undefined);
      setDocumentLibraryOpen(true);
      return;
    }
    if (tab === "provider") {
      setProviderInspectorTab("overview");
      setProviderInspectorOpen(true);
      return;
    }
    setActiveRailTab(tab);
    setSidebarOpen(true);
    if (tab === "sessions") {
      setMainView("chat");
      return;
    }
    if (tab === "brain") {
      if (selectedBrainNoteId) {
        setMainView("brain");
      }
      return;
    }
    if ((tab === "files" || tab === "source-control") && activeSession) {
      setMainView("editor");
      if (tab === "files" && activeSession.repoName) {
        void syncRepository(activeSession.repoName, { allowAutoPull: false });
      }
    }
  };

  const handleOpenBrainNote = useCallback((noteId: string) => {
    setSelectedBrainNoteId(noteId);
    setActiveRailTab("brain");
    setMainView("brain");
  }, []);

  const handleOpenSessionMessage = useCallback(
    (sessionId: string, messageId: string | null) => {
      selectSession(sessionId);
      setActiveRailTab("sessions");
      setMainView("chat");
      if (messageId) {
        setPendingJumpMessageId(messageId);
      }
    },
    [selectSession]
  );

  // Plan 48 D6: Ask Brain is a plan-mode chat that reads all memory (`memoryAccess: "all"`).
  // The question is sent before the session opens, so its turn and memory brief start at once.
  const handleAskBrain = useCallback(
    async (question: string) => {
      if (isCreatingSession) return;
      setWorkspaceError(null);
      setIsCreatingSession(true);
      try {
        const created = await createSession({
          repoName: null,
          providerId: selectedProviderId,
          mode: "plan",
          autoBrief: true,
          memoryAccess: "all",
          attachedResources: [{ zone: "uploaded_documents", path: "notes", kind: "directory" }],
          title: "Ask Brain"
        });
        setSessions((prev) => [created, ...prev.filter((s) => s.id !== created.id)]);
        await sendSessionMessage(created.id, question);
        markSessionBlank(created.id, false);
        selectSession(created.id);
        setActiveRailTab("sessions");
        setMainView("chat");
      } catch (err) {
        setWorkspaceError(err instanceof Error ? err.message : "Failed to start Ask Brain session");
      } finally {
        setIsCreatingSession(false);
      }
    },
    [isCreatingSession, selectedProviderId, markSessionBlank, selectSession]
  );

  const handleSaveMessageToBrain = useCallback(
    (message: ChatMessage) => {
      if (!activeSession) return;
      const headingMatch = /^\s*#{1,3}\s+(.+)$/m.exec(message.content);
      const suggestedTitle = headingMatch?.[1]?.trim() || activeSession.title;
      setBrainCaptureDraft({
        key: Date.now(),
        title: suggestedTitle,
        content: message.content,
        kind: "decision",
        repos: activeSession.repoName ? [activeSession.repoName] : [],
        derivedFrom: [`session:${activeSession.id}#${message.id}`]
      });
      setActiveRailTab("brain");
      setSidebarOpen(true);
    },
    [activeSession]
  );

  const dirtyCount =
    activeSession?.repoName && repoSyncStatus?.repoName === activeSession.repoName
      ? repoSyncStatus.files.length
      : 0;

  const visibleOriginSessions = sessions.filter((s) => !blankSessionIds.has(s.id));
  const manualSessionCount = visibleOriginSessions.filter((s) => s.origin !== "auto").length;
  const autoSessionCount = visibleOriginSessions.filter((s) => s.origin === "auto").length;
  const hasBlockedAutoSession = visibleOriginSessions.some(
    (s) => s.origin === "auto" && s.taskState === "blocked"
  );
  const hasRunningAutoSession = visibleOriginSessions.some(
    (s) => s.origin === "auto" && (s.taskState === "running" || s.taskState === "retrying")
  );

  const listedSessions = sessions.filter(
    (s) =>
      !blankSessionIds.has(s.id) &&
      (sessionOriginFilter === "all" ||
        (sessionOriginFilter === "auto" ? s.origin === "auto" : s.origin !== "auto") ||
        // The open session always stays visible.
        s.id === activeSessionId)
  );
  const filteredSessions = sessionSearch.trim()
    ? listedSessions.filter(
        (s) =>
          s.title.toLowerCase().includes(sessionSearch.trim().toLowerCase()) ||
          (s.repoName ?? "read-only").toLowerCase().includes(sessionSearch.trim().toLowerCase())
      )
    : listedSessions;
  const pinnedSessions = filteredSessions.filter((s) => Boolean(s.pinnedAt));
  const unpinnedSessions = filteredSessions.filter((s) => !s.pinnedAt);

  const renderMessageTurns = () => {
        const usageByMessageId = pairTurnUsages(messages, turnUsages);
        let latestUserMessageId: string | null = null;
        for (let i = messages.length - 1; i >= 0; i -= 1) {
          const candidate = messages[i]!;
          if (candidate.role === "user") {
            latestUserMessageId = candidate.id;
            break;
          }
        }

        return messages.map((msg, idx) => {
          const turnUsage = usageByMessageId.get(msg.id) ?? null;
          const isLatestUserTurn = msg.role === "user" && msg.id === latestUserMessageId;
          const isLatestAssistantTurn =
            msg.role === "assistant" && idx === messages.length - 1;
          const nextMessage = messages[idx + 1];
          const hasFollowingAssistantReply =
            msg.role === "user" && nextMessage?.role === "assistant";
          const pairedAssistantUsage =
            hasFollowingAssistantReply && nextMessage
              ? (usageByMessageId.get(nextMessage.id) ?? null)
              : null;
          const hasErrorAssistantReply = Boolean(
            hasFollowingAssistantReply &&
              nextMessage &&
              isAssistantErrorReply(nextMessage, pairedAssistantUsage)
          );
          const laterMessageCount =
            msg.role === "user" && !isLatestUserTurn
              ? Math.max(0, messages.length - 1 - idx)
              : 0;
          let pairedUserMessageId: string | null = null;
          if (msg.role === "assistant") {
            for (let j = idx - 1; j >= 0; j -= 1) {
              if (messages[j]!.role === "user") {
                pairedUserMessageId = messages[j]!.id;
                break;
              }
            }
          }

          const messageOutputFiles =
            msg.role === "assistant" ? outputFilesByMessageId.get(msg.id) : undefined;
          return (
            <Fragment key={msg.id}>
            <MessageTurnItem
              message={msg}
              turnActivity={turnActivitiesByMessageId[msg.id]}
              turnUsage={turnUsage}
              repoName={activeSession?.repoName ?? null}
              copied={copiedMessageId === msg.id}
              onCopy={handleCopyMessage}
              onOpenExplorerFile={handleOpenExplorerFile}
              isLatestUserTurn={isLatestUserTurn}
              isLatestAssistantTurn={isLatestAssistantTurn}
              hasTurnError={Boolean(turnError)}
              hasErrorAssistantReply={hasErrorAssistantReply}
              hasFollowingAssistantReply={hasFollowingAssistantReply}
              laterMessageCount={laterMessageCount}
              isSending={isSending}
              isRetrying={isRetryingOrReverting}
              isReverting={isRetryingOrReverting}
              pairedUserMessageId={pairedUserMessageId}
              onRetry={(targetUserMessageId) =>
                void handleRetryMessage(targetUserMessageId)
              }
              onRevert={(targetUserMessageId) =>
                void handleRevertMessage(targetUserMessageId)
              }
              onSaveToBrain={
                msg.role === "assistant" ? handleSaveMessageToBrain : undefined
              }
            />
            {messageOutputFiles ? (
              <OutputFileChips
                files={messageOutputFiles}
                onOpenLibrary={() => setArtifactsOpen(true)}
              />
            ) : null}
            </Fragment>
          );
        });
  };

  return (
    <section
      data-testid="chat-workspace"
      data-read-mode={readMode ? "true" : undefined}
      className={`relative flex min-h-0 flex-1 flex-col overflow-hidden bg-zinc-950/60 lg:flex-row ${
        readMode ? "" : "rounded-2xl border border-zinc-800/90"
      }`}
    >
      {sidebarOpen && (
        <div
          data-testid="sidebar-backdrop"
          aria-hidden="true"
          className="fixed inset-0 z-40 bg-black/35 lg:hidden"
          onClick={() => setSidebarOpen(false)}
        />
      )}

      <div
        data-testid="sidebar-drawer"
        className={`${
          sidebarOpen
            ? "fixed inset-y-0 left-0 z-[45] flex w-[min(24rem,92vw)] shrink-0 bg-[#141416] pl-[env(safe-area-inset-left)] shadow-2xl lg:bg-transparent lg:pl-0 lg:static lg:z-auto lg:w-auto lg:shadow-none"
            : readMode
              ? "hidden"
              : "hidden lg:flex lg:shrink-0"
        }`}
      >
        <ActivityRail
          activeTab={activeRailTab}
          onSelectTab={handleSelectRailTab}
          dirtyFileCount={dirtyCount}
          hasActiveSession={Boolean(activeSession)}
        />

        {sidebarOpen && (
          <aside
            aria-label="Workspace sidebar"
            className="flex min-w-0 flex-1 flex-col gap-3 overflow-y-auto border-r border-zinc-800/80 bg-[#18181b] p-3 pt-[max(0.875rem,env(safe-area-inset-top))] pb-[max(0.875rem,env(safe-area-inset-bottom))] lg:w-72 lg:flex-none lg:bg-zinc-900/40 lg:pt-3 lg:pb-3"
          >
            {activeRailTab === "sessions" && (
              <>
                <div className="flex items-center justify-between gap-2 px-1">
                  <h2 className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                    Sessions
                  </h2>
                  <IconButton
                    label="Close sidebar"
                    tooltip="Close sidebar"
                    size="sm"
                    onClick={() => setSidebarOpen(false)}
                    className="lg:hidden"
                  >
                    <XIcon />
                  </IconButton>
                </div>

                {sessions.length > 5 && (
                  <input
                    type="search"
                    aria-label="Filter sessions"
                    value={sessionSearch}
                    onChange={(e) => setSessionSearch(e.target.value)}
                    placeholder="Filter conversations…"
                    className="min-h-8 w-full rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1 text-xs text-zinc-100 placeholder:text-zinc-500 focus:border-sky-500 focus:outline-none"
                  />
                )}
                {sessions.some((s) => s.origin === "auto") && (
                  <div
                    role="group"
                    aria-label="Session type"
                    className="flex w-full items-center gap-0.5 rounded-xl border border-zinc-800/90 bg-zinc-950/70 p-0.5 text-[11px]"
                  >
                    {(
                      [
                        {
                          id: "manual",
                          label: "Manual",
                          count: manualSessionCount,
                          activeClass: "bg-zinc-800 text-zinc-50 ring-1 ring-inset ring-zinc-700/80"
                        },
                        {
                          id: "auto",
                          label: "Auto",
                          count: autoSessionCount,
                          activeClass:
                            "bg-violet-500/20 text-violet-100 ring-1 ring-inset ring-violet-400/40"
                        },
                        {
                          id: "all",
                          label: "All",
                          count: visibleOriginSessions.length,
                          activeClass: "bg-zinc-800 text-zinc-50 ring-1 ring-inset ring-zinc-700/80"
                        }
                      ] as const
                    ).map((option) => {
                      const active = sessionOriginFilter === option.id;
                      return (
                        <button
                          key={option.id}
                          type="button"
                          aria-pressed={active}
                          onClick={() => setSessionOriginFilter(option.id)}
                          className={`flex min-h-7 flex-1 items-center justify-center gap-1 rounded-lg px-1.5 font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 ${
                            active
                              ? option.activeClass
                              : "text-zinc-400 hover:bg-zinc-900/80 hover:text-zinc-200"
                          }`}
                        >
                          {option.id === "manual" && <MessageSquareIcon className="h-3 w-3 shrink-0" />}
                          {option.id === "auto" && (
                            <ZapIcon
                              className={`h-3 w-3 shrink-0 ${
                                active ? "text-violet-200" : "text-violet-400/85"
                              }`}
                            />
                          )}
                          <span>{option.label}</span>
                          {option.id === "auto" && (hasBlockedAutoSession || hasRunningAutoSession) && (
                            <span
                              aria-hidden="true"
                              className={`h-1.5 w-1.5 shrink-0 rounded-full motion-safe:animate-pulse ${
                                hasBlockedAutoSession ? "bg-amber-400" : "bg-emerald-400"
                              }`}
                            />
                          )}
                          <span
                            className={`font-mono text-[10px] tabular-nums ${
                              option.id === "auto" ? "opacity-75" : "opacity-70"
                            }`}
                          >
                            {option.count}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}

                <div className="flex flex-1 flex-col gap-2 overflow-y-auto">
                  {filteredSessions.length === 0 ? (
                    <p className="px-1 text-xs text-zinc-400">
                      {listedSessions.length === 0
                        ? sessionOriginFilter === "auto"
                          ? "No auto sessions yet."
                          : "No sessions yet. Click + to create a session."
                        : "No matching sessions."}
                    </p>
                  ) : (
                    <div className="flex flex-col gap-1">
                      {[
                        { key: "pinned", label: "Pinned", items: pinnedSessions },
                        {
                          key: "recent",
                          label: pinnedSessions.length > 0 ? "Recent" : null,
                          items: unpinnedSessions
                        }
                      ].map((group) =>
                        group.items.length === 0 ? null : (
                          <div key={group.key} className="flex flex-col gap-1">
                            {group.label && (
                              <h3 className="px-1 pt-1 text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                                {group.label}
                              </h3>
                            )}
                            {group.items.map((session) => {
                              const isSelected = session.id === activeSessionId;
                              const timestamp = session.updatedAt || session.createdAt;
                              const hasPendingSessionAlert = notifications.some(
                                (item) =>
                                  item.sessionId === session.id &&
                                  ((item.kind === "approval_required" &&
                                    item.approval?.status === "pending") ||
                                    (item.kind === "question_required" &&
                                      item.question?.status === "pending"))
                              );
                              const hasUnreadResult =
                                !isSelected &&
                                notifications.some(
                                  (item) =>
                                    item.sessionId === session.id &&
                                    item.kind === "turn_done" &&
                                    item.status === "unread"
                                );
                              return (
                                <SessionListItem
                                  key={session.id}
                                  session={session}
                                  isSelected={isSelected}
                                  relativeLabel={formatRelativeTimeShort(timestamp, nowMs) || null}
                                  timestamp={timestamp}
                                  fullTimestamp={formatFullTimestamp(timestamp)}
                                  hasPendingAlert={hasPendingSessionAlert}
                                  taskState={session.origin === "auto" ? (session.taskState ?? null) : null}
                                  hasUnreadResult={hasUnreadResult}
                                  isBusy={isSelected && isSending}
                                  onSelect={() => selectSession(session.id)}
                                  onRename={(title) => handleRenameSession(session.id, title)}
                                  onTogglePin={() => handleToggleSessionPin(session)}
                                  onDelete={() => handleDeleteSession(session.id)}
                                  loadFootprint={() => fetchSessionFootprint(session.id)}
                                />
                              );
                            })}
                          </div>
                        )
                      )}
                    </div>
                  )}
                </div>
              </>
            )}

            {activeRailTab === "skills" && (
              <>
                <div className="flex items-center justify-between gap-2 px-1">
                  <h2 className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                    Skills
                  </h2>
                  <IconButton
                    label="Close sidebar"
                    tooltip="Close sidebar"
                    size="sm"
                    onClick={() => setSidebarOpen(false)}
                    className="lg:hidden"
                  >
                    <XIcon />
                  </IconButton>
                </div>
                <Suspense fallback={<p className="p-2 text-xs text-zinc-400">Loading skills…</p>}>
                  <SidebarSkillsSection
                    skills={activeProviderSkills}
                    hasActiveSession={Boolean(activeSession)}
                    onManageSkills={() => {
                      setProviderInspectorTab("skills");
                      setProviderInspectorOpen(true);
                    }}
                    onInsertSkill={(skillName) => {
                      const nextVal = `/${skillName} `;
                      setPromptInput(nextVal);
                      if (activeSessionId) {
                        writeSessionDraft(activeSessionId, nextVal);
                      }
                      promptEditorRef.current?.focus();
                    }}
                  />
                </Suspense>
              </>
            )}

            {activeRailTab === "files" && activeSession && (
              <Suspense
                fallback={<p className="p-2 text-xs text-zinc-400">Loading workspace files…</p>}
              >
                <WorkspaceFilesSidebar
                  repoName={activeSession.repoName}
                  attachedResources={activeSession.attachedResources}
                  activeFileKey={activeEditorFileKey}
                  refreshToken={gitRefreshToken}
                  onSelectFile={(target) => {
                    setExplorerToast(null);
                    setEditorTarget({
                      ...target,
                      mode: "code",
                      requestId: Date.now()
                    });
                    setMainView("editor");
                    if (typeof window !== "undefined" && window.innerWidth < 1024) {
                      setSidebarOpen(false);
                    }
                  }}
                  onCloseMobile={() => setSidebarOpen(false)}
                />
              </Suspense>
            )}

            {activeRailTab === "source-control" && activeSession && (
              <Suspense
                fallback={<p className="p-2 text-xs text-zinc-400">Loading source control…</p>}
              >
                <SourceControlSidebar
                  repoName={activeSession.repoName}
                  isTurnActive={isSending}
                  refreshToken={gitRefreshToken}
                  selectedDiffPath={activeDiffPath}
                  onSelectChangedFile={(filePath) => {
                    if (!activeSession.repoName) {
                      return;
                    }
                    setExplorerToast(null);
                    setEditorTarget({
                      zone: "repos",
                      repoName: activeSession.repoName,
                      path: filePath,
                      mode: "diff",
                      requestId: Date.now()
                    });
                    setMainView("editor");
                    if (typeof window !== "undefined" && window.innerWidth < 1024) {
                      setSidebarOpen(false);
                    }
                  }}
                  onAutoSelectFirstFile={(filePath) => {
                    if (!activeSession.repoName) {
                      return;
                    }
                    setEditorTarget((prev) =>
                      prev
                        ? prev
                        : {
                            zone: "repos",
                            repoName: activeSession.repoName!,
                            path: filePath,
                            mode: "diff",
                            requestId: Date.now()
                          }
                    );
                  }}
                  onStatusLoaded={(nextStatus) => {
                    setRepoSyncStatus((prev) =>
                      !prev || prev.repoName === nextStatus.repoName ? nextStatus : prev
                    );
                  }}
                  onCloseMobile={() => setSidebarOpen(false)}
                />
              </Suspense>
            )}

            {activeRailTab === "brain" && (
              <Suspense
                fallback={<p className="p-2 text-xs text-zinc-400">Loading Second Brain…</p>}
              >
                <BrainSidebar
                  selectedNoteId={selectedBrainNoteId}
                  refreshToken={brainRefreshToken}
                  captureDraft={brainCaptureDraft}
                  onConsumeCaptureDraft={() => setBrainCaptureDraft(null)}
                  onOpenBrainNote={(id) => handleOpenBrainNote(id)}
                  onOpenDocumentPath={() => {
                    setDocumentLibraryInitialFilter("brain");
                    setDocumentLibraryOpen(true);
                  }}
                  onAskBrain={handleAskBrain}
                  onCloseMobile={() => setSidebarOpen(false)}
                  onNoteMutated={() => setBrainRefreshToken((prev) => prev + 1)}
                />
              </Suspense>
            )}
          </aside>
        )}
      </div>

      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
        <div
          data-testid="chat-header"
          data-chrome-overlay={readMode && chromeAutoHide ? "" : undefined}
          aria-hidden={readMode && chromeAutoHide && !chromeRevealed ? true : undefined}
          style={readMode && chromeAutoHide ? { top: chromeOffset } : undefined}
          className={`flex items-start justify-between gap-2 border-b border-zinc-800/80 px-3 py-2 sm:px-3.5 sm:py-2.5 ${
            readMode && chromeAutoHide
              ? `absolute inset-x-0 z-[32] bg-zinc-950 shadow-xl transition-[transform,visibility,top] duration-200 ${
                  chromeRevealed ? "visible translate-y-0" : "invisible -translate-y-full"
                }`
              : "bg-zinc-950/80"
          }`}
        >
          <div className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-x-2 gap-y-1.5">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <IconButton
                label="Toggle sidebar"
                tooltip={
                  sidebarOpen ? "Hide sidebar (⌘B / Ctrl+B)" : "Show sidebar (⌘B / Ctrl+B)"
                }
                aria-expanded={sidebarOpen}
                data-chrome-no-pin=""
                active={sidebarOpen}
                onClick={() => setSidebarOpen((prev) => !prev)}
              >
                <PanelLeftIcon />
              </IconButton>

              {activeSession ? (
                <>
                  <h2 className="min-w-0 max-w-[12rem] truncate text-sm font-semibold text-zinc-100 sm:max-w-[18rem]" title={activeSession.title}>
                    {activeSession.title}
                  </h2>
                  {activeSession.origin === "auto" && (
                    <span
                      data-testid="active-session-auto-badge"
                      className="inline-flex shrink-0 items-center gap-1 rounded-full border border-violet-400/35 bg-violet-500/15 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-violet-200"
                    >
                      <ZapIcon className="h-3 w-3 text-violet-300" />
                      Auto
                    </span>
                  )}
                  {providers.length > 1 && activeAgentBadgeLabel && (
                    <span
                      data-testid="session-agent-badge"
                      title={activeAgentBadgeLabel}
                      className="hidden max-w-[14rem] shrink-0 truncate rounded-full border border-zinc-800 bg-zinc-900 px-2 py-0.5 font-mono text-[10px] text-zinc-300 sm:inline"
                    >
                      {activeAgentBadgeLabel}
                    </span>
                  )}
                  <button
                    type="button"
                    aria-label={
                      mobileHeaderControlsOpen ? "Hide workspace controls" : "Show workspace controls"
                    }
                    aria-expanded={mobileHeaderControlsOpen}
                    onClick={() => setMobileHeaderControlsOpen((prev) => !prev)}
                    className="inline-flex min-h-8 items-center gap-1 rounded-lg border border-zinc-800 bg-zinc-900 px-2 py-1 text-[11px] font-medium text-zinc-300 transition hover:border-zinc-700 hover:text-zinc-100 sm:hidden"
                  >
                    <span className="max-w-20 truncate">{activeSession.repoName ?? "Workspace"}</span>
                    {mobileHeaderControlsOpen ? (
                      <ChevronUpIcon className="h-3 w-3 shrink-0" />
                    ) : (
                      <ChevronDownIcon className="h-3 w-3 shrink-0" />
                    )}
                  </button>
                  <div
                    className={
                      mobileHeaderControlsOpen
                        ? "flex w-full flex-wrap items-center gap-1.5 sm:contents"
                        : "hidden sm:contents"
                    }
                  >
                    <WorkspaceScopePopover
                      repoName={activeSession.repoName}
                      repos={repos}
                      attachedResources={activeSession.attachedResources}
                      repoSyncStatus={repoSyncStatus}
                      isSyncingRepo={isSyncingRepo}
                      syncNotice={syncNotice}
                      disabled={isSending || isUpdatingSession}
                      open={workspaceScopeOpen}
                      onOpenChange={setWorkspaceScopeOpen}
                      showPicker={workspacePickerOpen}
                      onShowPickerChange={setWorkspacePickerOpen}
                      onChangeRepo={(nextRepo) => {
                        void handleUpdateActiveSession({ repoName: nextRepo });
                      }}
                      onSyncRepo={() => {
                        if (activeSession.repoName) {
                          void syncRepository(activeSession.repoName, {
                            force: true,
                            allowAutoPull: !isSending,
                            showErrors: true
                          });
                        }
                      }}
                      onAttachResource={handleAttachActive}
                      onRemoveResource={handleRemoveActiveAttachment}
                      onOpenResource={(resource) => {
                        setEditorTarget({
                          zone: resource.zone,
                          ...(resource.zone === "repos" && activeSession.repoName
                            ? { repoName: activeSession.repoName }
                            : {}),
                          path: resource.path,
                          mode: "code",
                          requestId: Date.now()
                        });
                        setActiveRailTab("files");
                        setMainView("editor");
                      }}
                    />
                    {!onStreamStatusChange && streamStatus === "reconnecting" && (
                      <span
                        role="status"
                        className="inline-flex items-center gap-1.5 rounded-full border border-amber-500/40 bg-amber-950/40 px-2.5 py-0.5 text-[11px] font-medium text-amber-200 tabular-nums"
                      >
                        <span className="h-1.5 w-1.5 rounded-full bg-amber-400 motion-safe:animate-pulse" />
                        Reconnecting{reconnectingAfterId ? ` from #${reconnectingAfterId}` : "…"}
                      </span>
                    )}
                  </div>
                </>
              ) : (
                <span className="text-xs text-zinc-400">Select or create a session to begin</span>
              )}
            </div>

            {(contextUsage || activeSession) && (
              <div
                className={
                  mobileHeaderControlsOpen
                    ? "flex w-full flex-wrap items-center gap-1.5 sm:w-auto"
                    : "hidden sm:flex sm:flex-wrap sm:items-center sm:gap-1.5"
                }
              >
                {contextUsage && (
                  <div
                    aria-label="Context window usage"
                    data-threshold={contextThreshold}
                    className={`inline-flex min-h-10 items-center gap-1.5 rounded-full border px-2.5 py-0.5 font-mono text-[11px] tabular-nums sm:min-h-8 ${
                      contextThreshold === "critical"
                        ? "border-rose-500/50 bg-rose-950/40 text-rose-200"
                        : contextThreshold === "warning"
                          ? "border-amber-500/50 bg-amber-950/40 text-amber-200"
                          : "border-zinc-800 bg-zinc-900 text-zinc-300"
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => {
                        setProviderInspectorTab("usage");
                        setProviderInspectorOpen(true);
                      }}
                      title="Inspect provider quotas and context usage"
                      className="cursor-pointer transition hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
                    >
                      {formatCompactTokens(contextUsage.used)} / {formatCompactTokens(contextUsage.size)}{" "}
                      · {contextUsage.percent}%
                    </button>
                    {contextThreshold !== "normal" && supportsCompactCommand && (
                      <button
                        type="button"
                        aria-label="Compact context"
                        disabled={isSending}
                        onClick={() => void sendPromptText("/compact")}
                        className="min-h-8 rounded border border-current/40 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide transition hover:bg-white/10 focus-visible:ring-2 focus-visible:ring-sky-400 disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-6"
                      >
                        Compact
                      </button>
                    )}
                  </div>
                )}

                {activeSession?.repoName && (
                  <VerifyButton
                    disabled={isSending}
                    onVerify={async (kind) => {
                      await startVerification(activeSession.id, kind);
                    }}
                  />
                )}

                {activeSession && (
                  <button
                    type="button"
                    onClick={() => setArtifactsOpen(true)}
                    className="min-h-11 rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1 text-xs font-medium text-zinc-300 transition hover:border-zinc-700 hover:text-zinc-100 focus-visible:ring-2 focus-visible:ring-sky-400 sm:min-h-8"
                  >
                    {sessionArtifactCount > 0 ? `Artifacts (${sessionArtifactCount})` : "Artifacts"}
                  </button>
                )}
              </div>
            )}
          </div>

          <div data-testid="chat-header-pinned-actions" className="flex shrink-0 items-center gap-1.5">
            <button
              ref={notificationBellRef}
              type="button"
              aria-label="Notifications"
              aria-expanded={notificationsOpen}
              title="Notifications"
              onClick={() => setNotificationsOpen((prev) => !prev)}
              className={`relative inline-flex min-h-10 min-w-10 items-center justify-center rounded-lg border transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 sm:min-h-8 sm:min-w-8 ${
                notificationsOpen
                  ? "border-zinc-600 bg-zinc-800 text-zinc-100"
                  : "border-zinc-800 bg-zinc-900 text-zinc-300 hover:border-zinc-700 hover:text-zinc-100"
              }`}
            >
              <BellIcon />
              {pendingApprovalCount > 0 ? (
                <span
                  aria-label={`${pendingApprovalCount} pending approvals`}
                  className="absolute -top-1 -right-1 flex min-w-4 items-center justify-center rounded-full bg-amber-500 px-1 text-[10px] font-bold text-zinc-950 tabular-nums motion-safe:animate-pulse"
                >
                  {pendingApprovalCount > 9 ? "9+" : pendingApprovalCount}
                </span>
              ) : notificationUnreadCount > 0 ? (
                <span
                  aria-label={`${notificationUnreadCount} unread notifications`}
                  className="absolute -top-1 -right-1 flex min-w-4 items-center justify-center rounded-full bg-sky-500 px-1 text-[10px] font-bold text-zinc-950 tabular-nums"
                >
                  {notificationUnreadCount > 9 ? "9+" : notificationUnreadCount}
                </span>
              ) : null}
            </button>

            {activeSession && mainView === "chat" && (
              <>
                {readMode && onToggleToolbarPinned && (
                  <IconButton
                    label={toolbarPinned ? "Auto-hide toolbar" : "Pin toolbar"}
                    tooltip={
                      toolbarPinned
                        ? "Auto-hide toolbar: reveal it from the top edge"
                        : "Pin toolbar: keep the header always visible"
                    }
                    active={toolbarPinned}
                    aria-pressed={toolbarPinned}
                    onClick={onToggleToolbarPinned}
                  >
                    <PanelTopIcon />
                  </IconButton>
                )}
                {wideMode && (
                  <IconButton
                    label={splitView ? "Close split view" : "Split view"}
                    tooltip={
                      splitView
                        ? "Close split view"
                        : "Split view: read earlier messages beside the latest"
                    }
                    active={splitView}
                    aria-pressed={splitView}
                    onClick={toggleSplitView}
                  >
                    <ColumnsIcon />
                  </IconButton>
                )}
                <IconButton
                  label={wideMode ? "Exit read mode" : "Read mode"}
                  tooltip={
                    wideMode
                      ? "Exit read mode"
                      : "Read mode: full width, hides the sidebar and app header (Esc to leave)"
                  }
                  active={wideMode}
                  aria-pressed={wideMode}
                  onClick={toggleWideMode}
                >
                  {wideMode ? <ShrinkWideIcon /> : <ExpandWideIcon />}
                </IconButton>
              </>
            )}

            <IconButton
              label="New conversation"
              tooltip="New conversation (⌘⇧O / Ctrl+Shift+O)"
              onClick={() => setNewSessionOpen(true)}
            >
              <PlusIcon />
            </IconButton>
          </div>
        </div>

        {workspaceError && (
          <div
            role="alert"
            className="mx-3.5 mt-3 flex items-center justify-between gap-3 rounded-xl border border-rose-500/40 bg-rose-950/30 px-4 py-2.5 text-xs text-rose-200"
          >
            <span>{workspaceError}</span>
            <button
              type="button"
              aria-label="Dismiss workspace error"
              onClick={() => setWorkspaceError(null)}
              className="min-h-8 shrink-0 rounded-md border border-rose-400/40 px-2 py-0.5 text-[11px] font-medium text-rose-100 hover:bg-rose-500/20"
            >
              Dismiss
            </button>
          </div>
        )}

        {explorerToast && (
          <div
            role="status"
            className="mx-3.5 mt-3 flex items-center justify-between gap-3 rounded-xl border border-amber-500/40 bg-amber-950/30 px-4 py-2.5 text-xs text-amber-200"
          >
            <span>{explorerToast}</span>
            <button
              type="button"
              aria-label="Dismiss explorer notice"
              onClick={() => setExplorerToast(null)}
              className="min-h-8 shrink-0 rounded-md border border-amber-400/40 px-2 py-0.5 text-[11px] font-medium text-amber-100 hover:bg-amber-500/20"
            >
              Dismiss
            </button>
          </div>
        )}

        {mainView === "brain" && selectedBrainNoteId && (
          <Suspense
            fallback={
              <div className="flex flex-1 items-center justify-center p-8 text-xs text-zinc-400">
                Loading Brain note…
              </div>
            }
          >
            <BrainNoteView
              noteId={selectedBrainNoteId}
              hasActiveSession={Boolean(activeSession)}
              refreshToken={brainRefreshToken}
              onBack={() => {
                setMainView("chat");
                if (activeSession) {
                  setActiveRailTab("sessions");
                }
              }}
              onAttachToChat={(resource) => {
                if (activeSession) {
                  handleAttachActive(resource);
                  setMainView("chat");
                } else {
                  handleAttachDraft(resource);
                  setNewSessionOpen(true);
                }
              }}
              onOpenBrainNote={(id) => handleOpenBrainNote(id)}
              onOpenSessionMessage={handleOpenSessionMessage}
              onOpenInLibrary={() => {
                setDocumentLibraryInitialFilter("brain");
                setDocumentLibraryOpen(true);
              }}
              onMutated={() => setBrainRefreshToken((prev) => prev + 1)}
            />
          </Suspense>
        )}

        {activeSession ? (
          <>
            {mainView === "editor" && (
              <Suspense
                fallback={
                  <div className="flex flex-1 items-center justify-center p-8 text-xs text-zinc-400">
                    Loading workspace editor…
                  </div>
                }
              >
                <WorkspaceEditorView
                  repoName={activeSession.repoName}
                  attachedResources={activeSession.attachedResources}
                  isTurnActive={isSending}
                  refreshToken={gitRefreshToken}
                  target={editorTarget}
                  terminalOpen={terminalOpen}
                  onToggleTerminal={setTerminalOpen}
                  onBackToChat={() => {
                    setMainView("chat");
                    setActiveRailTab("sessions");
                  }}
                  onAttachToChat={handleAttachActive}
                  onFileSaved={() => setGitRefreshToken((prev) => prev + 1)}
                  onFileReverted={(nextStatus) => {
                    setRepoSyncStatus(nextStatus);
                    setGitRefreshToken((prev) => prev + 1);
                  }}
                  onFileNotFound={(message) => setExplorerToast(message)}
                  onActiveFileChange={(fileKey, diffPath) => {
                    setActiveEditorFileKey(fileKey);
                    setActiveDiffPath(diffPath);
                  }}
                />
              </Suspense>
            )}

            <div
              className={
                mainView === "chat"
                  ? `relative flex min-h-0 flex-1 flex-col justify-between gap-2.5 ${
                      readMode
                        ? chromeAutoHide
                          ? "p-2 pt-[max(0.5rem,env(safe-area-inset-top))] sm:gap-2 sm:px-3 sm:pb-2"
                          : "p-2 sm:gap-2 sm:px-3 sm:py-2"
                        : "p-2.5 sm:gap-3 sm:p-4"
                    }`
                  : "hidden"
              }
            >
            <div
              data-testid="chat-panes"
              className={`mx-auto flex min-h-0 w-full flex-1 gap-3 ${
                splitView ? "max-w-none flex-col md:flex-row" : wideMode ? "max-w-[100rem]" : "max-w-3xl"
              }`}
            >
            <div
              ref={scrollContainerRef}
              data-testid="chat-primary-pane"
              onScroll={handleScroll}
              className="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-y-contain pr-1"
            >
              <div ref={contentRef} data-session-images className="flex min-h-full flex-col gap-4">
                {hasMoreMessages && (
                  <div className="flex justify-center">
                    <button
                      type="button"
                      disabled={isLoadingEarlier}
                      onClick={() => void handleLoadEarlierMessages()}
                      className="min-h-9 rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-1 text-xs font-medium text-zinc-300 transition hover:border-zinc-700 hover:text-zinc-100 focus-visible:ring-2 focus-visible:ring-zinc-400 disabled:opacity-50"
                    >
                      {isLoadingEarlier ? "Loading earlier…" : "Load earlier messages"}
                    </button>
                  </div>
                )}

                {messages.length === 0 &&
                !liveActivity.thoughtText &&
                liveActivity.toolCalls.length === 0 &&
                liveActivity.receipts.length === 0 &&
                !streamingText ? (
                  <div className="my-auto py-12 text-center text-sm text-zinc-400">
                    Send a prompt to start this session.
                  </div>
                ) : (
                  renderMessageTurns()
                )}

                <LiveTurnView
                  liveActivity={liveActivity}
                  streamingText={streamingText}
                  isSending={isSending}
                  repoName={activeSession.repoName}
                  onOpenExplorerFile={handleOpenExplorerFile}
                />

                <QueuedMessageList
                  items={queuedMessages}
                  isTurnRunning={isSending}
                  busyId={queueBusyId}
                  onEdit={(item) => void handleEditQueued(item)}
                  onDelete={(item) => void handleDeleteQueued(item)}
                  onSendNow={(item) => void handleSendQueuedNow(item)}
                />
              </div>
            </div>

            {splitView && wideMode && (
              <section
                aria-label="Split view"
                data-testid="chat-split-pane"
                className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-xl border border-zinc-800 bg-zinc-900/40"
              >
                <div className="flex shrink-0 items-center justify-between gap-2 border-b border-zinc-800 px-3 py-1.5">
                  <span className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                    Reference view
                  </span>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => splitScrollRef.current?.scrollTo({ top: 0, behavior: "smooth" })}
                      className="min-h-7 rounded-md border border-zinc-800 px-2 text-[11px] text-zinc-300 hover:border-zinc-700 hover:text-zinc-100 focus-visible:ring-2 focus-visible:ring-sky-400"
                    >
                      ↑ Top
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        splitScrollRef.current?.scrollTo({
                          top: splitScrollRef.current.scrollHeight,
                          behavior: "smooth"
                        })
                      }
                      className="min-h-7 rounded-md border border-zinc-800 px-2 text-[11px] text-zinc-300 hover:border-zinc-700 hover:text-zinc-100 focus-visible:ring-2 focus-visible:ring-sky-400"
                    >
                      ↓ Bottom
                    </button>
                  </div>
                </div>
                <div
                  ref={splitScrollRef}
                  data-testid="chat-split-scroll"
                  className="min-h-0 flex-1 overflow-y-auto overscroll-y-contain p-3"
                >
                  <div data-session-images className="flex min-h-full flex-col gap-4">
                    {messages.length === 0 ? (
                      <div className="my-auto py-12 text-center text-sm text-zinc-400">
                        No messages yet.
                      </div>
                    ) : (
                      renderMessageTurns()
                    )}
                  </div>
                </div>
              </section>
            )}
            </div>


            <div className={`relative mx-auto flex w-full shrink-0 flex-col gap-2 pb-[max(0.25rem,env(safe-area-inset-bottom))] sm:gap-2.5 ${wideMode ? (splitView ? "max-w-none" : "max-w-[100rem]") : "max-w-3xl"}`}>
              {/* Floats above the composer: showing it must not resize the scroll pane mid-gesture (iOS stops the scroll). Read mode has room and skips it. */}
              {showJumpToLatest && !readMode && (
                <div
                  data-testid="jump-buttons"
                  className="pointer-events-none absolute inset-x-0 bottom-full z-10 mb-2 flex justify-end gap-1.5 sm:gap-2"
                >
                  <button
                    type="button"
                    aria-label="Jump to previous message"
                    onClick={jumpToPreviousUserMessage}
                    className="pointer-events-auto min-h-7 rounded-full border border-zinc-700 bg-[#1a1a1f]/95 px-2.5 py-0.5 text-[11px] font-medium text-zinc-200 shadow-lg transition hover:border-zinc-500 hover:text-white focus-visible:ring-2 focus-visible:ring-zinc-400 sm:min-h-9 sm:px-3 sm:py-1 sm:text-xs"
                  >
                    ↑ Previous message
                  </button>
                  <button
                    type="button"
                    aria-label="Jump to latest"
                    onClick={jumpToLatest}
                    className="pointer-events-auto min-h-7 rounded-full border border-zinc-700 bg-[#1a1a1f]/95 px-2.5 py-0.5 text-[11px] font-medium text-zinc-200 shadow-lg transition hover:border-zinc-500 hover:text-white focus-visible:ring-2 focus-visible:ring-zinc-400 sm:min-h-9 sm:px-3 sm:py-1 sm:text-xs"
                  >
                    ↓ Latest
                  </button>
                </div>
              )}

              {(() => {
                if (
                  !activeRepoName ||
                  repoSyncStatus?.repoName !== activeRepoName
                ) {
                  return null;
                }
                const ownPaths = new Set(sessionEditedPaths ?? []);
                const ownFiles = repoSyncStatus.files.filter(
                  (file) => ownPaths.has(file.path) || (file.oldPath ? ownPaths.has(file.oldPath) : false)
                );
                const reviewFiles = ownFiles.filter((file) => file.unstaged || file.untracked);
                if (reviewFiles.length === 0) {
                  return null;
                }
                const reviewSignature = reviewFiles
                  .map((file) => file.path)
                  .sort()
                  .join("\n");
                if (
                  activeSessionId &&
                  dismissedChangedFilesBySession[activeSessionId] === reviewSignature
                ) {
                  return null;
                }
                return (
                  <Suspense fallback={null}>
                    <ChangedFilesSummaryBar
                      repoName={activeRepoName}
                      files={ownFiles}
                      disabled={isSending || Boolean(repoSyncStatus.repoBusy)}
                      disabledReason={
                        !isSending && repoSyncStatus.repoBusy
                          ? "Another session is running on this repository. Changes can be accepted once it finishes."
                          : undefined
                      }
                      onOpenFileDiff={(filePath) => {
                        setEditorTarget({
                          zone: "repos",
                          repoName: activeRepoName,
                          path: filePath,
                          mode: "diff",
                          requestId: Date.now()
                        });
                        setActiveRailTab("source-control");
                        setMainView("editor");
                      }}
                      onAcceptAll={async () => {
                        const res = await stageGitFiles(
                          activeRepoName,
                          reviewFiles.map((file) => file.path)
                        );
                        setRepoSyncStatus(res.status);
                        setGitRefreshToken((prev) => prev + 1);
                      }}
                      onRejectAll={async () => {
                        // Only this session's files: other sessions share the working tree.
                        let lastStatus: GitRepoStatusResponse | null = null;
                        for (const file of reviewFiles) {
                          lastStatus = (await revertGitFile(activeRepoName, file.path)).status;
                        }
                        if (lastStatus) {
                          setRepoSyncStatus(lastStatus);
                        }
                        setGitRefreshToken((prev) => prev + 1);
                      }}
                      onDismiss={
                        activeSessionId
                          ? () =>
                              setDismissedChangedFilesBySession((prev) => ({
                                ...prev,
                                [activeSessionId]: reviewSignature
                              }))
                          : undefined
                      }
                    />
                  </Suspense>
                );
              })()}

              {(pendingApprovals.length > 0 || pendingQuestions.length > 0) && (
                <div
                  aria-label="Pending decisions"
                  className="flex max-h-[45dvh] flex-col gap-2 overflow-y-auto pr-0.5"
                >
                  {pendingApprovals.map((approval, idx) => (
                    <PermissionCard
                      key={approval.id}
                      approval={approval}
                      busy={Boolean(resolvingPromptIds[approval.id])}
                      shortcutsEnabled={idx === 0}
                      onResolve={(id, decision) => void handleResolveApproval(id, decision)}
                      onDenyAndInstruct={(id, instruction) =>
                        void handleDenyAndInstruct(id, instruction)
                      }
                    />
                  ))}

                  {pendingQuestions.map((question, idx) => (
                    <QuestionCard
                      key={question.id}
                      question={question}
                      busy={Boolean(resolvingPromptIds[question.id])}
                      shortcutsEnabled={idx === 0 && pendingApprovals.length === 0}
                      onSubmit={(id, answer) => void handleAnswerQuestion(id, answer)}
                    />
                  ))}
                </div>
              )}

              {isSending && turnLiveness && activeSessionId && (
                <TurnLivenessBar
                  liveness={turnLiveness}
                  extending={isExtendingTurn}
                  onKeepGoing={() => {
                    const targetId = activeSessionId;
                    setIsExtendingTurn(true);
                    void extendSessionTurn(targetId)
                      .then(() => {
                        if (activeSessionIdRef.current === targetId) {
                          setTurnLiveness((prev) => (prev ? { ...prev, limitAt: null } : prev));
                        }
                      })
                      .catch((error: unknown) => {
                        setWorkspaceError(
                          error instanceof Error ? error.message : "Couldn't extend the turn"
                        );
                      })
                      .finally(() => setIsExtendingTurn(false));
                  }}
                />
              )}

              {detectedQuestion && latestAssistantMessage && (
                <QuestionDock
                  question={detectedQuestion}
                  busy={isSending}
                  onSubmit={(answer) => {
                    setDismissedQuestionMessageIds((prev) =>
                      new Set(prev).add(latestAssistantMessage.id)
                    );
                    void sendPromptText(answer);
                  }}
                  onDismiss={() => {
                    setDismissedQuestionMessageIds((prev) =>
                      new Set(prev).add(latestAssistantMessage.id)
                    );
                    promptEditorRef.current?.focus();
                  }}
                />
              )}

              {showApprovePlanCta && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-zinc-800 bg-[#1a1a1f] px-4 py-2.5">
                  <span className="text-xs text-zinc-300">
                    Plan ready. Switch to Execute mode and carry out the plan?
                  </span>
                  <button
                    type="button"
                    onClick={() => void handleApprovePlanAndExecute()}
                    className="min-h-11 rounded-lg bg-zinc-100 px-3.5 py-1.5 text-xs font-semibold text-zinc-950 transition hover:bg-white focus-visible:ring-2 focus-visible:ring-zinc-400 sm:min-h-9"
                  >
                    Approve Plan & Execute
                  </button>
                </div>
              )}

              {relayNotice && !turnError && (
                <div
                  role="status"
                  className="rounded-xl border border-sky-500/30 bg-sky-950/30 px-4 py-2.5 text-xs text-sky-200"
                >
                  {relayNotice}
                </div>
              )}

              {turnError && (
                <div
                  role="alert"
                  className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-rose-500/40 bg-rose-950/30 px-4 py-2.5 text-xs text-rose-200"
                >
                  <span className="min-w-0 flex-1">
                    <strong className="font-semibold">Turn Error:</strong> {turnError}
                  </span>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {(() => {
                      const latestUser = [...messages]
                        .reverse()
                        .find((candidate) => candidate.role === "user");
                      if (!latestUser || isSending) {
                        return null;
                      }
                      return (
                        <>
                          <button
                            type="button"
                            disabled={isRetryingOrReverting}
                            onClick={() => void handleRetryMessage(latestUser.id)}
                            aria-label="Retry failed turn"
                            className="inline-flex min-h-8 shrink-0 items-center gap-1.5 rounded-md border border-amber-400/50 bg-amber-950/40 px-2.5 py-0.5 text-[11px] font-medium text-amber-100 transition hover:bg-amber-900/50 disabled:opacity-50"
                          >
                            <RotateCcwIcon className="h-3.5 w-3.5" />
                            <span>Retry</span>
                          </button>
                          <button
                            type="button"
                            disabled={isRetryingOrReverting}
                            onClick={() => void handleRevertMessage(latestUser.id)}
                            aria-label="Revert failed turn to input"
                            className="inline-flex min-h-8 shrink-0 items-center gap-1.5 rounded-md border border-rose-400/40 px-2.5 py-0.5 text-[11px] font-medium text-rose-100 transition hover:bg-rose-500/20 disabled:opacity-50"
                          >
                            <Undo2Icon className="h-3.5 w-3.5" />
                            <span>Revert to input</span>
                          </button>
                        </>
                      );
                    })()}
                    <button
                      type="button"
                      aria-label="Dismiss turn error"
                      onClick={() => setTurnError(null)}
                      className="min-h-8 shrink-0 rounded-md border border-rose-400/40 px-2 py-0.5 text-[11px] font-medium text-rose-100 hover:bg-rose-500/20"
                    >
                      Dismiss
                    </button>
                  </div>
                </div>
              )}

              {voiceConvo.active ? (
                <VoiceConversationPanel
                  convo={voiceConvo}
                  agentName={voiceAgentName}
                  language={voiceLanguage}
                />
              ) : (
              <form
                ref={composerFormRef}
                data-compact={composerCompact ? "true" : undefined}
                onSubmit={(e) => void handleSubmitPrompt(e)}
                className="flex flex-col gap-2"
              >
                {isSlashMenuVisible && filteredCommands.length > 0 && (
                  <div
                    role="listbox"
                    aria-label="Slash commands menu"
                    className="flex max-h-48 flex-col gap-0.5 overflow-y-auto rounded-xl border border-zinc-700 bg-zinc-900 p-1.5 shadow-xl"
                  >
                    {filteredCommands.map((cmd, idx) => {
                      const isOptionActive = idx === safeSlashIndex;
                      return (
                        <button
                          key={cmd.name}
                          id={`slash-option-${cmd.name}`}
                          type="button"
                          role="option"
                          aria-selected={isOptionActive}
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={() => applySlashCommand(cmd.name)}
                          className={`flex min-h-11 items-center justify-between gap-3 rounded-lg px-3 py-1.5 text-left text-xs text-zinc-200 transition hover:bg-zinc-800 sm:min-h-9 ${
                            isOptionActive ? "bg-zinc-800 text-zinc-50" : ""
                          }`}
                        >
                          <span className="flex items-center gap-2 shrink-0">
                            <span className="font-mono font-semibold text-zinc-100">
                              /{cmd.name}
                            </span>
                            <span
                              title={cmd.sourceRepo}
                              className="rounded border border-zinc-700/80 bg-zinc-950 px-1.5 py-0.5 font-mono text-[10px] text-zinc-400"
                            >
                              {cmd.packLabel ?? cmd.kind}
                            </span>
                          </span>
                          {cmd.description && (
                            <span className="truncate text-zinc-400">{cmd.description}</span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                )}

                <div
                  onDragEnter={(e) => {
                    if (e.dataTransfer?.types?.includes("Files")) {
                      e.preventDefault();
                      setIsDraggingImages(true);
                    }
                  }}
                  onDragOver={(e) => {
                    if (e.dataTransfer?.types?.includes("Files")) {
                      e.preventDefault();
                      setIsDraggingImages(true);
                    }
                  }}
                  onDragLeave={(e) => {
                    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                      setIsDraggingImages(false);
                    }
                  }}
                  onDrop={(e) => {
                    setIsDraggingImages(false);
                    const droppedFiles = Array.from(e.dataTransfer?.files ?? []);
                    if (droppedFiles.some((file) => isSupportedImageFile(file))) {
                      e.preventDefault();
                      void handleUploadImageFiles(droppedFiles);
                    }
                  }}
                  className={`flex flex-col gap-1.5 rounded-2xl border bg-zinc-900/90 p-2 shadow-lg transition focus-within:border-sky-500/70 sm:gap-2 sm:p-3 ${
                    isDraggingImages ? "border-sky-400 bg-sky-950/20" : "border-zinc-700/80"
                  }`}
                >
                  {draftImages.length > 0 && (
                    <div className="flex max-h-32 flex-wrap gap-2 overflow-y-auto" aria-label="Pending image attachments">
                      {draftImages.map((img) => {
                        const imgSrc = img.attachment?.url || img.previewUrl;
                        return (
                          <div
                            key={img.localId}
                            className="group relative flex items-center gap-2 rounded-xl border border-zinc-700/80 bg-zinc-950/90 p-1.5 pr-7 text-[11px]"
                          >
                            {imgSrc ? (
                              <button
                                type="button"
                                aria-label={`Preview ${img.filename}`}
                                onClick={() => setPreviewDraftImage(img)}
                                className="h-11 w-11 shrink-0 overflow-hidden rounded-lg border border-zinc-800 cursor-zoom-in"
                              >
                                <img
                                  src={imgSrc}
                                  alt={img.filename}
                                  className="h-full w-full object-cover"
                                />
                              </button>
                            ) : (
                              <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg border border-zinc-800 bg-zinc-900 text-zinc-400">
                                <ImageIcon className="h-4 w-4" />
                              </div>
                            )}
                            <div className="flex min-w-0 max-w-36 flex-col">
                              <span className="truncate font-medium text-zinc-200">
                                {img.filename}
                              </span>
                              {img.status === "uploading" ? (
                                <span className="text-[10px] text-sky-300">Optimizing…</span>
                              ) : img.status === "error" ? (
                                <span className="truncate text-[10px] text-rose-300">
                                  {img.error ?? "Upload failed"}
                                </span>
                              ) : (
                                <span className="font-mono text-[10px] text-zinc-400">
                                  {img.wasOptimized && img.originalBytes !== img.optimizedBytes
                                    ? `${formatBytesCompact(img.originalBytes)} → ${formatBytesCompact(img.optimizedBytes)}`
                                    : formatBytesCompact(img.optimizedBytes)}
                                </span>
                              )}
                            </div>
                            <button
                              type="button"
                              aria-label={`Remove ${img.filename}`}
                              onClick={() => handleRemoveDraftImage(img.localId)}
                              className="absolute top-1 right-1 flex h-5 w-5 cursor-pointer items-center justify-center rounded-full bg-zinc-800/90 text-zinc-300 transition hover:bg-zinc-700 hover:text-white"
                            >
                              <XIcon className="h-3 w-3" />
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {imageUploadError && (
                    <div
                      role="status"
                      className="rounded-lg border border-rose-500/40 bg-rose-950/30 px-2.5 py-1.5 text-[11px] text-rose-200"
                    >
                      {imageUploadError}
                    </div>
                  )}

                  <VoiceErrorNotice dictation={dictation} />

                  {orchestratorNotice && (
                    <div
                      role="status"
                      className="flex items-center justify-between gap-2 rounded-lg border border-sky-500/40 bg-sky-950/30 px-2.5 py-1.5 text-[11px] text-sky-200"
                    >
                      <span>{orchestratorNotice}</span>
                      <button
                        type="button"
                        onClick={() => setOrchestratorNotice(null)}
                        className="text-sky-300 hover:text-sky-100"
                      >
                        Dismiss
                      </button>
                    </div>
                  )}

                  {activeProviderId === "agy" &&
                    activeIsOrchestrator &&
                    orchestratorPopoverOpen && (
                      <div
                        role="dialog"
                        aria-label="Orchestrator configuration"
                        className="rounded-xl border border-zinc-700/90 bg-zinc-900/95 p-3 shadow-xl"
                      >
                        <OrchestratorSettingsCard
                          compact
                          value={orchestratorDraft}
                          availableModels={agyAvailableModels}
                          sessionModelId={activeSession?.model ?? null}
                          disabled={isSavingOrchestrator}
                          isSaving={isSavingOrchestrator}
                          errorMessage={orchestratorError}
                          onChange={setOrchestratorDraft}
                          onApply={() => {
                            void handleSaveOrchestratorSettings();
                          }}
                          onClose={() => {
                            setOrchestratorPopoverOpen(false);
                            setOrchestratorError(null);
                          }}
                        />
                      </div>
                    )}

                  {draftImages.length > 0 && activeCapabilities?.supportsImagePrompt === false && (
                    <div
                      role="status"
                      className="rounded-lg border border-amber-500/30 bg-amber-950/20 px-2.5 py-1.5 text-[11px] text-amber-200/90"
                    >
                      Active provider does not advertise native vision input — images will be mounted read-only in sandbox.
                    </div>
                  )}

                  <div className="relative">
                  <button
                    type="button"
                    aria-label="Open full-screen editor"
                    onClick={() => setPromptExpanded(true)}
                    className="absolute top-0 right-0 z-10 flex h-9 w-9 cursor-pointer items-center justify-center rounded-lg text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-100 focus-visible:ring-2 focus-visible:ring-sky-400"
                  >
                    <MaximizeIcon className="h-4 w-4" />
                  </button>
                  {speechAvailable && (
                    <div className="absolute top-0 right-9 z-10 flex">
                      <VoiceConversationButton
                        disabled={dictation.state !== "idle"}
                        onStart={() => voiceConvo.start()}
                      />
                      <VoiceInputButton
                        dictation={dictation}
                        language={voiceLanguage}
                        onStart={() => setComposerActive(true)}
                      />
                    </div>
                  )}
                  <VoiceRecordingBar
                    dictation={dictation}
                    className="absolute inset-0 z-20 min-h-12"
                  />
                  <PromptInput
                    ref={promptEditorRef}
                    id="prompt-input"
                    ariaLabel="Prompt"
                    compact={composerCompact}
                    value={promptInput}
                    placeholder={
                      isSending
                        ? "Queue a follow-up — it starts when the agent finishes…"
                        : `Ask about ${activeSession.repoName ?? "this workspace"}…`
                    }
                    ariaActiveDescendant={
                      isSlashMenuVisible && filteredCommands[safeSlashIndex]
                        ? `slash-option-${filteredCommands[safeSlashIndex]!.name}`
                        : undefined
                    }
                    paddingRightClass={speechAvailable ? "pr-28" : "pr-10"}
                    onFocus={() => setComposerActive(true)}
                    onSelectCaret={setPromptCaret}
                    onPasteImages={(files) => void handleUploadImageFiles(files)}
                    onChange={(next, caret) => {
                      setPromptCaret(caret);
                      setPromptInput(next);
                      if (activeSessionId) {
                        writeSessionDraft(activeSessionId, next);
                      }
                    }}
                    onKeyDown={(e) => {
                      if (isSlashMenuVisible && filteredCommands.length > 0) {
                        if (e.key === "ArrowDown") {
                          e.preventDefault();
                          setActiveSlashIndex((prev) => (prev + 1) % filteredCommands.length);
                          return;
                        }
                        if (e.key === "ArrowUp") {
                          e.preventDefault();
                          setActiveSlashIndex(
                            (prev) => (prev - 1 + filteredCommands.length) % filteredCommands.length
                          );
                          return;
                        }
                        if (
                          (e.key === "Enter" && !e.metaKey && !e.ctrlKey && !e.shiftKey) ||
                          e.key === "Tab"
                        ) {
                          const chosen = filteredCommands[safeSlashIndex];
                          if (chosen) {
                            e.preventDefault();
                            applySlashCommand(chosen.name);
                            return;
                          }
                        }
                        if (e.key === "Escape") {
                          e.preventDefault();
                          setSlashMenuOpen(false);
                          if (caretSlashToken) {
                            setDismissedSlashStart(caretSlashToken.start);
                          }
                          return;
                        }
                      }

                      if (e.key !== "Enter" || e.shiftKey || e.altKey || e.nativeEvent.isComposing) {
                        return;
                      }
                      // Enter sends; Shift+Enter inserts a newline. On touch-only devices the
                      // on-screen Enter key keeps inserting newlines (Send is a tap away), but
                      // Cmd/Ctrl+Enter sends everywhere.
                      if (e.metaKey || e.ctrlKey || !isTouchOnlyDevice()) {
                        e.preventDefault();
                        if (
                          !hasUploadingImages &&
                          (promptInput.trim().length > 0 || readyAttachmentIds.length > 0)
                        ) {
                          submitComposer();
                        }
                      }
                    }}
                  />
                  </div>
                  {promptExpanded && (
                    <ExpandedPromptEditor
                      value={promptInput}
                      placeholder={
                        isSending
                          ? "Queue a follow-up — it starts when the agent finishes…"
                          : `Ask about ${activeSession.repoName ?? "this workspace"}…`
                      }
                      sendLabel={isSending ? "Queue" : "Send"}
                      canSend={
                        !hasUploadingImages &&
                        (promptInput.trim().length > 0 || readyAttachmentIds.length > 0)
                      }
                      onChange={(next) => {
                        setPromptInput(next);
                        if (activeSessionId) {
                          writeSessionDraft(activeSessionId, next);
                        }
                      }}
                      onSend={() => {
                        setPromptExpanded(false);
                        submitComposer();
                      }}
                      onClose={() => {
                        setPromptExpanded(false);
                        promptEditorRef.current?.focus();
                      }}
                      onPasteImages={(files) => void handleUploadImageFiles(files)}
                      textareaRef={expandedTextareaRef}
                      voiceControl={
                        speechAvailable ? (
                          <VoiceInputButton dictation={dictation} language={voiceLanguage} variant="toolbar" />
                        ) : undefined
                      }
                      voiceNotice={
                        <>
                          <VoiceRecordingBar dictation={dictation} className="min-h-12" />
                          <VoiceErrorNotice dictation={dictation} />
                        </>
                      }
                    />
                  )}

                  <div
                    className={`${composerCompact ? "hidden" : "flex"} flex-wrap items-center justify-between gap-2 border-t border-zinc-800/80 pt-2`}
                  >
                    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        disabled={isSending || isUpdatingSession}
                        onClick={() => {
                          setWorkspaceScopeOpen(true);
                          setWorkspacePickerOpen(true);
                        }}
                        className="min-h-11 rounded-lg border border-zinc-800 bg-zinc-950/70 px-2.5 py-1 text-xs font-medium text-zinc-300 transition hover:border-zinc-600 hover:text-zinc-100 focus-visible:ring-2 focus-visible:ring-sky-400 disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-8"
                      >
                        + Attach
                      </button>

                      <input
                        ref={imageInputRef}
                        type="file"
                        aria-label="Upload image files"
                        accept="image/png,image/jpeg,image/webp,image/heic,image/heif,image/avif,image/gif"
                        multiple
                        className="hidden"
                        onChange={(e) => {
                          const selected = Array.from(e.target.files ?? []);
                          e.target.value = "";
                          if (selected.length > 0) {
                            void handleUploadImageFiles(selected);
                          }
                        }}
                      />
                      <IconButton
                        label="Attach image"
                        tooltip={`Attach image (up to ${CLIENT_MAX_IMAGES_PER_MESSAGE} · PNG, JPEG, WebP, HEIC, AVIF, GIF · up to 4 MB stored)`}
                        disabled={
                          draftImages.filter((entry) => entry.status !== "error").length >=
                          CLIENT_MAX_IMAGES_PER_MESSAGE
                        }
                        onClick={() => imageInputRef.current?.click()}
                      >
                        <ImageIcon />
                      </IconButton>

                      {mergedSlashItems.length > 0 && (
                        <button
                          type="button"
                          aria-label="Slash commands"
                          aria-expanded={isSlashMenuVisible}
                          onClick={() => setSlashMenuOpen((prev) => !prev)}
                          className="min-h-10 rounded-lg border border-zinc-800 bg-zinc-950/70 px-2.5 py-1 font-mono text-xs font-semibold text-zinc-300 transition hover:border-zinc-600 hover:text-zinc-100 focus-visible:ring-2 focus-visible:ring-zinc-400 sm:min-h-8"
                        >
                          /
                        </button>
                      )}

                      <button
                        type="button"
                        aria-label={
                          mobileComposerOptionsOpen
                            ? "Hide composer options"
                            : "Show composer options"
                        }
                        aria-expanded={mobileComposerOptionsOpen}
                        onClick={() => setMobileComposerOptionsOpen((prev) => !prev)}
                        className={`inline-flex min-h-10 items-center gap-1 rounded-lg border px-2 py-1 text-[11px] font-medium transition sm:hidden ${
                          mobileComposerOptionsOpen
                            ? "border-sky-500/50 bg-sky-500/15 text-sky-200"
                            : "border-zinc-800 bg-zinc-950/70 text-zinc-300 hover:border-zinc-600 hover:text-zinc-100"
                        }`}
                      >
                        <SlidersIcon className="h-3.5 w-3.5" />
                        <span>{activeSession.mode === "plan" ? "Plan" : "Execute"}</span>
                      </button>

                      <div
                        className={
                          mobileComposerOptionsOpen
                            ? "flex w-full flex-wrap items-center gap-1.5 pt-1 sm:contents"
                            : "hidden sm:contents"
                        }
                      >
                        <div
                          className="inline-flex rounded-lg border border-zinc-800 bg-zinc-950/70 p-0.5"
                          role="group"
                          aria-label="Session mode"
                        >
                        <button
                          type="button"
                          aria-pressed={activeSession.mode === "plan"}
                          disabled={isSending || isUpdatingSession}
                          onClick={() => {
                            if (activeSession.mode !== "plan") {
                              void handleUpdateActiveSession({ mode: "plan" });
                            }
                          }}
                          className={`min-h-10 rounded-md px-2.5 py-0.5 text-[11px] font-medium transition focus-visible:ring-2 focus-visible:ring-sky-400 disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-7 sm:px-2 ${
                            activeSession.mode === "plan"
                              ? "bg-sky-500/20 text-sky-200"
                              : "text-zinc-400 hover:text-zinc-200"
                          }`}
                        >
                          Plan
                        </button>
                        <button
                          type="button"
                          aria-pressed={activeSession.mode === "execute"}
                          disabled={isSending || isUpdatingSession || activeSession.repoName === null}
                          onClick={() => {
                            if (activeSession.mode !== "execute") {
                              void handleUpdateActiveSession({ mode: "execute" });
                            }
                          }}
                          title={
                            activeSession.repoName === null
                              ? "Select a repository to enable Execute mode"
                              : undefined
                          }
                          className={`min-h-10 rounded-md px-2.5 py-0.5 text-[11px] font-medium transition focus-visible:ring-2 focus-visible:ring-sky-400 disabled:cursor-not-allowed disabled:opacity-40 sm:min-h-7 sm:px-2 ${
                            activeSession.mode === "execute"
                              ? "bg-emerald-500/20 text-emerald-200"
                              : "text-zinc-400 hover:text-zinc-200"
                          }`}
                        >
                          Execute
                        </button>
                      </div>

                      {activeSession.origin !== "auto" && (
                        <select
                          aria-label="Autonomy"
                          value={activeSession.autonomy ?? "ask"}
                          onChange={(e) => void handleSetAutonomy(e.target.value as SessionAutonomy)}
                          title={AUTONOMY_HINTS[activeSession.autonomy ?? "ask"]}
                          className="min-h-11 rounded-lg border border-zinc-800 bg-zinc-950/70 px-2 py-1 text-base text-zinc-200 focus:border-sky-500 focus-visible:ring-2 focus-visible:ring-sky-400 sm:min-h-8 sm:text-xs"
                        >
                          <option value="ask">Ask first</option>
                          <option value="auto">Auto</option>
                          <option value="full">Full auto</option>
                        </select>
                      )}

                      <select
                        aria-label="Session model"
                        value={selectValue(activeSession.model)}
                        disabled={isSending || isUpdatingSession}
                        onChange={(e) => {
                          const nextModel = e.target.value || null;
                          if (nextModel !== activeSession.model) {
                            const clearEffort = isOrchestratorModelId(nextModel);
                            if (!clearEffort) {
                              setOrchestratorPopoverOpen(false);
                            }
                            void handleUpdateActiveSession({
                              model: nextModel,
                              ...(clearEffort ? { effort: null } : {})
                            });
                          }
                        }}
                        className="min-h-11 max-w-64 rounded-lg border border-zinc-800 bg-zinc-950/70 px-2 py-1 text-base text-zinc-200 focus:border-sky-500 focus-visible:ring-2 focus-visible:ring-sky-400 disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-8 sm:text-xs"
                      >
                        <option value="">{defaultChoiceLabel(modelChoices, "Default model")}</option>
                        {selectValue(activeSession.model) &&
                          !modelChoices.some((choice) => choice.value === activeSession.model) && (
                            <option value={activeSession.model!}>{activeSession.model}</option>
                          )}
                        {groupModelChoices(withoutAgentDefault(modelChoices)).map((group) => (
                          <optgroup key={group.label} label={group.label}>
                            {group.choices.map((choice) => (
                              <option key={choice.value} value={choice.value}>
                                {choice.name}
                              </option>
                            ))}
                          </optgroup>
                        ))}
                      </select>

                      {activeIsOrchestrator ? (
                        <button
                          type="button"
                          aria-label="Orchestrator models and effort"
                          aria-expanded={orchestratorPopoverOpen}
                          disabled={isSending || isUpdatingSession}
                          onClick={() => {
                            setOrchestratorDraft(agyOrchestrator ?? {});
                            setOrchestratorError(null);
                            setOrchestratorPopoverOpen((open) => !open);
                          }}
                          className="min-h-11 max-w-full truncate rounded-lg border border-sky-500/40 bg-sky-950/30 px-2.5 py-1 text-left text-xs font-medium text-sky-200 transition hover:border-sky-400 hover:bg-sky-950/50 focus-visible:ring-2 focus-visible:ring-sky-400 disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-8"
                          title="Configure Orchestrator Planner & Executor models and effort levels"
                        >
                          {orchestratorCompactSummary}
                        </button>
                      ) : (
                        <select
                          aria-label="Reasoning effort"
                          value={selectValue(activeSession.effort)}
                          disabled={isSending || isUpdatingSession}
                          onChange={(e) => {
                            const nextEffort = (e.target.value || null) as ReasoningEffort | null;
                            if (nextEffort !== activeSession.effort) {
                              void handleUpdateActiveSession({ effort: nextEffort });
                            }
                          }}
                          className="min-h-11 rounded-lg border border-zinc-800 bg-zinc-950/70 px-2 py-1 text-base text-zinc-200 focus:border-sky-500 focus-visible:ring-2 focus-visible:ring-sky-400 disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-8 sm:text-xs"
                        >
                          <option value="">
                            {defaultChoiceLabel(
                              effortChoices,
                              effortConfigOption?.currentValue &&
                                effortConfigOption.currentValue !== "default"
                                ? `Default (${
                                    EFFORT_DISPLAY_LABELS[
                                      effortConfigOption.currentValue as ReasoningEffort
                                    ] ?? effortConfigOption.currentValue
                                  })`
                                : "Default effort"
                            )}
                          </option>
                          {selectValue(activeSession.effort) &&
                            !effortChoices.some((choice) => choice.value === activeSession.effort) && (
                              <option value={activeSession.effort!}>{activeSession.effort}</option>
                            )}
                          {withoutAgentDefault(effortChoices).map((choice) => (
                            <option key={choice.value} value={choice.value}>
                              {choice.name}
                            </option>
                          ))}
                        </select>
                      )}

                      {extraConfigOptions.map((opt) => (
                        <select
                          key={opt.id}
                          aria-label={opt.name}
                          title={opt.name}
                          value={activeSession.acpConfig[opt.id] ?? opt.currentValue}
                          disabled={isSending || isUpdatingSession}
                          onChange={(e) => {
                            const nextValue = e.target.value;
                            void handleUpdateActiveSession({
                              acpConfig: {
                                ...activeSession.acpConfig,
                                [opt.id]: nextValue
                              }
                            });
                          }}
                          className="min-h-11 rounded-lg border border-zinc-800 bg-zinc-950/70 px-2 py-1 text-base text-zinc-200 focus:border-sky-500 focus-visible:ring-2 focus-visible:ring-sky-400 disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-8 sm:text-xs"
                        >
                          {opt.options.map((choice) => (
                            <option key={choice.value} value={choice.value}>
                              {/* Bare "On"/"Off" doesn't say which toggle this is. */}
                              {`${opt.name}: ${choice.name}`}
                            </option>
                          ))}
                        </select>
                      ))}

                      {speechAvailable && <VoiceLanguageSelect />}
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center self-end gap-2">
                      {isSending && (
                        <button
                          type="button"
                          disabled={isCancelling}
                          onClick={() => void handleCancelTurn()}
                          className="min-h-11 rounded-lg border border-rose-500/50 bg-rose-500/15 px-3 py-1 text-xs font-medium text-rose-200 transition hover:bg-rose-500/25 focus-visible:ring-2 focus-visible:ring-sky-400 disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-8"
                        >
                          {isCancelling ? "Cancelling…" : "Cancel"}
                        </button>
                      )}
                      <button
                        type="submit"
                        disabled={
                          hasUploadingImages ||
                          (promptInput.trim().length === 0 && readyAttachmentIds.length === 0)
                        }
                        className="min-h-11 rounded-lg bg-zinc-100 px-4 py-1 text-xs font-semibold text-zinc-950 transition hover:bg-white focus-visible:ring-2 focus-visible:ring-zinc-400 disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-8 sm:px-3.5"
                      >
                        {isSending ? "Queue" : "Send"}
                      </button>
                    </div>
                  </div>
                </div>
              </form>
              )}
            </div>
            </div>
          </>
        ) : mainView !== "brain" ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center text-sm text-zinc-400">
            <p>Select a session from the sidebar or start a new conversation.</p>
            <button
              type="button"
              onClick={() => setNewSessionOpen(true)}
              className="min-h-10 cursor-pointer rounded-xl bg-zinc-100 px-4 py-2 text-xs font-semibold text-zinc-950 transition hover:bg-white focus-visible:ring-2 focus-visible:ring-zinc-400"
            >
              + New Conversation
            </button>
          </div>
        ) : null}
      </div>

      {newSessionOpen && (
        <Suspense fallback={null}>
          <NewSessionModal
            open={newSessionOpen}
            repos={repos}
            providers={providers}
            selectedRepo={selectedRepo}
            onChangeSelectedRepo={setSelectedRepo}
            sessionTitle={sessionTitleInput}
            onChangeSessionTitle={setSessionTitleInput}
            selectedProviderId={selectedProviderId}
            onChangeProviderId={setSelectedProviderId}
            draftMode={draftMode}
            onChangeDraftMode={setDraftMode}
            draftModel={draftModel}
            onChangeDraftModel={setDraftModel}
            draftEffort={draftEffort}
            onChangeDraftEffort={setDraftEffort}
            modelChoices={draftModelChoices}
            effortChoices={draftEffortChoices}
            isOrchestratorSelected={draftIsOrchestratorSelected}
            orchestratorSummary={orchestratorCompactSummary}
            draftAttachments={draftAttachments}
            onAttachDraft={handleAttachDraft}
            onRemoveDraft={handleRemoveDraft}
            draftAutoBrief={draftAutoBrief}
            onChangeDraftAutoBrief={setDraftAutoBrief}
            canCreateSession={canCreateSession}
            isCreatingSession={isCreatingSession}
            errorMessage={workspaceError}
            onOpenAddRepo={() => setAddRepoOpen(true)}
            onCreateSession={handleCreateSession}
            onClose={() => setNewSessionOpen(false)}
          />
        </Suspense>
      )}

      {addRepoOpen && (
        <Suspense fallback={null}>
          <AddRepoModal
            open={addRepoOpen}
            onRepoAdded={async (repo) => {
              const updatedRepos = await fetchRepos().catch(() => null);
              if (updatedRepos) {
                setRepos(updatedRepos);
              } else {
                setRepos((prev) =>
                  prev.some((item) => item.name === repo.name)
                    ? prev
                    : [...prev, repo].sort((a, b) => a.name.localeCompare(b.name))
                );
              }
              setSelectedRepo(repo.name);
            }}
            onClose={() => setAddRepoOpen(false)}
          />
        </Suspense>
      )}

      {documentLibraryOpen && (
        <Suspense fallback={null}>
          <DocumentLibrary
            open={documentLibraryOpen}
            hasActiveSession={Boolean(activeSession)}
            repos={repos}
            providers={providers}
            initialFilter={documentLibraryInitialFilter}
            onDistillToBrain={(doc, content) => {
              setDocumentLibraryOpen(false);
              setBrainCaptureDraft({
                key: Date.now(),
                title: doc.title,
                content,
                kind: "reference",
                derivedFrom: [`doc:${doc.id}`]
              });
              setActiveRailTab("brain");
              setSidebarOpen(true);
            }}
            onOpenBrainNote={(id) => {
              setDocumentLibraryOpen(false);
              handleOpenBrainNote(id);
            }}
            onOpenSession={(sessionId) => {
              setDocumentLibraryOpen(false);
              setSessionOriginFilter("auto");
              void fetchSessions()
                .then((list) =>
                  setSessions((prev) => [...prev.filter((item) => !list.some((next) => next.id === item.id)), ...list])
                )
                .catch(() => {});
              selectSession(sessionId);
            }}
            onClose={() => setDocumentLibraryOpen(false)}
            onAttachToChat={(resource) => {
              if (activeSession) {
                if (isSending || isUpdatingSession) {
                  return;
                }
                if (!activeSession.attachedResources.some((item) => isSameResource(item, resource))) {
                  void handleUpdateActiveSession({
                    attachedResources: [...activeSession.attachedResources, resource]
                  });
                }
                setDocumentLibraryOpen(false);
                return;
              }
              setDraftAttachments((prev) =>
                prev.some((item) => isSameResource(item, resource)) ? prev : [...prev, resource]
              );
              setDocumentLibraryOpen(false);
            }}
          />
        </Suspense>
      )}

      {activeSession && artifactsOpen && (
        <Suspense fallback={null}>
          <ArtifactsDrawer
            open={artifactsOpen}
            sessionId={activeSession.id}
            activeRepoName={activeSession.repoName}
            onClose={() => setArtifactsOpen(false)}
            onJumpToMessage={(targetSessionId, targetMessageId) => {
              if (targetSessionId !== activeSession.id) {
                selectSession(targetSessionId);
              }
              if (targetMessageId) {
                setPendingJumpMessageId(targetMessageId);
              }
            }}
            onOpenRepoFile={(filePath) => {
              if (!activeSession.repoName) {
                return;
              }
              setExplorerToast(null);
              setEditorTarget({
                zone: "repos",
                repoName: activeSession.repoName,
                path: filePath,
                mode: "code",
                requestId: Date.now()
              });
              setActiveRailTab("files");
              setMainView("editor");
            }}
            onOpenExplorerFile={handleOpenExplorerFile}
            onArtifactDeleted={(deletedArtifact: ArtifactRecord) => {
              if (deletedArtifact.sessionId === activeSession.id) {
                setSessionArtifactCount((prev) => Math.max(0, prev - 1));
                setSessionOutputFiles((prev) =>
                  prev.filter((item) => item.id !== deletedArtifact.id)
                );
              }
            }}
          />
        </Suspense>
      )}

      {providerInspectorOpen && (
        <Suspense fallback={null}>
          <ProviderInspector
            open={providerInspectorOpen}
            providers={providers}
            initialProviderId={activeProviderId}
            initialTab={providerInspectorTab}
            hideSkillsTab={providerInspectorTab !== "skills"}
            capabilitiesByProvider={capabilitiesByProvider}
            activeSessionId={activeSession?.id ?? null}
            activeSessionTitle={activeSession?.title ?? null}
            activeModelId={activeSession?.model ?? null}
            contextUsage={contextUsage}
            turnUsages={turnUsages}
            onClose={() => setProviderInspectorOpen(false)}
            onAgentDefaultsSaved={(defaultProviderId) => {
              setSelectedProviderId(defaultProviderId);
              setProviders((prev) =>
                prev.map((provider) => ({ ...provider, isDefault: provider.id === defaultProviderId }))
              );
            }}
            onProviderSettingsUpdated={(providerId, settings) => {
              if (providerId === "agy") {
                setAgyOrchestrator(extractOrchestrator(settings.settings.orchestrator));
              }
            }}
            onSkillsChanged={() => {
              void refreshSkills();
            }}
            onCapabilitiesUpdated={(caps) => {
              setCapabilitiesByProvider((prev) => ({
                ...prev,
                [caps.providerId]: caps
              }));
            }}
          />
        </Suspense>
      )}
      {previewDraftImage && (previewDraftImage.attachment?.url || previewDraftImage.previewUrl) && (
        <Suspense fallback={null}>
          <LazyMediaLightbox
            open
            onClose={() => setPreviewDraftImage(null)}
            title={previewDraftImage.filename}
            ariaLabel={`Image preview: ${previewDraftImage.filename}`}
            media={{
              kind: "image",
              src: previewDraftImage.attachment?.url || previewDraftImage.previewUrl,
              alt: previewDraftImage.filename
            }}
          />
        </Suspense>
      )}
      {notificationsOpen && (
        <Suspense fallback={null}>
          <LazyNotificationCenter
            open={notificationsOpen}
            notifications={notifications}
            unreadCount={notificationUnreadCount}
            pendingApprovalCount={pendingApprovalCount}
            resolvingIds={resolvingNotificationIds}
            browserAlertsEnabled={browserAlertsEnabled}
            triggerRef={notificationBellRef}
            onClose={() => setNotificationsOpen(false)}
            onSelectSession={(targetSessionId) => selectSession(targetSessionId)}
            onMarkRead={(notificationId) => void handleMarkNotificationRead(notificationId)}
            onMarkAllRead={() => void handleMarkAllNotificationsRead()}
            onDismiss={(notificationId) => void handleDismissNotification(notificationId)}
            onClearResolved={() => void handleClearResolvedNotifications()}
            onResolveApproval={(targetSessionId, approvalId, decision) =>
              void handleResolveNotificationApproval(targetSessionId, approvalId, decision)
            }
            onToggleBrowserAlerts={() => void handleToggleBrowserAlerts()}
          />
        </Suspense>
      )}
      {notificationToasts.length > 0 && (
        <Suspense fallback={null}>
          <LazyNotificationToastStack
            toasts={notificationToasts}
            resolvingIds={resolvingNotificationIds}
            onDismissToast={handleDismissNotificationToast}
            onSelectSession={(targetSessionId, notificationId) => {
              handleDismissNotificationToast(notificationId);
              void handleMarkNotificationRead(notificationId);
              selectSession(targetSessionId);
            }}
            onResolveApproval={(targetSessionId, approvalId, decision) =>
              void handleResolveNotificationApproval(targetSessionId, approvalId, decision)
            }
          />
        </Suspense>
      )}
    </section>
  );
}
