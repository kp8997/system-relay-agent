/**
 * Claude Code only runs a slash command (`/implement`, `/compact`…) reliably when it is the very
 * first thing in the prompt; anywhere else it is read as plain text. These helpers find a
 * leading command so the relay can keep it first when it wraps a prompt in its own text.
 *
 * In a task, a PRD whose first non-blank line is `/skill-name` runs that skill as if the user had
 * typed it. That includes user-only skills (`disable-model-invocation: true`): the command is the
 * user's own explicit choice, while the agent still can't pick those skills by itself.
 */

const COMMAND_LINE = /^\/([a-zA-Z0-9][a-zA-Z0-9:_-]*)(?:[ \t]+(.*))?$/;

export interface LeadingSlashCommand {
  /** Command name without the slash, e.g. `implement`. */
  name: string;
  /** Text after the name on the same line, if any. */
  args: string;
  /** The text with the command line removed. */
  rest: string;
}

/** Reads a `/command` from the text's first non-blank line, or null when there is none. */
export function parseLeadingSlashCommand(text: string): LeadingSlashCommand | null {
  const lines = text.split(/\r?\n/);
  const index = lines.findIndex((line) => line.trim().length > 0);
  if (index < 0) {
    return null;
  }
  const match = lines[index]!.trim().match(COMMAND_LINE);
  if (!match) {
    return null;
  }
  return {
    name: match[1]!,
    args: (match[2] ?? "").trim(),
    rest: lines.slice(index + 1).join("\n").replace(/^\s*\n/, "")
  };
}

/** The command line itself, e.g. `/implement the spec`. */
export function formatSlashCommandLine(command: Pick<LeadingSlashCommand, "name" | "args">): string {
  return `/${command.name}${command.args ? ` ${command.args}` : ""}`;
}

/** Sets, replaces or (with null) removes the text's leading `/command` line, keeping its args. */
export function setLeadingSlashCommand(text: string, name: string | null): string {
  const current = parseLeadingSlashCommand(text);
  const rest = current ? current.rest : text.replace(/^\s*\n/, "");
  if (!name) {
    return rest;
  }
  const line = formatSlashCommandLine({ name, args: current?.args ?? "" });
  return rest.length > 0 ? `${line}\n\n${rest}` : `${line}\n`;
}
