# Phase 10 Spec: Background Tasks & Subagents, Error Retry/Revert, Safari/iPadOS Multi-Format Images, Cross-Session Notification Center & Multi-Provider Quota Telemetry

- **Target Modules:** `src/shared/chat.ts`, `src/server/backgroundTaskTracker.ts` (new), `src/server/acpRuntime.ts`, `src/server/sessionAttachments.ts`, `src/server/db.ts`, `src/server/eventBus.ts`, `src/server/notificationHub.ts` (new), `src/server/providers/types.ts`, `src/server/providers/agyProvider.ts`, `src/server/providers/registry.ts`, `src/server/providerControl.ts`, `src/server/app.ts`, `scripts/fake-acp-agent.mjs`, `src/web/icons.tsx`, `src/web/imageMeta.ts`, `src/web/imageOptimizer.ts`, `src/web/BackgroundTasksBar.tsx` (new), `src/web/ActivityTimeline.tsx`, `src/web/MessageTurnItem.tsx`, `src/web/NotificationCenter.tsx` (new), `src/web/ProviderQuotaPanel.tsx` (new), `src/web/ProviderInspector.tsx`, `src/web/ChatWorkspace.tsx`, `src/web/chatClient.ts`
- **Status:** Draft — Pending User Review

---

## 1. Executive Summary & Deep-Module Architecture (`/codebase-design`)

Phase 10 brings five cohesive capabilities to System Relay Agent while preserving clean module boundaries, single-source-of-truth SQLite `v10` persistence, and strict `< 120 kB` main bundle discipline:

1. **Live Background Tasks & Subagent Display (`BackgroundTaskTracker` + `BackgroundTasksBar`):**
   - Grounded in live wire probes against `agy acp --stdio` (`v1.5.17`), `BackgroundTaskTracker` synthesizes deterministic `BackgroundTaskRecord` state transitions from ACP `tool_call` / `tool_call_update` payloads (`toolSummary`, `WaitMsBeforeAsync`, `IsDaemon`, `Role`, `TypeName`, `rawOutput.exit_code`) **and** parses forward-compatible native ACP `session/update` variants (`subagent_update`, `background_task_update`, `task_update`, `terminal_update`).
   - `LiveAcpConnection` extends its inactivity timeout ceiling while background tasks remain active (`BACKGROUND_TASK_TIMEOUT_MS = 900_000`) so legitimate long-running builds, tests, and child subagents are not prematurely aborted at 180s.
   - On the client, `BackgroundTasksBar` renders Antigravity's `"N task(s) running ▸"` inline status line under `LiveTurnView` with a toggleable **"Background Tasks"** popover (`useEscapeLayer` priority `200`, live elapsed timers, expandable output/prompt details), while `ActivityTimeline` upgrades subagent and command summary formatting.

2. **Error Retry, Revert-to-Composer & Zero-Duplicate Attachment Reuse:**
   - Handles both **hard runtime/transport failures** (`turn_error`, `turn_cancelled`, HTTP `502` `failImmediate`) and **soft error replies streamed as assistant text** (such as `⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 48m1s.` with `stopReason: "end_turn"`).
   - **Retry (`POST /api/sessions/:id/messages/:messageId/retry`):** Re-executes the latest user turn in-place using its already persisted `message_attachments` rows and disk bytes (**0 duplicate disk files, 0 duplicate DB attachments, 0 duplicate user bubbles**), prunes only a trailing failed assistant reply (if present), invalidates any stale warm ACP pool process so model/effort changes take effect cleanly, and streams the new turn.
   - **Revert-to-Composer (`POST /api/sessions/:id/messages/:messageId/revert`):** Atomically unbinds the target user message's attachments (`message_id = NULL`) *before* deleting the message and subsequent turns (avoiding `ON DELETE CASCADE` attachment loss), deletes disk files only for strictly later discarded messages (when unreferenced), emits an append-only `session_reverted` SSE event, and restores both prompt text and ready `MessageAttachmentRecord` thumbnails directly into the composer so resending reuses the exact same `attachmentIds` with **0 re-upload**.
   - **Defense-in-Depth `sha256` Deduplication & Pending Attachment Hydration:** `POST /api/sessions/:id/attachments` deduplicates identical `sha256` images within the same session (reusing `stored_name` via reference-counted disk cleanup), and `GET /api/sessions/:id` hydrates `pendingAttachments` (`message_id IS NULL`) and `lastTurnError` so reverted drafts and error states survive page reloads.

3. **Safari/iPadOS Canvas WebP Fallback Fix & Multi-Format Image Support (`HEIC/HEIF`, `AVIF`, `GIF`):**
   - Fixes the exact bug observed when uploading `IMG_1622.png` from an iPadOS screenshot: Safari WebKit does not support `"image/webp"` in `HTMLCanvasElement.toBlob()`, silently falling back to `"image/png"` bytes while `src/web/imageOptimizer.ts` ignored `blob.type`, hardcoded `.webp`, and triggered `415 File extension ".webp" does not match image binary signature (image/png)` on the server.
   - Inspects `blob.type` truthfully in `imageOptimizer.ts`, lets native ACP images (`<= 4 MB`) pass through to server-side `sharp` (`libwebp`) when browser WebP encoding is unavailable, decodes modern Apple/web formats (`HEIC/HEIF`, `AVIF`, `GIF`) cleanly, and pairs client-side transcoding with server-side `detectActualImageMime()` + `sharp` transcoding so every stored attachment and ACP prompt block remains strictly `image/png`, `image/jpeg`, or `image/webp`.

4. **Cross-Session Notification Center & Inline Permission Action Dropdown (`NotificationHub` + `NotificationCenter`):**
   - Persists notifications in SQLite `v10` (`notifications` table) and streams cross-session updates over a global SSE endpoint (`GET /api/notifications/stream`) backed by `eventBus.subscribeAll(...)`.
   - Adds a top-right **Notification Center** bell button with unread/pending-approval badges (`NotificationCenter.tsx`, lazy-loaded or compact popover via `useEscapeLayer(200)`) plus sidebar session status dots and optional bottom-right floating toasts / browser alerts.
   - Hovering, focusing, or tapping **`Respond ▾`** on any permission notification item reveals an inline dropdown menu with **Approve**, **Always Approve** (`approve_session`, Tier 1 only), and **Deny** — resolving the approval cross-session immediately and clearing any open `PermissionCard` in sync.

5. **Provider-Agnostic Quota Telemetry Architecture & Antigravity 5h / Weekly Limits (`AgentProviderAdapter.getQuotaSnapshot` + `ProviderQuotaPanel`):**
   - Extends `AgentProviderAdapter` (`src/server/providers/types.ts`) with a standardized `supportsQuota` capability flag and `getQuotaSnapshot(ctx)` seam so `agy` today — and future CLIs (`claude`, `codex`, `gemini`, `opencode`) later — report their model-group quota buckets (e.g., `5h` and `weekly` limits, remaining percentages, reset timestamps) through one canonical `ProviderQuotaResponse` schema.
   - Implements Antigravity quota probing via zero-token `agy -p /usage --output-format json --print-timeout 15s` inside a hardened read-only ephemeral container, protected by a 60-second TTL cache + in-flight request deduplication in `ProviderControl.getQuota()`, and rendered in a new `ProviderQuotaPanel` inside `ProviderInspector`'s **Usage** tab (visible even with no active session) plus a summary strip on the **Overview** tab.

### Deep-Module Vocabulary & Structural Seams

- **Module 1 — `BackgroundTaskTracker` (`src/server/backgroundTaskTracker.ts`):** Encapsulates command-promotion heuristics, `invoke_subagent` launch-vs-completion semantics, timer cleanup, and turn-end settlement behind a small stateful interface (`onToolCall`, `onNativeBackgroundUpdate`, `onAssistantDelta`, `onTurnSettled`, `hasRunningTasks`, `getSnapshot`, `dispose`).
- **Module 2 — `BackgroundTasksBar` (`src/web/BackgroundTasksBar.tsx`):** Encapsulates live 1-second elapsed tick formatting, popover toggle/outside-click handling, `useEscapeLayer(open, onClose, 200)` integration, and expandable detail rows for both live turns and collapsed historical turn summaries.
- **Module 3 — Media Normalization Seam (`src/web/imageMeta.ts` + `src/web/imageOptimizer.ts` + `src/server/sessionAttachments.ts`):** Normalizes client format detection, Safari `toBlob()` MIME fallback detection, and server-side magic-byte inspection + `sharp` WebP transcoding behind narrow helpers (`isSupportedImageFile`, `optimizeImageForUpload`, `optimizeImageBuffer`).
- **Module 4 — `NotificationHub` + `NotificationCenter` (`src/server/notificationHub.ts` + `src/web/NotificationCenter.tsx`):** Subscribes once to `SessionEventBus.subscribeAll()`, maintains persistent SQLite `v10` notification rows, fans out global SSE events, and drives cross-session badge counts, toasts, and hover/tap approval menus.
- **Module 5 — Multi-Provider Quota Seam (`AgentProviderAdapter.getQuotaSnapshot` + `ProviderControl.getQuota` + `ProviderQuotaPanel`):** Isolates CLI-specific quota extraction (`agy -p /usage --output-format json`, future `claude`/`codex` adapters) from TTL caching, HTTP routes (`GET /api/providers/:id/quota`), and UI rendering.
- **Seam — `startTurnExecution` (`src/server/app.ts`):** Unifies live turn execution (`POST /messages` and `POST /messages/:messageId/retry`) behind one shared server turn runner so event persistence, `BackgroundTaskTracker`, approvals, questions, usage tracking, quota cache invalidation, and artifacts share a single code path.
- **Seam — Reference-Counted `SessionAttachmentStore` + SQLite `v10` (`src/server/db.ts`, `src/server/sessionAttachments.ts`):** Keeps attachment deduplication, unbinding-before-delete ordering, reference-counted file unlinking, and `notifications` persistence strictly inside the storage layer.

### Architecture & Dataflow Diagram

