import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import type { TerminalServerMessage } from "../../shared/chat.js";
import { startRelayServer } from "../app.js";
import { loadSandboxConfig, type ServerConfig } from "../config.js";
import { createDatabase } from "../db.js";
import {
  buildJailedTerminalDockerArgs,
  createRepoTerminalManager,
  type TerminalPtyProcess,
  type TerminalSpawner
} from "../repoTerminal.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createTestConfig(reposRoot: string): ServerConfig {
  return {
    host: "127.0.0.1",
    port: 0,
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
      contextRoot: makeTempDir("relay-term-ctx-"),
      uploadedDocsRoot: makeTempDir("relay-term-docs-")
    }
  };
}

class FakePtyProcess implements TerminalPtyProcess {
  readonly writes: string[] = [];
  readonly resizes: Array<{ cols: number; rows: number }> = [];
  killed = false;
  private dataListeners: Array<(data: string) => void> = [];
  private exitListeners: Array<(info: { exitCode: number; signal?: number }) => void> = [];

  onData(listener: (data: string) => void): void {
    this.dataListeners.push(listener);
  }
  onExit(listener: (info: { exitCode: number; signal?: number }) => void): void {
    this.exitListeners.push(listener);
  }
  write(data: string): void {
    this.writes.push(data);
    this.emitData(`echo:${data}`);
  }
  resize(cols: number, rows: number): void {
    this.resizes.push({ cols, rows });
  }
  kill(): void {
    this.killed = true;
  }
  emitData(data: string): void {
    for (const listener of this.dataListeners) {
      listener(data);
    }
  }
  emitExit(exitCode: number): void {
    for (const listener of this.exitListeners) {
      listener({ exitCode });
    }
  }
}

function openWs(
  url: string,
  headers: Record<string, string>
): Promise<{ ws: WebSocket; messages: TerminalServerMessage[] }> {
  return new Promise((resolve, reject) => {
    const messages: TerminalServerMessage[] = [];
    const ws = new WebSocket(url, { headers });
    ws.on("message", (raw) => {
      messages.push(JSON.parse(raw.toString("utf8")) as TerminalServerMessage);
    });
    ws.once("open", () => resolve({ ws, messages }));
    ws.once("unexpected-response", (_req, res) => {
      reject(new Error(`HTTP ${res.statusCode ?? 0}`));
    });
    ws.once("error", reject);
  });
}

