import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { promisify } from "node:util";
import type { ServerType } from "@hono/node-server";
import { WebSocket, WebSocketServer } from "ws";
import type { TerminalClientMessage, TerminalServerMessage } from "../shared/chat.js";
import { authorizeTailscaleHeader } from "./auth.js";
import type { ServerConfig } from "./config.js";
import { RepoPathError, resolveRepoPath } from "./repos.js";
import {
  assertNonEmptyOption,
  assertPositiveInt,
  assertValidCpus,
  assertValidMemoryLimit,
  DEFAULT_DOCKER_BIN,
  DEFAULT_SANDBOX_GID,
  DEFAULT_SANDBOX_IMAGE,
  DEFAULT_SANDBOX_UID
} from "./sandboxLauncher.js";

const execFileAsync = promisify(execFile);

export const MAX_ACTIVE_TERMINALS = 2;
export const DEFAULT_TERMINAL_IDLE_MS = 10 * 60 * 1000;
export const DEFAULT_TERMINAL_MEMORY = "512m";
export const DEFAULT_TERMINAL_CPUS = "0.5";
export const DEFAULT_TERMINAL_PIDS_LIMIT = 64;
export const TERMINAL_CONTAINER_WORKDIR = "/workspace/repo";

export interface JailedTerminalDockerArgsInput {
  repoRealPath: string;
  containerName: string;
  image?: string;
  uid?: number;
  gid?: number;
  memoryLimit?: string;
  cpus?: string;
  pidsLimit?: number;
}

/**
 * Builds strict single-repo Docker jail arguments (`--network=none`, `--read-only`,
 * `--cap-drop=ALL`, zero credentials/OAuth/sibling mounts) for interactive terminals.
 */
export function buildJailedTerminalDockerArgs(input: JailedTerminalDockerArgsInput): string[] {
  const repoRealPath = assertNonEmptyOption(input.repoRealPath, "repoRealPath");
  if (!pathIsAbsolute(repoRealPath)) {
    throw new Error(`Terminal repoRealPath must be absolute, got "${repoRealPath}"`);
  }

  const containerName = assertNonEmptyOption(input.containerName, "containerName");
  if (!/^relay-term-[a-z0-9-]+$/.test(containerName)) {
    throw new Error(`Invalid terminal container name "${containerName}"`);
  }

  const image = assertNonEmptyOption(input.image ?? DEFAULT_SANDBOX_IMAGE, "image");
  if (image.startsWith("-")) {
    throw new Error(`Invalid terminal image option "${image}"`);
  }

  const uid = assertPositiveInt(input.uid ?? DEFAULT_SANDBOX_UID, "uid");
  const gid = assertPositiveInt(input.gid ?? DEFAULT_SANDBOX_GID, "gid");
  const memoryLimit = assertValidMemoryLimit(input.memoryLimit ?? DEFAULT_TERMINAL_MEMORY);
  const cpus = assertValidCpus(input.cpus ?? DEFAULT_TERMINAL_CPUS);
  const pidsLimit = assertPositiveInt(
    input.pidsLimit ?? DEFAULT_TERMINAL_PIDS_LIMIT,
    "pidsLimit"
  );

  return [
    "run",
    "--rm",
    "-it",
    "--name",
    containerName,
    "--user",
    `${uid}:${gid}`,
    "--read-only",
    "--tmpfs",
    "/tmp:rw,noexec,nosuid,size=128m",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges:true",
    "--network=none",
    `--memory=${memoryLimit}`,
    `--cpus=${cpus}`,
    `--pids-limit=${pidsLimit}`,
    "-e",
    "HOME=/tmp",
    "-e",
    "TERM=xterm-256color",
    "-v",
    `${repoRealPath}:${TERMINAL_CONTAINER_WORKDIR}:rw`,
    "-w",
    TERMINAL_CONTAINER_WORKDIR,
    image,
    "/bin/bash",
    "-i"
  ];
}

