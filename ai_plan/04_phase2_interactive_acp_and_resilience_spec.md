# Phase 2 Spec: Interactive ACP Approvals, Warm Session Pooling & Mobile Resilience

## Problem Statement

Phase 1 delivers a working end-to-end Tailscale-secured Relay, SQLite session/event log, Google-only allowlist proxy, and isolated `gemini --acp` Docker sandbox. However, each turn runs synchronously inside a single `POST /api/sessions/:id/messages` HTTP request that starts a fresh sandbox container from scratch, automatically rejects all agent->client interactive RPCs (`-32601`), stores event cursors only in React memory, and lacks a read-only Plan Mode, per-session canonical `realpath` boundary guard, structured question flow, or warm session container reuse. On iPadOS and iOS—where backgrounding Safari drops active sockets within seconds and long coding tasks require inspecting plans and approving edits mid-turn—turns either time out, pause without interactive controls, lose client stream state across app kills, or pay a ~2–3.5s cold container boot tax on every follow-up message.

## Solution

Upgrade System Relay Agent from a synchronous prompt-response loop into an Antigravity-style interactive mobile control plane while preserving every Phase 1 security boundary (`Tailscale-User-Login`, zero host ports, non-root `1001:1001` read-only sandbox, Google-only `relay-proxy`, and no `docker.sock` inside the sandbox):

1. **Asynchronous Turn Execution & Cancellation**: Make `POST /api/sessions/:id/messages` non-blocking (`202 Accepted`), stream intermediate reasoning/tool/approval/question state via monotonic SQLite events over SSE, and support explicit cancellation via `POST /api/sessions/:id/cancel`.
2. **Plan vs. Execute Mode**: Persist per-session `mode` (`"plan" | "execute"`) in SQLite, boot `gemini --acp` with `--approval-mode=plan` in Plan Mode, and give the PWA a mode toggle plus a 1-tap **"Approve Plan & Switch to Execute"** flow.
3. **Layer 2 Canonical `realpath` Path Guard & Tiered Interactive Approvals**: Resolve requested paths through `realpath` before prompting so relative traversal (`..`) and symlink escapes outside `/workspace/repos/<active-repo>` (writes) or `/workspace/{repos/<active-repo>,context,uploaded_documents}` (reads) are denied automatically, while valid Tier-1/Tier-2 operations pause ACP `session/request_permission` and surface thumb-friendly **Approve**, **Approve for Session**, and **Deny** cards alongside structured multiple-choice question cards.
4. **Warm Session Container Pool**: Reuse live `docker run --rm -i` sandbox containers and their `acpSessionId` across consecutive turns with configurable idle timeout (`SANDBOX_WARM_IDLE_MS`) and concurrency caps (`SANDBOX_MAX_WARM_SESSIONS`), dropping Turn 2+ local overhead from ~3s to <200ms while staying safely inside the 20 GB Oracle Cloud RAM budget across 4 concurrent repos.
5. **IndexedDB Cursor Persistence & Instant Resume**: Persist `lastEventId` per session and the active `sessionId` in `IndexedDB`, triggering immediate SSE replay (`?after=<lastEventId>`) on `visibilitychange` and `online` transitions.

## User Stories