```mermaid
flowchart LR
  subgraph BG["1. Background Tasks & Subagents"]
    direction TB
    Agy["agy acp stdout\n(tool_call / tool_call_update /\nfuture subagent_update)"]
    Runtime["acpRuntime.ts\n(extractSessionUpdate +\nbackground timeout guard)"]
    Tracker["BackgroundTaskTracker\n(command promotion +\nsubagent active state)"]
    LiveUI["LiveTurnView + BackgroundTasksBar\n(N tasks running + popover)"]

    Agy --> Runtime --> Tracker --> LiveUI
  end

  subgraph RR["2. Retry, Revert & Zero-Dup Images"]
    direction TB
    Triggers["Retry & Revert Controls\n(MessageTurnItem +\nTurn Error Banner)"]
    Routes["POST /messages/:id/retry\nPOST /messages/:id/revert"]
    TxDb["db.ts SQLite v10\n(unbind message_id=NULL,\nprune error, sha256 index)"]
    AttStore["SessionAttachmentStore\n(reuse stored_name +\nref-counted unlink)"]
    Composer["ChatWorkspace Composer\n(restored text + thumbnails)"]

    Triggers --> Routes --> TxDb --> AttStore
    Routes -->|"session_reverted / 202"| Composer
  end

  subgraph IMG["3. Safari & Multi-Format Images"]
    direction TB
    Picker["iPadOS / Desktop Picker\n(PNG, JPEG, WebP,\nHEIC/HEIF, AVIF, GIF)"]
    ClientOpt["imageOptimizer.ts\n(verify blob.type,\nCanvas fallback transcode)"]
    ServerOpt["sessionAttachments.ts\n(ISO BMFF/GIF magic bytes +\nsharp WebP transcode)"]

    Picker --> ClientOpt --> ServerOpt
  end

  subgraph NOTIF["4. Cross-Session Notifications"]
    direction TB
    BusAll["eventBus.subscribeAll\n(all sessions)"]
    Hub["NotificationHub +\nSQLite v10 notifications"]
    GlobalSSE["GET /api/notifications/stream"]
    BellUI["NotificationCenter + Toasts\n(hover/tap Approve /\nAlways Approve / Deny)"]

    BusAll --> Hub --> GlobalSSE --> BellUI
  end

  subgraph QUOTA["5. Provider Quota Telemetry"]
    direction TB
    Adapter["AgentProviderAdapter\n(agy -p /usage JSON /\nfuture CLIs)"]
    Control["ProviderControl.getQuota\n(60s TTL cache +\nin-flight dedup)"]
    QuotaUI["ProviderQuotaPanel\n(5h + Weekly limits\nin Usage & Overview tabs)"]

    Adapter --> Control --> QuotaUI
  end
```

---

## 2. Empirical Findings from Real `agy` (`v1.5.17`) & Client Diagnostics

Probing the installed `/usr/local/bin/agy` (`Antigravity ACP Server` v1.5.17) and inspecting the upload pipeline established seven concrete facts:

1. **`initialize` Capabilities:**
   - Advertises `protocolVersion: 1`, `promptCapabilities: { image: true, audio: false, embeddedContext: true }`, `sessionCapabilities: { resume, close, load, list, additionalDirectories }`, and `_meta.antigravity.tier: true`.
   - No dedicated `backgroundTasks` or `subagents` capability flag is advertised yet.

2. **Background `run_command` Wire Sequence:**
   - **Start:** Emits `sessionUpdate: "tool_call"` with `toolCallId`, `name: "run_command"`, `kind: "execute"`, `status: "in_progress"`, `title: "<CommandLine>"`, and `rawInput: { CommandLine, WaitMsBeforeAsync, toolSummary, IsDaemon? }`.
   - **Async continuation:** While the command is still `in_progress`, `agy acp` streams `agent_message_chunk` updates and holds `session/prompt` open until background completion wakes the turn.
   - **Completion:** Emits `sessionUpdate: "tool_call_update"` with the matching `toolCallId`, `status: "completed"` (or `"failed"`), `rawOutput: { output, exit_code }`, and `content: [{ type: "content", content: { type: "text", text } }]`.

3. **Subagent `invoke_subagent` Wire Sequence (Critical Subtlety):**
   - **Launch:** Emits `sessionUpdate: "tool_call"` with `name: "invoke_subagent"`, `kind: "other"`, `title: "Run invoke_subagent"`, `status: "in_progress"`, `rawInput: { Role, TypeName, Prompt, Model?, Workspace? }`.
   - **Immediate launcher acknowledgment:** Right after spawning the asynchronous child subagent, `agy acp` emits `sessionUpdate: "tool_call_update"` with `status: "completed"` and **no `rawOutput`** — even though the spawned subagent continues executing asynchronously and `session/prompt` stays open waiting for its completion wakeup!
   - **Design Consequence:** `BackgroundTaskTracker` **must not** mark an `invoke_subagent` task `"completed"` when its launcher `tool_call_update` arrives with `status: "completed"`. The subagent task remains `"running"` until either (a) a forward-compatible native `subagent_update` reports a terminal state, (b) `manage_subagents` (`kill` / `kill_all`) terminates it, or (c) the parent turn settles (`turn_done` → `"completed"`, `turn_cancelled` → `"cancelled"`, `turn_error` → `"failed"`).

4. **Current Gaps in `src/server/acpRuntime.ts`:**
   - `extractSessionUpdate()` currently discards `toolName` (`updateObj.name`), `rawInput.toolSummary`, `rawInput.Role`, `rawInput.TypeName`, `rawInput.WaitMsBeforeAsync`, `rawInput.IsDaemon`, and `rawOutput.exit_code`.
   - `LiveAcpConnection`'s `DEFAULT_ACP_TIMEOUT_MS` (`180_000` ms) inactivity timer has no awareness of active background commands or subagents quietly executing between JSON-RPC frames.

5. **Soft Quota / Capacity Error Behavior (Observed in Client Screenshot):**
   - `agy acp` can stream quota/capacity failures such as `⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 48m1s.` as standard `agent_message_chunk` text and resolve `session/prompt` with `stopReason: "end_turn"`.
   - Therefore, soft `⚠ ...` assistant messages and hard `turn_error` / `turn_cancelled` turns must both surface Retry and Revert controls cleanly.

6. **Root Cause of iPadOS `IMG_1622.png` → `.webp` Signature Mismatch (`415`):**
   - Observed in screenshot: `IMG_1621.png` (`226 KB`) uploaded cleanly, whereas `IMG_1622.png` (an iPadOS screenshot) failed with `File extension ".webp" does not match image binary signature (image/png)`.
   - `IMG_1621.png` (`226 KB`) was `<= CLIENT_PASSTHROUGH_MAX_BYTES` (`512 KiB`) and `<= 2560px`, so `optimizeImageForUpload()` (`src/web/imageOptimizer.ts:108`) returned the original `File` untouched (`image/png`).
   - `IMG_1622.png` exceeded `512 KiB` or `2560px`, entering `WEBP_QUALITY_LADDER` (`src/web/imageOptimizer.ts:134-155`).
   - Safari / WebKit on iPadOS & iOS cannot encode `"image/webp"` in `HTMLCanvasElement.toBlob()`; per the HTML Canvas spec, when a requested MIME encoder is unsupported, `toBlob()` does **not** return `null` — it silently falls back to `"image/png"`, producing a `Blob` with `blob.type === "image/png"` and PNG magic bytes (`89 50 4E 47 0D 0A 1A 0A`).
   - Because `imageOptimizer.ts:141-185` only checked `if (!blob)` and ignored `blob.type`, it hardcoded `outMime = "image/webp"` and renamed `IMG_1622.png` to `IMG_1622.webp` while uploading PNG bytes.
   - `validateDeclaredType()` (`src/server/sessionAttachments.ts:121-139`) compared `.webp` against the PNG magic bytes and rejected the upload with HTTP `415`.
   - Additionally, iPadOS/iOS screenshots and Photos Library exports frequently use `HEIC/HEIF`, `AVIF`, or `GIF`, which are currently rejected by both `src/web/imageMeta.ts` and `src/server/sessionAttachments.ts`.

7. **Empirical `agy` Quota Probe (`agy -p /usage --output-format json --print-timeout 15s`):**
   - Probing `agy acp` `session/prompt` with `"/usage"` does **not** invoke the built-in CLI slash command (the model treats it as a user prompt and explores the repo).
   - Note: `--disable-telemetry` is a subcommand flag on `agy acp`, **not** a top-level `agy` flag (passing it to `agy -p` exits with code `2`).
   - Running `agy -p /usage --output-format json --print-timeout 15s` succeeds (`EXIT=0`) in ~3–4 seconds with **`num_turns: 0`, `usage.total_tokens: 0`** and returns structured JSON under `command.data`:
     ```json
     {
       "status": "SUCCESS",
       "num_turns": 0,
       "usage": { "total_tokens": 0 },
       "command": {
         "name": "usage",
         "data": {
           "description": "Within each group, models share a weekly limit and a 5-hour limit...",
           "groups": [
             {
               "name": "Gemini Models",
               "description": "Models within this group: Gemini 4 Neon, Gemini 4 Carbon, ...",
               "buckets": [
                 {
                   "id": "gemini-weekly",
                   "name": "Weekly Limit Remaining",
                   "description": "You have used some of your weekly limit, it will fully refresh in 5 days, 23 hours.",
                   "window": "weekly",
                   "remaining_fraction": 0.3388180136680603,
                   "reset_time": "2026-12-03T07:00:13Z"
                 },
                 {
                   "id": "gemini-5h",
                   "name": "Five Hour Limit Remaining",
                   "description": "You have used some of your 5-hour limit, it will fully refresh in 4 hours, 13 minutes.",
                   "window": "5h",
                   "remaining_fraction": 0.8578640818595886,
                   "reset_time": "2026-11-27T11:44:23Z"
                 }
               ]
             },
             {
               "name": "Claude and GPT models",
               "description": "Models within this group: Claude Opus 5.5, Claude Sonnet 5.5, GPT-OSS 120B",
               "buckets": [
                 {
                   "id": "3p-weekly",
                   "name": "Weekly Limit Remaining",
                   "window": "weekly",
                   "remaining_fraction": 0.4808785915374756,
                   "reset_time": "2026-12-03T06:52:52Z"
                 },
                 {
                   "id": "3p-5h",
                   "name": "Five Hour Limit Remaining",
                   "window": "5h",
                   "remaining_fraction": 0.9502875208854675,
                   "reset_time": "2026-11-27T11:54:40Z"
                 }
               ]
             }
           ]
         }
       }
     }
     ```

---

## 3. Deep Module 1: Background Tasks & Subagents Specification

### 3.1 Shared Contracts (`src/shared/chat.ts`)

1. Extend `ToolCallKind`:
   ```typescript
   export type ToolCallKind =
     | "read"
     | "edit"
     | "execute"
     | "search"
     | "think"
     | "subagent"
     | "other";
   ```
2. Extend `TurnToolCallRecord` with optional metadata:
   ```typescript
   export interface TurnToolCallRecord {
     callId: string;
     title: string;
     status: string;
     detail?: string;
     kind?: ToolCallKind;
     toolName?: string;
     toolSummary?: string;
     subagentRole?: string;
     subagentType?: string;
     isBackground?: boolean;
     exitCode?: number;
     path?: string;
     lineStart?: number;
     lineEnd?: number;
     linesAdded?: number;
     linesRemoved?: number;
   }
   ```
3. Add background task types & session event payload:
   ```typescript
   export type BackgroundTaskKind =
     | "command"
     | "subagent"
     | "workflow"
     | "schedule"
     | "other";

   export type BackgroundTaskStatus =
     | "running"
     | "completed"
     | "failed"
     | "cancelled";

   export interface BackgroundTaskRecord {
     id: string;
     kind: BackgroundTaskKind;
     title: string;
     subtitle?: string;
     status: BackgroundTaskStatus;
     startedAt: string;
     completedAt?: string;
     exitCode?: number;
     detail?: string;
     isDaemon?: boolean;
     parentCallId?: string;
   }
   ```
   - Add `"background_task_update"` to `SessionEventType` and `SessionEventPayloadMap`:
     ```typescript
     background_task_update: { task: BackgroundTaskRecord };
     ```
   - Extend `TurnActivityRecord`:
     ```typescript
     export interface TurnActivityRecord {
       toolCalls: TurnToolCallRecord[];
       thoughtText: string;
       receipts: TurnApprovalReceipt[];
       planSteps?: PlanStepEntry[];
       focusText?: string;
       backgroundTasks?: BackgroundTaskRecord[];
     }
     ```

