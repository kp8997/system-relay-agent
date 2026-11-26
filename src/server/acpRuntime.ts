import { spawn, type ChildProcessByStdio } from "node:child_process";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath, URL as NodeURL } from "node:url";
import {
  DEFAULT_PROVIDER_ID,
  type AttachedResource,
  type ChatMessage,
  type QuestionAnswer,
  type ReasoningEffort,
  type SessionMode
} from "../shared/chat.js";
import { WarmAcpSessionPool, type WarmPoolEntrySnapshot } from "./sessionPool.js";

export class TurnCancelledError extends Error {
  constructor(message = "Turn cancelled") {
    super(message);
    this.name = "TurnCancelledError";
  }
}

export interface ToolCallUpdate {
  callId: string;
  title: string;
  status: string;
  detail?: string;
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
  prompt: string;
  priorMessages?: ChatMessage[];
  signal?: AbortSignal;
  onDelta: (delta: string) => void | Promise<void>;
  onThoughtDelta?: (delta: string) => void | Promise<void>;
  onToolCall?: (update: ToolCallUpdate) => void | Promise<void>;
  onPermissionRequest?: (
    params: Record<string, unknown> | undefined
  ) => Promise<PermissionRequestOutcome>;
  onQuestionRequest?: (
    params: Record<string, unknown> | undefined
  ) => Promise<QuestionAnswer>;
}

export interface RunTurnResult {
  fullText: string;
}

export interface AgentRuntime {
  runTurn(input: RunTurnInput): Promise<RunTurnResult>;
  invalidateSession?(sessionId: string): Promise<void> | void;
  invalidateByProvider?(providerId: string): Promise<number> | number;
  getPoolSnapshot?(): WarmPoolEntrySnapshot[];
  close?(): Promise<void> | void;
}

export interface AcpProcessSpec {
  command: string;
  args: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  sessionCwd?: string;
}

export type AcpTurnProcessInput = Omit<
  RunTurnInput,
  | "onDelta"
  | "onThoughtDelta"
  | "onToolCall"
  | "onPermissionRequest"
  | "onQuestionRequest"
  | "signal"
>;

export type BuildAcpProcessSpec = (input: AcpTurnProcessInput) => AcpProcessSpec;

export interface StdioAcpRuntimeOptions {
  buildProcessSpec: BuildAcpProcessSpec;
  timeoutMs?: number;
}

export interface FakeAcpRuntimeOptions {
  timeoutMs?: number;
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
  input: RunTurnInput;
  settled: boolean;
  deltaChain: Promise<void>;
  fullTextParts: string[];
  waitingForHumanCount: number;
  timeoutHandle?: NodeJS.Timeout;
  cleanup: () => void;
  fail: (error: Error) => void;
  scheduleInactivityTimer: () => void;
  pauseTimeoutForHumanWait: () => void;
  resumeTimeoutAfterHumanWait: () => void;
}

export const DEFAULT_ACP_TIMEOUT_MS = 180_000;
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

