import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createFakeAcpRuntime, StdioAcpRuntime } from "../acpRuntime.js";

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

  it("sends session/new then session/prompt, handles split stdout lines, and passes buildProcessSpec cwd/env", async () => {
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
          "  if (msg.method === 'session/new') {",
          "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-42' } }) + '\\n');",
          "  } else if (msg.method === 'session/prompt') {",
          "    const payload = JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: process.env.TEST_TAG + ':' + seen[0].params.cwd } } } }) + '\\n';",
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

    expect(deltas).toEqual([`custom-env:${repoDir}`]);
    expect(result.fullText).toBe(`custom-env:${repoDir}`);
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
});
