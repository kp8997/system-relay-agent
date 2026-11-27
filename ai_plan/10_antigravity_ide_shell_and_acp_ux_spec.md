# Phase 8 Spec: Antigravity IDE Shell, Left Activity Rail, Main Workspace View & Live ACP Working-Flow UX

- **Target Modules:** `src/shared/chat.ts`, `src/server/acpRuntime.ts`, `src/server/db.ts`, `src/server/sessionStore.ts`, `src/server/gitInspector.ts`, `src/server/app.ts`, `src/server/routes/chat.ts`, `src/web/icons.tsx`, `src/web/IconButton.tsx`, `src/web/App.tsx`, `src/web/ChatWorkspace.tsx`, `src/web/ActivityRail.tsx`, `src/web/WorkspaceScopePopover.tsx`, `src/web/NewSessionModal.tsx`, `src/web/PlanStepsCard.tsx`, `src/web/ActivityTimeline.tsx`, `src/web/InteractiveCards.tsx`, `src/web/ChangedFilesSummaryBar.tsx`, `src/web/WorkspaceEditorView.tsx`, `src/web/ExplorerPanel.tsx`, `src/web/DiffViewer.tsx`, `src/web/ArtifactsDrawer.tsx`, `src/web/DocumentLibrary.tsx`, `src/web/ProviderInspector.tsx`, `src/web/DrawerSheet.tsx`
- **Status:** Approved — Ready for Implementation (Batch Decisions Finalized)

---

## 1. Executive Summary & Goals

Phase 6 added `ExplorerPanel`, `ArtifactsDrawer`, host-brokered repo sync, and the jailed terminal; Phase 7 organized installed skills into collapsible source packs. Using System Relay Agent side-by-side with the Antigravity IDE highlights **seven cohesive UX & protocol upgrades**:

1. **ACP Live Working-Flow Checklist & Antigravity Activity Formatting:**
   - Render Antigravity's live checklist box (`✓ Commit push and close #37`, `⋮ Implement #39...`, `○ ...`), collapsed turn duration (`Worked for 1m`), and scannable file/command rows (`Edited [TS] db.ts +4 -2`, `Analyzed [TS] chat.ts #L150-220`, `Ran verification suite >`).
   - Verified in `src/server/acpRuntime.ts`: `extractSessionUpdate()` currently **drops** ACP `sessionUpdate: "plan"` notifications and omits `kind`, line ranges (`locations`), and `diff` line counts (`oldText`/`newText`) from `tool_call` records.
2. **Permission Prompt & Edited-File Completion Bar:**
   - Upgrade `PermissionCard` (`Decline` / `Always Allow` / `Allow`) to match Antigravity's compact docked action bar.
   - Add a docked post-edit completion summary bar above the composer (`N File(s) With Changes ^ | +2 -2 session-store.test.ts | Reject all | Accept all`) for immediate diff inspection, per-file/all revert, or staging (`Accept all` stages via `git add`).
3. **Unify Git Inspector (`DiffViewer`) & Explorer (`ExplorerPanel`) into Main Workspace Canvas:**
   - No hidden 4th right-side panel. Instead, the **Left Activity Rail** holds **`Files`** and **`Source Control`**, and opening either tab (or clicking any `file://` / timeline file link) switches the **Main Content Area (`flex-1`)** to the **Workspace Editor/Diff + Bottom Terminal View** (`WorkspaceEditorView`). Switching back to Chat is one click on **`Sessions`** in the Left Activity Rail (or **`← Back to Chat`** in the editor header bar).
4. **Clear Working Scope in Header (`WorkspaceScopePopover`):**
   - Replace the single `<select>` repo dropdown and in-thread `<ResourceChips>` strip with one clear header pill showing the primary repo (or `Read-Only`) **plus** all attached `repos/`, `context/`, and `uploaded_documents/` paths, with 1-click add/remove controls.
5. **Minimalist `+` New Conversation Modal (`NewSessionModal`):**
   - Remove the permanent `NEW CONVERSATION` form box from the sidebar so `Sessions` gets full height; move session creation behind a header **`+`** icon button.
6. **Left Activity Rail + Ultra-Clean Single-Row Header:**
   - Host `Sessions`, `Files`, `Source Control`, `Skills` (migrated out of `ProviderInspector` & sidebar), `Documents` (migrated out of header), and `Provider` (migrated out of header, pinned at rail bottom) inside a slim vertical **Left Activity Rail**.
   - Streamline the chat header to ONLY: `[Sidebar Toggle Icon]`, `Session Title`, `[Workspace Scope Pill ▾]`, compact `[Context Meter]`, `[+ New Conversation Icon]`, and `[Artifacts Icon + Count]`.
7. **Crisp Accessible SVG Icon System:**
   - Replace verbose text buttons (`Hide Sidebar` / `Show Sidebar`, `Refresh`, `Sync`, `Refresh Status`, and right-drawer `Close`) with consistent 16×16 SVG icon buttons preserving exact `aria-label` attributes.

