import type { SessionAutonomy, TaskAutonomy } from "../shared/chat.js";

/**
 * Plan 22: whether a permission request may be approved without asking the user.
 *
 * - Task (auto) sessions follow their task's autonomy: `full`, or `auto_edits` for plain edits.
 * - Chat (manual) sessions follow the session's autonomy:
 *   - `ask`: never (today's behavior).
 *   - `auto`: edits, ordinary commands, package installs and `git commit` run without asking.
 *     Anything that deletes, rewrites history, runs as root, or leaves this machine still asks.
 *   - `full`: everything.
 * Requests the guard already denies never reach this point, and note proposals always ask
 * (the user reviews the diff).
 */
export interface AutonomyRequest {
  tier: 0 | 1 | 2;
  accessMode: "read" | "write";
  command?: string;
  noteProposal?: unknown;
}

/** Commands that delete, rewrite history, escalate, or publish: `auto` still asks for these. */
const ALWAYS_ASK_COMMAND_PATTERNS: readonly RegExp[] = [
  /(^|[;&|\s(`$])(rm|rmdir|unlink|shred|sudo|dd|mkfs\S*)(\s|$)/i,
  /\bfind\b[^;&|]*\s-delete\b/i,
  /\bgit\s+(push|merge|rebase|cherry-pick|tag|clean|filter-branch|filter-repo|update-ref)\b/i,
  /\bgit\s+reset\b[^;&|]*--hard\b/i,
  /\bgit\s+(checkout|restore)\b[^;&|]*\s(--\s+)?\.(\s|$)/i,
  /\bgit\s+branch\b[^;&|]*\s-D\b/i,
  /\bgh\s+(pr|issue|release|repo|api|gist|secret|workflow|run)\b/i,
  /\b(npm|pnpm|yarn|bun)\s+(publish|unpublish|deprecate|owner|token|login|adduser)\b/i,
  /\bcurl\b[^;&|]*\s(-X\s*(POST|PUT|PATCH|DELETE)|--data|-d\s|-F\s|--upload-file|-T\s)/i
];

export function isAlwaysAskCommand(command: string): boolean {
  return ALWAYS_ASK_COMMAND_PATTERNS.some((pattern) => pattern.test(command));
}

export function autoApproves(
  autonomy: { task: TaskAutonomy | null; session: SessionAutonomy | null },
  request: AutonomyRequest
): boolean {
  if (autonomy.task) {
    return (
      autonomy.task === "full" ||
      (autonomy.task === "auto_edits" && request.accessMode === "write" && !request.command && !request.noteProposal)
    );
  }
  switch (autonomy.session) {
    case "full":
      return true;
    case "auto":
      if (request.noteProposal) {
        return false;
      }
      if (request.command) {
        return !isAlwaysAskCommand(request.command);
      }
      // Tool calls without a command: tier 2 here means a delete/move tool, which still asks.
      return request.tier < 2;
    default:
      return false;
  }
}
