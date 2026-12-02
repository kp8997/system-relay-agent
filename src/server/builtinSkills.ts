import fs from "node:fs";
import path from "node:path";

/**
 * Skills the relay ships and keeps up to date in the skills folder. A file the user edited
 * (no longer carrying the relay-managed marker) is never overwritten.
 */

const MARKER = "relay-managed: true";

export const VERIFY_FEATURE_SKILL_VERSION = 1;
export const RELAY_DIAGNOSTICS_SKILL_VERSION = 2;

export const VERIFY_FEATURE_SKILL = `---
name: verify-feature
description: Use after finishing a user-facing change in a web app, to set up the relay's automatic verification (typecheck, tests, screenshots, optional screen recording) for the pages and flows you changed.
relay-managed: true
relay-version: ${VERIFY_FEATURE_SKILL_VERSION}
---

# Verify a finished feature

The relay runs verification as a background job after your turn: it installs dependencies,
runs the typecheck and tests, then opens the app in a headless browser to take screenshots
(and record a video when asked). You don't run the browser yourself; you describe **what to
look at** so the evidence is meaningful.

## 1. Write a spec for the pages you changed

Create \`.relay/verify/<feature>.spec.ts\` with Playwright Test. Keep it short (under 60 s):

\`\`\`ts
import { test, expect } from "@playwright/test";

test("landing page hero and projects", async ({ page }) => {
  await page.goto("/");                                   // baseURL is provided by the relay
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("hero.png") });
  await page.getByRole("link", { name: "Projects" }).click();
  await page.screenshot({ path: test.info().outputPath("projects.png"), fullPage: true });
});
\`\`\`

- Cover only what this change touched, in the order a person would use it.
- Take a screenshot after each meaningful step, named for what it shows.
- Assert something visible on each page, so a blank or broken page fails the check.
- Check a phone width too when the change is responsive:
  \`await page.setViewportSize({ width: 390, height: 844 });\`

## 2. Tell the relay how to start the app (only if it needs a server)

A static site (an \`index.html\`, or a \`build\` script that outputs one) is served automatically.
For anything else, add \`.relay/verify.json\`:

\`\`\`json
{ "start": "npm run preview -- --port 4173 --host 127.0.0.1", "url": "http://127.0.0.1:4173" }
\`\`\`

## 3. Logins

Never put passwords in the repo. If a page needs a test account, list env names in
\`.relay/verify.json\` (they must start with \`VERIFY_\`, e.g. \`"env": ["VERIFY_USER", "VERIFY_PASS"]\`)
and read them with \`process.env.VERIFY_USER\` in the spec. The user provides the values.

## 4. Commit

Commit \`.relay/verify/*.spec.ts\` and \`.relay/verify.json\` with your change. Generated output
(\`.relay/verify/out-*\`) is ignored automatically.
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
relay-ctl verify run [--video]   # trigger verification for the active session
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
