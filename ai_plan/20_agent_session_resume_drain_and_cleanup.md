# 20 — Agent session resume, graceful deploys and agent storage cleanup

## Problem

A deploy (`docker compose up -d --build`) recreates the relay container. Three things go wrong today:

1. **Running turns die.** The relay drives each sandbox over the stdin/stdout of a `docker run`
   child process. When the relay stops, that connection closes; the adapter cancels the turn and
   exits (`ACP connection closed`). Compose gives the relay Docker's default 10 s, and its SIGTERM
   handler exits immediately anyway (`src/server/index.ts`).
2. **The agent loses its context.** The agents already save their full conversations on disk, on
   persistent volumes. But the relay keeps the agent's session ID only in memory
   (`activeAcpSessionId`, `acpRuntime.ts`). After any cold start (deploy, idle recycle, skills
   change) it calls `session/new` and pastes a truncated text summary of recent messages
   (`formatHistoryLines`; `includePriorHistory = !entry` in `sessionPool.ts`). Tool results, files
   read and the agent's own reasoning are gone.
3. **Agent storage grows with orphans.** Every cold start creates a new agent conversation, and
   deleting a relay session never deletes the agent's files.

### Measured on production (2026-11-30)

| Store | Size | Notes |
| --- | --- | --- |
| `relay.db` | 7 MB | `events` ≈ 2.7 MB, mostly `tool_call` rows (4,806) — ≈ 40 KB per turn. Not urgent. |
| Claude transcripts (`system-relay-claude-config`) | 4.8 MB | 22 `.jsonl` files for **3** relay sessions. |
| agy home (`system-relay-gemini-oauth`) | 196 MB | 95 conversations for **10** relay sessions. Largest: 32 MB conversation db + 17.8 MB `brain/` (17.2 MB in `.system_generated`). |

About 9 in 10 agent conversations belong to no relay session.

### Where each agent stores a session

| Agent | Volume → container dir | Per-session files |
| --- | --- | --- |
| Claude | `system-relay-claude-config` → `/home/relay-agent/.claude` | `projects/<cwd with / → ->/<id>.jsonl` |
| agy | `system-relay-gemini-oauth` → `/home/relay-agent/.gemini` | `antigravity-cli/conversations/<id>.db` and `antigravity-cli/brain/<id>/` (same UUID, verified 95 = 95) |

The usage probes also open sessions on these volumes: Claude's probe runs `session/new` in `/tmp`
then `/usage` (`claudeUsage.ts`); agy's runs `agy -p /usage` (`agyProvider.ts`).

## Decision

### 1. Store the agent session ID and reopen it

- Add `sessions.agent_session_id TEXT NULL` (schema 11 → 12). Saved right after the agent's
  `session/new` returns. The relay session ID and the agent's ID stay separate: the agent chooses
  its own ID.
- On a cold start with a stored ID, reopen instead of creating, chosen from the agent's
  `initialize` reply:
  1. `session/resume` when `agentCapabilities.sessionCapabilities.resume` is set — reopens without
     replaying history (Claude: supported in `claude-agent-acp@0.107.0`).
  2. else `session/load` when `agentCapabilities.loadSession` is true — the agent replays history
     as `session/update`s; the relay drops those (the UI already has them) until the response.
  3. else, or if reopening fails (missing file, error): `session/new` plus today's text summary,
     and store the new ID. Never worse than today.
- This is agent-neutral: it uses only standard ACP methods and each agent's own `initialize`
  capabilities, never agent-specific code. Claude, agy and any future ACP agent get reopening
  automatically when they implement `session/resume` or `session/load`; agents that implement
  neither get the summary fallback.
- Reopen in the same `cwd` (`/workspace/repos/<name>`): Claude files transcripts by directory. The
  relay already uses the same path for a session every time.
- Only send the history summary when the session was not reopened.

Effect: full context after any restart or recycle, and one relay session = one agent conversation.

### 2. Graceful deploys: short drain, then resume

- SIGTERM puts the relay in **draining** mode. Running turns continue; nothing new starts.
  The set of turns to wait for only shrinks, so overlapping chat and auto sessions can't keep a
  deploy waiting.
- While draining, nothing is rejected: queued tasks stay queued; a chat message is saved and marked
  to start after the update; the UI shows "Updating: waiting for N running turns".
- Wait up to `RELAY_DRAIN_TIMEOUT_MS` (default **30 s**; `0` = deploy immediately). Then cancel the
  remaining turns cleanly (`session/cancel`) and record them as interrupted.
