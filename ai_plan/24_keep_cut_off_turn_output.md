# 24 — Keep the output of cut-off turns

## Problem

When a turn stopped before finishing, everything it had streamed disappeared from the chat, live
and after a reload. Most visible on deploys: a session that runs `docker compose up` itself is
always still running when the relay drains (plan 20), so its turn is always cut off.

Nothing was deleted. Every `assistant_delta`, `thought_delta` and `tool_call` is written to
`events` as it streams. But:

- the reply was saved as a message only on `turn_done`;
- `reconstructTurnActivities` dropped the turn's activity on `turn_cancelled` / `turn_error` and
  never collected `assistant_delta` text;
- the client cleared the streamed text and activity on `turn_cancelled` / `turn_error`.

The same happened on the user's Cancel and on errors. A reload during a running turn also lost the
reply text written so far (only tool calls and thinking came back).

## Decision

1. **From now on, save the partial reply.** When a turn is cut off (relay update, Cancel, error)
   and the agent wrote anything, the relay saves an assistant message with the text so far.
   `turn_cancelled` and `turn_error` carry it as `message`, and the turn's activity attaches to it
   the same way `turn_done` works. The agent's summary fallback (plan 20) then also includes it.
2. **Rebuild past cut-off turns from events, display only.** On load, a cut-off turn with no
   saved reply becomes a message `interrupted-<eventId>`, placed right after the message it
   followed. This also covers turns the relay never ended (killed without draining): ended by the
   next `user_message`, or at the end when no turn is running (`getSession({ turnRunning })`).
   Revert and retry drop rebuilt turns that follow the reverted message.
   Not written to `messages`: they are ordered by `rowid` (pagination, revert, retry), so rows
   added afterwards would land at the end.
3. **`ChatMessage.interrupted`** (`restart` | `cancelled` | `error`) is derived from events, not
   stored. The UI shows "Stopped by …" under the reply and offers Retry / Revert as for a failed
   reply.
4. **Reload during a turn:** `GetSessionResponse.activeTurnText` returns the reply text so far.
   Follow-up after testing on production: the page reopens the event stream from its saved cursor
   while the session loads. On a big session the snapshot arrives after newer live events, and the
   page then discarded the whole snapshot (text, tool calls, running state). Live events now wait
   until the session has loaded; events up to its `latestEventId` are treated as already loaded,
   which also stops text replayed during the reload from showing twice.
   The page, service worker and manifest are served with `Cache-Control: no-cache`, so a browser
   (iOS home screen app) checks for the new app after a deploy instead of running a cached one.
5. **Usage badges are matched by `messageId`.** They used to be matched by position, which would
   shift once replies without usage exist. Old rows without an ID keep the positional fallback.

## Testing

- `interrupted-turns.test.ts`: rebuild, placement, saved replies, never-ended turns, revert/retry,
  pages.
- `graceful-drain.test.ts`: a drained turn keeps its partial reply, and it is shown before the
  resume prompt after the restart.
- `turnUsagePairing.test.ts`: usage pairing by message ID.
