import fs from "node:fs";
import http from "node:http";

/**
 * Plan 28 C: allowlisted, size-bounded Docker container log reader and stream demuxer.
 *
 * Only `system-relay-app`, `system-relay-proxy`, verification containers (`system-relay.verification=1`),
 * and backup helper containers (`system-relay.storage-helper=1`) may ever be read. Other containers
 * (including Tailscale and other sessions' agent sandboxes) are refused with 403.
 */

export const VERIFICATION_CONTAINER_LABEL = "system-relay.verification=1";
export const VERIFICATION_CONTAINER_LABEL_KEY = "system-relay.verification";
export const STORAGE_HELPER_LABEL_KEY = "system-relay.storage-helper";

export const DEFAULT_LOG_TAIL = 200;
export const MAX_LOG_TAIL = 1000;
export const MAX_LOG_BYTES = 128 * 1024;
const DOCKER_TIMEOUT_MS = 5_000;

export class DockerLogError extends Error {
  readonly status: 400 | 403 | 404 | 503;
  readonly code: string;

  constructor(status: 400 | 403 | 404 | 503, code: string, message: string) {
    super(message);
    this.name = "DockerLogError";
    this.status = status;
    this.code = code;
  }
}

export interface DockerContainerInfo {
  Id: string;
  Names?: string[];
  State?: string;
  Created?: number;
  Labels?: Record<string, string>;
}

export interface DockerLogReadInput {
  target?: string;
  tail?: number;
  since?: string;
}

export interface DockerLogReadResult {
  container: string;
  lines: string[];
  truncated: boolean;
}

export interface DockerLogReader {
  readLogs(input?: DockerLogReadInput): Promise<DockerLogReadResult>;
}

export interface DockerLogReaderDeps {
  listContainers(): Promise<DockerContainerInfo[]>;
  readContainerLogs(id: string, opts: { tail: number; since?: number }): Promise<Buffer>;
  now?: () => number;
}

/** Decodes Docker's 8-byte multiplexed log framing, or falls back to raw UTF-8 for TTY containers. */
export function demuxDockerLogStream(buffer: Buffer): string {
  if (buffer.length === 0) {
    return "";
  }
  const chunks: Buffer[] = [];
  let offset = 0;
  while (offset + 8 <= buffer.length) {
    const streamType = buffer[offset]!;
    const reservedOk =
      buffer[offset + 1] === 0 && buffer[offset + 2] === 0 && buffer[offset + 3] === 0;
    const size = buffer.readUInt32BE(offset + 4);
    if ((streamType === 0 || streamType === 1 || streamType === 2) && reservedOk && offset + 8 + size <= buffer.length) {
      chunks.push(buffer.subarray(offset + 8, offset + 8 + size));
      offset += 8 + size;
    } else {
      break;
    }
  }
  if (offset === buffer.length && chunks.length > 0) {
    return Buffer.concat(chunks).toString("utf8");
  }
  if (offset > 0 && chunks.length > 0) {
    return `${Buffer.concat(chunks).toString("utf8")}${buffer.subarray(offset).toString("utf8")}`;
  }
  return buffer.toString("utf8");
}

const DURATION_MULTIPLIERS: Record<string, number> = {
  s: 1,
  m: 60,
  h: 3600,
  d: 86_400
};

/** Parses relative durations (`15m`, `2h`), ISO timestamps, or unix seconds for Docker `since`. */
export function parseSinceToUnixSeconds(raw: string | undefined, nowMs = Date.now()): number | null {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return null;
  }
  const relMatch = /^(\d+)([smhd])$/i.exec(trimmed);
  if (relMatch) {
    const amount = Number.parseInt(relMatch[1]!, 10);
    const unit = relMatch[2]!.toLowerCase();
    const multiplier = DURATION_MULTIPLIERS[unit]!;
    return Math.max(0, Math.floor(nowMs / 1000) - amount * multiplier);
  }
  if (/^\d+$/.test(trimmed)) {
    const epoch = Number.parseInt(trimmed, 10);
    if (epoch > 0) {
      return epoch;
    }
    throw new DockerLogError(400, "bad_request", `Invalid since timestamp "${trimmed}"`);
  }
  if (!trimmed.includes("-") && !trimmed.includes("T")) {
    throw new DockerLogError(400, "bad_request", `Invalid since value "${trimmed}"`);
  }
  const parsedMs = Date.parse(trimmed);
  if (Number.isNaN(parsedMs)) {
    throw new DockerLogError(400, "bad_request", `Invalid since value "${trimmed}"`);
  }
  return Math.max(0, Math.floor(parsedMs / 1000));
}

