import path from "node:path";
import process from "node:process";
import readline from "node:readline";
import { setTimeout } from "node:timers";
import { setTimeout as delay } from "node:timers/promises";

let activeSessionId = "fake-acp-session-1";
let sessionCwd = process.cwd();
let sessionMode = "execute";
let sessionModel = "default";
let sessionEffort = "default";
let turnCancelled = false;
let initializeCount = 0;
let sessionNewCount = 0;
let promptCount = 0;
let contextUsed = 0;
const CONTEXT_WINDOW_SIZE = 1048576;
let nextClientReqId = 1;
const pendingClientResponses = new Map();

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function sendClientRequest(method, params) {
  const id = `agent-req-${nextClientReqId++}`;
  return new Promise((resolve, reject) => {
    pendingClientResponses.set(id, { resolve, reject });
    send({
      jsonrpc: "2.0",
      id,
      method,
      params
    });
  });
}

function formatPermissionOutcome(result) {
  const outcome = result?.outcome;
  if (!outcome || typeof outcome !== "object") {
    return "unknown";
  }
  if (outcome.outcome === "selected") {
    return `selected:${outcome.optionId}`;
  }
  return String(outcome.outcome ?? "cancelled");
}

function extractPromptText(params) {
  const prompt = params?.prompt;
  if (typeof prompt === "string") {
    return prompt;
  }
  if (Array.isArray(prompt)) {
    return prompt
      .map((part) => {
        if (typeof part === "string") {
          return part;
        }
        if (part && typeof part === "object" && typeof part.text === "string") {
          return part.text;
        }
        return "";
      })
      .join("");
  }
  return "";
}

function extractCurrentPrompt(promptText) {
  const currentMarker = "\n\nCurrent user request:\n";
  const markerIndex = promptText.lastIndexOf(currentMarker);
  return markerIndex === -1
    ? promptText
    : promptText.slice(markerIndex + currentMarker.length);
}

function emitTextChunk(sessionId, text) {
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text
        }
      }
    }
  });
}

function emitThoughtChunk(sessionId, text) {
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId,
      update: {
        sessionUpdate: "agent_thought_chunk",
        content: {
          type: "text",
          text
        }
      }
    }
  });
}

function emitToolCall(
  sessionId,
  {
    sessionUpdate = "tool_call",
    callId,
    name,
    title,
    status,
    detail,
    kind,
    locations,
    content,
    rawInput,
    rawOutput
  }
) {
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId,
      update: {
        sessionUpdate,
        toolCallId: callId,
        ...(name ? { name } : {}),
        title,
        status,
        detail,
        ...(kind ? { kind } : {}),
        ...(locations ? { locations } : {}),
        ...(content ? { content } : {}),
        ...(rawInput ? { rawInput } : {}),
        ...(rawOutput ? { rawOutput } : {})
      }
    }
  });
}

const DEFAULT_PERMISSION_OPTIONS = [
  { optionId: "allow_once", name: "Approve", kind: "allow_once" },
  { optionId: "allow_always", name: "Approve for Session", kind: "allow_always" },
  { optionId: "reject_once", name: "Deny", kind: "reject_once" }
];

