import fs from "node:fs";
import path from "node:path";

/**
 * Skills the relay ships and keeps up to date in the skills folder. A file the user edited
 * (no longer carrying the relay-managed marker) is never overwritten.
 */

const MARKER = "relay-managed: true";

export const VERIFY_FEATURE_SKILL_VERSION = 1;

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

/** Install or update relay-managed skills; returns the names written. */
export function installBuiltinSkills(skillsRoot: string | undefined): string[] {
  const root = skillsRoot?.trim();
  if (!root || !fs.existsSync(root)) {
    return [];
  }
  const written: string[] = [];
  const target = path.join(root, "verify-feature", "SKILL.md");
  const existing = fs.existsSync(target) ? fs.readFileSync(target, "utf8") : null;
  const existingVersion = existing ? Number(/relay-version:\s*(\d+)/.exec(existing)?.[1] ?? 0) : 0;
  const userEdited = existing !== null && !existing.includes(MARKER);
  if (!userEdited && (existing === null || existingVersion < VERIFY_FEATURE_SKILL_VERSION)) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, VERIFY_FEATURE_SKILL, { mode: 0o644 });
    written.push("verify-feature");
  }
  return written;
}