function pathIsAbsolute(p: string): boolean {
  return p.startsWith("/") || /^[A-Za-z]:[\\/]/.test(p);
}

export interface TerminalPtyProcess {
  onData(listener: (data: string) => void): void;
  onExit(listener: (info: { exitCode: number; signal?: number }) => void): void;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
}

export interface TerminalSpawner {
  spawn(
    file: string,
    args: string[],
    options: { cols: number; rows: number }
  ): TerminalPtyProcess | Promise<TerminalPtyProcess>;
}

export type ContainerCleaner = (containerName: string) => Promise<void>;

export function createNodePtySpawner(): TerminalSpawner {
  return {
    async spawn(file, args, options) {
      const ptyModule = await import("node-pty");
      const proc = ptyModule.spawn(file, args, {
        name: "xterm-256color",
        cols: options.cols,
        rows: options.rows,
        env: {
          PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
          TERM: "xterm-256color"
        }
      });
      return {
        onData(listener) {
          proc.onData(listener);
        },
        onExit(listener) {
          proc.onExit(({ exitCode, signal }) => listener({ exitCode, signal }));
        },
        write(data) {
          proc.write(data);
        },
        resize(cols, rows) {
          proc.resize(cols, rows);
        },
        kill(signal) {
          proc.kill(signal);
        }
      };
    }
  };
}

export function createDockerContainerCleaner(dockerBin = DEFAULT_DOCKER_BIN): ContainerCleaner {
  return async (containerName: string) => {
    if (!/^relay-term-[a-z0-9-]+$/.test(containerName)) {
      return;
    }
    try {
      await execFileAsync(dockerBin, ["rm", "-f", containerName], { timeout: 5_000 });
    } catch {
      // Container may already have exited cleanly with --rm.
    }
  };
}

function rejectUpgrade(socket: Duplex, status: number, reason: string, message: string): void {
  const payload = JSON.stringify({ error: reason, message });
  socket.write(
    `HTTP/1.1 ${status} ${reason}\r\n` +
      "Content-Type: application/json\r\n" +
      `Content-Length: ${Buffer.byteLength(payload)}\r\n` +
      "Connection: close\r\n\r\n" +
      payload
  );
  socket.destroy();
}

function sendServerMessage(ws: WebSocket, msg: TerminalServerMessage): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(msg));
  }
}

function clampCols(cols: number): number {
  return Math.max(20, Math.min(300, Math.floor(cols)));
}

function clampRows(rows: number): number {
  return Math.max(5, Math.min(120, Math.floor(rows)));
}

export interface RepoTerminalManagerOptions {
  config: ServerConfig;
  spawner?: TerminalSpawner;
  containerCleaner?: ContainerCleaner;
  maxActiveTerminals?: number;
  idleTimeoutMs?: number;
}

export interface RepoTerminalManager {
  attachToServer(server: ServerType): void;
  closeAll(): Promise<void>;
  getActiveCount(): number;
}

interface ActiveTerminalSession {
  id: string;
  repoName: string;
  containerName: string;
  ws: WebSocket;
  cleanup(): Promise<void>;
}

interface UpgradeCapableServer {
  on(
    event: "upgrade",
    listener: (req: IncomingMessage, socket: Duplex, head: Buffer) => void
  ): void;
  off?(
    event: "upgrade",
    listener: (req: IncomingMessage, socket: Duplex, head: Buffer) => void
  ): void;
}

const TERMINAL_WS_PATH_RE = /^\/api\/repos\/([^/]+)\/terminal\/ws$/;

/**
 * Coordinates WebSocket upgrades to single-repo jailed Docker terminals,
 * enforcing Tailscale auth, same-origin checks, global/per-repo caps, and idle reaping.
 */
