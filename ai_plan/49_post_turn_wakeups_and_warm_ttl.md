# 49 — Post-turn wakeups, foreground CI waits, and 30-minute warm TTL

## Problem

During PR #212 (`feat/brain-read-path`), Claude ended its turn (`stopReason: end_turn`) after starting a background CI check watcher and promised to merge once CI passed. CI completed green 2m 43s later — well within the 10-minute warm sandbox idle TTL — yet nothing came back to the session. A second `end_turn` happened right after merging when Claude promised to report back once the deploy finished.

Investigation uncovered three root causes:

1. **Everything after `end_turn` was dropped.** `LiveAcpConnection.handleStdoutLine` discarded any `session/update` arriving when `this.activeTurn` was `null`, and rejected any post-turn `session/request_permission` / question request with JSON-RPC `-32601`.
2. **Agents detached into background watchers instead of waiting synchronously.** Because `claude-agent-acp` runs over ACP v1, background tasks/watchers started before `end_turn` caused `app.ts` to mark turn-level tasks settled on `turn_done`, while the relay never woke up when the watcher later fired. Furthermore, a self-deploy restart only resumes turns that are **active** at `SIGTERM` (`drain()`).
3. **Warm pool eviction and short default TTL.** `WarmAcpSessionPool` started its 10-minute (`600_000 ms`) idle kill timer immediately after `runTurn` resolved, without checking whether explicit background work remained open, and 10 minutes left tight headroom between manual turns or slow external workflows.

## Decision

Implement all three complementary layers:

1. **Foreground-wait guidance (`RELAY_AGENT_INSTRUCTIONS`)**
   - Instruct agents to wait synchronously inside the active turn (e.g. `gh pr checks --watch`, `gh run watch`) when waiting on CI, workflows, or deploys before acting/reporting back, rather than launching a background watcher and ending the turn. Active foreground turns stay protected up to `RELAY_ACP_TURN_MAX_MS` (60m) and auto-resume across deploy restarts.

2. **Autonomous post-turn wakeups & background-aware warm pool**
   - **`LiveAcpConnection` (`src/server/acpRuntime.ts`)**:
     - Track explicit open background work (`openBackgroundTaskIds` from `background_task_update` / `subagent_update` / `task_update` / `terminal_update`, plus `postTurnOpenToolCallIds`) across `end_turn`, capped by `RELAY_ACP_BACKGROUND_HOLD_MAX_MS` (default `DEFAULT_TURN_MAX_MS`).
     - Parse `session_state_changed` / `state_update` / `session_status` idle/active updates in `extractSessionUpdate`.
     - When idle with a live initialized connection and an unsolicited substantive `session/update` (`agent_message_chunk`, `agent_thought_chunk`, `tool_call`, `plan`) or interactive request (`session/request_permission`, `elicitation/create`, `relay/ask_question`, `session/ask_question`, `session/request_user_input`) arrives, synchronously open an autonomous follow-up turn (`attachAutonomousTurn`) that streams deltas/tools/approvals, settles immediately on explicit `idle` state or after `RELAY_ACP_AUTONOMOUS_SETTLE_MS` (default 10s) of quiet without open tool calls/human waits, and records `stopReason: "autonomous"` usage.
     - Trailing metadata frames (`usage_update`, `session_info_update`, `config_option_update`, etc.) and standalone `background_task_update` frames do not open empty turns; idle `background_task_update` transitions are buffered and replayed if a wakeup opens.
   - **`WarmAcpSessionPool` (`src/server/sessionPool.ts`)**:
     - Register `onAutonomousTurn` handlers, reset `entry.busy = false` before resolving back to `app.ts` (so queued messages drain onto the same warm container), pause idle eviction up to `getRemainingBackgroundHoldMs()` while `hasOpenBackgroundWork()` is true, and prefer evicting plain idle sessions over sessions holding open background work.
   - **Relay server & DB (`src/server/app.ts`, `src/server/db.ts`)**:
     - Share `runManagedTurn` between normal prompts and autonomous wakeups so autonomous turns get the full pipeline: SSE streaming, approvals/questions, message + usage persistence, artifact extraction, push notifications, and `drainQueue`.
     - Include `assistant_delta`, `thought_delta`, and `tool_call` in `db.listOpenTurns` so crashed autonomous turns are recovered on boot.
   - **Live UI (`src/web/ChatWorkspace.tsx`)**:
     - Activate live turn state (`isSending`, clearing stale errors/blank flag) when live SSE turn events arrive without a preceding `user_message`.

3. **Longer warm sandbox idle TTL**
   - Raise default `SANDBOX_WARM_IDLE_MS` / `DEFAULT_WARM_IDLE_MS` from `600_000` (10 min) to `1_800_000` (30 min) in `sandboxLauncher.ts`, `sessionPool.ts`, and `deploy/docker-compose.prod.yml` (update `deploy/.env.production.example` and VM `.env` to match if explicitly pinned).

## Verification

- Fake-ACP integration & unit tests across `acp-runtime.test.ts`, `session-pool.test.ts`, `post-turn-wakeups.test.ts`, and `PostTurnWakeups.test.tsx`.
- `GuideDocs.test.ts`, `pnpm typecheck`, `pnpm lint`, and full `pnpm test`.
