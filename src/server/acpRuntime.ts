import { spawn, type ChildProcessByStdio } from "node:child_process";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath, URL as NodeURL } from "node:url";
import {
  DEFAULT_PROVIDER_ID,
  isOrchestratorModelId,
  type AcpAgentInfo,
  type AcpAuthMethod,
  type AcpAvailableCommand,
  type AcpConfigOption,
  type AcpConfigOptionChoice,
  type AcpModeInfo,
  type AcpModelCatalogEntry,
  type AttachedResource,
  type BackgroundTaskKind,
  type BackgroundTaskRecord,
  type BackgroundTaskStatus,
  type ChatMessage,
  type ContextUsageSnapshot,
  type MessageAttachmentMimeType,
  type PlanStepEntry,
  type PlanStepStatus,
  type ProviderMeta,
  type QuestionAnswer,
  type TurnLivenessPayload,
  type AgentRateLimitInfo,
  type ReasoningEffort,
  type SessionMode,
  type ToolCallKind,
  type TurnToolCallRecord,
  type TurnUsageSummary
} from "../shared/chat.js";
import type { RawToolCallMetadata } from "./backgroundTaskTracker.js";
import { WarmAcpSessionPool, type WarmPoolEntrySnapshot } from "./sessionPool.js";
import { formatSlashCommandLine, parseLeadingSlashCommand } from "../shared/slashCommand.js";
import { AGENT_WORKTREES_DIR } from "./gitExclude.js";

export class TurnCancelledError extends Error {
  constructor(message = "Turn cancelled") {
    super(message);
    this.name = "TurnCancelledError";
  }
}

export class AcpConfigError extends Error {
  readonly code: string;

  constructor(message: string, code = "config_rejected") {
    super(message);
    this.name = "AcpConfigError";
    this.code = code;
  }
}

export interface AcpCapabilitiesSnapshot {
  providerId: string;
  agentInfo: AcpAgentInfo | null;
  agentCapabilities: Record<string, unknown>;
  authMethods: AcpAuthMethod[];
  configOptions: AcpConfigOption[];
  modes: AcpModeInfo[];
  currentModeId: string | null;
  availableModels?: AcpModelCatalogEntry[];
  availableCommands: AcpAvailableCommand[];
  providerMeta: ProviderMeta | null;
  fetchedAt: string;
}

export type ToolCallUpdate = TurnToolCallRecord;

export interface PlanUpdateEvent {
  entries: PlanStepEntry[];
  focus?: string;
}

export interface PermissionRequestOutcome {
  outcome:
    | {
        outcome: "selected";
        optionId: string;
      }
    | {
        outcome: "cancelled";
      };
}

export interface TurnImageAttachment {
  mimeType: MessageAttachmentMimeType;
  dataBase64: string;
  filename: string;
  containerPath: string;
}

export interface RunTurnInput {
  sessionId: string;
  providerId?: string;
  repoName: string | null;
  repoPath: string;
  attachedResources?: AttachedResource[];
  attachedScopePaths?: string[];
  mode?: SessionMode;
  model?: string | null;
  effort?: ReasoningEffort | null;
  acpConfig?: Record<string, string>;
  prompt: string;
  images?: TurnImageAttachment[];
  priorMessages?: ChatMessage[];
  signal?: AbortSignal;
  onDelta: (delta: string) => void | Promise<void>;
  onThoughtDelta?: (delta: string) => void | Promise<void>;
  onToolCall?: (update: ToolCallUpdate, rawMeta?: RawToolCallMetadata) => void | Promise<void>;
  onBackgroundTaskUpdate?: (task: BackgroundTaskRecord) => void | Promise<void>;
  onPlanUpdate?: (update: PlanUpdateEvent) => void | Promise<void>;
  onUsageUpdate?: (usage: ContextUsageSnapshot) => void | Promise<void>;
  onConfigOptionUpdate?: (update: {
    configOptions: AcpConfigOption[];
    configValues: Record<string, string>;
  }) => void | Promise<void>;
  onAvailableCommandsUpdate?: (commands: AcpAvailableCommand[]) => void | Promise<void>;
  onSessionInfoUpdate?: (title: string) => void | Promise<void>;
  onCapabilitiesObserved?: (snapshot: AcpCapabilitiesSnapshot) => void;
  hasRunningBackgroundTasks?: () => boolean;
  /** CPU limit for this session's sandbox (auto task sessions get less). */
  sandboxCpus?: string;
  /** The agent's own session ID from an earlier connection, to reopen instead of starting fresh. */
  agentSessionId?: string | null;
  /** Called once a connection has its agent session: reopened, or new (then store the ID). */
  onAgentSession?: (info: AgentSessionInfo) => void;
  /** Quiet / active / near-limit notices for the live timeline. */
  onLiveness?: (update: TurnLivenessPayload) => void;
  /** Receives controls (extend) for the duration of the turn. */
  registerTurnControls?: (controls: TurnControls | null) => void;
  onPermissionRequest?: (
    params: Record<string, unknown> | undefined
  ) => Promise<PermissionRequestOutcome>;
  onQuestionRequest?: (
    params: Record<string, unknown> | undefined
  ) => Promise<QuestionAnswer>;
}

/** How a connection got its agent session. `new` also covers a failed reopen. */
export type AgentSessionOpenMode = "resumed" | "loaded" | "new";

export interface AgentSessionInfo {
  agentSessionId: string;
  how: AgentSessionOpenMode;
}

/**
 * Picks how to reopen a stored agent session from the agent's `initialize` capabilities:
 * `session/resume` (no history replay) first, then `session/load` (replays history), else none.
 * Standard ACP only, so any agent that implements either gets reopening.
 */
export function pickAgentSessionReopenMethod(
  agentCapabilities: Record<string, unknown>
): "session/resume" | "session/load" | null {
  const sessionCaps = agentCapabilities.sessionCapabilities;
  if (isPlainRecord(sessionCaps) && isPlainRecord(sessionCaps.resume)) {
    return "session/resume";
  }
  if (agentCapabilities.loadSession === true) {
    return "session/load";
  }
  return null;
}

export interface RunTurnResult {
  fullText: string;
  usage?: TurnUsageSummary;
}

export type AutonomousTurnHandlers = Pick<
  RunTurnInput,
  | "onDelta"
  | "onThoughtDelta"
  | "onToolCall"
  | "onBackgroundTaskUpdate"
  | "onPlanUpdate"
  | "onUsageUpdate"
  | "onConfigOptionUpdate"
  | "onAvailableCommandsUpdate"
  | "onSessionInfoUpdate"
  | "hasRunningBackgroundTasks"
  | "onLiveness"
  | "registerTurnControls"
  | "onPermissionRequest"
  | "onQuestionRequest"
  | "signal"
>;

export type AutonomousTurnAttach = (handlers: AutonomousTurnHandlers) => Promise<RunTurnResult>;
export type AutonomousTurnHandler = (sessionId: string, attach: AutonomousTurnAttach) => boolean;

export interface AgentRuntime {
  runTurn(input: RunTurnInput): Promise<RunTurnResult>;
  onAutonomousTurn?(handler: AutonomousTurnHandler | null): void;
  invalidateSession?(sessionId: string): Promise<void> | void;
  invalidateByProvider?(providerId: string): Promise<number> | number;
  getPoolSnapshot?(): WarmPoolEntrySnapshot[];
  setSessionConfigOptions?(
    sessionId: string,
    configPatch: Record<string, string>
  ): Promise<{ configOptions: AcpConfigOption[]; configValues: Record<string, string> } | null>;
  getCachedCapabilities?(providerId: string): AcpCapabilitiesSnapshot | null;
  close?(): Promise<void> | void;
}

export interface AcpProcessSpec {
  command: string;
  args: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  sessionCwd?: string;
  /** Extra `session/new` params, e.g. `additionalDirectories` for agents that take them there. */
  sessionNewExtras?: Record<string, unknown>;
}

export type AcpTurnProcessInput = Omit<
  RunTurnInput,
  | "onDelta"
  | "onThoughtDelta"
  | "onToolCall"
  | "onBackgroundTaskUpdate"
  | "onUsageUpdate"
  | "onConfigOptionUpdate"
  | "onAvailableCommandsUpdate"
  | "onSessionInfoUpdate"
  | "onCapabilitiesObserved"
  | "hasRunningBackgroundTasks"
  | "onLiveness"
  | "registerTurnControls"
  | "onPermissionRequest"
  | "onQuestionRequest"
  | "onAgentSession"
  | "signal"
>;

export type BuildAcpProcessSpec = (input: AcpTurnProcessInput) => AcpProcessSpec;

export interface TurnLimitOptions {
  /** Silence limit (ms). Kept as `timeoutMs` for compatibility. */
  timeoutMs?: number;
  /** Total active-time limit per turn (ms). */
  turnMaxMs?: number;
  /** Quiet time before the client is told the agent is still working (ms). */
  quietNoticeMs?: number;
  /** Quiet time after which an autonomous post-turn wakeup settles without an explicit idle signal (ms). */
  autonomousSettleMs?: number;
  /** Maximum time an idle container stays pinned for open post-turn background work (ms). */
  maxBackgroundHoldMs?: number;
}

export interface StdioAcpRuntimeOptions extends TurnLimitOptions {
  buildProcessSpec: BuildAcpProcessSpec;
}

export interface FakeAcpRuntimeOptions extends TurnLimitOptions {
  warmIdleMs?: number;
  maxWarmSessions?: number;
}

interface JsonRpcResponseMessage {
  id?: number | string | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: {
    code?: number;
    message?: string;
  };
}

type RefableStream = {
  ref?: () => void;
  unref?: () => void;
};

interface ActiveTurnExecution {
  input: AutonomousTurnHandlers;
  autonomous?: boolean;
  settleAutonomous?: () => void;
  settled: boolean;
  deltaChain: Promise<void>;
  fullTextParts: string[];
  lastContextUsage: ContextUsageSnapshot | null;
  waitingForHumanCount: number;
  /** Tool calls reported pending/in_progress and not yet completed or failed. */
  openToolCallIds: Set<string>;
  watchdogHandle?: NodeJS.Timeout;
  cleanup: () => void;
  fail: (error: Error) => void;
  /** Any sign of life from the agent: a JSON-RPC frame, stdout or stderr bytes. */
  noteActivity: () => void;
  noteToolCall: (callId: string, status: string) => void;
  pauseTimeoutForHumanWait: () => void;
  resumeTimeoutAfterHumanWait: () => void;
}

function readPositiveMsEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  const parsed = raw ? Number.parseInt(raw, 10) : Number.NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Turn liveness limits (Phase 11). Silence is normal (an agent writing a large file sends no
 * frames until the tool call is complete), so the relay no longer kills a turn after a short quiet
 * spell:
 *  - after QUIET_NOTICE the client is told the agent is "still working, quiet for N";
 *  - the IDLE limit stops a turn only after that long with no activity at all and nothing open
 *    (no running tool call or background task);
 *  - the TURN_MAX limit stops runaway turns, counting active time only (time waiting on the user
 *    is excluded); a warning goes out NEAR_LIMIT before it and the user can extend it.
 */
export const DEFAULT_ACP_TIMEOUT_MS = readPositiveMsEnv("RELAY_ACP_IDLE_TIMEOUT_MS", 20 * 60_000);
export const DEFAULT_TURN_MAX_MS = readPositiveMsEnv("RELAY_ACP_TURN_MAX_MS", 60 * 60_000);
export const DEFAULT_QUIET_NOTICE_MS = 60_000;
export const DEFAULT_AUTONOMOUS_SETTLE_MS = readPositiveMsEnv("RELAY_ACP_AUTONOMOUS_SETTLE_MS", 10_000);
export const DEFAULT_BACKGROUND_HOLD_MAX_MS = readPositiveMsEnv(
  "RELAY_ACP_BACKGROUND_HOLD_MAX_MS",
  DEFAULT_TURN_MAX_MS
);
export const TURN_NEAR_LIMIT_WARNING_MS = 10 * 60_000;
export const TURN_EXTENSION_MS = 30 * 60_000;
/** Grace between session/cancel and a forced kill when a limit stops a turn. */
const LIMIT_STOP_GRACE_MS = 5_000;

export class TurnLimitError extends Error {
  readonly limit: "idle" | "max";
  constructor(limit: "idle" | "max", message: string) {
    super(message);
    this.name = "TurnLimitError";
    this.limit = limit;
  }
}

export interface TurnControls {
  /** Push the total turn limit out by `ms` (the "Keep going" button). Returns the new limit time. */
  extend: (ms: number) => string | null;
}

function formatMinutes(ms: number): string {
  if (ms < 60_000) {
    return `${Math.max(1, Math.round(ms / 1000))}s`;
  }
  return `${Math.round(ms / 60_000)} min`;
}
const MAX_STDERR_BYTES = 16_384;
const MAX_PRIOR_MESSAGES = 20;
const MAX_PRIOR_MESSAGE_CHARS = 2_000;
const MAX_PRIOR_CONTEXT_CHARS = 12_000;

function formatHistoryLines(priorMessages?: readonly ChatMessage[]): string[] {
  if (!priorMessages || priorMessages.length === 0) {
    return [];
  }

  const selectedLines: string[] = [];
  let totalChars = 0;
  const recent = priorMessages.slice(-MAX_PRIOR_MESSAGES);

  for (let i = recent.length - 1; i >= 0; i -= 1) {
    const msg = recent[i];
    if (!msg) {
      continue;
    }
    const roleLabel = msg.role === "user" ? "User" : "Assistant";
    const trimmedContent =
      msg.content.length > MAX_PRIOR_MESSAGE_CHARS
        ? `${msg.content.slice(0, MAX_PRIOR_MESSAGE_CHARS)}... [truncated]`
        : msg.content;
    const line = `${roleLabel}: ${trimmedContent}`;
    if (selectedLines.length > 0 && totalChars + line.length > MAX_PRIOR_CONTEXT_CHARS) {
      break;
    }
    selectedLines.push(line);
    totalChars += line.length;
  }

  selectedLines.reverse();
  return selectedLines;
}

