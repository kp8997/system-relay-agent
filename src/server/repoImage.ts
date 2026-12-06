import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * Plan 23 C: a repo can extend the sandbox image with `.relay/sandbox.Dockerfile`.
 *
 * The agent can edit that file, so the relay treats it as untrusted: it must start `FROM <the base
 * image>`, may only use RUN/ENV/ARG/WORKDIR/LABEL/USER (no COPY/ADD, no RUN flags, no parser
 * directives), and each new content (hash) needs the user's approval, stored in the relay DB.
 * Builds run in the background with no build context; sessions keep the last ready image (or the
 * base) until the new one is built. The launcher's run flags (read-only root, no capabilities,
 * user 1001, internal network, limits) apply to repo images exactly as to the base.
 */

export const REPO_DOCKERFILE_PATH = ".relay/sandbox.Dockerfile";
export const REPO_IMAGE_PREFIX = "system-relay-repo-";
const MAX_DOCKERFILE_BYTES = 16 * 1024;
const ALLOWED_INSTRUCTIONS = new Set(["RUN", "ENV", "ARG", "WORKDIR", "LABEL", "USER"]);

export type DockerfileCheck = { ok: true } | { ok: false; reason: string };

/** Joins `\` continuations and drops comments and blank lines; returns instructions in order. */
function instructions(content: string): string[] {
  const out: string[] = [];
  let current = "";
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!current && (line === "" || line.startsWith("#"))) {
      continue;
    }
    if (line.endsWith("\\")) {
      current += `${line.slice(0, -1)} `;
      continue;
    }
    out.push(current + line);
    current = "";
  }
  if (current.trim()) {
    out.push(current.trim());
  }
  return out;
}

