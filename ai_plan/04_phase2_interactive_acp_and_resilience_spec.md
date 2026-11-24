# Phase 2 Spec: Interactive ACP Approvals, Warm Session Pooling, Flexible Resource Scope & Mobile Resilience

## Problem Statement

Phase 1 delivers a working end-to-end Tailscale-secured Relay, SQLite session/event log, Google-only allowlist proxy, and isolated `agy acp` Docker sandbox. However, every session must attach strictly to a single Git repository, runs synchronously inside a single `POST /api/sessions/:id/messages` HTTP request that boots a fresh container per turn, rejects all agent->client interactive RPCs (`-32601`), stores event cursors only in React memory, and lacks a read-only Plan Mode, per-session canonical `realpath` boundary guard, structured question flow, or warm session reuse.

In practice, developers also want to:
1. Work on a writable target repository (`repos/<new-repo>`) while referencing non-Git code or docs placed in `context/` (including nested inner subfolders) or `uploaded_documents/` — e.g., replicating patterns from a private context folder into a repository.
2. Start a read-only session attached solely to a `context/` folder, an inner subfolder, or `uploaded_documents/` with **zero target repository** attached.
3. Inspect plans, tap through Tier-1/Tier-2 approvals and structured questions from iPad/iPhone without HTTP timeouts, dropped SSE cursors, or ~2–3.5s cold-start lag on every follow-up turn.

## Solution

Upgrade System Relay Agent from a repo-only synchronous prompt-response loop into an Antigravity-style interactive mobile control plane while preserving every Phase 1 security boundary (`Tailscale-User-Login`, zero host ports, non-root `1001:1001` read-only sandbox, Google-only `relay-proxy`, and no `docker.sock` inside the sandbox):

1. **Flexible Resource Attachments & Context-Only Sessions**: Make target `repoName` optional (`string | null`) and support attaching read-only folders, inner subfolders, or files from `repos`, `context`, or `uploaded_documents` (browsable via `GET /api/resources` and editable mid-session via `PATCH /api/sessions/:id`). Context-only sessions (`repoName === null`) run strictly read-only (ACP `session/set_mode` `plan`) and omit `:rw` repository mounts altogether.
2. **Asynchronous Turn Execution & Cancellation**: Make `POST /api/sessions/:id/messages` non-blocking (`202 Accepted`), stream intermediate reasoning/tool/approval/question state via monotonic SQLite events over SSE, and support explicit cancellation via `POST /api/sessions/:id/cancel`.
3. **Plan vs. Execute Mode**: Persist per-session `mode` (`"plan" | "execute"`) in SQLite, put `agy acp` into Plan Mode via ACP `session/set_mode` (`modeId: "plan"`) (enforced for context-only sessions), and give the PWA a mode toggle plus a 1-tap **"Approve Plan & Switch to Execute"** flow.
4. **Layer 2 Canonical `realpath` Path Guard & Tiered Interactive Approvals**: Resolve requested paths through `realpath` before prompting so relative traversal (`..`) and symlink escapes outside `repos/<active-repo>` (writes) or `{repos/<active-repo>, explicitly attached resources}` (reads) are denied automatically, while valid Tier-1/Tier-2 operations pause ACP `session/request_permission` and surface thumb-friendly **Approve**, **Approve for Session**, and **Deny** cards alongside structured multiple-choice question cards.
5. **Warm Session Container Pool**: Reuse live `docker run --rm -i` sandbox containers and their `acpSessionId` across consecutive turns with configurable idle timeout (`SANDBOX_WARM_IDLE_MS`) and concurrency caps (`SANDBOX_MAX_WARM_SESSIONS`), dropping Turn 2+ local overhead from ~3s to <200ms while staying safely inside the 20 GB Oracle Cloud RAM budget across 4 concurrent sessions.
6. **IndexedDB Cursor Persistence & Instant Resume**: Persist `lastEventId` per session and the active `sessionId` in `IndexedDB`, triggering immediate SSE replay (`?after=<lastEventId>`) on `visibilitychange` and `online` transitions.

## User Stories

