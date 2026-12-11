# Life of a chat turn

What happens between pressing **Send** and seeing the agent's answer. Three ideas carry the whole
flow:

1. **Sending only gets an acknowledgement.** `POST …/messages` returns `202` straight away. The answer
   arrives only over the session's event stream (SSE).
2. **Everything is an event row.** Every chunk of text, tool call, approval and turn end is written
   to the `events` table first, then published. The row's `id` is the cursor: the stream replays from
   it, and the PWA saves it, so a phone that slept or switched networks picks up exactly where it
   left off.
3. **The sandbox stays warm.** A session's sandbox and agent process survive between turns (30
   minutes idle, paused while post-turn background work is open, up to 4 sessions), so only the
   first turn pays the start-up cost.

## The happy path

```mermaid
sequenceDiagram
  autonumber
  participant P as PWA
  participant R as Relay (app.ts)
  participant DB as SQLite events
  participant Pool as Warm session pool
  participant S as Sandbox (ACP agent)

  P->>R: GET /api/sessions/:id/events?after=N (SSE, stays open)
  R->>DB: replay events with id > N
  R-->>P: missed events, then live ones

  P->>R: POST /api/sessions/:id/messages
  R->>DB: save message + user_message event
  R-->>P: 202 accepted
  R->>Pool: runTurn(session)
  alt no warm sandbox, or its settings changed
    Pool->>S: docker run --rm -i … (agy acp / claude-agent-acp)
    Pool->>S: initialize, then session/resume or session/load (else session/new)
  end
  Pool->>S: session/prompt (text + images)
  loop while the agent works
    S-->>Pool: session/update (text, thoughts, tool calls, plan, usage)
    Pool-->>R: callback, in order
    R->>DB: append event (assistant_delta, tool_call, …)
    R-->>P: SSE id: <event id>
  end
  S-->>Pool: session/prompt result (stop reason, usage)
  R->>DB: save assistant message + turn usage
  R->>DB: turn_done event
  R-->>P: turn_done
  Note over R: then: output-file scan, search indexing,<br/>push notification, start next queued message
```

## When the agent needs you

Approvals (`session/request_permission`) and questions (`elicitation/create` and similar) are JSON-RPC
requests from the agent. The relay holds the request open until you answer. The turn's idle timer is
paused while it waits for you.

```mermaid
sequenceDiagram
  participant S as Sandbox (agent)
  participant R as Relay
  participant P as PWA
  participant Push as Web Push

  S->>R: session/request_permission
  alt auto-deny, auto-allow, session grant or autonomy rule matches
    R-->>S: decision without asking
  else needs a person
    R->>R: save approval + approval_required event
    R-->>P: approval_required (SSE)
    R-->>Push: notification to devices that don't have the app open
    P->>R: POST /api/sessions/:id/approvals/:approvalId (approve / deny / for this session / for this repo)
    R->>R: approval_resolved event
    R-->>S: JSON-RPC response with the decision
  end
```

Questions work the same way through `question_required` → `POST …/questions/:questionId` →
`question_answered`.

## Sending while a turn is running

The composer posts to `POST /api/sessions/:id/queue` instead (a normal send would get `409`). Up to
20 messages wait in `queued_messages`. When a turn ends with `turn_done`, the next one is promoted to a
real message and starts. A cancelled or failed turn **holds** the queue until you act.

## How a turn ends

```mermaid
stateDiagram-v2
  [*] --> Running: POST /messages (or queue promoted)
  Running --> WaitingForYou: approval / question
  WaitingForYou --> Running: you answer
  Running --> Done: agent returns from session/prompt
  Running --> Error: agent error, idle or time limit
  Running --> Cancelled: POST /cancel
  WaitingForYou --> Cancelled: POST /cancel
  Running --> Interrupted: relay restarts or crashes
  Done --> [*]: turn_done, next queued message starts
  Error --> [*]: turn_error, partial text kept
  Cancelled --> [*]: turn_cancelled, sandbox stopped
  Interrupted --> Running: relay comes back and resumes the turn
```

- **Cancel** sends `session/cancel` to the agent, then stops the sandbox. The next turn starts a fresh
  sandbox and reopens the stored agent session.
- **Restart (deploy).** The relay drains: running turns are cancelled with a restart reason and
  recorded in `pending_turns`, and they are resumed when the new relay boots. Sessions whose turn had
  ended but whose agent was still watching background work are kept in `background_waits` while the
  wait lasts, and after any restart (deploy or crash) are asked to check that work and report back.
- **Crash.** On boot, the relay looks for turns from the last hour that started but never ended. It
  keeps the text they had streamed, marks them cancelled, and asks the agent to continue, only once.

## Post-turn wakeups

Agents are instructed to wait synchronously inside the active turn when waiting on CI or deploys
(for example `gh pr checks --watch`), so the active turn stays protected up to the turn limit and
auto-resumes if the relay restarts during a deploy.

If an agent still ends its turn and later sends unsolicited `session/update` frames or
permission/question requests while its sandbox is still warm, the relay opens an autonomous
follow-up turn (`stopReason: "autonomous"`): it streams events to the UI, pauses idle eviction
while explicit background work remains open (bounded by `RELAY_ACP_BACKGROUND_HOLD_MAX_MS`), handles
approvals and questions, saves the reply, sends push notifications, and drains queued messages.

## Where in the code

- Send, queue, approve, answer, cancel routes and the turn itself: `src/server/app.ts`
  (`startTurnExecution`, `safeAppendAndPublish`, `drainQueue`, `recoverCrashedTurns`)
- SSE route with replay: `GET /api/sessions/:id/events` in `src/server/app.ts`; pub/sub in
  `src/server/eventBus.ts`; table and queries in `src/server/db.ts`
- ACP client (JSON-RPC, timers, cancel): `src/server/acpRuntime.ts`; warm pool: `src/server/sessionPool.ts`
- PWA side: `src/web/ChatWorkspace.tsx` (send, reconnect loop), `src/web/chatClient.ts` (stream parser),
  `src/web/cursorStore.ts` (saved cursor in IndexedDB)

Previous: [Overview](01_overview.md). History: [interactive ACP and resilience](../../ai_plan/04_phase2_interactive_acp_and_resilience_spec.md),
[resume and graceful deploys](../../ai_plan/20_agent_session_resume_drain_and_cleanup.md),
[crash recovery](../../ai_plan/26_storage_isolation_and_crash_recovery.md),
[message queue](../../ai_plan/35_message_queue.md),
[post-turn wakeups and warm TTL](../../ai_plan/49_post_turn_wakeups_and_warm_ttl.md).
