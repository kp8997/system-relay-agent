# 22 — Chat autonomy and package installs in the sandbox

Status: built (2026-11-30). The Autonomous AI Database ideas move to plan 23.

## Problem

A simple chat task ("fix the Attach button glitches") stopped three times for the user:

1. The agent couldn't type-check or test. The repo in the sandbox has no `node_modules`, pnpm
   isn't in the sandbox image, `corepack` ignores the proxy (`EAI_AGAIN`), and the agents' proxy
   (port 3128) doesn't allow `registry.npmjs.org` (`403`). Only verification jobs get the
   registry (port 3129). So the agent asked how to run the checks.
2. Every command and edit in a chat session needs approval. Tier 2 (`pnpm install`, `rm`,
   `git commit/push`, `gh pr`) asks every time and can't be "always approved"
   (`src/server/pathGuard.ts` `isTier2Command`).
3. Tasks have an autonomy setting (`ask | auto_edits | full`); chats don't.

## Decisions (user, 2026-11-30)

- Chats get an autonomy picker next to Plan/Execute: **Ask first** (default, today's behavior),
  **Auto**, **Full auto**.
- **Auto** runs edits, ordinary commands, package installs and checks, and **commits when the agent
  judges the change safe**. It still asks before anything that deletes (`rm`, `find -delete`, delete
  tools), escalates (`sudo`), rewrites history (`reset --hard`, `clean`, `checkout -- .`,
  `branch -D`, `rebase`, `merge`), or leaves the machine (`git push`, `gh pr/issue/release/…`,
  `npm publish`, `curl` uploads). Note proposals always ask (the user reviews the diff).
- **Auto never adds a dependency the repo doesn't declare** (user, 2026-11-30). Restoring the repo's
  own set runs (`pnpm install`, `npm ci`, `uv sync`, `pip install -r …`, `bundle install`,
  `go mod download`); adding something asks: `pnpm add x`, `npm install x`, `npm -g`, `pnpm dlx`,
  `pip install x`, `uv add`, `uv tool install`, `pipx`, `cargo add/install`, `gem install`,
  `go install/get`, `apt-get install`, `curl … | sh`. Plan 23 PR B adds "Allow for this session"
  so one answer covers the rest of the session, like Claude Code's own prompts.
- **Full auto** approves everything (still inside the sandbox).
- The npm registry for agents is the user's choice in `.env`:
  `EXTRA_ALLOWED_PROXY_HOSTS=registry.npmjs.org` (the proxy already supports it; no code change).
  Trade-off: an agent that can reach npm could publish to it; GitHub is already reachable, so the
  added risk is small. `npm publish` stays "always ask" under Auto.

## Design

- `sessions.autonomy TEXT NOT NULL DEFAULT 'ask'` (added in place). Changing it isn't activity
  (`updated_at` unchanged, so it doesn't move the list or reset the archive clock), and it's allowed
  mid-turn. Raising it answers the waiting prompts it now covers.
- `src/server/autonomy.ts` `autoApproves({ task, session }, request)`: one rule for both. Task
  sessions keep their task's autonomy exactly as before; chat sessions use the session's.
- Sandbox image: `pnpm@12.25.0` installed globally. A shared Docker volume
  `system-relay-pnpm-store` is mounted at `/pnpm-store` with `npm_config_store_dir` pointing at it
  (the root filesystem is read-only and `/tmp` is a small `noexec` tmpfs).
  `SANDBOX_PACKAGE_STORE_VOLUME=off` removes it. It's a cache: not backed up.

## Not done

- The agent can still ask questions of its own (that's the model's judgement). With installs and
  checks working, the "how should I verify?" kind should mostly disappear.
- Tasks keep their three levels; a task "auto" level matching chat Auto could come later.
