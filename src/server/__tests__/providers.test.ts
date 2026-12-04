import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createRelayApp } from "../app.js";
import { loadServerConfig } from "../config.js";
import { createDatabase } from "../db.js";
import {
  createAgyProviderAdapter,
  createDefaultProviderRegistry,
  ProviderRegistry,
  ProviderRegistryError,
  type AgentProviderAdapter
} from "../providers/index.js";
import { buildDockerSandboxArgs } from "../sandboxLauncher.js";

const AUTH_HEADERS = {
  "Tailscale-User-Login": "owner@example.com"
};

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createFakeDockerBinary(dir: string, argsLogPath: string): string {
  const fakeAcpPath = path.resolve(process.cwd(), "scripts/fake-acp-agent.mjs");
  const scriptPath = path.join(dir, "fake-docker");
  const lines = [
    `#!${process.execPath}`,
    `import fs from "node:fs";`,
    `import { spawn } from "node:child_process";`,
    `const args = process.argv.slice(2);`,
    `fs.writeFileSync(${JSON.stringify(argsLogPath)}, JSON.stringify(args));`,
    `const child = spawn(${JSON.stringify(process.execPath)}, [${JSON.stringify(fakeAcpPath)}], { stdio: ["pipe", "pipe", "pipe"] });`,
    `process.stdin.pipe(child.stdin);`,
    `child.stdout.pipe(process.stdout);`,
    `child.stderr.pipe(process.stderr);`,
    `child.on("close", (code) => process.exit(code ?? 0));`
  ];
  fs.writeFileSync(scriptPath, lines.join("\n"), { mode: 0o755 });
  return scriptPath;
}

