import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  GitCommitResponse,
  GitHubBrokerStatusResponse,
  GitPushResponse,
  UpsertPullRequestResponse
} from "../../shared/chat.js";
import { createRelayApp } from "../app.js";
import { loadServerConfig, type ServerConfig } from "../config.js";
import { createDatabase } from "../db.js";
import {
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
});
