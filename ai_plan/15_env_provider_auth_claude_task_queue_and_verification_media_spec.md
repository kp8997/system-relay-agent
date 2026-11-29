# Phase 13 Spec: Env-Based Agent Auth, Claude Provider, PRD Task Queue & Verification Media

- **Status:** Implemented on `feat/phase-13-agents-tasks-verification` (issues #67–#78, parent #66). See "Implementation notes".
- **Source:** user request on 2026-11-30 (Document Library screenshot plus three feature asks).
- **Scope:** three tracks, built in order. A and B are ready to build once the decisions are made; C is an investigation with a recommended design.

| Track | What | Size | Architecture impact |
| --- | --- | --- | --- |
| A | Agent login from `.env` (no SSH), Claude as a second agent, agent picker and default, Claude usage | L | **Major:** secrets into sandboxes, per-provider egress, new sandbox tooling |
| B | PRD tasks: template, editor, auto-run checkbox, task queue, auto sessions, `notes/` vs `tasks/` | XL | **Major:** background worker that runs turns without a browser; folder migration |
| C | Feature verification: Playwright screenshots/video, Google Drive upload, traceability | L | **Major:** browser in the sandbox image, Drive credentials on the relay |

---

## Major architecture changes (summary)

1. **Secrets move from manual SSH logins into `.env`.**
   - Today, Gemini credentials only exist because someone ran `agy acp --login` by hand into the `system-relay-gemini-oauth` volume.
   - After this change, the relay **seeds** each provider's credentials from `.env` on startup.
   - Secrets go only into that provider's sandbox containers and are never sent to the browser.
2. **The egress allowlist becomes per-provider.**
   - The proxy currently has one global Google-only list (`ALLOWED_PROXY_HOSTS`).
   - Claude needs `api.anthropic.com` (and its auth hosts).
   - Each provider adapter already declares `allowedEgressHosts`, and the proxy will allow the union of enabled providers' hosts.
3. **The sandbox image gains Claude Code and its ACP adapter.** That's about +150 MB. Track C adds Chromium for Playwright, another ~400 MB.
4. **Turns can run with no browser attached.**
   - Today a turn starts from `POST /messages`.
   - A new **task runner** in the relay starts turns itself, from a SQLite-backed queue, with a concurrency limit.
5. **The document folders change.**
   - `uploaded_documents/originals/` becomes `uploaded_documents/tasks/` (PRDs only).
   - `notes/` holds every note, uploaded or written in the app.
   - A one-time migration moves the files and fixes database paths.
6. **Sessions get an `origin`** (`manual` | `auto`) and an optional `task_id`. The session panel gains a filter.

---

## Track A: Agent login from `.env`, Claude provider, agent picker

### A1. Provider credential seeding

Add to the provider adapter contract (`providers/types.ts`):

```ts
interface ProviderCredentialSpec {
  /** .env keys this provider reads, e.g. CLAUDE_CODE_OAUTH_TOKEN. */
  envKeys: readonly string[];
  /** Files to write into the provider's credential volume when missing or changed. */
  seedFiles?(env): Array<{ path: string; contents: string; mode: number }>;
  /** Env vars passed to the sandbox container for this provider only. */
  containerEnv?(env): Record<string, string>;
}
```

**On relay startup**, for each provider with credentials in `.env`:
- write the seed files into its volume (using a short-lived helper container, as the quota probe does);
- record a fingerprint (hash of the env values), so the files are rewritten only when `.env` changes. Tokens the agent refreshes inside the volume are never overwritten.

**Gemini / Antigravity (`agy`):**
- `.env` key: `AGY_OAUTH_TOKEN_B64`, the base64 of today's `antigravity-cli/antigravity-oauth-token` file.
- One-time export, run on the current server: `docker run --rm -v system-relay-gemini-oauth:/c alpine base64 -w0 /c/antigravity-cli/antigravity-oauth-token`.
- A new server only needs the `.env` value.
- If `agy` also accepts `GEMINI_API_KEY` (to verify while building), support that as an alternative.

**Claude:**
- `.env` key: `CLAUDE_CODE_OAUTH_TOKEN`, made with `claude setup-token`. It uses your Pro/Max plan.
- Fallback: `ANTHROPIC_API_KEY`, which bills per use and is more reliable for headless runs.
- If both are set, the subscription token wins and the relay logs a warning; the CLI warns about conflicts too.

**Status:** the Provider panel shows per provider: **Signed in from .env**, **Signed in (volume)**, or **Not signed in** with the exact `.env` key to add.

### A2. Claude provider adapter (`providers/claudeProvider.ts`)

- **Command:** `claude-agent-acp`, from `@agentclientprotocol/claude-agent-acp`, installed in the sandbox image together with `@anthropic-ai/claude-code`.
- **Volume:** `system-relay-claude-config` mounted at `~/.claude`, for settings, skills and session memory.
- **Egress:** `api.anthropic.com`, `console.anthropic.com`, `statsig.anthropic.com`. Telemetry is disabled with `DISABLE_TELEMETRY=1` and `DISABLE_ERROR_REPORTING=1`.
- **Skills:** the same skills folder, mounted at `~/.claude/skills`.
- **Models:** shown as `Claude Opus 5.5`, `Sonnet 5.5`, `Haiku 5.5` (`claude-opus-5-5`, …). Effort maps to the adapter's thinking setting.
- **Behaviour matched to agy:**
  - permission requests map onto our existing approval cards;
  - Claude's `AskUserQuestion` maps onto `relay/ask_question`, so the Phase 11 question form becomes exact for Claude;
  - plan mode maps onto ACP plan mode.
- **Risk:** the adapter is fast-moving (v0.4x–0.6x). Pin an exact version in the Dockerfile and probe the wire protocol once, as was done for agy.

### A3. Agent picker and default agent (PWA)

- **New session:** an **Agent** select (Antigravity · Claude), defaulting to the default agent.
- **Settings → Agents:** pick the default agent and the default model per agent. Stored in `relay_settings`.
- **Session header:** a small agent badge, e.g. `Claude · Sonnet 5.5`.
- **Not switchable mid-session:** a session's agent can't change after its first prompt, because the conversation lives in that agent. Start a new session instead.

### A4. Usage for Claude in the Provider panel

| | Antigravity (today) | Claude |
| --- | --- | --- |
| 5-hour window | `agy /usage` probe | Rate-limit utilization and reset time that the Claude API returns with each response. These are the numbers Claude Code's `/usage` shows, but this is an **undocumented** interface. |
| Weekly window | same | same (7-day) |
| Our own count | `turn_usage` table | `turn_usage` table (tokens per turn, already recorded) |

- The quota card becomes provider-agnostic: `ProviderQuotaSnapshot.windows[]` with label, percent used and reset time.
- When Claude's numbers can't be read, the card shows our own token totals for the last 5 h and 7 d, labelled as estimates.

---

## Track B: PRD tasks, task queue and auto sessions

### B1. Folders and the note/task split

```
uploaded_documents/
├── notes/     ← every note: written in the app, uploaded .md/.pdf, ideas (git-versioned, as today)
└── tasks/     ← PRDs only (was originals/); each file is one task
```

- In the editor and the upload form, a single checkbox decides where a file goes: **"This is a task for an agent"**. Checked means `tasks/`; unchecked means `notes/`.
- **Migration:** move `originals/*` into `tasks/` if the file has PRD front matter, otherwise into `notes/`. Database rows are rewritten in one transaction, and a `.migrated` marker makes it run once.

### B2. PRD template (`template.md`, downloadable and pre-filled in the editor)

```markdown
---
title: Landing page for intro-hub
agent: claude            # claude | agy
model:                   # optional, e.g. claude-sonnet-5-5
repo: intro-hub          # target repository (writable)
branch:                  # optional; default: new branch task/<slug>
context: []              # optional read-only resources, e.g. [context/employment hero]
labels: [frontend]
verify: screenshots      # none | screenshots | video   (Track C)
---

## Goal
<!-- One or two sentences: what should exist when this is done? -->

## Context
<!-- Links, files, decisions the agent must know. -->

## Requirements
- [ ] <!-- concrete, checkable items -->

## Acceptance criteria
- <!-- how we know it's done -->

## Out of scope
- <!-- what the agent must not touch -->
```

**Editor:** a new PRD opens with this template. Front-matter fields appear as form controls above the Markdown body (agent, model, repo, labels, verify), so you fill in fields instead of editing YAML.

### B3. Task states

```mermaid
stateDiagram-v2
  [*] --> draft: saved, auto-run off
  draft --> queued: tick "Run automatically"
  queued --> running: worker picks it up
  running --> blocked: approval / question / plan review
  blocked --> running: you answer
  running --> done: agent finished (and verification passed)
  running --> retrying: transient failure
  retrying --> queued: after backoff
  running --> waiting_quota: provider limit reached
  waiting_quota --> queued: limit resets
  running --> failed: non-transient failure or retries exhausted
  failed --> queued: you press Retry
  queued --> draft: untick
  running --> cancelled: you press Stop
  done --> queued: you press Run again
```

**States:**
- `draft`, `queued`, `running`, `done`, `failed`, as you described.
- **`blocked`**: suggested name for "waiting for a command". It's short, reads well in a list ("Blocked"), and pairs with the Phase 12 push notifications. Alternative: `blocked`.
- Added:
  - `retrying`: automatic retry scheduled;
  - `waiting_quota`: paused until the provider's 5-hour or weekly window resets;
  - `cancelled`: you stopped it.

**Auto-retry rules (edge cases):**

| Failure | Retry? |
| --- | --- |
| ACP process crash, sandbox start failure, proxy or network error | Yes. Up to 2 retries, after 1 min and then 5 min. |
| Idle-limit stop (Phase 11) | Once. |
| Provider rate or quota limit | No retry count; becomes `waiting_quota` until the reset time. |
| Total-time limit (60 min) | No. Becomes `failed` with "Took longer than 60 min"; Retry offers +30 min. |
| Agent finished but says it couldn't do it | No; `failed`. |
| Not signed in (credentials missing or expired) | No. `failed` with "Add CLAUDE_CODE_OAUTH_TOKEN to .env". |
| Relay restarted mid-run | The task returns to `queued` on startup and the agent resumes in the same session with "continue from where you stopped". |

**Concurrency:**
- A global limit (`TASK_MAX_CONCURRENT`, default **2**) plus 1 per repo, so two tasks never write to the same repo at once.
- The server currently gives each sandbox 2 GB and 1.5 CPU.

### B4. Auto sessions

- Each run creates a session with `origin = "auto"` and `task_id`.
- The first prompt is the PRD body with instructions:
  - work on a `task/<slug>` branch;
  - commit when done;
  - finish with a summary in a fixed format, so the relay can tell done from failed.
- **Session panel:** filter chips **Manual** (default), **Auto** and **All**. Auto rows show the task state as a coloured dot.
- **Approvals in unattended runs:** each task has an **Autonomy** setting.
  - **Ask** (default): permission requests move the task to `blocked` and send a push notification (Phase 12).
  - **Auto-approve edits**: file edits inside the repo are approved; shell commands still ask.
  - **Full auto**: everything is approved, as "Always approve" does today.

### B5. Tasks UI (Document Library becomes Library: Notes · Tasks)

- **Tasks list, grouped by date:** title, state chip, labels, agent, repo, and the **Run automatically** checkbox inline, so you can tick or untick it any time.
- **Filters:** state, label and agent. Labels are free text with autocomplete.
- **Click a task:** editor on the left (form fields plus Markdown), run history on the right (attempts, linked sessions, verification media).
- **Upload:** a **Download template** button, plus the existing upload with the task/note checkbox.
- **Style:** the same dark zinc panels, mono labels and chip styles as the current Library and session list.

### B6. Data model

- `tasks`:
  - `id`, `path` (in `tasks/`), `title`;
  - `agent`, `model`, `repo`, `branch`, `labels_json`, `verify`, `autonomy`;
  - `auto_run`, `state`, `attempts`, `next_attempt_at`, `last_error`, `created_at`, `updated_at`.
- `task_runs`: `id`, `task_id`, `session_id`, `attempt`, `state`, `started_at`, `ended_at`, `error`.
- `sessions` gains `origin` and `task_id`.
- The database is the source of truth for **state and the checkbox**. The file's front matter is the source of truth for **agent, model and repo**; the relay re-reads it when you save.

---

## Track C: Feature verification (screenshots and screen recording)

### Recommendation

Build it as a **relay-owned verification step plus a skill**, not as a skill alone.

```mermaid
sequenceDiagram
  participant Agent as Agent (sandbox)
  participant Skill as verify-feature skill
  participant PW as Playwright (headless Chromium, in sandbox)
  participant Relay
  participant Drive as Google Drive
  Agent->>Skill: task done → verify
  Skill->>Agent: start dev server (background task), write .relay/verify/<run>/verify.spec.ts from the changed files
  Agent->>PW: run spec (screenshots + recordVideo)
  PW-->>Agent: PNGs + WEBM in .relay/verify/<run>/
  Relay->>Relay: collect files, save to session attachments, record in verification_media
  Relay->>Drive: upload video/screenshots to your folder (OAuth refresh token, drive.file scope)
  Relay-->>Agent: links shown in the session + task history
```

**Why a skill alone isn't enough:**
- The agent can decide **what** to test, based on the files it changed. That's the skill's job.
- **Uploading and record-keeping** must not depend on the agent, and the Drive credentials must stay out of the sandbox. So the relay collects the files and uploads them.

### Findings and edge cases

- **Headless server:** Playwright runs Chromium headless with no display, and `recordVideo` works headless. Chromium has to be **baked into the sandbox image**, because the sandbox can't download it (egress is allowlisted).
- **Dependencies:** the sandbox can't reach the npm registry today.
  - Option 1: allow `registry.npmjs.org` for tasks with `verify` on.
  - Option 2: run verification only in repos whose `node_modules` already exist.
  - Recommended: allow the npm registry as an opt-in per provider, with the sandbox still otherwise locked down.
- **Credentials inside the tested app:**
  - pages behind login need test accounts;
  - use `.relay/verify.json` in the repo to name env keys (e.g. `VERIFY_USER`, `VERIFY_PASS`) whose values come from `.env`, injected only into verification runs;
  - Playwright `storageState` caches the login between runs;
  - never use your personal accounts.
- **Google Drive:**
  - A service account can't upload to a personal "My Drive" (no storage quota), so use **OAuth with your Google account**.
  - `.env` keys: `GOOGLE_DRIVE_CLIENT_ID`, `GOOGLE_DRIVE_CLIENT_SECRET`, `GOOGLE_DRIVE_REFRESH_TOKEN`, `GOOGLE_DRIVE_FOLDER_ID`.
  - Use the `drive.file` scope, so the relay only sees files it created.
  - Uploads come from the relay, which has normal internet access.
  - Folder layout: `<folder>/<YYYY-MM-DD> <task or session title>/`.
- **Traceability (yes, track it):** `verification_media` table with `id`, `session_id`, `task_id`, `run_id`, `commit_sha`, `kind` (screenshot | video), `local_path`, `drive_file_id`, `drive_url`, `created_at`.
  - From a session or task you see its media.
  - From a Drive file name (`<task-slug>__<commit>__<n>.webm`) you can trace back.
- **Size and limits:**
  - cap videos at 2 min and 1280×720 per run;
  - keep local copies for 14 days (configurable), with Drive as the long-term store.

---

## Build order

1. **A1–A2:** env credential seeding, then the Claude adapter (with a one-time wire-protocol probe).
2. **A3–A4:** agent picker, default agent, provider-agnostic usage card.
3. **B1–B2:** folder split and migration, template, task editor.
4. **B3–B6:** task table, runner, states, retries, auto sessions, filters.
5. **C:** Chromium in the image, verify skill, collector, Drive uploader, media table and UI.

Each step ships with tests. Steps 1 and 5 also need a real-server check (credentials, Drive), which can't be done from CI.

---

## Decisions (2026-11-30)

1. **Claude login:** support both. `CLAUDE_CODE_OAUTH_TOKEN` (subscription) is preferred, with `ANTHROPIC_API_KEY` as the fallback.
2. **Waiting state:** named **`blocked`** ("Blocked").
3. **Autonomy:**
   - **Ask** (with push) is the default.
   - The relay suggests **Auto-approve edits** for tasks that are safe to automate: a single repo, no `git push` or deletes in the PRD, no attached `context/`.
   - **Full auto** happens only when the user chooses it.
4. **Capacity:** the server is an Oracle Ampere A1 with 4 Arm64 cores, 24 GB RAM and 200 GB disk, shared with 3 apps and 1 static site.
   - At most 2 auto tasks at once, and at most 1 per repo.
   - 1 verification job at a time.
   - Auto sandboxes get 1 CPU. All three limits are `.env` settings.
   - Images must build for Arm64.
5. **`originals/` → `tasks/`:** `originals/` is empty on the server. Keep the startup migration and accept old `originals/` paths for one release.
6. **npm egress:** allowed only for verification jobs. Normal sessions keep the current allowlist.
7. **Branch:** `feat/phase-13-agents-tasks-verification`, off `master` after PR #65 merged.
8. **Verification is a background job,** queued and run one at a time at low priority, and cheapest first:
   1. typecheck and tests;
   2. screenshots with Playwright's headless-shell Chromium, against a production build;
   3. video only when requested, capped at 60 s and 1280×720.
9. **Drive folder:** `system-relay-agent/agent-media`.

---

## Implementation notes

Where the build differs from the plan, or what still needs the real server:

- **Claude adapter:** pinned `@agentclientprotocol/claude-agent-acp@0.107.0`. Its SDK brings the Claude binary itself, so no separate `@anthropic-ai/claude-code` install is needed.
  - Wire protocol, probed inside the hardened arm64 container: no `authMethods`; `mode`/`model`/`effort` config options; default mode `auto`, which the relay switches to `default`; `AskUserQuestion` arrives through `elicitation/create` (form) when the client declares `elicitation.form`; extra folders go through `session/new` `additionalDirectories`.
- **Claude usage:** taken from the adapter's `/usage` command in a throwaway sandbox, plus live `rate_limit_event`s. Falls back to the relay's own token totals, labelled as estimates. API-key accounts have no plan windows.
- **Google Drive:** `drive.file` can't write into folders the user created by hand. The relay creates `system-relay-agent/agent-media` itself; `GOOGLE_DRIVE_FOLDER_ID` is optional and only for a folder the relay created.
- **Verification:**
  - npm registry access comes from a second proxy port (`VERIFY_PROXY_PORT=3129`) used only by verification containers.
  - Playwright 1.65.1 uses the headless-shell Chromium. Both paths (agent spec, and the built-in desktop/phone capture) were checked in the real arm64 container.
  - Apps that need a server name a `start` command in `.relay/verify.json`.
- **Turn limit:** a task that hits the 60-minute limit fails, and Retry gives it a fresh run. A per-task "+30 min" was not added.
- **Concurrency:** `TASK_MAX_CONCURRENT=2`, at most 1 per repo, `TASK_SANDBOX_CPUS=1`; verification is 1 job at a time with `--cpus 1 --cpu-shares 128`.
- **Not verified against real services:** a real `CLAUDE_CODE_OAUTH_TOKEN`/`ANTHROPIC_API_KEY` turn, seeding a real `AGY_OAUTH_TOKEN_B64` into the production volume, a real Google Drive upload, and push to a real phone. All are covered by tests with fakes and need a check on the server.