describe("Jailed Single-Repo Docker Terminal (#41)", () => {
  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("constructs strictly jailed single-repo Docker args with --network=none and zero credentials", () => {
    const args = buildJailedTerminalDockerArgs({
      repoRealPath: "/srv/agent-workspace/repos/demo-repo",
      containerName: "relay-term-abc123",
      image: "system-relay-sandbox:latest",
      uid: 1001,
      gid: 1001
    });

    const joined = args.join(" ");
    expect(args).toContain("--network=none");
    expect(args).toContain("--read-only");
    expect(args).toContain("--cap-drop=ALL");
    expect(args).toContain("--security-opt=no-new-privileges:true");
    expect(args).toContain("--memory=512m");
    expect(args).toContain("--cpus=0.5");
    expect(args).toContain("--pids-limit=64");
    expect(joined).toContain("--tmpfs /tmp:rw,noexec,nosuid,size=128m");
    expect(joined).toContain("-v /srv/agent-workspace/repos/demo-repo:/workspace/repo:rw");
    expect(joined).toContain("-w /workspace/repo");

    // Must never mount sibling repos, OAuth volume, docker socket, or GitHub credentials.
    expect(joined).not.toContain("docker.sock");
    expect(joined).not.toContain("oauth");
    expect(joined).not.toContain("GITHUB_PAT");
    expect(joined).not.toContain("SANDBOX_GH_TOKEN");
    expect(args.filter((a) => a === "-v")).toHaveLength(1);
  });

  it("enforces auth/origin gates and bridges PTY input, output, resize, and ping via startRelayServer", async () => {
    const reposRoot = makeTempDir("relay-term-repos-");
    const repoDir = path.join(reposRoot, "alpha");
    fs.mkdirSync(repoDir, { recursive: true });
    execFileSync("git", ["init"], { cwd: repoDir, stdio: "ignore" });

    const spawnedPtys: FakePtyProcess[] = [];
    const spawner: TerminalSpawner = {
      spawn: vi.fn(() => {
        const proc = new FakePtyProcess();
        spawnedPtys.push(proc);
        return proc;
      })
    };

    const db = createDatabase(":memory:");
    const config = createTestConfig(reposRoot);
    const running = await startRelayServer({
      config,
      db,
      terminalSpawner: spawner
    });

    try {
      const wsUrl = `ws://127.0.0.1:${running.port}/api/repos/alpha/terminal/ws`;

      // Missing Tailscale header -> 401
      await expect(openWs(wsUrl, {})).rejects.toThrow("HTTP 401");

      // Wrong Tailscale user -> 403
      await expect(
        openWs(wsUrl, { "Tailscale-User-Login": "intruder@example.com" })
      ).rejects.toThrow("HTTP 403");

      // Cross-origin -> 403
      await expect(
        openWs(wsUrl, {
          "Tailscale-User-Login": "owner@example.com",
          Origin: "https://evil.example.com"
        })
      ).rejects.toThrow("HTTP 403");

      // Unknown repo -> 404
      await expect(
        openWs(`ws://127.0.0.1:${running.port}/api/repos/missing/terminal/ws`, {
          "Tailscale-User-Login": "owner@example.com"
        })
      ).rejects.toThrow("HTTP 404");

      // Authorized connection
      const { ws, messages } = await openWs(wsUrl, {
        "Tailscale-User-Login": "owner@example.com",
        Origin: `http://127.0.0.1:${running.port}`
      });

      await vi.waitFor(() => {
        expect(messages.some((m) => m.type === "ready")).toBe(true);
      });
      expect(spawnedPtys).toHaveLength(1);
      const pty = spawnedPtys[0]!;

      ws.send(JSON.stringify({ type: "input", data: "git status\n" }));
      ws.send(JSON.stringify({ type: "resize", cols: 120, rows: 32 }));
      ws.send(JSON.stringify({ type: "ping" }));

      await vi.waitFor(() => {
        expect(pty.writes).toContain("git status\n");
        expect(pty.resizes).toContainEqual({ cols: 120, rows: 32 });
        expect(messages.some((m) => m.type === "output" && m.data === "echo:git status\n")).toBe(
          true
        );
        expect(messages.some((m) => m.type === "pong")).toBe(true);
      });

      ws.close();
      await vi.waitFor(() => {
        expect(pty.killed).toBe(true);
      });
    } finally {
      await running.close();
    }
  });

  it("enforces per-repo/global caps and idle timeout reaping with container cleanup", async () => {
    const reposRoot = makeTempDir("relay-term-cap-repos-");
    for (const name of ["r1", "r2", "r3"]) {
      const dir = path.join(reposRoot, name);
      fs.mkdirSync(dir, { recursive: true });
      execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
    }

    const cleanedContainers: string[] = [];
    const ptys: FakePtyProcess[] = [];
    const manager = createRepoTerminalManager({
      config: createTestConfig(reposRoot),
      spawner: {
        spawn() {
          const proc = new FakePtyProcess();
          ptys.push(proc);
          return proc;
        }
      },
      containerCleaner: async (containerName) => {
        cleanedContainers.push(containerName);
      },
      maxActiveTerminals: 2,
      idleTimeoutMs: 120
    });

    const server = http.createServer((_req, res) => {
      res.statusCode = 404;
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    manager.attachToServer(server);

    try {
      const headers = { "Tailscale-User-Login": "owner@example.com" };
      const c1 = await openWs(`ws://127.0.0.1:${port}/api/repos/r1/terminal/ws`, headers);
      await vi.waitFor(() => expect(c1.messages.some((m) => m.type === "ready")).toBe(true));

      // Duplicate per-repo terminal -> 409
      await expect(
        openWs(`ws://127.0.0.1:${port}/api/repos/r1/terminal/ws`, headers)
      ).rejects.toThrow("HTTP 409");

      const c2 = await openWs(`ws://127.0.0.1:${port}/api/repos/r2/terminal/ws`, headers);
      await vi.waitFor(() => expect(c2.messages.some((m) => m.type === "ready")).toBe(true));
      expect(manager.getActiveCount()).toBe(2);

      // Global maxActiveTerminals = 2 -> 429
      await expect(
        openWs(`ws://127.0.0.1:${port}/api/repos/r3/terminal/ws`, headers)
      ).rejects.toThrow("HTTP 429");

      // Idle timeout reaps active sessions and cleans containers
      await vi.waitFor(
        () => {
          expect(manager.getActiveCount()).toBe(0);
          expect(cleanedContainers).toHaveLength(2);
        },
        { timeout: 1500 }
      );
      expect(ptys.every((p) => p.killed)).toBe(true);
    } finally {
      await manager.closeAll();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
