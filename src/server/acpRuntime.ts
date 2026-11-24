import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath, URL as NodeURL } from "node:url";
import type {
  AttachedResource,
  ChatMessage,
  QuestionAnswer,
  SessionMode
} from "../shared/chat.js";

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
  repoName: string | null;
  repoPath: string;
  attachedResources?: AttachedResource[];
  attachedScopePaths?: string[];
  mode?: SessionMode;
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

const DEFAULT_TIMEOUT_MS = 180_000;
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

function formatPromptWithContext(input: {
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

function resolveFakeAcpScriptPath(): string {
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

function extractSessionUpdate(params: Record<string, unknown> | undefined): ParsedSessionUpdate | null {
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

export class StdioAcpRuntime implements AgentRuntime {
  private readonly buildProcessSpec: BuildAcpProcessSpec;
  private readonly timeoutMs: number;

  constructor(options: StdioAcpRuntimeOptions) {
    this.buildProcessSpec = options.buildProcessSpec;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async runTurn(input: RunTurnInput): Promise<RunTurnResult> {
    if (input.signal?.aborted) {
      throw new TurnCancelledError();
    }

    const spec = this.buildProcessSpec({
      sessionId: input.sessionId,
      repoName: input.repoName,
      repoPath: input.repoPath,
      attachedResources: input.attachedResources,
      attachedScopePaths: input.attachedScopePaths,
      mode: input.mode,
      prompt: input.prompt,
      priorMessages: input.priorMessages
    });

    return await new Promise<RunTurnResult>((resolve, reject) => {
      const child = spawn(spec.command, spec.args, {
        cwd: spec.cwd,
        env: spec.env,
        stdio: ["pipe", "pipe", "pipe"]
      });

      let settled = false;
      let activeAcpSessionId: string | undefined;
      let stdoutBuffer = "";
      let stderrText = "";
      let nextRequestId = 1;
      let deltaChain = Promise.resolve();
      const fullTextParts: string[] = [];
      const pendingRequests = new Map<
        number,
        { resolve: (result: Record<string, unknown> | undefined) => void; reject: (err: Error) => void }
      >();

      let termTimer: NodeJS.Timeout | undefined;
      let killTimer: NodeJS.Timeout | undefined;
      let timeoutHandle: NodeJS.Timeout | undefined;
      let waitingForHumanCount = 0;

      const clearInactivityTimer = () => {
        if (timeoutHandle) {
          clearTimeout(timeoutHandle);
          timeoutHandle = undefined;
        }
      };

      const terminateChild = (immediate: boolean) => {
        if (!child.stdin.destroyed) {
          child.stdin.end();
        }
        if (child.exitCode !== null || child.signalCode !== null) {
          return;
        }
        const sendKill = () => {
          if (child.exitCode === null && child.signalCode === null) {
            child.kill("SIGTERM");
            killTimer = setTimeout(() => {
              if (child.exitCode === null && child.signalCode === null) {
                child.kill("SIGKILL");
              }
            }, 500);
            killTimer.unref();
          }
        };
        if (immediate) {
          sendKill();
        } else {
          termTimer = setTimeout(sendKill, 250);
          termTimer.unref();
        }
      };

      const onAbort = () => {
        if (settled) {
          return;
        }
        if (activeAcpSessionId && !child.stdin.destroyed && child.stdin.writable) {
          const cancelNotification = {
            jsonrpc: "2.0",
            method: "session/cancel",
            params: { sessionId: activeAcpSessionId }
          };
          child.stdin.write(`${JSON.stringify(cancelNotification)}\n`, () => {
            terminateChild(false);
          });
          fail(new TurnCancelledError(), false);
          return;
        }
        fail(new TurnCancelledError(), true);
      };

      const cleanupTimersAndListeners = () => {
        clearInactivityTimer();
        if (termTimer) {
          clearTimeout(termTimer);
        }
        input.signal?.removeEventListener("abort", onAbort);
      };

      const fail = (error: Error, immediateTerminate = true) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanupTimersAndListeners();
        for (const pending of pendingRequests.values()) {
          pending.reject(error);
        }
        pendingRequests.clear();
        if (immediateTerminate) {
          terminateChild(true);
        }
        reject(error);
      };

      const succeed = (result: RunTurnResult) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanupTimersAndListeners();
        terminateChild(false);
        resolve(result);
      };

      const scheduleInactivityTimer = () => {
        clearInactivityTimer();
        if (settled || waitingForHumanCount > 0) {
          return;
        }
        timeoutHandle = setTimeout(() => {
          fail(new Error(`ACP turn timed out after ${this.timeoutMs}ms`));
        }, this.timeoutMs);
        timeoutHandle.unref();
      };

      const pauseTimeoutForHumanWait = () => {
        waitingForHumanCount += 1;
        clearInactivityTimer();
      };

      const resumeTimeoutAfterHumanWait = () => {
        waitingForHumanCount = Math.max(0, waitingForHumanCount - 1);
        scheduleInactivityTimer();
      };

      scheduleInactivityTimer();

      input.signal?.addEventListener("abort", onAbort, { once: true });

      const writeJsonRpcPayload = (payload: Record<string, unknown>) => {
        if (!settled && !child.stdin.destroyed && child.stdin.writable) {
          child.stdin.write(`${JSON.stringify(payload)}\n`, () => {});
        }
      };

      const sendRequest = (
        method: string,
        params: Record<string, unknown>
      ): Promise<Record<string, unknown> | undefined> => {
        const id = nextRequestId++;
        return new Promise((res, rej) => {
          pendingRequests.set(id, { resolve: res, reject: rej });
          const payload = `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`;
          child.stdin.write(payload, (err) => {
            if (err) {
              pendingRequests.delete(id);
              rej(err);
            }
          });
        });
      };

      const handleStdoutLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed) {
          return;
        }
        let message: JsonRpcResponseMessage;
        try {
          message = JSON.parse(trimmed) as JsonRpcResponseMessage;
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          fail(new Error(`Invalid JSON-RPC output from ACP process: ${detail}`));
          return;
        }

        if (message.id !== undefined && message.id !== null && typeof message.method === "string") {
          const requestId = message.id;
          if (message.method === "session/request_permission" && input.onPermissionRequest) {
            pauseTimeoutForHumanWait();
            void Promise.resolve()
              .then(() => input.onPermissionRequest!(message.params))
              .then(
                (result) => {
                  resumeTimeoutAfterHumanWait();
                  writeJsonRpcPayload({ jsonrpc: "2.0", id: requestId, result });
                },
                (err) => {
                  resumeTimeoutAfterHumanWait();
                  if (err instanceof TurnCancelledError || input.signal?.aborted) {
                    writeJsonRpcPayload({
                      jsonrpc: "2.0",
                      id: requestId,
                      result: { outcome: { outcome: "cancelled" } }
                    });
                    return;
                  }
                  writeJsonRpcPayload({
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
            input.onQuestionRequest
          ) {
            pauseTimeoutForHumanWait();
            void Promise.resolve()
              .then(() => input.onQuestionRequest!(message.params))
              .then(
                (result) => {
                  resumeTimeoutAfterHumanWait();
                  writeJsonRpcPayload({ jsonrpc: "2.0", id: requestId, result });
                },
                (err) => {
                  resumeTimeoutAfterHumanWait();
                  writeJsonRpcPayload({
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

          writeJsonRpcPayload({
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
          scheduleInactivityTimer();
          const parsedUpdate = extractSessionUpdate(message.params);
          if (!parsedUpdate || settled) {
            return;
          }
          if (parsedUpdate.kind === "message" && parsedUpdate.delta.length > 0) {
            fullTextParts.push(parsedUpdate.delta);
            deltaChain = deltaChain.then(() => input.onDelta(parsedUpdate.delta));
            deltaChain.catch((err) => {
              fail(err instanceof Error ? err : new Error(String(err)));
            });
          } else if (parsedUpdate.kind === "thought" && parsedUpdate.delta.length > 0) {
            if (input.onThoughtDelta) {
              deltaChain = deltaChain.then(() => input.onThoughtDelta!(parsedUpdate.delta));
              deltaChain.catch((err) => {
                fail(err instanceof Error ? err : new Error(String(err)));
              });
            }
          } else if (parsedUpdate.kind === "tool_call") {
            if (input.onToolCall) {
              deltaChain = deltaChain.then(() => input.onToolCall!(parsedUpdate.update));
              deltaChain.catch((err) => {
                fail(err instanceof Error ? err : new Error(String(err)));
              });
            }
          }
          return;
        }

        if (typeof message.id === "number") {
          const pending = pendingRequests.get(message.id);
          if (!pending) {
            return;
          }
          pendingRequests.delete(message.id);
          if (message.error) {
            pending.reject(
              new Error(message.error.message || `ACP JSON-RPC error (${message.error.code ?? "unknown"})`)
            );
          } else {
            pending.resolve(message.result);
          }
        }
      };

      child.stdin.on("error", () => {
        // Handled via child close/error events.
      });

      child.stderr.on("data", (chunk: Buffer) => {
        if (stderrText.length < MAX_STDERR_BYTES) {
          stderrText += chunk.toString("utf8").slice(0, MAX_STDERR_BYTES - stderrText.length);
        }
      });

      child.stdout.on("data", (chunk: Buffer) => {
        stdoutBuffer += chunk.toString("utf8");
        let newlineIdx = stdoutBuffer.indexOf("\n");
        while (newlineIdx !== -1) {
          const line = stdoutBuffer.slice(0, newlineIdx);
          stdoutBuffer = stdoutBuffer.slice(newlineIdx + 1);
          handleStdoutLine(line);
          newlineIdx = stdoutBuffer.indexOf("\n");
        }
      });

      child.on("error", (err) => {
        fail(new Error(`Failed to spawn ACP process: ${err.message}`));
      });

      child.on("close", (code, signal) => {
        if (termTimer) {
          clearTimeout(termTimer);
        }
        if (killTimer) {
          clearTimeout(killTimer);
        }
        if (stdoutBuffer.trim().length > 0 && !settled) {
          handleStdoutLine(stdoutBuffer);
          stdoutBuffer = "";
        }
        if (!settled) {
          const stderrDetail = stderrText.trim();
          const exitInfo =
            code !== null ? `exit code ${code}` : `signal ${signal ?? "unknown"}`;
          fail(
            new Error(
              stderrDetail
                ? `ACP process failed (${exitInfo}): ${stderrDetail}`
                : `ACP process exited unexpectedly (${exitInfo})`
            )
          );
        }
      });

      void (async () => {
        try {
          await sendRequest("initialize", {
            protocolVersion: 1,
            clientCapabilities: {}
          });

          const newSessionResult = await sendRequest("session/new", {
            cwd: spec.sessionCwd ?? spec.cwd ?? input.repoPath,
            mcpServers: []
          });
          const acpSessionId =
            typeof newSessionResult?.sessionId === "string"
              ? newSessionResult.sessionId
              : input.sessionId;
          activeAcpSessionId = acpSessionId;

          if (input.mode === "plan" || input.repoName === null) {
            try {
              await sendRequest("session/set_mode", {
                sessionId: acpSessionId,
                modeId: "plan"
              });
            } catch (setModeError) {
              const message =
                setModeError instanceof Error ? setModeError.message : String(setModeError);
              if (!/method not found|-32601|unsupported/i.test(message)) {
                throw setModeError;
              }
            }
          }

          const promptText = formatPromptWithContext({
            prompt: input.prompt,
            repoName: input.repoName,
            attachedScopePaths: input.attachedScopePaths,
            priorMessages: input.priorMessages
          });
          await sendRequest("session/prompt", {
            sessionId: acpSessionId,
            prompt: [{ type: "text", text: promptText }]
          });

          await deltaChain;
          succeed({ fullText: fullTextParts.join("") });
        } catch (error) {
          if (error instanceof TurnCancelledError) {
            fail(error, false);
            return;
          }
          const err = error instanceof Error ? error : new Error(String(error));
          const stderrDetail = stderrText.trim();
          fail(
            stderrDetail && !err.message.includes(stderrDetail)
              ? new Error(`${err.message} (${stderrDetail})`)
              : err
          );
        }
      })();
    });
  }
}

export function createFakeAcpRuntime(options: { timeoutMs?: number } = {}): AgentRuntime {
  const scriptPath = resolveFakeAcpScriptPath();
  return new StdioAcpRuntime({
    timeoutMs: options.timeoutMs,
    buildProcessSpec(input) {
      return {
        command: process.execPath,
        args: [scriptPath],
        cwd: input.repoPath
      };
    }
  });
}