### 3.2 `BackgroundTaskTracker` (`src/server/backgroundTaskTracker.ts`)

Per-turn stateful tracker constructed for each turn execution in `app.ts` (wired via `RunTurnInput.onBackgroundTaskUpdate`) with clean lifecycle cleanup (`dispose()`):

- **Interface:**
  ```typescript
  export interface RawToolCallMetadata {
    callId: string;
    toolName?: string;
    title: string;
    status: string;
    detail?: string;
    kind?: ToolCallKind;
    rawInput?: Record<string, unknown>;
    rawOutput?: Record<string, unknown>;
    contentText?: string;
  }

  export interface BackgroundTaskTracker {
    onToolCall(meta: RawToolCallMetadata): void;
    onNativeBackgroundUpdate(task: BackgroundTaskRecord): void;
    onAssistantDelta(): void;
    onTurnSettled(outcome: "completed" | "failed" | "cancelled"): void;
    hasRunningTasks(): boolean;
    getSnapshot(): BackgroundTaskRecord[];
    dispose(): void;
  }
  ```
- **Command Promotion Rule (`run_command`, prevents noise for fast `<1s` foreground commands):**
  - When `run_command` arrives with `status: "in_progress"`, promote it into a `BackgroundTaskRecord` (`id: callId`, `kind: "command"`, `title: rawInput.toolSummary || shorten(CommandLine)`, `subtitle: CommandLine`, `isDaemon: Boolean(rawInput.IsDaemon)`) if **any** of:
    1. `rawInput.IsDaemon === true`,
    2. `typeof rawInput.WaitMsBeforeAsync === "number" && rawInput.WaitMsBeforeAsync <= 1000`,
    3. It remains `in_progress` after `1500ms` (managed via an `unref()` timer cleared on completion or `dispose()`), OR
    4. `onAssistantDelta()` fires while the command is still `in_progress`.
  - When `tool_call_update` settles (`completed`, `failed`, `error`, `cancelled`, `denied`):
    - Cancel any pending promotion timer.
    - If already promoted, emit updated `BackgroundTaskRecord` with `status` (`"completed"` unless status/exitCode indicates failure/cancellation), `completedAt`, `exitCode` (`rawOutput.exit_code`), and truncated `detail` (last `4096` characters of command output).
- **Subagent, Workflow & Schedule Rules:**
  - `invoke_subagent`:
    - On initial `tool_call` (`in_progress`): immediately emit `BackgroundTaskRecord` with `id: callId`, `kind: "subagent"`, `title: rawInput.Role || rawInput.TypeName || "Subagent"`, `subtitle: rawInput.TypeName`, `detail: truncate(rawInput.Prompt, 500)`, `status: "running"`.
    - On launcher `tool_call_update`: keep `status: "running"` if `tool_call_update.status === "completed"` (unless `rawOutput` contains an error or `status` is `"failed"` / `"error"` / `"denied"`).
    - On `manage_subagents` (`Action: "kill"` / `"kill_all"`): transition matching running subagent task(s) (by `ConversationIds` if matched, or all active subagents on `"kill_all"`) to `"cancelled"`.
  - `run_workflow`: track as `kind: "workflow"`, `title: rawInput.Description || "Workflow"`.
  - `schedule`: track as `kind: "schedule"`, `title: rawInput.CronExpression || (rawInput.DurationSeconds ? `${rawInput.DurationSeconds}s timer` : "Scheduled task")`.
  - `manage_task` (`Action: "kill"`): if `TaskId` maps to a tracked command task, mark it `"cancelled"`.
- **Turn Settlement (`onTurnSettled`):**
  - Any tasks still `"running"` when the parent turn terminates are transitioned to `"completed"` (on `turn_done`), `"cancelled"` (on `turn_cancelled`), or `"failed"` (on `turn_error`) and emitted before turn completion so persisted `TurnActivityRecord.backgroundTasks` never remains stuck in `"running"`.

### 3.3 ACP Runtime Parsing & Timeout Guard (`src/server/acpRuntime.ts`)

1. **Enriched `tool_call` / `tool_call_update` parsing in `extractSessionUpdate()`:**
   - Populate `toolName` (`updateObj.toolName ?? updateObj.name`), `toolSummary` (`rawInput?.toolSummary`), `subagentRole` (`rawInput?.Role`), `subagentType` (`rawInput?.TypeName`), `isBackground` (`Boolean(rawInput?.IsDaemon || (typeof rawInput?.WaitMsBeforeAsync === "number" && rawInput.WaitMsBeforeAsync <= 1000))`), and `exitCode` (`rawOutput?.exit_code`).
   - Map `toolName === "invoke_subagent"` / `run_workflow` / `schedule` to `kind: "subagent"`.
   - Pass full raw metadata through `RunTurnInput.onToolCall` (or an optional `rawMeta` second argument / internal hook) so `BackgroundTaskTracker` sees `rawInput`, `rawOutput`, and `contentText` without bloating `TurnToolCallRecord` persisted in every event.
2. **Forward-compatible native ACP `sessionUpdate` parsing:**
   - Handle `sessionUpdate` values `"background_task_update"`, `"subagent_update"`, `"task_update"`, and `"terminal_update"` → emit `{ kind: "background_task_update", task }` routed to `RunTurnInput.onBackgroundTaskUpdate`.
3. **Background inactivity timeout protection (`LiveAcpConnection`):**
   - Add `BACKGROUND_TASK_TIMEOUT_MS = 900_000` (15 minutes).
   - `RunTurnInput` accepts optional `hasRunningBackgroundTasks?: () => boolean`.
   - Inside `turn.scheduleInactivityTimer()`, when `this.timeoutMs` (`180_000` ms default) elapses and `input.hasRunningBackgroundTasks?.()` is `true` (and total turn elapsed time `< BACKGROUND_TASK_TIMEOUT_MS`), reschedule the check instead of killing the child process.
4. **Fake ACP Agent scenarios (`scripts/fake-acp-agent.mjs`):**
   - Support `[BACKGROUND_TASK]` prompt marker emitting:
     - `run_command` (`WaitMsBeforeAsync: 500`, `toolSummary: "Run background check"`) + intermediate `agent_message_chunk` while `in_progress` + delayed `tool_call_update` (`status: "completed"`, `exit_code: 0`).
     - `invoke_subagent` (`Role: "Code Reviewer"`, `TypeName: "research"`) with immediate `tool_call_update` `"completed"` while turn continues streaming before `end_turn`.
     - Optional native `subagent_update` scenario (`[NATIVE_SUBAGENT_UPDATE]`) to verify forward-compatible ACP updates.

### 3.4 Frontend Background Tasks UI & Activity Timeline (`src/web/`)

1. **Icons (`src/web/icons.tsx`):**
   - Add `SubagentIcon` (branching agent node icon, 16×16 SVG) and `ClockIcon` (16×16 SVG).