1. As a developer working from iPad or iPhone, I want `POST /api/sessions/:id/messages` to return immediately (`202 Accepted`) while the turn executes asynchronously, so that multi-minute turns paused for approvals or questions never time out HTTP requests.
2. As a developer troubleshooting or reviewing code on mobile, I want to start or switch a session between **Plan** (read-only `--approval-mode=plan`) and **Execute** modes, and tap **Approve Plan & Switch to Execute**, so that I can verify an agent's plan before granting edit permissions.
3. As a server owner hosting multiple repositories and live apps, I want a Layer 2 canonical `realpath` Path Guard verifying every requested file read or write before the permission UI even triggers, so that `../other-repo` traversal or symlink escapes are silently and deterministically blocked.
4. As a mobile user reviewing proposed edits or shell commands, I want `gemini --acp` `session/request_permission` calls to pause the turn and display an inline card showing the operation tier, path, command/diff preview, and **Approve** / **Approve for Session** / **Deny** buttons, so that I stay in control of every Tier-1 and Tier-2 change.
5. As a user answering agent design clarifications on a touch screen, I want structured multiple-choice question cards (with optional free-text input) rendered inline in the timeline, so that I can steer the agent with a single tap.
6. As a user needing to stop a runaway or unintended turn, I want a **Cancel** action in the PWA that sends ACP `session/cancel`, expires pending approvals/questions, emits `turn_cancelled`, and frees the session turn lock immediately.
7. As a user having multi-turn conversations across up to 4 repositories, I want active sandbox containers kept warm between turns with idle eviction (`SANDBOX_WARM_IDLE_MS`, default 10 min) and a pool cap (`SANDBOX_MAX_WARM_SESSIONS`, default 4), so that Turn 2+ responds without cold-booting Node/Gemini CLI every time while preventing unbounded RAM growth.
8. As an iOS/iPadOS user whose Safari PWA gets suspended or switches between Wi-Fi and 5G, I want my active `sessionId` and per-session `lastEventId` persisted in `IndexedDB` and reconnected immediately on `visibilitychange` / `online`, so that reopening the app replays missed thoughts, tool calls, permission cards, and message deltas with zero gaps or duplicates.
9. As an operator upgrading an existing Oracle Cloud deployment, I want SQLite schema v2 -> v3 migration to run transactionally without losing any existing Phase 1 sessions, messages, or events.

## Implementation Decisions

### 1. API Contracts & Session Lifecycle (`src/shared/chat.ts`, `src/server/app.ts`)

- **Non-Blocking Message Submission**:
  - `POST /api/sessions/:id/messages` persists the user message and `user_message` event, acquires the per-session active-turn lock (`409` if already running), starts the runtime turn in the background, and returns **`202 Accepted`** with `{ status: "accepted", userMessage }`.
- **Turn Cancellation**:
  - `POST /api/sessions/:id/cancel` cancels an active turn on `:id` (returns `409` if no active turn), triggers ACP `session/cancel` (falling back to terminating the underlying container/process if the agent does not settle promptly), marks any pending approvals/questions in SQLite as cancelled/expired, emits a `turn_cancelled` event, and releases the active-turn lock.
- **Session Mode Creation & Switching**:
  - Extend `CreateSessionRequest` with optional `mode?: "plan" | "execute"` (default `"execute"` for backward compatibility).
  - Add `PATCH /api/sessions/:id` accepting `{ mode: "plan" | "execute" }` (rejects `409` while a turn is actively running). Switching modes recycles any warm container for that session so the next turn boots with the matching CLI flags (`--approval-mode=plan` vs. interactive execute mode).
- **Rich Session Snapshot (`GET /api/sessions/:id`)**:
  - Extend `GetSessionResponse` with `activeTurn: boolean`, `pendingApprovals: ApprovalRecord[]`, and `pendingQuestions: QuestionRecord[]` alongside `session` (including `session.mode`), `messages`, and `latestEventId`.
- **Approval & Question Resolution Endpoints**:
  - `POST /api/sessions/:id/approvals/:approvalId`: accepts `{ decision: "approve" | "approve_session" | "deny" }`, updates SQLite `approvals` (and `session_approved_tools` when `approve_session` is chosen for Tier-1 operations), emits `approval_resolved`, and unblocks the awaiting ACP JSON-RPC response. Rejects unknown IDs (`404`) or already-resolved approvals (`409`).
  - `POST /api/sessions/:id/questions/:questionId`: accepts `{ selectedOptionIds?: string[]; text?: string }`, validates against `allowFreeText` and configured options, updates SQLite `questions`, emits `question_answered`, and unblocks the awaiting ACP callback. Rejects unknown IDs (`404`) or already-answered questions (`409`).