export function createRepoTerminalManager(
  options: RepoTerminalManagerOptions
): RepoTerminalManager {
  const { config } = options;
  const dockerBin = config.sandbox?.dockerBin ?? DEFAULT_DOCKER_BIN;
  const spawner = options.spawner ?? createNodePtySpawner();
  const containerCleaner = options.containerCleaner ?? createDockerContainerCleaner(dockerBin);
  const maxActiveTerminals = options.maxActiveTerminals ?? MAX_ACTIVE_TERMINALS;
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_TERMINAL_IDLE_MS;

  const wss = new WebSocketServer({ noServer: true });
  const activeSessions = new Map<string, ActiveTerminalSession>();
  const activeByRepo = new Map<string, string>();

  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    let pathname = "";
    try {
      const parsed = new URL(req.url ?? "/", `http://${req.headers.host || "127.0.0.1"}`);
      pathname = parsed.pathname;
    } catch {
      rejectUpgrade(socket, 400, "bad_request", "Malformed upgrade URL");
      return;
    }

    const match = TERMINAL_WS_PATH_RE.exec(pathname);
    if (!match?.[1]) {
      return;
    }

    const rawHeader = req.headers["tailscale-user-login"];
    const headerLogin = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
    const authResult = authorizeTailscaleHeader(headerLogin, config.auth);
    if (!authResult.ok) {
      rejectUpgrade(socket, authResult.status, authResult.error, authResult.message);
      return;
    }

    const rawOrigin = req.headers.origin;
    if (rawOrigin !== undefined) {
      let validOrigin = false;
      try {
        const originUrl = new URL(rawOrigin);
        validOrigin = Boolean(req.headers.host) && originUrl.host === req.headers.host;
      } catch {
        validOrigin = false;
      }
      if (!validOrigin) {
        rejectUpgrade(socket, 403, "forbidden", "Cross-origin terminal WebSocket rejected");
        return;
      }
    }

    let repoName: string;
    try {
      repoName = decodeURIComponent(match[1]);
    } catch {
      rejectUpgrade(socket, 400, "bad_request", "Invalid repository name encoding");
      return;
    }

    let repoRealPath: string;
    try {
      const resolved = resolveRepoPath(config.reposRoot, repoName);
      repoRealPath = fs.realpathSync(resolved);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Invalid repository";
      const status =
        error instanceof RepoPathError && message.toLowerCase().includes("not found") ? 404 : 400;
      rejectUpgrade(
        socket,
        status,
        status === 404 ? "not_found" : "bad_request",
        message
      );
      return;
    }

    if (activeByRepo.has(repoName)) {
      rejectUpgrade(
        socket,
        409,
        "conflict",
        `A terminal session is already active for "${repoName}"`
      );
      return;
    }

    if (activeSessions.size >= maxActiveTerminals) {
      rejectUpgrade(
        socket,
        429,
        "too_many_requests",
        `Maximum concurrent terminal limit (${maxActiveTerminals}) reached`
      );
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      const sessionId = randomUUID().slice(0, 12);
      const containerName = `relay-term-${sessionId}`;

      let ptyProcess: TerminalPtyProcess | null = null;
      let cleanedUp = false;
      let idleTimer: NodeJS.Timeout | undefined;
      let cleanupPromise: Promise<void> | null = null;

      const cleanup = (): Promise<void> => {
        if (cleanupPromise) {
          return cleanupPromise;
        }
        cleanupPromise = (async () => {
          cleanedUp = true;
          if (idleTimer) {
            clearTimeout(idleTimer);
            idleTimer = undefined;
          }
          activeSessions.delete(sessionId);
          if (activeByRepo.get(repoName) === sessionId) {
            activeByRepo.delete(repoName);
          }
          try {
            ptyProcess?.kill();
          } catch {
            // ignore PTY teardown error
          }
          if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
            try {
              ws.close();
            } catch {
              // ignore WS close error
            }
          }
          await containerCleaner(containerName);
        })();
        return cleanupPromise;
      };

      const resetIdleTimer = () => {
        if (idleTimer) {
          clearTimeout(idleTimer);
        }
        idleTimer = setTimeout(() => {
          sendServerMessage(ws, {
            type: "error",
            message: "Terminal closed due to inactivity"
          });
          void cleanup();
        }, idleTimeoutMs);
        idleTimer.unref?.();
      };

      const sessionEntry: ActiveTerminalSession = {
        id: sessionId,
        repoName,
        containerName,
        ws,
        cleanup
      };
      activeSessions.set(sessionId, sessionEntry);
      activeByRepo.set(repoName, sessionId);
      resetIdleTimer();

      ws.on("close", () => {
        void cleanup();
      });
      ws.on("error", () => {
        void cleanup();
      });

      ws.on("message", (rawData) => {
        resetIdleTimer();
        let parsed: TerminalClientMessage | null = null;
        try {
          const text = typeof rawData === "string" ? rawData : rawData.toString("utf8");
          parsed = JSON.parse(text) as TerminalClientMessage;
        } catch {
          sendServerMessage(ws, { type: "error", message: "Invalid terminal control JSON" });
          return;
        }
        if (!parsed || typeof parsed !== "object") {
          return;
        }
        if (parsed.type === "ping") {
          sendServerMessage(ws, { type: "pong" });
          return;
        }
        if (!ptyProcess) {
          return;
        }
        if (parsed.type === "input" && typeof parsed.data === "string") {
          ptyProcess.write(parsed.data);
          return;
        }
        if (
          parsed.type === "resize" &&
          typeof parsed.cols === "number" &&
          typeof parsed.rows === "number" &&
          Number.isFinite(parsed.cols) &&
          Number.isFinite(parsed.rows)
        ) {
          ptyProcess.resize(clampCols(parsed.cols), clampRows(parsed.rows));
        }
      });

      void (async () => {
        try {
          const dockerArgs = buildJailedTerminalDockerArgs({
            repoRealPath,
            containerName,
            image: config.sandbox?.image ?? DEFAULT_SANDBOX_IMAGE,
            uid: config.sandbox?.uid ?? DEFAULT_SANDBOX_UID,
            gid: config.sandbox?.gid ?? DEFAULT_SANDBOX_GID
          });
          const spawned = await spawner.spawn(dockerBin, dockerArgs, { cols: 80, rows: 24 });
          if (cleanedUp || ws.readyState !== WebSocket.OPEN) {
            try {
              spawned.kill();
            } catch {
              // ignore
            }
            await containerCleaner(containerName);
            return;
          }

          ptyProcess = spawned;
          spawned.onData((data) => {
            resetIdleTimer();
            sendServerMessage(ws, { type: "output", data });
          });
          spawned.onExit(({ exitCode, signal }) => {
            sendServerMessage(ws, {
              type: "exit",
              exitCode,
              ...(signal !== undefined ? { signal } : {})
            });
            void cleanup();
          });

          sendServerMessage(ws, { type: "ready", repoName, containerName });
        } catch (error) {
          sendServerMessage(ws, {
            type: "error",
            message:
              error instanceof Error ? error.message : "Failed to start jailed terminal container"
          });
          await cleanup();
        }
      })();
    });
  };

  let attachedServer: UpgradeCapableServer | null = null;

  return {
    attachToServer(server: ServerType) {
      const target = server as unknown as UpgradeCapableServer;
      attachedServer = target;
      target.on("upgrade", onUpgrade);
    },
    async closeAll() {
      if (attachedServer?.off) {
        attachedServer.off("upgrade", onUpgrade);
      }
      attachedServer = null;
      const cleanups = [...activeSessions.values()].map((s) => s.cleanup());
      await Promise.all(cleanups);
      await new Promise<void>((resolve) => {
        wss.close(() => resolve());
      });
    },
    getActiveCount() {
      return activeSessions.size;
    }
  };
}
