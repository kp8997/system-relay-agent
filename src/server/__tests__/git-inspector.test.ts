import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  GitFileDiffResponse,
  GitRepoStatusResponse,
  GitRevertAllResponse,
  GitRevertResponse,
  GitStageResponse
} from "../../shared/chat.js";
import { createRelayApp } from "../app.js";
import type { ServerConfig } from "../config.js";
import { createDatabase } from "../db.js";
import {
  getGitFileDiff,
  getGitStatus,
  GitInspectorError,
  revertAllGitFiles,
  revertGitFile,
  stageGitFiles
} from "../gitInspector.js";

const AUTH_HEADERS = {
  "Tailscale-User-Login": "owner@example.com"
};

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runGitSync(cwd: string, args: string[]): string {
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

function initGitRepo(repoDir: string, initialFiles: Record<string, string>): void {
  fs.mkdirSync(repoDir, { recursive: true });
  runGitSync(repoDir, ["init", "-b", "main"]);
  for (const [relPath, content] of Object.entries(initialFiles)) {
    const absPath = path.join(repoDir, relPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, content, "utf8");
  }
  runGitSync(repoDir, ["add", "."]);
  runGitSync(repoDir, ["commit", "-m", "Initial commit"]);
}

function createTestConfig(reposRoot: string): ServerConfig {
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
    runtimeMode: "fake-acp"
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

describe("Host Git Inspector service and API routes", () => {
  it("reports branch, ahead/behind counts, and tracked/untracked changes while filtering dotfiles", async () => {
    const baseDir = makeTempDir("relay-git-status-");
    const reposRoot = path.join(baseDir, "repos");
    const repoDir = path.join(reposRoot, "alpha");
    const remoteDir = path.join(baseDir, "remote.git");

    initGitRepo(repoDir, {
      "README.md": "# Alpha\nLine 2\n",
      "src/app.ts": "export const version = 1;\n"
    });
    runGitSync(baseDir, ["init", "--bare", remoteDir]);
    runGitSync(repoDir, ["remote", "add", "origin", remoteDir]);
    runGitSync(repoDir, ["push", "-u", "origin", "main"]);

    // Local commit ahead of origin/main by 1
    fs.writeFileSync(path.join(repoDir, "README.md"), "# Alpha\nLine 2\nLine 3\n", "utf8");
    runGitSync(repoDir, ["commit", "-am", "Second commit"]);

    // Modify tracked file, stage new file, create nested untracked file, and drop hidden secret file
    fs.writeFileSync(path.join(repoDir, "src/app.ts"), "export const version = 2;\n", "utf8");
    fs.writeFileSync(path.join(repoDir, "staged-new.txt"), "staged hello\n", "utf8");
    runGitSync(repoDir, ["add", "staged-new.txt"]);
    fs.mkdirSync(path.join(repoDir, "src/nested"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, "src/nested/helper.ts"), "export const help = true;\n", "utf8");
    fs.writeFileSync(path.join(repoDir, ".env"), "SECRET_TOKEN=supersecret\n", "utf8");

    const status = await getGitStatus(reposRoot, "alpha");
    expect(status.repoName).toBe("alpha");
    expect(status.branch).toBe("main");
    expect(status.ahead).toBe(1);
    expect(status.behind).toBe(0);
    expect(status.clean).toBe(false);
    expect(status.files.map((item) => [item.path, item.kind])).toEqual([
      ["src/app.ts", "modified"],
      ["src/nested/helper.ts", "untracked"],
      ["staged-new.txt", "added"]
    ]);
  });

  it("generates parsed diff hunks for modified tracked and untracked files and reverts individual files cleanly", async () => {
    const reposRoot = makeTempDir("relay-git-diff-");
    const repoDir = path.join(reposRoot, "alpha");
    initGitRepo(repoDir, {
      "src/a.ts": "const a = 1;\nconst keep = true;\n",
      "src/b.ts": "const b = 1;\n"
    });

    fs.writeFileSync(path.join(repoDir, "src/a.ts"), "const a = 2;\nconst keep = true;\n", "utf8");
    fs.writeFileSync(path.join(repoDir, "src/b.ts"), "const b = 99;\n", "utf8");
    fs.writeFileSync(path.join(repoDir, "notes.txt"), "first line\nsecond line\n", "utf8");
    fs.writeFileSync(path.join(repoDir, "staged.txt"), "staged item\n", "utf8");
    runGitSync(repoDir, ["add", "staged.txt"]);

    const trackedDiff = await getGitFileDiff(reposRoot, "alpha", "src/a.ts");
    expect(trackedDiff.kind).toBe("modified");
    expect(trackedDiff.isBinary).toBe(false);
    expect(trackedDiff.hunks).toHaveLength(1);
    expect(trackedDiff.hunks[0]!.lines).toEqual([
      { type: "del", oldLineNumber: 1, newLineNumber: null, content: "const a = 1;" },
      { type: "add", oldLineNumber: null, newLineNumber: 1, content: "const a = 2;" },
      { type: "context", oldLineNumber: 2, newLineNumber: 2, content: "const keep = true;" }
    ]);

    const untrackedDiff = await getGitFileDiff(reposRoot, "alpha", "notes.txt");
    expect(untrackedDiff.kind).toBe("untracked");
    expect(untrackedDiff.hunks[0]!.lines).toEqual([
      { type: "add", oldLineNumber: null, newLineNumber: 1, content: "first line" },
      { type: "add", oldLineNumber: null, newLineNumber: 2, content: "second line" }
    ]);

    // Revert only src/a.ts -> src/b.ts & notes.txt stay changed
    const afterTrackedRevert = await revertGitFile(reposRoot, "alpha", "src/a.ts");
    expect(afterTrackedRevert.reverted).toBe(true);
    expect(fs.readFileSync(path.join(repoDir, "src/a.ts"), "utf8")).toBe(
      "const a = 1;\nconst keep = true;\n"
    );
    expect(afterTrackedRevert.status.files.map((item) => item.path)).toEqual([
      "notes.txt",
      "src/b.ts",
      "staged.txt"
    ]);

    // Revert untracked file -> unlinks only notes.txt
    await revertGitFile(reposRoot, "alpha", "notes.txt");
    expect(fs.existsSync(path.join(repoDir, "notes.txt"))).toBe(false);

    // Revert staged new file -> removes from index and disk
    const afterStagedRevert = await revertGitFile(reposRoot, "alpha", "staged.txt");
    expect(fs.existsSync(path.join(repoDir, "staged.txt"))).toBe(false);
    expect(afterStagedRevert.status.files.map((item) => item.path)).toEqual(["src/b.ts"]);
  });

  it("rejects invalid repo names, traversal escapes, escaping symlinks, and hidden secret paths", async () => {
    const baseDir = makeTempDir("relay-git-sec-");
    const reposRoot = path.join(baseDir, "repos");
    const repoDir = path.join(reposRoot, "alpha");
    const outsideSecret = path.join(baseDir, "outside-secret.txt");
    fs.writeFileSync(outsideSecret, "TOP_SECRET", "utf8");

    initGitRepo(repoDir, { "index.ts": "export {};\n" });
    fs.writeFileSync(path.join(repoDir, ".env"), "API_KEY=123\n", "utf8");
    fs.symlinkSync(outsideSecret, path.join(repoDir, "escape-link.txt"));

    await expect(getGitStatus(reposRoot, "..")).rejects.toMatchObject({
      code: "invalid_repo",
      status: 400
    } satisfies Partial<GitInspectorError>);

    await expect(getGitFileDiff(reposRoot, "alpha", "../outside-secret.txt")).rejects.toMatchObject({
      code: "invalid_path",
      status: 400
    } satisfies Partial<GitInspectorError>);

    await expect(getGitFileDiff(reposRoot, "alpha", ".env")).rejects.toMatchObject({
      code: "forbidden_path",
      status: 403
    } satisfies Partial<GitInspectorError>);

    await expect(getGitFileDiff(reposRoot, "alpha", ".git/config")).rejects.toMatchObject({
      code: "forbidden_path",
      status: 403
    } satisfies Partial<GitInspectorError>);

    await expect(revertGitFile(reposRoot, "alpha", "escape-link.txt")).rejects.toMatchObject({
      code: "forbidden_path",
      status: 403
    } satisfies Partial<GitInspectorError>);

    // Verify outside target still untouched
    expect(fs.readFileSync(outsideSecret, "utf8")).toBe("TOP_SECRET");
  });

  it("exposes /api/repos/:name/git/* endpoints and returns 409 conflict during active turns", async () => {
    const reposRoot = makeTempDir("relay-git-http-");
    const repoDir = path.join(reposRoot, "alpha");
    initGitRepo(repoDir, { "app.ts": "export const ready = false;\n" });
    fs.writeFileSync(path.join(repoDir, "app.ts"), "export const ready = true;\n", "utf8");

    const db = createDatabase(":memory:");
    const app = createRelayApp({ config: createTestConfig(reposRoot), db });

    try {
      const statusRes = await app.request("/api/repos/alpha/git/status", { headers: AUTH_HEADERS });
      expect(statusRes.status).toBe(200);
      const statusBody = (await statusRes.json()) as GitRepoStatusResponse;
      expect(statusBody.branch).toBe("main");
      expect(statusBody.files[0]?.path).toBe("app.ts");
      expect(statusBody.repoBusy).toBe(false);

      const diffRes = await app.request("/api/repos/alpha/git/diff?path=app.ts", {
        headers: AUTH_HEADERS
      });
      expect(diffRes.status).toBe(200);
      const diffBody = (await diffRes.json()) as GitFileDiffResponse;
      expect(diffBody.hunks[0]?.lines.some((line) => line.type === "add")).toBe(true);

      const dotRes = await app.request("/api/repos/alpha/git/diff?path=.env", {
        headers: AUTH_HEADERS
      });
      expect(dotRes.status).toBe(403);

      // Start an active turn on alpha so revert is blocked cleanly with 409
      const createRes = await app.request("/api/sessions", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ repoName: "alpha", title: "Busy Repo Session" })
      });
      const { session } = (await createRes.json()) as { session: { id: string } };

      const sendRes = await app.request(`/api/sessions/${session.id}/messages`, {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ content: "[[SLOW_CANCEL]" })
      });
      expect(sendRes.status).toBe(202);

      const blockedRevertRes = await app.request("/api/repos/alpha/git/revert", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ path: "app.ts" })
      });
      expect(blockedRevertRes.status).toBe(409);

      // Cancel active turn and wait until idle, then revert succeeds
      const cancelRes = await app.request(`/api/sessions/${session.id}/cancel`, {
        method: "POST",
        headers: AUTH_HEADERS
      });
      expect(cancelRes.status).toBe(200);

      const revertRes = await app.request("/api/repos/alpha/git/revert", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({ path: "app.ts" })
      });
      expect(revertRes.status).toBe(200);
      const revertBody = (await revertRes.json()) as GitRevertResponse;
      expect(revertBody.reverted).toBe(true);
      expect(revertBody.status.clean).toBe(true);
    } finally {
      db.close();
    }
  });

  it("scopes sessionPaths to the files each session edited on a shared repo", async () => {
    const reposRoot = makeTempDir("relay-git-session-paths-");
    initGitRepo(path.join(reposRoot, "alpha"), { "a.ts": "a\n", "b.ts": "b\n" });
    const db = createDatabase(":memory:");
    const app = createRelayApp({ config: createTestConfig(reposRoot), db });
    try {
      const one = db.createSession({ repoName: "alpha", title: "one" });
      const two = db.createSession({ repoName: "alpha", title: "two" });
      const edit = (sessionId: string, file: string) =>
        db.appendEvent({
          sessionId,
          type: "tool_call",
          payload: { callId: file, title: "Edit", status: "completed", kind: "edit", path: file }
        });
      edit(one.id, `${reposRoot}/alpha/a.ts`);
      edit(two.id, "b.ts");

      const paths = async (id: string) => {
        const res = await app.request(`/api/repos/alpha/git/status?sessionId=${id}`, {
          headers: AUTH_HEADERS
        });
        return ((await res.json()) as GitRepoStatusResponse).sessionPaths;
      };
      expect(await paths(one.id)).toEqual(["a.ts"]);
      expect(await paths(two.id)).toEqual(["b.ts"]);
    } finally {
      db.close();
    }
  });

  it("returns numstat line counts in getGitStatus and supports stage / revert-all HTTP endpoints cleanly", async () => {
    const reposRoot = makeTempDir("relay-git-stage-revert-");
    const repoDir = path.join(reposRoot, "alpha");
    initGitRepo(repoDir, {
      "src/a.ts": "line1\nline2\nline3\n",
      "src/b.ts": "one\ntwo\n"
    });

    // Modify a.ts (+2 -1), create untracked new.ts (+3 -0), and leave hidden .env ignored by batch stage/revert-all
    fs.writeFileSync(path.join(repoDir, "src/a.ts"), "line1\nchanged\nadded\nline3\n", "utf8");
    fs.writeFileSync(path.join(repoDir, "new.ts"), "a\nb\nc\n", "utf8");
    fs.writeFileSync(path.join(repoDir, ".env"), "SECRET=keep\n", "utf8");

    const status = await getGitStatus(reposRoot, "alpha");
    const byPath = new Map(status.files.map((item) => [item.path, item]));
    expect(byPath.get("src/a.ts")).toMatchObject({
      linesAdded: 2,
      linesRemoved: 1,
      unstaged: true
    });
    expect(byPath.get("new.ts")).toMatchObject({
      linesAdded: 3,
      linesRemoved: 0,
      untracked: true
    });

    // Reject explicit hidden dotfile staging via 403
    await expect(stageGitFiles(reposRoot, "alpha", [".env"])).rejects.toMatchObject({
      code: "forbidden_path",
      status: 403
    } satisfies Partial<GitInspectorError>);

    const db = createDatabase(":memory:");
    const app = createRelayApp({ config: createTestConfig(reposRoot), db });
    try {
      // Stage all valid dirty files via HTTP
      const stageRes = await app.request("/api/repos/alpha/git/stage", {
        method: "POST",
        headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
        body: JSON.stringify({})
      });
      expect(stageRes.status).toBe(200);
      const stageBody = (await stageRes.json()) as GitStageResponse;
      expect(stageBody.stagedPaths).toEqual(["new.ts", "src/a.ts"]);
      expect(
        stageBody.status.files
          .filter((f) => !f.path.startsWith("."))
          .every((f) => f.staged && !f.unstaged && !f.untracked)
      ).toBe(true);

      // Revert all changes via HTTP
      const revertAllRes = await app.request("/api/repos/alpha/git/revert-all", {
        method: "POST",
        headers: AUTH_HEADERS
      });
      expect(revertAllRes.status).toBe(200);
      const revertAllBody = (await revertAllRes.json()) as GitRevertAllResponse;
      expect(revertAllBody.revertedCount).toBe(2);
      expect(fs.readFileSync(path.join(repoDir, "src/a.ts"), "utf8")).toBe("line1\nline2\nline3\n");
      expect(fs.existsSync(path.join(repoDir, "new.ts"))).toBe(false);
      // Hidden .env file preserved safely
      expect(fs.readFileSync(path.join(repoDir, ".env"), "utf8")).toBe("SECRET=keep\n");

      // Confirm unit helper also handles clean repos
      const secondRevert = await revertAllGitFiles(reposRoot, "alpha");
      expect(secondRevert.revertedCount).toBe(0);
    } finally {
      db.close();
    }
  });

  it("skips untracked embedded git directories during stageGitFiles and revertAllGitFiles", async () => {
    const reposRoot = makeTempDir("relay-git-embedded-");
    const repoDir = path.join(reposRoot, "alpha");
    initGitRepo(repoDir, { "README.md": "# Alpha\n" });

    // Create a nested git repo (reported by git status with a trailing slash)
    const nestedDir = path.join(repoDir, "workspace", "notes");
    fs.mkdirSync(nestedDir, { recursive: true });
    runGitSync(nestedDir, ["init", "-q"]);
    fs.writeFileSync(path.join(nestedDir, "note.md"), "# Keep me\n", "utf8");

    // Also create a normal untracked file
    fs.writeFileSync(path.join(repoDir, "normal.txt"), "hello\n", "utf8");

    const staged = await stageGitFiles(reposRoot, "alpha");
    expect(staged.stagedPaths).toEqual(["normal.txt"]);

    // Unstage and test revertAllGitFiles leaves nested repo intact while reverting normal file
    runGitSync(repoDir, ["reset", "-q", "HEAD", "--", "normal.txt"]);
    const reverted = await revertAllGitFiles(reposRoot, "alpha");
    expect(reverted.revertedCount).toBe(1);
    expect(fs.existsSync(path.join(repoDir, "normal.txt"))).toBe(false);
    expect(fs.existsSync(path.join(nestedDir, "note.md"))).toBe(true);
  });
});
