# 50 — Report back on background work a deploy restart stopped

Status: accepted · 2026-12-11 · area: agents

## Problem

Agents often end a reply with "I'll confirm when it's live" and keep a watcher running in the
background (`gh run watch`, a polling loop). Plan 49 keeps the sandbox warm while that work is open
and turns the watcher's completion into an autonomous follow-up turn. This works for CI waits.

It can never work for a **deploy of the relay itself**. The deploy restarts the relay, the drain
closes every warm sandbox, and the watcher dies with it. The drain only records turns that are still
*running* (`pending_turns` kind `resume`). A turn that has already ended, with only background work
open, leaves no record. After the restart nobody remembers that the agent owed you an answer, and the
promised confirmation never arrives. This was seen on 2026-12-10 and 2026-12-11: you had to ask "how
was the deployment" each time.

## Decision

- `WarmPoolEntrySnapshot.openBackgroundWork`: true when an idle pool entry's connection still has
  open background work (`LiveAcpConnection.hasOpenBackgroundWork()`, plan 49).
- `drain()` adds a `pending_turns` row of kind **`background`** for each such session that has no
  running turn and is not a task session.
- `resumePendingTurns()` starts `CHAT_BACKGROUND_RESUME_PROMPT` in those sessions after boot. The
  agent's conversation is reopened as for any resume (plan 20), so it knows what it was waiting for.
  The prompt tells it the restart stopped the work, to check the result (`gh run view`,
  `gh pr checks`) and to tell you how it went.
- `pending_turns.kind` CHECK gains `'background'`. Existing databases are migrated by rebuilding the
  table (`ensurePendingTurnBackgroundKind`), as plan 34 did for `artifacts`.

## Out of scope

- Crashes (no drain): background work cut off by a crash is not recorded. Crash recovery (plan 26)
  only resumes turns that were running.
- Background work in task sessions: the task runner already resumes running tasks.