export function extractSupportsImagePrompt(
  agentCapabilities: Record<string, unknown> | null | undefined
): boolean {
  if (!agentCapabilities || typeof agentCapabilities !== "object" || Array.isArray(agentCapabilities)) {
    return false;
  }
  const promptCaps = agentCapabilities.promptCapabilities;
  if (!promptCaps || typeof promptCaps !== "object" || Array.isArray(promptCaps)) {
    return false;
  }
  return (promptCaps as Record<string, unknown>).image === true;
}

/**
 * Relay instructions for the agent: ask multiple-choice questions in a fenced `relay-question`
 * block (the web client renders a clickable form), and keep git worktrees out of `.claude/`.
 * Appended to the system prompt when the agent supports it, so they hold for every turn and
 * survive context compaction; otherwise sent once per ACP connection as a chat note.
 */
export const RELAY_AGENT_INSTRUCTIONS = [
  "Relay app note (applies to this whole conversation): when you need the user to choose between options before you continue, end your reply with exactly one fenced block so the app can show a clickable form, then stop and wait for the answer:",
  "```relay-question",
  '{"question":"Which identity should I use for the commit?","options":[{"label":"Short label","description":"One-line detail"}],"multiSelect":false,"allowFreeText":true}',
  "```",
  "Use 2-6 options with short labels. Only use the block for real choices, not for every reply.",
  "",
  `If you need a separate git worktree, create it under \`${AGENT_WORKTREES_DIR}/<name>\` at the repository root (the app keeps that folder git-ignored), for example \`git worktree add ${AGENT_WORKTREES_DIR}/<name> -b <branch> <base>\`. Never create worktrees under \`.claude/\` (and don't use a built-in worktree tool that puts them there): edits inside \`.claude/\` are refused.`,
  "",
  "Files you make for the user to keep or download (a PDF such as a CV, images, office documents, exports, archives) go in `/workspace/outputs/` when that folder exists, not in the repository unless they belong in it. The app lists everything there in this conversation's artifact library with a download button; mention the file name in your reply.",
  "",
  "Tools already installed in this sandbox (don't search other repositories for them or install your own): Playwright with headless Chromium (`require(\"playwright\")` works from any folder, browsers in `/ms-playwright`; Chromium isn't on PATH). To make a PDF, render HTML with `page.pdf({ format: \"A4\", printBackground: true })`. To check a PDF's pages, render them to PNGs with `pdftoppm -png -r 80 file.pdf /workspace/outputs/.scratch/page` and look at the images (`.scratch/` is for working files: the app doesn't list it for download); `pdfinfo` gives the page count.",
  "",
  "A tool call refused instantly with \"User refused permission\" usually comes from the relay's path rules, not the user: file writes must stay inside the active repository (hidden folders are refused except `.worktrees/<name>/`) or `/workspace/outputs/` (including its `.scratch/` and `.verify/`); secret files (`.env`, `.git/`, agent config such as `.gemini/`) can't be read, and other repositories are off limits. Move the file to an allowed place instead of retrying the same call.",
  "",
  "When the user asks you to wait for CI, a workflow, a deploy, or another external step and then act or report back (such as merging once checks pass), wait synchronously inside the current turn (for example `gh pr checks --watch` or `gh run watch` in the foreground). Do not launch a background watcher or timer and end your turn: an active foreground command stays alive up to the turn limit and is automatically resumed if the relay restarts during a deploy, whereas background work after `end_turn` is lost on restart or container eviction."
].join("\n");

/** The relay instructions as a chat note, for agents that can't take them as a system prompt. */
export const RELAY_QUESTION_PROTOCOL_NOTE = `---\n${RELAY_AGENT_INSTRUCTIONS}`;

/**
 * True when the agent takes a client `systemPrompt` on session/new, load and resume
 * (`sessionCapabilities.systemPrompt`, advertised by claude-agent-acp).
 */
export function supportsClientSystemPrompt(agentCapabilities: Record<string, unknown>): boolean {
  const sessionCaps = agentCapabilities.sessionCapabilities;
  return isPlainRecord(sessionCaps) && isPlainRecord(sessionCaps.systemPrompt);
}

const SELF_APPROVING_MODE_IDS = new Set(["auto", "bypassPermissions", "dontAsk"]);

/**
 * When the agent's current mode approves actions by itself and an asking "default" mode exists,
 * return "default"; otherwise null (leave the mode alone).
 */
export function pickUserApprovalMode(configOptions: readonly AcpConfigOption[]): string | null {
  const modeOption = configOptions.find(
    (option) => option.id === "mode" || option.category === "mode"
  );
  if (!modeOption || !modeOption.currentValue || !SELF_APPROVING_MODE_IDS.has(modeOption.currentValue)) {
    return null;
  }
  return modeOption.options.some((option) => option.value === "default") ? "default" : null;
}

/** One question extracted from an ACP form elicitation (Claude's AskUserQuestion). */
export interface ElicitationQuestion {
  fieldKey: string;
  customKey: string | null;
  prompt: string;
  options: Array<{ id: string; label: string; description?: string }>;
  multiSelect: boolean;
}

/**
 * Parse an `elicitation/create` form request into questions the relay can show. Returns null for
 * requests it can't represent (URL mode, no fields).
 */
export function parseFormElicitation(
  params: Record<string, unknown> | undefined
): { message: string; questions: ElicitationQuestion[] } | null {
  if (!params || (params.mode !== undefined && params.mode !== "form")) {
    return null;
  }
  const message = typeof params.message === "string" ? params.message.trim() : "";
  const schema = isPlainRecord(params.requestedSchema) ? params.requestedSchema : null;
  const properties = schema && isPlainRecord(schema.properties) ? schema.properties : null;
  if (!properties) {
    return null;
  }
  const keys = Object.keys(properties);
  const questions: ElicitationQuestion[] = [];
  for (const key of keys) {
    if (key.endsWith("_custom") && keys.includes(key.slice(0, -"_custom".length))) {
      continue;
    }
    const prop = properties[key];
    if (!isPlainRecord(prop)) {
      continue;
    }
    const isArray = prop.type === "array";
    const items = isArray && isPlainRecord(prop.items) ? prop.items : null;
    const rawOptions = Array.isArray(prop.oneOf)
      ? prop.oneOf
      : Array.isArray(prop.enum)
        ? prop.enum.map((value) => ({ const: value }))
        : items && Array.isArray(items.anyOf)
          ? items.anyOf
          : items && Array.isArray(items.enum)
            ? items.enum.map((value) => ({ const: value }))
            : [];
    const options: ElicitationQuestion["options"] = [];
    for (const raw of rawOptions) {
      if (!isPlainRecord(raw) || (typeof raw.const !== "string" && typeof raw.const !== "number")) {
        continue;
      }
      const value = String(raw.const);
      const label = typeof raw.title === "string" && raw.title.trim() ? raw.title.trim() : value;
      const description =
        typeof raw.description === "string" && raw.description.trim() ? raw.description.trim() : undefined;
      options.push(description ? { id: value, label, description } : { id: value, label });
    }
    const fieldPrompt =
      (typeof prop.description === "string" && prop.description.trim()) ||
      (keys.length <= 2 && message) ||
      (typeof prop.title === "string" && prop.title.trim()) ||
      message ||
      "The agent has a question";
    questions.push({
      fieldKey: key,
      customKey: keys.includes(`${key}_custom`) ? `${key}_custom` : null,
      prompt: fieldPrompt,
      options,
      multiSelect: isArray
    });
  }
  return questions.length > 0 ? { message, questions } : null;
}

/** Build the `elicitation/create` result from the user's answers (one per question, in order). */
export function buildElicitationResult(
  questions: readonly ElicitationQuestion[],
  answers: readonly QuestionAnswer[]
): { action: "accept"; content: Record<string, unknown> } {
  const content: Record<string, unknown> = {};
  questions.forEach((question, index) => {
    const answer = answers[index] ?? {};
    const selected = (answer.selectedOptionIds ?? []).filter((id) =>
      question.options.some((option) => option.id === id)
    );
    const text = answer.text?.trim() ?? "";
    if (question.options.length === 0) {
      if (text) {
        content[question.fieldKey] = text;
      }
      return;
    }
    if (selected.length > 0) {
      content[question.fieldKey] = question.multiSelect ? selected : selected[0];
    }
    if (text) {
      if (question.customKey) {
        content[question.customKey] = text;
      } else if (selected.length === 0) {
        content[question.fieldKey] = question.multiSelect ? [text] : text;
      }
    }
  });
  return { action: "accept", content };
}

export function formatPromptWithContext(input: {
  prompt: string;
  repoName: string | null;
  attachedScopePaths?: readonly string[];
  priorMessages?: readonly ChatMessage[];
  fallbackImages?: readonly TurnImageAttachment[];
  /** Append the one-time relay-question protocol note after the request. */
  includeQuestionProtocol?: boolean;
}): string {
  const body = formatPromptBody(input);
  return input.includeQuestionProtocol ? `${body}\n\n${RELAY_QUESTION_PROTOCOL_NOTE}` : body;
}

function formatPromptBody(input: {
  prompt: string;
  repoName: string | null;
  attachedScopePaths?: readonly string[];
  priorMessages?: readonly ChatMessage[];
  fallbackImages?: readonly TurnImageAttachment[];
}): string {
  const sections: string[] = [];
  const includeScope =
    input.repoName === null || (input.attachedScopePaths?.length ?? 0) > 0;

  if (includeScope) {
    const scopeLines = [
      "Workspace scope:",
      input.repoName !== null
        ? `- Writable target repository: ${input.repoName}`
        : "- Target repository: none (read-only session)"
    ];
    if (input.attachedScopePaths && input.attachedScopePaths.length > 0) {
      scopeLines.push(`- Attached read-only resources: ${input.attachedScopePaths.join(", ")}`);
    }
    sections.push(scopeLines.join("\n"));
  }

  if (input.fallbackImages && input.fallbackImages.length > 0) {
    sections.push(
      [
        "Attached images (read-only files in sandbox; vision prompt blocks unavailable for this provider):",
        ...input.fallbackImages.map((img) => `- ${img.filename}: ${img.containerPath}`)
      ].join("\n")
    );
  }

  const historyLines = formatHistoryLines(input.priorMessages);
  if (historyLines.length > 0) {
    sections.push(
      ["Previous conversation context (most recent turns):", ...historyLines].join("\n")
    );
  }

  if (sections.length === 0) {
    return input.prompt;
  }

  // Keep a leading `/command` first, or Claude Code reads it as plain text.
  const command = parseLeadingSlashCommand(input.prompt);
  if (command) {
    const request = command.rest.trim();
    return [
      formatSlashCommandLine(command),
      "",
      ...sections,
      ...(request ? ["", "Current user request:", request] : [])
    ].join("\n");
  }

  return [...sections, "", "Current user request:", input.prompt].join("\n");
}

export function resolveFakeAcpScriptPath(): string {
  if (import.meta.url.startsWith("file:")) {
    return fileURLToPath(new NodeURL("../../scripts/fake-acp-agent.mjs", import.meta.url));
  }
  return path.resolve(process.cwd(), "scripts/fake-acp-agent.mjs");
}

type ParsedSessionUpdate =
  | { kind: "message"; delta: string }
  | { kind: "thought"; delta: string }
  | { kind: "tool_call"; update: ToolCallUpdate; rawMeta: RawToolCallMetadata }
  | { kind: "background_task_update"; task: BackgroundTaskRecord }
  | { kind: "session_state"; state: "idle" | "active" }
  | { kind: "plan_update"; entries: PlanStepEntry[]; focus?: string }
  | { kind: "usage_update"; usage: ContextUsageSnapshot }
  | { kind: "config_option_update"; configOptions: AcpConfigOption[] }
  | { kind: "current_mode_update"; modeId: string }
  | { kind: "available_commands_update"; availableCommands: AcpAvailableCommand[] }
  | { kind: "session_info_update"; title: string };

function isSubstantiveAutonomousUpdate(update: ParsedSessionUpdate): boolean {
  switch (update.kind) {
    case "message":
    case "thought":
      return update.delta.length > 0;
    case "tool_call":
    case "plan_update":
      return true;
    default:
      return false;
  }
}

export function parseUsageUpdate(updateObj: Record<string, unknown>): ContextUsageSnapshot | null {
  const used = updateObj.used;
  const size = updateObj.size;
  if (
    typeof used !== "number" ||
    !Number.isFinite(used) ||
    used < 0 ||
    typeof size !== "number" ||
    !Number.isFinite(size) ||
    size <= 0
  ) {
    return null;
  }
  const rateLimit = parseAgentRateLimit(
    isPlainRecord(updateObj._meta) ? updateObj._meta["_claude/rateLimit"] : undefined
  );
  return {
    used: Math.trunc(used),
    size: Math.trunc(size),
    ...(rateLimit ? { rateLimit } : {})
  };
}

const RATE_LIMIT_WINDOWS: Record<string, { window: AgentRateLimitInfo["window"]; label: string }> = {
  five_hour: { window: "5h", label: "5-hour limit" },
  seven_day: { window: "weekly", label: "Weekly · all models" },
  seven_day_opus: { window: "weekly", label: "Weekly · Opus" },
  seven_day_sonnet: { window: "weekly", label: "Weekly · Sonnet" }
};

/** Parse Claude's `rate_limit_info` (SDKRateLimitInfo) forwarded in `_meta["_claude/rateLimit"]`. */
export function parseAgentRateLimit(raw: unknown): AgentRateLimitInfo | null {
  if (!isPlainRecord(raw) || typeof raw.rateLimitType !== "string") {
    return null;
  }
  const known = RATE_LIMIT_WINDOWS[raw.rateLimitType];
  if (!known) {
    return null;
  }
  const utilization =
    typeof raw.utilization === "number" && Number.isFinite(raw.utilization)
      ? Math.max(0, Math.min(100, raw.utilization <= 1 ? raw.utilization * 100 : raw.utilization))
      : null;
  const resetsAt =
    typeof raw.resetsAt === "number" && Number.isFinite(raw.resetsAt)
      ? new Date(raw.resetsAt < 1e12 ? raw.resetsAt * 1000 : raw.resetsAt).toISOString()
      : null;
  const status =
    raw.status === "allowed" || raw.status === "allowed_warning" || raw.status === "rejected"
      ? raw.status
      : "unknown";
  return { window: known.window, label: known.label, utilization, resetsAt, status };
}