1. As a developer working from iPad or iPhone, I want to start a session either against a writable target repository with extra `context/` or `uploaded_documents/` inner folders attached `:ro`, or purely against `context/` / `uploaded_documents/` folders with no repo selected (`None (Read-Only)`), so that I can investigate private reference code and replicate patterns safely.
2. As a developer working across nested reference projects, I want to browse folders and inner subfolders under `repos`, `context`, and `uploaded_documents` and attach or remove resources both when creating a session and mid-chat, so that Gemini sees the exact files needed without exposing hidden dotfiles like `.git` or `.env*`.
3. As a mobile user, I want `POST /api/sessions/:id/messages` to return immediately (`202 Accepted`) while the turn executes asynchronously, so that multi-minute turns paused for approvals or questions never time out HTTP requests.
4. As a developer reviewing code or asking questions on mobile, I want to start or switch a repo session between **Plan** (read-only ACP `session/set_mode` `plan`) and **Execute** modes, and tap **Approve Plan & Switch to Execute**, while keeping context-only (`repoName === null`) sessions locked to read-only **Plan** mode.
5. As a server owner hosting multiple repositories and live apps, I want a Layer 2 canonical `realpath` Path Guard verifying every requested file read or write strictly against the session's active repo and attached resource paths before the permission UI even triggers, so that `../other-repo` traversal or symlink escapes are silently and deterministically blocked.
6. As a mobile user reviewing proposed edits or shell commands, I want `agy acp` `session/request_permission` calls to pause the turn and display an inline card showing the operation tier, path, command/diff preview, and **Approve** / **Approve for Session** / **Deny** buttons, so that I stay in control of every Tier-1 and Tier-2 change.
7. As a user answering agent design clarifications on a touch screen, I want structured multiple-choice question cards (with optional free-text input) rendered inline in the timeline, so that I can steer the agent with a single tap.
8. As a user needing to stop a runaway or unintended turn, I want a **Cancel** action in the PWA that sends ACP `session/cancel`, expires pending approvals/questions, emits `turn_cancelled`, and frees the session turn lock immediately.
9. As a user having multi-turn conversations across up to 4 active sessions, I want sandbox containers kept warm between turns with idle eviction (`SANDBOX_WARM_IDLE_MS`, default 10 min) and a pool cap (`SANDBOX_MAX_WARM_SESSIONS`, default 4), so that Turn 2+ responds without cold-booting Antigravity CLI every time while preventing unbounded RAM growth.
10. As an iOS/iPadOS user whose Safari PWA gets suspended or switches between Wi-Fi and 5G, I want my active `sessionId` and per-session `lastEventId` persisted in `IndexedDB` and reconnected immediately on `visibilitychange` / `online`, so that reopening the app replays missed thoughts, tool calls, permission cards, and message deltas with zero gaps or duplicates.
11. As an operator upgrading an existing Oracle Cloud deployment, I want SQLite schema v2 -> v3 migration to run transactionally without losing any existing Phase 1 sessions, messages, or events.

## Implementation Decisions

### 1. Flexible Resource Browsing, Scoping & API Contracts (`src/shared/chat.ts`, `src/server/resources.ts`, `src/server/app.ts`)

- **Resource Types (`src/shared/chat.ts`)**:
  - `ResourceZone = "repos" | "context" | "uploaded_documents"`
  - `AttachedResource = { zone: ResourceZone; path: string; kind?: "directory" | "file" }`
  - `ResourceEntry = { zone: ResourceZone; name: string; path: string; kind: "directory" | "file" }`
  - `ListResourcesResponse = { zone: ResourceZone; currentPath: string; entries: ResourceEntry[] }`
  - `SessionRecord` stores `repoName: string | null`, `attachedResources: AttachedResource[]`, and `mode: "plan" | "execute"`.