async function waitForEventType(
  app: ReturnType<typeof createRelayApp>,
  sessionId: string,
  targetType: string
): Promise<Array<{ id: number; type: string; payload: Record<string, unknown> }>> {
  const controller = new AbortController();
  const res = await app.request(`/api/sessions/${sessionId}/events`, {
    headers: AUTH_HEADERS,
    signal: controller.signal
  });
  expect(res.status).toBe(200);
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const events: Array<{ id: number; type: string; payload: Record<string, unknown> }> = [];

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      let idx = buffer.indexOf("\n\n");
      while (idx !== -1) {
        const block = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        const dataLine = block
          .split(/\r?\n/)
          .find((line) => line.startsWith("data: "));
        if (dataLine) {
          const parsed = JSON.parse(dataLine.slice(6)) as {
            id: number;
            type: string;
            payload: Record<string, unknown>;
          };
          events.push(parsed);
          if (parsed.type === targetType) {
            controller.abort();
            return events;
          }
        }
        idx = buffer.indexOf("\n\n");
      }
    }
  } finally {
    controller.abort();
    await reader.cancel().catch(() => {});
  }
  return events;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Modular AgentProviderAdapter & ProviderRegistry", () => {
  it("registers default agy provider, enforces valid unique IDs, and extracts tier metadata", () => {
    const registry = createDefaultProviderRegistry({
      defaultImage: "system-relay-sandbox:test",
      defaultOAuthVolume: "oauth-vol"
    });

    expect(registry.getDefaultId()).toBe("agy");
    expect(registry.list()).toEqual([
      {
        id: "agy",
        displayName: "Antigravity CLI (agy)",
        transport: "acp",
        isDefault: true,
        supportsSettings: true,
        supportsSlashCommands: true,
        supportsQuota: true
      },
      {
        id: "claude",
        displayName: "Claude Code",
        transport: "acp",
        isDefault: false,
        supportsSettings: false,
        supportsSlashCommands: true,
        supportsQuota: true
      }
    ]);

    const agy = registry.require("agy");
    const spec = agy.buildLaunchSpec({
      oauthVolume: "custom-oauth",
      workdir: "/workspace/repos/app",
      addDirs: ["/workspace/context/docs"]
    });
    expect(spec.command).toEqual([
      "agy",
      "acp",
      "--stdio",
      "--disable-telemetry",
      "--add-dir",
      "/workspace/context/docs"
    ]);
    expect(spec.volumeMounts).toEqual(["custom-oauth:/home/relay-agent/.gemini:rw"]);
    expect(spec.env).toEqual({ AGY_CLI_DISABLE_AUTO_UPDATE: "true" });

    expect(
      agy.extractProviderMeta(
        { agentInfo: { name: "Antigravity ACP Server", version: "1.5.16" } },
        {
          sessionId: "s1",
          _meta: {
            antigravity: {
              tier: {
                id: "g1-pro-tier",
                name: "Google AI Pro",
                upgradeUri: "https://antigravity.google/g1-upgrade"
              }
            }
          }
        }
      )
    ).toEqual({
      tier: {
        id: "g1-pro-tier",
        name: "Google AI Pro",
        upgradeUri: "https://antigravity.google/g1-upgrade"
      }
    });
    expect(agy.extractProviderMeta({}, { sessionId: "s1" })).toBeNull();

    expect(() => registry.register(createAgyProviderAdapter())).toThrow(ProviderRegistryError);
    expect(() => registry.require("missing")).toThrow(ProviderRegistryError);

    const customReg = new ProviderRegistry();
    expect(() =>
      customReg.register({
        id: "Bad Provider!",
        displayName: "Bad",
        transport: "acp",
        supportsSettings: false,
        supportsSlashCommands: false,
        allowedEgressHosts: [],
        buildLaunchSpec: () => ({ command: ["bad"], volumeMounts: [] }),
        extractProviderMeta: () => null
      })
    ).toThrow(ProviderRegistryError);
  });

  it("supports a pluggable custom provider through sandboxLauncher, WarmAcpSessionPool, and Relay API", async () => {
    const dir = makeTempDir("relay-custom-provider-");
    const reposRoot = path.join(dir, "repos");
    const alphaRepo = path.join(reposRoot, "alpha");
    const contextRoot = path.join(dir, "context");
    const uploadedDocsRoot = path.join(dir, "uploaded_documents");
    const skillsRoot = path.join(dir, "skills");
    fs.mkdirSync(path.join(alphaRepo, ".git"), { recursive: true });
    fs.mkdirSync(contextRoot, { recursive: true });
    fs.mkdirSync(uploadedDocsRoot, { recursive: true });
    fs.mkdirSync(skillsRoot, { recursive: true });

    const argsLogPath = path.join(dir, "docker-args.json");
    const fakeDocker = createFakeDockerBinary(dir, argsLogPath);

    const mockAdapter: AgentProviderAdapter = {
      id: "mock-cli",
      displayName: "Mock CLI",
      transport: "acp",
      supportsSettings: false,
      supportsSlashCommands: true,
      allowedEgressHosts: ["api.mock.example"],
      buildLaunchSpec: (ctx) => ({
        image: "mock-cli-sandbox:v2",
        command: [
          "mock-acp",
          "--json",
          ...ctx.addDirs.flatMap((addDir) => ["--add-dir", addDir])
        ],
        volumeMounts: ["mock-auth-vol:/home/relay-agent/.mock:rw"],
        env: { MOCK_MODE: "1" },
        skillsContainerDir: "/home/relay-agent/.mock/skills"
      }),
      extractProviderMeta: () => null
    };

    const directArgs = buildDockerSandboxArgs(
      {
        provider: mockAdapter,
        reposRoot,
        contextRoot,
        uploadedDocsRoot,
        skillsRoot
      },
      {
        repoName: "alpha",
        attachedResources: [{ zone: "context", path: "docs", kind: "directory" }]
      }
    );
    expect(directArgs).toContain("MOCK_MODE=1");
    expect(directArgs).toContain("mock-auth-vol:/home/relay-agent/.mock:rw");
    expect(directArgs).toContain(`${path.resolve(skillsRoot)}:/home/relay-agent/.mock/skills:ro`);
    expect(directArgs.slice(-5)).toEqual([
      "mock-cli-sandbox:v2",
      "mock-acp",
      "--json",
      "--add-dir",
      "/workspace/context/docs"
    ]);
    expect(directArgs).not.toContain("agy");

    const registry = createDefaultProviderRegistry();
    registry.register(mockAdapter);

    const config = loadServerConfig({
      DEV_AUTH_BYPASS: "false",
      ALLOWED_TAILSCALE_USER: "owner@example.com",
      REPOS_ROOT: reposRoot,
      CONTEXT_ROOT: contextRoot,
      UPLOADED_DOCS_ROOT: uploadedDocsRoot,
      SANDBOX_SKILLS_ROOT: skillsRoot,
      RUNTIME_MODE: "docker-acp",
      DOCKER_BIN: fakeDocker,
      SANDBOX_WARM_IDLE_MS: "60000"
    });
    const db = createDatabase(":memory:");
    // Repo image/services docker calls would land in the same args log; this test is about the provider.
    const app = createRelayApp({ config, db, providerRegistry: registry, repoImageDocker: null, repoServicesDocker: null });

    try {
      const providersRes = await app.request("/api/providers", { headers: AUTH_HEADERS });
      expect(providersRes.status).toBe(200);
      const providersBody = (await providersRes.json()) as {
        defaultProviderId: string;
        providers: Array<{ id: string; isDefault: boolean }>;
      };
      expect(providersBody.defaultProviderId).toBe("agy");
      expect(providersBody.providers.map((item) => item.id)).toEqual(["agy", "claude", "mock-cli"]);

      const invalidCreateRes = await app.request("/api/sessions", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ repoName: "alpha", providerId: "unknown-cli" })
      });
      expect(invalidCreateRes.status).toBe(400);

      const defaultCreateRes = await app.request("/api/sessions", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ repoName: "alpha" })
      });
      expect(defaultCreateRes.status).toBe(201);
      const defaultPayload = (await defaultCreateRes.json()) as {
        session: { providerId: string; acpConfig: Record<string, string> };
      };
      expect(defaultPayload.session.providerId).toBe("agy");
      expect(defaultPayload.session.acpConfig).toEqual({});

      const customCreateRes = await app.request("/api/sessions", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ repoName: "alpha", providerId: "mock-cli" })
      });
      expect(customCreateRes.status).toBe(201);
      const { session } = (await customCreateRes.json()) as {
        session: { id: string; providerId: string };
      };
      expect(session.providerId).toBe("mock-cli");

      const ssePromise = waitForEventType(app, session.id, "turn_done");
      const msgRes = await app.request(`/api/sessions/${session.id}/messages`, {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "Hello custom provider" })
      });
      expect(msgRes.status).toBe(202);
      const events = await ssePromise;
      expect(events.at(-1)?.type).toBe("turn_done");

      const loggedArgs = JSON.parse(fs.readFileSync(argsLogPath, "utf8")) as string[];
      expect(loggedArgs).toContain("MOCK_MODE=1");
      expect(loggedArgs).toContain("mock-auth-vol:/home/relay-agent/.mock:rw");
      // Plan 34: the session outputs folder is granted to the agent after its own args.
      expect(loggedArgs.slice(-5)).toEqual([
        "mock-cli-sandbox:v2",
        "mock-acp",
        "--json",
        "--add-dir",
        "/workspace/outputs"
      ]);
    } finally {
      db.close();
    }
  });
});