function readTokenCount(usageObj: Record<string, unknown> | null, key: string): number {
  const raw = usageObj?.[key];
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) {
    return 0;
  }
  return Math.trunc(raw);
}

export function parsePromptResultUsage(
  result: Record<string, unknown> | undefined,
  lastContextUsage: ContextUsageSnapshot | null,
  durationMs: number
): TurnUsageSummary | null {
  const usageObj = isPlainRecord(result?.usage) ? result.usage : null;
  if (!usageObj && !lastContextUsage) {
    return null;
  }
  const inputTokens = readTokenCount(usageObj, "inputTokens");
  const outputTokens = readTokenCount(usageObj, "outputTokens");
  const cachedReadTokens = readTokenCount(usageObj, "cachedReadTokens");
  const cachedWriteTokens = readTokenCount(usageObj, "cachedWriteTokens");
  const thoughtTokens = readTokenCount(usageObj, "thoughtTokens");
  const explicitTotal = readTokenCount(usageObj, "totalTokens");
  const totalTokens = explicitTotal > 0 ? explicitTotal : inputTokens + outputTokens;
  const stopReason =
    typeof result?.stopReason === "string" && result.stopReason.trim().length > 0
      ? result.stopReason.trim()
      : null;

  return {
    inputTokens,
    outputTokens,
    cachedReadTokens,
    cachedWriteTokens,
    thoughtTokens,
    totalTokens,
    contextUsed: lastContextUsage?.used ?? null,
    contextSize: lastContextUsage?.size ?? null,
    stopReason,
    durationMs: Math.max(0, Math.trunc(durationMs))
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function parseConfigOptions(raw: unknown): AcpConfigOption[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const result: AcpConfigOption[] = [];
  for (const item of raw) {
    if (!isPlainRecord(item)) {
      continue;
    }
    const id = typeof item.id === "string" ? item.id.trim() : "";
    if (!id) {
      continue;
    }
    const name = typeof item.name === "string" && item.name.trim().length > 0 ? item.name.trim() : id;
    const category =
      typeof item.category === "string" && item.category.trim().length > 0
        ? item.category.trim()
        : undefined;
    const type = typeof item.type === "string" && item.type.trim().length > 0 ? item.type.trim() : "select";
    const currentValue =
      typeof item.currentValue === "string"
        ? item.currentValue
        : typeof item.value === "string"
          ? item.value
          : "";
    const rawChoices = Array.isArray(item.options) ? item.options : [];
    const options: AcpConfigOptionChoice[] = [];
    for (const choice of rawChoices) {
      if (!isPlainRecord(choice)) {
        continue;
      }
      const value =
        typeof choice.value === "string"
          ? choice.value
          : typeof choice.id === "string"
            ? choice.id
            : "";
      if (!value) {
        continue;
      }
      const label =
        typeof choice.name === "string" && choice.name.trim().length > 0
          ? choice.name.trim()
          : typeof choice.label === "string" && choice.label.trim().length > 0
            ? choice.label.trim()
            : value;
      const description =
        typeof choice.description === "string" && choice.description.trim().length > 0
          ? choice.description.trim()
          : undefined;
      options.push({ value, name: label, ...(description ? { description } : {}) });
    }
    result.push({
      id,
      name,
      ...(category ? { category } : {}),
      type,
      currentValue,
      options
    });
  }
  return result;
}

export function extractConfigValues(configOptions: readonly AcpConfigOption[]): Record<string, string> {
  const values: Record<string, string> = {};
  for (const opt of configOptions) {
    if (opt.id && opt.currentValue) {
      values[opt.id] = opt.currentValue;
    }
  }
  return values;
}

export function findConfigOptionByRole(
  configOptions: readonly AcpConfigOption[],
  role: "model" | "thought_level" | "mode"
): AcpConfigOption | undefined {
  const byCategory = configOptions.find((opt) => opt.category === role);
  if (byCategory) {
    return byCategory;
  }
  if (role === "thought_level") {
    return configOptions.find(
      (opt) => opt.id === "thought_level" || opt.id === "reasoning_effort" || opt.id === "effort"
    );
  }
  return configOptions.find((opt) => opt.id === role);
}

export function parseAvailableCommands(raw: unknown): AcpAvailableCommand[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const result: AcpAvailableCommand[] = [];
  for (const item of raw) {
    if (!isPlainRecord(item)) {
      continue;
    }
    const name = typeof item.name === "string" ? item.name.trim().replace(/^\/+/, "") : "";
    if (!name) {
      continue;
    }
    const description =
      typeof item.description === "string" && item.description.trim().length > 0
        ? item.description.trim()
        : undefined;
    result.push({ name, ...(description ? { description } : {}) });
  }
  return result;
}

export function parseAgentInfo(raw: unknown): AcpAgentInfo | null {
  if (!isPlainRecord(raw)) {
    return null;
  }
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  const version = typeof raw.version === "string" ? raw.version.trim() : "";
  if (!name && !version) {
    return null;
  }
  return { name: name || "ACP Agent", version: version || "unknown" };
}

export function parseAuthMethods(raw: unknown): AcpAuthMethod[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const result: AcpAuthMethod[] = [];
  for (const item of raw) {
    if (!isPlainRecord(item)) {
      continue;
    }
    const id = typeof item.id === "string" ? item.id.trim() : "";
    if (!id) {
      continue;
    }
    const name = typeof item.name === "string" && item.name.trim().length > 0 ? item.name.trim() : id;
    const description =
      typeof item.description === "string" && item.description.trim().length > 0
        ? item.description.trim()
        : undefined;
    result.push({ id, name, ...(description ? { description } : {}) });
  }
  return result;
}

export function parseModes(raw: unknown): { modes: AcpModeInfo[]; currentModeId: string | null } {
  if (!isPlainRecord(raw)) {
    return { modes: [], currentModeId: null };
  }
  const currentModeId =
    typeof raw.currentModeId === "string" && raw.currentModeId.trim().length > 0
      ? raw.currentModeId.trim()
      : null;
  const rawList = Array.isArray(raw.availableModes) ? raw.availableModes : [];
  const modes: AcpModeInfo[] = [];
  for (const item of rawList) {
    if (!isPlainRecord(item)) {
      continue;
    }
    const id = typeof item.id === "string" ? item.id.trim() : "";
    if (!id) {
      continue;
    }
    const name = typeof item.name === "string" && item.name.trim().length > 0 ? item.name.trim() : id;
    const description =
      typeof item.description === "string" && item.description.trim().length > 0
        ? item.description.trim()
        : undefined;
    modes.push({ id, name, ...(description ? { description } : {}) });
  }
  return { modes, currentModeId };
}

export function parseAvailableModels(raw: unknown): AcpModelCatalogEntry[] {
  if (!isPlainRecord(raw)) {
    return [];
  }
  const rawList = Array.isArray(raw.availableModels) ? raw.availableModels : [];
  const seen = new Set<string>();
  const models: AcpModelCatalogEntry[] = [];
  for (const item of rawList) {
    if (!isPlainRecord(item)) {
      continue;
    }
    const modelId =
      typeof item.modelId === "string"
        ? item.modelId.trim()
        : typeof item.id === "string"
          ? item.id.trim()
          : "";
    if (!modelId || seen.has(modelId)) {
      continue;
    }
    seen.add(modelId);
    const name = typeof item.name === "string" && item.name.trim().length > 0 ? item.name.trim() : modelId;
    models.push({ modelId, name });
  }
  return models;
}

function extractTextFromUpdateObj(updateObj: Record<string, unknown>): string | null {
  const content = updateObj.content;
  if (content && typeof content === "object") {
    const contentObj = content as Record<string, unknown>;
    if (
      (contentObj.type === undefined || contentObj.type === "text") &&
      typeof contentObj.text === "string"
    ) {
      return contentObj.text;
    }
  }
  if (typeof updateObj.delta === "string") {
    return updateObj.delta;
  }
  if (typeof updateObj.text === "string") {
    return updateObj.text;
  }
  return null;
}

function extractToolCallDetail(updateObj: Record<string, unknown>): string | undefined {
  if (typeof updateObj.detail === "string" && updateObj.detail.length > 0) {
    return updateObj.detail;
  }
  if (Array.isArray(updateObj.locations)) {
    for (const loc of updateObj.locations) {
      if (loc && typeof loc === "object") {
        const locObj = loc as Record<string, unknown>;
        if (typeof locObj.path === "string" && locObj.path.length > 0) {
          return locObj.path;
        }
        if (typeof locObj.uri === "string" && locObj.uri.length > 0) {
          return locObj.uri;
        }
      }
    }
  }
  if (updateObj.rawInput && typeof updateObj.rawInput === "object") {
    const raw = updateObj.rawInput as Record<string, unknown>;
    for (const key of ["command", "path", "file_path", "filePath"]) {
      if (typeof raw[key] === "string" && (raw[key] as string).length > 0) {
        return raw[key] as string;
      }
    }
  }
  return undefined;
}

const MAX_TOOL_DIFF_BYTES = 512 * 1024;
const MAX_LCS_LINES = 1500;

function toPositiveLineInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return undefined;
  }
  const truncated = Math.trunc(value);
  return truncated >= 1 ? truncated : undefined;
}

function normalizePlanStatus(raw: unknown): PlanStepStatus {
  if (typeof raw !== "string") {
    return "pending";
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === "completed" || normalized === "done") {
    return "completed";
  }
  if (normalized === "in_progress" || normalized === "running" || normalized === "active") {
    return "in_progress";
  }
  return "pending";
}

function parsePlanEntries(rawEntries: unknown): PlanStepEntry[] {
  if (!Array.isArray(rawEntries)) {
    return [];
  }
  const entries: PlanStepEntry[] = [];
  for (const item of rawEntries) {
    if (!item || typeof item !== "object") {
      continue;
    }
    const obj = item as Record<string, unknown>;
    const rawContent =
      typeof obj.content === "string"
        ? obj.content
        : typeof obj.title === "string"
          ? obj.title
          : typeof obj.step === "string"
            ? obj.step
            : "";
    const content = rawContent.trim();
    if (!content) {
      continue;
    }
    const rawPriority = typeof obj.priority === "string" ? obj.priority.trim().toLowerCase() : "";
    const priority =
      rawPriority === "high" || rawPriority === "medium" || rawPriority === "low"
        ? rawPriority
        : undefined;
    entries.push({
      content,
      status: normalizePlanStatus(obj.status),
      ...(priority ? { priority } : {})
    });
  }
  return entries;
}

function normalizeToolCallKind(
  rawKind: unknown,
  title: string,
  rawInput?: Record<string, unknown>,
  toolName?: string
): ToolCallKind | undefined {
  const normalizedTool = toolName?.trim().toLowerCase() ?? "";
  if (
    normalizedTool === "invoke_subagent" ||
    normalizedTool === "run_workflow" ||
    normalizedTool === "schedule"
  ) {
    return "subagent";
  }
  const kindToken = typeof rawKind === "string" ? rawKind.trim().toLowerCase() : "";
  if (
    kindToken === "read" ||
    kindToken === "edit" ||
    kindToken === "execute" ||
    kindToken === "search" ||
    kindToken === "think" ||
    kindToken === "subagent" ||
    kindToken === "other"
  ) {
    return kindToken;
  }
  if (/write|patch|create|delete|replace|update/.test(kindToken)) {
    return "edit";
  }
  if (/view|inspect|file/.test(kindToken)) {
    return "read";
  }
  if (/bash|shell|terminal|command|run/.test(kindToken)) {
    return "execute";
  }
  if (/grep|glob|find|list/.test(kindToken)) {
    return "search";
  }
  if (rawInput && typeof rawInput.command === "string" && rawInput.command.trim().length > 0) {
    return "execute";
  }
  const titleLower = title.toLowerCase();
  if (/\b(edit|write|patch|replace|create file|update file|save)\b/.test(titleLower)) {
    return "edit";
  }
  if (/\b(grep|search|glob|find files|list dir)\b/.test(titleLower)) {
    return "search";
  }
  if (/\b(read|view|analyze|analyz|inspect|file )\b/.test(titleLower)) {
    return "read";
  }
  if (/\b(run|command|exec|terminal|bash|test|lint|build)\b/.test(titleLower)) {
    return "execute";
  }
  return undefined;
}

function extractToolCallLocation(updateObj: Record<string, unknown>): {
  path?: string;
  lineStart?: number;
  lineEnd?: number;
} {
  if (Array.isArray(updateObj.locations)) {
    for (const loc of updateObj.locations) {
      if (!loc || typeof loc !== "object") {
        continue;
      }
      const locObj = loc as Record<string, unknown>;
      const locPath =
        typeof locObj.path === "string" && locObj.path.length > 0
          ? locObj.path
          : typeof locObj.uri === "string" && locObj.uri.length > 0
            ? locObj.uri
            : undefined;
      const lineStart =
        toPositiveLineInt(locObj.startLine) ??
        toPositiveLineInt(locObj.lineStart) ??
        toPositiveLineInt(locObj.line);
      const rawLineEnd = toPositiveLineInt(locObj.endLine) ?? toPositiveLineInt(locObj.lineEnd);
      const lineEnd =
        rawLineEnd !== undefined && (lineStart === undefined || rawLineEnd >= lineStart)
          ? rawLineEnd
          : undefined;
      if (locPath || lineStart !== undefined) {
        return {
          ...(locPath ? { path: locPath } : {}),
          ...(lineStart !== undefined ? { lineStart } : {}),
          ...(lineEnd !== undefined ? { lineEnd } : {})
        };
      }
    }
  }
  if (updateObj.rawInput && typeof updateObj.rawInput === "object") {
    const raw = updateObj.rawInput as Record<string, unknown>;
    const rawPath =
      typeof raw.path === "string" && raw.path.length > 0
        ? raw.path
        : typeof raw.file_path === "string" && raw.file_path.length > 0
          ? raw.file_path
          : typeof raw.filePath === "string" && raw.filePath.length > 0
            ? raw.filePath
            : undefined;
    const lineStart =
      toPositiveLineInt(raw.StartLine) ??
      toPositiveLineInt(raw.startLine) ??
      toPositiveLineInt(raw.lineStart) ??
      toPositiveLineInt(raw.line) ??
      toPositiveLineInt(raw.offset);
    const rawLineEnd =
      toPositiveLineInt(raw.EndLine) ??
      toPositiveLineInt(raw.endLine) ??
      toPositiveLineInt(raw.lineEnd);
    const lineEnd =
      rawLineEnd !== undefined && (lineStart === undefined || rawLineEnd >= lineStart)
        ? rawLineEnd
        : undefined;
    if (rawPath || lineStart !== undefined) {
      return {
        ...(rawPath ? { path: rawPath } : {}),
        ...(lineStart !== undefined ? { lineStart } : {}),
        ...(lineEnd !== undefined ? { lineEnd } : {})
      };
    }
  }
  return {};
}

