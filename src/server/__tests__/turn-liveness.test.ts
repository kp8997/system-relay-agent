import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { TurnLivenessPayload } from "../../shared/chat.js";
import { StdioAcpRuntime, TurnLimitError, type TurnControls } from "../acpRuntime.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * Build a fake ACP agent. `onPrompt` is JS run when session/prompt arrives, with helpers:
 * `chunk(text)`, `update(obj)`, `done()` (end_turn) available in scope.
 */
function agentScript(onPrompt: string, extra = ""): string {
  return [
    "const readline = require('node:readline');",
    "const fs = require('node:fs');",
    "const rl = readline.createInterface({ input: process.stdin });",
    "let promptId = null;",
    "const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');",
    "const update = (u) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-live', update: u } });",
    "const chunk = (text) => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });",
    "const done = () => send({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn' } });",
    extra,
    "rl.on('line', (line) => {",
    "  const msg = JSON.parse(line);",
    "  if (msg.method === 'initialize') send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });",
    "  else if (msg.method === 'session/new') send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-live' } });",
    "  else if (msg.method === 'session/prompt') { promptId = msg.id; " + onPrompt + " }",
    "  else if (msg.method === 'session/cancel') { if (process.env.CANCEL_FILE) fs.writeFileSync(process.env.CANCEL_FILE, 'cancel'); }",
    "  else if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, result: {} });",
    "});"
  ].join("\n");
}

function runtimeFor(
  script: string,
  limits: { timeoutMs: number; turnMaxMs?: number; quietNoticeMs?: number },
  env: NodeJS.ProcessEnv = {}
): StdioAcpRuntime {
  return new StdioAcpRuntime({
    ...limits,
    buildProcessSpec: () => ({
      command: process.execPath,
      args: ["-e", script],
      env: { ...process.env, ...env }
    })
  });
}

function baseInput(repoDir: string, liveness: TurnLivenessPayload[]) {
  return {
    sessionId: "sess-live",
    repoName: "demo",
    repoPath: repoDir,
    prompt: "build the landing page",
    onDelta() {},
    onLiveness(update: TurnLivenessPayload) {
      liveness.push(update);
    }
  };
}

describe("turn liveness watchdog", () => {
  it("reports a quiet agent as still working instead of failing it", async () => {
    const repoDir = makeTempDir("relay-live-quiet-");
    const liveness: TurnLivenessPayload[] = [];
    const runtime = runtimeFor(
      agentScript("chunk('Writing… '); setTimeout(() => { chunk('done'); done(); }, 800);"),
      { timeoutMs: 5_000, quietNoticeMs: 200 }
    );

    const result = await runtime.runTurn(baseInput(repoDir, liveness));
    expect(result.fullText).toBe("Writing… done");
    expect(liveness[0]).toMatchObject({ state: "quiet", quietSince: expect.any(String) });
    expect(liveness).toContainEqual({ state: "active" });
  });

  it("keeps a turn alive while a tool call is still running, past the silence limit", async () => {
    const repoDir = makeTempDir("relay-live-tool-");
    const runtime = runtimeFor(
      agentScript(
        [
          "update({ sessionUpdate: 'tool_call', toolCallId: 'write-1', title: 'Write index.html', status: 'in_progress' });",
          "setTimeout(() => {",
          "  update({ sessionUpdate: 'tool_call_update', toolCallId: 'write-1', status: 'completed' });",
          "  chunk('Wrote it.'); done();",
          "}, 2500);"
        ].join(" ")
      ),
      // Silence limit well above process startup, far below the tool call's 2.5 s.
      { timeoutMs: 1_000, quietNoticeMs: 200 }
    );

    const result = await runtime.runTurn(baseInput(repoDir, []));
    expect(result.fullText).toBe("Wrote it.");
  });

  it("counts stderr output as activity", async () => {
    const repoDir = makeTempDir("relay-live-stderr-");
    const runtime = runtimeFor(
      agentScript(
        "const t = setInterval(() => process.stderr.write('retrying…\\n'), 100); setTimeout(() => { clearInterval(t); chunk('ok'); done(); }, 2500);"
      ),
      { timeoutMs: 1_000, quietNoticeMs: 200 }
    );
    const result = await runtime.runTurn(baseInput(repoDir, []));
    expect(result.fullText).toBe("ok");
  });

  it("stops a silent turn at the idle limit, asking the agent to cancel first", async () => {
    const repoDir = makeTempDir("relay-live-idle-");
    const cancelFile = path.join(repoDir, "cancelled.txt");
    const runtime = runtimeFor(agentScript("chunk('thinking');"), { timeoutMs: 1_000, quietNoticeMs: 200 }, {
      CANCEL_FILE: cancelFile
    });

    const error = await runtime.runTurn(baseInput(repoDir, [])).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(TurnLimitError);
    expect((error as TurnLimitError).limit).toBe("idle");
    expect((error as Error).message).toMatch(/timed out: no activity/);
    expect(fs.readFileSync(cancelFile, "utf8")).toBe("cancel");
  });

  it("stops a turn that never finishes at the total limit, after a near-limit warning", async () => {
    const repoDir = makeTempDir("relay-live-max-");
    const liveness: TurnLivenessPayload[] = [];
    const runtime = runtimeFor(agentScript("setInterval(() => chunk('.'), 30);"), {
      timeoutMs: 5_000,
      turnMaxMs: 1_500,
      quietNoticeMs: 1_000
    });

    const error = await runtime.runTurn(baseInput(repoDir, liveness)).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(TurnLimitError);
    expect((error as TurnLimitError).limit).toBe("max");
    expect((error as Error).message).toMatch(/turn limit/);
    expect(liveness.some((item) => item.state === "near_limit")).toBe(true);
  });

  it("lets Keep going extend the total limit", async () => {
    const repoDir = makeTempDir("relay-live-extend-");
    let controls: TurnControls | null = null;
    const runtime = runtimeFor(
      agentScript(
        "const t = setInterval(() => chunk('.'), 30); setTimeout(() => { clearInterval(t); chunk('finished'); done(); }, 2500);"
      ),
      // Finishes after the base 1.5 s limit; only the extension lets it complete.
      { timeoutMs: 5_000, turnMaxMs: 1_500, quietNoticeMs: 1_000 }
    );

    const turn = runtime.runTurn({
      ...baseInput(repoDir, []),
      registerTurnControls(next: TurnControls | null) {
        controls = next;
        if (next) {
          setTimeout(() => {
            expect(controls?.extend(5_000)).toEqual(expect.any(String));
          }, 200);
        }
      }
    });
    const result = await turn;
    expect(result.fullText.endsWith("finished")).toBe(true);
    expect(controls).toBeNull();
  });
});