### 2. SQLite Schema v3 Migration (`src/server/db.ts`)

- Because Phase 1's `events` table enforces `CHECK (type IN ('user_message', 'assistant_delta', 'turn_done', 'turn_error'))`, run an explicit transactional v2 -> v3 migration inside `createDatabase`:
  1. Add `mode TEXT NOT NULL DEFAULT 'execute' CHECK (mode IN ('plan', 'execute'))` to `sessions` (guarded by `PRAGMA table_info(sessions)`).
  2. Recreate `events` via a temporary `events_v3` table preserving every existing row (`id`, `session_id`, `type`, `payload_json`, `created_at`) and widening the `CHECK` constraint to:
     `'user_message' | 'assistant_delta' | 'thought_delta' | 'tool_call' | 'approval_required' | 'approval_resolved' | 'question_required' | 'question_answered' | 'turn_done' | 'turn_error' | 'turn_cancelled'`.
  3. Create new tables:
     - `approvals` (`id`, `session_id`, `tool_name`, `tier`, `title`, `detail_json`, `status`, `decision`, `created_at`, `resolved_at`)
     - `session_approved_tools` (`session_id`, `tool_name`, `approved_at`, composite primary key `(session_id, tool_name)`)
     - `questions` (`id`, `session_id`, `prompt`, `options_json`, `allow_free_text`, `status`, `answer_json`, `created_at`, `resolved_at`)
  4. Record `'schema_version' = '3'` in `schema_meta`.

### 3. Layer 2 Canonical `realpath` Path Guard (`src/server/pathGuard.ts`)

- Export pure validation helpers resolving both container-internal paths (`/workspace/repos/<active-repo>/...`, `/workspace/context/...`, `/workspace/uploaded_documents/...`) and host workspace roots (`reposRoot`, `contextRoot`, `uploadedDocsRoot`):
  - For paths whose leaf does not exist yet (e.g., creating a new file), walk upward to the deepest existing ancestor, call `fs.realpathSync` / `fs.promises.realpath`, and re-append normalized remaining segments without permitting `..` traversal past the root.
  - **Write boundary (`mode: "write"`)**: allowed **only** inside canonical `<reposRoot>/<active-repo>` (never `/workspace/context`, `/workspace/uploaded_documents`, or sibling repositories).
  - **Read boundary (`mode: "read"`)**: allowed inside `<reposRoot>/<active-repo>`, `<contextRoot>`, or `<uploadedDocsRoot>` (never sibling repositories or paths outside the workspace roots).
  - Reject symlink chains or `..` segments that escape the permitted boundary with an explicit `PathGuardError`, allowing the ACP permission router to return `"deny"` immediately before emitting an approval card.

### 4. Interactive ACP Runtime, Rich Updates & Fake Agent (`src/server/acpRuntime.ts`, `scripts/fake-acp-agent.mjs`)

- **Interactive JSON-RPC Client Handling**:
  - Replace Phase 1's `-32601` stub for agent->client requests in `StdioAcpRuntime` with explicit handlers for:
    - `session/request_permission`: map requested tool/operation into **Tier 0** (auto-allow read-only tools inside Path Guard read scope), **Tier 1** (writes inside active repo or test/build commands inside sandbox — auto-allow if already present in `session_approved_tools`, otherwise pause and await `approval_required` resolution), and **Tier 2** (always prompt explicitly for deletions, `git commit`, `git push`, or package/dependency installs). Always run `pathGuard` first when file targets are supplied and immediately return deny if validation fails.
    - Structured question requests (`relay/ask_question` and ACP structured user-input elicitation payloads): validate prompt/options, persist pending `questions` row, emit `question_required`, pause until `question_answered`, and return the structured answer over JSON-RPC.
  - Unknown agent->client methods still reply with JSON-RPC `-32601`.