function splitDiffLines(text: string): string[] {
  if (!text) {
    return [];
  }
  const normalized = text.endsWith("\n") ? text.slice(0, -1) : text;
  if (!normalized && text.length === 1) {
    return [""];
  }
  return normalized.length === 0 ? [] : normalized.split("\n");
}

function countDiffLines(
  oldText: string,
  newText: string
): { linesAdded: number; linesRemoved: number } | undefined {
  const totalBytes = Buffer.byteLength(oldText, "utf8") + Buffer.byteLength(newText, "utf8");
  if (totalBytes > MAX_TOOL_DIFF_BYTES) {
    return undefined;
  }
  const oldLines = splitDiffLines(oldText);
  const newLines = splitDiffLines(newText);

  let prefix = 0;
  while (
    prefix < oldLines.length &&
    prefix < newLines.length &&
    oldLines[prefix] === newLines[prefix]
  ) {
    prefix += 1;
  }

  let oldSuffix = oldLines.length - 1;
  let newSuffix = newLines.length - 1;
  while (oldSuffix >= prefix && newSuffix >= prefix && oldLines[oldSuffix] === newLines[newSuffix]) {
    oldSuffix -= 1;
    newSuffix -= 1;
  }

  const oldMid = oldLines.slice(prefix, oldSuffix + 1);
  const newMid = newLines.slice(prefix, newSuffix + 1);
  if (oldMid.length === 0 && newMid.length === 0) {
    return { linesAdded: 0, linesRemoved: 0 };
  }
  if (oldMid.length === 0) {
    return { linesAdded: newMid.length, linesRemoved: 0 };
  }
  if (newMid.length === 0) {
    return { linesAdded: 0, linesRemoved: oldMid.length };
  }

  if (oldMid.length > MAX_LCS_LINES || newMid.length > MAX_LCS_LINES) {
    return { linesAdded: newMid.length, linesRemoved: oldMid.length };
  }

  // Rolling 1D DP row for LCS length to avoid matching middle unchanged lines as add+remove.
  let prevRow = new Uint32Array(newMid.length + 1);
  let currRow = new Uint32Array(newMid.length + 1);
  for (let i = 1; i <= oldMid.length; i += 1) {
    currRow.fill(0);
    for (let j = 1; j <= newMid.length; j += 1) {
      if (oldMid[i - 1] === newMid[j - 1]) {
        currRow[j] = (prevRow[j - 1] ?? 0) + 1;
      } else {
        const up = prevRow[j] ?? 0;
        const left = currRow[j - 1] ?? 0;
        currRow[j] = up >= left ? up : left;
      }
    }
    const tmp = prevRow;
    prevRow = currRow;
    currRow = tmp;
  }

  const lcs = prevRow[newMid.length] ?? 0;
  return {
    linesRemoved: oldMid.length - lcs,
    linesAdded: newMid.length - lcs
  };
}

function extractToolCallDiffStats(
  updateObj: Record<string, unknown>
): { linesAdded: number; linesRemoved: number } | undefined {
  let totalAdded = 0;
  let totalRemoved = 0;
  let sawDiff = false;

  const accumulateDiffObj = (obj: Record<string, unknown>) => {
    const oldText = typeof obj.oldText === "string" ? obj.oldText : typeof obj.old_text === "string" ? obj.old_text : null;
    const newText = typeof obj.newText === "string" ? obj.newText : typeof obj.new_text === "string" ? obj.new_text : null;
    if (oldText === null && newText === null) {
      return;
    }
    const counts = countDiffLines(oldText ?? "", newText ?? "");
    if (!counts) {
      return;
    }
    sawDiff = true;
    totalAdded += counts.linesAdded;
    totalRemoved += counts.linesRemoved;
  };

  if (Array.isArray(updateObj.content)) {
    for (const entry of updateObj.content) {
      if (!entry || typeof entry !== "object") {
        continue;
      }
      const entryObj = entry as Record<string, unknown>;
      if (entryObj.type === "diff" || "oldText" in entryObj || "newText" in entryObj) {
        accumulateDiffObj(entryObj);
      }
    }
  } else if (updateObj.content && typeof updateObj.content === "object") {
    const contentObj = updateObj.content as Record<string, unknown>;
    if (contentObj.type === "diff" || "oldText" in contentObj || "newText" in contentObj) {
      accumulateDiffObj(contentObj);
    }
  }

  if (!sawDiff && updateObj.diff && typeof updateObj.diff === "object") {
    accumulateDiffObj(updateObj.diff as Record<string, unknown>);
  }

  return sawDiff ? { linesAdded: totalAdded, linesRemoved: totalRemoved } : undefined;
}

function extractToolContentText(rawContent: unknown): string | undefined {
  if (typeof rawContent === "string" && rawContent.trim().length > 0) {
    return rawContent;
  }
  if (!Array.isArray(rawContent)) {
    return undefined;
  }
  const parts: string[] = [];
  for (const item of rawContent) {
    if (!item || typeof item !== "object") {
      continue;
    }
    const obj = item as Record<string, unknown>;
    if (typeof obj.text === "string" && obj.text.length > 0) {
      parts.push(obj.text);
      continue;
    }
    if (obj.content && typeof obj.content === "object") {
      const inner = obj.content as Record<string, unknown>;
      if (typeof inner.text === "string" && inner.text.length > 0) {
        parts.push(inner.text);
      }
    }
  }
  const joined = parts.join("\n").trim();
  return joined.length > 0 ? joined : undefined;
}

