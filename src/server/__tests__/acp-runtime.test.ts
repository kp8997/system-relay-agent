import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AcpConfigError,
  createFakeAcpRuntime,
  extractSessionUpdate,
  LiveAcpConnection,
  resolveFakeAcpScriptPath,
  StdioAcpRuntime,
  TurnCancelledError,
  pickAgentSessionReopenMethod,
  RELAY_AGENT_INSTRUCTIONS
} from "../acpRuntime.js";
import { extractAgyProviderMeta } from "../providers/index.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("StdioAcpRuntime and scripts/fake-acp-agent.mjs", () => {
  it("streams deterministic chunks echoing prompt and repo context over real JSON-RPC stdio", async () => {
    const repoDir = path.join(makeTempDir("relay-acp-repo-"), "my-repo");
    fs.mkdirSync(repoDir, { recursive: true });
    const runtime = createFakeAcpRuntime();
    const deltas: string[] = [];

    const result = await runtime.runTurn({
      sessionId: "sess-1",
      repoName: "my-repo",
      repoPath: repoDir,
      prompt: "Summarize the architecture",
      onDelta(delta) {
        deltas.push(delta);
      }
    });

    expect(deltas.length).toBeGreaterThan(1);
    expect(result.fullText).toBe(deltas.join(""));
    expect(result.fullText).toContain("my-repo");
    expect(result.fullText).toContain("Summarize the architecture");
  });

  it("rejects cleanly when prompt contains [FORCE_ERROR]", async () => {
    const repoDir = makeTempDir("relay-acp-err-");
    const runtime = createFakeAcpRuntime();
    const deltas: string[] = [];

    await expect(
      runtime.runTurn({
        sessionId: "sess-err",
        repoName: "my-repo",
        repoPath: repoDir,
        prompt: "Please trigger [FORCE_ERROR] now",
        onDelta(delta) {
          deltas.push(delta);
        }
      })
    ).rejects.toThrow(/FORCE_ERROR|Forced error/i);
  });

  it("sends initialize -> session/new -> session/prompt in order, handles split stdout lines, and passes buildProcessSpec cwd/env", async () => {
    const repoDir = makeTempDir("relay-acp-custom-");
    const runtime = new StdioAcpRuntime({
      buildProcessSpec(input) {
        const script = [
          "const readline = require('node:readline');",
          "const rl = readline.createInterface({ input: process.stdin });",
          "const seen = [];",
          "rl.on('line', (line) => {",
          "  const msg = JSON.parse(line);",
          "  seen.push(msg);",
          "  if (msg.method === 'initialize') {",
          "    if (msg.params?.protocolVersion !== 1 || JSON.stringify(msg.params?.clientCapabilities) !== JSON.stringify({ elicitation: { form: true } })) {",
          "      process.stderr.write('unexpected initialize params');",
          "      process.exit(1);",
          "    }",
          "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } }) + '\\n');",
          "  } else if (msg.method === 'session/new') {",
          "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-42' } }) + '\\n');",
          "  } else if (msg.method === 'session/prompt') {",
          "    const methods = seen.map((m) => m.method).join('->');",
          "    const newSessionMsg = seen.find((m) => m.method === 'session/new');",
          "    const payload = JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: methods + '|' + process.env.TEST_TAG + ':' + newSessionMsg.params.cwd } } } }) + '\\n';",
          "    process.stdout.write(payload.slice(0, 15));",
          "    setTimeout(() => {",
          "      process.stdout.write(payload.slice(15));",
          "      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }) + '\\n');",
          "    }, 10);",
          "  }",
          "});"
        ].join("\n");
        return {
          command: process.execPath,
          args: ["-e", script],
          cwd: input.repoPath,
          env: { ...process.env, TEST_TAG: "custom-env" }
        };
      }
    });

    const deltas: string[] = [];
    const result = await runtime.runTurn({
      sessionId: "sess-custom",
      repoName: "demo",
      repoPath: repoDir,
      prompt: "hello",
      onDelta(delta) {
        deltas.push(delta);
      }
    });

    expect(deltas).toEqual([`initialize->session/new->session/prompt|custom-env:${repoDir}`]);
    expect(result.fullText).toBe(`initialize->session/new->session/prompt|custom-env:${repoDir}`);
  });

  it("surfaces stderr and non-zero exit codes as errors and kills timed-out processes", async () => {
    const repoDir = makeTempDir("relay-acp-fail-");

    const crashRuntime = new StdioAcpRuntime({
      buildProcessSpec() {
        return {
          command: process.execPath,
          args: ["-e", "process.stderr.write('boom on stderr'); process.exit(2);"]
        };
      }
    });

    await expect(
      crashRuntime.runTurn({
        sessionId: "sess-crash",
        repoName: "demo",
        repoPath: repoDir,
        prompt: "hi",
        onDelta() {}
      })
    ).rejects.toThrow(/boom on stderr/);

    const hangRuntime = new StdioAcpRuntime({
      timeoutMs: 100,
      buildProcessSpec() {
        return {
          command: process.execPath,
          args: ["-e", "setInterval(() => {}, 1000);"]
        };
      }
    });

    await expect(
      hangRuntime.runTurn({
        sessionId: "sess-hang",
        repoName: "demo",
        repoPath: repoDir,
        prompt: "hi",
        onDelta() {}
      })
    ).rejects.toThrow(/timed out/i);
  });

  it("responds immediately with -32601 error to incoming agent->client JSON-RPC requests", async () => {
    const repoDir = makeTempDir("relay-acp-req-");
    const runtime = new StdioAcpRuntime({
      timeoutMs: 1000,
      buildProcessSpec() {
        const script = [
          "const readline = require('node:readline');",
          "const rl = readline.createInterface({ input: process.stdin });",
          "let promptReqId = null;",
          "const replies = [];",
          "rl.on('line', (line) => {",
          "  const msg = JSON.parse(line);",
          "  if (msg.method === 'initialize') {",
          "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\\n');",
          "  } else if (msg.method === 'session/new') {",
          "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-req' } }) + '\\n');",
          "  } else if (msg.method === 'session/prompt') {",
          "    promptReqId = msg.id;",
          "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 'perm-1', method: 'session/request_permission', params: { options: [] } }) + '\\n');",
          "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'fs/read_text_file', params: { path: 'a.txt' } }) + '\\n');",
          "  } else if (msg.id === 'perm-1' || msg.id === 99) {",
          "    replies.push(msg);",
          "    if (replies.length === 2) {",
          "      const summary = replies.map((r) => `${r.id}:${r.error?.code}:${r.error?.message}`).join('|');",
          "      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-req', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: summary } } } }) + '\\n');",
          "      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: promptReqId, result: { stopReason: 'end_turn' } }) + '\\n');",
          "    }",
          "  }",
          "});"
        ].join("\n");
        return {
          command: process.execPath,
          args: ["-e", script]
        };
      }
    });

    const result = await runtime.runTurn({
      sessionId: "sess-req",
      repoName: "demo",
      repoPath: repoDir,
      prompt: "hello",
      onDelta() {}
    });

    expect(result.fullText).toBe(
      "perm-1:-32601:Interactive client capabilities are disabled in Phase 1|99:-32601:Interactive client capabilities are disabled in Phase 1"
    );
  });

  it("formats concise priorMessages context into session/prompt while keeping empty priorMessages unchanged", async () => {
    const repoDir = path.join(makeTempDir("relay-acp-history-"), "demo");
    fs.mkdirSync(repoDir, { recursive: true });
    const runtime = createFakeAcpRuntime();

    const firstTurn = await runtime.runTurn({
      sessionId: "sess-history",
      repoName: "demo",
      repoPath: repoDir,
      prompt: "What language is this repo?",
      priorMessages: [],
      onDelta() {}
    });
    expect(firstTurn.fullText).not.toContain("Previous conversation context");

    const secondTurn = await runtime.runTurn({
      sessionId: "sess-history",
      repoName: "demo",
      repoPath: repoDir,
      prompt: "Now list the entry points",
      priorMessages: [
        {
          id: "m1",
          sessionId: "sess-history",
          role: "user",
          content: "What language is this repo?",
          createdAt: "2026-01-01T00:00:00.000Z"
        },
        {
          id: "m2",
          sessionId: "sess-history",
          role: "assistant",
          content: "It is TypeScript.",
          createdAt: "2026-01-01T00:00:01.000Z"
        }
      ],
      onDelta() {}
    });

    expect(secondTurn.fullText).toContain("User: What language is this repo?");
    expect(secondTurn.fullText).toContain("Assistant: It is TypeScript.");
    expect(secondTurn.fullText).toContain("Now list the entry points");
  });

  it("includes Workspace scope header for attached resources/context-only turns and cancels via AbortSignal + session/cancel", async () => {
    const contextDir = path.join(makeTempDir("relay-acp-scope-"), "payments");
    fs.mkdirSync(contextDir, { recursive: true });
    const runtime = createFakeAcpRuntime();

    const scopedTurn = await runtime.runTurn({
      sessionId: "sess-scoped",
      repoName: null,
      repoPath: contextDir,
      attachedScopePaths: ["/workspace/context/payments"],
      prompt: "Explain fee calculation",
      onDelta() {}
    });
    expect(scopedTurn.fullText).toContain("Workspace scope:");
    expect(scopedTurn.fullText).toContain("Target repository: none (read-only session)");
    expect(scopedTurn.fullText).toContain("/workspace/context/payments");
    expect(scopedTurn.fullText).toContain("Explain fee calculation");

    const controller = new AbortController();
    const deltas: string[] = [];
    const slowTurn = runtime.runTurn({
      sessionId: "sess-cancel",
      repoName: "demo",
      repoPath: contextDir,
      prompt: "Please wait [SLOW_CANCEL]",
      signal: controller.signal,
      onDelta(delta) {
        deltas.push(delta);
        controller.abort();
      }
    });

    await expect(slowTurn).rejects.toBeInstanceOf(TurnCancelledError);
    expect(deltas.join("")).toContain("Working...");
  });

  it("sends session/set_mode with modeId=plan when mode is plan, and skips it for execute mode", async () => {
    const repoDir = makeTempDir("relay-acp-mode-");
    const observedMethods: string[] = [];

    const runtime = new StdioAcpRuntime({
      buildProcessSpec(input) {
        const script = [
          "const readline = require('node:readline');",
          "const rl = readline.createInterface({ input: process.stdin });",
          "const seen = [];",
          "rl.on('line', (line) => {",
          "  const msg = JSON.parse(line);",
          "  seen.push(msg.method + (msg.params?.modeId ? ':' + msg.params.modeId : ''));",
          "  if (msg.method === 'initialize') {",
          "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\\n');",
          "  } else if (msg.method === 'session/new') {",
          "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-mode' } }) + '\\n');",
          "  } else if (msg.method === 'session/set_mode') {",
          "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n');",
          "  } else if (msg.method === 'session/prompt') {",
          "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: seen.join('->') } } } }) + '\\n');",
          "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }) + '\\n');",
          "  }",
          "});"
        ].join("\n");
        return {
          command: process.execPath,
          args: ["-e", script],
          cwd: input.repoPath
        };
      }
    });

    const planResult = await runtime.runTurn({
      sessionId: "sess-plan",
      repoName: "demo",
      repoPath: repoDir,
      mode: "plan",
      prompt: "Analyze only",
      onDelta(d) {
        observedMethods.push(d);
      }
    });
    expect(planResult.fullText).toBe(
      "initialize->session/new->session/set_mode:plan->session/prompt"
    );

    const execResult = await runtime.runTurn({
      sessionId: "sess-exec",
      repoName: "demo",
      repoPath: repoDir,
      mode: "execute",
      prompt: "Execute normally",
      onDelta() {}
    });
    expect(execResult.fullText).toBe("initialize->session/new->session/prompt");
    expect(observedMethods).toHaveLength(1);
  });

  it("parses agent_thought_chunk and tool_call updates and pauses turn timeout during human callbacks", async () => {
    const repoDir = path.join(makeTempDir("relay-acp-interactive-"), "demo");
    fs.mkdirSync(repoDir, { recursive: true });
    const runtime = createFakeAcpRuntime({ timeoutMs: 120 });

    const thoughts: string[] = [];
    const toolCalls: Array<{ callId: string; title: string; status: string; detail?: string }> = [];
    const deltas: string[] = [];

    const result = await runtime.runTurn({
      sessionId: "sess-interactive",
      repoName: "demo",
      repoPath: repoDir,
      prompt: "[THOUGHT] [TOOL_CALL] [NEED_APPROVAL_TIER1] [ASK_QUESTION]",
      onDelta(delta) {
        deltas.push(delta);
      },
      onThoughtDelta(delta) {
        thoughts.push(delta);
      },
      onToolCall(update) {
        toolCalls.push(update);
      },
      async onPermissionRequest() {
        await new Promise((resolve) => setTimeout(resolve, 260));
        return { outcome: { outcome: "selected", optionId: "allow_once" } };
      },
      async onQuestionRequest() {
        await new Promise((resolve) => setTimeout(resolve, 260));
        return { selectedOptionIds: ["opt_fast"] };
      }
    });

    expect(thoughts.join("")).toContain("Reviewing files");
    expect(result.fullText).not.toContain("Reviewing files");
    expect(toolCalls).toHaveLength(2);
    expect(toolCalls[0]).toMatchObject({ callId: "tc-1", status: "in_progress" });
    expect(toolCalls[1]).toMatchObject({ callId: "tc-1", status: "completed" });
    expect(deltas.join("")).toContain("Tier1=selected:allow_once");
    expect(deltas.join("")).toContain('Answer={"selectedOptionIds":["opt_fast"]}');
  });

  it("reuses one LiveAcpConnection process across multiple sequential turns cleanly", async () => {
    const repoDir = path.join(makeTempDir("relay-live-conn-"), "demo");
    fs.mkdirSync(repoDir, { recursive: true });

    const conn = new LiveAcpConnection({
      spec: {
        command: process.execPath,
        args: [resolveFakeAcpScriptPath()],
        cwd: repoDir
      },
      defaultSessionId: "sess-direct-conn",
      defaultRepoPath: repoDir,
      initialRepoName: "demo"
    });

    try {
      const turn1 = await conn.executeTurn(
        {
          sessionId: "sess-direct-conn",
          repoName: "demo",
          repoPath: repoDir,
          prompt: "[POOL_INFO] Turn one",
          priorMessages: [
            {
              id: "m0",
              sessionId: "sess-direct-conn",
              role: "user",
              content: "Earlier seed",
              createdAt: "2026-01-01T00:00:00.000Z"
            }
          ],
          onDelta() {}
        },
        { includePriorHistory: true }
      );
      expect(turn1.fullText).toContain("Earlier seed");
      expect(turn1.fullText).toContain("inits=1,news=1,turns=1");

      const turn2 = await conn.executeTurn(
        {
          sessionId: "sess-direct-conn",
          repoName: "demo",
          repoPath: repoDir,
          prompt: "[POOL_INFO] Turn two",
          priorMessages: [
            {
              id: "m1",
              sessionId: "sess-direct-conn",
              role: "user",
              content: "Turn one",
              createdAt: "2026-01-01T00:00:01.000Z"
            }
          ],
          onDelta() {}
        },
        { includePriorHistory: false }
      );
      expect(turn2.fullText).toContain("inits=1,news=1,turns=2");
      expect(turn2.fullText).not.toContain("Previous conversation context");
    } finally {
      await conn.close();
    }
  });

  it("forwards session/set_model and session/set_config_option while tolerating -32601 servers", async () => {
    const repoDir = path.join(makeTempDir("relay-acp-model-"), "demo");
    fs.mkdirSync(repoDir, { recursive: true });
    const runtime = createFakeAcpRuntime();

    const configured = await runtime.runTurn({
      sessionId: "sess-model",
      repoName: "demo",
      repoPath: repoDir,
      model: "gemini-4-neon",
      effort: "high",
      prompt: "[MODEL_INFO] Check config",
      onDelta() {}
    });
    expect(configured.fullText).toContain("MODEL_INFO(model=gemini-4-neon,effort=high)");

    // Server without session/set_model or session/set_config_option support (-32601) still completes cleanly
    const legacyRuntime = new StdioAcpRuntime({
      buildProcessSpec(input) {
        const script = [
          "const readline = require('node:readline');",
          "const rl = readline.createInterface({ input: process.stdin });",
          "rl.on('line', (line) => {",
          "  const msg = JSON.parse(line);",
          "  if (msg.method === 'initialize') {",
          "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\\n');",
          "  } else if (msg.method === 'session/new') {",
          "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'legacy-1' } }) + '\\n');",
          "  } else if (msg.method === 'session/set_model' || msg.method === 'session/set_config_option') {",
          "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } }) + '\\n');",
          "  } else if (msg.method === 'session/prompt') {",
          "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'fallback ok' } } } }) + '\\n');",
          "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }) + '\\n');",
          "  }",
          "});"
        ].join("\n");
        return { command: process.execPath, args: ["-e", script], cwd: input.repoPath };
      }
    });

    const fallback = await legacyRuntime.runTurn({
      sessionId: "sess-legacy-model",
      repoName: "demo",
      repoPath: repoDir,
      model: "gemini-4-neon",
      effort: "xhigh",
      prompt: "hello",
      onDelta() {}
    });
    expect(fallback.fullText).toBe("fallback ok");
  });

  it("captures initialize/session capabilities, switches via configOptions (including Orchestrator), rejects invalid values visibly, and emits session_info_update", async () => {
    const repoDir = path.join(makeTempDir("relay-acp-caps-"), "demo");
    fs.mkdirSync(repoDir, { recursive: true });

    const conn = new LiveAcpConnection({
      spec: {
        command: process.execPath,
        args: [resolveFakeAcpScriptPath()],
        cwd: repoDir
      },
      providerId: "agy",
      defaultSessionId: "sess-caps",
      defaultRepoPath: repoDir,
      initialRepoName: "demo",
      extractProviderMeta: extractAgyProviderMeta
    });

    try {
      const caps = await conn.probeCapabilities();
      expect(caps.agentInfo).toEqual({ name: "Antigravity ACP Server", version: "1.5.16" });
      expect(caps.authMethods.map((m) => m.id)).toContain("oauth-personal");
      expect(caps.configOptions.map((c) => c.id)).toEqual(["model", "thought_level", "mode"]);
      expect(caps.configOptions[0]?.options.map((o) => o.value)).toContain(
        "gemini-pro-orchestrator-neon"
      );
      expect(caps.availableCommands.map((c) => c.name)).toContain("compact");
      expect(caps.providerMeta?.tier).toMatchObject({
        id: "g1-pro-tier",
        name: "Google AI Pro"
      });

      const switched = await conn.setConfigOptions({
        model: "gemini-pro-orchestrator-neon",
        effort: "xhigh"
      });
      expect(switched.configValues.model).toBe("gemini-pro-orchestrator-neon");
      expect(switched.configValues.thought_level).toBe("xhigh");

      await expect(conn.setConfigOptions({ model: "invalid-model" })).rejects.toBeInstanceOf(
        AcpConfigError
      );

      let observedTitle = "";
      const observedUsageSnapshots: Array<{ used: number; size: number }> = [];
      const turn = await conn.executeTurn(
        {
          sessionId: "sess-caps",
          repoName: "demo",
          repoPath: repoDir,
          prompt: "[MODEL_INFO] [AUTO_TITLE] [THOUGHT] Check active config",
          onDelta() {},
          onUsageUpdate(snapshot) {
            observedUsageSnapshots.push(snapshot);
          },
          onSessionInfoUpdate(title) {
            observedTitle = title;
          }
        },
        { includePriorHistory: false }
      );
      expect(observedTitle).toBe("Auto Titled Session");
      expect(turn.fullText).toContain(
        "MODEL_INFO(model=gemini-pro-orchestrator-neon,effort=xhigh)"
      );
      expect(observedUsageSnapshots.length).toBeGreaterThanOrEqual(2);
      expect(observedUsageSnapshots.at(-1)?.size).toBe(1048576);
      expect(observedUsageSnapshots.at(-1)?.used).toBeGreaterThan(0);
      expect(turn.usage).toMatchObject({
        stopReason: "end_turn",
        thoughtTokens: 128,
        contextSize: 1048576
      });
      expect(turn.usage!.totalTokens).toBeGreaterThan(1000);
      expect(turn.usage!.durationMs).toBeGreaterThanOrEqual(0);
    } finally {
      await conn.close();
    }
  });

  it("captures availableModels from session/new, applies model before thought_level, and skips unsupported thought_level on orchestrator cold-start", async () => {
    const repoDir = path.join(makeTempDir("relay-acp-orch-"), "demo");
    fs.mkdirSync(repoDir, { recursive: true });
    const script = [
      "const readline = require('node:readline');",
      "const rl = readline.createInterface({ input: process.stdin });",
      "let activeModel = 'gemini-4-neon';",
      "const calls = [];",
      "const buildConfigOptions = () => {",
      "  const base = [{ id: 'model', category: 'model', name: 'Model', type: 'select', currentValue: activeModel, options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }, { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' }] }];",
      "  if (!activeModel.includes('orchestrator')) {",
      "    base.push({ id: 'thought_level', category: 'thought_level', name: 'Reasoning effort', type: 'select', currentValue: 'high', options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] });",
      "  }",
      "  return base;",
      "};",
      "rl.on('line', (line) => {",
      "  const msg = JSON.parse(line);",
      "  if (msg.method === 'initialize') {",
      "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\\n');",
      "  } else if (msg.method === 'session/new') {",
      "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {",
      "      sessionId: 'orch-sess-1',",
      "      models: {",
      "        currentModelId: 'gemini-4-neon-high',",
      "        availableModels: [",
      "          { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon High' },",
      "          { modelId: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon Extra High' },",
      "          { modelId: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' }",
      "        ]",
      "      },",
      "      configOptions: buildConfigOptions()",
      "    } }) + '\\n');",
      "  } else if (msg.method === 'session/set_config_option') {",
      "    calls.push(msg.params.configId + ':' + msg.params.value);",
      "    if (msg.params.configId === 'model') {",
      "      activeModel = msg.params.value;",
      "      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { configOptions: buildConfigOptions() } }) + '\\n');",
      "    } else if (msg.params.configId === 'thought_level' && activeModel.includes('orchestrator')) {",
      "      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'Thinking level is not offered for model Orchestrator' } }) + '\\n');",
      "    } else {",
      "      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { configOptions: buildConfigOptions() } }) + '\\n');",
      "    }",
      "  } else if (msg.method === 'session/prompt') {",
      "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'calls=' + calls.join(',') } } } }) + '\\n');",
      "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }) + '\\n');",
      "  }",
      "});"
    ].join("\n");

    const conn = new LiveAcpConnection({
      spec: { command: process.execPath, args: ["-e", script], cwd: repoDir },
      providerId: "agy",
      defaultSessionId: "orch-sess-1",
      defaultRepoPath: repoDir,
      initialRepoName: "demo"
    });
    try {
      const caps = await conn.probeCapabilities();
      expect(caps.availableModels?.map((m) => m.modelId)).toEqual([
        "gemini-4-neon-high",
        "gemini-4-neon-xhigh",
        "gemini-pro-orchestrator-neon"
      ]);
    } finally {
      await conn.close();
    }

    const runtime = new StdioAcpRuntime({
      buildProcessSpec(input) {
        return { command: process.execPath, args: ["-e", script], cwd: input.repoPath };
      }
    });
    const result = await runtime.runTurn({
      sessionId: "orch-turn-1",
      repoName: "demo",
      repoPath: repoDir,
      model: "gemini-pro-orchestrator-neon",
      effort: "high",
      prompt: "hello",
      onDelta() {}
    });
    expect(result.fullText).toBe("calls=model:gemini-pro-orchestrator-neon");

    // Also verify cold-start skips -32602 on thought_level if server still advertises it before rejecting
    const staleOptionsScript = script.replace(
      "if (!activeModel.includes('orchestrator')) {",
      "if (true) {"
    );
    const toleratingRuntime = new StdioAcpRuntime({
      buildProcessSpec(input) {
        return { command: process.execPath, args: ["-e", staleOptionsScript], cwd: input.repoPath };
      }
    });
    const tolerated = await toleratingRuntime.runTurn({
      sessionId: "orch-turn-2",
      repoName: "demo",
      repoPath: repoDir,
      model: "gemini-pro-orchestrator-neon",
      effort: "high",
      prompt: "hello",
      onDelta() {}
    });
    expect(tolerated.fullText).toBe("calls=model:gemini-pro-orchestrator-neon,thought_level:high");
  });

  it("streams plan_update events and enriched tool_call locations + diff stats over ACP stdio", async () => {
    const repoDir = path.join(makeTempDir("relay-acp-plan-"), "demo");
    fs.mkdirSync(repoDir, { recursive: true });
    const runtime = createFakeAcpRuntime();
    const observedPlans: Array<{
      entries: Array<{ content: string; status: string; priority?: string }>;
      focus?: string;
    }> = [];
    const observedTools: Array<{
      callId: string;
      title: string;
      status: string;
      kind?: string;
      path?: string;
      lineStart?: number;
      lineEnd?: number;
      linesAdded?: number;
      linesRemoved?: number;
    }> = [];

    await runtime.runTurn({
      sessionId: "sess-plan",
      repoName: "demo",
      repoPath: repoDir,
      prompt: "[PLAN_UPDATE] Execute Phase 8.5",
      onDelta() {},
      onPlanUpdate(update) {
        observedPlans.push(update);
      },
      onToolCall(update) {
        observedTools.push(update);
      }
    });

    expect(observedPlans).toHaveLength(1);
    expect(observedPlans[0]).toEqual({
      focus: "Updating SQLite schema v8 and live checklist",
      entries: [
        { content: "Inspect ACP notification parser", status: "completed", priority: "high" },
        { content: "Implement PlanStepsCard and timeline pills", status: "in_progress" },
        { content: "Run full verification suite", status: "pending" }
      ]
    });

    expect(observedTools).toHaveLength(1);
    expect(observedTools[0]).toMatchObject({
      callId: "tc-edit-1",
      kind: "edit",
      path: "src/server/db.ts",
      lineStart: 323,
      lineEnd: 348,
      linesAdded: 1,
      linesRemoved: 0
    });
  });

  it("extractSessionUpdate handles update_steps/update_focus tool fallbacks and oversize diff caps", () => {
    const stepsFallback = extractSessionUpdate({
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "tc-steps",
        toolName: "update_steps",
        title: "update_steps",
        rawInput: {
          steps: [
            { title: "Step one", status: "done" },
            { title: "Step two", status: "running" }
          ]
        }
      }
    });
    expect(stepsFallback).toEqual({
      kind: "plan_update",
      entries: [
        { content: "Step one", status: "completed" },
        { content: "Step two", status: "in_progress" }
      ]
    });

    const focusFallback = extractSessionUpdate({
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "tc-focus",
        toolName: "update_focus",
        title: "update_focus",
        rawInput: { focus: "Verifying timeline tests" }
      }
    });
    expect(focusFallback).toEqual({
      kind: "plan_update",
      entries: [],
      focus: "Verifying timeline tests"
    });

    const oversizedText = "x".repeat(600 * 1024);
    const largeTool = extractSessionUpdate({
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "tc-big",
        kind: "edit",
        title: "Edit big.txt",
        locations: [{ path: "big.txt", line: 10 }],
        content: [{ type: "diff", oldText: "a\n", newText: `${oversizedText}\n` }]
      }
    });
    expect(largeTool).toMatchObject({
      kind: "tool_call",
      update: {
        callId: "tc-big",
        kind: "edit",
        path: "big.txt",
        lineStart: 10
      }
    });
    if (largeTool?.kind === "tool_call") {
      expect(largeTool.update.linesAdded).toBeUndefined();
      expect(largeTool.update.linesRemoved).toBeUndefined();
    }
  });

  it("sends multimodal ACP image ContentBlocks when supported and falls back to sandbox path text when unsupported", async () => {
    const baseDir = makeTempDir("relay-acp-images-");
    const fakeScript = resolveFakeAcpScriptPath();

    const visionRuntime = new StdioAcpRuntime({
      buildProcessSpec: (input) => ({
        command: process.execPath,
        args: [fakeScript],
        cwd: input.repoPath
      })
    });

    const sampleImage = {
      mimeType: "image/png" as const,
      dataBase64: Buffer.from("fake-png-bytes").toString("base64"),
      filename: "ui-bug.png",
      containerPath: "/workspace/session_attachments/img-1.png"
    };

    let observedCaps: { agentCapabilities: Record<string, unknown> } | null = null;
    const visionResult = await visionRuntime.runTurn({
      sessionId: "sess-vision",
      repoName: "alpha",
      repoPath: baseDir,
      mode: "plan",
      prompt: "Inspect this bug",
      images: [sampleImage],
      onCapabilitiesObserved: (snapshot) => {
        observedCaps = snapshot;
      },
      onDelta() {}
    });

    expect(
      (observedCaps as { agentCapabilities: { promptCapabilities?: { image?: boolean } } } | null)
        ?.agentCapabilities.promptCapabilities?.image
    ).toBe(true);
    expect(visionResult.fullText).toContain("[IMAGES:1:image/png]");
    expect(visionResult.fullText).not.toContain("/workspace/session_attachments/img-1.png");

    // Non-vision fallback: omit ACP image blocks and include read-only container paths in text.
    const fallbackRuntime = new StdioAcpRuntime({
      buildProcessSpec: (input) => ({
        command: process.execPath,
        args: [fakeScript],
        cwd: input.repoPath,
        env: { ...process.env, FAKE_ACP_DISABLE_IMAGE_CAP: "1" }
      })
    });

    const fallbackResult = await fallbackRuntime.runTurn({
      sessionId: "sess-fallback",
      repoName: "alpha",
      repoPath: baseDir,
      mode: "plan",
      prompt: "Inspect without vision",
      images: [sampleImage],
      onDelta() {}
    });

    expect(fallbackResult.fullText).not.toContain("[IMAGES:");
    expect(fallbackResult.fullText).toContain("ui-bug.png: /workspace/session_attachments/img-1.png");
  });

  it("extracts raw tool metadata, parses native subagent_update, and extends inactivity timeout while background tasks run", async () => {
    const repoDir = path.join(makeTempDir("relay-acp-bg-"), "demo");
    fs.mkdirSync(repoDir, { recursive: true });
    const runtime = createFakeAcpRuntime({ timeoutMs: 2000 });

    try {
      const observedRaw: Array<{ toolName?: string; kind?: string; role?: string; commandLine?: string }> = [];
      const observedUpdates: Array<{ kind?: string; toolSummary?: string }> = [];
      const nativeTasks: Array<{ id: string; kind: string; status: string; title: string; subtitle?: string; detail?: string }> = [];

      const result = await runtime.runTurn({
        sessionId: "sess-bg-native",
        repoName: "demo",
        repoPath: repoDir,
        prompt: "[BACKGROUND_TASK] [NATIVE_SUBAGENT_UPDATE]",
        onToolCall(update, rawMeta) {
          observedUpdates.push({ kind: update.kind, toolSummary: update.toolSummary });
          if (rawMeta) {
            observedRaw.push({
              toolName: rawMeta.toolName,
              kind: rawMeta.kind,
              role: typeof rawMeta.rawInput?.Role === "string" ? rawMeta.rawInput.Role : undefined,
              commandLine:
                typeof rawMeta.rawInput?.CommandLine === "string"
                  ? rawMeta.rawInput.CommandLine
                  : undefined
            });
          }
        },
        onBackgroundTaskUpdate(task) {
          nativeTasks.push({
            id: task.id,
            kind: task.kind,
            status: task.status,
            title: task.title,
            subtitle: task.subtitle,
            detail: task.detail
          });
        },
        onDelta() {}
      });

      expect(result.fullText).toContain("Started background check.");
      expect(observedRaw).toContainEqual({
        toolName: "run_command",
        kind: "execute",
        role: undefined,
        commandLine: "npm run verify"
      });
      expect(observedRaw).toContainEqual({
        toolName: "invoke_subagent",
        kind: "subagent",
        role: "Code Reviewer",
        commandLine: undefined
      });
      expect(observedUpdates).toContainEqual({
        kind: "execute",
        toolSummary: "Run background check"
      });
      expect(nativeTasks).toEqual([
        {
          id: "sub-native-1",
          kind: "subagent",
          status: "running",
          title: "Security Audit",
          subtitle: "research",
          detail: undefined
        },
        {
          id: "sub-native-1",
          kind: "subagent",
          status: "completed",
          title: "Security Audit",
          subtitle: "research",
          detail: "No security issues found"
        }
      ]);

      const slowAgentScript = [
        "const readline = require('node:readline');",
        "const rl = readline.createInterface({ input: process.stdin });",
        "rl.on('line', (line) => {",
        "  const msg = JSON.parse(line);",
        "  if (msg.method === 'initialize') {",
        "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\\n');",
        "  } else if (msg.method === 'session/new') {",
        "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-bg-guard' } }) + '\\n');",
        "  } else if (msg.method === 'session/prompt') {",
        "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-bg-guard', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Working... ' } } } }) + '\\n');",
        "    setTimeout(() => {",
        "      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-bg-guard', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done.' } } } }) + '\\n');",
        "      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }) + '\\n');",
        "    }, 500);",
        "  } else if (msg.id !== undefined) {",
        "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n');",
        "  }",
        "});"
      ].join("\n");

      const guardedRuntime = new StdioAcpRuntime({
        timeoutMs: 250,
        buildProcessSpec: () => ({
          command: process.execPath,
          args: ["-e", slowAgentScript]
        })
      });

      const extendedResult = await guardedRuntime.runTurn({
        sessionId: "sess-bg-extended",
        repoName: "demo",
        repoPath: repoDir,
        prompt: "wait quietly for background work",
        hasRunningBackgroundTasks: () => true,
        onDelta() {}
      });
      expect(extendedResult.fullText).toBe("Working... Done.");

      await expect(
        guardedRuntime.runTurn({
          sessionId: "sess-bg-timeout",
          repoName: "demo",
          repoPath: repoDir,
          prompt: "wait quietly without background tasks",
          hasRunningBackgroundTasks: () => false,
          onDelta() {}
        })
      ).rejects.toThrow(/timed out/i);
    } finally {
      await runtime.close?.();
    }
  });
});

