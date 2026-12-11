# 51 — Background waits survive crashes, not only deploys

Status: accepted · 2026-12-11 · area: agents

## Problem

Plan 50 wakes a session after a deploy when its agent had ended a reply but was still waiting on
background work ("I'll confirm when it's live"). It records those sessions only in `drain()`, at the
moment of a clean shutdown. A crash, an OOM kill, or a deploy where the relay is killed before the
drain finishes never reaches that line, so the promised follow-up is lost again.

A `pending_turns` row written earlier would not work either. Sending a message, `drainQueue`,
plan 49's autonomous wake-ups and archiving all treat any pending turn as "busy until the restart",
so a row that lives for the whole wait would block them.

## Decision

- New table **`background_waits`** (`session_id` PK → sessions, `started_at`). A row means: this
  session's turn has ended, and its agent still has background work open in the warm pool.
- `syncBackgroundWaits()` makes the table equal to the warm pool's idle entries with
  `openBackgroundWork` (task sessions excluded). It runs right after every turn ends, every 15 s,
  and once more in `drain()` before the sandboxes close. After that it stops, because a closed pool
  would look like every wait had ended.
- A turn starting in the session (your message, an autonomous wake-up, a resume) clears its row: the
  agent is working, not waiting. When that turn ends, the sync adds the row back if the wait is still
  open.
- On boot, after crash recovery and `pending_turns`, `resumeBackgroundWaits()` clears every row and
  sends `CHAT_BACKGROUND_RESUME_PROMPT` into each session that has no running or pending turn. Rows
  older than 6 hours are dropped. Only then does syncing start.
- `drain()` no longer writes `pending_turns` rows of kind `background` (plan 50). The kind stays in
  the CHECK constraint and `resumePendingTurns()` still handles it, for rows written by plan 50's
  version.

## Out of scope

- Background work that outlives its warm sandbox (evicted, or past `RELAY_ACP_BACKGROUND_HOLD_MAX_MS`):
  the sync drops the row, as the work is already gone and no restart is involved.
- Up to 15 s of drift for background work that starts after a turn has ended. Work started during a
  turn is recorded when that turn ends.