function parseNativeBackgroundTaskUpdate(
  sessionUpdate: string,
  updateObj: Record<string, unknown>
): BackgroundTaskRecord | null {
  const rawTask = isPlainRecord(updateObj.task) ? updateObj.task : updateObj;
  const id =
    (typeof rawTask.id === "string" && rawTask.id.trim()) ||
    (typeof rawTask.taskId === "string" && rawTask.taskId.trim()) ||
    (typeof rawTask.subagentId === "string" && rawTask.subagentId.trim()) ||
    (typeof rawTask.toolCallId === "string" && rawTask.toolCallId.trim()) ||
    (typeof rawTask.callId === "string" && rawTask.callId.trim()) ||
    "";
  if (!id) {
    return null;
  }
  const rawKind = typeof rawTask.kind === "string" ? rawTask.kind.trim().toLowerCase() : "";
  const kind: BackgroundTaskKind =
    rawKind === "command" ||
    rawKind === "subagent" ||
    rawKind === "workflow" ||
    rawKind === "schedule"
      ? rawKind
      : sessionUpdate === "subagent_update"
        ? "subagent"
        : sessionUpdate === "terminal_update"
          ? "command"
          : "other";
  const rawStatus = typeof rawTask.status === "string" ? rawTask.status.trim().toLowerCase() : "running";
  const status: BackgroundTaskStatus =
    rawStatus === "completed" || rawStatus === "done" || rawStatus === "succeeded"
      ? "completed"
      : rawStatus === "failed" || rawStatus === "error"
        ? "failed"
        : rawStatus === "cancelled" || rawStatus === "canceled" || rawStatus === "killed"
          ? "cancelled"
          : "running";
  const title =
    (typeof rawTask.title === "string" && rawTask.title.trim()) ||
    (typeof rawTask.role === "string" && rawTask.role.trim()) ||
    (typeof rawTask.name === "string" && rawTask.name.trim()) ||
    (kind === "subagent" ? "Subagent" : "Background task");
  const subtitle =
    typeof rawTask.subtitle === "string" && rawTask.subtitle.trim()
      ? rawTask.subtitle.trim()
      : typeof rawTask.typeName === "string" && rawTask.typeName.trim()
        ? rawTask.typeName.trim()
        : undefined;
  const startedAt =
    typeof rawTask.startedAt === "string" && rawTask.startedAt.trim()
      ? rawTask.startedAt.trim()
      : new Date().toISOString();
  const completedAt =
    typeof rawTask.completedAt === "string" && rawTask.completedAt.trim()
      ? rawTask.completedAt.trim()
      : status !== "running"
        ? new Date().toISOString()
        : undefined;
  const exitCode =
    typeof rawTask.exitCode === "number" && Number.isFinite(rawTask.exitCode)
      ? rawTask.exitCode
      : typeof rawTask.exit_code === "number" && Number.isFinite(rawTask.exit_code)
        ? rawTask.exit_code
        : undefined;
  const detail =
    typeof rawTask.detail === "string" && rawTask.detail.trim()
      ? rawTask.detail.trim()
      : typeof rawTask.output === "string" && rawTask.output.trim()
        ? rawTask.output.trim()
        : undefined;
  return {
    id,
    kind,
    title,
    ...(subtitle ? { subtitle } : {}),
    status,
    startedAt,
    ...(completedAt ? { completedAt } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(detail ? { detail } : {}),
    ...(typeof rawTask.isDaemon === "boolean" ? { isDaemon: rawTask.isDaemon } : {}),
    ...(typeof rawTask.parentCallId === "string" && rawTask.parentCallId.trim()
      ? { parentCallId: rawTask.parentCallId.trim() }
      : {})
  };
}

export function extractSessionUpdate(
  params: Record<string, unknown> | undefined
): ParsedSessionUpdate | null {
  if (!params) {
    return null;
  }
  const update = params.update;
  if (update && typeof update === "object") {
    const updateObj = update as Record<string, unknown>;
    const sessionUpdate = updateObj.sessionUpdate;
    if (sessionUpdate === "agent_thought_chunk") {
      const text = extractTextFromUpdateObj(updateObj);
      return text !== null ? { kind: "thought", delta: text } : null;
    }
    if (
      sessionUpdate === "background_task_update" ||
      sessionUpdate === "subagent_update" ||
      sessionUpdate === "task_update" ||
      sessionUpdate === "terminal_update"
    ) {
      const task = parseNativeBackgroundTaskUpdate(sessionUpdate, updateObj);
      return task ? { kind: "background_task_update", task } : null;
    }
    if (
      sessionUpdate === "session_state_changed" ||
      sessionUpdate === "state_update" ||
      sessionUpdate === "session_status"
    ) {
      const rawState =
        typeof updateObj.state === "string"
          ? updateObj.state.trim().toLowerCase()
          : typeof updateObj.status === "string"
            ? updateObj.status.trim().toLowerCase()
            : "";
      if (rawState === "idle" || rawState === "ready" || rawState === "completed") {
        return { kind: "session_state", state: "idle" };
      }
      if (rawState === "active" || rawState === "running" || rawState === "working" || rawState === "busy") {
        return { kind: "session_state", state: "active" };
      }
      return null;
    }
    if (sessionUpdate === "plan") {
      const entries = parsePlanEntries(updateObj.entries);
      const focus =
        typeof updateObj.focus === "string" && updateObj.focus.trim().length > 0
          ? updateObj.focus.trim()
          : undefined;
      if (entries.length === 0 && !focus) {
        return null;
      }
      return {
        kind: "plan_update",
        entries,
        ...(focus ? { focus } : {})
      };
    }
    if (sessionUpdate === "tool_call" || sessionUpdate === "tool_call_update") {
      const rawInput = isPlainRecord(updateObj.rawInput) ? updateObj.rawInput : undefined;
      const rawOutput = isPlainRecord(updateObj.rawOutput) ? updateObj.rawOutput : undefined;
      const toolName =
        typeof updateObj.toolName === "string"
          ? updateObj.toolName
          : typeof updateObj.name === "string"
            ? updateObj.name
            : "";
      const title =
        typeof updateObj.title === "string" && updateObj.title.length > 0
          ? updateObj.title
          : toolName.length > 0
            ? toolName
            : typeof updateObj.kind === "string" && updateObj.kind.length > 0
              ? updateObj.kind
              : "Tool call";

      const isPlanTool = /^(update_steps|todowrite|todo_write)$/i.test(toolName) ||
        /\b(update_steps|todowrite|todo_write)\b/i.test(title);
      if (isPlanTool && rawInput) {
        const entries = parsePlanEntries(rawInput.steps ?? rawInput.todos ?? rawInput.entries);
        if (entries.length > 0) {
          return { kind: "plan_update", entries };
        }
      }

      const isFocusTool = /^update_focus$/i.test(toolName) || /\bupdate_focus\b/i.test(title);
      if (isFocusTool && rawInput && typeof rawInput.focus === "string" && rawInput.focus.trim()) {
        return { kind: "plan_update", entries: [], focus: rawInput.focus.trim() };
      }

      const callId =
        typeof updateObj.toolCallId === "string" && updateObj.toolCallId.length > 0
          ? updateObj.toolCallId
          : typeof updateObj.callId === "string" && updateObj.callId.length > 0
            ? updateObj.callId
            : "tool-call";
      const status =
        typeof updateObj.status === "string" && updateObj.status.length > 0
          ? updateObj.status
          : sessionUpdate === "tool_call"
            ? "in_progress"
            : "updated";
      const kind = normalizeToolCallKind(updateObj.kind ?? toolName, title, rawInput, toolName);
      const detail = extractToolCallDetail(updateObj);
      const location = extractToolCallLocation(updateObj);
      const diffStats = extractToolCallDiffStats(updateObj);
      const toolSummary =
        typeof rawInput?.toolSummary === "string" && rawInput.toolSummary.trim().length > 0
          ? rawInput.toolSummary.trim()
          : undefined;
      const subagentRole =
        typeof rawInput?.Role === "string" && rawInput.Role.trim().length > 0
          ? rawInput.Role.trim()
          : undefined;
      const subagentType =
        typeof rawInput?.TypeName === "string" && rawInput.TypeName.trim().length > 0
          ? rawInput.TypeName.trim()
          : undefined;
      const isBackground = Boolean(
        rawInput?.IsDaemon === true ||
          (typeof rawInput?.WaitMsBeforeAsync === "number" && rawInput.WaitMsBeforeAsync <= 1000) ||
          toolName === "invoke_subagent"
      );
      const exitCode =
        typeof rawOutput?.exit_code === "number" && Number.isFinite(rawOutput.exit_code)
          ? rawOutput.exit_code
          : undefined;
      const contentText = extractToolContentText(updateObj.content);

      const toolUpdate: ToolCallUpdate = {
        callId,
        title,
        status,
        detail,
        ...(kind ? { kind } : {}),
        ...(toolName ? { toolName } : {}),
        ...(toolSummary ? { toolSummary } : {}),
        ...(subagentRole ? { subagentRole } : {}),
        ...(subagentType ? { subagentType } : {}),
        ...(isBackground ? { isBackground } : {}),
        ...(exitCode !== undefined ? { exitCode } : {}),
        ...(location.path ? { path: location.path } : {}),
        ...(location.lineStart !== undefined ? { lineStart: location.lineStart } : {}),
        ...(location.lineEnd !== undefined ? { lineEnd: location.lineEnd } : {}),
        ...(diffStats ? diffStats : {})
      };

      const rawMeta: RawToolCallMetadata = {
        callId,
        ...(toolName ? { toolName } : {}),
        title,
        status,
        ...(detail ? { detail } : {}),
        ...(kind ? { kind } : {}),
        ...(rawInput ? { rawInput } : {}),
        ...(rawOutput ? { rawOutput } : {}),
        ...(contentText ? { contentText } : {})
      };

      return {
        kind: "tool_call",
        update: toolUpdate,
        rawMeta
      };
    }
    if (sessionUpdate === "usage_update") {
      const usage = parseUsageUpdate(updateObj);
      return usage ? { kind: "usage_update", usage } : null;
    }
    if (sessionUpdate === "config_option_update") {
      return {
        kind: "config_option_update",
        configOptions: parseConfigOptions(updateObj.configOptions)
      };
    }
    if (sessionUpdate === "current_mode_update") {
      const modeId =
        typeof updateObj.currentModeId === "string" && updateObj.currentModeId.trim().length > 0
          ? updateObj.currentModeId.trim()
          : typeof updateObj.modeId === "string" && updateObj.modeId.trim().length > 0
            ? updateObj.modeId.trim()
            : "";
      return modeId ? { kind: "current_mode_update", modeId } : null;
    }
    if (sessionUpdate === "available_commands_update") {
      return {
        kind: "available_commands_update",
        availableCommands: parseAvailableCommands(updateObj.availableCommands)
      };
    }
    if (sessionUpdate === "session_info_update") {
      const title = typeof updateObj.title === "string" ? updateObj.title.trim() : "";
      return title ? { kind: "session_info_update", title } : null;
    }
    if (sessionUpdate === undefined || sessionUpdate === "agent_message_chunk") {
      const text = extractTextFromUpdateObj(updateObj);
      return text !== null ? { kind: "message", delta: text } : null;
    }
  }
  if (typeof params.delta === "string") {
    return { kind: "message", delta: params.delta };
  }
  return null;
}

export interface LiveAcpConnectionOptions {
  spec: AcpProcessSpec;
  providerId?: string;
  defaultSessionId: string;
  defaultRepoPath: string;
  initialMode?: SessionMode;
  initialModel?: string | null;
  initialEffort?: ReasoningEffort | null;
  initialAcpConfig?: Record<string, string>;
  initialRepoName: string | null;
  /** Agent session to reopen (see `RunTurnInput.agentSessionId`). */
  resumeAgentSessionId?: string | null;
  onAgentSession?: (info: AgentSessionInfo) => void;
  extractProviderMeta?: (initResult: unknown, newSessionResult: unknown) => ProviderMeta | null;
  timeoutMs?: number;
  turnMaxMs?: number;
  quietNoticeMs?: number;
  autonomousSettleMs?: number;
  maxBackgroundHoldMs?: number;
  onAutonomousTurnRequest?: (attach: AutonomousTurnAttach) => boolean;
  onBackgroundWorkChange?: (hasBackgroundWork: boolean) => void;
}

/**
 * Long-lived JSON-RPC stdio client connection owning one ACP process and initialized session.
 * Supports multi-turn `session/prompt` execution, interactive pause/resume, and clean teardown.
 */
export class LiveAcpConnection {
  private readonly child: ChildProcessByStdio<Writable, Readable, Readable>;
  private readonly spec: AcpProcessSpec;
  readonly providerId: string;
  private readonly defaultSessionId: string;
  private readonly defaultRepoPath: string;
  private readonly initialMode?: SessionMode;
  private readonly initialModel?: string | null;
  private readonly initialEffort?: ReasoningEffort | null;
  private readonly initialAcpConfig?: Record<string, string>;
  private readonly initialRepoName: string | null;
  private readonly resumeAgentSessionId: string | null;
  private readonly onAgentSession?: (info: AgentSessionInfo) => void;
  /** How this connection got its agent session; history is only pasted in for "new". */
  private agentSessionOpenMode: AgentSessionOpenMode = "new";
  /** True while `session/load` replays history: those updates are already in the relay. */
  private replayingHistory = false;
  private readonly extractProviderMeta?: (
    initResult: unknown,
    newSessionResult: unknown
  ) => ProviderMeta | null;
  private readonly timeoutMs: number;
  private readonly turnMaxMs: number;
  private readonly quietNoticeMs: number;
  private readonly autonomousSettleMs: number;
  private readonly maxBackgroundHoldMs: number;
  private readonly onAutonomousTurnRequest?: (attach: AutonomousTurnAttach) => boolean;
  private readonly onBackgroundWorkChange?: (hasBackgroundWork: boolean) => void;
  private readonly openBackgroundTaskIds = new Set<string>();
  private readonly postTurnOpenToolCallIds = new Set<string>();
  private readonly pendingIdleBackgroundUpdates = new Map<string, BackgroundTaskRecord>();
  private backgroundHoldStartedAt: number | null = null;
  private lastReportedBackgroundWork = false;

  private activeAcpSessionId: string | undefined;
  private agentInfo: AcpAgentInfo | null = null;
  private agentCapabilities: Record<string, unknown> = {};
  private authMethods: AcpAuthMethod[] = [];
  private configOptions: AcpConfigOption[] = [];
  private modes: AcpModeInfo[] = [];
  private currentModeId: string | null = null;
  private availableModels: AcpModelCatalogEntry[] = [];
  private availableCommands: AcpAvailableCommand[] = [];
  private providerMeta: ProviderMeta | null = null;
  private initialized = false;
  private initPromise: Promise<void> | null = null;
  private closePromise: Promise<void> | null = null;
  private childClosed = false;
  private disposed = false;
  private broken = false;
  private stdoutBuffer = "";
  private stderrText = "";
  /** The relay-question protocol note goes out with the first prompt of each connection. */
  private questionProtocolSent = false;
  private nextRequestId = 1;
  private termTimer: NodeJS.Timeout | undefined;
  private killTimer: NodeJS.Timeout | undefined;
  private readonly pendingRequests = new Map<
    number,
    { resolve: (result: Record<string, unknown> | undefined) => void; reject: (err: Error) => void }
  >();
  private readonly closeListeners = new Set<() => void>();
  private readonly closeResolvers: Array<() => void> = [];
  private activeTurn: ActiveTurnExecution | null = null;

  constructor(options: LiveAcpConnectionOptions) {
    this.spec = options.spec;
    this.providerId = options.providerId ?? DEFAULT_PROVIDER_ID;
    this.defaultSessionId = options.defaultSessionId;
    this.defaultRepoPath = options.defaultRepoPath;
    this.initialMode = options.initialMode;
    this.initialModel = options.initialModel;
    this.initialEffort = options.initialEffort;
    this.initialAcpConfig = options.initialAcpConfig;
    this.initialRepoName = options.initialRepoName;
    this.resumeAgentSessionId = options.resumeAgentSessionId?.trim() || null;
    this.onAgentSession = options.onAgentSession;
    this.extractProviderMeta = options.extractProviderMeta;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_ACP_TIMEOUT_MS;
    this.turnMaxMs = options.turnMaxMs ?? DEFAULT_TURN_MAX_MS;
    this.quietNoticeMs = Math.min(
      options.quietNoticeMs ?? DEFAULT_QUIET_NOTICE_MS,
      Math.max(1, Math.floor(this.timeoutMs / 2))
    );
    this.autonomousSettleMs = options.autonomousSettleMs ?? DEFAULT_AUTONOMOUS_SETTLE_MS;
    this.maxBackgroundHoldMs = options.maxBackgroundHoldMs ?? DEFAULT_BACKGROUND_HOLD_MAX_MS;
    this.onAutonomousTurnRequest = options.onAutonomousTurnRequest;
    this.onBackgroundWorkChange = options.onBackgroundWorkChange;

    this.child = spawn(options.spec.command, options.spec.args, {
      cwd: options.spec.cwd,
      env: options.spec.env,
      stdio: ["pipe", "pipe", "pipe"]
    });

    this.child.stdin.on("error", () => {
      // Handled via child close/error events.
    });

    this.child.stderr.on("data", (chunk: Buffer) => {
      this.activeTurn?.noteActivity();
      if (this.stderrText.length < MAX_STDERR_BYTES) {
        this.stderrText += chunk.toString("utf8").slice(0, MAX_STDERR_BYTES - this.stderrText.length);
      }
    });

    this.child.stdout.on("data", (chunk: Buffer) => {
      // Partial lines count too: a large frame streaming in is activity.
      this.activeTurn?.noteActivity();
      this.stdoutBuffer += chunk.toString("utf8");
      let newlineIdx = this.stdoutBuffer.indexOf("\n");
      while (newlineIdx !== -1) {
        const line = this.stdoutBuffer.slice(0, newlineIdx);
        this.stdoutBuffer = this.stdoutBuffer.slice(newlineIdx + 1);
        this.handleStdoutLine(line);
        newlineIdx = this.stdoutBuffer.indexOf("\n");
      }
    });

    this.child.on("error", (err) => {
      this.broken = true;
      this.failConnection(new Error(`Failed to spawn ACP process: ${err.message}`));
    });

    this.child.on("close", (code, signal) => {
      this.childClosed = true;
      if (this.termTimer) {
        clearTimeout(this.termTimer);
        this.termTimer = undefined;
      }
      if (this.killTimer) {
        clearTimeout(this.killTimer);
        this.killTimer = undefined;
      }
      if (this.stdoutBuffer.trim().length > 0 && this.activeTurn && !this.activeTurn.settled) {
        this.handleStdoutLine(this.stdoutBuffer);
        this.stdoutBuffer = "";
      }

      const stderrDetail = this.stderrText.trim();
      const exitInfo = code !== null ? `exit code ${code}` : `signal ${signal ?? "unknown"}`;
      const exitError = new Error(
        stderrDetail
          ? `ACP process failed (${exitInfo}): ${stderrDetail}`
          : `ACP process exited unexpectedly (${exitInfo})`
      );
      if (!this.disposed && (code !== 0 || this.activeTurn || this.pendingRequests.size > 0)) {
        this.broken = true;
      }
      this.failConnection(exitError);

      for (const listener of this.closeListeners) {
        listener();
      }
      this.closeListeners.clear();
      while (this.closeResolvers.length > 0) {
        this.closeResolvers.pop()?.();
      }
    });
  }

  getAcpSessionId(): string | undefined {
    return this.activeAcpSessionId;
  }

  isAlive(): boolean {
    return (
      !this.disposed &&
      !this.broken &&
      !this.childClosed &&
      this.child.exitCode === null &&
      this.child.signalCode === null &&
      !this.child.stdin.destroyed
    );
  }

  hasOpenBackgroundWork(): boolean {
    if (this.openBackgroundTaskIds.size === 0 && this.postTurnOpenToolCallIds.size === 0) {
      return false;
    }
    if (
      this.backgroundHoldStartedAt !== null &&
      Date.now() - this.backgroundHoldStartedAt >= this.maxBackgroundHoldMs
    ) {
      return false;
    }
    return true;
  }

  getRemainingBackgroundHoldMs(): number {
    if (!this.hasOpenBackgroundWork() || this.backgroundHoldStartedAt === null) {
      return 0;
    }
    return Math.max(0, this.maxBackgroundHoldMs - (Date.now() - this.backgroundHoldStartedAt));
  }

  private syncBackgroundWorkState(): void {
    const hasRawWork =
      this.openBackgroundTaskIds.size > 0 || this.postTurnOpenToolCallIds.size > 0;
    if (hasRawWork) {
      if (this.backgroundHoldStartedAt === null) {
        this.backgroundHoldStartedAt = Date.now();
      }
    } else {
      this.backgroundHoldStartedAt = null;
    }
    const effective = this.hasOpenBackgroundWork();
    if (effective !== this.lastReportedBackgroundWork) {
      this.lastReportedBackgroundWork = effective;
      this.onBackgroundWorkChange?.(effective);
    }
  }

  private tryOpenAutonomousTurn(): boolean {
    if (
      this.activeTurn ||
      !this.initialized ||
      this.replayingHistory ||
      this.disposed ||
      !this.isAlive() ||
      !this.onAutonomousTurnRequest
    ) {
      return false;
    }
    const accepted = this.onAutonomousTurnRequest((handlers) =>
      this.attachAutonomousTurn(handlers)
    );
    return Boolean(accepted && this.activeTurn);
  }

  onUnexpectedClose(listener: () => void): () => void {
    if (this.childClosed) {
      listener();
      return () => {};
    }
    this.closeListeners.add(listener);
    return () => {
      this.closeListeners.delete(listener);
    };
  }

  private refActive(): void {
    this.child.ref?.();
    (this.child.stdin as unknown as RefableStream)?.ref?.();
    (this.child.stdout as unknown as RefableStream)?.ref?.();
    (this.child.stderr as unknown as RefableStream)?.ref?.();
  }

  private unrefIdle(): void {
    if (this.childClosed) {
      return;
    }
    this.child.unref?.();
    (this.child.stdin as unknown as RefableStream)?.unref?.();
    (this.child.stdout as unknown as RefableStream)?.unref?.();
    (this.child.stderr as unknown as RefableStream)?.unref?.();
  }

  private writeJsonRpcPayload(payload: Record<string, unknown>): void {
    if (!this.childClosed && !this.child.stdin.destroyed && this.child.stdin.writable) {
      this.child.stdin.write(`${JSON.stringify(payload)}\n`, () => {});
    }
  }

  private sendRequest(
    method: string,
    params: Record<string, unknown>
  ): Promise<Record<string, unknown> | undefined> {
    if (!this.isAlive()) {
      return Promise.reject(new Error("ACP process is not alive"));
    }
    const id = this.nextRequestId++;
    return new Promise((resolve, reject) => {
      this.pendingRequests.set(id, { resolve, reject });
      const payload = `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`;
      this.child.stdin.write(payload, (err) => {
        if (err) {
          this.pendingRequests.delete(id);
          reject(err);
        }
      });
    });
  }

  private failConnection(error: Error): void {
    for (const pending of this.pendingRequests.values()) {
      pending.reject(error);
    }
    this.pendingRequests.clear();
    if (this.activeTurn && !this.activeTurn.settled) {
      this.activeTurn.fail(error);
    }
  }

  private terminateChild(immediate: boolean): void {
    if (!this.child.stdin.destroyed) {
      this.child.stdin.end();
    }
    if (this.childClosed || this.child.exitCode !== null || this.child.signalCode !== null) {
      return;
    }
    const sendKill = () => {
      if (!this.childClosed && this.child.exitCode === null && this.child.signalCode === null) {
        this.child.kill("SIGTERM");
        this.killTimer = setTimeout(() => {
          if (!this.childClosed && this.child.exitCode === null && this.child.signalCode === null) {
            this.child.kill("SIGKILL");
          }
        }, 500);
        this.killTimer.unref();
      }
    };
    if (immediate) {
      sendKill();
    } else if (!this.termTimer) {
      this.termTimer = setTimeout(sendKill, 200);
      this.termTimer.unref();
    }
  }

  private handleStdoutLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) {
      return;
    }
    let message: JsonRpcResponseMessage;
    try {
      message = JSON.parse(trimmed) as JsonRpcResponseMessage;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.broken = true;
      this.failConnection(new Error(`Invalid JSON-RPC output from ACP process: ${detail}`));
      return;
    }

    if (message.id !== undefined && message.id !== null && typeof message.method === "string") {
      const requestId = message.id;
      if (
        !this.activeTurn &&
        (message.method === "session/request_permission" ||
          message.method === "elicitation/create" ||
          message.method === "relay/ask_question" ||
          message.method === "session/ask_question" ||
          message.method === "session/request_user_input")
      ) {
        this.tryOpenAutonomousTurn();
      }
      const turn = this.activeTurn;
      if (message.method === "session/request_permission" && turn?.input.onPermissionRequest && !turn.settled) {
        turn.pauseTimeoutForHumanWait();
        void Promise.resolve()
          .then(() => turn.input.onPermissionRequest!(message.params))
          .then(
            (result) => {
              turn.resumeTimeoutAfterHumanWait();
              if (!turn.settled) {
                this.writeJsonRpcPayload({ jsonrpc: "2.0", id: requestId, result });
              }
            },
            (err) => {
              turn.resumeTimeoutAfterHumanWait();
              if (err instanceof TurnCancelledError || turn.input.signal?.aborted) {
                this.writeJsonRpcPayload({
                  jsonrpc: "2.0",
                  id: requestId,
                  result: { outcome: { outcome: "cancelled" } }
                });
                return;
              }
              this.writeJsonRpcPayload({
                jsonrpc: "2.0",
                id: requestId,
                error: {
                  code: -32000,
                  message: err instanceof Error ? err.message : String(err)
                }
              });
            }
          );
        return;
      }

      if (message.method === "elicitation/create" && turn?.input.onQuestionRequest && !turn.settled) {
        const parsed = parseFormElicitation(message.params);
        if (!parsed) {
          this.writeJsonRpcPayload({ jsonrpc: "2.0", id: requestId, result: { action: "decline" } });
          return;
        }
        turn.pauseTimeoutForHumanWait();
        void (async () => {
          const answers: QuestionAnswer[] = [];
          for (const question of parsed.questions) {
            answers.push(
              await turn.input.onQuestionRequest!({
                prompt: question.prompt,
                options: question.options,
                allowFreeText: true
              })
            );
          }
          return buildElicitationResult(parsed.questions, answers);
        })().then(
          (result) => {
            turn.resumeTimeoutAfterHumanWait();
            if (!turn.settled) {
              this.writeJsonRpcPayload({ jsonrpc: "2.0", id: requestId, result });
            }
          },
          () => {
            turn.resumeTimeoutAfterHumanWait();
            this.writeJsonRpcPayload({ jsonrpc: "2.0", id: requestId, result: { action: "cancel" } });
          }
        );
        return;
      }

      if (
        (message.method === "relay/ask_question" ||
          message.method === "session/ask_question" ||
          message.method === "session/request_user_input") &&
        turn?.input.onQuestionRequest &&
        !turn.settled
      ) {
        turn.pauseTimeoutForHumanWait();
        void Promise.resolve()
          .then(() => turn.input.onQuestionRequest!(message.params))
          .then(
            (result) => {
              turn.resumeTimeoutAfterHumanWait();
              if (!turn.settled) {
                this.writeJsonRpcPayload({ jsonrpc: "2.0", id: requestId, result });
              }
            },
            (err) => {
              turn.resumeTimeoutAfterHumanWait();
              this.writeJsonRpcPayload({
                jsonrpc: "2.0",
                id: requestId,
                error: {
                  code: -32000,
                  message: err instanceof Error ? err.message : String(err)
                }
              });
            }
          );
        return;
      }

      this.writeJsonRpcPayload({
        jsonrpc: "2.0",
        id: requestId,
        error: {
          code: -32601,
          message: "Interactive client capabilities are disabled in Phase 1"
        }
      });
      return;
    }

    if (message.method === "session/update") {
      const parsedUpdate = extractSessionUpdate(message.params);
      if (!parsedUpdate) {
        return;
      }

      if (parsedUpdate.kind === "config_option_update") {
        if (parsedUpdate.configOptions.length > 0) {
          this.configOptions = parsedUpdate.configOptions;
        }
      } else if (parsedUpdate.kind === "current_mode_update") {
        this.currentModeId = parsedUpdate.modeId;
      } else if (parsedUpdate.kind === "available_commands_update") {
        this.availableCommands = parsedUpdate.availableCommands;
      } else if (parsedUpdate.kind === "background_task_update") {
        if (parsedUpdate.task.status === "running") {
          this.openBackgroundTaskIds.add(parsedUpdate.task.id);
        } else {
          this.openBackgroundTaskIds.delete(parsedUpdate.task.id);
        }
        if (!this.activeTurn && !this.replayingHistory) {
          if (this.pendingIdleBackgroundUpdates.has(parsedUpdate.task.id)) {
            this.pendingIdleBackgroundUpdates.delete(parsedUpdate.task.id);
          } else if (this.pendingIdleBackgroundUpdates.size >= 50) {
            const oldestKey = this.pendingIdleBackgroundUpdates.keys().next().value;
            if (oldestKey !== undefined) {
              this.pendingIdleBackgroundUpdates.delete(oldestKey);
            }
          }
          this.pendingIdleBackgroundUpdates.set(parsedUpdate.task.id, parsedUpdate.task);
        }
        this.syncBackgroundWorkState();
      } else if (
        parsedUpdate.kind === "tool_call" &&
        this.postTurnOpenToolCallIds.has(parsedUpdate.update.callId)
      ) {
        const normalized = parsedUpdate.update.status.trim().toLowerCase();
        if (normalized !== "pending" && normalized !== "in_progress" && normalized !== "running") {
          this.postTurnOpenToolCallIds.delete(parsedUpdate.update.callId);
          this.syncBackgroundWorkState();
        }
      }

      if (parsedUpdate.kind === "session_state") {
        if (
          parsedUpdate.state === "idle" &&
          this.activeTurn?.autonomous &&
          !this.activeTurn.settled &&
          this.activeTurn.openToolCallIds.size === 0 &&
          this.activeTurn.waitingForHumanCount === 0
        ) {
          this.activeTurn.settleAutonomous?.();
        }
        return;
      }

      if (
        !this.activeTurn &&
        this.initialized &&
        !this.replayingHistory &&
        !this.disposed &&
        isSubstantiveAutonomousUpdate(parsedUpdate)
      ) {
        this.tryOpenAutonomousTurn();
      }

      const turn = this.activeTurn;
      if (!turn || turn.settled || this.replayingHistory) {
        return;
      }
      turn.noteActivity();

      if (parsedUpdate.kind === "message" && parsedUpdate.delta.length > 0) {
        turn.fullTextParts.push(parsedUpdate.delta);
        turn.deltaChain = turn.deltaChain.then(() => turn.input.onDelta(parsedUpdate.delta));
        turn.deltaChain.catch((err) => {
          turn.fail(err instanceof Error ? err : new Error(String(err)));
        });
      } else if (parsedUpdate.kind === "thought" && parsedUpdate.delta.length > 0) {
        if (turn.input.onThoughtDelta) {
          turn.deltaChain = turn.deltaChain.then(() => turn.input.onThoughtDelta!(parsedUpdate.delta));
          turn.deltaChain.catch((err) => {
            turn.fail(err instanceof Error ? err : new Error(String(err)));
          });
        }
      } else if (parsedUpdate.kind === "tool_call") {
        turn.noteToolCall(parsedUpdate.update.callId, parsedUpdate.update.status);
        if (turn.input.onToolCall) {
          turn.deltaChain = turn.deltaChain.then(() =>
            turn.input.onToolCall!(parsedUpdate.update, parsedUpdate.rawMeta)
          );
          turn.deltaChain.catch((err) => {
            turn.fail(err instanceof Error ? err : new Error(String(err)));
          });
        }
      } else if (parsedUpdate.kind === "background_task_update") {
        if (turn.input.onBackgroundTaskUpdate) {
          const task = parsedUpdate.task;
          turn.deltaChain = turn.deltaChain.then(() => turn.input.onBackgroundTaskUpdate!(task));
          turn.deltaChain.catch((err) => {
            turn.fail(err instanceof Error ? err : new Error(String(err)));
          });
        }
      } else if (parsedUpdate.kind === "plan_update") {
        if (turn.input.onPlanUpdate) {
          const planPayload: PlanUpdateEvent = {
            entries: parsedUpdate.entries,
            ...(parsedUpdate.focus ? { focus: parsedUpdate.focus } : {})
          };
          turn.deltaChain = turn.deltaChain.then(() => turn.input.onPlanUpdate!(planPayload));
          turn.deltaChain.catch((err) => {
            turn.fail(err instanceof Error ? err : new Error(String(err)));
          });
        }
      } else if (parsedUpdate.kind === "usage_update") {
        turn.lastContextUsage = parsedUpdate.usage;
        if (turn.input.onUsageUpdate) {
          const usageSnapshot = parsedUpdate.usage;
          turn.deltaChain = turn.deltaChain.then(() => turn.input.onUsageUpdate!(usageSnapshot));
          turn.deltaChain.catch((err) => {
            turn.fail(err instanceof Error ? err : new Error(String(err)));
          });
        }
      } else if (parsedUpdate.kind === "config_option_update") {
        if (turn.input.onConfigOptionUpdate) {
          const payload = {
            configOptions: this.configOptions,
            configValues: extractConfigValues(this.configOptions)
          };
          turn.deltaChain = turn.deltaChain.then(() => turn.input.onConfigOptionUpdate!(payload));
          turn.deltaChain.catch((err) => {
            turn.fail(err instanceof Error ? err : new Error(String(err)));
          });
        }
      } else if (parsedUpdate.kind === "available_commands_update") {
        if (this.initialized && turn.input.onAvailableCommandsUpdate) {
          const commands = this.availableCommands;
          turn.deltaChain = turn.deltaChain.then(() => turn.input.onAvailableCommandsUpdate!(commands));
          turn.deltaChain.catch((err) => {
            turn.fail(err instanceof Error ? err : new Error(String(err)));
          });
        }
      } else if (parsedUpdate.kind === "session_info_update") {
        if (turn.input.onSessionInfoUpdate) {
          const title = parsedUpdate.title;
          turn.deltaChain = turn.deltaChain.then(() => turn.input.onSessionInfoUpdate!(title));
          turn.deltaChain.catch((err) => {
            turn.fail(err instanceof Error ? err : new Error(String(err)));
          });
        }
      }
      return;
    }

    if (typeof message.id === "number") {
      const pending = this.pendingRequests.get(message.id);
      if (!pending) {
        return;
      }
      this.pendingRequests.delete(message.id);
      if (message.error) {
        const rpcErr = new Error(
          message.error.message || `ACP JSON-RPC error (${message.error.code ?? "unknown"})`
        ) as Error & { code?: number };
        if (typeof message.error.code === "number") {
          rpcErr.code = message.error.code;
        }
        pending.reject(rpcErr);
      } else {
        pending.resolve(message.result);
      }
    }
  }

  getCapabilitiesSnapshot(): AcpCapabilitiesSnapshot {
    return {
      providerId: this.providerId,
      agentInfo: this.agentInfo,
      agentCapabilities: this.agentCapabilities,
      authMethods: this.authMethods,
      configOptions: this.configOptions,
      modes: this.modes,
      currentModeId: this.currentModeId,
      availableModels: this.availableModels,
      availableCommands: this.availableCommands,
      providerMeta: this.providerMeta,
      fetchedAt: new Date().toISOString()
    };
  }

  async probeCapabilities(): Promise<AcpCapabilitiesSnapshot> {
    await this.ensureInitialized();
    if (this.availableCommands.length === 0) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return this.getCapabilitiesSnapshot();
  }

  private resolveTargetConfigId(key: string): string {
    if (key === "model") {
      return findConfigOptionByRole(this.configOptions, "model")?.id ?? "model";
    }
    if (key === "effort" || key === "thought_level" || key === "reasoning_effort") {
      return findConfigOptionByRole(this.configOptions, "thought_level")?.id ?? "thought_level";
    }
    if (key === "mode") {
      return findConfigOptionByRole(this.configOptions, "mode")?.id ?? "mode";
    }
    return key;
  }

  async setConfigOptions(
    patch: Record<string, string>
  ): Promise<{ configOptions: AcpConfigOption[]; configValues: Record<string, string> }> {
    await this.ensureInitialized();
    return await this.applyConfigPatch(patch);
  }

  private async applyConfigPatch(
    patch: Record<string, string>,
    options: { skipUnsupportedEffort?: boolean } = {}
  ): Promise<{ configOptions: AcpConfigOption[]; configValues: Record<string, string> }> {
    const acpSessionId = this.activeAcpSessionId ?? this.defaultSessionId;

    const resolvedEntries = new Map<string, string>();
    for (const [rawKey, rawValue] of Object.entries(patch)) {
      if (typeof rawValue !== "string" || rawValue.trim().length === 0) {
        continue;
      }
      const targetId = this.resolveTargetConfigId(rawKey);
      resolvedEntries.set(targetId, rawValue.trim());
    }

    const modelConfigId = this.resolveTargetConfigId("model");
    const thoughtLevelConfigId = this.resolveTargetConfigId("thought_level");
    // Apply model first so model-dependent options (e.g. orchestrator dropping thought_level) update first.
    const orderedEntries = [...resolvedEntries.entries()].sort(([a], [b]) => {
      if (a === modelConfigId && b !== modelConfigId) return -1;
      if (b === modelConfigId && a !== modelConfigId) return 1;
      if (a === thoughtLevelConfigId && b !== thoughtLevelConfigId) return 1;
      if (b === thoughtLevelConfigId && a !== thoughtLevelConfigId) return -1;
      return 0;
    });

    for (const [configId, value] of orderedEntries) {
      if (options.skipUnsupportedEffort && configId === thoughtLevelConfigId) {
        const effortOpt = findConfigOptionByRole(this.configOptions, "thought_level");
        if (
          !effortOpt ||
          (effortOpt.options.length > 0 && !effortOpt.options.some((choice) => choice.value === value))
        ) {
          continue;
        }
      }

      let result: Record<string, unknown> | undefined;
      try {
        result = await this.sendRequest("session/set_config_option", {
          sessionId: acpSessionId,
          configId,
          value
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const code =
          error instanceof Error &&
          "code" in error &&
          typeof (error as { code?: unknown }).code === "number"
            ? (error as { code: number }).code
            : undefined;
        if (
          options.skipUnsupportedEffort &&
          configId === thoughtLevelConfigId &&
          (code === -32602 || /not offered|unsupported|invalid params/i.test(message))
        ) {
          continue;
        }
        throw new AcpConfigError(message, "config_rejected");
      }

      const returnedOptions = parseConfigOptions(result?.configOptions);
      if (returnedOptions.length > 0) {
        this.configOptions = returnedOptions;
      } else {
        this.configOptions = this.configOptions.map((opt) =>
          opt.id === configId ? { ...opt, currentValue: value } : opt
        );
      }
      if (configId === "mode") {
        this.currentModeId = value;
      }
    }

    return {
      configOptions: this.configOptions,
      configValues: extractConfigValues(this.configOptions)
    };
  }

  /**
   * Reopens the stored agent session when the agent supports it. Returns null (start a new
   * session) when there is nothing to reopen, the agent can't, or reopening fails.
   *
   * When a reopen carrying the relay `systemPrompt` fails, it is retried once without it, so an
   * agent that refuses a system prompt on reopen keeps the conversation's history; the relay
   * instructions then go out as the first-message note instead.
   */
  private async reopenAgentSession(
    sessionParams: Record<string, unknown>
  ): Promise<{ agentSessionId: string; how: AgentSessionOpenMode; result: Record<string, unknown> | undefined } | null> {
    const agentSessionId = this.resumeAgentSessionId;
    if (!agentSessionId) {
      return null;
    }
    const method = pickAgentSessionReopenMethod(this.agentCapabilities);
    if (!method) {
      return null;
    }
    const how: AgentSessionOpenMode = method === "session/resume" ? "resumed" : "loaded";
    const attempt = async (params: Record<string, unknown>) => {
      this.replayingHistory = method === "session/load";
      try {
        return await this.sendRequest(method, { ...params, sessionId: agentSessionId });
      } finally {
        this.replayingHistory = false;
      }
    };
    try {
      return { agentSessionId, how, result: await attempt(sessionParams) };
    } catch {
      if (!("systemPrompt" in sessionParams)) {
        // Missing transcript, unknown ID, agent error: fall back to a new session.
        return null;
      }
    }
    const withoutSystemPrompt = { ...sessionParams };
    delete withoutSystemPrompt.systemPrompt;
    try {
      const result = await attempt(withoutSystemPrompt);
      this.questionProtocolSent = false;
      return { agentSessionId, how, result };
    } catch {
      return null;
    }
  }

  /** How this connection's agent session was opened. */
  getAgentSessionOpenMode(): AgentSessionOpenMode {
    return this.agentSessionOpenMode;
  }

  private async ensureInitialized(): Promise<void> {
    if (this.initPromise) {
      return await this.initPromise;
    }
    this.initPromise = (async () => {
      const initResult = await this.sendRequest("initialize", {
        protocolVersion: 1,
        // Form elicitations let agents (Claude's AskUserQuestion) ask structured questions,
        // which the relay shows in its question form.
        clientCapabilities: { elicitation: { form: true } }
      });
      this.agentInfo = parseAgentInfo(initResult?.agentInfo);
      this.agentCapabilities = isPlainRecord(initResult?.agentCapabilities)
        ? initResult.agentCapabilities
        : {};
      this.authMethods = parseAuthMethods(initResult?.authMethods);

      const systemPromptSupported = supportsClientSystemPrompt(this.agentCapabilities);
      const sessionParams = {
        ...(this.spec.sessionNewExtras ?? {}),
        cwd: this.spec.sessionCwd ?? this.spec.cwd ?? this.defaultRepoPath,
        mcpServers: [],
        ...(systemPromptSupported
          ? {
              systemPrompt: {
                mode: "append",
                content: [{ type: "text", text: RELAY_AGENT_INSTRUCTIONS }]
              }
            }
          : {})
      };
      if (systemPromptSupported) {
        // Already in the system prompt: don't repeat it in the first message.
        this.questionProtocolSent = true;
      }
      const reopened = await this.reopenAgentSession(sessionParams);
      let newSessionResult: Record<string, unknown> | undefined;
      let acpSessionId: string;
      if (reopened) {
        newSessionResult = reopened.result;
        acpSessionId = reopened.agentSessionId;
        this.agentSessionOpenMode = reopened.how;
      } else {
        newSessionResult = await this.sendRequest("session/new", sessionParams);
        acpSessionId =
          typeof newSessionResult?.sessionId === "string"
            ? newSessionResult.sessionId
            : this.defaultSessionId;
        this.agentSessionOpenMode = "new";
      }
      this.activeAcpSessionId = acpSessionId;
      if (typeof newSessionResult?.sessionId === "string" || reopened) {
        this.onAgentSession?.({ agentSessionId: acpSessionId, how: this.agentSessionOpenMode });
      }

      this.configOptions = parseConfigOptions(newSessionResult?.configOptions);
      const parsedModes = parseModes(newSessionResult?.modes);
      this.modes = parsedModes.modes;
      this.currentModeId = parsedModes.currentModeId;
      this.availableModels = parseAvailableModels(newSessionResult?.models);
      this.providerMeta = this.extractProviderMeta
        ? this.extractProviderMeta(initResult, newSessionResult)
        : null;

      const sendLegacyOptionalConfig = async (
        method: string,
        params: Record<string, unknown>
      ): Promise<void> => {
        try {
          await this.sendRequest(method, params);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (!/method not found|-32601|unsupported/i.test(message)) {
            throw error;
          }
        }
      };

      const wantPlanMode = this.initialMode === "plan" || this.initialRepoName === null;

      if (this.configOptions.length > 0) {
        const initialPatch: Record<string, string> = {};
        if (this.initialAcpConfig) {
          for (const [key, value] of Object.entries(this.initialAcpConfig)) {
            if (typeof value === "string" && value.trim().length > 0) {
              initialPatch[key] = value.trim();
            }
          }
        }
        if (wantPlanMode) {
          initialPatch.mode = "plan";
        } else if (initialPatch.mode === undefined) {
          // Never let an agent approve its own actions unless the user chose that: switch a
          // self-approving default mode (e.g. Claude's "auto") to the asking "default" mode.
          const safeMode = pickUserApprovalMode(this.configOptions);
          if (safeMode) {
            initialPatch.mode = safeMode;
          }
        }
        if (this.initialModel) {
          initialPatch.model = this.initialModel;
        }
        if (this.initialEffort) {
          initialPatch.thought_level = this.initialEffort;
        }

        if (Object.keys(initialPatch).length > 0) {
          await this.applyConfigPatch(initialPatch, { skipUnsupportedEffort: true });
        }
      } else {
        if (wantPlanMode) {
          await sendLegacyOptionalConfig("session/set_mode", {
            sessionId: acpSessionId,
            modeId: "plan"
          });
        }
        if (this.initialModel) {
          await sendLegacyOptionalConfig("session/set_model", {
            sessionId: acpSessionId,
            modelId: this.initialModel
          });
        }
        if (this.initialEffort && !isOrchestratorModelId(this.initialModel)) {
          await sendLegacyOptionalConfig("session/set_config_option", {
            sessionId: acpSessionId,
            configId: "reasoning_effort",
            value: this.initialEffort
          });
        }
      }
      this.initialized = true;
    })();
    return await this.initPromise;
  }

  private createActiveTurnContext(options: {
    input: AutonomousTurnHandlers;
    autonomous: boolean;
    tickMs: number;
    onWatchdogTick: (ctx: {
      now: number;
      turn: ActiveTurnExecution;
      getLastActivityAt: () => number;
      setLastActivityAt: (t: number) => void;
    }) => boolean;
    reject: (error: Error) => void;
  }): {
    turn: ActiveTurnExecution;
    turnStartedAt: number;
    getLastActivityAt: () => number;
  } {
    const { input, autonomous, tickMs, onWatchdogTick, reject } = options;
    const turnStartedAt = Date.now();
    let lastActivityAt = turnStartedAt;
    let humanWaitStartedAt: number | null = null;
    let humanWaitTotalMs = 0;
    let turnMaxMs = this.turnMaxMs;
    let quietNotified = false;
    let nearLimitNotified = false;

    const emitLiveness = (update: TurnLivenessPayload) => {
      try {
        input.onLiveness?.(update);
      } catch {
        // Liveness notices are best-effort.
      }
    };
    const activeElapsedMs = (now: number) =>
      now -
      turnStartedAt -
      humanWaitTotalMs -
      (humanWaitStartedAt !== null ? now - humanWaitStartedAt : 0);

    const stopForLimit = (limit: "idle" | "max", message: string) => {
      if (turn.settled) {
        return;
      }
      console.warn(
        `[acp] stopping turn (${limit}): ${message}; quiet ${Date.now() - lastActivityAt}ms, ` +
          `open tool calls [${[...turn.openToolCallIds].join(", ")}]`
      );
      this.broken = true;
      // Ask the agent to stop first; force-kill only if it doesn't exit in time.
      if (this.activeAcpSessionId && !this.child.stdin.destroyed && this.child.stdin.writable) {
        this.child.stdin.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            method: "session/cancel",
            params: { sessionId: this.activeAcpSessionId }
          })}\n`
        );
        const graceTimer = setTimeout(() => this.terminateChild(true), LIMIT_STOP_GRACE_MS);
        graceTimer.unref();
      } else {
        this.terminateChild(true);
      }
      turn.fail(new TurnLimitError(limit, message));
    };

    const watchdogTick = () => {
      if (turn.settled) {
        return;
      }
      const now = Date.now();
      if (turn.waitingForHumanCount > 0) {
        // Waiting on the user is neither silence nor active time.
        return;
      }
      if (
        onWatchdogTick({
          now,
          turn,
          getLastActivityAt: () => lastActivityAt,
          setLastActivityAt: (t) => {
            lastActivityAt = t;
          }
        })
      ) {
        return;
      }
      const quietMs = now - lastActivityAt;
      if (!quietNotified && quietMs >= this.quietNoticeMs) {
        quietNotified = true;
        emitLiveness({ state: "quiet", quietSince: new Date(lastActivityAt).toISOString() });
      }
      if (quietMs >= this.timeoutMs) {
        stopForLimit(
          "idle",
          `ACP turn timed out: no activity from the agent for ${formatMinutes(this.timeoutMs)} (after ${this.timeoutMs}ms)`
        );
        return;
      }
      const activeMs = activeElapsedMs(now);
      // Warn before stopping, even if one tick crosses both points.
      const warnAtMs = turnMaxMs - Math.min(TURN_NEAR_LIMIT_WARNING_MS, Math.floor(turnMaxMs / 6));
      if (!nearLimitNotified && activeMs >= warnAtMs) {
        nearLimitNotified = true;
        emitLiveness({
          state: "near_limit",
          limitAt: new Date(now + Math.max(0, turnMaxMs - activeMs)).toISOString()
        });
      }
      if (activeMs >= turnMaxMs) {
        stopForLimit("max", `ACP turn stopped: reached the ${formatMinutes(turnMaxMs)} turn limit`);
        return;
      }
    };

    const onAbort = () => {
      if (turn.settled) {
        return;
      }
      this.disposed = true;
      if (this.activeAcpSessionId && !this.child.stdin.destroyed && this.child.stdin.writable) {
        const cancelNotification = {
          jsonrpc: "2.0",
          method: "session/cancel",
          params: { sessionId: this.activeAcpSessionId }
        };
        this.child.stdin.write(`${JSON.stringify(cancelNotification)}\n`, () => {
          this.terminateChild(false);
        });
      } else {
        this.terminateChild(true);
      }
      turn.fail(new TurnCancelledError());
    };

    const turn: ActiveTurnExecution = {
      input,
      autonomous,
      settled: false,
      deltaChain: Promise.resolve(),
      fullTextParts: [],
      lastContextUsage: null,
      waitingForHumanCount: 0,
      openToolCallIds: new Set<string>(),
      cleanup: () => {
        if (turn.watchdogHandle) {
          clearInterval(turn.watchdogHandle);
          turn.watchdogHandle = undefined;
        }
        input.signal?.removeEventListener("abort", onAbort);
        try {
          input.registerTurnControls?.(null);
        } catch {
          // Ignore consumer errors during cleanup.
        }
        if (this.activeTurn === turn) {
          this.activeTurn = null;
        }
      },
      fail: (error: Error) => {
        if (turn.settled) {
          return;
        }
        turn.settled = true;
        turn.cleanup();
        reject(error);
      },
      noteActivity: () => {
        lastActivityAt = Date.now();
        if (quietNotified) {
          quietNotified = false;
          emitLiveness({ state: "active" });
        }
      },
      noteToolCall: (callId: string, status: string) => {
        const normalized = status.toLowerCase();
        if (normalized === "pending" || normalized === "in_progress" || normalized === "running") {
          turn.openToolCallIds.add(callId);
        } else {
          turn.openToolCallIds.delete(callId);
        }
      },
      pauseTimeoutForHumanWait: () => {
        turn.waitingForHumanCount += 1;
        if (humanWaitStartedAt === null) {
          humanWaitStartedAt = Date.now();
        }
      },
      resumeTimeoutAfterHumanWait: () => {
        turn.waitingForHumanCount = Math.max(0, turn.waitingForHumanCount - 1);
        if (turn.waitingForHumanCount === 0 && humanWaitStartedAt !== null) {
          humanWaitTotalMs += Date.now() - humanWaitStartedAt;
          humanWaitStartedAt = null;
        }
        turn.noteActivity();
      }
    };

    try {
      input.registerTurnControls?.({
        extend: (ms: number) => {
          if (turn.settled || !(ms > 0)) {
            return null;
          }
          turnMaxMs += ms;
          nearLimitNotified = false;
          emitLiveness({ state: "active" });
          const now = Date.now();
          return new Date(now + (turnMaxMs - activeElapsedMs(now))).toISOString();
        }
      });
    } catch {
      // Controls are optional.
    }

    this.activeTurn = turn;
    turn.watchdogHandle = setInterval(watchdogTick, tickMs);
    turn.watchdogHandle.unref();
    input.signal?.addEventListener("abort", onAbort, { once: true });

    return {
      turn,
      turnStartedAt,
      getLastActivityAt: () => lastActivityAt
    };
  }

  private captureRemainingOpenToolCalls(turn: ActiveTurnExecution): void {
    for (const callId of turn.openToolCallIds) {
      this.postTurnOpenToolCallIds.add(callId);
    }
    this.syncBackgroundWorkState();
  }

  private attachAutonomousTurn(handlers: AutonomousTurnHandlers): Promise<RunTurnResult> {
    if (!this.isAlive()) {
      return Promise.reject(new Error("ACP connection is closed"));
    }
    if (handlers.signal?.aborted) {
      return Promise.reject(new TurnCancelledError());
    }
    if (this.activeTurn) {
      return Promise.reject(new Error("ACP connection already has an active turn"));
    }

    this.refActive();

    return new Promise<RunTurnResult>((resolve, reject) => {
      let settlingAutonomous = false;
      const tickMs = Math.max(
        15,
        Math.min(
          1_000,
          Math.floor(Math.min(this.timeoutMs, this.quietNoticeMs, this.autonomousSettleMs) / 4)
        )
      );

      const settleAutonomous = () => {
        if (turn.settled || settlingAutonomous) {
          return;
        }
        settlingAutonomous = true;
        if (turn.watchdogHandle) {
          clearInterval(turn.watchdogHandle);
          turn.watchdogHandle = undefined;
        }
        const settleSnapshotAt = getLastActivityAt();
        const finish = () => {
          if (turn.settled) {
            return;
          }
          const currentChain = turn.deltaChain;
          void currentChain.then(
            () => {
              if (turn.settled) {
                return;
              }
              if (turn.deltaChain !== currentChain) {
                finish();
                return;
              }
              this.captureRemainingOpenToolCalls(turn);
              const durationMs = Math.max(0, settleSnapshotAt - turnStartedAt);
              const usage = parsePromptResultUsage(
                { stopReason: "autonomous", usage: {} },
                turn.lastContextUsage,
                durationMs
              );
              turn.settled = true;
              turn.cleanup();
              this.unrefIdle();
              resolve({
                fullText: turn.fullTextParts.join(""),
                ...(usage ? { usage } : {})
              });
            },
            (err) => {
              turn.fail(err instanceof Error ? err : new Error(String(err)));
            }
          );
        };
        finish();
      };

      const { turn, turnStartedAt, getLastActivityAt } = this.createActiveTurnContext({
        input: handlers,
        autonomous: true,
        tickMs,
        reject,
        onWatchdogTick: ({ now, turn: currentTurn, getLastActivityAt: getLast, setLastActivityAt }) => {
          if (currentTurn.openToolCallIds.size > 0) {
            setLastActivityAt(now);
            return false;
          }
          if (now - getLast() >= this.autonomousSettleMs) {
            settleAutonomous();
            return true;
          }
          return false;
        }
      });

      turn.settleAutonomous = settleAutonomous;

      const bufferedUpdates = [...this.pendingIdleBackgroundUpdates.values()];
      this.pendingIdleBackgroundUpdates.clear();
      if (bufferedUpdates.length > 0 && handlers.onBackgroundTaskUpdate) {
        for (const task of bufferedUpdates) {
          turn.deltaChain = turn.deltaChain.then(() => handlers.onBackgroundTaskUpdate!(task));
          turn.deltaChain.catch((err) => {
            turn.fail(err instanceof Error ? err : new Error(String(err)));
          });
        }
      }
    });
  }

  async executeTurn(
    input: RunTurnInput,
    options: { includePriorHistory?: boolean } = {}
  ): Promise<RunTurnResult> {
    if (!this.isAlive()) {
      throw new Error("ACP connection is closed");
    }
    if (input.signal?.aborted) {
      throw new TurnCancelledError();
    }
    if (this.activeTurn) {
      throw new Error("ACP connection already has an active turn");
    }

    this.postTurnOpenToolCallIds.clear();
    this.pendingIdleBackgroundUpdates.clear();
    this.syncBackgroundWorkState();
    this.refActive();

    return await new Promise<RunTurnResult>((resolve, reject) => {
      const tickMs = Math.max(
        20,
        Math.min(5_000, Math.floor(Math.min(this.timeoutMs, this.quietNoticeMs) / 4))
      );

      const { turn, turnStartedAt } = this.createActiveTurnContext({
        input,
        autonomous: false,
        tickMs,
        reject,
        onWatchdogTick: ({ now, turn: currentTurn, setLastActivityAt }) => {
          if (currentTurn.openToolCallIds.size > 0 || Boolean(input.hasRunningBackgroundTasks?.())) {
            // A running tool call or background task keeps the silence clock at zero.
            setLastActivityAt(now);
          }
          return false;
        }
      });

      void (async () => {
        try {
          await this.ensureInitialized();
          if (turn.settled) {
            return;
          }
          input.onCapabilitiesObserved?.(this.getCapabilitiesSnapshot());
          const turnImages = input.images ?? [];
          const supportsImagePrompt = extractSupportsImagePrompt(this.agentCapabilities);
          const promptText = formatPromptWithContext({
            prompt: input.prompt,
            repoName: input.repoName,
            attachedScopePaths: input.attachedScopePaths,
            // A reopened agent session already has its full history.
            priorMessages:
              options.includePriorHistory && this.agentSessionOpenMode === "new"
                ? input.priorMessages
                : undefined,
            fallbackImages:
              turnImages.length > 0 && !supportsImagePrompt ? turnImages : undefined,
            includeQuestionProtocol: !this.questionProtocolSent
          });
          this.questionProtocolSent = true;
          const promptBlocks: Array<Record<string, unknown>> = [{ type: "text", text: promptText }];
          if (turnImages.length > 0 && supportsImagePrompt) {
            for (const image of turnImages) {
              promptBlocks.push({
                type: "image",
                mimeType: image.mimeType,
                data: image.dataBase64
              });
            }
          }
          const promptResult = await this.sendRequest("session/prompt", {
            sessionId: this.activeAcpSessionId ?? input.sessionId,
            prompt: promptBlocks
          });
          await turn.deltaChain;
          if (turn.settled) {
            return;
          }
          this.captureRemainingOpenToolCalls(turn);
          const durationMs = Math.max(0, Date.now() - turnStartedAt);
          const usage = parsePromptResultUsage(promptResult, turn.lastContextUsage, durationMs);
          turn.settled = true;
          turn.cleanup();
          this.unrefIdle();
          resolve({
            fullText: turn.fullTextParts.join(""),
            ...(usage ? { usage } : {})
          });
        } catch (error) {
          if (error instanceof TurnCancelledError) {
            turn.fail(error);
            return;
          }
          const err = error instanceof Error ? error : new Error(String(error));
          const stderrDetail = this.stderrText.trim();
          this.broken = true;
          turn.fail(
            stderrDetail && !err.message.includes(stderrDetail)
              ? new Error(`${err.message} (${stderrDetail})`)
              : err
          );
        }
      })();
    });
  }

  async close(): Promise<void> {
    if (this.closePromise) {
      return await this.closePromise;
    }
    this.disposed = true;
    this.closePromise = new Promise<void>((resolve) => {
      if (this.childClosed) {
        resolve();
        return;
      }
      this.closeResolvers.push(resolve);
      this.refActive();
      this.terminateChild(false);
    });
    return await this.closePromise;
  }
}

export class StdioAcpRuntime implements AgentRuntime {
  private readonly buildProcessSpec: BuildAcpProcessSpec;
  private readonly timeoutMs: number;
  private readonly turnMaxMs: number | undefined;
  private readonly quietNoticeMs: number | undefined;

  constructor(options: StdioAcpRuntimeOptions) {
    this.buildProcessSpec = options.buildProcessSpec;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_ACP_TIMEOUT_MS;
    this.turnMaxMs = options.turnMaxMs;
    this.quietNoticeMs = options.quietNoticeMs;
  }

  async runTurn(input: RunTurnInput): Promise<RunTurnResult> {
    if (input.signal?.aborted) {
      throw new TurnCancelledError();
    }

    const spec = this.buildProcessSpec({
      sessionId: input.sessionId,
      providerId: input.providerId ?? DEFAULT_PROVIDER_ID,
      repoName: input.repoName,
      repoPath: input.repoPath,
      attachedResources: input.attachedResources,
      attachedScopePaths: input.attachedScopePaths,
      mode: input.mode,
      model: input.model,
      effort: input.effort,
      prompt: input.prompt,
      priorMessages: input.priorMessages
    });

    const connection = new LiveAcpConnection({
      spec,
      providerId: input.providerId ?? DEFAULT_PROVIDER_ID,
      defaultSessionId: input.sessionId,
      defaultRepoPath: input.repoPath,
      initialMode: input.mode,
      initialModel: input.model,
      initialEffort: input.effort,
      initialAcpConfig: input.acpConfig,
      initialRepoName: input.repoName,
      resumeAgentSessionId: input.agentSessionId,
      onAgentSession: input.onAgentSession,
      timeoutMs: this.timeoutMs,
      turnMaxMs: this.turnMaxMs,
      quietNoticeMs: this.quietNoticeMs
    });

    try {
      return await connection.executeTurn(input, { includePriorHistory: true });
    } finally {
      await connection.close();
    }
  }
}

export function createFakeAcpRuntime(options: FakeAcpRuntimeOptions = {}): AgentRuntime {
  const scriptPath = resolveFakeAcpScriptPath();
  const buildProcessSpec: BuildAcpProcessSpec = (input) => ({
    command: process.execPath,
    args: [scriptPath],
    cwd: input.repoPath
  });
  const warmIdleMs = options.warmIdleMs ?? 0;
  if (warmIdleMs > 0) {
    return new WarmAcpSessionPool({
      buildProcessSpec,
      timeoutMs: options.timeoutMs,
      turnMaxMs: options.turnMaxMs,
      quietNoticeMs: options.quietNoticeMs,
      autonomousSettleMs: options.autonomousSettleMs,
      maxBackgroundHoldMs: options.maxBackgroundHoldMs,
      warmIdleMs,
      maxWarmSessions: options.maxWarmSessions
    });
  }
  return new StdioAcpRuntime({
    timeoutMs: options.timeoutMs,
    turnMaxMs: options.turnMaxMs,
    quietNoticeMs: options.quietNoticeMs,
    buildProcessSpec
  });
}