describe("relay instructions", () => {
  type ResumeBehavior = "none" | "accept" | "reject-system-prompt" | "reject";
  interface Seen {
    systemPrompt: unknown;
    prompt: string;
    /** Each session open the agent saw: method, and whether it carried a systemPrompt. */
    opens: string[];
    sessionId: string;
  }

  function runtimeEchoingSession(advertiseSystemPrompt: boolean, resume: ResumeBehavior = "none"): StdioAcpRuntime {
    const sessionCapabilities: Record<string, unknown> = {};
    if (advertiseSystemPrompt) {
      sessionCapabilities.systemPrompt = { mode: { override: {} } };
    }
    if (resume !== "none") {
      sessionCapabilities.resume = {};
    }
    const caps = { sessionCapabilities };
    const script = [
      "const readline = require('node:readline');",
      "const rl = readline.createInterface({ input: process.stdin });",
      `const resume = ${JSON.stringify(resume)};`,
      "let openParams = null;",
      "const opens = [];",
      "const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');",
      "const fail = (id) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Invalid params' } }) + '\\n');",
      "rl.on('line', (line) => {",
      "  const msg = JSON.parse(line);",
      "  if (msg.method === 'initialize') {",
      `    reply(msg.id, { protocolVersion: 1, agentCapabilities: ${JSON.stringify(caps)} });`,
      "  } else if (msg.method === 'session/new' || msg.method === 'session/resume') {",
      "    opens.push(msg.method + (msg.params.systemPrompt ? '+sp' : ''));",
      "    if (msg.method === 'session/resume' && (resume === 'reject' || (resume === 'reject-system-prompt' && msg.params.systemPrompt))) {",
      "      fail(msg.id);",
      "      return;",
      "    }",
      "    openParams = msg.params;",
      "    reply(msg.id, msg.method === 'session/new' ? { sessionId: 'acp-new' } : {});",
      "  } else if (msg.method === 'session/prompt') {",
      "    const text = JSON.stringify({ systemPrompt: openParams.systemPrompt ?? null, prompt: msg.params.prompt[0].text, opens, sessionId: msg.params.sessionId });",
      "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } }) + '\\n');",
      "    reply(msg.id, { stopReason: 'end_turn' });",
      "  }",
      "});"
    ].join("\n");
    return new StdioAcpRuntime({
      buildProcessSpec: (input) => ({ command: process.execPath, args: ["-e", script], cwd: input.repoPath })
    });
  }

  async function firstTurn(runtime: StdioAcpRuntime, agentSessionId?: string): Promise<Seen> {
    const result = await runtime.runTurn({
      sessionId: "sess-sp",
      repoName: "demo",
      repoPath: makeTempDir("relay-acp-sp-"),
      prompt: "hello",
      ...(agentSessionId ? { agentSessionId } : {}),
      onDelta() {}
    });
    return JSON.parse(result.fullText) as Seen;
  }

  it("go in the system prompt when the agent supports one, not in the first message", async () => {
    const seen = await firstTurn(runtimeEchoingSession(true));
    expect(seen.systemPrompt).toEqual({
      mode: "append",
      content: [{ type: "text", text: RELAY_AGENT_INSTRUCTIONS }]
    });
    expect(RELAY_AGENT_INSTRUCTIONS).toContain("git worktree add .worktrees/<name>");
    expect(seen.prompt).not.toContain("Relay app note");
  });

  it("fall back to a note in the first message otherwise", async () => {
    const seen = await firstTurn(runtimeEchoingSession(false));
    expect(seen.systemPrompt).toBeNull();
    expect(seen.prompt).toContain(RELAY_AGENT_INSTRUCTIONS);
  });

  it("ride along when the agent reopens the session", async () => {
    const seen = await firstTurn(runtimeEchoingSession(true, "accept"), "agent-old");
    expect(seen.opens).toEqual(["session/resume+sp"]);
    expect(seen.sessionId).toBe("agent-old");
    expect(seen.prompt).not.toContain("Relay app note");
  });

  it("are dropped, not the history, when the agent refuses them on reopen", async () => {
    const seen = await firstTurn(runtimeEchoingSession(true, "reject-system-prompt"), "agent-old");
    // Same session, so the conversation's history is kept; the instructions go out as the note.
    expect(seen.opens).toEqual(["session/resume+sp", "session/resume"]);
    expect(seen.sessionId).toBe("agent-old");
    expect(seen.systemPrompt).toBeNull();
    expect(seen.prompt).toContain(RELAY_AGENT_INSTRUCTIONS);
  });

  it("still start a new session when the reopen fails for another reason", async () => {
    const seen = await firstTurn(runtimeEchoingSession(true, "reject"), "agent-gone");
    expect(seen.opens).toEqual(["session/resume+sp", "session/resume", "session/new+sp"]);
    expect(seen.sessionId).toBe("acp-new");
    expect(seen.prompt).not.toContain("Relay app note");
  });
});