- **Workspace Resource Browser (`GET /api/resources?zone=<zone>&path=<subpath>`, `src/server/resources.ts`)**:
  - Lists entries inside `reposRoot`, `contextRoot`, or `uploadedDocsRoot` including arbitrary nested inner subfolders and files.
  - Excludes all dotfiles and dotdirs (e.g. `.git`, `.env`, `.env.local`, `.DS_Store`) both from listings and attachment validation.
  - Validates relative subpaths (`no ..`, `no NUL`, `no leading / or \`) and verifies canonical `realpath` remains strictly within the canonical zone root, blocking symlink escapes.
  - Missing zone root with empty `subpath` returns empty `entries: []` cleanly; invalid/missing non-empty `subpath` returns `400`/`404`.
- **Session Creation & Updating**:
  - `POST /api/sessions`: accepts optional `repoName?: string | null`, optional `attachedResources?: AttachedResource[]`, optional `mode?: "plan" | "execute"`, and optional `title`. Requires either a valid `repoName` OR >= 1 valid `attachedResource`.
  - When `repoName === null`, `mode` defaults to `"plan"` and explicit `"execute"` is rejected with `400`. When `repoName !== null`, `mode` defaults to `"execute"`.
  - `PATCH /api/sessions/:id`: updates `mode` and/or `attachedResources` (returns `409` while a turn is actively running, `400` if trying to set `mode: "execute"` or empty resources on a `repoName === null` session). Updating `mode` or `attachedResources` recycles any warm container for that session so the next turn boots with updated ACP `session/set_mode` / `--add-dir` flags.
- **Non-Blocking Message Submission & Cancellation**:
  - `POST /api/sessions/:id/messages` persists the user message and `user_message` event, acquires the per-session active-turn lock (`409` if already running), validates that target `repoName` (if set) and `attachedResources` remain valid on disk (`400` if missing), starts the runtime turn in the background, and returns **`202 Accepted`** with `{ status: "accepted", userMessage }`.
  - `POST /api/sessions/:id/cancel` cancels an active turn on `:id` (returns `409` if no active turn), triggers ACP `session/cancel` (falling back to terminating the underlying container/process if the agent does not settle promptly), marks any pending approvals/questions in SQLite as expired, emits `turn_cancelled`, and releases the active-turn lock.
- **Rich Session Snapshot (`GET /api/sessions/:id`)**:
  - Extends `GetSessionResponse` with `activeTurn: boolean`, `pendingApprovals: ApprovalRecord[]`, and `pendingQuestions: QuestionRecord[]` alongside `session` (`repoName`, `attachedResources`, `mode`), `messages`, and `latestEventId`.
- **Approval & Question Resolution Endpoints**:
  - `POST /api/sessions/:id/approvals/:approvalId`: accepts `{ decision: "approve" | "approve_session" | "deny" }`, updates SQLite `approvals` (and `session_approved_tools` when `approve_session` is chosen for Tier-1 operations), emits `approval_resolved`, and unblocks the awaiting ACP JSON-RPC response (`404`/`409` for unknown/already-resolved).
  - `POST /api/sessions/:id/questions/:questionId`: accepts `{ selectedOptionIds?: string[]; text?: string }`, validates against `allowFreeText` and configured options, updates SQLite `questions`, emits `question_answered`, and unblocks the awaiting ACP callback (`404`/`409` for unknown/already-answered).

### 2. SQLite Schema v3 Migration (`src/server/db.ts`)

- Upgrade existing v2 databases transactionally inside `createDatabase`:
  1. Run `PRAGMA foreign_keys = OFF` outside the transaction so table rebuilds do not cascade-delete `messages` or `events`.
  2. Inside a single transaction:
     - Rebuild `sessions` (via `sessions_v3`) making `repo_name TEXT NULL`, adding `mode TEXT NOT NULL DEFAULT 'execute' CHECK (mode IN ('plan', 'execute'))`, and adding `attached_resources_json TEXT NOT NULL DEFAULT '[]'`, copying all existing Phase 1 rows losslessly.
     - Rebuild `events` (via `events_v3`) preserving every existing row (`id`, `session_id`, `type`, `payload_json`, `created_at`) and widening the `CHECK` constraint to:
       `'user_message' | 'assistant_delta' | 'thought_delta' | 'tool_call' | 'approval_required' | 'approval_resolved' | 'question_required' | 'question_answered' | 'turn_done' | 'turn_error' | 'turn_cancelled'`.
     - Recreate `idx_events_session_id` and create `approvals`, `session_approved_tools`, and `questions` tables.
     - Record `'schema_version' = '3'` in `schema_meta`.
  3. Re-enable `PRAGMA foreign_keys = ON` and assert `PRAGMA foreign_key_check` passes cleanly.

### 3. Sandbox Launch Scoping (`src/server/sandboxLauncher.ts`)

- Support `SandboxTarget = { repoName: string | null; attachedResources?: AttachedResource[]; mode?: SessionMode }` in `buildDockerSandboxArgs` (preserving string `repoName` overload for backward compatibility):
  - When `repoName !== null`: mount `${reposRoot}:/workspace/repos:rw` and set `-w /workspace/repos/${repoName}`.
  - When `repoName === null` (context/docs-only session): require >= 1 attached resource, set `-w` / `sessionCwd` to the first attached resource's container directory, omit the `:rw` `/workspace/repos` mount completely, and mount `repos:ro` only if an attached resource explicitly references `zone: "repos"`.
  - Switch `agy acp` to Plan Mode via ACP `session/set_mode` (`modeId: "plan"`) whenever effective mode is `"plan"` (always enforced for `repoName === null`).
  - Pass repeatable `--add-dir <containerDir>` flags on `agy acp --stdio --disable-telemetry` for every unique attached resource directory outside `-w` so `agy acp` can inspect attached `context/` or `uploaded_documents/` inner folders directly.

### 4. Layer 2 Canonical `realpath` Path Guard (`src/server/pathGuard.ts`)

- Export pure validation helpers resolving container paths (`/workspace/repos/...`, `/workspace/context/...`, `/workspace/uploaded_documents/...`) and host workspace roots (`reposRoot`, `contextRoot`, `uploadedDocsRoot`):
  - For paths whose leaf does not exist yet, walk upward to the deepest existing ancestor, call `realpath`, and re-append normalized remaining segments without permitting `..` traversal past the root.
  - **Write boundary (`mode: "write"`)**: allowed **only** when `repoName !== null` and canonical target stays inside `<reposRoot>/<active-repo>` (never in `context-only` sessions, `context`, `uploaded_documents`, or sibling repos).
  - **Read boundary (`mode: "read"`)**: allowed **only** inside `<reposRoot>/<active-repo>` (when `repoName !== null`) OR inside the canonical host paths of the session's explicitly attached `attachedResources` (preventing unattached context/docs or sibling repo reads).
  - Reject dotfile secrets (`.git`, `.env*`), `..` segments, and symlink escapes with `PathGuardError`, allowing the ACP permission router to return `"deny"` immediately before emitting an approval card.

### 5. Interactive ACP Runtime, Rich Updates & Fake Agent (`src/server/acpRuntime.ts`, `scripts/fake-acp-agent.mjs`)

- **Interactive JSON-RPC Client Handling**:
  - Replace Phase 1's `-32601` stub for agent->client requests in `StdioAcpRuntime` with explicit handlers for:
    - `session/request_permission`: run `pathGuard` first when file targets are supplied (auto-deny escapes immediately); otherwise map into **Tier 0** (auto-allow read-only tools inside scope), **Tier 1** (active-repo edits or sandbox commands — auto-allow if in `session_approved_tools`, else await `approval_required`), and **Tier 2** (always prompt explicitly for deletes, `git commit`, `git push`, dependency installs).
    - Structured question requests (`relay/ask_question` and ACP user-input elicitation): persist pending `questions` row, emit `question_required`, pause until `question_answered`, and reply over JSON-RPC.
  - Unknown agent->client methods still reply with JSON-RPC `-32601`.
- **Prompt Scope Context & Rich Updates**:
  - Prepend a concise `Workspace scope:` header when `attachedScopePaths` is non-empty (or `repoName === null`) so the agent sees attached `/workspace/...` paths explicitly.
  - Parse `agent_thought_chunk` -> `thought_delta` and `tool_call` / `tool_call_update` -> `tool_call` events.
- **Turn Timeout & Fake Agent**:
  - Pause inactivity turn timeout while awaiting human `approval_required` or `question_required` callbacks.
  - Extend `scripts/fake-acp-agent.mjs` with `session/cancel` handling and deterministic triggers (`[SLOW_CANCEL]`, `[THOUGHT]`, `[TOOL_CALL]`, `[NEED_APPROVAL_TIER1]`, `[NEED_APPROVAL_TIER2]`, `[NEED_PATH_ESCAPE]`, `[ASK_QUESTION]`).

### 6. Warm Session Container Pool (`src/server/sessionPool.ts`, `src/server/config.ts`)

- Maintain warm stdio handles keyed by `sessionId` retaining `acpSessionId`, `mode`, and attached resource fingerprint:
  - Reuse live processes/containers across consecutive turns (skipping `docker run` boot and `initialize`/`session/new` so Turn 2+ local overhead stays <200ms). Inject DB `priorMessages` context fallback only on cold starts / container respawns.
  - Add config knobs `SANDBOX_WARM_IDLE_MS` (default `600000`) and `SANDBOX_MAX_WARM_SESSIONS` (default `4`).
  - Enforce LRU eviction of oldest **idle** handles at capacity, idle timeout shutdown, automatic recycle on `mode` or `attachedResources` changes via `PATCH /api/sessions/:id` or crash/cancel, and graceful teardown on `server.close()` / `SIGTERM` / `SIGINT`.

### 7. Mobile-Resilient PWA UI (`src/web/cursorStore.ts`, `src/web/chatClient.ts`, `src/web/ChatWorkspace.tsx`)

- **IndexedDB Cursor & Active Session Persistence (`src/web/cursorStore.ts`)**:
  - Persist per-session `lastEventId` and `activeSessionId` in `IndexedDB` (`system-relay-agent` DB, with graceful fallback if unavailable) and trigger immediate SSE replay (`?after=<lastEventId>`) on `visibilitychange` (`visible`) and `window` `online`.
- **Flexible Session Setup, Mode Controls & Interactive Cards (`src/web/ChatWorkspace.tsx`)**:
  - Upgrade the **New Session** form with an optional **Target Repo** selector (defaulting to `None (Read-Only Context/Docs)` when no repos or context-only mode is wanted), **Plan / Execute** mode selector (locked to Plan when Target Repo is `None`), and a **`+ Attach Folder / File`** browser (`GET /api/resources`) supporting drilling down into nested inner subfolders in `context/`, `uploaded_documents/`, and `repos/` with removable resource chips.
  - Expose **`+ Attach`** and Plan/Execute toggle in the active session header (`PATCH /api/sessions/:id`), **"Approve Plan & Execute"** quick button, active-turn **Cancel** button, collapsible reasoning blocks, tool pills, inline Permission Cards, and Structured Question Cards.

## Testing Decisions

- **Resource Browser & Validator (`src/server/__tests__/resources.test.ts`)**: Verify zone browsing (`repos`, `context`, `uploaded_documents`), deep nested inner folders/files, dotfile/dotdir exclusion, symlink & `..` traversal rejection, and missing root handling.
- **SQLite Migration & Store Contracts**: Test migrating an existing pre-populated Phase 1 (v2) SQLite database forward to v3 without losing sessions, messages, or events, nullable `repoName`, `attachedResources`, `updateSession`, and `approvals` / `session_approved_tools` / `questions` round-trips.
- **Sandbox Scoping & Layer 2 Path Guard**: Verify `agy acp --stdio --disable-telemetry`, `--add-dir` for attached inner folders, ACP `session/set_mode` (`modeId: "plan"`), omission of `:rw` repo mount in context-only (`repoName: null`) sessions, and real-filesystem/symlink escape tests enforcing attached-only reads and active-repo-only writes.
- **HTTP/SSE + Fake ACP + Warm Pool Tests**: Verify `202 Accepted` streaming, `POST /cancel`, interactive Tier 0/1/2 approvals, structured questions, escape auto-denial, warm process reuse across turns, idle/LRU eviction, and `attachedResources` / `mode` switch recycling.
- **PWA Component & Resilience Tests**: Extend `src/web/__tests__/App.test.tsx` to cover optional Target Repo (`None (Read-Only)`), nested inner-folder attachment picker in New Session & session header, `IndexedDB` cursor persistence across remount, `visibilitychange`/`online` wake reconnect, mode toggle, permission cards, question cards, and Cancel button.

## Out of Scope

- Mid-session target repo switching (`repoName` change on an existing session), Document Library upload/FTS5 indexing/living `.md` note diff commits, mobile Git diff inspector, per-file revert, and GitHub PAT push/PR broker (**Phase 3**).
- Full PWA manifest icon generation, `vite-plugin-pwa` Service Worker offline asset caching, VAPID Web Push APNs notifications, and **"New version ready — Refresh"** banner (**Phase 4**).

## Further Notes

- Architecture source of truth: [01_system_relay_agent_architecture.md](./01_system_relay_agent_architecture.md) and [03_docker_compose_tailscale_sidecar.md](./03_docker_compose_tailscale_sidecar.md).
- Keep all Phase 1 security boundaries unchanged (`network_mode: service:tailscale`, loopback-only `HOST`, `Tailscale-User-Login`, read-only sandbox with no `docker.sock`, Google-only `relay-proxy` including `daily-cloudcode-pa.googleapis.com` for `agy acp`).
