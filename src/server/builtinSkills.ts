import fs from "node:fs";
import path from "node:path";

/**
 * Skills the relay ships and keeps up to date in the skills folder. A file the user edited
 * (no longer carrying the relay-managed marker) is never overwritten.
 */

const MARKER = "relay-managed: true";

export const VERIFY_FEATURE_SKILL_VERSION = 2;
export const RELAY_DIAGNOSTICS_SKILL_VERSION = 3;

export const VERIFY_FEATURE_SKILL = `---
name: verify-feature
description: Use after finishing a user-facing change or verification-gated task to run checks, boot the app with realistic local data, capture Playwright screenshots/video into .relay/verify-output/, and publish to Google Drive.
relay-managed: true
relay-version: ${VERIFY_FEATURE_SKILL_VERSION}
---

# Verify a finished feature (Sandbox #1)

Verification runs **directly inside this sandbox** where Playwright, headless Chromium, your repo's custom Dockerfile, \`/toolbox\`, \`/pnpm-store\`, and \`.relay/services.json\` sidecars are already available. The relay collects everything you save in \`.relay/verify-output/\` and uploads it to Google Drive automatically.

## 1. Run checks first

Run the project's typecheck and relevant tests before spending time booting a browser.

## 2. Boot the app with realistic local data

Choose whichever strategy fits the repo so the UI renders populated, real states (not blank/error screens):

- **Ephemeral DB + seed (full-stack):** Start against a temporary SQLite DB in \`/tmp/\` (or \`.relay/services.json\` sidecar DBs such as Postgres/Redis), run migrations + a seed script (or create demo records / test login), then start the app.
- **Mocked APIs (\`page.route()\`):** Boot the frontend or server and intercept \`**/api/...\` requests in Playwright with realistic JSON payloads (great for UI-only changes or specific edge states).
- **Hybrid:** Run your local DB/backend for real while stubbing external SaaS APIs (OAuth, Stripe, third-party LLMs).

Always tear down any server you started when done (for example in a \`try / finally\`).

## 3. Capture media into \`.relay/verify-output/\`

Playwright and headless Chromium are pre-installed globally (\`NODE_PATH=/usr/local/lib/node_modules\`, \`PLAYWRIGHT_BROWSERS_PATH=/ms-playwright\`). Write a small runner script in \`/tmp/\` or run Node inline via \`createRequire\`:

\`\`\`mjs
import fs from "node:fs";
import { createRequire } from "node:module";

const requireGlobal = createRequire("/usr/local/lib/node_modules/_.js");
const { chromium } = requireGlobal("playwright");

fs.mkdirSync(".relay/verify-output", { recursive: true });
const browser = await chromium.launch();
try {
  // Desktop + phone screenshots:
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.goto("http://127.0.0.1:4173/");
  await page.screenshot({ path: ".relay/verify-output/1-desktop.png", fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: ".relay/verify-output/2-mobile.png", fullPage: true });
  await page.close();

  // Optional 720p video (only when video verification was requested):
  // const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 }, recordVideo: { dir: ".relay/verify-output", size: { width: 1280, height: 720 } } });
  // ... interact, then await ctx.close();
} finally {
  await browser.close();
}
\`\`\`

Also write \`.relay/verify-output/manifest.json\` describing the checks you ran and the captures:

\`\`\`json
{
  "passed": true,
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

- **Automatic:** When your turn ends, the relay automatically collects \`.relay/verify-output/\`, uploads media to Google Drive, posts the report, and removes \`.relay/verify-output/\`.
- **Optional immediate publish:** Run \`relay-ctl verify publish [--video]\` if you want the Drive links returned mid-turn.
- Never commit \`.relay/verify-output/\` or throwaway \`/tmp/\` scripts to git.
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
relay-ctl verify publish [--video] # collect .relay/verify-output/ and upload to Google Drive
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

const BUILTIN_SKILLS: ReadonlyArray<{ name: string; version: number; content: string }> = [
  { name: "verify-feature", version: VERIFY_FEATURE_SKILL_VERSION, content: VERIFY_FEATURE_SKILL },
  { name: "relay-diagnostics", version: RELAY_DIAGNOSTICS_SKILL_VERSION, content: RELAY_DIAGNOSTICS_SKILL }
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
