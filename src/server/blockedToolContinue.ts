/**
 * Some agents (Antigravity) end the whole turn when a tool call is rejected, as if the user had
 * pressed stop. When the path guard's auto-deny ends a turn like that, the relay sends this prompt
 * so the agent carries on (or asks the user) instead of stopping without a word.
 */

export interface BlockedToolCall {
  title: string;
  reason: string;
}

/** Continue prompts sent in a row before the relay stops and leaves it to the user. */
export const MAX_BLOCKED_TOOL_CONTINUES = 2;

const MAX_LISTED = 5;
const MAX_REASON_LENGTH = 300;

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/**
 * True when the turn should be continued: the guard blocked something and the agent wrote nothing
 * after the last block, which is how Antigravity ends a turn on a rejected tool call.
 */
export function stoppedAfterBlock(options: { blockedCount: number; textAfterLastBlock: string }): boolean {
  return options.blockedCount > 0 && options.textAfterLastBlock.trim() === "";
}

export function buildBlockedToolContinuePrompt(blocked: readonly BlockedToolCall[]): string {
  const listed = blocked
    .slice(0, MAX_LISTED)
    .map((call) => `- ${clip(call.title, 160)}: ${clip(call.reason, MAX_REASON_LENGTH)}`);
  if (blocked.length > MAX_LISTED) {
    listed.push(`- …and ${blocked.length - MAX_LISTED} more`);
  }
  return [
    "[Relay] Your last turn stopped because the relay's path guard blocked a tool call:",
    ...listed,
    "",
    "Those paths are off limits by design (git internals, secrets, agent settings and anything outside this session's workspace), so don't retry them.",
    "Carry on with the request another way. Skills and rules can be read and saved in the repo under `.agents/skills/<name>/SKILL.md` and `.agents/rules/`.",
    "If you can't finish without the blocked path, tell the user what you need and why, then stop."
  ].join("\n");
}
