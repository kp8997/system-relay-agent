import fs from "node:fs";
import path from "node:path";
import type { RepoSummary } from "../shared/chat.js";

export class RepoPathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RepoPathError";
  }
}

export function assertValidRepoName(repoName: string): void {
  if (!repoName || repoName.trim() !== repoName || repoName.trim().length === 0) {
    throw new RepoPathError("Repository name must not be empty");
  }
  if (repoName === "." || repoName === ".." || repoName.startsWith(".")) {
    throw new RepoPathError(`Invalid repository name: "${repoName}"`);
  }
  if (repoName.includes("/") || repoName.includes("\\") || repoName.includes("\0")) {
    throw new RepoPathError(`Repository name contains illegal path characters: "${repoName}"`);
  }
}

function isGitRepositoryDir(dirPath: string): boolean {
  let dirStat: fs.Stats;
  try {
    dirStat = fs.statSync(dirPath);
  } catch {
    return false;
  }
  if (!dirStat.isDirectory()) {
    return false;
  }

  const gitMarkerPath = path.join(dirPath, ".git");
  try {
    const gitStat = fs.statSync(gitMarkerPath);
    return gitStat.isDirectory() || gitStat.isFile();
  } catch {
    return false;
  }
}

function resolveRootRealPath(reposRoot: string): string {
  try {
    const rootReal = fs.realpathSync(reposRoot);
    const rootStat = fs.statSync(rootReal);
    if (!rootStat.isDirectory()) {
      throw new RepoPathError(`reposRoot is not a directory: "${reposRoot}"`);
    }
    return rootReal;
  } catch (error) {
    if (error instanceof RepoPathError) {
      throw error;
    }
    throw new RepoPathError(`reposRoot is unavailable: "${reposRoot}"`);
  }
}

export function resolveRepoPath(reposRoot: string, repoName: string): string {
  assertValidRepoName(repoName);
  const rootReal = resolveRootRealPath(reposRoot);
  const candidatePath = path.join(rootReal, repoName);

  let candidateReal: string;
  try {
    candidateReal = fs.realpathSync(candidatePath);
  } catch {
    throw new RepoPathError(`Repository not found: "${repoName}"`);
  }

  const relative = path.relative(rootReal, candidateReal);
  if (!relative || relative === "." || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new RepoPathError(`Repository path escapes reposRoot: "${repoName}"`);
  }

  if (!isGitRepositoryDir(candidateReal)) {
    throw new RepoPathError(`Directory is not a valid Git repository: "${repoName}"`);
  }

  return candidateReal;
}

export function discoverRepos(reposRoot: string): RepoSummary[] {
  if (!fs.existsSync(reposRoot)) {
    return [];
  }

  const rootReal = resolveRootRealPath(reposRoot);
  const entries = fs.readdirSync(rootReal, { withFileTypes: true });
  const repos: RepoSummary[] = [];

  for (const entry of entries) {
    try {
      resolveRepoPath(rootReal, entry.name);
      repos.push({ name: entry.name });
    } catch {
      // Skip non-git entries, dot directories, and symlinks escaping reposRoot.
    }
  }

  repos.sort((a, b) => a.name.localeCompare(b.name));
  return repos;
}