- **Richer `session/update` Parsing**:
  - Parse `agent_message_chunk` -> `assistant_delta`, `agent_thought_chunk` -> `thought_delta`, and `tool_call` / `tool_call_update` -> `tool_call` SSE/SQLite events.
- **Turn Timeout Semantics**:
  - Pause the execution inactivity timeout while waiting on human `approval_required` or `question_required` callbacks (bounded separately or released on `POST /api/sessions/:id/cancel`) so mobile users are not timed out while reviewing a diff or question.
- **Deterministic Test Double (`scripts/fake-acp-agent.mjs`)**:
  - Add deterministic prompt triggers (e.g. `[THOUGHT]`, `[TOOL_CALL]`, `[NEED_APPROVAL_TIER1]`, `[NEED_APPROVAL_TIER2]`, `[NEED_PATH_ESCAPE]`, `[ASK_QUESTION]`, `[SLOW_CANCEL]`) and support `session/cancel` so full HTTP/SSE/SQLite integration tests run cleanly in milliseconds inside Standard Sandbox Mode.

### 5. Warm Session Container Pool (`src/server/sessionPool.ts`, `src/server/sandboxLauncher.ts`, `src/server/config.ts`)

- Introduce a `SessionPool` / warm-handle manager inside `acpRuntime.ts` + `sessionPool.ts` wrapped around long-lived `StdioAcpRuntime` sessions:
  - Keep the spawned child process (`docker run --rm -i ... gemini --acp --approval-mode=...` or `fake-acp-agent.mjs`) open after `session/prompt` completes, retaining its `acpSessionId` and active `mode`.
  - Follow-up turns on the same session reuse the live stdio pipeline (`session/prompt` directly, skipping `docker run` startup, `initialize`, and `session/new`, and without re-injecting duplicate prior history while the same live process holds context; inject DB history fallback only on cold starts / container respawns).
  - Add config knobs in `src/server/config.ts`:
    - `SANDBOX_WARM_IDLE_MS` (default `600000` — 10 minutes)
    - `SANDBOX_MAX_WARM_SESSIONS` (default `4` — safe for 4 concurrent repos on 20 GB RAM)
  - Enforce LRU eviction when adding a new warm session would exceed `SANDBOX_MAX_WARM_SESSIONS` (never evicting a session currently executing an active turn), automatic close/evict on idle expiry, automatic recycle when `sessions.mode` flips (`plan` <-> `execute`) or when a process crashes/errors, and deterministic teardown on `server.close()` / `SIGTERM` / `SIGINT`.
  - Pass `--approval-mode=plan` in `buildDockerSandboxArgs` when session mode is `"plan"`, and avoid appending unsupported flags in `"execute"` mode unless configured.

### 6. Mobile-Resilient PWA UI (`src/web/cursorStore.ts`, `src/web/chatClient.ts`, `src/web/ChatWorkspace.tsx`)

- **IndexedDB Cursor & Active Session Persistence (`src/web/cursorStore.ts`)**:
  - Store `{ sessionId -> lastEventId }` and `activeSessionId` in `IndexedDB` (`system-relay-agent` database), gracefully falling back to in-memory/no-op behavior if `IndexedDB` is unavailable or blocked.
  - On reload or iOS PWA relaunch, restore `activeSessionId`, fetch `GET /api/sessions/:id` (hydrating messages, `activeTurn`, `pendingApprovals`, `pendingQuestions`), and subscribe to `/api/sessions/:id/events?after=<cursor>`.
- **Instant Wake & Network Reconnect**:
  - Trigger immediate SSE reconnect checks when `document.visibilityState === "visible"` or `window` fires `"online"` rather than waiting for exponential backoff timers.