function containerDisplayName(info: DockerContainerInfo): string {
  return (info.Names?.[0] ?? info.Id.slice(0, 12)).replace(/^\//, "");
}

function isAllowedContainer(info: DockerContainerInfo): boolean {
  const name = containerDisplayName(info);
  if (name === "system-relay-app" || name === "system-relay-proxy") {
    return true;
  }
  const labels = info.Labels ?? {};
  return (
    labels[VERIFICATION_CONTAINER_LABEL_KEY] === "1" ||
    labels[STORAGE_HELPER_LABEL_KEY] === "1"
  );
}

function sortNewestFirst(containers: DockerContainerInfo[]): DockerContainerInfo[] {
  return [...containers].sort((a, b) => {
    const aRunning = a.State === "running" ? 1 : 0;
    const bRunning = b.State === "running" ? 1 : 0;
    if (aRunning !== bRunning) {
      return bRunning - aRunning;
    }
    return (b.Created ?? 0) - (a.Created ?? 0);
  });
}

function resolveTargetContainer(containers: DockerContainerInfo[], rawTarget?: string): DockerContainerInfo {
  const target = rawTarget?.trim() || "app";
  if (target === "app" || target === "proxy") {
    const expectedName = target === "app" ? "system-relay-app" : "system-relay-proxy";
    const found = containers.find((c) => containerDisplayName(c) === expectedName);
    if (!found) {
      throw new DockerLogError(404, "not_found", `Container "${expectedName}" was not found`);
    }
    return found;
  }
  if (target === "verify") {
    const matches = sortNewestFirst(
      containers.filter((c) => c.Labels?.[VERIFICATION_CONTAINER_LABEL_KEY] === "1")
    );
    if (matches.length === 0) {
      throw new DockerLogError(404, "not_found", "No active or recent verification container found");
    }
    return matches[0]!;
  }
  if (target === "storage" || target === "backup") {
    const matches = sortNewestFirst(
      containers.filter((c) => c.Labels?.[STORAGE_HELPER_LABEL_KEY] === "1")
    );
    if (matches.length === 0) {
      throw new DockerLogError(404, "not_found", "No storage helper container found");
    }
    return matches[0]!;
  }
  const explicit = containers.find(
    (c) => containerDisplayName(c) === target || c.Id === target || (target.length >= 6 && c.Id.startsWith(target))
  );
  if (explicit && isAllowedContainer(explicit)) {
    return explicit;
  }
  if (!explicit && (target === "system-relay-app" || target === "system-relay-proxy")) {
    throw new DockerLogError(404, "not_found", `Container "${target}" was not found`);
  }
  throw new DockerLogError(403, "forbidden", `Container "${target}" is not allowlisted for log reads`);
}

export function createDockerLogReader(deps: DockerLogReaderDeps): DockerLogReader {
  const now = deps.now ?? Date.now;

  return {
    async readLogs(input: DockerLogReadInput = {}): Promise<DockerLogReadResult> {
      const since = parseSinceToUnixSeconds(input.since, now());
      const rawTail = input.tail ?? DEFAULT_LOG_TAIL;
      const tail = Number.isFinite(rawTail)
        ? Math.min(MAX_LOG_TAIL, Math.max(1, Math.trunc(rawTail)))
        : DEFAULT_LOG_TAIL;

      const containers = await deps.listContainers();
      const target = resolveTargetContainer(containers, input.target);
      const raw = await deps.readContainerLogs(target.Id, {
        tail,
        ...(since !== null ? { since } : {})
      });

      let text = demuxDockerLogStream(raw);
      let truncated = false;
      const byteLen = Buffer.byteLength(text, "utf8");
      if (byteLen > MAX_LOG_BYTES) {
        truncated = true;
        const utf8 = Buffer.from(text, "utf8");
        text = utf8.subarray(utf8.length - MAX_LOG_BYTES).toString("utf8");
        const firstNewline = text.indexOf("\n");
        if (firstNewline >= 0) {
          text = text.slice(firstNewline + 1);
        }
      }
      const lines = text ? text.split(/\r?\n/) : [];
      if (lines.at(-1) === "") {
        lines.pop();
      }
      return {
        container: containerDisplayName(target),
        lines,
        truncated
      };
    }
  };
}

function dockerSocketRequest(socketPath: string, apiPath: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const req = http.get(
      { socketPath, path: apiPath, headers: { Host: "docker" }, timeout: DOCKER_TIMEOUT_MS },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const buf = Buffer.concat(chunks);
          if ((res.statusCode ?? 500) >= 400) {
            reject(
              new DockerLogError(
                503,
                "docker_unavailable",
                `Docker API ${res.statusCode}: ${buf.toString("utf8").slice(0, 200)}`
              )
            );
            return;
          }
          resolve(buf);
        });
        res.on("error", reject);
      }
    );
    req.on("timeout", () => req.destroy(new DockerLogError(503, "docker_timeout", "Docker API timed out.")));
    req.on("error", (error) =>
      reject(new DockerLogError(503, "docker_unavailable", error.message))
    );
  });
}

/** Creates an allowlisted Docker log reader over the Docker socket, or null when absent. */
export function createDockerSocketLogReader(socketPath: string): DockerLogReader | null {
  if (!fs.existsSync(socketPath)) {
    return null;
  }
  return createDockerLogReader({
    async listContainers() {
      const buf = await dockerSocketRequest(socketPath, "/containers/json?all=1");
      const parsed = JSON.parse(buf.toString("utf8")) as unknown;
      return Array.isArray(parsed) ? (parsed as DockerContainerInfo[]) : [];
    },
    readContainerLogs(id, opts) {
      const params = new URLSearchParams({
        stdout: "1",
        stderr: "1",
        tail: String(opts.tail)
      });
      if (opts.since !== undefined) {
        params.set("since", String(opts.since));
      }
      return dockerSocketRequest(
        socketPath,
        `/containers/${encodeURIComponent(id)}/logs?${params.toString()}`
      );
    }
  });
}
