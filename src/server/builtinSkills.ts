import fs from "node:fs";
import path from "node:path";

/**
 * Skills the relay ships and keeps up to date in the skills folder. A file the user edited
 * (no longer carrying the relay-managed marker) is never overwritten.
 */

const MARKER = "relay-managed: true";

export const VERIFY_FEATURE_SKILL_VERSION = 3;
export const RELAY_DIAGNOSTICS_SKILL_VERSION = 3;

export const VERIFY_FEATURE_SKILL = `---
name: verify-feature
description: Use after finishing a user-facing change or verification-gated task to run checks, boot the app with realistic local data, capture Playwright screenshots/video into /workspace/outputs/.verify/, and publish to Google Drive.
relay-managed: true
relay-version: ${VERIFY_FEATURE_SKILL_VERSION}
---

# Verify a finished feature (Sandbox #1)

Verification runs **directly inside this sandbox** where Playwright, headless Chromium, your repo's custom Dockerfile, \`/toolbox\`, \`/pnpm-store\`, and \`.relay/services.json\` sidecars are already available. The relay collects everything you save in \`/workspace/outputs/.verify/\` (this session's own folder) and uploads it to Google Drive automatically.

## 1. Run checks first

Run the project's typecheck and relevant tests before spending time booting a browser.

## 2. Boot the app with realistic local data

Choose whichever strategy fits the repo so the UI renders populated, real states (not blank/error screens):

- **Ephemeral DB + seed (full-stack):** Start against a temporary SQLite DB in \`/tmp/\` (or \`.relay/services.json\` sidecar DBs such as Postgres/Redis), run migrations + a seed script (or create demo records / test login), then start the app.
- **Mocked APIs (\`page.route()\`):** Boot the frontend or server and intercept \`**/api/...\` requests in Playwright with realistic JSON payloads (great for UI-only changes or specific edge states).
- **Hybrid:** Run your local DB/backend for real while stubbing external SaaS APIs (OAuth, Stripe, third-party LLMs).

Always tear down any server you started when done (for example in a \`try / finally\`).

## 3. Capture media into \`/workspace/outputs/.verify/\`

Playwright and headless Chromium are pre-installed globally (\`NODE_PATH=/usr/local/lib/node_modules\`, \`PLAYWRIGHT_BROWSERS_PATH=/ms-playwright\`). Always use the full path \`/workspace/outputs/.verify/\`, also when you work in a worktree: it belongs to this session only, so another session on the same repository can't collect or delete your captures. Save the runner script there too (for example \`/workspace/outputs/.verify/rec.mjs\`; only media and \`manifest.json\` are collected, and the folder is removed afterwards) or run Node inline via \`createRequire\`. Don't write scripts to \`/tmp/\` with the file tools: the relay's permission layer only allows file writes inside the active repo and \`/workspace/outputs/\`.

\`\`\`mjs
import fs from "node:fs";
import { createRequire } from "node:module";

const requireGlobal = createRequire("/usr/local/lib/node_modules/_.js");
const { chromium } = requireGlobal("playwright");

const OUT = "/workspace/outputs/.verify";
fs.mkdirSync(OUT, { recursive: true });
const browser = await chromium.launch();
try {
  // Desktop + phone screenshots:
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.goto("http://127.0.0.1:4173/");
  await page.screenshot({ path: \`\${OUT}/1-desktop.png\`, fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: \`\${OUT}/2-mobile.png\`, fullPage: true });
  await page.close();

  // Optional 720p video (only when video verification was requested):
  // const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 }, recordVideo: { dir: OUT, size: { width: 1280, height: 720 } } });
  // ... interact, then await ctx.close();
} finally {
  await browser.close();
}
\`\`\`

Also write \`/workspace/outputs/.verify/manifest.json\` describing the checks you ran and the captures. Set \`commitSha\` to \`git rev-parse HEAD\` in the folder you tested (your worktree, if you used one):

\`\`\`json
{
  "passed": true,
  "commitSha": "<git rev-parse HEAD>",
  "summary": "Verified feature on desktop and mobile",
  "steps": [
    { "name": "Typecheck", "status": "passed", "durationMs": 1200, "detail": "" },
    { "name": "Playwright capture", "status": "passed", "durationMs": 3500, "detail": "Captured desktop & mobile screenshots" }
  ],
  "media": [
    { "file": "1-desktop.png", "kind": "screenshot" },
    { "file": "2-mobile.png", "kind": "screenshot" }
  ]
}
\`\`\`

## 4. Publish (automatic or explicit)

- **Automatic:** When your turn ends, the relay automatically collects \`/workspace/outputs/.verify/\`, uploads media to Google Drive, posts the report, and removes the folder.
- **Optional immediate publish:** Run \`relay-ctl verify publish [--video]\` if you want the Drive links returned mid-turn.
- Don't use the old \`.relay/verify-output/\` folder in the repository: every session on the repository shares it.
`;

