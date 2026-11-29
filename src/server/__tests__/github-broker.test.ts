import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  GitCommitResponse,
  GitFetchResponse,
  GitHubBrokerStatusResponse,
  GitPullResponse,
  GitPushResponse,
  UpsertPullRequestResponse
} from "../../shared/chat.js";
import { createRelayApp } from "../app.js";
import { loadServerConfig, type ServerConfig } from "../config.js";
import { createDatabase } from "../db.js";
import {
  clearGitFetchCache,
  fetchRepoRemote,
  GitHubBrokerError,
  type GitHubFetchTransport,
  parseGitHubRemoteUrl,
  pushRepoBranch,
  redactCredentials
} from "../githubBroker.js";

const AUTH_HEADERS = {
  "Tailscale-User-Login": "owner@example.com"
};

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runGit(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Relay Test",
      GIT_AUTHOR_EMAIL: "relay@example.com",
      GIT_COMMITTER_NAME: "Relay Test",
      GIT_COMMITTER_EMAIL: "relay@example.com",
      GIT_TERMINAL_PROMPT: "0"
    },
    encoding: "utf8"
  });
}

function createTestConfig(reposRoot: string, pat?: string): ServerConfig {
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
    github: {
      ...(pat ? { pat } : {}),
      apiBaseUrl: "https://api.github.com",
      authorName: "System Relay Agent",
      authorEmail: "relay@local"
    }
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Host GitHub Action Broker", () => {
  it("parses GitHub remote URLs, loads GITHUB_PAT only in ServerConfig, and redacts credentials", () => {
    expect(parseGitHubRemoteUrl("https://github.com/kp8997/system-relay-agent.git")).toEqual({
      owner: "kp8997",
      repo: "system-relay-agent"
    });
    expect(parseGitHubRemoteUrl("git@github.com:kp8997/system-relay-agent.git")).toEqual({
      owner: "kp8997",
      repo: "system-relay-agent"
    });
    expect(parseGitHubRemoteUrl("/tmp/bare.git")).toBeNull();

    const pat = "github_pat_secret_1234567890abcdef";
    const cfg = loadServerConfig({ GITHUB_PAT: pat });
    expect(cfg.github.pat).toBe(pat);

    const basic = Buffer.from(`x-access-token:${pat}`, "utf8").toString("base64");
    const dirty = `fatal: Authorization: Basic ${basic} failed for ${pat}`;
    const cleaned = redactCredentials(dirty, pat);
    expect(cleaned).not.toContain(pat);
    expect(cleaned).not.toContain(basic);
  });

  it("commits safe changes excluding .env dotfiles and pushes feature branch to a real local bare Git remote behind Tier-2 confirmation", async () => {
    const baseDir = makeTempDir("relay-gh-bare-");
    const reposRoot = path.join(baseDir, "repos");
    const repoDir = path.join(reposRoot, "alpha");
    const remoteDir = path.join(baseDir, "origin.git");

    fs.mkdirSync(repoDir, { recursive: true });
    runGit(repoDir, ["init", "-b", "main"]);
    fs.writeFileSync(path.join(repoDir, "README.md"), "# Alpha\n", "utf8");
    runGit(repoDir, ["add", "."]);
    runGit(repoDir, ["commit", "-m", "Initial main commit"]);

    runGit(baseDir, ["init", "--bare", remoteDir]);
    runGit(repoDir, ["remote", "add", "origin", remoteDir]);
    runGit(repoDir, ["push", "-u", "origin", "main"]);

    // Checkout feature branch and make local edits + untracked .env secret
    runGit(repoDir, ["checkout", "-b", "feat/mobile-diff"]);
    fs.writeFileSync(path.join(repoDir, "feature.ts"), "export const ok = true;\n", "utf8");
    fs.writeFileSync(path.join(repoDir, ".env"), "SECRET_KEY=do_not_commit\n", "utf8");

    const db = createDatabase(":memory:");
    const app = createRelayApp({ config: createTestConfig(reposRoot), db });

    try {
      const statusRes = await app.request("/api/repos/alpha/github/status", {
        headers: AUTH_HEADERS
      });
      expect(statusRes.status).toBe(200);
      const statusBody = (await statusRes.json()) as GitHubBrokerStatusResponse;
      expect(statusBody.branch).toBe("feat/mobile-diff");
      expect(statusBody.canCommit).toBe(true);
      expect(statusBody.canPush).toBe(true);
      expect(statusBody.configured).toBe(false);

      // Missing confirmTier2 -> 403
      const unconfirmedCommit = await app.request("/api/repos/alpha/github/commit", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ message: "feat: add feature.ts", confirmTier2: false })
      });
      expect(unconfirmedCommit.status).toBe(403);

      // Tier-2 confirmed commit -> commits feature.ts while ignoring .env
      const commitRes = await app.request("/api/repos/alpha/github/commit", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ message: "feat: add feature.ts", confirmTier2: true })
      });
      expect(commitRes.status).toBe(200);
      const commitBody = (await commitRes.json()) as GitCommitResponse;
      expect(commitBody.shortHash).toMatch(/^[0-9a-f]{7}$/);
      expect(commitBody.status.clean).toBe(true);

      const committedFiles = runGit(repoDir, ["show", "--name-only", "--format=", "HEAD"]);
      expect(committedFiles).toContain("feature.ts");
      expect(committedFiles).not.toContain(".env");

      // Unconfirmed push -> 403
      const unconfirmedPush = await app.request("/api/repos/alpha/github/push", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ remote: "origin", confirmTier2: false })
      });
      expect(unconfirmedPush.status).toBe(403);

      // Confirmed push -> lands in bare remote
      const pushRes = await app.request("/api/repos/alpha/github/push", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ remote: "origin", setUpstream: true, confirmTier2: true })
      });
      expect(pushRes.status).toBe(200);
      const pushBody = (await pushRes.json()) as GitPushResponse;
      expect(pushBody.branch).toBe("feat/mobile-diff");

      const bareBranches = runGit(remoteDir, ["branch", "--list"]);
      expect(bareBranches).toContain("feat/mobile-diff");
    } finally {
      db.close();
    }
  });

  it("gates PR creation/updates via injectable GitHub transport, blocks active turns with 409, and redacts PAT errors", async () => {
    const baseDir = makeTempDir("relay-gh-pr-");
    const reposRoot = path.join(baseDir, "repos");
    const repoDir = path.join(reposRoot, "alpha");
    const secretPat = "github_pat_TEST_SECRET_VALUE_987654";

    fs.mkdirSync(repoDir, { recursive: true });
    runGit(repoDir, ["init", "-b", "main"]);
    fs.writeFileSync(path.join(repoDir, "index.ts"), "export {};\n", "utf8");
    runGit(repoDir, ["add", "."]);
    runGit(repoDir, ["commit", "-m", "Init"]);
    runGit(repoDir, ["remote", "add", "origin", "https://github.com/kp8997/alpha.git"]);
    runGit(repoDir, ["checkout", "-b", "phase-3-feature"]);

    const requests: Array<{ method: string; url: string; auth?: string; body?: string }> = [];
    let openPrs: Array<{
      number: number;
      title: string;
      body: string;
      state: string;
      html_url: string;
      head: { ref: string };
      base: { ref: string };
      draft: boolean;
    }> = [];
    let forceUpstreamError = false;

    const transport: GitHubFetchTransport = async (url, init) => {
      requests.push({
        method: init.method,
        url,
        auth: init.headers.Authorization,
        body: init.body
      });
      if (forceUpstreamError) {
        return {
          status: 401,
          json: async () => ({ message: "Bad credentials" }) as unknown as never,
          text: async () => `Upstream rejected token ${secretPat}`
        };
      }
      if (init.method === "GET") {
        return {
          status: 200,
          json: async () => openPrs as unknown as never,
          text: async () => JSON.stringify(openPrs)
        };
      }
      if (init.method === "POST") {
        const created = {
          number: 42,
          title: "Phase 3 PR",
          body: "Automated PR",
          state: "open",
          html_url: "https://github.com/kp8997/alpha/pull/42",
          head: { ref: "phase-3-feature" },
          base: { ref: "main" },
          draft: false
        };
        openPrs = [created];
        return {
          status: 201,
          json: async () => created as unknown as never,
          text: async () => JSON.stringify(created)
        };
      }
      const patched = {
        number: 42,
        title: "Updated Phase 3 PR",
        body: "Updated summary",
        state: "open",
        html_url: "https://github.com/kp8997/alpha/pull/42",
        head: { ref: "phase-3-feature" },
        base: { ref: "main" },
        draft: false
      };
      return {
        status: 200,
        json: async () => patched as unknown as never,
        text: async () => JSON.stringify(patched)
      };
    };

    const db = createDatabase(":memory:");
    const appWithPat = createRelayApp({
      config: createTestConfig(reposRoot, secretPat),
      db,
      githubTransport: transport
    });

    try {
      // Missing PAT rejects PR & remote GitHub HTTPS push with 503
      const noPatDb = createDatabase(":memory:");
      const appNoPat = createRelayApp({
        config: createTestConfig(reposRoot),
        db: noPatDb,
        githubTransport: transport
      });
      try {
        const missingPatPr = await appNoPat.request("/api/repos/alpha/github/pr", {
          method: "POST",
          headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
          body: JSON.stringify({ title: "Test PR", confirmTier2: true })
        });
        expect(missingPatPr.status).toBe(503);
        await expect(
          pushRepoBranch(reposRoot, "alpha", { confirmTier2: true })
        ).rejects.toMatchObject({
          code: "github_not_configured",
          status: 503
        } satisfies Partial<GitHubBrokerError>);
      } finally {
        noPatDb.close();
      }

      // Create PR behind Tier-2 confirmation
      const createPrRes = await appWithPat.request("/api/repos/alpha/github/pr", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({
          title: "Phase 3 PR",
          body: "Automated PR",
          base: "main",
          confirmTier2: true
        })
      });
      expect(createPrRes.status).toBe(200);
      const createdBody = (await createPrRes.json()) as UpsertPullRequestResponse;
      expect(createdBody.action).toBe("created");
      expect(createdBody.pullRequest.number).toBe(42);
      expect(requests.at(-1)?.auth).toBe(`Bearer ${secretPat}`);

      // Second call updates open PR #42
      const updatePrRes = await appWithPat.request("/api/repos/alpha/github/pr", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({
          title: "Updated Phase 3 PR",
          body: "Updated summary",
          base: "main",
          confirmTier2: true
        })
      });
      expect(updatePrRes.status).toBe(200);
      const updatedBody = (await updatePrRes.json()) as UpsertPullRequestResponse;
      expect(updatedBody.action).toBe("updated");
      expect(updatedBody.pullRequest.title).toBe("Updated Phase 3 PR");

      // Upstream error redacts PAT cleanly
      forceUpstreamError = true;
      const errRes = await appWithPat.request("/api/repos/alpha/github/pr", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Should fail", confirmTier2: true })
      });
      expect(errRes.status).toBe(502);
      const errText = await errRes.text();
      expect(errText).not.toContain(secretPat);
      expect(errText).toContain("[REDACTED_PAT]");
      forceUpstreamError = false;

      // Active turn blocks commit/push/pr with 409 conflict
      const createSessionRes = await appWithPat.request("/api/sessions", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ repoName: "alpha" })
      });
      const { session } = (await createSessionRes.json()) as { session: { id: string } };
      await appWithPat.request(`/api/sessions/${session.id}/messages`, {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "[[SLOW_CANCEL]" })
      });
      const busyPr = await appWithPat.request("/api/repos/alpha/github/pr", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Blocked while active", confirmTier2: true })
      });
      expect(busyPr.status).toBe(409);

      await appWithPat.request(`/api/sessions/${session.id}/cancel`, {
        method: "POST",
        headers: AUTH_HEADERS
      });
    } finally {
      db.close();
    }
  });

  it("treats a repo without the remote as nothing to fetch, not an error", async () => {
    clearGitFetchCache();
    const baseDir = makeTempDir("relay-gh-noremote-");
    const reposRoot = path.join(baseDir, "repos");
    const repoDir = path.join(reposRoot, "sandbox-test");
    fs.mkdirSync(repoDir, { recursive: true });
    runGit(repoDir, ["init", "-b", "master"]);
    fs.writeFileSync(path.join(repoDir, "throttle.js"), "export {};\n", "utf8");
    runGit(repoDir, ["add", "."]);
    runGit(repoDir, ["commit", "-m", "init"]);

    const res = await fetchRepoRemote(reposRoot, "sandbox-test", { force: true });
    expect(res).toMatchObject({ fetched: false, noRemote: true, lastFetchedAt: null });
    expect(res.status.clean).toBe(true);
  });

  it("supports TTL-throttled host git fetch, coalesces concurrent fetches, fast-forward pulls clean branches, and blocks dirty/diverged/active-turn pulls with 409", async () => {
    clearGitFetchCache();
    const baseDir = makeTempDir("relay-gh-sync-");
    const reposRoot = path.join(baseDir, "repos");
    const repoDir = path.join(reposRoot, "alpha");
    const peerDir = path.join(baseDir, "peer");
    const remoteDir = path.join(baseDir, "origin.git");

    fs.mkdirSync(repoDir, { recursive: true });
    runGit(repoDir, ["init", "-b", "main"]);
    fs.writeFileSync(path.join(repoDir, "README.md"), "# v1\n", "utf8");
    runGit(repoDir, ["add", "."]);
    runGit(repoDir, ["commit", "-m", "v1"]);

    runGit(baseDir, ["init", "--bare", remoteDir]);
    runGit(repoDir, ["remote", "add", "origin", remoteDir]);
    runGit(repoDir, ["push", "-u", "origin", "main"]);

    // Second clone pushes v2 upstream
    runGit(baseDir, ["clone", remoteDir, peerDir]);
    runGit(peerDir, ["checkout", "main"]);
    fs.writeFileSync(path.join(peerDir, "README.md"), "# v2\n", "utf8");
    runGit(peerDir, ["add", "."]);
    runGit(peerDir, ["commit", "-m", "v2 from peer"]);
    runGit(peerDir, ["push", "origin", "main"]);

    const db = createDatabase(":memory:");
    const app = createRelayApp({ config: createTestConfig(reposRoot), db });

    try {
      // Concurrent TTL fetch coalesces and detects behind=1
      const [r1, r2] = await Promise.all([
        fetchRepoRemote(reposRoot, "alpha"),
        fetchRepoRemote(reposRoot, "alpha")
      ]);
      expect(r1.fetched).toBe(true);
      expect(r2.fetched).toBe(true);
      expect(r1.status.behind).toBe(1);

      // Push v3 upstream; unforced fetch within TTL returns cached=true
      fs.writeFileSync(path.join(peerDir, "README.md"), "# v3\n", "utf8");
      runGit(peerDir, ["add", "."]);
      runGit(peerDir, ["commit", "-m", "v3 from peer"]);
      runGit(peerDir, ["push", "origin", "main"]);

      const cachedFetchRes = await app.request("/api/repos/alpha/git/fetch", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({})
      });
      expect(cachedFetchRes.status).toBe(200);
      const cachedFetch = (await cachedFetchRes.json()) as GitFetchResponse;
      expect(cachedFetch.cached).toBe(true);
      expect(cachedFetch.status.behind).toBe(1);

      // Force fetch bypasses TTL and sees behind=2
      const forceFetchRes = await app.request("/api/repos/alpha/git/fetch", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ force: true })
      });
      expect(forceFetchRes.status).toBe(200);
      const forced = (await forceFetchRes.json()) as GitFetchResponse;
      expect(forced.cached).toBe(false);
      expect(forced.fetched).toBe(true);
      expect(forced.status.behind).toBe(2);

      // Dirty working tree blocks pull with 409 without clobbering uncommitted edits
      fs.writeFileSync(path.join(repoDir, "dirty.txt"), "uncommitted\n", "utf8");
      const dirtyPull = await app.request("/api/repos/alpha/git/pull", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({})
      });
      expect(dirtyPull.status).toBe(409);
      fs.unlinkSync(path.join(repoDir, "dirty.txt"));

      // Clean fast-forward pull updates HEAD to v3
      const cleanPullRes = await app.request("/api/repos/alpha/git/pull", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({})
      });
      expect(cleanPullRes.status).toBe(200);
      const cleanPull = (await cleanPullRes.json()) as GitPullResponse;
      expect(cleanPull.updated).toBe(true);
      expect(cleanPull.status.behind).toBe(0);
      expect(fs.readFileSync(path.join(repoDir, "README.md"), "utf8")).toBe("# v3\n");

      // Diverged branches -> 409 Conflict cleanly
      fs.writeFileSync(path.join(peerDir, "peer.txt"), "peer\n", "utf8");
      runGit(peerDir, ["add", "."]);
      runGit(peerDir, ["commit", "-m", "peer diverge"]);
      runGit(peerDir, ["push", "origin", "main"]);

      fs.writeFileSync(path.join(repoDir, "local.txt"), "local\n", "utf8");
      runGit(repoDir, ["add", "."]);
      runGit(repoDir, ["commit", "-m", "local diverge"]);

      const divergedPull = await app.request("/api/repos/alpha/git/pull", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({})
      });
      expect(divergedPull.status).toBe(409);

      // Active turn on repo blocks pull with 409 Conflict
      const createSessionRes = await app.request("/api/sessions", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ repoName: "alpha" })
      });
      const { session } = (await createSessionRes.json()) as { session: { id: string } };
      await app.request(`/api/sessions/${session.id}/messages`, {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "[[SLOW_CANCEL]" })
      });
      const activeTurnPull = await app.request("/api/repos/alpha/git/pull", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({})
      });
      expect(activeTurnPull.status).toBe(409);

      await app.request(`/api/sessions/${session.id}/cancel`, {
        method: "POST",
        headers: AUTH_HEADERS
      });
    } finally {
      clearGitFetchCache();
      db.close();
    }
  });

  it("supports POST /api/repos/init and POST /api/repos/clone validation and GitHub repo creation", async () => {
    const tmpDir = makeTempDir("relay-init-clone-");
    const reposRoot = path.join(tmpDir, "repos");
    fs.mkdirSync(reposRoot, { recursive: true });

    const calls: Array<{ url: string; method: string; body?: string }> = [];
    const transport: GitHubFetchTransport = async (url, init) => {
      calls.push({ url, method: init.method, body: init.body });
      if (url.endsWith("/user/repos") && init.method === "POST") {
        const parsed = JSON.parse(init.body ?? "{}") as { name?: string };
        return {
          status: 201,
          json: async <T>() =>
            ({
              name: parsed.name ?? "new-proj",
              clone_url: `https://github.com/octo/${parsed.name ?? "new-proj"}.git`,
              owner: { login: "octo" }
            }) as T,
          text: async () => ""
        };
      }
      return { status: 404, json: async <T>() => ({}) as T, text: async () => "not found" };
    };

    const db = createDatabase(":memory:");
    const app = createRelayApp({
      config: {
        ...createTestConfig(reposRoot, "github_pat_secret_123456"),
        github: {
          pat: "github_pat_secret_123456",
          apiBaseUrl: "https://api.github.test",
          authorName: "Alice",
          authorEmail: "alice@example.com"
        }
      },
      db,
      githubTransport: transport
    });

    try {
      // Invalid repo name is rejected
      const badInit = await app.request("/api/repos/init", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ repoName: "../escape" })
      });
      expect(badInit.status).toBe(400);

      // pushInitial without Tier-2 confirmation is rejected
      const unconfirmedPushInit = await app.request("/api/repos/init", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({
          repoName: "needs-confirm",
          remoteUrl: "https://github.com/octo/needs-confirm.git",
          initialCommit: true,
          pushInitial: true,
          confirmTier2: false
        })
      });
      expect(unconfirmedPushInit.status).toBe(403);

      // Init with GitHub repo creation (without push) succeeds
      const createRes = await app.request("/api/repos/init", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({
          repoName: "brand-new",
          defaultBranch: "main",
          createGitHubRepo: true,
          privateRepo: true,
          description: "Test repo",
          initialCommit: true,
          pushInitial: false
        })
      });
      expect(createRes.status).toBe(201);
      const createBody = (await createRes.json()) as {
        repo: { name: string };
        branch: string;
        remoteUrl: string | null;
        githubRepo: { owner: string; repo: string } | null;
        initialCommitHash: string | null;
        pushed: boolean;
      };
      expect(createBody.repo.name).toBe("brand-new");
      expect(createBody.branch).toBe("main");
      expect(createBody.remoteUrl).toBe("https://github.com/octo/brand-new.git");
      expect(createBody.githubRepo).toEqual({ owner: "octo", repo: "brand-new" });
      expect(createBody.initialCommitHash).toMatch(/^[0-9a-f]{40}$/);
      expect(createBody.pushed).toBe(false);
      expect(calls.some((c) => c.url === "https://api.github.test/user/repos")).toBe(true);

      // Appears in GET /api/repos
      const listRes = await app.request("/api/repos", { headers: AUTH_HEADERS });
      const listBody = (await listRes.json()) as { repos: Array<{ name: string }> };
      expect(listBody.repos.map((r) => r.name)).toContain("brand-new");

      // Duplicate repo name returns 409 Conflict
      const dupInit = await app.request("/api/repos/init", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ repoName: "brand-new" })
      });
      expect(dupInit.status).toBe(409);

      // Clone rejects SSH URLs and duplicate targets
      const sshClone = await app.request("/api/repos/clone", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ url: "git@github.com:octo/brand-new.git" })
      });
      expect(sshClone.status).toBe(400);

      const dupClone = await app.request("/api/repos/clone", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ url: "octo/brand-new" })
      });
      expect(dupClone.status).toBe(409);
    } finally {
      db.close();
    }
  });
});
