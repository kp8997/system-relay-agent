import path from "node:path";
import process from "node:process";
import readline from "node:readline";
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

function emitToolCall(sessionId, { sessionUpdate = "tool_call", callId, title, status, detail }) {
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId,
      update: {
        sessionUpdate,
        toolCallId: callId,
        title,
        status,
        detail
      }
    }
  });
}

const DEFAULT_PERMISSION_OPTIONS = [
  { optionId: "allow_once", name: "Approve", kind: "allow_once" },
  { optionId: "allow_always", name: "Approve for Session", kind: "allow_always" },
  { optionId: "reject_once", name: "Deny", kind: "reject_once" }
];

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
        agentCapabilities: {}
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
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: activeSessionId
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
    if (
      msg.params?.configId === "reasoning_effort" &&
      typeof msg.params?.value === "string" &&
      msg.params.value.length > 0
    ) {
      sessionEffort = msg.params.value;
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        configId: msg.params?.configId ?? null,
        value: msg.params?.value ?? null
      }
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

    const repoLabel = path.basename(sessionCwd) || sessionCwd;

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

    if (currentPromptText.includes("[THOUGHT]")) {
      emitThoughtChunk(targetSessionId, "Reviewing files and planning edits... ");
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

    if (currentPromptText.includes("[POOL_INFO]")) {
      extraChunks.push(
        `POOL_INFO(pid=${process.pid},inits=${initializeCount},news=${sessionNewCount},turns=${promptCount},mode=${sessionMode},sessionId=${targetSessionId}) `
      );
    }

    if (currentPromptText.includes("[MODEL_INFO]")) {
      extraChunks.push(`MODEL_INFO(model=${sessionModel},effort=${sessionEffort}) `);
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

    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        stopReason: "end_turn"
      }
    });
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
