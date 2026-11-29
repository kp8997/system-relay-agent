import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildElicitationResult,
  parseFormElicitation,
  pickUserApprovalMode,
  StdioAcpRuntime
} from "../acpRuntime.js";
import type { AcpConfigOption } from "../../shared/chat.js";
import {
  CLAUDE_API_KEY_ENV_KEY,
  CLAUDE_OAUTH_TOKEN_ENV_KEY,
  createClaudeProviderAdapter,
  createDefaultProviderRegistry
} from "../providers/index.js";
import { buildDockerSandboxArgs } from "../sandboxLauncher.js";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Claude provider", () => {
  it("is registered next to Antigravity", () => {
    expect(createDefaultProviderRegistry().list().map((p) => p.id)).toEqual(["agy", "claude"]);
  });

  it("prefers the subscription token and only forwards one credential", () => {
    const adapter = createClaudeProviderAdapter();
    const both = adapter.credentials!.resolve(
      { [CLAUDE_OAUTH_TOKEN_ENV_KEY]: "sk-ant-oat01-x", [CLAUDE_API_KEY_ENV_KEY]: "sk-ant-api03-y" },
      {}
    );
    expect(both?.containerSecrets).toEqual({ [CLAUDE_OAUTH_TOKEN_ENV_KEY]: "sk-ant-oat01-x" });
    expect(both?.warnings[0]).toMatch(/using the subscription token/);

    const apiOnly = adapter.credentials!.resolve({ [CLAUDE_API_KEY_ENV_KEY]: "sk-ant-api03-y" }, {});
    expect(apiOnly?.containerSecrets).toEqual({ [CLAUDE_API_KEY_ENV_KEY]: "sk-ant-api03-y" });
    expect(adapter.credentials!.resolve({}, {})).toBeNull();
  });

  it("launches the ACP adapter with its config volume, telemetry off, and folders via the protocol", () => {
    const spec = createClaudeProviderAdapter().buildLaunchSpec({
      workdir: "/workspace/repos/demo",
      addDirs: ["/workspace/context/docs"]
    });
    expect(spec.command).toEqual(["claude-agent-acp"]);
    expect(spec.volumeMounts).toEqual(["system-relay-claude-config:/home/relay-agent/.claude:rw"]);
    expect(spec.env).toMatchObject({
      CLAUDE_CONFIG_DIR: "/home/relay-agent/.claude",
      DISABLE_TELEMETRY: "1",
      CLAUDE_AGENT_ACP_PROTOCOL: "v1"
    });
    expect(spec.additionalDirectories).toEqual(["/workspace/context/docs"]);
    expect(spec.skillsContainerDir).toBe("/home/relay-agent/.claude/skills");
  });

  it("builds hardened docker args with the secret by name only", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "relay-claude-args-"));
    tempDirs.push(root);
    for (const dir of ["repos/alpha/.git", "context", "uploaded_documents"]) {
      fs.mkdirSync(path.join(root, dir), { recursive: true });
    }
    let seenDirs: string[] | undefined;
    const args = buildDockerSandboxArgs(
      {
        provider: createClaudeProviderAdapter(),
        reposRoot: path.join(root, "repos"),
        contextRoot: path.join(root, "context"),
        uploadedDocsRoot: path.join(root, "uploaded_documents"),
        secretEnvNames: [CLAUDE_OAUTH_TOKEN_ENV_KEY],
        onLaunchSpec: (spec) => {
          seenDirs = spec.additionalDirectories;
        }
      },
      { repoName: "alpha", attachedResources: [{ zone: "context", path: "", kind: "directory" }] }
    );
    expect(args).toEqual(expect.arrayContaining(["--read-only", "--cap-drop=ALL", "-e", CLAUDE_OAUTH_TOKEN_ENV_KEY]));
    expect(args.at(-1)).toBe("claude-agent-acp");
    expect(args).not.toContain("--add-dir");
    expect(seenDirs).toEqual(["/workspace/context"]);
  });
});

describe("safe default mode", () => {
  const modeOption = (currentValue: string): AcpConfigOption => ({
    id: "mode",
    name: "Mode",
    category: "mode",
    type: "select",
    currentValue,
    options: ["default", "acceptEdits", "plan", "auto", "bypassPermissions"].map((value) => ({
      value,
      name: value
    }))
  }) as AcpConfigOption;

  it("switches a self-approving mode to the asking default", () => {
    expect(pickUserApprovalMode([modeOption("auto")])).toBe("default");
    expect(pickUserApprovalMode([modeOption("bypassPermissions")])).toBe("default");
  });

  it("leaves asking or chosen modes alone", () => {
    expect(pickUserApprovalMode([modeOption("default")])).toBeNull();
    expect(pickUserApprovalMode([modeOption("acceptEdits")])).toBeNull();
    expect(pickUserApprovalMode([])).toBeNull();
  });
});

