import path from "node:path";
import process from "node:process";
import readline from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

let activeSessionId = "fake-acp-session-1";
let sessionCwd = process.cwd();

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
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: activeSessionId
      }
    });
    return;
  }

  if (msg.method === "session/prompt") {
    const promptText = extractPromptText(msg.params);
    const targetSessionId =
      typeof msg.params?.sessionId === "string" ? msg.params.sessionId : activeSessionId;

    const historyHeader = "Previous conversation context (most recent turns):\n";
    const currentMarker = "\n\nCurrent user request:\n";
    const markerIndex = promptText.startsWith(historyHeader)
      ? promptText.lastIndexOf(currentMarker)
      : -1;
    const currentPromptText =
      markerIndex === -1 ? promptText : promptText.slice(markerIndex + currentMarker.length);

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
    const chunks = [
      `[${repoLabel}] `,
      `Analyzed workspace (${sessionCwd}). `,
      `Response: ${promptText}`
    ];

    for (const chunk of chunks) {
      await delay(10);
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: targetSessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: chunk
            }
          }
        }
      });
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
  queue = queue.then(async () => {
    const parsed = JSON.parse(trimmed);
    await handleMessage(parsed);
  });
});

rl.on("close", () => {
  void queue.then(() => {
    process.exit(0);
  });
});
