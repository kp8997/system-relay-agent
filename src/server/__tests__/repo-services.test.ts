import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildServiceRunArgs,
  createRepoServicesManager,
  parseRepoServices,
  serviceContainerName,
  serviceNetworkName,
  type ServiceDockerOps
} from "../repoServices.js";

const POSTGRES = JSON.stringify({
  services: [{ name: "db", image: "postgres:16-alpine", env: { POSTGRES_PASSWORD: "dev" } }]
});

describe("parseRepoServices", () => {
  it("accepts name, image, env and command", () => {
    const result = parseRepoServices(
      JSON.stringify({ services: [{ name: "cache", image: "redis:7-alpine", command: ["redis-server", "--save", ""] }] })
    );
    expect(result).toEqual({ ok: true, services: [{ name: "cache", image: "redis:7-alpine", env: {}, command: ["redis-server", "--save", ""] }] });
  });

  it.each([
    ["bad JSON", "{", /valid JSON/],
    ["no services", "{}", /services/],
    ["extra top-level keys", JSON.stringify({ services: [], x: 1 }), /services/],
    ["too many", JSON.stringify({ services: ["a", "b", "c", "d", "e"].map((n) => ({ name: n, image: "redis" })) }), /1 to 4/],
    ["ports", JSON.stringify({ services: [{ name: "db", image: "postgres", ports: ["5432:5432"] }] }), /ports/],
    ["privileged", JSON.stringify({ services: [{ name: "db", image: "postgres", privileged: true }] }), /privileged/],
    ["volumes", JSON.stringify({ services: [{ name: "db", image: "postgres", volumes: ["/:/host"] }] }), /volumes/],
    ["a flag as image", JSON.stringify({ services: [{ name: "db", image: "--privileged" }] }), /Invalid image/],
    ["a reserved name", JSON.stringify({ services: [{ name: "relay-proxy", image: "redis" }] }), /name/],
    ["duplicate names", JSON.stringify({ services: [{ name: "db", image: "a" }, { name: "db", image: "b" }] }), /duplicate/],
    ["non-string env", JSON.stringify({ services: [{ name: "db", image: "postgres", env: { A: 1 } }] }), /env/]
  ])("rejects %s", (_name, content, reason) => {
    const result = parseRepoServices(content);
    expect(result.ok).toBe(false);
    expect(result.ok ? "" : result.reason).toMatch(reason);
  });

  it("runs services hardened, on the session's own internal network, image after --", () => {
    const args = buildServiceRunArgs("s1", { name: "db", image: "postgres:16", env: { POSTGRES_PASSWORD: "dev" }, command: [] });
    expect(args).toContain(`--network=${serviceNetworkName("s1")}`);
    expect(args).toContain("--cap-drop=ALL");
    expect(args).toContain("--security-opt=no-new-privileges:true");
    expect(args).not.toContain("--privileged");
    expect(args.join(" ")).not.toMatch(/(-p|--publish)\s/);
    expect(args.slice(args.indexOf("--") + 1)).toEqual(["postgres:16"]);
    expect(serviceNetworkName("s1")).not.toBe(serviceNetworkName("s2"));
  });
});