const MODEL_OPTIONS = [
  { value: "gemini-4-neon", name: "Gemini 4 Neon" },
  { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
  { value: "gemini-4-argon", name: "Gemini 4 Argon" },
  { value: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
  { value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
  { value: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
  { value: "gemini-pro-orchestrator-argon", name: "Orchestrator (Argon)" },
  { value: "gemini-3.8-flash", name: "Gemini 3.8 Flash" },
  { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
  { value: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
  { value: "gpt-oss-120b-medium", name: "GPT-OSS 120B (Medium)" },
  { value: "gemini-3.1-pro-preview", name: "Gemini 3.1 Pro Preview" }
];

const THOUGHT_LEVEL_OPTIONS = [
  { value: "low", name: "Low" },
  { value: "medium", name: "Medium" },
  { value: "high", name: "High" },
  { value: "xhigh", name: "Extra" }
];

const MODE_OPTIONS = [
  { value: "default", name: "Default", description: "Ask before edits and commands, per your permission settings." },
  { value: "accept-edits", name: "Accept edits", description: "Approve file edits in the workspace without asking." },
  { value: "auto", name: "Auto", description: "Approve edits and safe commands; ask before irreversible actions." },
  { value: "plan", name: "Plan", description: "Plan carefully before executing a task." }
];

const AVAILABLE_COMMANDS = [
  { name: "compact", description: "Compact the conversation now (summarize history to free up the context window)." },
  { name: "goal", description: "Run until the specified goal is completely finished." },
  { name: "plan", description: "Plan carefully before executing a task." },
  { name: "boost", description: "Invoke the Boost multi-agent orchestrator for complex tasks." }
];

function buildConfigOptions() {
  return [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: sessionModel === "default" ? "gemini-4-neon" : sessionModel,
      options: MODEL_OPTIONS
    },
    {
      id: "thought_level",
      name: "Thinking Level",
      category: "thought_level",
      type: "select",
      currentValue: sessionEffort === "default" ? "high" : sessionEffort,
      options: THOUGHT_LEVEL_OPTIONS
    },
    {
      id: "mode",
      name: "Mode",
      category: "mode",
      type: "select",
      currentValue: sessionMode === "plan" ? "plan" : "default",
      options: MODE_OPTIONS
    }
  ];
}

function emitSessionUpdate(sessionId, update) {
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId,
      update
    }
  });
}

async function handleMessage(msg) {
  if (!msg || typeof msg !== "object") {
    return;
  }

  if (msg.method === "initialize") {
    initializeCount += 1;
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: {
          name: "Antigravity ACP Server",
          version: "1.5.16"
        },
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: {
            image: process.env.FAKE_ACP_DISABLE_IMAGE_CAP !== "1",
            audio: false,
            embeddedContext: true
          },
          // FAKE_ACP_REOPEN=load-only: no session/resume, only session/load.
          sessionCapabilities: {
            ...(process.env.FAKE_ACP_REOPEN === "load-only" ? {} : { resume: {} }),
            close: {},
            load: {},
            list: {},
            additionalDirectories: {}
          },
          _meta: {
            antigravity: {
              tier: true,
              systemPrompt: {
                append: true
              }
            }
          }
        },
        authMethods: [
          {
            id: "oauth-personal",
            name: "Log in with Google",
            description: "Log in with your Google account"
          }
        ]
      }
    });
    return;
  }

  if (msg.method === "session/new") {
    sessionNewCount += 1;
    activeSessionId = `fake-acp-session-${sessionNewCount}`;
    if (typeof msg.params?.cwd === "string" && msg.params.cwd.length > 0) {
      sessionCwd = msg.params.cwd;
    }
    sessionMode = "execute";
    sessionModel = "default";
    sessionEffort = "default";
    contextUsed = 0;
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: activeSessionId,
        models: {
          currentModelId: "gemini-4-neon-high",
          availableModels: [
            { modelId: "gemini-4-neon-low", name: "Gemini 4 Neon Low" },
            { modelId: "gemini-4-neon-medium", name: "Gemini 4 Neon Medium" },
            { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon High" },
            { modelId: "gemini-4-neon-xhigh", name: "Gemini 4 Neon Extra High" },
            { modelId: "gemini-4-carbon-low", name: "Gemini 4 Carbon Low" },
            { modelId: "gemini-4-carbon-medium", name: "Gemini 4 Carbon Medium" },
            { modelId: "gemini-4-carbon-high", name: "Gemini 4 Carbon High" },
            { modelId: "gemini-4-carbon-xhigh", name: "Gemini 4 Carbon Extra High" },
            { modelId: "gemini-4-hydrogen-low", name: "Gemini 4 Hydrogen Low" },
            { modelId: "gemini-4-hydrogen-medium", name: "Gemini 4 Hydrogen Medium" },
            { modelId: "gemini-4-hydrogen-high", name: "Gemini 4 Hydrogen High" },
            { modelId: "gemini-4-hydrogen-xhigh", name: "Gemini 4 Hydrogen Extra High" },
            { modelId: "claude-opus-5-5-low", name: "Claude Opus 5.5 Low" },
            { modelId: "claude-opus-5-5-medium", name: "Claude Opus 5.5 Medium" },
            { modelId: "claude-opus-5-5-high", name: "Claude Opus 5.5 High" },
            { modelId: "claude-sonnet-5-5-low", name: "Claude Sonnet 5.5 Low" },
            { modelId: "claude-sonnet-5-5-medium", name: "Claude Sonnet 5.5 Medium" },
            { modelId: "claude-sonnet-5-5-high", name: "Claude Sonnet 5.5 High" },
            { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
            { modelId: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" }
          ]
        },
        modes: {
          currentModeId: "default",
          availableModes: MODE_OPTIONS.map((item) => ({
            id: item.value,
            name: item.name,
            description: item.description
          }))
        },
        configOptions: buildConfigOptions(),
        _meta: {
          antigravity: {
            tier: {
              name: "Google AI Pro",
              id: "g1-pro-tier",
              upgradeUri: "https://antigravity.google/g1-upgrade"
            }
          }
        }
      }
    });
    emitSessionUpdate(activeSessionId, {
      sessionUpdate: "available_commands_update",
      availableCommands: AVAILABLE_COMMANDS
    });
    return;
  }

  // Reopen a stored session (plan 20). FAKE_ACP_REOPEN=fail: the transcript is gone.
  if (msg.method === "session/resume" || msg.method === "session/load") {
    const requestedId = typeof msg.params?.sessionId === "string" ? msg.params.sessionId : "";
    if (process.env.FAKE_ACP_REOPEN === "fail" || !requestedId) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32002, message: `Session not found: ${requestedId}` } });
      return;
    }
    activeSessionId = requestedId;
    if (typeof msg.params?.cwd === "string" && msg.params.cwd.length > 0) {
      sessionCwd = msg.params.cwd;
    }
    if (msg.method === "session/load") {
      // session/load replays history as updates before answering; the relay must drop these.
      emitTextChunk(activeSessionId, "[REPLAYED_HISTORY] ");
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        modes: {
          currentModeId: "default",
          availableModes: MODE_OPTIONS.map((item) => ({ id: item.value, name: item.name, description: item.description }))
        },
        configOptions: buildConfigOptions()
      }
    });
    return;
  }

  if (msg.method === "session/set_mode") {
    if (typeof msg.params?.modeId === "string" && msg.params.modeId.length > 0) {
      sessionMode = msg.params.modeId;
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        modeId: sessionMode
      }
    });
    return;
  }

  if (msg.method === "session/set_model") {
    if (typeof msg.params?.modelId === "string" && msg.params.modelId.length > 0) {
      sessionModel = msg.params.modelId;
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        modelId: sessionModel
      }
    });
    return;
  }

  if (msg.method === "session/set_config_option") {
    const configId = msg.params?.configId;
    const value = msg.params?.value;
    if (typeof configId !== "string" || typeof value !== "string" || value.length === 0) {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        error: {
          code: -32602,
          message: "configId and non-empty string value are required"
        }
      });
      return;
    }

    if (value === "invalid-model" || value.startsWith("invalid-")) {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        error: {
          code: -32602,
          message: `Invalid value "${value}" for config option "${configId}"`
        }
      });
      return;
    }

    if (configId === "model") {
      if (!MODEL_OPTIONS.some((opt) => opt.value === value)) {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          error: {
            code: -32602,
            message: `Invalid value "${value}" for config option "model"`
          }
        });
        return;
      }
      sessionModel = value;
      if (value.startsWith("gemini-pro-orchestrator")) {
        sessionEffort = "high";
      }
    } else if (configId === "thought_level" || configId === "reasoning_effort") {
      if (!THOUGHT_LEVEL_OPTIONS.some((opt) => opt.value === value)) {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          error: {
            code: -32602,
            message: `Invalid value "${value}" for config option "${configId}"`
          }
        });
        return;
      }
      sessionEffort = value;
    } else if (configId === "mode") {
      if (!MODE_OPTIONS.some((opt) => opt.value === value)) {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          error: {
            code: -32602,
            message: `Invalid value "${value}" for config option "mode"`
          }
        });
        return;
      }
      sessionMode = value === "plan" ? "plan" : "execute";
    } else {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        error: {
          code: -32602,
          message: `Unknown config option "${configId}"`
        }
      });
      return;
    }

    const updatedOptions = buildConfigOptions();
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        configId,
        value,
        configOptions: updatedOptions
      }
    });
    emitSessionUpdate(activeSessionId, {
      sessionUpdate: "config_option_update",
      configOptions: updatedOptions
    });
    return;
  }

  if (msg.method === "session/prompt") {
    turnCancelled = false;
    promptCount += 1;
    const promptText = extractPromptText(msg.params);
    const currentPromptText = extractCurrentPrompt(promptText);
    const targetSessionId =
      typeof msg.params?.sessionId === "string" ? msg.params.sessionId : activeSessionId;

    if (currentPromptText.includes("[FORCE_ERROR]")) {
      process.stderr.write("fake-acp-agent: forced error requested via [FORCE_ERROR]\n");
      send({
        jsonrpc: "2.0",
        id: msg.id,
        error: {
          code: -32000,
          message: "Forced error requested via [FORCE_ERROR]"
        }
      });
      process.exitCode = 1;
      process.exit(1);
    }

    emitSessionUpdate(targetSessionId, {
      sessionUpdate: "usage_update",
      used: contextUsed,
      size: CONTEXT_WINDOW_SIZE
    });

    const repoLabel = path.basename(sessionCwd) || sessionCwd;

    // Keeps writing small chunks for a few seconds, like a real agent mid-reply.
    if (currentPromptText.includes("[SLOW_STREAM]")) {
      for (let step = 1; step <= 60; step += 1) {
        if (turnCancelled) {
          send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "cancelled" } });
          return;
        }
        emitTextChunk(targetSessionId, `chunk-${step} `);
        await delay(50);
      }
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }

    if (currentPromptText.includes("[SLOW_CANCEL]")) {
      emitTextChunk(targetSessionId, `[${repoLabel}] Working... `);
      for (let step = 0; step < 150; step += 1) {
        if (turnCancelled) {
          send({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              stopReason: "cancelled"
            }
          });
          return;
        }
        await delay(20);
      }
      emitTextChunk(targetSessionId, "Completed slow task.");
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          stopReason: "end_turn"
        }
      });
      return;
    }

    const extraChunks = [];

    if (currentPromptText.includes("[AUTO_TITLE]")) {
      emitSessionUpdate(targetSessionId, {
        sessionUpdate: "session_info_update",
        title: "Auto Titled Session"
      });
    }

    if (currentPromptText.includes("[THOUGHT]")) {
      emitThoughtChunk(targetSessionId, "Reviewing files and planning edits... ");
    }

    if (currentPromptText.includes("[PLAN_UPDATE]")) {
      emitSessionUpdate(targetSessionId, {
        sessionUpdate: "plan",
        focus: "Updating SQLite schema v8 and live checklist",
        entries: [
          { content: "Inspect ACP notification parser", status: "completed", priority: "high" },
          { content: "Implement PlanStepsCard and timeline pills", status: "in_progress" },
          { content: "Run full verification suite", status: "pending" }
        ]
      });
      await delay(10);
      emitToolCall(targetSessionId, {
        sessionUpdate: "tool_call",
        callId: "tc-edit-1",
        kind: "edit",
        title: "Edit src/server/db.ts",
        status: "completed",
        detail: "src/server/db.ts",
        locations: [{ path: "src/server/db.ts", startLine: 323, endLine: 348 }],
        content: [
          {
            type: "diff",
            path: "src/server/db.ts",
            oldText: "'tool_call',\n'approval_required',\n",
            newText: "'tool_call',\n'plan_update',\n'approval_required',\n"
          }
        ]
      });
    }

    if (currentPromptText.includes("[TOOL_CALL]")) {
      emitToolCall(targetSessionId, {
        sessionUpdate: "tool_call",
        callId: "tc-1",
        title: "Read package.json",
        status: "in_progress",
        detail: "package.json"
      });
      await delay(10);
      emitToolCall(targetSessionId, {
        sessionUpdate: "tool_call_update",
        callId: "tc-1",
        title: "Read package.json",
        status: "completed",
        detail: "package.json"
      });
    }

    if (currentPromptText.includes("[BACKGROUND_TASK]")) {
      emitToolCall(targetSessionId, {
        sessionUpdate: "tool_call",
        callId: "bg-cmd-1",
        name: "run_command",
        kind: "execute",
        title: "npm run verify",
        status: "in_progress",
        rawInput: {
          CommandLine: "npm run verify",
          WaitMsBeforeAsync: 500,
          toolSummary: "Run background check"
        }
      });
      await delay(15);
      emitTextChunk(targetSessionId, "Started background check. ");
      emitToolCall(targetSessionId, {
        sessionUpdate: "tool_call",
        callId: "bg-sub-1",
        name: "invoke_subagent",
        kind: "other",
        title: "Run invoke_subagent",
        status: "in_progress",
        rawInput: {
          Role: "Code Reviewer",
          TypeName: "research",
          Prompt: "Inspect background task streaming"
        }
      });
      await delay(10);
      // Match agy acp v1.5.17 immediate launcher completion while child subagent continues running
      emitToolCall(targetSessionId, {
        sessionUpdate: "tool_call_update",
        callId: "bg-sub-1",
        name: "invoke_subagent",
        kind: "other",
        title: "Run invoke_subagent",
        status: "completed",
        rawInput: {
          Role: "Code Reviewer",
          TypeName: "research",
          Prompt: "Inspect background task streaming"
        }
      });
      await delay(20);
      emitToolCall(targetSessionId, {
        sessionUpdate: "tool_call_update",
        callId: "bg-cmd-1",
        name: "run_command",
        kind: "execute",
        title: "npm run verify",
        status: "completed",
        rawInput: {
          CommandLine: "npm run verify",
          WaitMsBeforeAsync: 500,
          toolSummary: "Run background check"
        },
        rawOutput: {
          output: "All checks green",
          exit_code: 0
        }
      });
    }

    if (currentPromptText.includes("[NATIVE_SUBAGENT_UPDATE]")) {
      emitSessionUpdate(targetSessionId, {
        sessionUpdate: "subagent_update",
        id: "sub-native-1",
        title: "Security Audit",
        typeName: "research",
        status: "running"
      });
      await delay(15);
      emitSessionUpdate(targetSessionId, {
        sessionUpdate: "subagent_update",
        id: "sub-native-1",
        title: "Security Audit",
        typeName: "research",
        status: "completed",
        output: "No security issues found"
      });
    }

    try {
      if (currentPromptText.includes("[NEED_READ_TIER0]")) {
        const res = await sendClientRequest("session/request_permission", {
          sessionId: targetSessionId,
          toolCall: {
            toolCallId: "perm-read-1",
            toolName: "read_file",
            kind: "read",
            title: "Read README.md",
            locations: [{ path: "README.md" }],
            rawInput: { path: "README.md" }
          },
          options: DEFAULT_PERMISSION_OPTIONS
        });
        extraChunks.push(`Tier0=${formatPermissionOutcome(res)} `);
      }

      if (currentPromptText.includes("[NEED_PATH_ESCAPE]")) {
        const res = await sendClientRequest("session/request_permission", {
          sessionId: targetSessionId,
          toolCall: {
            toolCallId: "perm-escape-1",
            toolName: "read_file",
            kind: "read",
            title: "Read ../other-repo/.env",
            locations: [{ path: "../other-repo/.env" }],
            rawInput: { path: "../other-repo/.env" }
          },
          options: DEFAULT_PERMISSION_OPTIONS
        });
        extraChunks.push(`Escape=${formatPermissionOutcome(res)} `);
      }

      // Like Antigravity: a rejected tool call ends the turn at once, with no reply.
      if (currentPromptText.includes("[STOP_ON_BLOCK]")) {
        const res = await sendClientRequest("session/request_permission", {
          sessionId: targetSessionId,
          toolCall: {
            toolCallId: "perm-stop-on-block-1",
            toolName: "read_file",
            kind: "read",
            title: "File .git/info/exclude",
            locations: [{ path: ".git/info/exclude" }],
            rawInput: { path: ".git/info/exclude" }
          },
          options: DEFAULT_PERMISSION_OPTIONS
        });
        if (formatPermissionOutcome(res).includes("reject")) {
          send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
          return;
        }
      }

      if (currentPromptText.includes("[NEED_READ_UNATTACHED]")) {
        const res = await sendClientRequest("session/request_permission", {
          sessionId: targetSessionId,
          toolCall: {
            toolCallId: "perm-unattached-1",
            toolName: "read_file",
            kind: "read",
            title: "Read unattached context",
            locations: [{ path: "/workspace/context/private-unattached/secret.txt" }],
            rawInput: { path: "/workspace/context/private-unattached/secret.txt" }
          },
          options: DEFAULT_PERMISSION_OPTIONS
        });
        extraChunks.push(`Unattached=${formatPermissionOutcome(res)} `);
      }

      if (currentPromptText.includes("[NEED_APPROVAL_TIER1_REPEAT]")) {
        const res1 = await sendClientRequest("session/request_permission", {
          sessionId: targetSessionId,
          toolCall: {
            toolCallId: "perm-edit-1",
            toolName: "edit_file",
            kind: "edit",
            title: "Edit src/index.ts",
            locations: [{ path: "src/index.ts" }],
            rawInput: { file_path: "src/index.ts" }
          },
          options: DEFAULT_PERMISSION_OPTIONS
        });
        const res2 = await sendClientRequest("session/request_permission", {
          sessionId: targetSessionId,
          toolCall: {
            toolCallId: "perm-edit-2",
            toolName: "edit_file",
            kind: "edit",
            title: "Edit src/helper.ts",
            locations: [{ path: "src/helper.ts" }],
            rawInput: { file_path: "src/helper.ts" }
          },
          options: DEFAULT_PERMISSION_OPTIONS
        });
        extraChunks.push(
          `Tier1Repeat=${formatPermissionOutcome(res1)},${formatPermissionOutcome(res2)} `
        );
      } else if (currentPromptText.includes("[NEED_APPROVAL_TIER1]")) {
        const res = await sendClientRequest("session/request_permission", {
          sessionId: targetSessionId,
          toolCall: {
            toolCallId: "perm-edit-1",
            toolName: "edit_file",
            kind: "edit",
            title: "Edit src/index.ts",
            locations: [{ path: "src/index.ts" }],
            rawInput: { file_path: "src/index.ts" }
          },
          options: DEFAULT_PERMISSION_OPTIONS
        });
        extraChunks.push(`Tier1=${formatPermissionOutcome(res)} `);
      }

      if (currentPromptText.includes("[NEED_APPROVAL_INSTALL]")) {
        const res = await sendClientRequest("session/request_permission", {
          sessionId: targetSessionId,
          toolCall: {
            toolCallId: "perm-install-1",
            toolName: "run_command",
            kind: "execute",
            title: "pnpm install && git commit -m fix",
            rawInput: { command: "pnpm install && pnpm test && git add -A && git commit -m fix" }
          },
          options: DEFAULT_PERMISSION_OPTIONS
        });
        extraChunks.push(`Install=${formatPermissionOutcome(res)} `);
      }
      if (currentPromptText.includes("[NEED_APPROVAL_TWO_DEPS]")) {
        for (const [index, command] of ["pnpm add left-pad", "pip install requests"].entries()) {
          const res = await sendClientRequest("session/request_permission", {
            sessionId: targetSessionId,
            toolCall: {
              toolCallId: `perm-dep-${index + 1}`,
              toolName: "run_command",
              kind: "execute",
              title: command,
              rawInput: { command }
            },
            options: DEFAULT_PERMISSION_OPTIONS
          });
          extraChunks.push(`Dep${index + 1}=${formatPermissionOutcome(res)} `);
        }
      }
      if (currentPromptText.includes("[NEED_APPROVAL_TIER2]")) {
        const res = await sendClientRequest("session/request_permission", {
          sessionId: targetSessionId,
          toolCall: {
            toolCallId: "perm-tier2-1",
            toolName: "run_command",
            kind: "execute",
            title: "git push origin feature",
            rawInput: { command: "git push origin feature" }
          },
          options: DEFAULT_PERMISSION_OPTIONS
        });
        extraChunks.push(`Tier2=${formatPermissionOutcome(res)} `);
      }

      if (currentPromptText.includes("[PROPOSE_NOTE_DIFF]")) {
        const res = await sendClientRequest("session/request_permission", {
          sessionId: targetSessionId,
          toolCall: {
            toolCallId: "perm-note-diff-1",
            toolName: "write_file",
            kind: "edit",
            title: "Propose update to uploaded_documents/notes/career-log.md",
            locations: [{ path: "/workspace/uploaded_documents/notes/career-log.md" }],
            rawInput: {
              path: "/workspace/uploaded_documents/notes/career-log.md",
              content: "# Career Log\n- Initial entry\n- Shipped Phase 3 Living Notes\n"
            }
          },
          options: DEFAULT_PERMISSION_OPTIONS
        });
        extraChunks.push(`NoteProposal=${formatPermissionOutcome(res)} `);
      }

      if (currentPromptText.includes("[WRITE_ORIGINALS_DENY]")) {
        const res = await sendClientRequest("session/request_permission", {
          sessionId: targetSessionId,
          toolCall: {
            toolCallId: "perm-originals-deny-1",
            toolName: "write_file",
            kind: "edit",
            title: "Attempt write in uploaded_documents/originals/immutable.md",
            locations: [{ path: "/workspace/uploaded_documents/originals/immutable.md" }],
            rawInput: {
              path: "/workspace/uploaded_documents/originals/immutable.md",
              content: "tampered"
            }
          },
          options: DEFAULT_PERMISSION_OPTIONS
        });
        extraChunks.push(`OriginalsWrite=${formatPermissionOutcome(res)} `);
      }

      if (
        currentPromptText.includes("[ASK_QUESTION_STRICT]") ||
        currentPromptText.includes("[ASK_QUESTION]")
      ) {
        const allowFreeText = !currentPromptText.includes("[ASK_QUESTION_STRICT]");
        const answer = await sendClientRequest("relay/ask_question", {
          sessionId: targetSessionId,
          prompt: "Which approach should we take?",
          options: [
            { id: "opt_fast", label: "Fast path", description: "Minimal change" },
            { id: "opt_thorough", label: "Thorough refactor", description: "Full cleanup" }
          ],
          allowFreeText
        });
        extraChunks.push(`Answer=${JSON.stringify(answer ?? {})} `);
      }
    } catch {
      if (turnCancelled) {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: { stopReason: "cancelled" }
        });
        return;
      }
    }

    if (currentPromptText.includes("[POST_TURN_BACKGROUND_HOLD]")) {
      emitSessionUpdate(targetSessionId, {
        sessionUpdate: "subagent_update",
        id: "bg-watch-1",
        title: "CI Watcher",
        typeName: "command",
        status: "running"
      });
    }

    if (currentPromptText.includes("[POST_TURN_LEAKED_BACKGROUND]")) {
      emitSessionUpdate(targetSessionId, {
        sessionUpdate: "subagent_update",
        id: "bg-leaked-1",
        title: "Leaked Watcher",
        typeName: "command",
        status: "running"
      });
    }

    if (currentPromptText.includes("[POOL_INFO]")) {
      extraChunks.push(
        `POOL_INFO(pid=${process.pid},inits=${initializeCount},news=${sessionNewCount},turns=${promptCount},mode=${sessionMode},sessionId=${targetSessionId}) `
      );
    }

    if (currentPromptText.includes("[MODEL_INFO]")) {
      extraChunks.push(`MODEL_INFO(model=${sessionModel},effort=${sessionEffort}) `);
    }

    const imageBlocks = Array.isArray(msg.params?.prompt)
      ? msg.params.prompt.filter(
          (part) => part && typeof part === "object" && part.type === "image"
        )
      : [];
    if (imageBlocks.length > 0) {
      const mimes = imageBlocks.map((part) => String(part.mimeType ?? "unknown")).join(",");
      extraChunks.push(`[IMAGES:${imageBlocks.length}:${mimes}] `);
    }

    const chunks = [
      ...extraChunks,
      `[${repoLabel}] `,
      `Analyzed workspace (${sessionCwd}). `,
      `Response: ${promptText}`
    ];

    for (const chunk of chunks) {
      if (turnCancelled) {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            stopReason: "cancelled"
          }
        });
        return;
      }
      await delay(10);
      emitTextChunk(targetSessionId, chunk);
    }

    const inputTokens = 1200 + promptText.length * 2;
    const outputTokens = Math.max(12, Math.ceil(chunks.join("").length / 4));
    const cachedReadTokens = promptCount > 1 ? 400 : 0;
    const cachedWriteTokens = 0;
    const thoughtTokens = currentPromptText.includes("[THOUGHT]") ? 128 : 20;
    const totalTokens = inputTokens + outputTokens;

    if (currentPromptText.trim().startsWith("/compact")) {
      contextUsed = 1200;
    } else if (currentPromptText.includes("[CRITICAL_CONTEXT]")) {
      contextUsed = 970000;
    } else if (currentPromptText.includes("[HIGH_CONTEXT]")) {
      contextUsed = 840000;
    } else {
      contextUsed = Math.min(CONTEXT_WINDOW_SIZE, contextUsed + totalTokens);
    }

    emitSessionUpdate(targetSessionId, {
      sessionUpdate: "usage_update",
      used: contextUsed,
      size: CONTEXT_WINDOW_SIZE
    });

    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        stopReason: "end_turn",
        usage: {
          inputTokens,
          outputTokens,
          cachedReadTokens,
          cachedWriteTokens,
          thoughtTokens,
          totalTokens
        }
      }
    });

    if (currentPromptText.includes("[POST_TURN_WAKEUP]")) {
      setTimeout(() => {
        if (turnCancelled) {
          return;
        }
        emitThoughtChunk(targetSessionId, "CI passed, checking merge status... ");
        emitToolCall(targetSessionId, {
          sessionUpdate: "tool_call",
          callId: "auto-tc-1",
          title: "Check CI status",
          status: "in_progress",
          detail: "gh pr checks"
        });
        setTimeout(() => {
          if (turnCancelled) {
            return;
          }
          emitToolCall(targetSessionId, {
            sessionUpdate: "tool_call_update",
            callId: "auto-tc-1",
            title: "Check CI status",
            status: "completed",
            detail: "gh pr checks"
          });
          emitTextChunk(targetSessionId, "Autonomous wakeup: CI passed and merged.");
          if (currentPromptText.includes("[POST_TURN_WAKEUP_IDLE]")) {
            emitSessionUpdate(targetSessionId, {
              sessionUpdate: "session_state_changed",
              state: "idle"
            });
          }
        }, 15);
      }, 40);
    } else if (currentPromptText.includes("[POST_TURN_WAKEUP_IDLE]")) {
      setTimeout(() => {
        if (turnCancelled) {
          return;
        }
        emitTextChunk(targetSessionId, "Autonomous wakeup: CI passed and merged.");
        emitSessionUpdate(targetSessionId, {
          sessionUpdate: "session_state_changed",
          state: "idle"
        });
      }, 40);
    }

    if (currentPromptText.includes("[POST_TURN_WAKEUP_WITH_APPROVAL]")) {
      setTimeout(() => {
        if (turnCancelled) {
          return;
        }
        void sendClientRequest("session/request_permission", {
          sessionId: targetSessionId,
          toolCall: {
            toolCallId: "perm-auto-merge-1",
            toolName: "run_command",
            kind: "execute",
            title: "gh pr merge 212 --squash",
            rawInput: { command: "gh pr merge 212 --squash" }
          },
          options: DEFAULT_PERMISSION_OPTIONS
        }).then(
          (res) => {
            if (turnCancelled) {
              return;
            }
            emitTextChunk(targetSessionId, `AutonomousMerge=${formatPermissionOutcome(res)}`);
          },
          () => {}
        );
      }, 40);
    }

    if (currentPromptText.includes("[POST_TURN_BACKGROUND_HOLD]")) {
      setTimeout(() => {
        if (turnCancelled) {
          return;
        }
        emitSessionUpdate(targetSessionId, {
          sessionUpdate: "subagent_update",
          id: "bg-watch-1",
          title: "CI Watcher",
          typeName: "command",
          status: "completed"
        });
        emitTextChunk(targetSessionId, "Background watch completed!");
      }, 180);
    }

    if (currentPromptText.includes("[POST_TURN_TRAILING_METADATA]")) {
      setTimeout(() => {
        if (turnCancelled) {
          return;
        }
        emitSessionUpdate(targetSessionId, {
          sessionUpdate: "usage_update",
          used: contextUsed,
          size: CONTEXT_WINDOW_SIZE
        });
        emitSessionUpdate(targetSessionId, {
          sessionUpdate: "session_info_update",
          title: "Trailing Metadata Only"
        });
      }, 30);
    }
  }
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity
});

let queue = Promise.resolve();

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) {
    return;
  }
  const parsed = JSON.parse(trimmed);
  // Process session/cancel out-of-band so active loops and interactive waits unblock immediately.
  if (parsed && parsed.method === "session/cancel") {
    turnCancelled = true;
    for (const [reqId, pending] of pendingClientResponses.entries()) {
      pendingClientResponses.delete(reqId);
      pending.reject(new Error("Turn cancelled"));
    }
    return;
  }
  // Process responses to agent->client RPCs out-of-band so handleMessage can resolve its await.
  if (parsed && parsed.id !== undefined && parsed.id !== null && typeof parsed.method !== "string") {
    const pending = pendingClientResponses.get(parsed.id);
    if (pending) {
      pendingClientResponses.delete(parsed.id);
      if (parsed.error) {
        pending.reject(new Error(parsed.error.message || "Client request failed"));
      } else {
        pending.resolve(parsed.result);
      }
    }
    return;
  }
  queue = queue.then(async () => {
    await handleMessage(parsed);
  });
});

rl.on("close", () => {
  void queue.then(() => {
    process.exit(0);
  });
});