2. **New Component (`src/web/BackgroundTasksBar.tsx`):**
   - Rendered inside `LiveTurnView` (at the bottom of the active turn, matching Antigravity's `"1 task running ▸"` placement) and in `MessageTurnItem` when `turnActivity.backgroundTasks?.length > 0`.
   - **Live turn presentation (`isLive === true`):**
     - Counts `runningCount` and total `tasks.length`.
     - Renders an accessible toggle button (`aria-expanded={open}`, `aria-haspopup="dialog"`):
       - When `runningCount > 0`: pulsing indicator dot + `"${runningCount} task${runningCount === 1 ? "" : "s"} running"` (or `"${runningCount} running · ${completedCount} done"` if mixed) + chevron.
       - When `runningCount === 0` during an active turn: subtle check icon + `"${tasks.length} background task${tasks.length === 1 ? "" : "s"} finished"`.
     - Clicking opens the **"Background Tasks"** popover (`role="dialog"`, `aria-label="Background tasks"`, `rounded-xl border border-zinc-800 bg-[#151518] shadow-2xl`), registered via `useEscapeLayer(open, () => setOpen(false), 200)` and outside-click dismissal:
       - Header: `"Background Tasks"` + active count badge + Close button (`XIcon`).
       - Task rows: kind icon (`TerminalIcon` for command, `SubagentIcon` for subagent, `LayersIcon` for workflow, `ClockIcon` for schedule), primary `title`, muted `subtitle` / badges (`research`, `daemon`, `exit 0`), live `1s`-ticking elapsed duration (`12s`, `2m 04s`) while `status === "running"` (frozen at `completedAt - startedAt` once settled), status indicator, and click-to-expand truncated command/prompt/output `detail`.
   - **Completed historical turn (`MessageTurnItem`):**
     - If `turnActivity?.backgroundTasks?.length > 0`, renders a compact collapsed toggle chip (`"2 background tasks"` / `"1 subagent"`) inside the turn activity header so past subagent & command work remains inspectable after turn completion or reload.
3. **Upgraded `ActivityTimeline.tsx`:**
   - Add `"subagent"` to `StepCategory` (matched when `tool.kind === "subagent"` or `tool.toolName === "invoke_subagent"`), rendering `"Delegated [research] Code Reviewer"` with `SubagentIcon` and optional `TypeName` badge.
   - For `"terminal"` steps, prefer `tool.toolSummary` as `displayText` while keeping full `CommandLine` inside expandable `rawDetail`.

---

## 4. Deep Module 2: Error Retry, Revert-to-Composer & Zero-Duplicate Attachment Reuse

### 4.1 Shared Contracts (`src/shared/chat.ts`)

1. Add `"session_reverted"` to `SessionEventType` and `SessionEventPayloadMap`:
   ```typescript
   session_reverted: {
     removedMessageIds: string[];
     reason: "revert" | "retry";
     retryingMessageId?: string;
   };
   ```
2. Extend `GetSessionResponse`:
   ```typescript
   export interface GetSessionResponse {
     // ...existing fields
     lastTurnError?: string | null;
     pendingAttachments?: MessageAttachmentRecord[];
   }
   ```
3. Add Retry & Revert API response types:
   ```typescript
   export interface RetryMessageResponse {
     status: "accepted";
     userMessage: ChatMessage;
     removedMessageIds: string[];
   }

   export interface RevertMessageResponse {
     revertedMessageId: string;
     removedMessageIds: string[];
     restoredContent: string;
     restoredAttachments: MessageAttachmentRecord[];
   }
   ```

### 4.2 SQLite Schema `v10` & Atomic Retry/Revert Transactions (`src/server/db.ts`)

1. **Lossless Schema Migration (`'9'` → `'10'`):**
   - Bump `schema_version` from `'9'` to `'10'` inside `initializeOrMigrateSchema()` (note: this single `v9 → v10` migration also adds the `notifications` table specified in Section 6.2).
   - Update `EVENTS_TABLE_SQL` `CHECK` constraint to allow `'background_task_update'` and `'session_reverted'`.
   - Add nullable `message_id TEXT REFERENCES messages(id) ON DELETE CASCADE` column to `turn_usage` (`NULL` preserved for legacy rows; populated with `assistantMessage.id` on new `recordTurnUsage()` calls).
   - Add index `CREATE INDEX IF NOT EXISTS idx_message_attachments_session_sha256 ON message_attachments(session_id, sha256);`.
   - Create `notifications` table and indexes (detailed in Section 6.2).
   - Update schema version assertions in `src/server/__tests__/session-store.test.ts` and add v9 → v10 lossless migration tests.

2. **New `RelayDatabase` Methods:**
   - `listPendingAttachments(sessionId: string): MessageAttachmentRecord[]`
     - Queries `message_attachments WHERE session_id = ? AND message_id IS NULL ORDER BY created_at ASC, rowid ASC`.
   - `findAttachmentBySha256(sessionId: string, sha256: string): StoredMessageAttachment | null`
     - Prefers an existing pending (`message_id IS NULL`) match first, else returns any session attachment with the same `sha256`.
   - `countStoredNameReferences(sessionId: string, storedName: string): number`
     - Counts rows in `message_attachments WHERE session_id = ? AND stored_name = ?` so disk files are never unlinked while another row still references `stored_name`.
   - `prepareMessageRetry(sessionId: string, userMessageId: string): PrepareRetryOutcome` (single SQLite transaction):
     - Looks up `userMessageId` (`not_found` if missing or `role !== "user"`).
     - Queries all messages with `rowid > userMsg.rowid`:
       - If any message after `userMsg` has `role === "user"`, or if `> 1` messages follow `userMsg`, returns `{ outcome: "not_latest_turn" }` (`409 Conflict`).
       - If a single trailing `assistant` message exists: deletes its `artifacts_fts` + `artifacts`, deletes its `turn_usage` (`WHERE session_id = ? AND (message_id = ? OR (message_id IS NULL AND created_at >= ?))`), and deletes that trailing `assistant` row from `messages`.
     - **Leaves `userMsg` and all its bound `message_attachments` completely untouched.**
     - Loads `priorMessages` (`WHERE session_id = ? AND rowid < ? ORDER BY rowid ASC`) and `attachments = listMessageAttachments(sessionId, userMsg.id)`.
     - Touches session `updated_at` and returns `{ outcome: "ready", userMessage, attachments, priorMessages, removedMessageIds }`.
   - `revertToMessage(sessionId: string, userMessageId: string): RevertMessageOutcome` (single SQLite transaction):
     - Looks up `userMessageId` (`not_found` if missing or `role !== "user"`).
     - Loads all messages with `rowid >= userMsg.rowid` (`removedMessageIds`).
     - Loads `restoredAttachments` bound to `userMsg.id` (`message_attachments WHERE session_id = ? AND message_id = ?`).
     - Collects `candidateDiskDeletes`: `stored_name` of attachments bound to strictly later messages (`rowid > userMsg.rowid`).
     - **CRITICAL ORDERING:** Executes `UPDATE message_attachments SET message_id = NULL WHERE session_id = ? AND message_id = ?` on `userMsg.id` **before** deleting from `messages`, guaranteeing `ON DELETE CASCADE` on `messages` never removes the reverted message's attachments.
     - Deletes `artifacts_fts` + `artifacts` for `removedMessageIds`, deletes `turn_usage` (`message_id IN (...)` or legacy `message_id IS NULL AND created_at >= userMsg.created_at`), and deletes `messages WHERE session_id = ? AND rowid >= ?`.
     - Touches session `updated_at` and returns `{ outcome: "reverted", revertedMessageId: userMsg.id, removedMessageIds, restoredContent: userMsg.content, restoredAttachments, candidateDiskDeletes }`.

3. **Event Reconstruction (`reconstructTurnActivities` + `lastTurnError`):**
   - On `background_task_update`: upsert `event.payload.task` by `id` into `current.backgroundTasks`.
   - On `session_reverted`: delete each ID in `event.payload.removedMessageIds` from `turnActivities`, reset `current = createEmptyTurnActivity()`, and clear `lastTurnError = null`.
   - On `turn_done`: settle any running `backgroundTasks` to `"completed"`, save `turnActivities[messageId]`, clear `lastTurnError = null`.
   - On `turn_error`: settle running `backgroundTasks` to `"failed"`, reset `current`, set `lastTurnError = event.payload.error`.
   - On `turn_cancelled` / `user_message`: settle/reset `current`, clear `lastTurnError = null`.
   - Include `lastTurnError` and `pendingAttachments: listPendingAttachments(sessionId)` in `getSession(sessionId)`.

### 4.3 Zero-Duplicate Attachment Storage (`src/server/sessionAttachments.ts`, `src/server/app.ts`)

1. **Content-Hash (`sha256`) Deduplication on Upload (`POST /api/sessions/:id/attachments`):**
   - Refactor `prepareUpload()` cleanly (or split `optimizeAndHashUpload()` + `writeAttachmentFile()`) so hashing happens before committing a file on disk when deduplicating.
   - Before writing to disk, check `db.findAttachmentBySha256(sessionId, sha256)`:
     - **Case A (Existing pending `message_id IS NULL` row and file exists on disk):** Return the existing `MessageAttachmentRecord` directly (`201`/`200`) with **0 disk writes** and **0 new DB rows**.
     - **Case B (Existing bound row with same `sha256` and file exists on disk):** Create a new pending DB row (`message_id = NULL`) reusing the existing `stored_name` on disk (**0 extra disk bytes**!).
     - **Case C (No match / missing file):** Write the optimized file to `<sessionAttachmentsRoot>/<sessionId>/<id>.<ext>`.
2. **Reference-Counted Disk Cleanup:**
   - Helper `deleteAttachmentFileIfUnreferenced(sessionId, storedName)` checks `db.countStoredNameReferences(sessionId, storedName) === 0` before calling `attachmentStore.deleteAttachmentFile(sessionId, storedName)`.
   - Used by both `DELETE /api/sessions/:id/attachments/:attachmentId` and `POST /api/sessions/:id/messages/:messageId/revert` (`candidateDiskDeletes`).

### 4.4 Shared Turn Runner & Retry/Revert HTTP Endpoints (`src/server/app.ts`)

1. **Shared `startTurnExecution(...)` Helper:**
   - Extract turn orchestration from `POST /api/sessions/:id/messages` into a single internal `startTurnExecution(...)` helper shared by both `POST /messages` and `POST /messages/:messageId/retry`.
   - Wires `BackgroundTaskTracker`, `onToolCall`, `onBackgroundTaskUpdate`, `onPlanUpdate`, `onDelta`, `onThoughtDelta`, `onUsageUpdate`, `onCapabilitiesObserved`, `onConfigOptionUpdate`, `onAvailableCommandsUpdate`, `onSessionInfoUpdate`, `onPermissionRequest`, `onQuestionRequest`, `recordTurnUsage(..., messageId: assistantMessage.id)`, `extractTurnArtifacts`, `providerControl.invalidateQuota?.(detail.session.providerId)` on turn completion/error, and terminal `turn_done` / `turn_cancelled` / `turn_error`.
2. **`POST /api/sessions/:id/messages/:messageId/retry`:**
   - Guards: session exists (`404`), `!activeTurns.has(sessionId)` (`409`), repo & attached resources valid (`400`), `!activeRuntime` (`failImmediate` / `502`).
   - Runs `db.prepareMessageRetry(sessionId, messageId)` (`404` if `not_found`, `409` if `not_latest_turn`).
   - Calls `await activeRuntime.invalidateSession?.(sessionId)` so the warm ACP process does not retain the failed turn state and picks up any updated model/effort/mode settings.
   - Appends & publishes `session_reverted` (`{ removedMessageIds, reason: "retry", retryingMessageId: userMessage.id }`).
   - Loads `turnImages = attachmentStore.loadTurnImages(attachments)` from the existing on-disk files.
   - Starts `startTurnExecution(...)` with `priorMessages` strictly preceding `userMessage` and returns `202 Accepted` with `RetryMessageResponse`.
3. **`POST /api/sessions/:id/messages/:messageId/revert`:**
   - Guards: session exists (`404`), `!activeTurns.has(sessionId)` (`409`).
   - Runs `db.revertToMessage(sessionId, messageId)` (`404` if `not_found`).
   - Calls `await activeRuntime.invalidateSession?.(sessionId)`.
   - Runs reference-counted cleanup on `candidateDiskDeletes`.
   - Appends & publishes `session_reverted` (`{ removedMessageIds, reason: "revert" }`).
   - Returns `200 OK` with `RevertMessageResponse`.

### 4.5 Frontend Retry & Revert UX (`src/web/`)

1. **Antigravity-Style Icons (`src/web/icons.tsx`):**
   - `RotateCcwIcon` (counter-clockwise circular arrow — Antigravity retry icon, 16×16 SVG).
   - `Undo2Icon` (curved-left revert-to-composer arrow — Antigravity restore/revert icon, 16×16 SVG).
2. **Client Functions (`src/web/chatClient.ts`):**
   - `retrySessionMessage(sessionId, messageId): Promise<RetryMessageResponse>`
   - `revertSessionMessage(sessionId, messageId): Promise<RevertMessageResponse>`
3. **Soft & Hard Error Detection (`isAssistantErrorReply`):**
   - Detects soft errors returned inside an assistant turn:
     1. Trimmed text starts with `⚠` (`\u26A0`) or `⚠️` (matches `⚠ Individual quota reached...` in Antigravity ACP).
     2. Trimmed text matches `/^(Error:|ACP process failed|Turn error:)/i`.
     3. Paired `turnUsage?.stopReason` is `"error"`, `"refusal"`, or `"cancelled"`.
4. **UI Controls & Interactions (`MessageTurnItem.tsx` & `ChatWorkspace.tsx`):**
   - **User Message Action Cluster (`MessageTurnItem.tsx`):**
     - Subtle right-aligned icon row beneath each user message (`opacity-100` on touch viewports or when latest errored/dangling turn; `sm:opacity-0 sm:group-hover:opacity-100 sm:focus-within:opacity-100` on normal turns):
       - **Revert icon button** (`IconButton`, `Undo2Icon`, `label="Revert message to input"`, `tooltip="Revert to input"`):
         - Disabled while `isSending`.
         - On the **latest user turn**: triggers immediate 1-click revert.
         - On an **earlier user turn** (would discard `N > 0` later messages after its pair): opens a compact inline 2-click confirm bar (`Discard N later messages and revert to input? [Revert] [Cancel]`) — noting Git workspace edits remain untouched in Source Control.
       - **Retry icon button** (`IconButton`, `RotateCcwIcon`, `label="Retry message"`, `tooltip="Retry message"`):
         - Shown on the **latest user turn** when `!isSending` and (`hasTurnError` OR no following assistant reply OR paired assistant reply matches `isAssistantErrorReply`).
   - **Assistant Message Footer (`MessageTurnItem.tsx`):**
     - Preserves existing `Copy` (`aria-label="Copy response"`) and token `<details>` controls.
     - When it is the **latest assistant message** and `!isSending`:
       - If `isAssistantErrorReply(message, turnUsage)` is `true` (e.g., `⚠ Individual quota reached...`): displays a prominent Antigravity-style **Retry** button (`RotateCcwIcon` + `"Retry"`, `aria-label="Retry message"`) and a **Revert** icon button (`Undo2Icon`, `aria-label="Revert to input"`) right beside `Copy`.
       - If normal non-errored latest assistant reply: renders a subtle icon-only Retry (`RotateCcwIcon`, `aria-label="Retry response"`), configurable via Review Decision #2.
   - **Upgraded `Turn Error:` Alert Banner (`ChatWorkspace.tsx`):**
     - Adds **`Retry`** (`RotateCcwIcon`) and **`Revert to input`** (`Undo2Icon`) buttons alongside `Dismiss` whenever a latest user message exists and `!isSending`.
   - **Composer Restoration & Reload Hydration (`ChatWorkspace.tsx`):**
     - On `revertSessionMessage()` success:
       - Restores `restoredContent` into `promptInput` and `writeSessionDraft(sessionId, restoredContent)` (if the user already typed unsaved text in the composer, prepend `restoredContent` separated by `\n\n` rather than silently overwriting it).
       - Maps `restoredAttachments` to `DraftImageUpload` entries with `status: "ready"`, `previewUrl: att.url`, `attachment: att` (deduplicated by `attachment.id`, capped at `CLIENT_MAX_IMAGES_PER_MESSAGE`), and revokes any orphaned `blob:` URLs cleanly.
       - Clears `turnError`, sets focus to `promptTextareaRef`, and updates `messages` / `turnActivitiesByMessageId`.
     - On `fetchSessionDetail()` load:
       - Hydrates `turnError` from `detail.lastTurnError ?? null`.
       - Hydrates `detail.pendingAttachments` into `draftImages` (`status: "ready"`) so reverted or pending draft images survive page refreshes with zero re-upload.
     - On SSE `session_reverted`:
       - Prunes `removedMessageIds` from `messages` and `turnActivitiesByMessageId`, clears `turnError`, and if `reason === "retry"` resets live turn state and sets `isSending = true`.

---

## 5. Deep Module 3: Safari/iPadOS Canvas WebP Fallback Fix & Multi-Format Image Support (`HEIC/HEIF`, `AVIF`, `GIF`)

### 5.1 Client Metadata & Picker (`src/web/imageMeta.ts`, `src/web/ChatWorkspace.tsx`)

1. **Accepted Formats (`src/web/imageMeta.ts`):**
   - Keep ACP-stored/output MIME union `MessageAttachmentMimeType = "image/png" | "image/jpeg" | "image/webp"` unchanged in `src/shared/chat.ts`.
   - Expand client input acceptance in `src/web/imageMeta.ts`:
     ```typescript
     const ACCEPTED_IMAGE_MIMES = new Set([
       "image/png",
       "image/jpeg",
       "image/webp",
       "image/heic",
       "image/heif",
       "image/heic-sequence",
       "image/heif-sequence",
       "image/avif",
       "image/gif"
     ]);
     const ACCEPTED_IMAGE_EXTENSIONS = /\.(png|jpe?g|webp|heic|heif|avif|gif)$/i;
     ```
   - Normalize `"image/jpg"` → `"image/jpeg"` and fall back to `ACCEPTED_IMAGE_EXTENSIONS.test(file.name.trim())` whenever `file.type` is empty or `"application/octet-stream"` (common on iPadOS Photos picker / Files drag-and-drop for `.heic`).
2. **Composer Picker & Error Copy (`src/web/ChatWorkspace.tsx`):**
   - Update `<input type="file" ...>` `accept="image/png,image/jpeg,image/webp,image/heic,image/heif,image/avif,image/gif"`.
   - Update tooltip to `"Attach image (PNG, JPEG, WebP, HEIC, AVIF, GIF · up to 4 MB stored)"`.
   - Update unsupported-file banner message to `"Only PNG, JPEG, WebP, HEIC, AVIF, and GIF images can be attached."`

### 5.2 Truthful Canvas Encoding & Safari Fallback (`src/web/imageOptimizer.ts`)

1. **Always Verify `blob.type` Returned by `canvas.toBlob()`:**
   - Add `mimeToExtension(mimeType: string): string`:
     - `"image/webp"` → `".webp"`
     - `"image/jpeg"` / `"image/jpg"` → `".jpg"`
     - `"image/png"` → `".png"`
   - Add `encodeCanvasCandidate(canvas, preferredMime, quality)`:
     - Calls `encodeCanvasToBlob(canvas, preferredMime, quality)`.
     - Inspects `blob.type.trim().toLowerCase()`; returns `{ blob, actualMime }` so callers **never** assume `"image/webp"` was produced unless `actualMime === "image/webp"`.
   - Add cached `supportsCanvasWebp()`: probes a `1×1` canvas once (falling back cleanly in jsdom/SSR when canvas context is unavailable).
2. **Safari / WebKit Passthrough & Transcoding Policy:**
   - Let `isDirectAcpMime` be `true` when input `file` is `PNG`, `JPEG`, or `WebP` (i.e. not `HEIC/HEIF/AVIF/GIF`).
   - **Never passthrough non-ACP formats (`HEIC/HEIF/AVIF/GIF`) untouched**, even if `<= 512 KiB` — they **must** be transcoded to WebP/JPEG/PNG because ACP multimodal `image` blocks only guarantee PNG/JPEG/WebP support and prebuilt Linux `sharp` binaries often omit patent-encumbered HEVC decoding (whereas iPadOS Safari decodes HEIC natively!).
   - **When `!supportsCanvasWebp()` (Safari on iPadOS/iOS/macOS):**
     - If `isDirectAcpMime` and `file.size <= CLIENT_MAX_UPLOAD_IMAGE_BYTES` (`4 MB`): return original `file` unchanged (`wasOptimized: false`) so the server's `sharp` (`libwebp`) compresses screenshots crisply without JPEG text ringing or `.webp`/PNG mismatch.
     - Otherwise (input is `> 4 MB` OR is `HEIC/HEIF/AVIF/GIF`): decode via `createImageBitmap(file)` (falling back to `HTMLImageElement` + `URL.createObjectURL(file)` + `img.decode()` if `createImageBitmap` rejects HEIC on older WebKit), draw onto Canvas scaled along `[2560, 2048]`, and encode:
       - Try `"image/jpeg"` quality ladder (`[0.92, 0.86, 0.80, 0.72]`) at `2560px` / `2048px`; if `file` was a small non-ACP raster (`GIF`/`HEIC`) where PNG or JPEG fits well, select the best `<= 4 MB` candidate and construct the `File` using `actualMime` and `mimeToExtension(actualMime)`.
   - **When `supportsCanvasWebp()` is `true` (Chromium/Firefox):**
     - Run `WEBP_QUALITY_LADDER` checking `actualMime === "image/webp"`; if `actualMime` is unexpectedly `"image/png"` or `"image/jpeg"`, derive `outExt = mimeToExtension(actualMime)` and `type: actualMime` so extension and binary magic bytes **can never disagree**.
   - Update `ChatWorkspace.tsx` preview handling: when an uploaded `HEIC/HEIF` file cannot be rendered directly in a non-Safari browser or was transcoded, refresh `previewUrl` to `uploaded.url` (or keep valid `blob:` until reset) cleanly.

### 5.3 Server Detection, Transcoding & Safe Extension Normalization (`src/server/sessionAttachments.ts`)

1. **Expanded Magic-Byte Signature Inspection (`detectActualImageMime`):**
   - Keep `StoredImageInputMime = MessageAttachmentMimeType | "image/gif" | "image/avif" | "image/heic" | "image/heif"`.
   - Detect binary headers cleanly without relying on client extensions:
     - **PNG:** `89 50 4E 47 0D 0A 1A 0A`
     - **JPEG:** `FF D8 FF`
     - **WebP:** `RIFF....WEBP`
     - **GIF:** `GIF87a` or `GIF89a`
     - **ISO BMFF (`ftyp` box at offset 4..8):** inspect major brand (bytes `8..12`) and compatible brands (bytes `16..min(64, buf.length)` in 4-byte steps):
       - `avif` / `avis` → `"image/avif"`
       - `heic` / `heix` / `hevc` / `hevx` / `mif1` / `msf1` / `heim` / `heis` → `"image/heic"` (or `"image/heif"` for `mif1`/`msf1`)
2. **Safe `validateDeclaredType()` Policy:**
   - Reject **any** unrecognized/non-image binary payload (HTML, SVG, JS, ELF, PDF, ZIP, plain text) → `415`.
   - Reject **any** non-image filename extension (if `ext` is present and **not** in `{".png", ".jpg", ".jpeg", ".webp", ".heic", ".heif", ".avif", ".gif"}`) → `415`.
   - Reject **any** non-image declared MIME (if present, not `"application/octet-stream"`, and not in allowed raster image MIMEs) → `415`.
   - **Benign mismatch resilience:** When binary magic bytes prove it is a valid allowed raster image AND any provided extension/MIME is also an allowed raster image type, trust `actualMime` from binary bytes rather than failing with `415` on Safari/OS extension quirks, and store using `optimized.extension`! (Keep explicit security test proving spoofed text/HTML claiming `.png` still rejects with `415`.)
3. **Transcoding in `optimizeImageBuffer()`:**
   - If `actualMime` is `"image/gif"`, `"image/avif"`, `"image/heic"`, or `"image/heif"`:
     - **Never passthrough.** Always transcode via `sharp(buffer, { pages: 1 }).rotate().resize(2560, 2560, { fit: "inside", withoutEnlargement: true }).webp({ quality: 90, effort: 4 })` (stepping down `WEBP_QUALITY_LADDER` if `> 4 MB`), outputting `mimeType: "image/webp"`, `extension: ".webp"`, `wasOptimized: true`.
     - If `sharp` throws a missing-codec error (e.g., raw `.heic` sent directly via `curl` without browser Canvas decode when OS `libheif` lacks HEVC), catch and throw `SessionAttachmentError("unsupported_media_type", "Server image decoder could not read this HEIC/HEIF stream; upload from the web app or convert to PNG/JPEG/WebP.", 415)`.

---

## 6. Deep Module 4: Cross-Session Notification Center & Inline Permission Action Dropdown

### 6.1 Shared Contracts (`src/shared/chat.ts`)

1. Add notification types:
   ```typescript
   export type NotificationKind =
     | "approval_required"
     | "question_required"
     | "turn_done"
     | "turn_error";

   export type NotificationStatus = "unread" | "read" | "dismissed";

   export interface NotificationTurnSummary {
     stopReason?: string | null;
     isSoftError?: boolean;
     durationMs?: number;
     preview?: string;
   }

   export interface NotificationRecord {
     id: string;
     sessionId: string;
     sessionTitle: string;
     repoName: string | null;
     providerId: string;
     kind: NotificationKind;
     title: string;
     body: string;
     status: NotificationStatus;
     createdAt: string;
     readAt: string | null;
     resolvedAt: string | null;
     approval?: ApprovalRecord;
     question?: QuestionRecord;
     turnSummary?: NotificationTurnSummary;
   }

   export interface ListNotificationsResponse {
     notifications: NotificationRecord[];
     unreadCount: number;
     pendingApprovalCount: number;
   }

   export type NotificationStreamEventType =
     | "notification_created"
     | "notification_updated"
     | "notifications_bulk_updated";

   export type NotificationStreamEvent =
     | { type: "notification_created"; notification: NotificationRecord; unreadCount: number; pendingApprovalCount: number }
     | { type: "notification_updated"; notification: NotificationRecord; unreadCount: number; pendingApprovalCount: number }
     | { type: "notifications_bulk_updated"; unreadCount: number; pendingApprovalCount: number };
   ```

### 6.2 Persistence, Global Event Bus & `NotificationHub` (`src/server/`)

1. **SQLite `v10` `notifications` Table (`src/server/db.ts`):**
   ```sql
   CREATE TABLE IF NOT EXISTS notifications (
     id TEXT PRIMARY KEY,
     session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
     kind TEXT NOT NULL CHECK (kind IN ('approval_required', 'question_required', 'turn_done', 'turn_error')),
     approval_id TEXT REFERENCES approvals(id) ON DELETE CASCADE,
     question_id TEXT REFERENCES questions(id) ON DELETE CASCADE,
     title TEXT NOT NULL,
     body TEXT NOT NULL,
     metadata_json TEXT NOT NULL DEFAULT '{}',
     status TEXT NOT NULL DEFAULT 'unread' CHECK (status IN ('unread', 'read', 'dismissed')),
     created_at TEXT NOT NULL,
     read_at TEXT,
     resolved_at TEXT
   );

   CREATE INDEX IF NOT EXISTS idx_notifications_created
     ON notifications(created_at DESC);
   CREATE INDEX IF NOT EXISTS idx_notifications_status_created
     ON notifications(status, created_at DESC);
   CREATE UNIQUE INDEX IF NOT EXISTS idx_notifications_approval_id
     ON notifications(approval_id) WHERE approval_id IS NOT NULL;
   CREATE UNIQUE INDEX IF NOT EXISTS idx_notifications_question_id
     ON notifications(question_id) WHERE question_id IS NOT NULL;
   ```
   - `RelayDatabase` methods:
     - `upsertNotification(...)`, `resolveApprovalNotification(approvalId, resolvedAt)`, `resolveQuestionNotification(questionId, resolvedAt)`, `markNotificationRead(id)`, `markAllNotificationsRead()`, `dismissNotification(id)`, `clearResolvedNotifications()`, `listNotifications(options?: { limit?: number }): ListNotificationsResponse`.
   - `listNotifications()` joins `sessions`, `approvals`, and `questions` so every `NotificationRecord` hydrates live `sessionTitle`, `repoName`, `providerId`, and authoritative `approval` / `question` state (including after server restarts!).
   - Prune resolved non-pending notifications beyond the newest `100` rows on write so the table stays bounded; **never** prune unresolved pending `approval_required` / `question_required` notifications.
2. **Global Event Bus Hook (`src/server/eventBus.ts`):**
   - Add `subscribeAll(listener: SessionEventListener): () => void` to `SessionEventBus` (invoked alongside session-specific listeners in `publish()`).
3. **New Module `src/server/notificationHub.ts`:**
   - Constructed once in `createRelayApp()` and attached to `eventBus.subscribeAll(...)`:
     - On `approval_required`: creates notification (`kind: "approval_required"`, `title: approval.title`, `body: command or targetPaths or toolName`), publishes `"notification_created"`.
     - On `approval_resolved`: sets `resolved_at` and marks `"read"`, publishes `"notification_updated"`.
     - On `question_required` / `question_answered`: mirrors question lifecycle (`kind: "question_required"`).
     - On `turn_done`: checks soft error prefix (`⚠`, `Error:`, etc.) for `turnSummary.isSoftError`, sets `title: isSoftError ? "Session finished with warning" : "Session result ready"`, `body: truncated preview (180 chars)`, publishes `"notification_created"`.
     - On `turn_error`: creates `kind: "turn_error"`, `title: "Session turn failed"`, `body: truncated error`, publishes `"notification_created"`.
     - On `turn_cancelled` / `session_reverted`: marks any still-unresolved pending approval/question notifications for that session as resolved/dismissed and emits updates.
   - Manages SSE subscribers via `subscribe(listener)` and exposes `dispose()` for clean test/server teardown.
4. **HTTP & SSE Endpoints (`src/server/app.ts`):**
   - `GET /api/notifications`: returns `ListNotificationsResponse`.
   - `GET /api/notifications/stream`: global SSE stream (`Cache-Control: no-cache`, 15s heartbeat, sends real-time `notification_created` / `notification_updated` / `notifications_bulk_updated`).
   - `POST /api/notifications/:id/read`: marks one notification read (`404` if missing).
   - `POST /api/notifications/read-all`: marks all non-dismissed notifications read.
   - `DELETE /api/notifications/:id`: dismisses a notification (only allowed for resolved/completed notifications, or returns `409` if still a pending unresolved approval/question).
   - `POST /api/notifications/clear`: deletes/dismisses all resolved non-pending notifications.
   - Existing `POST /api/sessions/:id/approvals/:approvalId` works cross-session for *any* `sessionId` (regardless of which session the UI currently views) and automatically triggers `approval_resolved` → `notificationHub` → SSE sync across Notification Center and `PermissionCard`.

### 6.3 Frontend Notification Center, Hover/Tap Permission Dropdown & Toasts (`src/web/`)

1. **Icons & Client (`src/web/icons.tsx`, `src/web/chatClient.ts`):**
   - Add `BellIcon` (16×16 SVG) to `src/web/icons.tsx`.
   - Add `fetchNotifications()`, `markNotificationRead(id)`, `markAllNotificationsRead()`, `dismissNotification(id)`, `clearResolvedNotifications()`, and `subscribeToNotifications(callbacks)` to `src/web/chatClient.ts`.
2. **Global Notification State & Header Trigger (`src/web/ChatWorkspace.tsx`):**
   - Subscribe once on mount to `/api/notifications` + `/api/notifications/stream` (with exponential backoff reconnect).
   - Top-right workspace header button (next to `+` New Conversation):
     - `BellIcon` button (`aria-label="Notifications"`, `aria-expanded={notificationsOpen}`) with live badge:
       - Pulsing **amber** badge with `pendingApprovalCount` when `pendingApprovalCount > 0`.
       - Subtle **sky** badge with `unreadCount` when `pendingApprovalCount === 0 && unreadCount > 0`.
   - Sidebar session list status dot on each session row (`src/web/ChatWorkspace.tsx`):
     - Pulsing amber dot if that session has a pending `approval_required` or `question_required` notification.
     - Emerald dot if that session has an unread `turn_done` notification (and is not currently active).
3. **`NotificationCenter.tsx` (`src/web/NotificationCenter.tsx`, lazy-loaded):**
   - Accessible popover/drawer (`role="dialog"`, `aria-label="Notification Center"`), registered on `useEscapeLayer(open, onClose, 200)` (so `Escape` closes it above `PermissionCard` and suppresses `PermissionCard` single-key hotkeys while open) + outside-click dismissal.
   - Header: `"Notifications"`, filter pills (`All`, `Approvals`, `Results`), `Mark all read`, `Clear`, and an optional **Browser alerts** toggle (`Notification.requestPermission()`, hidden gracefully if `typeof Notification === "undefined"`).
   - **Permission Request Notification Item + Hover/Tap Action Dropdown:**
     - Displays `Tier {tier} Approval` badge, `toolName` monospace pill, approval `title`, command/paths snippet, `sessionTitle`, and relative timestamp.
     - **Hover + Focus + Tap Dropdown (`role="menu"`):**
       - When `approval.status === "pending"`:
         - Hovering the notification item (`onMouseEnter` with a `150ms` close-grace timer on `onMouseLeave` so moving the cursor onto the menu never flickers shut), focusing inside it, OR tapping the compact **`Respond ▾`** button (touch-friendly for iPadOS!) opens an inline action dropdown menu anchored on the notification item:
           - **`Approve`** (`decision: "approve"`, executes once).
           - **`Always Approve`** (`decision: "approve_session"`, sublabel `"Allow for this session"` — enabled when `approval.tier === 1`; disabled with tooltip `"Tier 2 actions require explicit per-call approval"` when `approval.tier >= 2`).
           - **`Deny`** (`decision: "deny"`).
         - Selecting an option calls `resolveSessionApproval(item.sessionId, approval.id, decision)` with per-item loading state, updates the notification badge/receipt immediately, and clears the active session's `PermissionCard` if currently viewing that session.
       - Once resolved, displays a compact status pill (`Approved`, `Always Approved`, `Denied`) instead of the menu.
     - Clicking the notification title/body selects that session (`selectSession(item.sessionId)`), switches to Chat view, and marks the notification read.
   - **Session Result (`turn_done` / `turn_error`) & Clarification (`question_required`) Items:**
     - Status icon (emerald check / amber `⚠` soft error / rose error / question dot), session title + repo tag, summary preview, relative time, dismiss button.
     - Clicking navigates to that session (`selectSession(item.sessionId)`) and marks it read.
4. **Floating Toast & Optional Browser Alerts (`ChatWorkspace.tsx`):**
   - When a `notification_created` event arrives for a **different** session (or while user is in Editor/Docs/Inspector):
     - Show a compact bottom-right toast stack (max 2 visible) with the session title, status/approval title, click-to-jump, and — for `approval_required` — the **exact same hover/tap `Respond ▾` (`Approve` / `Always Approve` / `Deny`) dropdown** so approvals can be handled from anywhere without switching tabs!
     - `turn_done` toasts auto-dismiss after `6s`; `approval_required` toasts stay until resolved or manually dismissed.
   - If the user opted into Browser Alerts (`Notification.permission === "granted"`) and `document.hidden === true`, emit a native browser `Notification` whose `onclick` calls `window.focus()` and jumps to `sessionId`.

---

## 7. Deep Module 5: Provider-Agnostic Quota Telemetry Architecture & Antigravity 5h / Weekly Limits

### 7.1 Canonical Multi-Provider Quota Contracts (`src/shared/chat.ts`)

1. Extend `ProviderSummary`:
   ```typescript
   export interface ProviderSummary {
     id: string;
     displayName: string;
     transport: ProviderTransport;
     isDefault: boolean;
     supportsSettings: boolean;
     supportsSlashCommands: boolean;
     supportsQuota?: boolean;
   }
   ```
2. Add normalized provider quota types:
   ```typescript
   export type ProviderQuotaSupportStatus =
     | "available"
     | "unsupported"
     | "unauthenticated"
     | "error";

   export type QuotaWindowKind =
     | "5h"
     | "weekly"
     | "daily"
     | "monthly"
     | "burst"
     | "credits"
     | "custom";

   export interface ProviderQuotaBucket {
     id: string;
     label: string;
     window: QuotaWindowKind;
     windowLabel?: string;
     remainingFraction: number | null;
     usedValue?: number | null;
     limitValue?: number | null;
     unit?: string | null;
     resetAt?: string | null;
     description?: string;
   }

   export interface ProviderQuotaGroup {
     id: string;
     name: string;
     description?: string;
     models: string[];
     buckets: ProviderQuotaBucket[];
   }

   export interface ProviderQuotaResponse {
     providerId: string;
     displayName: string;
     status: ProviderQuotaSupportStatus;
     tier?: ProviderMeta["tier"] | null;
     summaryNote?: string | null;
     groups: ProviderQuotaGroup[];
     source: "cli_usage" | "api" | "mock" | "none";
     fetchedAt: string;
     cached: boolean;
     error?: string | null;
   }
   ```

### 7.2 Pluggable Adapter Seam (`src/server/providers/`)

1. **`src/server/providers/types.ts`:**
   - Add `readonly supportsQuota?: boolean;` to `AgentProviderAdapter`.
   - Add `ProviderQuotaContext`:
     ```typescript
     export interface ProviderQuotaContext {
       dockerBin?: string;
       image?: string;
       network?: string;
       proxyUrl?: string;
       oauthVolume?: string;
       configHostDir?: string;
       uid?: number;
       gid?: number;
       runtimeMode?: "fake-acp" | "docker-acp";
       cachedTier?: ProviderMeta["tier"] | null;
       signal?: AbortSignal;
     }

     export type ProviderQuotaSnapshot = Omit<
       ProviderQuotaResponse,
       "providerId" | "displayName" | "cached"
     >;
     ```
   - Add optional `getQuotaSnapshot?(ctx: ProviderQuotaContext): Promise<ProviderQuotaSnapshot>;` on `AgentProviderAdapter`.
   - **Future-CLI Extensibility:**
     - Any future adapter (`claudeProvider.ts`, `codexProvider.ts`, `geminiProvider.ts`, `opencodeProvider.ts`) sets `supportsQuota: true` and implements `getQuotaSnapshot(ctx)` translating its native command/headers/API telemetry into `ProviderQuotaGroup[]` and `ProviderQuotaBucket[]` (`window: "5h" | "weekly" | ...`), or sets `supportsQuota: false` (e.g., pay-as-you-go API-key-only provider) so `ProviderQuotaPanel` renders an informative `"Quota telemetry is not reported by <Provider>"` state cleanly with **zero UI changes**.
2. **`src/server/providers/registry.ts`:**
   - Include `supportsQuota: adapter.supportsQuota` in `ProviderRegistry.list()`.
3. **`src/server/providers/agyProvider.ts`:**
   - Set `supportsQuota: true`.
   - Implement pure parser `parseAgyUsageCommandJson(stdout: string)` (exported for unit testing):
     - Parses `JSON.parse(stdout)` from `agy -p /usage --output-format json --print-timeout 15s`:
       - Maps `command.data.description` → `summaryNote`.
       - Maps each `command.data.groups[]` entry into `ProviderQuotaGroup`:
         - `id`: slugified `group.name` (`"gemini-models"`, `"claude-and-gpt-models"`).
         - `models`: parsed from `"Models within this group: ..."` description (or fallback model list).
         - `buckets`: maps `window` (`"5h"` / `"weekly"`), `name` → `label`, `remaining_fraction` → `remainingFraction` (clamped `[0, 1]`), `reset_time` → `resetAt`, `description`.
     - Fallback TSV parser (`parseAgyUsageTextFallback`) if an older/newer `agy` version prints tab-separated rows without JSON wrapper.
   - Implement `getQuotaSnapshot(ctx)`:
     - When `ctx.runtimeMode === "fake-acp"`: returns deterministic `source: "mock"` quota fixture (`Gemini Models` 5h/weekly + `Claude and GPT models` 5h/weekly) so tests and local `fake-acp` dev environments exercise the full stack cleanly.
     - When `ctx.runtimeMode === "docker-acp"`: runs an ephemeral hardened container (`docker run --rm --init --user uid:gid --read-only --tmpfs /tmp:rw,noexec,nosuid,size=64m --cap-drop=ALL --security-opt=no-new-privileges:true --network=${network} -e HTTP_PROXY/HTTPS_PROXY=${proxyUrl} -v ${oauthVolume}:${AGY_CONTAINER_CONFIG_DIR}:rw ${image} agy -p /usage --output-format json --print-timeout 15s`) with a `20_000ms` timeout (note: **no** repo/context/docs mounts!).
     - Handles auth failures cleanly (`status: "unauthenticated"`) vs transient CLI/network errors (`status: "error"`).

### 7.3 Control Plane Caching & Route (`src/server/providerControl.ts`, `src/server/app.ts`)

1. **`src/server/providerControl.ts`:**
   - Add optional `quotaFetcher?: (adapter: AgentProviderAdapter, ctx: ProviderQuotaContext) => Promise<ProviderQuotaSnapshot>` and `quotaCacheTtlMs?: number` (default `60_000` ms) to `CreateProviderControlOptions` for clean dependency injection in tests.
   - Add `getQuota(providerId: string, options?: { refresh?: boolean }): Promise<ProviderQuotaResponse>` and `invalidateQuota(providerId?: string): void`:
     - If `!adapter.supportsQuota || (!adapter.getQuotaSnapshot && !quotaFetcher)`: returns `{ providerId, displayName, status: "unsupported", groups: [], source: "none", fetchedAt, cached: false }`.
     - If `!options?.refresh` and cached entry age `< quotaCacheTtlMs`: returns cached response with `cached: true`.
     - Deduplicates concurrent requests per provider via `inFlightQuotaByProvider: Map<string, Promise<ProviderQuotaResponse>>` so clicking Refresh or mounting multiple views never spawns duplicate `agy` containers.
     - **Important caching safeguard:** Only cache `"available"` responses for full `60s`; never cache transient `"error"` responses (or keep error backoff short, e.g., `0s`) so manual retry immediately probes fresh.
2. **`src/server/app.ts`:**
   - Add `GET /api/providers/:id/quota`:
     - Supports `?refresh=1` / `?refresh=true`.
     - Returns `ProviderQuotaResponse` (`200`), or `404` on unknown provider.
   - Inside `startTurnExecution` (`finally` / `turn_done` / quota-error check): call `providerControl.invalidateQuota?.(detail.session.providerId)` so the next Usage inspection sees fresh quota numbers.

### 7.4 Frontend Quota Display (`src/web/`)

1. **API Client (`src/web/chatClient.ts`):**
   - Add `fetchProviderQuota(providerId, { refresh?, signal? }): Promise<ProviderQuotaResponse>`.
2. **New Lazy Component (`src/web/ProviderQuotaPanel.tsx`):**
   - Lazy-loaded together with `ProviderInspector.tsx` (**0 bytes** added to main Vite entry).
   - Props: `{ providerId: string; quota: ProviderQuotaResponse | null; loading: boolean; refreshing: boolean; error: string | null; activeModelId?: string | null; onRefresh: () => void }`.
   - Renders:
     - **Header:** `"Model & Rate-Limit Quotas"`, provider `tier.name` badge (e.g. `Google AI Pro`), `"Fetched X ago"` (`cached` indicator), and manual `Refresh` icon button (`RefreshCwIcon`).
     - **Groups Grid (`quota.groups`):**
       - One card per quota pool (`Gemini Models`, `Claude and GPT models`, or any future CLI's pools).
       - Highlights the pool matching `activeModelId` (normalized match against `group.models`) with an `"Active model"` pill.
       - Lists pool models concisely (wrapping cleanly on tablet/mobile).
       - Renders each `ProviderQuotaBucket` side-by-side (`5-Hour Limit` / `Weekly Limit` / future window kinds):
         - Label (`5-Hour Limit` / `Weekly Limit`), crisp percentage (`86% remaining`, `tabular-nums`), color-coded progress bar (`>= 50%` emerald, `20–49%` amber, `< 20%` rose), and live relative reset countdown (`"Resets in 4h 13m"`, `"Resets in 5d 23h"`) with full timestamp `title` attribute.
     - **Collapsible Policy Note:** Shows `quota.summaryNote` cleanly underneath.
     - **Graceful Non-Available States:**
       - `status === "unsupported"`: subtle info box (`"Provider <displayName> does not publish external quota buckets."`) while preserving session token telemetry below.
       - `status === "unauthenticated"`: amber guidance box prompting credential setup.
       - `status === "error"` / fetch error: rose alert with `"Retry"` button.
3. **`ProviderInspector.tsx` & `ChatWorkspace.tsx` Integration:**
   - **Usage Tab (`ProviderInspector.tsx`):**
     - Fetches `fetchProviderQuota(selectedProviderId)` whenever `open && (activeTab === "usage" || activeTab === "overview")`.
     - Renders `<ProviderQuotaPanel ... />` at the top of the **Usage** tab **even when `activeSessionId === null`** (replacing the current restriction where the entire Usage tab required an active session!).
     - Keeps the existing `Session Context` + `Per-Turn Usage` breakdown immediately below `<ProviderQuotaPanel />` when an active session is selected.
   - **Overview Tab (`ProviderInspector.tsx`):**
     - Adds a compact **Quota Summary** strip inside Overview showing each group's lowest/primary 5h & Weekly percentages + a `"View details in Usage →"` button switching `activeTab` to `"usage"`.
   - **Header Refresh Button (`ProviderInspector.tsx`):**
     - Clicking `Refresh Status` in the `ProviderInspector` header also calls `fetchProviderQuota(selectedProviderId, { refresh: true })`.
   - **Clickable Context Pill (`ChatWorkspace.tsx`):**
     - Clicking the context window chip (`280.8k / 1.0M · 26.8%`, outside the inner `Compact` button) opens `ProviderInspector` directly on `providerInspectorTab = "usage"` for quick quota + context inspection on tablet/desktop.

---

## 8. Phased Implementation Ticket Breakdown

1. **`[Phase 10.1]` Shared Contracts & SQLite `v10` Schema**
   - Files: `src/shared/chat.ts`, `src/server/db.ts`, `src/server/__tests__/session-store.test.ts`.
   - Scope: Add `BackgroundTaskRecord`, `background_task_update`, `session_reverted`, `NotificationRecord`, `ProviderQuotaResponse`, `supportsQuota`, `notifications` table, `turn_usage.message_id`, `sha256` attachment index, lossless v9 → v10 migration, `prepareMessageRetry`, `revertToMessage`, notification CRUD methods, and `reconstructTurnActivities` updates.
2. **`[Phase 10.2]` Backend Deep Module: `BackgroundTaskTracker`, ACP Runtime Extraction & Timeout Guard**
   - Files: `src/server/backgroundTaskTracker.ts`, `src/server/acpRuntime.ts`, `src/server/app.ts`, `scripts/fake-acp-agent.mjs`, `src/server/__tests__/acp-runtime.test.ts`, `src/server/__tests__/chat-and-sse.test.ts`.
   - Scope: `BackgroundTaskTracker` command promotion & subagent lifecycle rules, enriched ACP `tool_call` metadata + native `subagent_update`/`background_task_update` parsing, `BACKGROUND_TASK_TIMEOUT_MS` inactivity guard, and fake ACP integration tests.
3. **`[Phase 10.3]` Backend: Retry/Revert HTTP Routes, Shared Turn Execution & `sha256` Attachment Reuse**
   - Files: `src/server/sessionAttachments.ts`, `src/server/app.ts`, `src/server/__tests__/session-attachments.test.ts`, `src/server/__tests__/chat-and-sse.test.ts`.
   - Scope: Shared `startTurnExecution` helper, `POST /retry` & `POST /revert` endpoints, `WarmAcpSessionPool.invalidateSession` on retry/revert, `sha256` upload deduplication, reference-counted disk deletes, and `GET /api/sessions/:id` hydration (`lastTurnError`, `pendingAttachments`).
4. **`[Phase 10.4]` Client + Server: Safari/iPadOS Canvas WebP Fallback Fix & Multi-Format Image Support**
   - Files: `src/web/imageMeta.ts`, `src/web/imageOptimizer.ts`, `src/server/sessionAttachments.ts`, `src/web/ChatWorkspace.tsx`, `src/web/__tests__/ChatImageAttachments.test.tsx`, `src/server/__tests__/session-attachments.test.ts`.
   - Scope: Verify actual `toBlob()` MIME (`blob.type`) so Safari PNG fallback never produces `.webp` filenames + PNG bytes; passthrough native `<= 4 MB` images to server `sharp` when WebP Canvas encoding is unavailable; support `HEIC/HEIF`, `AVIF`, and `GIF` client/server transcoding to WebP/JPEG/PNG.
5. **`[Phase 10.5]` Backend + Frontend: Cross-Session `NotificationHub`, Global SSE Stream & `NotificationCenter`**
   - Files: `src/server/eventBus.ts`, `src/server/notificationHub.ts`, `src/server/app.ts`, `src/web/icons.tsx`, `src/web/chatClient.ts`, `src/web/NotificationCenter.tsx`, `src/web/ChatWorkspace.tsx`, `src/server/__tests__/notifications.test.ts` (new), `src/web/__tests__/NotificationCenter.test.tsx` (new).
   - Scope: `eventBus.subscribeAll()`, `NotificationHub`, `/api/notifications` + `/api/notifications/stream`, top-right Bell badge, sidebar session indicators, `NotificationCenter` popover (`useEscapeLayer` priority `200`) with hover/focus/tap `Approve` / `Always Approve` / `Deny` dropdown + floating toasts + opt-in browser alerts.
6. **`[Phase 10.6]` Backend + Frontend: Pluggable Provider Quota Seam (`agy -p /usage`), TTL Cache & `ProviderQuotaPanel`**
   - Files: `src/server/providers/types.ts`, `src/server/providers/registry.ts`, `src/server/providers/agyProvider.ts`, `src/server/providerControl.ts`, `src/server/app.ts`, `src/web/chatClient.ts`, `src/web/ProviderQuotaPanel.tsx`, `src/web/ProviderInspector.tsx`, `src/web/ChatWorkspace.tsx`, `src/server/__tests__/provider-control.test.ts`, `src/web/__tests__/ProviderQuotaPanel.test.tsx` (new).
   - Scope: `supportsQuota` + `getQuotaSnapshot`, `parseAgyUsageCommandJson`, hardened container `agy -p /usage --output-format json`, 60s TTL cache + request dedup, `GET /api/providers/:id/quota`, `ProviderQuotaPanel` in Usage & Overview tabs, and clickable context pill shortcut.
7. **`[Phase 10.7]` Frontend: `BackgroundTasksBar` Popover & Upgraded `ActivityTimeline`**
   - Files: `src/web/icons.tsx`, `src/web/BackgroundTasksBar.tsx`, `src/web/ActivityTimeline.tsx`, `src/web/MessageTurnItem.tsx`, `src/web/ChatWorkspace.tsx`, `src/web/__tests__/BackgroundTasksBar.test.tsx`, `src/web/__tests__/PlanStepsAndTimeline.test.tsx`.
   - Scope: `SubagentIcon`/`ClockIcon`, `"N tasks running"` live trigger + `"Background Tasks"` popover (`useEscapeLayer` priority `200`, 1s live timer, expandable details), historical turn summary chip, and `Delegated [Type] Role` + `toolSummary` rows in `ActivityTimeline`.
8. **`[Phase 10.8]` Frontend: Antigravity Retry & Revert Icon Controls & Composer Restoration**
   - Files: `src/web/icons.tsx`, `src/web/chatClient.ts`, `src/web/MessageTurnItem.tsx`, `src/web/ChatWorkspace.tsx`, `src/web/__tests__/MessageRetryRevert.test.tsx`, `src/web/__tests__/ChatImageAttachments.test.tsx`.
   - Scope: `RotateCcwIcon`/`Undo2Icon`, soft (`⚠`) + hard error detection, Retry & Revert triggers on user bubbles / assistant footer / Turn Error banner, 2-click confirmation when reverting earlier turns, composer text + ready-image restoration without re-upload, and reload hydration.
9. **`[Phase 10.9]` End-to-End Verification, Bundle Budget Audit & Spec Status Update**
   - Gate: `pnpm typecheck && pnpm lint && pnpm test && pnpm build` + verify `dist/web/assets/index-*.js < 120 kB` (lazy-load `NotificationCenter`, `ProviderQuotaPanel`, `BackgroundTasksBar` popover details as needed).

---

## 9. Open Decisions for User Review

| # | Decision | Recommended Option | Alternative |
| :--- | :--- | :--- | :--- |
| **1** | **Revert scope on earlier vs. latest turns** | **1-click immediate revert** on the latest user turn; **inline 2-click confirmation** when reverting an earlier turn that discards `N` subsequent messages (Git edits remain untouched in Source Control). | Restrict Revert exclusively to the latest user turn only. |
| **2** | **Retry button on normal (non-errored) latest assistant turns** | Prominent **icon + `Retry`** on errored/cancelled/`⚠` turns + subtle **icon-only Retry** on the latest normal assistant turn. | Show Retry **only** on errored, cancelled, or `⚠` turns. |
| **3** | **Subagent completion fidelity on `agy acp` v1.5.17** | Confirmed empirically: `agy acp` v1.5.17 streams launch metadata (`Role`, `TypeName`, `Prompt`) but not intermediate child steps/finish events until turn settlement; keep launched subagents active until turn settlement **and** support native `subagent_update` frames automatically when `agy` adds them. | Wait to show subagents until upstream `agy acp` emits native `subagent_update` events. |
| **4** | **iPadOS / Safari Canvas non-WebP fallback & HEIC/AVIF/GIF handling** | On Safari (where `canvas.toBlob("image/webp")` silently returns PNG), pass native `<= 4 MB` PNG/JPEG/WebP straight to server `sharp` (`libwebp`) without lossy JPEG re-encoding, and transcode `> 4 MB` or `HEIC/HEIF/AVIF/GIF` via Canvas JPEG/server WebP while trusting verified binary magic bytes over mismatched browser extensions. | Always re-encode all `> 512 KB` Safari images to JPEG on the client even when `< 4 MB`. |
| **5** | **Notification Center scope & Browser Notifications** | Persist notifications across sessions in SQLite `v10`, show Bell badge + Notification Center popover + bottom-right toasts across sessions with hover/tap `Approve` / `Always Approve` (Tier 1) / `Deny`, and provide an opt-in **Browser Alerts** toggle (`Notification` API) when backgrounded. | In-app Notification Center & toasts only (no Web `Notification` API toggle). |
| **6** | **Provider Quota polling & display placement** | Probe `agy -p /usage --output-format json` via an ephemeral read-only container cached for **60s** (with manual Refresh + turn-end invalidation), render **5h & Weekly** pool cards at the top of `ProviderInspector` **Usage** (even without an active session) + compact **Overview** strip + clickable header context pill. | Fetch quota strictly on manual button press inside Usage tab only (no TTL cache or Overview strip). |

---

## 10. Verification & Non-Regression Plan

- **Full Verification Gate per Ticket:**
  ```bash
  source ~/.nvm/nvm.sh && nvm use 20 && pnpm typecheck && pnpm lint && pnpm test && pnpm build
  ```
- **Bundle Budget:** Keep `dist/web/assets/index-*.js` strictly `< 120 kB` (lazy-load `NotificationCenter`, `ProviderInspector`/`ProviderQuotaPanel`, and `BackgroundTasksBar` popover details as needed).
- **Storage, Protocol & Security Invariants:**
  - **Safari / Multi-Format Image Regression:**
    - Unit test mocking `canvas.toBlob` returning an `"image/png"` `Blob` when requested `"image/webp"` verifies `optimizeImageForUpload()` **never** emits a `.webp` filename with PNG bytes, and passes `<= 4 MB` PNGs through cleanly.
    - `session-attachments.test.ts` verifies `HEIC/HEIF`/`AVIF`/`GIF` magic-byte detection + transcoding to WebP, graceful `415` on undecodable HEIC streams, and continued `415` rejection on spoofed text/HTML/PDF files claiming `.png`.
  - **Cross-Session Notification Invariants:**
    - Pending `approval_required` items in Session A appear in `/api/notifications`, survive reload, resolve cleanly via `POST /api/sessions/:id/approvals/:approvalId` from the Notification Center hover/tap dropdown while viewing Session B, enforce Tier 2 explicit-approval guard (disabling `Always Approve` on Tier 2), and sync immediately via SSE.
  - **Multi-Provider Quota Invariants:**
    - `parseAgyUsageCommandJson()` accurately maps both `Gemini Models` and `Claude and GPT models` (`5h` and `weekly` `remainingFraction`, `resetAt`, model list), `ProviderControl.getQuota()` enforces 60s TTL caching + concurrent request deduplication + clean `"unsupported"` fallback for providers with `supportsQuota: false`.
  - **Zero-Duplicate Attachment & Migration Invariants:**
    - Retrying a turn with `N` attached images writes **0** new files under `<sessionAttachmentsRoot>/<sessionId>/`, creates **0** duplicate `message_attachments` rows, and leaves **1** user message bubble in SQLite.
    - Reverting a turn with `N` attached images preserves the existing disk files, sets `message_id = NULL` prior to deleting the message row, restores `N` ready thumbnails in the composer, and resending binds the exact same `attachmentId`s with **0** `POST /attachments` uploads.
    - All existing accessible labels (`Copy response`, `Dismiss turn error`, `Send`, `Inspect image ...`) and `session-store` schema v7/v8/v9 → v10 lossless migrations pass without regression.
