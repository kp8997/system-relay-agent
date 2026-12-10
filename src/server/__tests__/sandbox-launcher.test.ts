import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createRelayApp } from "../app.js";
import { loadServerConfig } from "../config.js";
import { createDatabase } from "../db.js";
import { createBrokerIdentity } from "../relayBroker.js";
import { buildDockerSandboxArgs, createDockerAcpRuntime, toolboxVolumeName } from "../sandboxLauncher.js";
import { discoverSkills } from "../skills.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createFakeDockerBinary(
  dir: string,
  argsLogPath: string,
  options: { failStderr?: string; exitCode?: number; envLogPath?: string } = {}
): string {
  const fakeAcpPath = path.resolve(process.cwd(), "scripts/fake-acp-agent.mjs");
  const scriptPath = path.join(dir, "fake-docker");
  const lines = [
    `#!${process.execPath}`,
    `import fs from "node:fs";`,
    `import { spawn } from "node:child_process";`,
    `const args = process.argv.slice(2);`,
    `fs.writeFileSync(${JSON.stringify(argsLogPath)}, JSON.stringify(args));`,
    ...(options.envLogPath
      ? [
          `fs.writeFileSync(${JSON.stringify(options.envLogPath)}, JSON.stringify({ GH_TOKEN: process.env.GH_TOKEN ?? null, RELAY_BROKER_TOKEN: process.env.RELAY_BROKER_TOKEN ?? null }));`
        ]
      : [])
  ];
  if (options.failStderr) {
    lines.push(
      `process.stderr.write(${JSON.stringify(options.failStderr)});`,
      `process.exit(${options.exitCode ?? 125});`
    );
  } else {
    lines.push(
      `const child = spawn(${JSON.stringify(process.execPath)}, [${JSON.stringify(fakeAcpPath)}], { stdio: ["pipe", "pipe", "pipe"] });`,
      `process.stdin.pipe(child.stdin);`,
      `child.stdout.pipe(process.stdout);`,
      `child.stderr.pipe(process.stderr);`,
      `child.on("close", (code) => process.exit(code ?? 0));`
    );
  }
  fs.writeFileSync(scriptPath, lines.join("\n"), { mode: 0o755 });
  return scriptPath;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Docker Sandbox Launcher", () => {
  it("gives each repo its own toolbox volume, with system programs first on PATH (plan 23)", () => {
    const base = {
      image: "system-relay-sandbox:v1",
      reposRoot: "/srv/agent-workspace/repos",
      contextRoot: "/srv/agent-workspace/context",
      uploadedDocsRoot: "/srv/agent-workspace/uploaded_documents"
    };
    const alpha = toolboxVolumeName("alpha");
    expect(alpha).toMatch(/^system-relay-toolbox-alpha-[0-9a-f]{8}$/);
    expect(toolboxVolumeName("beta")).not.toBe(alpha);
    expect(toolboxVolumeName("Weird Repo/../x")).toMatch(/^system-relay-toolbox-[a-z0-9_.-]+-[0-9a-f]{8}$/);
    expect(toolboxVolumeName(null)).toMatch(/^system-relay-toolbox-no-repo-/);

    const args = buildDockerSandboxArgs(base, "alpha").join(" ");
    expect(args).toContain(`-v ${alpha}:/toolbox`);
    expect(args).toContain("-e npm_config_prefix=/toolbox/npm-global");
    expect(args).toContain("-e UV_TOOL_BIN_DIR=/toolbox/local/bin");
    expect(args).toMatch(/-e PATH=\/usr\/local\/sbin:\/usr\/local\/bin:\/usr\/sbin:\/usr\/bin:\/sbin:\/bin:\/toolbox\/local\/bin/);

    const off = buildDockerSandboxArgs({ ...base, toolbox: false, tmpSize: "512m" }, "alpha").join(" ");
    expect(off).not.toContain("/toolbox");
    expect(off).toContain("-e XDG_CACHE_HOME=/tmp/.cache");
    expect(off).toContain("--tmpfs /tmp:rw,exec,nosuid,size=512m");
    expect(loadServerConfig({ SANDBOX_TOOLBOX: "off", SANDBOX_TMP_SIZE: "2g" }).sandbox).toMatchObject({
      toolbox: false,
      tmpSize: "2g"
    });
  });

  it("mounts the shared pnpm store and points pnpm at it, or leaves it out when off (plan 22)", () => {
    const base = {
      image: "system-relay-sandbox:v1",
      reposRoot: "/srv/agent-workspace/repos",
      contextRoot: "/srv/agent-workspace/context",
      uploadedDocsRoot: "/srv/agent-workspace/uploaded_documents"
    };
    const withStore = buildDockerSandboxArgs({ ...base, packageStoreVolume: "system-relay-pnpm-store" }, "alpha").join(" ");
    expect(withStore).toContain("-v system-relay-pnpm-store:/pnpm-store");
    expect(withStore).toContain("-e npm_config_store_dir=/pnpm-store");
    expect(buildDockerSandboxArgs(base, "alpha").join(" ")).not.toContain("pnpm-store");
    expect(loadServerConfig({ SANDBOX_PACKAGE_STORE_VOLUME: "off" }).sandbox?.packageStoreVolume).toBeUndefined();
  });

  it("joins the session's services network next to the proxy network (plan 23 D)", () => {
    const base = {
      image: "system-relay-sandbox:v1",
      reposRoot: "/srv/agent-workspace/repos",
      contextRoot: "/srv/agent-workspace/context",
      uploadedDocsRoot: "/srv/agent-workspace/uploaded_documents",
      network: "system-relay-internal",
      extraNetworksFor: (sessionId: string) => (sessionId === "s1" ? ["system-relay-svc-abc"] : [])
    };
    const args = buildDockerSandboxArgs(base, { sessionId: "s1", repoName: "alpha" });
    expect(args).toContain("--network=system-relay-internal");
    expect(args).toContain("--network=system-relay-svc-abc");
    expect(buildDockerSandboxArgs(base, { sessionId: "s2", repoName: "alpha" }).filter((a) => a.startsWith("--network="))).toEqual([
      "--network=system-relay-internal"
    ]);
    expect(loadServerConfig({ SANDBOX_REPO_SERVICES: "off" }).sandbox?.repoServices).toBe(false);
  });

  it("runs a repo's approved image instead of the base, with the same hardening (plan 23 C)", () => {
    const base = {
      image: "system-relay-sandbox:v1",
      reposRoot: "/srv/agent-workspace/repos",
      contextRoot: "/srv/agent-workspace/context",
      uploadedDocsRoot: "/srv/agent-workspace/uploaded_documents",
      imageForRepo: (repo: string | null) => (repo === "alpha" ? "system-relay-repo-alpha-1234abcd:0123456789abcdef" : null)
    };
    const alpha = buildDockerSandboxArgs(base, "alpha");
    expect(alpha).toContain("system-relay-repo-alpha-1234abcd:0123456789abcdef");
    expect(alpha).not.toContain("system-relay-sandbox:v1");
    for (const flag of ["--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges:true"]) {
      expect(alpha).toContain(flag);
    }
    expect(buildDockerSandboxArgs(base, "beta")).toContain("system-relay-sandbox:v1");
    expect(loadServerConfig({ SANDBOX_REPO_IMAGES: "off" }).sandbox?.repoImages).toBe(false);
  });

  it("gives each session's sandbox a signed proxy identity when host prompts are on (plan 23 B2)", () => {
    const base = {
      image: "system-relay-sandbox:v1",
      reposRoot: "/srv/agent-workspace/repos",
      contextRoot: "/srv/agent-workspace/context",
      uploadedDocsRoot: "/srv/agent-workspace/uploaded_documents",
      proxyUrl: "http://relay-proxy:3128"
    };
    const proxyIdentity = { tokenFor: (sessionId: string) => `tok${sessionId.replace(/-/g, "")}` };
    const args = buildDockerSandboxArgs({ ...base, proxyIdentity }, { sessionId: "s-1", repoName: "alpha" }).join(" ");
    expect(args).toContain("-e HTTPS_PROXY=http://s-1:toks1@relay-proxy:3128");
    expect(args).toContain("-e http_proxy=http://s-1:toks1@relay-proxy:3128");
    expect(buildDockerSandboxArgs(base, { sessionId: "s-1", repoName: "alpha" }).join(" ")).toContain(
      "-e HTTPS_PROXY=http://relay-proxy:3128"
    );
    expect(loadServerConfig({}).egress).toBeUndefined();
    const egress = loadServerConfig({ RELAY_EGRESS_SOCKET: "/run/relay-egress/relay.sock" }).egress;
    expect(egress?.socketPath).toBe("/run/relay-egress/relay.sock");
    expect(egress?.secret).toMatch(/^[0-9a-f]{64}$/);
  });

  it("builds hardened docker run args with cgroup limits, internal network, proxy/XDG envs, oauth volume, and workspace mounts", () => {
    const args = buildDockerSandboxArgs(
      {
        image: "system-relay-sandbox:v1",
        network: "relay-internal",
        proxyUrl: "http://relay-proxy:3128",
        oauthVolume: "relay-gemini-oauth",
        reposRoot: "/srv/agent-workspace/repos",
        contextRoot: "/srv/agent-workspace/context",
        uploadedDocsRoot: "/srv/agent-workspace/uploaded_documents",
        uid: 1001,
        gid: 1001,
        memoryLimit: "2g",
        cpus: "1.5",
        pidsLimit: 256
      },
      "gomoku"
    );

    expect(args.slice(0, 4)).toEqual(["run", "--rm", "-i", "--init"]);

    const userIndex = args.indexOf("--user");
    expect(userIndex).toBeGreaterThan(-1);
    expect(args[userIndex + 1]).toBe("1001:1001");

    expect(args).toContain("--read-only");
    const tmpfsIndex = args.indexOf("--tmpfs");
    expect(tmpfsIndex).toBeGreaterThan(-1);
    expect(args[tmpfsIndex + 1]).toBe("/tmp:rw,exec,nosuid,size=1g");

    expect(args).toContain("--cap-drop=ALL");
    expect(args).toContain("--security-opt=no-new-privileges:true");
    expect(args).toContain("--memory=2g");
    expect(args).toContain("--memory-swap=2g");
    expect(args).toContain("--cpus=1.5");
    expect(args).toContain("--pids-limit=256");
    expect(args).toContain("--network=relay-internal");

    const envValues: string[] = [];
    for (let i = 0; i < args.length; i += 1) {
      if (args[i] === "-e" && args[i + 1] !== undefined) {
        envValues.push(args[i + 1]!);
      }
    }
    expect(envValues).toEqual(
      expect.arrayContaining([
        "HTTP_PROXY=http://relay-proxy:3128",
        "HTTPS_PROXY=http://relay-proxy:3128",
        "http_proxy=http://relay-proxy:3128",
        "https_proxy=http://relay-proxy:3128",
        "NO_PROXY=",
        "HOME=/home/relay-agent",
        "XDG_CONFIG_HOME=/tmp/.config",
        "XDG_CACHE_HOME=/toolbox/cache",
        "XDG_STATE_HOME=/tmp/.local/state",
        "npm_config_cache=/toolbox/cache/npm",
        "AGY_CLI_DISABLE_AUTO_UPDATE=true"
      ])
    );

    const mountValues: string[] = [];
    for (let i = 0; i < args.length; i += 1) {
      if (args[i] === "-v" && args[i + 1] !== undefined) {
        mountValues.push(args[i + 1]!);
      }
    }
    expect(mountValues).toEqual([
      `${toolboxVolumeName("gomoku")}:/toolbox`,
      "relay-gemini-oauth:/home/relay-agent/.gemini:rw",
      "/srv/agent-workspace/repos/gomoku:/workspace/repos/gomoku:rw",
      "/srv/agent-workspace/context:/workspace/context:ro",
      "/srv/agent-workspace/uploaded_documents:/workspace/uploaded_documents:ro"
    ]);
    expect(mountValues).not.toContain("/srv/agent-workspace/repos:/workspace/repos:rw");

    const workdirIndex = args.indexOf("-w");
    expect(workdirIndex).toBeGreaterThan(-1);
    expect(args[workdirIndex + 1]).toBe("/workspace/repos/gomoku");

    expect(args.slice(-5)).toEqual([
      "system-relay-sandbox:v1",
      "agy",
      "acp",
      "--stdio",
      "--disable-telemetry"
    ]);
  });

  it("supports --add-dir and read-only context-only sessions without :rw repo mounts", () => {
    const baseOptions = {
      image: "system-relay-sandbox:v1",
      reposRoot: "/srv/agent-workspace/repos",
      contextRoot: "/srv/agent-workspace/context",
      uploadedDocsRoot: "/srv/agent-workspace/uploaded_documents"
    };

    const planRepoArgs = buildDockerSandboxArgs(baseOptions, {
      repoName: "new-app",
      mode: "plan",
      attachedResources: [
        { zone: "context", path: "legacy/src/auth", kind: "directory" },
        { zone: "uploaded_documents", path: "specs/prd.md", kind: "file" }
      ]
    });
    expect(planRepoArgs).not.toContain("--approval-mode=plan");
    expect(planRepoArgs).not.toContain("--include-directories");
    expect(planRepoArgs).toContain("agy");
    expect(planRepoArgs).toContain("acp");
    expect(planRepoArgs).toContain("--stdio");
    expect(planRepoArgs).toContain("--disable-telemetry");
    expect(planRepoArgs).toContain("--add-dir");
    expect(planRepoArgs).toContain("/workspace/context/legacy/src/auth");
    expect(planRepoArgs).toContain("/workspace/uploaded_documents/specs");

    const contextOnlyArgs = buildDockerSandboxArgs(baseOptions, {
      repoName: null,
      mode: "execute",
      attachedResources: [
        { zone: "context", path: "legacy/src/payments", kind: "directory" },
        { zone: "uploaded_documents", path: "notes/api.md", kind: "file" }
      ]
    });
    expect(contextOnlyArgs).not.toContain("/srv/agent-workspace/repos:/workspace/repos:rw");
    expect(contextOnlyArgs).not.toContain("/srv/agent-workspace/repos:/workspace/repos:ro");
    expect(contextOnlyArgs).not.toContain("--approval-mode=plan");
    expect(contextOnlyArgs[contextOnlyArgs.indexOf("-w") + 1]).toBe(
      "/workspace/context/legacy/src/payments"
    );
    expect(contextOnlyArgs).toContain("--add-dir");
    expect(contextOnlyArgs).toContain("/workspace/uploaded_documents/notes");
    expect(contextOnlyArgs).not.toContain("../outside");

    const contextWithReadonlyRepoArgs = buildDockerSandboxArgs(baseOptions, {
      repoName: null,
      attachedResources: [{ zone: "repos", path: "wogi-ruby/app", kind: "directory" }]
    });
    expect(contextWithReadonlyRepoArgs).not.toContain(
      "/srv/agent-workspace/repos:/workspace/repos:ro"
    );
    expect(contextWithReadonlyRepoArgs).toContain(
      "/srv/agent-workspace/repos/wogi-ruby:/workspace/repos/wogi-ruby:ro"
    );
    expect(contextWithReadonlyRepoArgs[contextWithReadonlyRepoArgs.indexOf("-w") + 1]).toBe(
      "/workspace/repos/wogi-ruby/app"
    );

    const primaryPlusSecondaryRepoArgs = buildDockerSandboxArgs(baseOptions, {
      repoName: "new-app",
      attachedResources: [
        { zone: "repos", path: "new-app/src", kind: "directory" },
        { zone: "repos", path: "legacy-lib/core", kind: "directory" }
      ]
    });
    expect(primaryPlusSecondaryRepoArgs).toContain(
      "/srv/agent-workspace/repos/new-app:/workspace/repos/new-app:rw"
    );
    expect(primaryPlusSecondaryRepoArgs).toContain(
      "/srv/agent-workspace/repos/legacy-lib:/workspace/repos/legacy-lib:ro"
    );
    expect(primaryPlusSecondaryRepoArgs).not.toContain(
      "/srv/agent-workspace/repos/new-app:/workspace/repos/new-app:ro"
    );
    expect(primaryPlusSecondaryRepoArgs).not.toContain(
      "/srv/agent-workspace/repos:/workspace/repos:rw"
    );
  });

  it("rejects empty, relative, dot-prefixed, and path-traversal repoName or invalid context-only targets", () => {
    const baseOptions = {
      reposRoot: "/srv/agent-workspace/repos",
      contextRoot: "/srv/agent-workspace/context",
      uploadedDocsRoot: "/srv/agent-workspace/uploaded_documents"
    };

    for (const invalidRepo of [
      "",
      "   ",
      " gomoku",
      ".",
      "..",
      ".git",
      ".hidden",
      "a/b",
      "a\\b",
      "../escape",
      "repo\0name"
    ]) {
      expect(() => buildDockerSandboxArgs(baseOptions, invalidRepo)).toThrow();
    }

    expect(() =>
      buildDockerSandboxArgs(baseOptions, { repoName: null, attachedResources: [] })
    ).toThrow(/at least one attached resource/i);
  });

  it("spawns dockerBin via createDockerAcpRuntime and passes container-internal /workspace/repos/<repo> as session/new cwd", async () => {
    const baseDir = makeTempDir("relay-docker-acp-");
    const reposHostDir = path.join(baseDir, "repos");
    const hostRepoPath = path.join(reposHostDir, "gomoku");
    const contextHostDir = path.join(baseDir, "context");
    const uploadsHostDir = path.join(baseDir, "uploaded_documents");
    fs.mkdirSync(path.join(hostRepoPath, ".git"), { recursive: true });
    fs.mkdirSync(contextHostDir, { recursive: true });
    fs.mkdirSync(uploadsHostDir, { recursive: true });

    const argsLogPath = path.join(baseDir, "docker-args.json");
    const fakeDockerBin = createFakeDockerBinary(baseDir, argsLogPath);

    const runtime = createDockerAcpRuntime({
      dockerBin: fakeDockerBin,
      image: "system-relay-sandbox:test",
      network: "relay-net-test",
      proxyUrl: "http://relay-proxy:3128",
      oauthVolume: "relay-oauth-test",
      reposRoot: reposHostDir,
      contextRoot: contextHostDir,
      uploadedDocsRoot: uploadsHostDir,
      uid: 1001,
      gid: 1001,
      memoryLimit: "2g",
      cpus: "1.5",
      pidsLimit: 256
    });

    try {
      const deltas: string[] = [];
      const result = await runtime.runTurn({
        sessionId: "sess-docker-1",
        repoName: "gomoku",
        repoPath: hostRepoPath,
        prompt: "Inspect board logic",
        onDelta(delta) {
          deltas.push(delta);
        }
      });

      const recordedArgs = JSON.parse(fs.readFileSync(argsLogPath, "utf8")) as string[];
      expect(recordedArgs).toContain("run");
      expect(recordedArgs).toContain("--network=relay-net-test");
      expect(recordedArgs).toContain(`${hostRepoPath}:/workspace/repos/gomoku:rw`);
      expect(recordedArgs).not.toContain(`${reposHostDir}:/workspace/repos:rw`);
      expect(recordedArgs.slice(-5)).toEqual([
        "system-relay-sandbox:test",
        "agy",
        "acp",
        "--stdio",
        "--disable-telemetry"
      ]);

      expect(deltas.length).toBeGreaterThan(1);
      expect(result.fullText).toBe(deltas.join(""));
      // ACP session/new must receive the container-internal path, NOT the host repoPath
      expect(result.fullText).toContain("Analyzed workspace (/workspace/repos/gomoku).");
      expect(result.fullText).not.toContain(hostRepoPath);
      expect(result.fullText).toContain("Inspect board logic");
    } finally {
      await runtime.close?.();
    }
  });

  it("rejects invalid repoName and surfaces docker stderr failures in createDockerAcpRuntime", async () => {
    const baseDir = makeTempDir("relay-docker-err-");
    const argsLogPath = path.join(baseDir, "docker-args.json");
    const fakeDockerBin = createFakeDockerBinary(baseDir, argsLogPath, {
      failStderr: "docker daemon error: simulated failure\n",
      exitCode: 125
    });

    const runtime = createDockerAcpRuntime({
      dockerBin: fakeDockerBin,
      image: "system-relay-sandbox:test",
      reposRoot: path.join(baseDir, "repos"),
      contextRoot: path.join(baseDir, "context"),
      uploadedDocsRoot: path.join(baseDir, "uploaded_documents")
    });

    await expect(
      runtime.runTurn({
        sessionId: "sess-bad-repo",
        repoName: "../outside",
        repoPath: "/outside",
        prompt: "hi",
        onDelta() {}
      })
    ).rejects.toThrow();

    await expect(
      runtime.runTurn({
        sessionId: "sess-docker-fail",
        repoName: "valid-repo",
        repoPath: path.join(baseDir, "repos", "valid-repo"),
        prompt: "hi",
        onDelta() {}
      })
    ).rejects.toThrow(/simulated failure/);
  });

  it("loads sandbox config env vars with clean defaults and validates invalid overrides", () => {
    const defaults = loadServerConfig({});
    expect(defaults.sandbox).toEqual({
      dockerBin: "docker",
      image: "system-relay-sandbox:latest",
      network: "system-relay-internal",
      proxyUrl: "http://relay-proxy:3128",
      verifyProxyUrl: "http://relay-proxy:3129",
      oauthVolume: "system-relay-gemini-oauth",
      packageStoreVolume: "system-relay-pnpm-store",
      contextRoot: "./workspace/context",
      uploadedDocsRoot: "./workspace/uploaded_documents",
      uid: 1001,
      gid: 1001,
      memoryLimit: "4g",
      cpus: "2",
      pidsLimit: 1024,
      warmIdleMs: 1_800_000,
      maxWarmSessions: 4
    });

    const custom = loadServerConfig({
      RUNTIME_MODE: "docker-acp",
      DOCKER_BIN: "/usr/local/bin/docker",
      SANDBOX_IMAGE: "ghcr.io/owner/relay-sandbox:1.2.3",
      SANDBOX_NETWORK: "custom-internal-net",
      SANDBOX_PROXY_URL: "http://172.30.0.2:3128",
      SANDBOX_VERIFY_PROXY_URL: "http://172.30.0.2:3129",
      SANDBOX_OAUTH_VOLUME: "/var/lib/relay/gemini-oauth",
      CONTEXT_ROOT: "/srv/agent-workspace/context",
      UPLOADED_DOCS_ROOT: "/srv/agent-workspace/uploaded_documents",
      SANDBOX_UID: "1002",
      SANDBOX_GID: "1003",
      SANDBOX_MEMORY: "4g",
      SANDBOX_CPUS: "2",
      SANDBOX_PIDS_LIMIT: "512",
      SANDBOX_WARM_IDLE_MS: "0",
      SANDBOX_MAX_WARM_SESSIONS: "6"
    });

    expect(custom.runtimeMode).toBe("docker-acp");
    expect(custom.sandbox).toEqual({
      dockerBin: "/usr/local/bin/docker",
      image: "ghcr.io/owner/relay-sandbox:1.2.3",
      network: "custom-internal-net",
      proxyUrl: "http://172.30.0.2:3128",
      verifyProxyUrl: "http://172.30.0.2:3129",
      oauthVolume: "/var/lib/relay/gemini-oauth",
      packageStoreVolume: "system-relay-pnpm-store",
      contextRoot: "/srv/agent-workspace/context",
      uploadedDocsRoot: "/srv/agent-workspace/uploaded_documents",
      uid: 1002,
      gid: 1003,
      memoryLimit: "4g",
      cpus: "2",
      pidsLimit: 512,
      warmIdleMs: 0,
      maxWarmSessions: 6
    });

    expect(() => loadServerConfig({ SANDBOX_UID: "0" })).toThrow(/SANDBOX_UID/);
    expect(() => loadServerConfig({ SANDBOX_GID: "abc" })).toThrow(/SANDBOX_GID/);
    expect(() => loadServerConfig({ SANDBOX_PIDS_LIMIT: "-5" })).toThrow(/SANDBOX_PIDS_LIMIT/);
    expect(() => loadServerConfig({ SANDBOX_CPUS: "0" })).toThrow(/SANDBOX_CPUS/);
    expect(() => loadServerConfig({ SANDBOX_MEMORY: "unlimited" })).toThrow(/SANDBOX_MEMORY/);
    expect(() => loadServerConfig({ SANDBOX_PROXY_URL: "not-a-url" })).toThrow(/SANDBOX_PROXY_URL/);
    expect(() => loadServerConfig({ SANDBOX_WARM_IDLE_MS: "-1" })).toThrow(/SANDBOX_WARM_IDLE_MS/);
    expect(() => loadServerConfig({ SANDBOX_MAX_WARM_SESSIONS: "0" })).toThrow(
      /SANDBOX_MAX_WARM_SESSIONS/
    );
  });

  it("wires createRelayApp to select docker-acp vs fake-acp while validating host repos and passing container cwd", async () => {
    const baseDir = makeTempDir("relay-app-docker-mode-");
    const reposRoot = path.join(baseDir, "repos");
    const contextRoot = path.join(baseDir, "context");
    const uploadsRoot = path.join(baseDir, "uploaded_documents");
    const hostRepoDir = path.join(reposRoot, "english-app");
    fs.mkdirSync(path.join(hostRepoDir, ".git"), { recursive: true });
    fs.mkdirSync(path.join(contextRoot, "legacy"), { recursive: true });
    fs.mkdirSync(uploadsRoot, { recursive: true });

    const argsLogPath = path.join(baseDir, "app-docker-args.json");
    const fakeDockerBin = createFakeDockerBinary(baseDir, argsLogPath);

    const authHeaders = { "Tailscale-User-Login": "owner@example.com" };

    // 1. docker-acp mode via createRelayApp
    const dockerConfig = loadServerConfig({
      RUNTIME_MODE: "docker-acp",
      ALLOWED_TAILSCALE_USER: "owner@example.com",
      REPOS_ROOT: reposRoot,
      CONTEXT_ROOT: contextRoot,
      UPLOADED_DOCS_ROOT: uploadsRoot,
      DOCKER_BIN: fakeDockerBin,
      SANDBOX_IMAGE: "relay-sandbox:ci",
      SANDBOX_NETWORK: "relay-internal-ci",
      SANDBOX_PROXY_URL: "http://relay-proxy:3128"
    });
    const dockerDb = createDatabase(":memory:");
    try {
      // Repo image/services docker calls would land in the same args log; this test is about the runtime.
      const dockerApp = createRelayApp({ config: dockerConfig, db: dockerDb, repoImageDocker: null, repoServicesDocker: null });

      const healthRes = await dockerApp.request("/api/health", { headers: authHeaders });
      expect(healthRes.status).toBe(200);
      await expect(healthRes.json()).resolves.toMatchObject({
        status: "ok",
        runtimeMode: "docker-acp"
      });

      const sessionRes = await dockerApp.request("/api/sessions", {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({
          repoName: "english-app",
          mode: "plan",
          attachedResources: [{ zone: "context", path: "legacy" }]
        })
      });
      expect(sessionRes.status).toBe(201);
      const { session } = (await sessionRes.json()) as { session: { id: string } };

      const sseRes = await dockerApp.request(`/api/sessions/${session.id}/events`, {
        headers: authHeaders
      });
      expect(sseRes.status).toBe(200);
      const sseReader = sseRes.body!.getReader();

      const msgRes = await dockerApp.request(`/api/sessions/${session.id}/messages`, {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "Check sandbox wiring" })
      });
      expect(msgRes.status).toBe(202);
      const msgPayload = (await msgRes.json()) as {
        status: string;
        userMessage: { content: string };
      };
      expect(msgPayload.status).toBe("accepted");
      expect(msgPayload.userMessage.content).toBe("Check sandbox wiring");

      // Drain SSE until turn_done frame appears
      const decoder = new TextDecoder();
      let sseText = "";
      while (!sseText.includes('"type":"turn_done"')) {
        const { done, value } = await sseReader.read();
        if (done) break;
        sseText += decoder.decode(value, { stream: true });
      }
      await sseReader.cancel();
      expect(sseText).toContain("/workspace/repos/english-app");
      expect(sseText).toContain("/workspace/context/legacy");
      expect(sseText).not.toContain(reposRoot);

      const recordedArgs = JSON.parse(fs.readFileSync(argsLogPath, "utf8")) as string[];
      expect(recordedArgs).toContain("--cap-drop=ALL");
      expect(recordedArgs).toContain("--read-only");
      expect(recordedArgs).toContain(`${hostRepoDir}:/workspace/repos/english-app:rw`);
      expect(recordedArgs).not.toContain(`${reposRoot}:/workspace/repos:rw`);
      expect(recordedArgs).toContain(`${contextRoot}:/workspace/context:ro`);
      expect(recordedArgs).toContain(`${uploadsRoot}:/workspace/uploaded_documents:ro`);
      expect(recordedArgs).not.toContain("--approval-mode=plan");
      expect(recordedArgs).not.toContain("--include-directories");
      expect(recordedArgs.slice(-9)).toEqual([
        "relay-sandbox:ci",
        "agy",
        "acp",
        "--stdio",
        "--disable-telemetry",
        "--add-dir",
        "/workspace/context/legacy",
        "--add-dir",
        "/workspace/outputs"
      ]);

      // Host resolveRepoPath still gates turns if the host repo disappears
      fs.rmSync(hostRepoDir, { recursive: true, force: true });
      const missingRepoMsg = await dockerApp.request(`/api/sessions/${session.id}/messages`, {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "Should fail host validation" })
      });
      expect(missingRepoMsg.status).toBe(400);
    } finally {
      dockerDb.close();
    }

    // 2. fake-acp mode via createRelayApp still uses host repo path and skips dockerBin
    fs.mkdirSync(path.join(hostRepoDir, ".git"), { recursive: true });
    const fakeArgsLogPath = path.join(baseDir, "should-not-exist-docker-args.json");
    const unusedDockerBin = createFakeDockerBinary(baseDir, fakeArgsLogPath);
    const fakeConfig = loadServerConfig({
      RUNTIME_MODE: "fake-acp",
      ALLOWED_TAILSCALE_USER: "owner@example.com",
      REPOS_ROOT: reposRoot,
      DOCKER_BIN: unusedDockerBin
    });
    const fakeDb = createDatabase(":memory:");
    try {
      const fakeApp = createRelayApp({ config: fakeConfig, db: fakeDb });
      const sessionRes = await fakeApp.request("/api/sessions", {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ repoName: "english-app" })
      });
      const { session } = (await sessionRes.json()) as { session: { id: string } };

      const sseRes = await fakeApp.request(`/api/sessions/${session.id}/events`, {
        headers: authHeaders
      });
      const sseReader = sseRes.body!.getReader();

      const msgRes = await fakeApp.request(`/api/sessions/${session.id}/messages`, {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "Check fake mode" })
      });
      expect(msgRes.status).toBe(202);

      const decoder = new TextDecoder();
      let sseText = "";
      while (!sseText.includes('"type":"turn_done"')) {
        const { done, value } = await sseReader.read();
        if (done) break;
        sseText += decoder.decode(value, { stream: true });
      }
      await sseReader.cancel();
      expect(sseText).toContain(fs.realpathSync(hostRepoDir));
      expect(fs.existsSync(fakeArgsLogPath)).toBe(false);
    } finally {
      fakeDb.close();
    }
  });

  it("mounts configured read-only skills into /home/relay-agent/.gemini/config/skills, omits absent skills dirs, and discovers valid skills cleanly", () => {
    const baseDir = makeTempDir("relay-skills-mount-");
    const reposRoot = path.join(baseDir, "repos");
    const skillsRoot = path.join(baseDir, "skills");
    const outsideSkillDir = path.join(baseDir, "outside-skill");

    fs.mkdirSync(path.join(reposRoot, "alpha", ".git"), { recursive: true });
    fs.mkdirSync(path.join(skillsRoot, "tdd"), { recursive: true });
    fs.writeFileSync(
      path.join(skillsRoot, "tdd", "SKILL.md"),
      "---\nname: tdd\ndescription: Test-driven workflow for agents\n---\nBody"
    );
    fs.mkdirSync(path.join(skillsRoot, ".hidden-skill"), { recursive: true });
    fs.writeFileSync(path.join(skillsRoot, ".hidden-skill", "SKILL.md"), "# hidden\n");
    fs.mkdirSync(path.join(skillsRoot, "no-md"), { recursive: true });
    fs.mkdirSync(outsideSkillDir, { recursive: true });
    fs.writeFileSync(path.join(outsideSkillDir, "SKILL.md"), "# escaped\n");
    fs.symlinkSync(outsideSkillDir, path.join(skillsRoot, "escaped-link"));

    expect(discoverSkills(undefined)).toEqual([]);
    expect(discoverSkills(path.join(baseDir, "missing-skills"))).toEqual([]);
    expect(discoverSkills(skillsRoot)).toEqual([
      { name: "tdd", description: "Test-driven workflow for agents" }
    ]);

    const configured = loadServerConfig({ SANDBOX_SKILLS_ROOT: skillsRoot });
    expect(configured.sandbox.skillsRoot).toBe(skillsRoot);

    const argsWithSkills = buildDockerSandboxArgs(
      {
        reposRoot,
        contextRoot: path.join(baseDir, "context"),
        uploadedDocsRoot: path.join(baseDir, "uploaded_documents"),
        skillsRoot
      },
      "alpha"
    );
    expect(argsWithSkills).toContain(
      `${skillsRoot}:/home/relay-agent/.gemini/config/skills:ro`
    );

    const missingSkillsRoot = path.join(baseDir, "does-not-exist-skills");
    const argsLogPath = path.join(baseDir, "no-skills-docker-args.json");
    const fakeDockerBin = createFakeDockerBinary(baseDir, argsLogPath);
    const runtimeWithoutSkills = createDockerAcpRuntime({
      dockerBin: fakeDockerBin,
      reposRoot,
      contextRoot: path.join(baseDir, "context"),
      uploadedDocsRoot: path.join(baseDir, "uploaded_documents"),
      skillsRoot: missingSkillsRoot,
      warmIdleMs: 0
    });
    expect(runtimeWithoutSkills).toBeDefined();

    // Ensure buildDockerSandboxArgs never passes --model, --effort, or host GITHUB_PAT to sandbox
    expect(argsWithSkills).not.toContain("--model");
    expect(argsWithSkills).not.toContain("--effort");

    const priorPat = process.env.GITHUB_PAT;
    process.env.GITHUB_PAT = "github_pat_never_leak_to_sandbox_999";
    try {
      const cfgWithPat = loadServerConfig({ GITHUB_PAT: process.env.GITHUB_PAT });
      const argsWithPatHost = buildDockerSandboxArgs(
        { ...cfgWithPat.sandbox, reposRoot: cfgWithPat.reposRoot },
        "alpha"
      );
      expect(argsWithPatHost.join(" ")).not.toContain("GITHUB_PAT");
      expect(argsWithPatHost.join(" ")).not.toContain("github_pat_never_leak_to_sandbox_999");
    } finally {
      if (priorPat === undefined) {
        delete process.env.GITHUB_PAT;
      } else {
        process.env.GITHUB_PAT = priorPat;
      }
    }
  });

  it("injects SANDBOX_GH_TOKEN into child env as GH_TOKEN without placing the secret in docker args or reusing GITHUB_PAT", async () => {
    const baseDir = makeTempDir("relay-gh-sandbox-");
    const reposRoot = path.join(baseDir, "repos");
    fs.mkdirSync(path.join(reposRoot, "alpha", ".git"), { recursive: true });

    const hostOnlyConfig = loadServerConfig({ GITHUB_PAT: "host_pat_should_not_leak" });
    expect(hostOnlyConfig.sandbox.ghToken).toBeUndefined();

    const argsWithoutGh = buildDockerSandboxArgs(
      { ...hostOnlyConfig.sandbox, reposRoot },
      "alpha"
    );
    expect(argsWithoutGh).not.toContain("GH_TOKEN");

    const sandboxCfg = loadServerConfig({
      GITHUB_PAT: "host_pat_should_not_leak",
      SANDBOX_GH_TOKEN: "sandbox_pat_secret_123"
    });
    expect(sandboxCfg.sandbox.ghToken).toBe("sandbox_pat_secret_123");

    const argsWithGh = buildDockerSandboxArgs({ ...sandboxCfg.sandbox, reposRoot }, "alpha");
    expect(argsWithGh).toEqual(
      expect.arrayContaining([
        "-e",
        "GH_TOKEN",
        "GH_PROMPT_DISABLED=1",
        "GH_NO_UPDATE_NOTIFIER=1",
        "GIT_TERMINAL_PROMPT=0",
        "GIT_CONFIG_COUNT=2",
        "GIT_CONFIG_KEY_1=credential.https://github.com.helper",
        "GIT_CONFIG_VALUE_1=!gh auth git-credential"
      ])
    );
    expect(argsWithoutGh.join(" ")).not.toContain("GIT_CONFIG_COUNT");
    expect(argsWithGh.join(" ")).not.toContain("sandbox_pat_secret_123");
    expect(argsWithGh.join(" ")).not.toContain("host_pat_should_not_leak");

    const argsLogPath = path.join(baseDir, "gh-docker-args.json");
    const envLogPath = path.join(baseDir, "gh-docker-env.json");
    const fakeDockerBin = createFakeDockerBinary(baseDir, argsLogPath, { envLogPath });

    const runtime = createDockerAcpRuntime({
      dockerBin: fakeDockerBin,
      reposRoot,
      contextRoot: path.join(baseDir, "context"),
      uploadedDocsRoot: path.join(baseDir, "uploaded_documents"),
      ghToken: "sandbox_pat_secret_123",
      warmIdleMs: 0
    });

    await runtime.runTurn({
      sessionId: "sess-gh-1",
      repoPath: path.join(reposRoot, "alpha"),
      repoName: "alpha",
      prompt: "Check gh",
      mode: "plan",
      attachedResources: [],
      priorMessages: [],
      onDelta() {}
    });

    const recordedArgs = JSON.parse(fs.readFileSync(argsLogPath, "utf8")) as string[];
    expect(recordedArgs).toContain("GH_TOKEN");
    expect(recordedArgs.join(" ")).not.toContain("sandbox_pat_secret_123");

    const recordedEnv = JSON.parse(fs.readFileSync(envLogPath, "utf8")) as {
      GH_TOKEN: string | null;
    };
    expect(recordedEnv.GH_TOKEN).toBe("sandbox_pat_secret_123");
  });

  it("mounts only the active session attachments directory read-only when configured", () => {
    const baseDir = makeTempDir("relay-sandbox-attachments-");
    const reposRoot = path.join(baseDir, "repos");
    fs.mkdirSync(path.join(reposRoot, "alpha"), { recursive: true });
    const attachmentsRoot = path.join(baseDir, "session_attachments");

    const args = buildDockerSandboxArgs(
      {
        reposRoot,
        sessionAttachmentsRoot: attachmentsRoot
      },
      {
        sessionId: "sess-img-99",
        repoName: "alpha",
        mode: "plan"
      }
    );

    const expectedHostDir = path.join(path.resolve(attachmentsRoot), "sess-img-99");
    expect(fs.existsSync(expectedHostDir)).toBe(true);
    expect(args).toEqual(
      expect.arrayContaining([`${expectedHostDir}:/workspace/session_attachments:ro`])
    );

    expect(() =>
      buildDockerSandboxArgs(
        {
          reposRoot,
          sessionAttachmentsRoot: attachmentsRoot
        },
        {
          sessionId: "../escape",
          repoName: "alpha",
          mode: "plan"
        }
      )
    ).toThrow(/Invalid sessionId/);
  });

  it("mounts the relay broker socket read-only and forwards RELAY_BROKER_TOKEN via env only (plan 28)", async () => {
    const baseDir = makeTempDir("relay-sandbox-broker-");
    const reposRoot = path.join(baseDir, "repos");
    fs.mkdirSync(path.join(reposRoot, "alpha"), { recursive: true });

    const cfgOff = loadServerConfig({ RELAY_BROKER_ADMIN_REPOS: "alpha" });
    expect(cfgOff.broker).toBeUndefined();
    expect(cfgOff.sandbox.brokerVolume).toBeUndefined();

    const cfgDisabledVol = loadServerConfig({
      RELAY_BROKER_SOCKET: "/run/relay-broker/broker.sock",
      SANDBOX_BROKER_VOLUME: "off",
      RELAY_BROKER_ADMIN_REPOS: "alpha, system-relay-agent, alpha"
    });
    expect(cfgDisabledVol.broker?.adminRepos).toEqual(["alpha", "system-relay-agent"]);
    expect(cfgDisabledVol.sandbox.brokerVolume).toBeNull();

    expect(() =>
      loadServerConfig({
        RELAY_BROKER_SOCKET: "/run/relay-broker/broker.sock",
        RELAY_BROKER_ADMIN_REPOS: "../escape"
      })
    ).toThrow();

    const cfgOn = loadServerConfig({
      RELAY_BROKER_SOCKET: "/run/relay-broker/broker.sock"
    });
    expect(cfgOn.sandbox.brokerVolume).toBe("system-relay-agent-broker");

    const brokerIdentity = createBrokerIdentity(cfgOn.broker!.secret);
    const expectedBearer = brokerIdentity.bearerFor("sess-broker-1");

    const argsWithBroker = buildDockerSandboxArgs(
      {
        ...cfgOn.sandbox,
        reposRoot,
        brokerIdentity
      },
      { sessionId: "sess-broker-1", repoName: "alpha", mode: "plan" }
    );
    expect(argsWithBroker).toEqual(
      expect.arrayContaining([
        "-v",
        "system-relay-agent-broker:/run/relay-broker:ro",
        "-e",
        "RELAY_BROKER_SOCKET=/run/relay-broker/broker.sock",
        "-e",
        "RELAY_BROKER_TOKEN"
      ])
    );
    expect(argsWithBroker.join(" ")).not.toContain(expectedBearer);

    const argsDisabled = buildDockerSandboxArgs(
      {
        ...cfgDisabledVol.sandbox,
        reposRoot,
        brokerIdentity
      },
      { sessionId: "sess-broker-1", repoName: "alpha", mode: "plan" }
    );
    expect(argsDisabled.join(" ")).not.toContain("/run/relay-broker");
    expect(argsDisabled.join(" ")).not.toContain("RELAY_BROKER_TOKEN");

    const argsLogPath = path.join(baseDir, "broker-docker-args.json");
    const envLogPath = path.join(baseDir, "broker-docker-env.json");
    const fakeDockerBin = createFakeDockerBinary(baseDir, argsLogPath, { envLogPath });

    const runtime = createDockerAcpRuntime({
      dockerBin: fakeDockerBin,
      reposRoot,
      contextRoot: path.join(baseDir, "context"),
      uploadedDocsRoot: path.join(baseDir, "uploaded_documents"),
      brokerVolume: "system-relay-agent-broker",
      brokerIdentity,
      warmIdleMs: 0
    });

    await runtime.runTurn({
      sessionId: "sess-broker-1",
      repoPath: path.join(reposRoot, "alpha"),
      repoName: "alpha",
      prompt: "Check broker",
      mode: "plan",
      attachedResources: [],
      priorMessages: [],
      onDelta() {}
    });

    const recordedArgs = JSON.parse(fs.readFileSync(argsLogPath, "utf8")) as string[];
    expect(recordedArgs).toContain("RELAY_BROKER_TOKEN");
    expect(recordedArgs.join(" ")).not.toContain(expectedBearer);

    const recordedEnv = JSON.parse(fs.readFileSync(envLogPath, "utf8")) as {
      RELAY_BROKER_TOKEN: string | null;
    };
    expect(recordedEnv.RELAY_BROKER_TOKEN).toBe(expectedBearer);
  });
});