export function validateRepoDockerfile(content: string, baseImage: string): DockerfileCheck {
  if (Buffer.byteLength(content) > MAX_DOCKERFILE_BYTES) {
    return { ok: false, reason: "The Dockerfile is larger than 16 KB." };
  }
  // `# syntax=` would fetch a build frontend from the internet; `# escape=` changes parsing.
  if (/^\s*#\s*(syntax|escape|check)\s*=/im.test(content)) {
    return { ok: false, reason: "Parser directives (# syntax=, # escape=, # check=) aren't allowed." };
  }
  if (/<<-?\s*["']?[A-Za-z_]+/.test(content)) {
    return { ok: false, reason: "Heredocs aren't allowed; use RUN with && instead." };
  }
  const list = instructions(content);
  const first = list[0];
  if (!first || !new RegExp(`^FROM\\s+${escapeRegExp(baseImage)}$`, "i").test(first)) {
    return { ok: false, reason: `The first instruction must be exactly "FROM ${baseImage}".` };
  }
  for (const instruction of list.slice(1)) {
    const keyword = (instruction.split(/\s+/)[0] ?? "").toUpperCase();
    if (!ALLOWED_INSTRUCTIONS.has(keyword)) {
      return { ok: false, reason: `${keyword} isn't allowed (only RUN, ENV, ARG, WORKDIR, LABEL, USER).` };
    }
    if (keyword === "RUN" && /^RUN\s+--/i.test(instruction)) {
      return { ok: false, reason: "RUN flags (--mount, --network, --security) aren't allowed." };
    }
  }
  return { ok: true };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export const contentHash = (content: string) => createHash("sha256").update(content).digest("hex");

/** Tag per repo + content + base image id, so a rebuilt base rebuilds repo images (no new prompt). */
export function repoImageTag(repoName: string, hash: string, baseImageId: string): string {
  const slug = repoName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "repo";
  const repoHash = createHash("sha256").update(repoName).digest("hex").slice(0, 8);
  const version = createHash("sha256").update(`${hash}\n${baseImageId}`).digest("hex").slice(0, 16);
  return `${REPO_IMAGE_PREFIX}${slug}-${repoHash}:${version}`;
}

export interface DockerImageOps {
  /** The image's id, or null when it doesn't exist. */
  imageId(ref: string): Promise<string | null>;
  /** `docker build -t <tag> -` with the Dockerfile on stdin (no build context). */
  build(tag: string, dockerfile: string): Promise<void>;
  remove(ref: string): Promise<void>;
  /** Every `repository:tag` ref docker has for this exact repository name. */
  listTags(repository: string): Promise<string[]>;
}

export type RepoImageState = "building" | "ready" | "failed" | "invalid" | "awaiting_approval" | "denied";

export interface RepoImageStatus {
  repoName: string;
  state: RepoImageState;
  image?: string;
  reason?: string;
  updatedAt: string;
}

export interface RepoImageApproval {
  hash: string;
  dockerfile: string;
}

export interface RepoImageServiceDeps {
  reposRoot: string;
  baseImage: string;
  docker: DockerImageOps;
  getApproval(repoName: string): RepoImageApproval | null;
  /**
   * Ask the user in this session to approve this content (no new prompt while one is open).
   * "denied": the user already refused this exact content; it isn't asked again.
   */
  requestApproval(input: { sessionId: string; repoName: string; hash: string; dockerfile: string; previous: string | null }): "asked" | "denied";
  now?: () => Date;
  log?: (message: string) => void;
}

export interface RepoImageService {
  /** The ready image for a repo, or null for the base image. Read by the launcher. */
  imageFor(repoName: string | null): string | null;
  /** Before a turn: notice changes, ask for approval, start builds. Never waits for a build. */
  prepare(input: { repoName: string; sessionId: string }): Promise<void>;
  /** After the user approves `hash` for the repo. */
  approved(repoName: string): Promise<void>;
  statuses(): RepoImageStatus[];
  /** Resolves when no build is running (tests). */
  idle(): Promise<void>;
}

export function createRepoImageService(deps: RepoImageServiceDeps): RepoImageService {
  const now = deps.now ?? (() => new Date());
  const log = deps.log ?? ((message: string) => console.warn(message));
  const ready = new Map<string, string>();
  const status = new Map<string, RepoImageStatus>();
  const building = new Map<string, Promise<void>>();

  const setStatus = (repoName: string, state: RepoImageState, extra: Partial<RepoImageStatus> = {}) => {
    status.set(repoName, { repoName, state, ...extra, updatedAt: now().toISOString() });
  };

  function readDockerfile(repoName: string): string | null {
    try {
      return fs.readFileSync(path.join(deps.reposRoot, repoName, REPO_DOCKERFILE_PATH), "utf8");
    } catch {
      return null;
    }
  }

  /**
   * Remove this repo's other image tags (older content or base), found via docker so images built
   * by an earlier relay process go too. Only refs shaped like `repoImageTag` output for the same
   * repository; `docker image rm` (no -f) refuses images a container still uses, which is ignored.
   */
  async function removeStale(current: string): Promise<void> {
    const repository = current.slice(0, current.lastIndexOf(":"));
    const refs = await deps.docker.listTags(repository).catch(() => [] as string[]);
    for (const ref of refs) {
      if (ref !== current && /^[^:]+:[0-9a-f]{16}$/.test(ref) && ref.startsWith(`${repository}:`)) {
        await deps.docker.remove(ref).catch(() => {});
      }
    }
  }

  /** Make sure the approved content is built for the current base; start a build if not. */
  async function ensureBuilt(repoName: string, approval: RepoImageApproval): Promise<void> {
    const baseId = await deps.docker.imageId(deps.baseImage);
    if (!baseId) {
      setStatus(repoName, "failed", { reason: `Base image ${deps.baseImage} not found.` });
      return;
    }
    const tag = repoImageTag(repoName, approval.hash, baseId);
    if (ready.get(repoName) === tag) {
      return;
    }
    if (await deps.docker.imageId(tag)) {
      ready.set(repoName, tag);
      setStatus(repoName, "ready", { image: tag });
      if (!building.has(repoName)) {
        await removeStale(tag); // never race an in-flight build for this repo
      }
      return;
    }
    if (building.has(repoName)) {
      return;
    }
    setStatus(repoName, "building", { image: tag });
    const job = deps.docker
      .build(tag, approval.dockerfile)
      .then(async () => {
        ready.set(repoName, tag);
        setStatus(repoName, "ready", { image: tag });
        await removeStale(tag);
      })
      .catch((error: unknown) => {
        const reason = error instanceof Error ? error.message : String(error);
        log(`Repo image build failed for ${repoName}: ${reason}`);
        setStatus(repoName, "failed", { image: tag, reason: reason.slice(-500) });
      })
      .finally(() => building.delete(repoName));
    building.set(repoName, job);
  }

  async function prepare({ repoName, sessionId }: { repoName: string; sessionId: string }): Promise<void> {
    const dockerfile = readDockerfile(repoName);
    if (dockerfile === null) {
      ready.delete(repoName);
      status.delete(repoName);
      return;
    }
    const check = validateRepoDockerfile(dockerfile, deps.baseImage);
    const hash = contentHash(dockerfile);
    const approval = deps.getApproval(repoName);
    if (!check.ok) {
      setStatus(repoName, "invalid", { reason: check.reason });
      return; // keeps the last ready image, if any
    }
    if (approval?.hash === hash) {
      await ensureBuilt(repoName, approval);
      return;
    }
    const asked = deps.requestApproval({ sessionId, repoName, hash, dockerfile, previous: approval?.dockerfile ?? null });
    const waiting: RepoImageState = asked === "denied" ? "denied" : "awaiting_approval";
    const reason = asked === "denied" ? "You denied this Dockerfile; edit it to ask again." : undefined;
    setStatus(repoName, waiting, reason ? { reason } : {});
    if (approval) {
      await ensureBuilt(repoName, approval); // the last approved content stays in use meanwhile
      if (status.get(repoName)?.state === "ready") {
        setStatus(repoName, waiting, { image: ready.get(repoName), ...(reason ? { reason } : {}) });
      }
    }
  }

  return {
    imageFor: (repoName) => (repoName ? ready.get(repoName) ?? null : null),
    prepare,
    async approved(repoName) {
      const approval = deps.getApproval(repoName);
      if (approval) {
        await ensureBuilt(repoName, approval);
      }
    },
    statuses: () => [...status.values()].sort((a, b) => a.repoName.localeCompare(b.repoName)),
    async idle() {
      while (building.size > 0) {
        await Promise.all([...building.values()]);
      }
    }
  };
}

/** Docker CLI implementation. Builds have a 20-minute limit. */
export function createDockerImageOps(dockerBin = "docker", buildTimeoutMs = 20 * 60_000): DockerImageOps {
  const run = (args: string[], stdin?: string, timeoutMs = 60_000) =>
    new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(dockerBin, args, { stdio: ["pipe", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
      child.stdout.on("data", (chunk: Buffer) => (stdout = (stdout + chunk.toString()).slice(-20_000)));
      child.stderr.on("data", (chunk: Buffer) => (stderr = (stderr + chunk.toString()).slice(-20_000)));
      child.on("error", reject);
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({ code: code ?? 1, stdout, stderr });
      });
      child.stdin.end(stdin ?? "");
    });
  return {
    async imageId(ref) {
      const result = await run(["image", "inspect", "--format", "{{.Id}}", ref]);
      return result.code === 0 ? result.stdout.trim() || null : null;
    },
    async build(tag, dockerfile) {
      const result = await run(["build", "--pull=false", "-t", tag, "-"], dockerfile, buildTimeoutMs);
      if (result.code !== 0) {
        throw new Error(`docker build exited ${result.code}: ${(result.stderr || result.stdout).trim()}`);
      }
    },
    async remove(ref) {
      await run(["image", "rm", ref]);
    },
    async listTags(repository) {
      const result = await run(["image", "ls", "--format", "{{.Repository}}:{{.Tag}}", repository]);
      if (result.code !== 0) {
        return [];
      }
      return result.stdout.split("\n").map((line) => line.trim()).filter((ref) => ref.startsWith(`${repository}:`));
    }
  };
}
