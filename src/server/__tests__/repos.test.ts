import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { discoverRepos, RepoPathError, resolveRepoPath } from "../repos.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("discoverRepos and resolveRepoPath", () => {
  it("lists direct child Git repositories (with .git dir or .git file) and ignores non-git or hidden entries", () => {
    const reposRoot = makeTempDir("relay-repos-root-");

    // Valid repo with .git directory
    const alphaDir = path.join(reposRoot, "alpha");
    fs.mkdirSync(path.join(alphaDir, ".git"), { recursive: true });

    // Valid repo/worktree with .git file
    const betaDir = path.join(reposRoot, "beta");
    fs.mkdirSync(betaDir, { recursive: true });
    fs.writeFileSync(path.join(betaDir, ".git"), "gitdir: /somewhere/else\n");

    // Non-git directory
    fs.mkdirSync(path.join(reposRoot, "plain-folder"), { recursive: true });

    // Hidden git directory (leading dot)
    fs.mkdirSync(path.join(reposRoot, ".hidden-repo", ".git"), { recursive: true });

    // Regular file at root
    fs.writeFileSync(path.join(reposRoot, "README.md"), "# Workspace\n");

    expect(discoverRepos(reposRoot)).toEqual([{ name: "alpha" }, { name: "beta" }]);
  });

  it("returns an empty list when reposRoot does not exist yet", () => {
    const parent = makeTempDir("relay-missing-root-");
    expect(discoverRepos(path.join(parent, "nonexistent"))).toEqual([]);
  });

  it("resolves canonical realpath for a valid repo and rejects traversal or invalid names", () => {
    const reposRoot = makeTempDir("relay-resolve-root-");
    const repoDir = path.join(reposRoot, "my-app");
    fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });
    const expectedRealPath = fs.realpathSync(repoDir);

    expect(resolveRepoPath(reposRoot, "my-app")).toBe(expectedRealPath);

    for (const badName of ["", "   ", ".", "..", ".hidden", "a/b", "a\\b", "../my-app", "nonexistent"]) {
      expect(() => resolveRepoPath(reposRoot, badName)).toThrow(RepoPathError);
    }
  });

  it("rejects symlinks whose realpath escapes reposRoot in both resolveRepoPath and discoverRepos", () => {
    const base = makeTempDir("relay-symlink-test-");
    const reposRoot = path.join(base, "repos");
    const outsideRepo = path.join(base, "outside-secret");
    fs.mkdirSync(reposRoot, { recursive: true });
    fs.mkdirSync(path.join(outsideRepo, ".git"), { recursive: true });

    const insideRepo = path.join(reposRoot, "valid-repo");
    fs.mkdirSync(path.join(insideRepo, ".git"), { recursive: true });

    fs.symlinkSync(outsideRepo, path.join(reposRoot, "escaped-link"));

    expect(discoverRepos(reposRoot)).toEqual([{ name: "valid-repo" }]);
    expect(() => resolveRepoPath(reposRoot, "escaped-link")).toThrow(RepoPathError);
  });
});
