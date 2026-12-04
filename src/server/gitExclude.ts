import fs from "node:fs";
import path from "node:path";

/** Where agents create git worktrees, relative to the repo root. Outside `.claude/`, which Claude Code protects. */
export const AGENT_WORKTREES_DIR = ".worktrees";

function isWithin(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative.length > 0 && !relative.startsWith("..") && !path.isAbsolute(relative);
}

/**
 * Adds any missing `patterns` to the repo's `.git/info/exclude` (local, never committed).
 *
 * The agent can write inside the repo, so this never follows a symlink out of `<repo>/.git`: it skips
 * when `.git`, `.git/info` or `exclude` is a symlink or not the expected kind of entry, and when `.git`
 * is a file (the checkout is a worktree or submodule). Returns true when every pattern is present afterwards.
 */
export function ensureGitExcluded(repoPath: string, patterns: readonly string[]): boolean {
  const gitDir = path.join(repoPath, ".git");
  const gitStat = fs.lstatSync(gitDir, { throwIfNoEntry: false });
  if (!gitStat?.isDirectory()) {
    return false;
  }

  const infoDir = path.join(gitDir, "info");
  const infoStat = fs.lstatSync(infoDir, { throwIfNoEntry: false });
  if (!infoStat) {
    fs.mkdirSync(infoDir);
  } else if (!infoStat.isDirectory()) {
    return false;
  }
  if (!isWithin(fs.realpathSync(gitDir), fs.realpathSync(infoDir))) {
    return false;
  }

  const excludePath = path.join(infoDir, "exclude");
  const excludeStat = fs.lstatSync(excludePath, { throwIfNoEntry: false });
  if (excludeStat && !excludeStat.isFile()) {
    return false;
  }

  const existing = excludeStat ? fs.readFileSync(excludePath, "utf8") : "";
  const present = new Set(existing.split(/\r?\n/).map((line) => line.trim()));
  const missing = patterns.filter((pattern) => !present.has(pattern));
  if (missing.length === 0) {
    return true;
  }

  const prefix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
  // O_NOFOLLOW: refuse a symlink swapped in after the lstat above.
  const fd = fs.openSync(
    excludePath,
    fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW,
    0o644
  );
  try {
    fs.writeSync(fd, `${prefix}${missing.join("\n")}\n`);
  } finally {
    fs.closeSync(fd);
  }
  return true;
}

/** Keeps agent worktrees under `.worktrees/` out of `git status` and out of commits. Best effort. */
export function excludeAgentWorktrees(repoPath: string): void {
  try {
    ensureGitExcluded(repoPath, [`/${AGENT_WORKTREES_DIR}/`]);
  } catch {
    // Best effort: a missing exclude entry only makes worktrees show as untracked.
  }
}
