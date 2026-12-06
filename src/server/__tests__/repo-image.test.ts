import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  contentHash,
  createRepoImageService,
  repoImageTag,
  validateRepoDockerfile,
  type DockerImageOps,
  type RepoImageApproval
} from "../repoImage.js";

const BASE = "system-relay-sandbox:latest";
const GOOD = `# Postgres client for integration tests
FROM ${BASE}
USER root
RUN apt-get update \\
  && apt-get install -y --no-install-recommends postgresql-client \\
  && rm -rf /var/lib/apt/lists/*
ENV PGHOST=db
USER relay-agent
`;

describe("validateRepoDockerfile", () => {
  it("accepts FROM the base plus RUN/ENV/ARG/WORKDIR/LABEL/USER", () => {
    expect(validateRepoDockerfile(GOOD, BASE)).toEqual({ ok: true });
  });

  it.each([
    ["another base", "FROM ubuntu:24.04\nRUN true", /first instruction/],
    ["a second stage", `FROM ${BASE}\nFROM ${BASE}`, /FROM isn't allowed/],
    ["COPY", `FROM ${BASE}\nCOPY . /x`, /COPY isn't allowed/],
    ["ADD from a URL", `FROM ${BASE}\nADD https://x.dev/a /a`, /ADD isn't allowed/],
    ["ENTRYPOINT", `FROM ${BASE}\nENTRYPOINT ["sh"]`, /ENTRYPOINT isn't allowed/],
    ["ONBUILD", `FROM ${BASE}\nONBUILD RUN x`, /ONBUILD isn't allowed/],
    ["RUN --mount", `FROM ${BASE}\nRUN --mount=type=secret,id=x cat /run/secrets/x`, /RUN flags/],
    ["RUN --network", `FROM ${BASE}\nRUN --network=host curl x`, /RUN flags/],
    ["a syntax directive", `# syntax=evil/frontend\nFROM ${BASE}`, /Parser directives/],
    ["a heredoc", `FROM ${BASE}\nRUN <<EOF\necho hi\nEOF`, /Heredocs/],
    ["an empty file", "", /first instruction/]
  ])("rejects %s", (_name, content, reason) => {
    const result = validateRepoDockerfile(content, BASE);
    expect(result.ok).toBe(false);
    expect(result.ok ? "" : result.reason).toMatch(reason);
  });

  it("tags per repo, content and base image", () => {
    const a = repoImageTag("My Repo", "h1", "sha256:base1");
    expect(a).toMatch(/^system-relay-repo-my-repo-[0-9a-f]{8}:[0-9a-f]{16}$/);
    expect(repoImageTag("My Repo", "h1", "sha256:base2")).not.toBe(a);
    expect(repoImageTag("My Repo", "h2", "sha256:base1")).not.toBe(a);
    expect(repoImageTag("my-repo", "h1", "sha256:base1")).not.toBe(a);
  });
});

describe("repo image service", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  function setup(initial: string | null = GOOD) {
    const reposRoot = fs.mkdtempSync(path.join(os.tmpdir(), "repo-image-"));
    dirs.push(reposRoot);
    const write = (content: string | null) => {
      const file = path.join(reposRoot, "alpha", ".relay", "sandbox.Dockerfile");
      if (content === null) {
        fs.rmSync(file, { force: true });
        return;
      }
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
    };
    write(initial);
    const images = new Map<string, string>([[BASE, "sha256:base1"]]);
    let failBuild = false;
    const docker: DockerImageOps = {
      imageId: vi.fn(async (ref: string) => images.get(ref) ?? null),
      build: vi.fn(async (tag: string) => {
        if (failBuild) throw new Error("apt-get: 404");
        images.set(tag, `sha256:${tag}`);
      }),
      remove: vi.fn(async (ref: string) => void images.delete(ref)),
      listTags: vi.fn(async (repository: string) => [...images.keys()].filter((ref) => ref.startsWith(`${repository}:`)))
    };
    let approval: RepoImageApproval | null = null;
    const requestApproval = vi.fn((): "asked" | "denied" => "asked");
    const service = createRepoImageService({
      reposRoot,
      baseImage: BASE,
      docker,
      getApproval: () => approval,
      requestApproval,
      log: () => {}
    });
    return {
      service,
      docker,
      images,
      write,
      requestApproval,
      approve: (content: string) => (approval = { hash: contentHash(content), dockerfile: content }),
      failBuilds: () => (failBuild = true)
    };
  }

  it("asks before using a new Dockerfile and keeps the base image meanwhile", async () => {
    const { service, docker, requestApproval } = setup();
    await service.prepare({ repoName: "alpha", sessionId: "s1" });
    expect(requestApproval).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "s1", repoName: "alpha", hash: contentHash(GOOD), dockerfile: GOOD, previous: null })
    );
    expect(service.imageFor("alpha")).toBeNull();
    expect(docker.build).not.toHaveBeenCalled();
    expect(service.statuses()[0]).toMatchObject({ repoName: "alpha", state: "awaiting_approval" });
  });

  it("builds after approval, then uses the repo image without asking again", async () => {
    const { service, docker, requestApproval, approve } = setup();
    approve(GOOD);
    await service.approved("alpha");
    await service.idle();
    const tag = service.imageFor("alpha");
    expect(tag).toMatch(/^system-relay-repo-alpha-/);
    expect(docker.build).toHaveBeenCalledWith(tag, GOOD);
    await service.prepare({ repoName: "alpha", sessionId: "s2" });
    expect(requestApproval).not.toHaveBeenCalled();
    expect(docker.build).toHaveBeenCalledTimes(1);
  });

  it("a changed Dockerfile asks again; the last approved image stays in use until then", async () => {
    const { service, write, requestApproval, approve } = setup();
    approve(GOOD);
    await service.approved("alpha");
    await service.idle();
    const first = service.imageFor("alpha");
    const changed = `${GOOD}RUN echo changed\n`;
    write(changed);
    await service.prepare({ repoName: "alpha", sessionId: "s3" });
    expect(requestApproval).toHaveBeenCalledWith(expect.objectContaining({ hash: contentHash(changed), previous: GOOD }));
    expect(service.imageFor("alpha")).toBe(first);
  });

  it("a rebuilt base image rebuilds the repo image without a new prompt and removes the old one", async () => {
    const { service, docker, images, requestApproval, approve } = setup();
    approve(GOOD);
    await service.approved("alpha");
    await service.idle();
    const first = service.imageFor("alpha")!;
    images.set(BASE, "sha256:base2");
    await service.prepare({ repoName: "alpha", sessionId: "s4" });
    await service.idle();
    expect(service.imageFor("alpha")).not.toBe(first);
    expect(docker.remove).toHaveBeenCalledWith(first);
    expect(requestApproval).not.toHaveBeenCalled();
  });

  it("after a restart, removes this repo's images for an older base but no other image", async () => {
    const { service, docker, images, approve } = setup();
    approve(GOOD);
    // Built by an earlier relay process, against the previous base image.
    const stale = repoImageTag("alpha", contentHash(GOOD), "sha256:base0");
    const otherRepo = repoImageTag("beta", contentHash(GOOD), "sha256:base0");
    for (const ref of [stale, otherRepo, "system-relay-repo-alpha:hand-made", "ubuntu:24.04"]) {
      images.set(ref, `sha256:${ref}`);
    }
    await service.prepare({ repoName: "alpha", sessionId: "s6" });
    await service.idle();
    const current = service.imageFor("alpha")!;
    expect(current).not.toBe(stale);
    expect(docker.remove).toHaveBeenCalledWith(stale);
    expect(docker.remove).not.toHaveBeenCalledWith(current);
    expect([...images.keys()].sort()).toEqual(
      [BASE, current, otherRepo, "system-relay-repo-alpha:hand-made", "ubuntu:24.04"].sort()
    );
  });

  it("an invalid Dockerfile is never offered for approval or built", async () => {
    const { service, docker, requestApproval } = setup(`FROM ${BASE}\nCOPY . /x\n`);
    await service.prepare({ repoName: "alpha", sessionId: "s1" });
    expect(requestApproval).not.toHaveBeenCalled();
    expect(docker.build).not.toHaveBeenCalled();
    expect(service.statuses()[0]).toMatchObject({ state: "invalid", reason: expect.stringMatching(/COPY/) });
  });

  it("a failed build is reported and the base image stays in use", async () => {
    const { service, approve, failBuilds } = setup();
    failBuilds();
    approve(GOOD);
    await service.approved("alpha");
    await service.idle();
    expect(service.imageFor("alpha")).toBeNull();
    expect(service.statuses()[0]).toMatchObject({ state: "failed", reason: expect.stringMatching(/apt-get: 404/) });
  });

  it("removing the Dockerfile goes back to the base image", async () => {
    const { service, write, approve } = setup();
    approve(GOOD);
    await service.approved("alpha");
    await service.idle();
    write(null);
    await service.prepare({ repoName: "alpha", sessionId: "s5" });
    expect(service.imageFor("alpha")).toBeNull();
    expect(service.statuses()).toEqual([]);
  });
});

describe("repo images in the relay (plan 23 C)", () => {
  const AUTH = { "Tailscale-User-Login": "owner@example.com" };
  const JSON_AUTH = { ...AUTH, "Content-Type": "application/json" };
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  async function setup() {
    const { createRelayApp } = await import("../app.js");
    const { createDatabase } = await import("../db.js");
    const { createSessionEventBus } = await import("../eventBus.js");
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "relay-repo-image-"));
    dirs.push(base);
    const reposRoot = path.join(base, "repos");
    fs.mkdirSync(path.join(reposRoot, "alpha", ".git"), { recursive: true });
    fs.mkdirSync(path.join(reposRoot, "alpha", ".relay"), { recursive: true });
    fs.writeFileSync(path.join(reposRoot, "alpha", ".relay", "sandbox.Dockerfile"), GOOD);
    fs.mkdirSync(path.join(base, "context"), { recursive: true });
    const images = new Map<string, string>([[BASE, "sha256:base1"]]);
    const docker: DockerImageOps = {
      imageId: async (ref) => images.get(ref) ?? null,
      build: vi.fn(async (tag: string) => void images.set(tag, "sha256:built")),
      remove: async () => {},
      listTags: async () => []
    };
    const db = createDatabase(":memory:");
    const app = createRelayApp({
      config: {
        host: "127.0.0.1",
        port: 8787,
        dbPath: ":memory:",
        reposRoot,
        auth: { allowedTailscaleUser: "owner@example.com", isProduction: false, devAuthBypass: false, devAuthUser: "dev@local.tailnet" },
        runtimeMode: "fake-acp",
        sandbox: { image: BASE, contextRoot: path.join(base, "context"), uploadedDocsRoot: path.join(base, "docs") } as never
      },
      db,
      eventBus: createSessionEventBus(),
      repoImageDocker: docker
    });
    const created = await app.request("/api/sessions", {
      method: "POST",
      headers: JSON_AUTH,
      body: JSON.stringify({ repoName: "alpha", mode: "execute" })
    });
    const sessionId = ((await created.json()) as { session: { id: string } }).session.id;
    const send = (content: string) =>
      app.request(`/api/sessions/${sessionId}/messages`, { method: "POST", headers: JSON_AUTH, body: JSON.stringify({ content }) });
    return { app, db, docker, sessionId, send };
  }

  async function until<T>(get: () => T | undefined | null | false, what: string): Promise<T> {
    for (let i = 0; i < 200; i += 1) {
      const value = get();
      if (value) return value;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`Timed out waiting for ${what}`);
  }

  it("asks at the next turn, ignores autonomy, builds on approval and reports it", async () => {
    const { app, db, docker, sessionId, send } = await setup();
    try {
      await send("hello");
      const prompt = await until(
        () => db.listPendingApprovals(sessionId).find((a) => a.detail.kind === "repo_image"),
        "the image prompt"
      );
      expect(prompt.tier).toBe(2);
      expect(prompt.detail.command).toBe(GOOD);

      await app.request(`/api/sessions/${sessionId}`, { method: "PATCH", headers: JSON_AUTH, body: JSON.stringify({ autonomy: "full" }) });
      expect(db.listPendingApprovals(sessionId).some((a) => a.id === prompt.id)).toBe(true);

      const resolved = await app.request(`/api/sessions/${sessionId}/approvals/${prompt.id}`, {
        method: "POST",
        headers: JSON_AUTH,
        body: JSON.stringify({ decision: "approve" })
      });
      expect(resolved.status).toBe(200);
      expect(db.getRepoSandboxApproval("alpha", "image")?.content).toBe(GOOD);
      let state = "";
      for (let i = 0; i < 100 && state !== "ready"; i += 1) {
        const response = (await (await app.request("/api/repo-images", { headers: AUTH })).json()) as {
          images: Array<{ repoName: string; state: string; image?: string }>;
        };
        state = response.images[0]?.state ?? "";
        if (state !== "ready") await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(state).toBe("ready");
      expect(docker.build).toHaveBeenCalledTimes(1);
      expect(docker.build).toHaveBeenCalledWith(expect.stringMatching(/^system-relay-repo-alpha-/), GOOD);
    } finally {
      db.close();
    }
  });

  it("a denied Dockerfile isn't asked about again", async () => {
    const { app, db, sessionId, send } = await setup();
    try {
      await send("hello");
      const prompt = await until(
        () => db.listPendingApprovals(sessionId).find((a) => a.detail.kind === "repo_image"),
        "the image prompt"
      );
      await app.request(`/api/sessions/${sessionId}/approvals/${prompt.id}`, {
        method: "POST",
        headers: JSON_AUTH,
        body: JSON.stringify({ decision: "deny" })
      });
      await until(() => db.getSession(sessionId)!.messages.filter((m) => m.role === "assistant").length >= 1, "turn 1");
      await new Promise((resolve) => setTimeout(resolve, 100));
      await send("again");
      await until(() => db.getSession(sessionId)!.messages.filter((m) => m.role === "assistant").length >= 2, "turn 2");
      expect(db.listPendingApprovals(sessionId).filter((a) => a.detail.kind === "repo_image")).toEqual([]);
      const response = (await (await app.request("/api/repo-images", { headers: AUTH })).json()) as {
        images: Array<{ state: string }>;
      };
      expect(response.images[0]?.state).toBe("denied");
    } finally {
      db.close();
    }
  });
});
