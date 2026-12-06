import { AGENT_WORKTREES_DIR } from "./gitExclude.js";

/**
 * Sessions on the same repository share one checkout. When another session is running a turn in
 * it, an agent that switches branches, stashes or resets there changes the other session's files
 * underneath it. These helpers spot that and tell the agent to work in its own worktree instead.
 */

export interface RepoTurn {
  repoName: string | null;
}

/** How many other sessions are running a turn in `repoName` right now. */
export function countOtherActiveSessionsOnRepo(
  activeTurns: Iterable<readonly [string, RepoTurn]>,
  sessionId: string,
  repoName: string | null
): number {
  if (!repoName) {
    return 0;
  }
  let count = 0;
  for (const [otherId, turn] of activeTurns) {
    if (otherId !== sessionId && turn.repoName === repoName) {
      count += 1;
    }
  }
  return count;
}

/** The note added before the prompt while other sessions share the checkout; "" when none do. */
export function sharedCheckoutNote(otherSessions: number): string {
  if (otherSessions <= 0) {
    return "";
  }
  const who = otherSessions === 1 ? "1 other session is" : `${otherSessions} other sessions are`;
  return [
    `[Relay note: ${who} working in this repository right now, in the same checkout as you.`,
    "Don't run `git checkout <branch>`, `git switch`, `git stash`, `git reset` or `git clean` in the repository root: that changes their files too.",
    `Do branch work in your own worktree instead: \`git worktree add ${AGENT_WORKTREES_DIR}/<name> -b <branch> origin/master\`, then edit, test and commit there.`,
    "If you're already on your own branch in the root and mid-change, finish there without switching.]"
  ].join("\n");
}