// Shape produced by claude-agent-acp 0.107.0 for AskUserQuestion (askUserQuestionsToCreateRequest).
const ASK_USER_QUESTION_ELICITATION = {
  mode: "form",
  sessionId: "s",
  message: "Which identity should I use for the commit?",
  requestedSchema: {
    type: "object",
    properties: {
      question_0: {
        type: "string",
        title: "Git identity",
        oneOf: [
          { const: "Khang Phan + noreply", title: "Khang Phan + noreply", description: "Private email" },
          { const: "Relay System", title: "Relay System" }
        ]
      },
      question_0_custom: { type: "string", title: "Other" }
    }
  }
};

describe("AskUserQuestion elicitation bridge", () => {
  it("parses the adapter's form into a question with options and a custom answer", () => {
    const parsed = parseFormElicitation(ASK_USER_QUESTION_ELICITATION);
    expect(parsed?.questions).toEqual([
      {
        fieldKey: "question_0",
        customKey: "question_0_custom",
        prompt: "Which identity should I use for the commit?",
        options: [
          { id: "Khang Phan + noreply", label: "Khang Phan + noreply", description: "Private email" },
          { id: "Relay System", label: "Relay System" }
        ],
        multiSelect: false
      }
    ]);
    expect(parseFormElicitation({ mode: "url", url: "https://x" })).toBeNull();
  });

  it("answers with the option label and routes free text to the custom field", () => {
    const { questions } = parseFormElicitation(ASK_USER_QUESTION_ELICITATION)!;
    expect(buildElicitationResult(questions, [{ selectedOptionIds: ["Relay System"] }])).toEqual({
      action: "accept",
      content: { question_0: "Relay System" }
    });
    expect(buildElicitationResult(questions, [{ text: "Use my work email" }])).toEqual({
      action: "accept",
      content: { question_0_custom: "Use my work email" }
    });
  });

  it("handles multi-select questions", () => {
    const parsed = parseFormElicitation({
      message: "Pick",
      requestedSchema: {
        properties: {
          question_0: {
            type: "array",
            description: "Which pages?",
            items: { anyOf: [{ const: "Home" }, { const: "About" }, { const: "Blog" }] }
          }
        }
      }
    })!;
    expect(parsed.questions[0]).toMatchObject({ multiSelect: true, prompt: "Which pages?" });
    expect(buildElicitationResult(parsed.questions, [{ selectedOptionIds: ["Home", "Blog"] }]).content).toEqual({
      question_0: ["Home", "Blog"]
    });
  });

  it("asks the user through the relay question flow during a live turn", async () => {
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-elicit-"));
    tempDirs.push(repoDir);
    const script = [
      "const readline = require('node:readline');",
      "const rl = readline.createInterface({ input: process.stdin });",
      "let promptId = null; let initCaps = null; let newParams = null;",
      "const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');",
      "rl.on('line', (line) => {",
      "  const msg = JSON.parse(line);",
      "  if (msg.method === 'initialize') { initCaps = msg.params.clientCapabilities; send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }); }",
      "  else if (msg.method === 'session/new') { newParams = msg.params; send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-e' } }); }",
      `  else if (msg.method === 'session/prompt') { promptId = msg.id; send({ jsonrpc: '2.0', id: 'el-1', method: 'elicitation/create', params: ${JSON.stringify(ASK_USER_QUESTION_ELICITATION)} }); }`,
      "  else if (msg.id === 'el-1') {",
      "    const text = JSON.stringify({ caps: initCaps, dirs: newParams.additionalDirectories, answer: msg.result });",
      "    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-e', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });",
      "    send({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn' } });",
      "  }",
      "});"
    ].join("\n");
    const runtime = new StdioAcpRuntime({
      timeoutMs: 5_000,
      buildProcessSpec: () => ({
        command: process.execPath,
        args: ["-e", script],
        sessionNewExtras: { additionalDirectories: ["/workspace/context/docs"] }
      })
    });
    const asked: string[] = [];
    const result = await runtime.runTurn({
      sessionId: "s",
      repoName: "demo",
      repoPath: repoDir,
      prompt: "commit",
      onDelta() {},
      async onQuestionRequest(params) {
        asked.push(String(params?.prompt));
        return { selectedOptionIds: ["Khang Phan + noreply"] };
      }
    });
    const echoed = JSON.parse(result.fullText) as {
      caps: unknown;
      dirs: string[];
      answer: { action: string; content: Record<string, unknown> };
    };
    expect(asked).toEqual(["Which identity should I use for the commit?"]);
    expect(echoed.caps).toEqual({ elicitation: { form: true } });
    expect(echoed.dirs).toEqual(["/workspace/context/docs"]);
    expect(echoed.answer).toEqual({ action: "accept", content: { question_0: "Khang Phan + noreply" } });
  });
});