---

## 2. Target Layout Architecture (Mermaid)

```mermaid
flowchart LR
  subgraph Shell["App Shell"]
    direction LR
    Rail["Activity Rail (44px)\n• Sessions (Chat + list)\n• Files (Workspace tree)\n• Source Control (Git + Commit/PR)\n• Skills (Packs + Manage)\n• Documents (Library)\n• Provider (bottom)"]
    Side["Sidebar Pane (280px collapsible)\nRenders active Rail sidebar:\nSessions list / File tree /\nChanged files + Commit/PR /\nSkill packs / Docs / Provider"]
    subgraph Main["Main Content Area (flex-1) — Switches View Cleanly"]
      direction TB
      Header["Streamlined Header (44px)\n[Sidebar Icon] · Title · [Workspace Scope Pill ▾] ··· [Tokens] [+] [Artifacts]"]
      View["Mode A — Chat View (Sessions active)\n• PlanStepsCard + Antigravity ActivityTimeline\n• Message Markdown + file:// links\n• ChangedFilesSummaryBar + PermissionCard + Composer\n\nMode B — Workspace Editor/Diff View (Files / Source Control / link click)\n• [← Back to Chat] + Multi-file Tabs + [Diff | Code] + [Edit]\n• CodeMirror 6 Viewer/Editor OR Unified/Split Git Diff\n• Bottom Docked Jailed RepoTerminal"]
      Header --> View
    end
    Rail --> Side --> Main
  end
```

---

## 3. Finalized Design Decisions

### 3.1 ACP Working-Flow Checklist & Activity Metadata (`src/server/acpRuntime.ts`, `src/shared/chat.ts`, `src/server/db.ts`)

In ACP (`session/update`), compliant agents stream `sessionUpdate: "plan"` (`entries: Array<{ content, priority?, status: "pending" | "in_progress" | "completed" }>`) and `tool_call` / `tool_call_update` (`kind`, `locations`, `rawInput`, and `diff` `oldText`/`newText`). Today `extractSessionUpdate()` drops `plan` updates and discards `kind`, line numbers, and diff counts.

1. **Shared types (`src/shared/chat.ts`):**
   - Add `PlanStepStatus` (`"pending" | "in_progress" | "completed"`), `PlanStepEntry`, `ToolCallKind` (`"read" | "edit" | "execute" | "search" | "think" | "other"`), and extend `TurnToolCallRecord` with optional `kind?`, `path?`, `lineStart?`, `lineEnd?`, `linesAdded?`, `linesRemoved?`.
   - Add `"plan_update"` (`{ entries: PlanStepEntry[]; focus?: string }`) to `SessionEventType` & `SessionEventPayloadMap`, plus optional `planSteps?`, `focusText?`, and `durationMs?` on `TurnActivityRecord`.
2. **ACP runtime parsing (`src/server/acpRuntime.ts`):**
   - Parse `sessionUpdate === "plan"` (plus a resilient fallback for step/focus tool calls such as `update_steps` / `TodoWrite` / `update_focus`) and compute `linesAdded`/`linesRemoved` from `diff` blocks up to 512 KiB.
3. **SQLite schema v8 (`src/server/db.ts` & `src/server/sessionStore.ts`):**
   - Bump `LATEST_SCHEMA_VERSION` from `"7"` to `"8"`, add `'plan_update'` to `EVENTS_TABLE_SQL`'s `CHECK` constraint with lossless table-rebuild migration, and reconstruct `planSteps` / `focusText` inside `getTurnActivities()`.
   - Update schema version assertions in `src/server/__tests__/session-store.test.ts`.
4. **UI (`PlanStepsCard.tsx` + upgraded `ActivityTimeline.tsx`):**
   - Antigravity bordered checklist box (`✓` / animated `⋮` / `○`) + `Worked for <duration> >` + `Explored files, ran commands` + clickable `Edited [TS] db.ts +4 -2`, `Analyzed [TS] chat.ts #L150-220`, and expandable `Ran <cmd> >`.

### 3.2 Unified Files + Source Control Architecture (Finalized User Decision)

- **Left Activity Rail:** Hosts **`Files`** (lazy repo + attached `context/` and `uploaded_documents/` tree) and **`Source Control`** (branch, `↑ahead ↓behind`, Sync icon, dirty file list `+N -M`, Commit message, Push, Open PR, per-file Revert).
- **Main Area Mode Switch (No Hidden Right Panel):**
  - Default active mode shows **Chat** (conversation feed, live checklist/timeline, `ChangedFilesSummaryBar`, composer).
  - Selecting **`Files`** or **`Source Control`**, clicking a `file://` link in chat, clicking `Edited`/`Analyzed` in the activity timeline, or clicking a row in `ChangedFilesSummaryBar` switches the main content area into **`WorkspaceEditorView`** showing multi-file tabs (`Diff | Code` segmented toggle on modified repo files + `Edit` toggle + bottom docked jailed `RepoTerminal`).
  - Clicking **`Sessions`** in the Left Activity Rail—or clicking **`← Back to Chat`** in `WorkspaceEditorView`'s top bar—immediately returns the main area to Chat.
  - On mobile (`<1024px`), opening the sidebar drawer shows the Activity Rail + active sidebar pane; tapping a file closes the drawer and opens `WorkspaceEditorView` cleanly in the main viewport, with a prominent **`← Chat`** button.