- **Interactive Controls & Timeline Blocks**:
  - **Plan / Execute Mode Toggle**: segmented selector at session creation and in the active session header (`PATCH /api/sessions/:id`), plus a prominent **"Approve Plan & Execute"** action button that switches to Execute mode and triggers execution smoothly.
  - **Cancel Button**: visible during active turns (`POST /api/sessions/:id/cancel`).
  - **Thought & Tool Blocks**: collapsible `<details>` block for streamed `thought_delta` reasoning and compact status pills for `tool_call` updates.
  - **Inline Permission Cards**: display tier badge, title/tool name, path/command detail, and thumb-friendly **Approve**, **Approve for Session** (shown for Tier 1), and **Deny** buttons calling `POST /api/sessions/:id/approvals/:approvalId`.
  - **Inline Structured Question Cards**: render prompt text, tappable choice chips/buttons, optional free-text input (`allowFreeText`), and submit button calling `POST /api/sessions/:id/questions/:questionId`.

## Testing Decisions

- **SQLite Migration & Store Contracts**: Test migrating an existing pre-populated Phase 1 (v2) SQLite database forward to v3 without losing sessions, messages, or events, and verify `approvals`, `session_approved_tools`, `questions`, and new event types round-trip cleanly.
- **Layer 2 Path Guard Unit & Symlink Escape Tests**: Exercise `resolveWorkspaceTarget` against real temp directories and symlinks verifying: valid active-repo writes, valid `/workspace/context` & `/workspace/uploaded_documents` reads, blocked writes to `context`/`uploaded_documents`/sibling repos, blocked `..` traversal, and blocked symlink escapes (including non-existent leaf paths inside valid vs. escaping parent symlinks).
- **HTTP/SSE + Fake ACP Interactive Flow Tests**: Boot `createRelayApp` with real SQLite and extended `fake-acp-agent.mjs` to test end-to-end:
  - `202 Accepted` non-blocking turn submission + streaming `thought_delta` / `tool_call` / `assistant_delta` / `turn_done`.
  - `session/request_permission` pause -> `approval_required` SSE -> `POST /approvals/:id` (`approve`, `approve_session` skipping repeat Tier-1 prompt on same tool, `deny`, plus automatic Path Guard denial for escapes).
  - Structured question pause -> `question_required` SSE -> `POST /questions/:id` -> completion.
  - `POST /api/sessions/:id/cancel` mid-turn aborting `session/prompt`, expiring pending prompts, emitting `turn_cancelled`, and releasing the lock for the next turn.
  - Plan mode (`--approval-mode=plan` flag propagation in `buildDockerSandboxArgs`) -> `PATCH /api/sessions/:id` recycling warm handles.
- **Warm Pool Concurrency & Eviction Tests**: Verify warm process reuse across consecutive turns (`initialize` + `session/new` called once across Turn 1 and Turn 2, `acpSessionId` preserved), idle timeout cleanup, LRU eviction at `maxWarmSessions`, crash recovery, and clean teardown on `server.close()`.
- **PWA Component & Resilience Tests**: Extend `src/web/__tests__/App.test.tsx` (with mocked/fake `IndexedDB` and fetch/SSE streams) to test cursor persistence across component remounts, `visibilitychange`/`online` immediate reconnect, Plan/Execute toggle, Permission card actions, Structured Question submission, and Cancel button behavior.

## Out of Scope

- Mid-session multi-repo switching, read-only context folder picker UI, `uploaded_documents` upload/FTS5 search/living `.md` note editor, Git Inspector diff viewer, per-file revert, and GitHub PAT push/PR broker (**Phase 3**).
- Full PWA manifest icon generation, `vite-plugin-pwa` Service Worker offline asset caching, VAPID Web Push APNs notifications, and **"New version ready — Refresh"** banner (**Phase 4**).

## Further Notes

- Architecture source of truth: [01_system_relay_agent_architecture.md](./01_system_relay_agent_architecture.md) and [03_docker_compose_tailscale_sidecar.md](./03_docker_compose_tailscale_sidecar.md).
- Keep all Phase 1 security boundaries unchanged (`network_mode: service:tailscale`, loopback-only `HOST`, `Tailscale-User-Login`, read-only sandbox with no `docker.sock`, Google-only `relay-proxy`).