export const RELAY_DIAGNOSTICS_SKILL = `---
name: relay-diagnostics
description: Use when a task run, verification job, or session failed in the relay, or when you need to inspect recent tasks, verification step outputs/errors, or sessions directly from the sandbox via relay-ctl.
relay-managed: true
relay-version: ${RELAY_DIAGNOSTICS_SKILL_VERSION}
---

# Relay diagnostics and safe actions (\`relay-ctl\`)

Inside a relay sandbox, use \`relay-ctl\` instead of asking the user to inspect the UI and paste errors back:

\`\`\`sh
relay-ctl status                 # session scope, autonomy, and broker permissions
relay-ctl tasks [--all]          # tasks for the active repo (or all with admin permission)
relay-ctl task <id>              # task details and run history/errors
relay-ctl verifications [--all]  # verification jobs for the active repo
relay-ctl verification <id>      # step outputs, crash errors, and media metadata
relay-ctl sessions [--all]       # recent sessions for the active repo
relay-ctl session <id>           # recent messages and approval decisions
relay-ctl verify publish [--video] # collect /workspace/outputs/.verify/ and upload to Google Drive
relay-ctl task run <id>          # re-run a task in the active repo
relay-ctl task stop <id>         # stop a running task in the active repo
relay-ctl logs [app|proxy|verify|storage] [--tail N] [--since 15m]
relay-ctl monitor                # host/container metrics and sandbox image statuses
relay-ctl backups                # backup status and recent storage jobs
relay-ctl providers              # non-secret provider status and cached quota
\`\`\`

- Pass \`--json\` to any command for machine-readable JSON output.
- Responses are scoped to the active repository by default and scrubbed server-side for secrets.
- \`logs\`, \`monitor\`, \`backups\`, \`providers\`, and \`--all\` require \`RELAY_BROKER_ADMIN_REPOS\` or a one-time UI approval.
`;

const RELAY_MEMORY_SKILL_VERSION = 2;
export const RELAY_MEMORY_SKILL = `---
name: relay-memory
description: Search Second Brain notes, prior sessions, docs, artifacts, and verifications via relay-ctl memory, and propose curated durable notes (always user-approved) when an important pattern, bugfix, or decision emerges.
${MARKER}
relay-version: ${RELAY_MEMORY_SKILL_VERSION}
---

# Relay Second Brain & Memory (\`relay-ctl memory\`)

Use this skill when prior decisions, debugging lessons, conventions, or cross-session context could help — or when you finish work containing reusable architectural insight.

**Search before you say you don't know.** When the user asks about themselves (their work, CV, preferences), about earlier sessions ("last time", "what did we decide"), or about anything you have no context for, run \`relay-ctl memory search\` first. A \`[Relevant memory …]\` or \`[Recent sessions …]\` block at the top of the prompt lists ids you can open directly. Read the full item with \`relay-ctl memory get <id>\` or a session with \`relay-ctl session <id>\` before you answer, and name where the answer came from.

## 1. Retrieve prior context (read-only)

1. Search curated Brain notes + sessions + docs + verifications:
   - \`relay-ctl memory search "<keywords or question>"\`
   - Filter scope: \`--scope brain\` (highest authority), \`--scope sessions\`, \`--scope docs\`, or \`--scope all\`.
   - Include historical superseded notes only if needed: \`--include-superseded\`.
   - A repo session sees its repo, global Brain notes and library documents. Ask Brain sessions see everything. Otherwise cross-repository search requires \`--all\` (broker admin approval).
   - Rephrase and search again with different words before giving up: search is semantic plus keyword.
2. Read a full note or item before acting on it:
   - \`relay-ctl memory get <item-id>\`
3. Inspect graph edges & semantic neighbors (derived_from, supersedes, wikilinks):
   - \`relay-ctl memory related <item-id>\`

## 2. Propose curated knowledge (always requires user approval)

Only propose a note when it adds durable value (decisions, root causes, conventions, runbooks) — never dump raw logs or secrets.

- \`relay-ctl memory propose --title "<Short title>" --kind <decision|pattern|postmortem|til|reference> --body "<Curated Markdown>" [--tags tag1,tag2] [--supersedes <old-id>]\`
- You can pass \`--body-file /path/to/draft.md\` instead of inline \`--body\`.
- The relay redacts secrets fail-closed, checks for similar existing notes (>= 85%), and always prompts the user before writing \`notes/brain/*.md\`.
`;