### 3.3 Antigravity Approval Bar & `ChangedFilesSummaryBar` (`Accept all` = Option 1 Approved)

- **`PermissionCard` (`src/web/InteractiveCards.tsx`):** Compact docked card above composer with risk dot, monochrome tool tag, collapsible command/diff preview, and right-aligned `Decline` / `Always Allow` / `Allow` actions.
- **`ChangedFilesSummaryBar.tsx`:** Docked directly above composer (`N File(s) With Changes ^ | +2 -2 file | Reject all | Accept all`).
  - `GET /api/repos/:name/status` returns `linesAdded` / `linesRemoved` per `GitFileEntry` via `git diff --numstat HEAD`.
  - **`Reject all`:** Inline 2-click confirmation before running host-brokered `POST /api/repos/:name/git/revert-all` (turn-idle required).
  - **`Accept all` (Option 1 — Approved):** Calls host-brokered `POST /api/repos/:name/git/stage` (`git add -- <paths>`) and dismisses the review banner; staged files stay visible under **Source Control** ready for Commit/Push, and new unstaged edits reopen the bar.

### 3.4 Header `WorkspaceScopePopover`, `+` `NewSessionModal`, Left Rail Migration & Icons

- **Streamlined Header (single row):** `[Sidebar Icon]` · `Session Title` · `[Workspace Scope Pill ▾]` ··· `[Context Meter]` · `[+]` · `[Artifacts (N)]`.
- **`WorkspaceScopePopover`:** Manages primary writable repo (`read-only` or `<repo>`) + Sync icon + all attached `repos/` / `context/` / `uploaded_documents/` paths + inline `ResourcePicker`.
- **`NewSessionModal`:** Triggered from header `+` button; removes permanent `NEW CONVERSATION` form from sidebar.
- **Migrated Rail Tabs:** `Sessions`, `Files`, `Source Control`, `Skills` (removed from `ProviderInspector`), `Documents`, and `Provider` (bottom-pinned).
- **`src/web/icons.tsx` + `src/web/IconButton.tsx`:** Accessible inline SVG icon system converting `Hide/Show Sidebar`, `Refresh`, `Sync`, `Refresh Status`, `+`, and all drawer `Close` buttons to crisp icon controls while preserving semantic `aria-label`s.

---

## 4. Phased Implementation Plan (`Phase 8.1` – `Phase 8.6`)

1. **`[Phase 8.1]` Accessible SVG icon system and icon button streamlining** (`icons.tsx`, `IconButton.tsx`, `App.tsx`, `ChatWorkspace.tsx`, drawers)
2. **`[Phase 8.2]` Streamlined header, `WorkspaceScopePopover`, and `+` `NewSessionModal`** (`WorkspaceScopePopover.tsx`, `NewSessionModal.tsx`, `ChatWorkspace.tsx`) — *Blocked by 8.1*
3. **`[Phase 8.3]` Left Activity Rail and migrated `Sessions`, `Skills`, `Documents`, and `Provider` sidebar tabs** (`ActivityRail.tsx`, `ChatWorkspace.tsx`, `ProviderInspector.tsx`, `DocumentLibrary.tsx`) — *Blocked by 8.2*
4. **`[Phase 8.4]` Unified main-area `WorkspaceEditorView` (`Diff | Code` + bottom `Terminal`) driven by `Files` & `Source Control` rail tabs** — *Blocked by 8.3*
5. **`[Phase 8.5]` ACP `plan_update` + enriched `tool_call` metadata (SQLite v8) + `PlanStepsCard` & Antigravity `ActivityTimeline`** — *Blocked by 8.4*
6. **`[Phase 8.6]` Antigravity `PermissionCard` redesign & docked `ChangedFilesSummaryBar` with `stage` / `revert-all`** — *Blocked by 8.4*

---

## 5. Verification & Security Guardrails

- Lazy-load heavy views (`NewSessionModal`, `WorkspaceEditorView`, `CodeMirrorViewer`, `RepoTerminal`, `DocumentLibrary`, `ProviderInspector`) so main `index` JS remains lean (~100 kB).
- Preserve single-repo sandbox mounts, zero credentials inside sandboxes, host-brokered Git operations, `.git`/`.env` write blocks, and turn-idle + confirmation guards on destructive actions.
- Run `pnpm typecheck && pnpm lint && pnpm test && pnpm build` under Node 20 after every ticket before commit & push.