describe("repo services manager", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  function setup(content: string | null = POSTGRES) {
    const reposRoot = fs.mkdtempSync(path.join(os.tmpdir(), "repo-services-"));
    dirs.push(reposRoot);
    const file = path.join(reposRoot, "alpha", ".relay", "services.json");
    const write = (next: string | null) => {
      if (next === null) return fs.rmSync(file, { force: true });
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, next);
    };
    write(content);
    const calls: string[][] = [];
    let failRun = false;
    const docker: ServiceDockerOps = {
      run: vi.fn(async (args: string[]) => {
        calls.push(args);
        if (args[0] === "run" && failRun) return { code: 125, output: "pull access denied" };
        if (args[0] === "ps" || (args[0] === "network" && args[1] === "ls")) return { code: 0, output: "id1\nid2\n" };
        return { code: 0, output: "" };
      })
    };
    let approval: { hash: string; content: string } | null = null;
    const requestApproval = vi.fn((): "asked" | "denied" => "asked");
    const restartSandbox = vi.fn(async () => {});
    const manager = createRepoServicesManager({
      reposRoot,
      docker,
      getApproval: () => approval,
      requestApproval,
      restartSandbox
    });
    const approve = async (text: string) => {
      const { createHash } = await import("node:crypto");
      approval = { hash: createHash("sha256").update(text).digest("hex"), content: text };
    };
    return { manager, calls, write, requestApproval, restartSandbox, approve, failRuns: () => (failRun = true) };
  }

  it("asks before starting anything", async () => {
    const { manager, calls, requestApproval } = setup();
    await manager.prepare({ repoName: "alpha", sessionId: "s1" });
    expect(requestApproval).toHaveBeenCalledWith(expect.objectContaining({ repoName: "alpha", summary: "db (postgres:16-alpine)", previous: null }));
    expect(calls).toEqual([]);
    expect(manager.networksFor("s1")).toEqual([]);
    expect(manager.statuses()[0]).toMatchObject({ state: "awaiting_approval" });
  });

  it("starts approved services on the session's network and restarts the sandbox to join it", async () => {
    const { manager, calls, restartSandbox, approve } = setup();
    await approve(POSTGRES);
    await manager.prepare({ repoName: "alpha", sessionId: "s1" });
    expect(calls[0]).toEqual(["network", "create", "--internal", "--label", "system-relay.service-session=s1", serviceNetworkName("s1")]);
    expect(calls[1]?.slice(0, 4)).toEqual(["run", "-d", "--rm", "--name"]);
    expect(manager.networksFor("s1")).toEqual([serviceNetworkName("s1")]);
    expect(restartSandbox).toHaveBeenCalledWith("s1");
    expect(manager.statuses()[0]).toMatchObject({ state: "running", services: ["db"] });

    // Same content next turn: nothing to do.
    calls.length = 0;
    await manager.prepare({ repoName: "alpha", sessionId: "s1" });
    expect(calls).toEqual([]);
  });

  it("stops a session's services when its sandbox is gone", async () => {
    const { manager, calls, approve } = setup();
    await approve(POSTGRES);
    await manager.prepare({ repoName: "alpha", sessionId: "s1" });
    calls.length = 0;
    await manager.sweep(() => true);
    expect(calls).toEqual([]);
    await manager.sweep(() => false);
    expect(calls).toEqual([
      ["rm", "-f", serviceContainerName("s1", "db")],
      ["network", "rm", serviceNetworkName("s1")]
    ]);
    expect(manager.networksFor("s1")).toEqual([]);
  });

  it("a failed start is reported and cleaned up", async () => {
    const { manager, approve, failRuns, restartSandbox } = setup();
    failRuns();
    await approve(POSTGRES);
    await manager.prepare({ repoName: "alpha", sessionId: "s1" });
    expect(manager.statuses()[0]).toMatchObject({ state: "failed", reason: expect.stringMatching(/pull access denied/) });
    expect(manager.networksFor("s1")).toEqual([]);
    expect(restartSandbox).not.toHaveBeenCalled();
  });

  it("removing the file stops the services", async () => {
    const { manager, write, approve, restartSandbox } = setup();
    await approve(POSTGRES);
    await manager.prepare({ repoName: "alpha", sessionId: "s1" });
    write(null);
    await manager.prepare({ repoName: "alpha", sessionId: "s1" });
    expect(manager.networksFor("s1")).toEqual([]);
    expect(restartSandbox).toHaveBeenCalledTimes(2);
  });

  it("removes every labeled service container and network on relay start", async () => {
    const { manager, calls } = setup();
    await manager.removeAll();
    expect(calls).toContainEqual(["rm", "-f", "id1", "id2"]);
    expect(calls).toContainEqual(["network", "rm", "id1", "id2"]);
  });
});

