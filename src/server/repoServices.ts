import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * Plan 23 D: services a repo's tests need (Postgres, Redis, …), declared in `.relay/services.json`:
 *
 *   { "services": [{ "name": "db", "image": "postgres:16-alpine", "env": { "POSTGRES_PASSWORD": "dev" } }] }
 *
 * Like the repo image (C), the agent can edit the file, so each new content needs the user's
 * approval and only name/image/env/command are accepted (no ports, volumes, privileges). Each
 * session gets its own internal network (no internet; other sessions can't reach it); the
 * sandbox joins it and reaches a service by its name. Services stop when the session's sandbox
 * is gone, and every service is removed when the relay starts.
 */

export const REPO_SERVICES_PATH = ".relay/services.json";
export const SERVICE_LABEL = "system-relay.service-session";
const MAX_SERVICES = 4;
const MAX_FILE_BYTES = 8 * 1024;
const RESERVED_NAMES = new Set(["relay-proxy", "localhost", "relay", "sandbox"]);

export interface ServiceSpec {
  name: string;
  image: string;
  env: Record<string, string>;
  command: string[];
}

export type ServicesCheck = { ok: true; services: ServiceSpec[] } | { ok: false; reason: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

export function parseRepoServices(content: string): ServicesCheck {
  if (Buffer.byteLength(content) > MAX_FILE_BYTES) {
    return { ok: false, reason: "services.json is larger than 8 KB." };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return { ok: false, reason: "services.json isn't valid JSON." };
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.services) || Object.keys(parsed).some((k) => k !== "services")) {
    return { ok: false, reason: 'Expected { "services": [ … ] }.' };
  }
  if (parsed.services.length === 0 || parsed.services.length > MAX_SERVICES) {
    return { ok: false, reason: `Declare 1 to ${MAX_SERVICES} services.` };
  }
  const services: ServiceSpec[] = [];
  const names = new Set<string>();
  for (const raw of parsed.services) {
    if (!isRecord(raw)) {
      return { ok: false, reason: "Each service must be an object." };
    }
    const unknown = Object.keys(raw).filter((key) => !["name", "image", "env", "command"].includes(key));
    if (unknown.length > 0) {
      return { ok: false, reason: `Unsupported service field(s): ${unknown.join(", ")} (only name, image, env, command).` };
    }
    const { name, image, env = {}, command = [] } = raw;
    if (typeof name !== "string" || !/^[a-z][a-z0-9-]{0,30}$/.test(name) || RESERVED_NAMES.has(name) || names.has(name)) {
      return { ok: false, reason: `Invalid or duplicate service name: ${JSON.stringify(name)}.` };
    }
    names.add(name);
    if (typeof image !== "string" || !/^[a-z0-9][a-z0-9._/-]*(:[A-Za-z0-9._-]+)?(@sha256:[a-f0-9]{64})?$/.test(image) || image.length > 200) {
      return { ok: false, reason: `Invalid image for ${name}: ${JSON.stringify(image)}.` };
    }
    if (!isRecord(env) || Object.entries(env).some(([k, v]) => !/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(k) || typeof v !== "string" || v.length > 1024)) {
      return { ok: false, reason: `env of ${name} must map NAME to a string.` };
    }
    if (!Array.isArray(command) || command.length > 20 || command.some((arg) => typeof arg !== "string" || arg.length > 512)) {
      return { ok: false, reason: `command of ${name} must be a list of strings.` };
    }
    services.push({ name, image, env: env as Record<string, string>, command: command as string[] });
  }
  return { ok: true, services };
}

const short = (sessionId: string) => createHash("sha256").update(sessionId).digest("hex").slice(0, 12);
export const serviceNetworkName = (sessionId: string) => `system-relay-svc-${short(sessionId)}`;
export const serviceContainerName = (sessionId: string, name: string) => `system-relay-svc-${short(sessionId)}-${name}`;

/** Hardened `docker run` args: no internet, no published ports, few capabilities, limits. */
export function buildServiceRunArgs(sessionId: string, spec: ServiceSpec): string[] {
  return [
    "run",
    "-d",
    "--rm",
    "--name",
    serviceContainerName(sessionId, spec.name),
    "--label",
    `${SERVICE_LABEL}=${sessionId}`,
    `--network=${serviceNetworkName(sessionId)}`,
    "--network-alias",
    spec.name,
    "--cap-drop=ALL",
    // Database images start as root and drop to their own user.
    "--cap-add=CHOWN",
    "--cap-add=SETUID",
    "--cap-add=SETGID",
    "--cap-add=DAC_OVERRIDE",
    "--cap-add=FOWNER",
    "--security-opt=no-new-privileges:true",
    "--memory=512m",
    "--cpus=1",
    "--pids-limit=512",
    ...Object.entries(spec.env).flatMap(([key, value]) => ["-e", `${key}=${value}`]),
    "--",
    spec.image,
    ...spec.command
  ];
}

export interface ServiceDockerOps {
  /** Runs `docker <args>`; resolves with the exit code and output. */
  run(args: string[], timeoutMs?: number): Promise<{ code: number; output: string }>;
}

export type RepoServicesState = "running" | "starting" | "failed" | "invalid" | "awaiting_approval" | "denied";

export interface RepoServicesStatus {
  repoName: string;
  state: RepoServicesState;
  services?: string[];
  reason?: string;
  updatedAt: string;
}

export interface RepoServicesDeps {
  reposRoot: string;
  docker: ServiceDockerOps;
  getApproval(repoName: string): { hash: string; content: string } | null;
  requestApproval(input: { sessionId: string; repoName: string; hash: string; content: string; previous: string | null; summary: string }): "asked" | "denied";
  /** The session's warm sandbox must restart to join a new services network. */
  restartSandbox(sessionId: string): Promise<void>;
  now?: () => Date;
}

export interface RepoServicesManager {
  /** Before a turn: start (or update) the session's approved services. Asks about new content. */
  prepare(input: { repoName: string; sessionId: string }): Promise<void>;
  /** Extra networks for the session's sandbox (read by the launcher). */
  networksFor(sessionId: string): string[];
  /** Stop services of sessions whose sandbox is gone. */
  sweep(isLive: (sessionId: string) => boolean): Promise<void>;
  /** Remove every service container and network (relay start). */
  removeAll(): Promise<void>;
  statuses(): RepoServicesStatus[];
}

export function createRepoServicesManager(deps: RepoServicesDeps): RepoServicesManager {
  const now = deps.now ?? (() => new Date());
  const running = new Map<string, { repoName: string; hash: string; names: string[] }>();
  const status = new Map<string, RepoServicesStatus>();
  const setStatus = (repoName: string, state: RepoServicesState, extra: Partial<RepoServicesStatus> = {}) =>
    status.set(repoName, { repoName, state, ...extra, updatedAt: now().toISOString() });

  async function stop(sessionId: string): Promise<void> {
    const current = running.get(sessionId);
    running.delete(sessionId);
    if (!current) return;
    const containers = current.names.map((name) => serviceContainerName(sessionId, name));
    await deps.docker.run(["rm", "-f", ...containers]).catch(() => undefined);
    await deps.docker.run(["network", "rm", serviceNetworkName(sessionId)]).catch(() => undefined);
  }

  async function start(sessionId: string, repoName: string, hash: string, services: ServiceSpec[]): Promise<void> {
    const names = services.map((service) => service.name);
    setStatus(repoName, "starting", { services: names });
    const network = serviceNetworkName(sessionId);
    const created = await deps.docker.run(["network", "create", "--internal", "--label", `${SERVICE_LABEL}=${sessionId}`, network]);
    if (created.code !== 0 && !/already exists/i.test(created.output)) {
      setStatus(repoName, "failed", { services: names, reason: created.output.trim().slice(-500) });
      return;
    }
    running.set(sessionId, { repoName, hash, names });
    for (const service of services) {
      const result = await deps.docker.run(buildServiceRunArgs(sessionId, service), 5 * 60_000);
      if (result.code !== 0) {
        setStatus(repoName, "failed", { services: names, reason: `${service.name}: ${result.output.trim().slice(-500)}` });
        await stop(sessionId);
        return;
      }
    }
    setStatus(repoName, "running", { services: names });
    await deps.restartSandbox(sessionId);
  }

  async function prepare({ repoName, sessionId }: { repoName: string; sessionId: string }): Promise<void> {
    let content: string | null = null;
    try {
      content = fs.readFileSync(path.join(deps.reposRoot, repoName, REPO_SERVICES_PATH), "utf8");
    } catch {
      content = null;
    }
    if (content === null) {
      status.delete(repoName);
      if (running.has(sessionId)) {
        await stop(sessionId);
        await deps.restartSandbox(sessionId);
      }
      return;
    }
    const check = parseRepoServices(content);
    if (!check.ok) {
      setStatus(repoName, "invalid", { reason: check.reason });
      return;
    }
    const hash = createHash("sha256").update(content).digest("hex");
    const approval = deps.getApproval(repoName);
    let use: { hash: string; services: ServiceSpec[] } | null = null;
    if (approval?.hash === hash) {
      use = { hash, services: check.services };
    } else {
      const asked = deps.requestApproval({
        sessionId,
        repoName,
        hash,
        content,
        previous: approval?.content ?? null,
        summary: check.services.map((service) => `${service.name} (${service.image})`).join(", ")
      });
      setStatus(repoName, asked === "denied" ? "denied" : "awaiting_approval", asked === "denied" ? { reason: "You denied this services.json; edit it to ask again." } : {});
      // The last approved content stays in use meanwhile.
      const previous = approval ? parseRepoServices(approval.content) : null;
      use = approval && previous?.ok ? { hash: approval.hash, services: previous.services } : null;
    }
    const current = running.get(sessionId);
    if (use && current?.hash === use.hash) {
      return;
    }
    if (current) {
      await stop(sessionId);
    }
    if (use) {
      await start(sessionId, repoName, use.hash, use.services);
    }
  }

  return {
    prepare,
    networksFor: (sessionId) => (running.has(sessionId) ? [serviceNetworkName(sessionId)] : []),
    async sweep(isLive) {
      for (const sessionId of [...running.keys()]) {
        if (!isLive(sessionId)) {
          await stop(sessionId);
        }
      }
    },
    async removeAll() {
      running.clear();
      const containers = await deps.docker.run(["ps", "-aq", "--filter", `label=${SERVICE_LABEL}`]);
      const ids = containers.output.split(/\s+/).filter(Boolean);
      if (containers.code === 0 && ids.length > 0) {
        await deps.docker.run(["rm", "-f", ...ids]);
      }
      const networks = await deps.docker.run(["network", "ls", "-q", "--filter", `label=${SERVICE_LABEL}`]);
      const netIds = networks.output.split(/\s+/).filter(Boolean);
      if (networks.code === 0 && netIds.length > 0) {
        await deps.docker.run(["network", "rm", ...netIds]);
      }
    },
    statuses: () => [...status.values()].sort((a, b) => a.repoName.localeCompare(b.repoName))
  };
}

export function createServiceDockerOps(dockerBin = "docker"): ServiceDockerOps {
  return {
    run: (args, timeoutMs = 60_000) =>
      new Promise((resolve) => {
        const child = spawn(dockerBin, args, { stdio: ["ignore", "pipe", "pipe"] });
        let output = "";
        const collect = (chunk: Buffer) => {
          output = (output + chunk.toString()).slice(-10_000);
        };
        const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
        child.stdout.on("data", collect);
        child.stderr.on("data", collect);
        child.on("error", (error) => {
          clearTimeout(timer);
          resolve({ code: 1, output: error.message });
        });
        child.on("close", (code) => {
          clearTimeout(timer);
          resolve({ code: code ?? 1, output });
        });
      })
  };
}
