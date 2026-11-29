import type { TaskAutonomy, TaskFields } from "./chat.js";

/**
 * Suggested autonomy for an unattended task: auto-approve in-repo edits when it's safe (one target
 * repo, no attached context, no push/deploy/delete wording); otherwise ask. Full auto is never
 * suggested; the user chooses it.
 */
export function suggestTaskAutonomy(fields: Pick<TaskFields, "repo" | "context">, body: string): TaskAutonomy {
  const risky = /\b(git\s+push|push\s+to|force[- ]push|deploy|delete|remove|drop\s+table|rm\s+-rf|migrat)/i.test(body);
  return fields.repo && fields.context.length === 0 && !risky ? "auto_edits" : "ask";
}
