import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentRuntime } from "../acpRuntime.js";
import { createRelayApp } from "../app.js";
import { loadSandboxConfig, type ServerConfig } from "../config.js";
import { createDatabase } from "../db.js";
import { countOtherActiveSessionsOnRepo, sharedCheckoutNote } from "../sharedCheckout.js";

describe("countOtherActiveSessionsOnRepo", () => {
  const turns = new Map([
    ["s1", { repoName: "relay" }],
    ["s2", { repoName: "relay" }],
    ["s3", { repoName: "landing" }],
    ["s4", { repoName: null }]
  ]);

  it("counts other sessions on the same repo, not this one", () => {
    expect(countOtherActiveSessionsOnRepo(turns, "s1", "relay")).toBe(1);
    expect(countOtherActiveSessionsOnRepo(turns, "s9", "relay")).toBe(2);
  });

  it("ignores other repos and repo-less sessions", () => {
    expect(countOtherActiveSessionsOnRepo(turns, "s3", "landing")).toBe(0);
    expect(countOtherActiveSessionsOnRepo(turns, "s4", null)).toBe(0);
  });
});

describe("sharedCheckoutNote", () => {
  it("is empty when the session has the checkout to itself", () => {
    expect(sharedCheckoutNote(0)).toBe("");
  });

  it("steers the agent into its own worktree when others share the checkout", () => {
    const one = sharedCheckoutNote(1);
    expect(one).toContain("1 other session is working in this repository");
    expect(one).toContain("git worktree add .worktrees/<name> -b <branch> origin/master");
    expect(one).toContain("`git switch`");
    expect(sharedCheckoutNote(3)).toContain("3 other sessions are working");
  });
});

describe("two sessions on one repo", () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  const makeTempDir = (prefix: string) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  };

  it("tells the second agent to use its own worktree while the first is still working", async () => {
    const reposRoot = makeTempDir("relay-shared-repos-");
    fs.mkdirSync(path.join(reposRoot, "demo-app"));
    fs.mkdirSync(path.join(reposRoot, "other-app"));
    execFileSync("git", ["init"], { cwd: path.join(reposRoot, "demo-app"), stdio: "ignore" });
    execFileSync("git", ["init"], { cwd: path.join(reposRoot, "other-app"), stdio: "ignore" });

    const prompts = new Map<string, string[]>();
    let releaseFirst!: () => void;
    const firstHeld = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const runtime: AgentRuntime = {
      async runTurn(input) {
        const list = prompts.get(input.sessionId) ?? [];
        list.push(input.prompt);
        prompts.set(input.sessionId, list);
        if (prompts.size === 1 && list.length === 1) {
          await firstHeld;
        }
        return { fullText: "ok" };
      },
      async close() {}
    };
    const config: ServerConfig = {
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
        contextRoot: makeTempDir("relay-shared-context-"),
        uploadedDocsRoot: makeTempDir("relay-shared-docs-")
      }
    };
    const app = createRelayApp({ config, db: createDatabase(":memory:"), runtime });
    const headers = { "Tailscale-User-Login": "owner@example.com", "Content-Type": "application/json" };
    const newSession = async (repoName: string) => {
      const res = await app.request("/api/sessions", {
        method: "POST",
        headers,
        body: JSON.stringify({ repoName, title: repoName })
      });
      expect(res.status).toBe(201);
      return ((await res.json()) as { session: { id: string } }).session.id;
    };
    const send = async (sessionId: string, content: string) => {
      const res = await app.request(`/api/sessions/${sessionId}/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({ content })
      });
      expect(res.status).toBe(202);
    };

    const first = await newSession("demo-app");
    const second = await newSession("demo-app");
    const elsewhere = await newSession("other-app");

    await send(first, "Fix the header");
    await vi.waitFor(() => expect(prompts.get(first)).toHaveLength(1));
    await send(second, "Fix the footer");
    await send(elsewhere, "Fix the docs");
    await vi.waitFor(() => {
      expect(prompts.get(second)).toHaveLength(1);
      expect(prompts.get(elsewhere)).toHaveLength(1);
    });
    releaseFirst();

    expect(prompts.get(first)![0]).not.toContain("Relay note");
    expect(prompts.get(second)![0]).toContain("1 other session is working in this repository");
    expect(prompts.get(second)![0]).toContain("Fix the footer");
    expect(prompts.get(elsewhere)![0]).not.toContain("Relay note");
  });
});