export const LEARN_SKILL_VERSION = 1;

export const LEARN_SKILL = `---
name: learn
description: Use when the user says /learn, or asks you to learn, remember or always follow a workflow ("whenever I say fix something, do these steps"). Writes the steps as a skill and saves it globally, for every agent and repo, after the user approves.
relay-managed: true
relay-version: ${LEARN_SKILL_VERSION}
---

# Learn a workflow as a global skill

A skill saved this way loads into every future session: every repo, every agent (Claude, Antigravity…). The relay shows the user the full text and asks before saving. Nothing is saved until they approve.

## 1. Work out the procedure

Take the steps from what the user asked for and from what you just did in this session. Write down:

- **When it applies:** the words or situations that should trigger it ("when the user asks to fix a bug").
- **The steps, in order,** as commands or checks someone could follow without this conversation. Include the user's preferences: pull latest master first, work in a worktree, record a video, merge and deploy.
- **When to stop and ask** instead of continuing.

Keep it short. Leave out anything specific to today's task, like file names, PR numbers or the bug itself.

## 2. Pick a name and check for an existing skill

Use a short kebab-case name that says what it does, such as \`fix-flow\`. If an installed skill already covers this, read its \`SKILL.md\` and extend it under the same name instead of adding a near-duplicate. Saving replaces your earlier version, but not a skill installed from GitHub or shipped with the relay: pick a new name for those.

## 3. Draft it in scratch

Write \`/workspace/outputs/.scratch/skills/<name>/SKILL.md\`:

\`\`\`markdown
---
name: <name>
description: Use when <trigger>. <One line on what it does.>
---

# <Title>

1. ...
\`\`\`

\`name\` must match the folder name. \`description\` is what makes agents pick the skill, so name the trigger words. Supporting text files (scripts, templates) can sit beside \`SKILL.md\`. Never put tokens, passwords or other secrets in a skill.

## 4. Save it (the user approves)

\`\`\`bash
relay-ctl skill save /workspace/outputs/.scratch/skills/<name>
\`\`\`

The command waits while the user reviews the card. Then:

- **Saved:** tell the user the name, that new sessions will use it, and that they can turn it off or delete it on the Skills page.
- **Declined or timed out:** ask what they'd like changed. Don't resave unchanged.
- **Error** (bad frontmatter, name taken, contains a secret): fix it and run the command again.

If the user wants it in this repository only, save it to \`.agents/skills/<name>/SKILL.md\` in the repo instead and commit it through a PR.
`;

const BUILTIN_SKILLS: ReadonlyArray<{ name: string; version: number; content: string }> = [
  { name: "verify-feature", version: VERIFY_FEATURE_SKILL_VERSION, content: VERIFY_FEATURE_SKILL },
  { name: "relay-diagnostics", version: RELAY_DIAGNOSTICS_SKILL_VERSION, content: RELAY_DIAGNOSTICS_SKILL },
  { name: "relay-memory", version: RELAY_MEMORY_SKILL_VERSION, content: RELAY_MEMORY_SKILL },
  { name: "learn", version: LEARN_SKILL_VERSION, content: LEARN_SKILL }
];

/** Install or update relay-managed skills; returns the names written. */
export function installBuiltinSkills(skillsRoot: string | undefined): string[] {
  const root = skillsRoot?.trim();
  if (!root || !fs.existsSync(root)) {
    return [];
  }
  const written: string[] = [];
  for (const skill of BUILTIN_SKILLS) {
    const target = path.join(root, skill.name, "SKILL.md");
    const existing = fs.existsSync(target) ? fs.readFileSync(target, "utf8") : null;
    const existingVersion = existing ? Number(/relay-version:\s*(\d+)/.exec(existing)?.[1] ?? 0) : 0;
    const userEdited = existing !== null && !existing.includes(MARKER);
    if (!userEdited && (existing === null || existingVersion < skill.version)) {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, skill.content, { mode: 0o644 });
      written.push(skill.name);
    }
  }
  return written;
}
