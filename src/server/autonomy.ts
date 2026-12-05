import type { SessionAutonomy, TaskAutonomy } from "../shared/chat.js";

/**
 * Plan 22: whether a permission request may be approved without asking the user.
 *
 * - Task (auto) sessions follow their task's autonomy: `full`, or `auto_edits` for plain edits.
 * - Chat (manual) sessions follow the session's autonomy:
 *   - `ask`: never (today's behavior).
 *   - `auto`: edits, ordinary commands, installing the repo's declared dependencies and
 *     `git commit` run without asking. Anything that deletes, rewrites history, runs as root,
 *     leaves this machine, or adds a dependency the repo doesn't declare still asks. Read-only
 *     `gh` calls (pr/issue/run view, list, checks, watch) run without asking.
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

/**
 * A lone `gh` invocation that only reads (view/list/checks/diff/status/watch). These never change
 * GitHub state, so Auto runs them; `create`, `merge`, `rerun`, `api`, ... keep asking. A segment
 * with command substitution is never treated as read-only.
 */
const READ_ONLY_GH_SEGMENT =
  /^\s*gh\s+(?:(?:pr|issue|release|repo)\s+(?:view|list|status|checks|diff)|run\s+(?:view|list|watch)|workflow\s+(?:view|list))(?:\s|$)/i;

function isReadOnlyGhSegment(segment: string): boolean {
  return READ_ONLY_GH_SEGMENT.test(segment) && !/\$\(|`/.test(segment);
}

export function isAlwaysAskCommand(command: string): boolean {
  // Drop read-only `gh` segments first so `gh pr checks && gh pr merge` still asks (for the merge).
  const remaining = command
    .split(/(&&|\|\||;|\||\n)/)
    .filter((part, index) => index % 2 === 1 || !isReadOnlyGhSegment(part))
    .join("");
  return ALWAYS_ASK_COMMAND_PATTERNS.some((pattern) => pattern.test(remaining));
}

const isFlag = (token: string) => token.startsWith("-");
const isLocalPath = (token: string) => token === "." || token.startsWith("./") || token.startsWith("../") || token.startsWith("/");

/** Arguments after a subcommand that name packages (not flags, not local paths, not -r files). */
function namesPackages(args: readonly string[], valueFlags: readonly string[] = []): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (valueFlags.includes(token)) {
      i += 1;
      continue;
    }
    if (!isFlag(token) && !isLocalPath(token)) {
      return true;
    }
  }
  return false;
}

/** One simple command (no `;`, `&&`, `|`): does it add something the repo doesn't declare? */
function segmentAddsDependency(tokens: readonly string[]): boolean {
  let i = 0;
  while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i]!)) i += 1; // FOO=bar cmd
  if (tokens[i] === "sudo") i += 1;
  const tool = tokens[i];
  if (!tool) return false;
  const rest = tokens.slice(i + 1);
  const positional = rest.filter((token) => !isFlag(token));
  const sub = positional[0];
  const afterSub = sub === undefined ? [] : rest.slice(rest.indexOf(sub) + 1);

  switch (tool) {
    case "npm":
    case "pnpm":
    case "yarn":
    case "bun": {
      if (rest.includes("-g") || rest.includes("--global") || sub === "global") return true;
      if (sub === "add" || sub === "dlx") return true;
      if (sub === "install" || sub === "i" || sub === "in") return namesPackages(afterSub);
      return false;
    }
    case "pip":
    case "pip3":
      return sub === "install" && namesPackages(afterSub, ["-r", "--requirement", "-c", "--constraint", "-e", "--editable"]);
    case "python":
    case "python3":
      if (rest[0] === "-m" && (rest[1] === "pip" || rest[1] === "pip3") && rest[2] === "install") {
        return namesPackages(rest.slice(3), ["-r", "--requirement", "-c", "--constraint", "-e", "--editable"]);
      }
      return false;
    case "uv":
      if (sub === "add") return true;
      if (sub === "tool") return positional[1] === "install";
      if (sub === "pip") {
        return positional[1] === "install" && namesPackages(afterSub.slice(afterSub.indexOf("install") + 1), ["-r", "--requirement", "-c", "--constraint", "-e", "--editable"]);
      }
      return false;
    case "pipx":
      return sub === "install";
    case "poetry":
    case "bundle":
      return sub === "add";
    case "cargo":
      return sub === "add" || (sub === "install" && namesPackages(afterSub, ["--path"]));
    case "gem":
      return sub === "install";
    case "go":
      return (sub === "install" || sub === "get") && namesPackages(afterSub);
    case "apt":
    case "apt-get":
    case "brew":
    case "apk":
      return sub === "install" || sub === "add";
    default:
      return false;
  }
}

/**
 * Plan 23: installing something the repo doesn't already declare. `pnpm install`, `npm ci`,
 * `uv sync`, `pip install -r requirements.txt`, `bundle install` and `go mod download` restore the
 * repo's own set and run under Auto; adding a package, a global tool, or piping an installer
 * script into a shell asks.
 */
export function isNewDependencyCommand(command: string): boolean {
  if (/\b(curl|wget)\b[^|;&]*\|\s*(sudo\s+)?(ba|z|da)?sh\b/i.test(command)) {
    return true;
  }
  return command
    .split(/&&|\|\||;|\||\n/)
    .map((segment) =>
      segment
        .trim()
        .replace(/^\(+|\)+$/g, "")
        .split(/\s+/)
        .map((token) => token.replace(/^['"]|['"]$/g, ""))
        .filter(Boolean)
    )
    .some(segmentAddsDependency);
}

/** Session grant key stored when the user picks "Allow installs for this session". */
export const NEW_DEPENDENCY_GRANT = "@new-dependency";

/** What the user already allowed for this session beyond its autonomy level. */
export interface SessionGrants {
  /** "Allow installs for this session": new dependencies run without asking. */
  newDependencies?: boolean;
}

export function autoApproves(
  autonomy: { task: TaskAutonomy | null; session: SessionAutonomy | null },
  request: AutonomyRequest,
  grants: SessionGrants = {}
): boolean {
  if (
    grants.newDependencies &&
    request.command &&
    isNewDependencyCommand(request.command) &&
    !isAlwaysAskCommand(request.command)
  ) {
    return true;
  }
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
        return !isAlwaysAskCommand(request.command) && !isNewDependencyCommand(request.command);
      }
      // Tool calls without a command: tier 2 here means a delete/move tool, which still asks.
      return request.tier < 2;
    default:
      return false;
  }
}
