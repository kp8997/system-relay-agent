# 16 — Usage for all agents, and Claude limits before the first turn

## Problem

After Phase 13 deployed with both agents signed in, Provider Inspector → Usage for Claude Code showed a red
"Claude didn't report plan limits." The Usage tab also showed only one agent at a time.

## Finding (checked on the production server, 2026-11-29)

The relay reads Claude's plan limits by running `/usage` in a throwaway `claude-agent-acp` 0.107.0 sandbox
session. On the server it answered with only the "This session" and "What's using your limits?" sections:
no `### Limits`, no subscription line. In the adapter, `formatUsageResponse` writes limits only when Claude
Code's usage response has `rate_limits_available`. Claude Code learns them from its own API responses, and a
fresh probe session has made 0 requests. So this is an expected state, not a failure.

Real Claude turns do carry the limits: the adapter forwards each `rate_limit_event` as
`_meta["_claude/rateLimit"]` on `usage_update`, which the relay already records (`noteRateLimit`) and shows
through the usage fallback. They were kept in memory only, so a restart lost them.

## Decisions

1. **No limits yet is a note, not an error.** The Claude adapter returns status `unsupported` with the note
   "Claude shares its 5-hour and weekly limits after its first turn on this relay…", plus the subscription
   tier when Claude reports one. The panel shows the note and a Refresh button (no red alert).
2. **Limits reported during turns survive restarts.** Stored per agent in `relay_settings`
   (`live_rate_limits:<agentId>`); entries older than 7 days or past their reset are ignored as before.
3. **Usage shows every agent.** The agent picked in the inspector comes first; every other agent that
   supports quotas follows, each under its name, each with its own Refresh. The Overview summary is
   unchanged (selected agent only).

## Not done

- No extra Claude request just to learn limits: it would spend the user's quota for a display.
- Per-repo verification logins (discussed the same day) are a separate follow-up.

## Verification

- Server: a fresh-session `/usage` (the server's real output) gives `unsupported` + the note, no error;
  limits noted in one provider-control instance are shown by a new one on the same database.
- Web: the Usage tab with Antigravity + Claude renders both, Claude with the note and no alert.
- `pnpm typecheck`, `pnpm lint`, full Vitest run pass.
