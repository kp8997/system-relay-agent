import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AGENT_WORKTREES_DIR, ensureGitExcluded, excludeAgentWorktrees } from "../gitExclude.js";

const tempDirs: string[] = [];

function makeRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "git-exclude-"));
  tempDirs.push(dir);
  const repo = path.join(dir, "repo");
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  return repo;
}

function readExclude(repo: string): string {
  return fs.readFileSync(path.join(repo, ".git", "info", "exclude"), "utf8");
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("ensureGitExcluded", () => {
  it("creates info/exclude and adds each pattern once", () => {
    const repo = makeRepo();
    expect(ensureGitExcluded(repo, ["/a/", "/b/"])).toBe(true);
    expect(ensureGitExcluded(repo, ["/a/", "/b/"])).toBe(true);
    expect(readExclude(repo)).toBe("/a/\n/b/\n");
  });

  it("keeps existing lines and adds a newline before appending", () => {
    const repo = makeRepo();
    fs.mkdirSync(path.join(repo, ".git", "info"));
    fs.writeFileSync(path.join(repo, ".git", "info", "exclude"), "# local\n*.log");
    ensureGitExcluded(repo, ["*.log", "/a/"]);
    expect(readExclude(repo)).toBe("# local\n*.log\n/a/\n");
  });

  it("skips a checkout whose .git is a file", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "git-exclude-"));
    tempDirs.push(dir);
    fs.writeFileSync(path.join(dir, ".git"), "gitdir: /elsewhere\n");
    expect(ensureGitExcluded(dir, ["/a/"])).toBe(false);
  });

  it("never writes through a symlinked exclude file", () => {
    const repo = makeRepo();
    const outside = path.join(path.dirname(repo), "outside.txt");
    fs.writeFileSync(outside, "host file\n");
    fs.mkdirSync(path.join(repo, ".git", "info"));
    fs.symlinkSync(outside, path.join(repo, ".git", "info", "exclude"));
    expect(ensureGitExcluded(repo, ["/a/"])).toBe(false);
    expect(fs.readFileSync(outside, "utf8")).toBe("host file\n");
  });

  it("never writes through a symlinked info directory", () => {
    const repo = makeRepo();
    const outsideDir = path.join(path.dirname(repo), "outside");
    fs.mkdirSync(outsideDir);
    fs.symlinkSync(outsideDir, path.join(repo, ".git", "info"));
    expect(ensureGitExcluded(repo, ["/a/"])).toBe(false);
    expect(fs.readdirSync(outsideDir)).toEqual([]);
  });
});

describe("excludeAgentWorktrees", () => {
  it("ignores the agent worktrees folder", () => {
    const repo = makeRepo();
    excludeAgentWorktrees(repo);
    expect(readExclude(repo)).toBe(`/${AGENT_WORKTREES_DIR}/\n`);
  });

  it("does not throw for a missing repo", () => {
    expect(() => excludeAgentWorktrees(path.join(os.tmpdir(), "no-such-repo-xyz"))).not.toThrow();
  });
});
