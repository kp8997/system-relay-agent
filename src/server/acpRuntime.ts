import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath, URL as NodeURL } from "node:url";
import type { ChatMessage } from "../shared/chat.js";

export interface RunTurnInput {
  sessionId: string;
  repoName: string;
  repoPath: string;
  prompt: string;
  priorMessages?: ChatMessage[];
  onDelta: (delta: string) => void | Promise<void>;
}

export interface RunTurnResult {
  fullText: string;
}

export interface AgentRuntime {
  runTurn(input: RunTurnInput): Promise<RunTurnResult>;
}

export interface AcpProcessSpec {
  command: string;
  args: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  sessionCwd?: string;
}

export type BuildAcpProcessSpec = (input: Omit<RunTurnInput, "onDelta">) => AcpProcessSpec;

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

function formatPromptWithHistory(
  prompt: string,
  priorMessages?: readonly ChatMessage[]
): string {
  if (!priorMessages || priorMessages.length === 0) {
    return prompt;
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
  if (selectedLines.length === 0) {
    return prompt;
  }

  return [
    "Previous conversation context (most recent turns):",
    ...selectedLines,
    "",
    "Current user request:",
    prompt
  ].join("\n");
}

function resolveFakeAcpScriptPath(): string {
  if (import.meta.url.startsWith("file:")) {
    return fileURLToPath(new NodeURL("../../scripts/fake-acp-agent.mjs", import.meta.url));
  }
  return path.resolve(process.cwd(), "scripts/fake-acp-agent.mjs");
}

function extractUpdateDelta(params: Record<string, unknown> | undefined): string | null {
  if (!params) {
    return null;
  }
  const update = params.update;
  if (update && typeof update === "object") {
    const updateObj = update as Record<string, unknown>;
    const sessionUpdate = updateObj.sessionUpdate;
    if (sessionUpdate === undefined || sessionUpdate === "agent_message_chunk") {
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
    }
  }
  if (typeof params.delta === "string") {
    return params.delta;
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
    const spec = this.buildProcessSpec({
      sessionId: input.sessionId,
      repoName: input.repoName,
      repoPath: input.repoPath,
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

      const cleanupTimersAndListeners = () => {
        clearTimeout(timeoutHandle);
        if (termTimer) {
          clearTimeout(termTimer);
        }
      };

      const fail = (error: Error) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanupTimersAndListeners();
        for (const pending of pendingRequests.values()) {
          pending.reject(error);
        }
        pendingRequests.clear();
        terminateChild(true);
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

      const timeoutHandle = setTimeout(() => {
        fail(new Error(`ACP turn timed out after ${this.timeoutMs}ms`));
      }, this.timeoutMs);
      timeoutHandle.unref();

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
          if (!settled && !child.stdin.destroyed && child.stdin.writable) {
            const errorResponse = {
              jsonrpc: "2.0",
              id: message.id,
              error: {
                code: -32601,
                message: "Interactive client capabilities are disabled in Phase 1"
              }
            };
            child.stdin.write(`${JSON.stringify(errorResponse)}\n`, () => {});
          }
          return;
        }

        if (message.method === "session/update") {
          const delta = extractUpdateDelta(message.params);
          if (delta && delta.length > 0) {
            fullTextParts.push(delta);
            deltaChain = deltaChain.then(() => input.onDelta(delta));
            deltaChain.catch((err) => {
              fail(err instanceof Error ? err : new Error(String(err)));
            });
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

          const promptText = formatPromptWithHistory(input.prompt, input.priorMessages);
          await sendRequest("session/prompt", {
            sessionId: acpSessionId,
            prompt: [{ type: "text", text: promptText }]
          });

          await deltaChain;
          succeed({ fullText: fullTextParts.join("") });
        } catch (error) {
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
