import path from "node:path";
import process from "node:process";
import readline from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

let activeSessionId = "fake-acp-session-1";
let sessionCwd = process.cwd();
let sessionMode = "execute";
let turnCancelled = false;

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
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

async function handleMessage(msg) {
  if (!msg || typeof msg !== "object") {
    return;
  }

  if (msg.method === "initialize") {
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
    if (typeof msg.params?.cwd === "string" && msg.params.cwd.length > 0) {
      sessionCwd = msg.params.cwd;
    }
    sessionMode = "execute";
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

  if (msg.method === "session/prompt") {
    turnCancelled = false;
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

    const chunks = [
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
  // Process session/cancel out-of-band so an active session/prompt loop yields immediately.
  if (parsed && parsed.method === "session/cancel") {
    turnCancelled = true;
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