describe("pickAgentSessionReopenMethod", () => {
  it("prefers session/resume, then session/load, else none", () => {
    expect(pickAgentSessionReopenMethod({ loadSession: true, sessionCapabilities: { resume: {} } })).toBe("session/resume");
    expect(pickAgentSessionReopenMethod({ loadSession: true, sessionCapabilities: {} })).toBe("session/load");
    expect(pickAgentSessionReopenMethod({ loadSession: false })).toBeNull();
    expect(pickAgentSessionReopenMethod({})).toBeNull();
  });
});

describe("post-turn wakeups and foreground wait instructions", () => {
  it("instructs agents to wait synchronously in the foreground for CI and deploys", () => {
    expect(RELAY_AGENT_INSTRUCTIONS).toContain("gh pr checks --watch");
    expect(RELAY_AGENT_INSTRUCTIONS).toContain("gh run watch");
    expect(RELAY_AGENT_INSTRUCTIONS).toContain("Do not launch a background watcher or timer and end your turn");
  });

  it("parses session_state_changed, state_update, and session_status updates", () => {
    expect(
      extractSessionUpdate({
        update: { sessionUpdate: "session_state_changed", state: "idle" }
      })
    ).toEqual({ kind: "session_state", state: "idle" });
    expect(
      extractSessionUpdate({
        update: { sessionUpdate: "state_update", state: "ready" }
      })
    ).toEqual({ kind: "session_state", state: "idle" });
    expect(
      extractSessionUpdate({
        update: { sessionUpdate: "session_status", status: "completed" }
      })
    ).toEqual({ kind: "session_state", state: "idle" });
    expect(
      extractSessionUpdate({
        update: { sessionUpdate: "session_state_changed", state: "working" }
      })
    ).toEqual({ kind: "session_state", state: "active" });
  });
});