export function formatPromptWithContext(input: {
  prompt: string;
  repoName: string | null;
  attachedScopePaths?: readonly string[];
  priorMessages?: readonly ChatMessage[];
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

  const historyLines = formatHistoryLines(input.priorMessages);
  if (historyLines.length > 0) {
    sections.push(
      ["Previous conversation context (most recent turns):", ...historyLines].join("\n")
    );
  }

  if (sections.length === 0) {
    return input.prompt;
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
  | { kind: "tool_call"; update: ToolCallUpdate };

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

function extractSessionUpdate(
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
    if (sessionUpdate === "tool_call" || sessionUpdate === "tool_call_update") {
      const callId =
        typeof updateObj.toolCallId === "string" && updateObj.toolCallId.length > 0
          ? updateObj.toolCallId
          : typeof updateObj.callId === "string" && updateObj.callId.length > 0
            ? updateObj.callId
            : "tool-call";
      const title =
        typeof updateObj.title === "string" && updateObj.title.length > 0
          ? updateObj.title
          : typeof updateObj.toolName === "string" && updateObj.toolName.length > 0
            ? updateObj.toolName
            : typeof updateObj.kind === "string" && updateObj.kind.length > 0
              ? updateObj.kind
              : "Tool call";
      const status =
        typeof updateObj.status === "string" && updateObj.status.length > 0
          ? updateObj.status
          : sessionUpdate === "tool_call"
            ? "in_progress"
            : "updated";
      return {
        kind: "tool_call",
        update: {
          callId,
          title,
          status,
          detail: extractToolCallDetail(updateObj)
        }
      };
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
  initialRepoName: string | null;
  timeoutMs?: number;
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
  private readonly initialRepoName: string | null;
  private readonly timeoutMs: number;

  private activeAcpSessionId: string | undefined;
  private initPromise: Promise<void> | null = null;
  private closePromise: Promise<void> | null = null;
  private childClosed = false;
  private disposed = false;
  private broken = false;
  private stdoutBuffer = "";
  private stderrText = "";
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
    this.initialRepoName = options.initialRepoName;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_ACP_TIMEOUT_MS;

    this.child = spawn(options.spec.command, options.spec.args, {
      cwd: options.spec.cwd,
      env: options.spec.env,
      stdio: ["pipe", "pipe", "pipe"]
    });

    this.child.stdin.on("error", () => {
      // Handled via child close/error events.
    });

    this.child.stderr.on("data", (chunk: Buffer) => {
      if (this.stderrText.length < MAX_STDERR_BYTES) {
        this.stderrText += chunk.toString("utf8").slice(0, MAX_STDERR_BYTES - this.stderrText.length);
      }
    });

    this.child.stdout.on("data", (chunk: Buffer) => {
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
      const turn = this.activeTurn;
      if (!turn || turn.settled) {
        return;
      }
      turn.scheduleInactivityTimer();
      const parsedUpdate = extractSessionUpdate(message.params);
      if (!parsedUpdate) {
        return;
      }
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
        if (turn.input.onToolCall) {
          turn.deltaChain = turn.deltaChain.then(() => turn.input.onToolCall!(parsedUpdate.update));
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
        pending.reject(
          new Error(message.error.message || `ACP JSON-RPC error (${message.error.code ?? "unknown"})`)
        );
      } else {
        pending.resolve(message.result);
      }
    }
  }

  private async ensureInitialized(): Promise<void> {
    if (this.initPromise) {
      return await this.initPromise;
    }
    this.initPromise = (async () => {
      await this.sendRequest("initialize", {
        protocolVersion: 1,
        clientCapabilities: {}
      });

      const newSessionResult = await this.sendRequest("session/new", {
        cwd: this.spec.sessionCwd ?? this.spec.cwd ?? this.defaultRepoPath,
        mcpServers: []
      });
      const acpSessionId =
        typeof newSessionResult?.sessionId === "string"
          ? newSessionResult.sessionId
          : this.defaultSessionId;
      this.activeAcpSessionId = acpSessionId;

      const sendOptionalConfig = async (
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

      if (this.initialMode === "plan" || this.initialRepoName === null) {
        await sendOptionalConfig("session/set_mode", {
          sessionId: acpSessionId,
          modeId: "plan"
        });
      }

      if (this.initialModel) {
        await sendOptionalConfig("session/set_model", {
          sessionId: acpSessionId,
          modelId: this.initialModel
        });
      }

      if (this.initialEffort) {
        await sendOptionalConfig("session/set_config_option", {
          sessionId: acpSessionId,
          configId: "reasoning_effort",
          value: this.initialEffort
        });
      }
    })();
    return await this.initPromise;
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

    this.refActive();

    return await new Promise<RunTurnResult>((resolve, reject) => {
      const turn: ActiveTurnExecution = {
        input,
        settled: false,
        deltaChain: Promise.resolve(),
        fullTextParts: [],
        waitingForHumanCount: 0,
        cleanup: () => {
          if (turn.timeoutHandle) {
            clearTimeout(turn.timeoutHandle);
            turn.timeoutHandle = undefined;
          }
          input.signal?.removeEventListener("abort", onAbort);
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
        scheduleInactivityTimer: () => {
          if (turn.timeoutHandle) {
            clearTimeout(turn.timeoutHandle);
            turn.timeoutHandle = undefined;
          }
          if (turn.settled || turn.waitingForHumanCount > 0) {
            return;
          }
          turn.timeoutHandle = setTimeout(() => {
            this.broken = true;
            this.terminateChild(true);
            turn.fail(new Error(`ACP turn timed out after ${this.timeoutMs}ms`));
          }, this.timeoutMs);
          turn.timeoutHandle.unref();
        },
        pauseTimeoutForHumanWait: () => {
          turn.waitingForHumanCount += 1;
          if (turn.timeoutHandle) {
            clearTimeout(turn.timeoutHandle);
            turn.timeoutHandle = undefined;
          }
        },
        resumeTimeoutAfterHumanWait: () => {
          turn.waitingForHumanCount = Math.max(0, turn.waitingForHumanCount - 1);
          turn.scheduleInactivityTimer();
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

      this.activeTurn = turn;
      turn.scheduleInactivityTimer();
      input.signal?.addEventListener("abort", onAbort, { once: true });

      void (async () => {
        try {
          await this.ensureInitialized();
          if (turn.settled) {
            return;
          }
          const promptText = formatPromptWithContext({
            prompt: input.prompt,
            repoName: input.repoName,
            attachedScopePaths: input.attachedScopePaths,
            priorMessages: options.includePriorHistory ? input.priorMessages : undefined
          });
          await this.sendRequest("session/prompt", {
            sessionId: this.activeAcpSessionId ?? input.sessionId,
            prompt: [{ type: "text", text: promptText }]
          });
          await turn.deltaChain;
          if (turn.settled) {
            return;
          }
          turn.settled = true;
          turn.cleanup();
          this.unrefIdle();
          resolve({ fullText: turn.fullTextParts.join("") });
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

  constructor(options: StdioAcpRuntimeOptions) {
    this.buildProcessSpec = options.buildProcessSpec;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_ACP_TIMEOUT_MS;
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
      initialRepoName: input.repoName,
      timeoutMs: this.timeoutMs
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
      warmIdleMs,
      maxWarmSessions: options.maxWarmSessions
    });
  }
  return new StdioAcpRuntime({
    timeoutMs: options.timeoutMs,
    buildProcessSpec
  });
}
