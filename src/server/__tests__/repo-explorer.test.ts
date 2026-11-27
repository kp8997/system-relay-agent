import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  ExplorerFileResponse,
  RepoTreeResponse,
  SaveRepoFileResponse
} from "../../shared/chat.js";
import type { AgentRuntime } from "../acpRuntime.js";
import { createRelayApp } from "../app.js";
import { loadSandboxConfig, type ServerConfig } from "../config.js";
import { createDatabase } from "../db.js";
import { MAX_EXPLORER_FILE_BYTES, inferLanguageFromPath } from "../repoExplorer.js";

const AUTH_HEADERS = {
  "Tailscale-User-Login": "owner@example.com"
};

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createTestConfig(
  reposRoot: string,
  contextRoot: string,
  uploadedDocsRoot: string
): ServerConfig {
  return {
    host: "127.0.0.1",
    port: 8787,
    dbPath: ":memory:",
    reposRoot,
    auth: {
      allowedTailscaleUser: "owner@example.com",
      isProduction: false,
      devAuthBypass: false,
      devAuthUser: "dev@local.tailnet"
    },
    runtimeMode: "fake-acp",
    sandbox: {
      ...loadSandboxConfig({}),
      contextRoot,
      uploadedDocsRoot
    }
  };
}

describe("Repo Explorer API (#38)", () => {
  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("lists lazy tree sorted dirs-first excluding .git/.env/node_modules/symlinks and reads bounded files", async () => {
    const reposRoot = makeTempDir("relay-exp-repos-");
    const contextRoot = makeTempDir("relay-exp-ctx-");
    const docsRoot = makeTempDir("relay-exp-docs-");
    const outsideSecret = path.join(makeTempDir("relay-exp-outside-"), "secret.txt");
    fs.writeFileSync(outsideSecret, "TOP_SECRET", "utf8");

    const repoDir = path.join(reposRoot, "demo-repo");
    fs.mkdirSync(path.join(repoDir, "src", "web"), { recursive: true });
    fs.mkdirSync(path.join(repoDir, "node_modules", "pkg"), { recursive: true });
    execFileSync("git", ["init"], { cwd: repoDir, stdio: "ignore" });
    fs.writeFileSync(path.join(repoDir, ".env"), "API_KEY=secret\n", "utf8");
    fs.writeFileSync(path.join(repoDir, "README.md"), "# Demo Repo\n", "utf8");
    fs.writeFileSync(path.join(repoDir, "src", "web", "app.ts"), "export const ok = true;\n", "utf8");
    fs.writeFileSync(path.join(repoDir, "node_modules", "pkg", "index.js"), "ignored", "utf8");
    fs.symlinkSync(outsideSecret, path.join(repoDir, "leak.txt"));

    // Create binary and >512 KiB files
    fs.writeFileSync(path.join(repoDir, "image.bin"), Buffer.from([0x89, 0x50, 0x4e, 0x00, 0x01]));
    fs.writeFileSync(
      path.join(repoDir, "huge.txt"),
      "a".repeat(MAX_EXPLORER_FILE_BYTES + 128),
      "utf8"
    );

    // Context file for read-only resource reader
    fs.writeFileSync(path.join(contextRoot, "brief.md"), "# Context Brief\nRead-only\n", "utf8");

    const db = createDatabase(":memory:");
    const app = createRelayApp({
      config: createTestConfig(reposRoot, contextRoot, docsRoot),
      db
    });

    const treeRes = await app.request("/api/repos/demo-repo/tree", { headers: AUTH_HEADERS });
    expect(treeRes.status).toBe(200);
    const tree = (await treeRes.json()) as RepoTreeResponse;
    expect(tree.entries.map((e) => `${e.kind}:${e.name}`)).toEqual([
      "directory:src",
      "file:huge.txt",
      "file:image.bin",
      "file:README.md"
    ]);

    const subTreeRes = await app.request("/api/repos/demo-repo/tree?path=src/web", {
      headers: AUTH_HEADERS
    });
    expect(subTreeRes.status).toBe(200);
    const subTree = (await subTreeRes.json()) as RepoTreeResponse;
    expect(subTree.entries.map((e) => e.path)).toEqual(["src/web/app.ts"]);

    // Reject .env and symlink escape
    const envRes = await app.request("/api/repos/demo-repo/file?path=.env", {
      headers: AUTH_HEADERS
    });
    expect(envRes.status).toBe(403);

    const symRes = await app.request("/api/repos/demo-repo/file?path=leak.txt", {
      headers: AUTH_HEADERS
    });
    expect(symRes.status).toBe(403);

    // Binary file detection
    const binRes = await app.request("/api/repos/demo-repo/file?path=image.bin", {
      headers: AUTH_HEADERS
    });
    expect(binRes.status).toBe(200);
    const binPayload = (await binRes.json()) as ExplorerFileResponse;
    expect(binPayload.isBinary).toBe(true);
    expect(binPayload.content).toBe("");

    // Truncation at 512 KiB
    const hugeRes = await app.request("/api/repos/demo-repo/file?path=huge.txt", {
      headers: AUTH_HEADERS
    });
    expect(hugeRes.status).toBe(200);
    const hugePayload = (await hugeRes.json()) as ExplorerFileResponse;
    expect(hugePayload.truncated).toBe(true);
    expect(Buffer.byteLength(hugePayload.content, "utf8")).toBe(MAX_EXPLORER_FILE_BYTES);

    // Context resource read-only endpoint
    const ctxRes = await app.request("/api/resources/file?zone=context&path=brief.md", {
      headers: AUTH_HEADERS
    });
    expect(ctxRes.status).toBe(200);
    const ctxPayload = (await ctxRes.json()) as ExplorerFileResponse;
    expect(ctxPayload.zone).toBe("context");
    expect(ctxPayload.language).toBe("markdown");
    expect(ctxPayload.content).toContain("# Context Brief");

    // Save edited repo file cleanly via PUT /api/repos/:name/file
    const saveRes = await app.request("/api/repos/demo-repo/file", {
      method: "PUT",
      headers: {
        ...AUTH_HEADERS,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        path: "src/web/app.ts",
        content: "export const ok = false;\n"
      })
    });
    expect(saveRes.status).toBe(200);
    const saveBody = (await saveRes.json()) as SaveRepoFileResponse;
    expect(saveBody.path).toBe("src/web/app.ts");
    expect(fs.readFileSync(path.join(repoDir, "src", "web", "app.ts"), "utf8")).toBe(
      "export const ok = false;\n"
    );

    // Reject .env, hidden segments, symlink escape, and oversized payloads on PUT
    const saveEnvRes = await app.request("/api/repos/demo-repo/file", {
      method: "PUT",
      headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
      body: JSON.stringify({ path: ".env", content: "HACK=1" })
    });
    expect(saveEnvRes.status).toBe(403);

    const saveHiddenRes = await app.request("/api/repos/demo-repo/file", {
      method: "PUT",
      headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
      body: JSON.stringify({ path: ".hidden/config.json", content: "{}" })
    });
    expect(saveHiddenRes.status).toBe(403);

    const saveSymlinkRes = await app.request("/api/repos/demo-repo/file", {
      method: "PUT",
      headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
      body: JSON.stringify({ path: "leak.txt", content: "pwned" })
    });
    expect(saveSymlinkRes.status).toBe(403);

    const saveTooBigRes = await app.request("/api/repos/demo-repo/file", {
      method: "PUT",
      headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
      body: JSON.stringify({
        path: "src/web/app.ts",
        content: "x".repeat(MAX_EXPLORER_FILE_BYTES + 1)
      })
    });
    expect(saveTooBigRes.status).toBe(413);

    db.close();
  });

  it("blocks PUT /api/repos/:name/file with 409 Conflict while an agent turn is active on the repo", async () => {
    const reposRoot = makeTempDir("relay-exp-lock-repos-");
    const contextRoot = makeTempDir("relay-exp-lock-ctx-");
    const docsRoot = makeTempDir("relay-exp-lock-docs-");
    const repoDir = path.join(reposRoot, "busy-repo");
    fs.mkdirSync(repoDir, { recursive: true });
    execFileSync("git", ["init"], { cwd: repoDir, stdio: "ignore" });
    fs.writeFileSync(path.join(repoDir, "index.ts"), "export const x = 1;\n", "utf8");

    let releaseTurn!: () => void;
    const blockingRuntime: AgentRuntime = {
      async runTurn() {
        await new Promise<void>((resolve) => {
          releaseTurn = resolve;
        });
        return { fullText: "done" };
      },
      async close() {}
    };

    const db = createDatabase(":memory:");
    const app = createRelayApp({
      config: createTestConfig(reposRoot, contextRoot, docsRoot),
      db,
      runtime: blockingRuntime
    });

    const createRes = await app.request("/api/sessions", {
      method: "POST",
      headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
      body: JSON.stringify({ repoName: "busy-repo", mode: "execute" })
    });
    const { session } = (await createRes.json()) as { session: { id: string } };

    const msgRes = await app.request(`/api/sessions/${session.id}/messages`, {
      method: "POST",
      headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
      body: JSON.stringify({ content: "Work on repo" })
    });
    expect(msgRes.status).toBe(202);

    const conflictRes = await app.request("/api/repos/busy-repo/file", {
      method: "PUT",
      headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
      body: JSON.stringify({ path: "index.ts", content: "export const x = 2;\n" })
    });
    expect(conflictRes.status).toBe(409);

    releaseTurn();
    await new Promise((resolve) => setTimeout(resolve, 25));
    db.close();
  });

  it("infers CodeMirror languages for Ruby, YAML, SQL, Dockerfile, and Shell paths", () => {
    expect(inferLanguageFromPath("Gemfile")).toBe("ruby");
    expect(inferLanguageFromPath("Rakefile")).toBe("ruby");
    expect(inferLanguageFromPath("app/services/tasks/generate_onboarding_tasks.rb")).toBe("ruby");
    expect(inferLanguageFromPath("db/schema.sql")).toBe("sql");
    expect(inferLanguageFromPath("config/deploy.yml")).toBe("yaml");
    expect(inferLanguageFromPath("Dockerfile")).toBe("dockerfile");
    expect(inferLanguageFromPath("scripts/setup.sh")).toBe("shell");
  });
});