describe("repo services in the relay (plan 23 D)", () => {
  const AUTH = { "Tailscale-User-Login": "owner@example.com" };
  const JSON_AUTH = { ...AUTH, "Content-Type": "application/json" };
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it("asks at a turn, ignores autonomy, and starts services at the next turn after approval", async () => {
    const { createRelayApp } = await import("../app.js");
    const { createDatabase } = await import("../db.js");
    const { createSessionEventBus } = await import("../eventBus.js");
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "relay-services-"));
    dirs.push(base);
    const reposRoot = path.join(base, "repos");
    fs.mkdirSync(path.join(reposRoot, "alpha", ".git"), { recursive: true });
    fs.mkdirSync(path.join(reposRoot, "alpha", ".relay"), { recursive: true });
    fs.writeFileSync(path.join(reposRoot, "alpha", ".relay", "services.json"), POSTGRES);
    fs.mkdirSync(path.join(base, "context"), { recursive: true });
    const calls: string[][] = [];
    const docker: ServiceDockerOps = {
      run: async (args) => {
        calls.push(args);
        return { code: 0, output: "" };
      }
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
        sandbox: { contextRoot: path.join(base, "context"), uploadedDocsRoot: path.join(base, "docs") } as never
      },
      db,
      eventBus: createSessionEventBus(),
      repoImageDocker: null,
      repoServicesDocker: docker
    });
    try {
      const created = await app.request("/api/sessions", { method: "POST", headers: JSON_AUTH, body: JSON.stringify({ repoName: "alpha", mode: "execute" }) });
      const sessionId = ((await created.json()) as { session: { id: string } }).session.id;
      const replies = () => db.getSession(sessionId)!.messages.filter((m) => m.role === "assistant").length;
      const wait = async (check: () => boolean, what: string) => {
        for (let i = 0; i < 200 && !check(); i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
        if (!check()) throw new Error(`Timed out: ${what}`);
      };

      await app.request(`/api/sessions/${sessionId}/messages`, { method: "POST", headers: JSON_AUTH, body: JSON.stringify({ content: "one" }) });
      await wait(() => db.listPendingApprovals(sessionId).some((a) => a.detail.kind === "repo_services"), "the services prompt");
      const prompt = db.listPendingApprovals(sessionId).find((a) => a.detail.kind === "repo_services")!;
      expect(prompt.title).toContain("db (postgres:16-alpine)");
      expect(calls.filter((c) => c[0] === "run")).toEqual([]);

      await app.request(`/api/sessions/${sessionId}`, { method: "PATCH", headers: JSON_AUTH, body: JSON.stringify({ autonomy: "full" }) });
      expect(db.listPendingApprovals(sessionId).some((a) => a.id === prompt.id)).toBe(true);

      await app.request(`/api/sessions/${sessionId}/approvals/${prompt.id}`, { method: "POST", headers: JSON_AUTH, body: JSON.stringify({ decision: "approve" }) });
      expect(db.getRepoSandboxApproval("alpha", "services")?.content).toBe(POSTGRES);
      await wait(() => replies() >= 1, "turn 1");
      expect(calls.filter((c) => c[0] === "run")).toEqual([]); // not mid-turn

      await new Promise((resolve) => setTimeout(resolve, 50));
      await app.request(`/api/sessions/${sessionId}/messages`, { method: "POST", headers: JSON_AUTH, body: JSON.stringify({ content: "two" }) });
      await wait(() => replies() >= 2, "turn 2");
      expect(calls.some((c) => c[0] === "run" && c.includes(serviceContainerName(sessionId, "db")))).toBe(true);
      const status = (await (await app.request("/api/repo-images", { headers: AUTH })).json()) as { services: Array<{ state: string }> };
      expect(status.services[0]?.state).toBe("running");
    } finally {
      db.close();
    }
  });
});