- On startup the new relay reopens each interrupted session (step 1) and sends "The relay
  restarted while you were working. Continue from where you stopped." — for chat turns too, not
  only tasks (tasks already do this via `recoverAfterRestart`). Then it starts the saved messages.
- Compose: `stop_grace_period` = drain timeout + 15 s margin, so Docker doesn't kill the drain.

Worst case for an interrupted turn: it repeats its last unfinished step.

### 3. One storage convention for every agent

Extend `AgentProviderAdapter` (`providers/types.ts`):

```ts
home: { volume: string; containerDir: string };        // agent's persistent home
sessions?: {
  /** Paths (relative to home) holding one agent session, for delete/size. */
  pathsFor(agentSessionId: string, ctx: { cwd: string }): string[];
  /** List stored agent session IDs with last-modified time, for the orphan sweep. */
  list(): Promise<Array<{ id: string; modifiedAt: string }>>;
};
```

- Resume, cleanup and disk reporting are written once against this; each agent supplies paths.
- New agents use `system-relay-<id>-home`. Existing volumes keep their names (agy's holds its login
  token and conversations; renaming isn't worth the migration) — the adapter declares them.
- The relay doesn't mount the Claude volume, so file work runs in a short helper container:
  `docker run --rm -v <volume>:/h <sandbox image> rm -rf /h/<paths>` (the relay already has
  `docker.sock`).

### 4. Cleanup

- **Delete with the session:** deleting a relay session deletes its agent files.
- **Retention:** unpinned sessions with no activity (messages and turns, not just opening) for
  `AGENT_SESSION_RETENTION_DAYS` (default 30) lose their agent files; the chat stays viewable in the relay, and reopening it falls back to the summary.
  The step is written as "archive, then delete locally" behind `AGENT_SESSION_ARCHIVE`: until the
  archive from plan 21 exists, the archive step is a no-op and this only deletes. Plan 21 plugs in
  the upload without changing this code path.
- **One-time orphan sweep:** delete agent sessions not referenced by any `agent_session_id` and
  not modified in the last 24 h (so nothing in use is touched). Existing sessions have no stored ID
  yet, so their old conversations go too; they fall back to the summary, as they do today.
- **Probes:** no special handling. Their throwaway sessions are unreferenced, so the daily sweep
  removes them after 24 h (decided while building PR C: one mechanism for both agents).
- **As built (PR C):** adapters declare `sessionStorage` (volume, per-session paths, index glob);
  `agentStorage.ts` does the file work in a helper container (sandbox image, `--network none`).
  Maintenance runs a minute after startup, then daily. Settings: `AGENT_SESSION_RETENTION_DAYS`
  (default 30, `0` = never) and `AGENT_SESSION_SWEEP` (`on` | `dry-run` | `off`, default `on`).
  The one-time orphan cleanup is simply the first daily sweep.

### 5. Later

Compact `events`: merge each tool call's update rows into its final row after the turn ends. The
database is 7 MB, so this waits until it matters.

## Delivery

| PR | Scope |
| --- | --- |
| A | `agent_session_id`, reopen via resume/load, summary only as fallback. Fake ACP agent learns `session/resume` and `session/load` for tests. |
| B | Drain on SIGTERM, saved messages during drain, auto-resume of interrupted chat and task turns, compose `stop_grace_period`, UI banner. |
| C | Adapter `home`/`sessions` convention, delete-with-session, retention, orphan sweep, probe cleanup. |

## Testing

- Unit: schema migration; reopen order (resume → load → new) and fallback on error; history replay
  ignored during `session/load`; drain stops new turns and saves messages; startup resumes
  interrupted turns; cleanup paths per agent; sweep keeps referenced and recent sessions.
- Manual on production: start a long chat turn and a task, deploy, confirm both continue with full
  context and no `ACP connection closed` errors; confirm the conversation count stays at one per
  relay session.

## Open questions

- Does agy's ACP mode advertise `loadSession` or `sessionCapabilities.resume`? Check its
  `initialize` reply on the server before PR A. Without it, agy keeps the summary fallback but
  still gets cleanup.
- Does `agy -p /usage` create a conversation, and can we learn its ID to delete it? It runs in
  agy's headless print mode, only when the usage view is open, cached 60 s
  (`providerControl.ts`), so at most one per minute. If it does create one and we can't get the ID,
  run the probe with a temporary copy of the login token instead of the shared home.
- Retention: 30 days (agreed 2026-11-30).
