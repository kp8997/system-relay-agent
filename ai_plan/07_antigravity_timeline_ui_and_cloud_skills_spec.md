# Phase 5 Spec: Antigravity-Style Agent Timeline UI & Cloud Server Skills Management

- **Target Modules:** `src/shared/chat.ts`, `src/server/db.ts`, `src/server/skills.ts`, `src/server/skillsManager.ts`, `src/server/sandboxLauncher.ts`, `src/server/sessionPool.ts`, `src/server/config.ts`, `src/server/app.ts`, `src/web/ChatWorkspace.tsx`, `src/web/ActivityTimeline.tsx`, `src/web/InteractiveCards.tsx`, `src/web/useAutoFollowScroll.ts`, `src/web/ProviderInspector.tsx`, `src/web/chatClient.ts`, `deploy/*`, `docker/*`, `scripts/install-skills.sh`
- **Status:** Approved Decisions — Ready for Implementation

---

## 1. Problem Statement & Observed Production Issues

### Track 1: Agent Timeline Ordering, Auto-Follow Scroll & IDE Aesthetics

Direct observation of the live deployed PWA in `src/web/` revealed three structural UX failures:

1. **Inverted turn layout after completion (`ChatWorkspace.tsx`)**:
   - `ChatWorkspace.tsx` keeps `thoughtText`, `toolCalls`, and `resolvedReceipts` as global session-level state rendered *below* the `messages` array.
   - During a turn, tool calls and reasoning appear below the user prompt; however, once `turn_done` arrives, the completed assistant response (`event.payload.message`) is appended to `messages` *above* the global `thoughtText`, `toolCalls`, and `resolvedReceipts`.
   - On multi-step turns (15+ file reads/commands, 6 approvals), the final answer jumps above a tall wall of tool pills and repeated `Approved · run_command` badges, burying the answer and forcing the user to scroll up past execution logs.
   - Worse, reloading the session drops historical per-turn tool/reasoning/approval activity completely.

2. **Unreliable auto-follow scroll during live streaming (`ChatWorkspace.tsx`)**:
   - The current scroll `useEffect` watches `[messages.length, streamingText, thoughtText, pendingApprovals.length, pendingQuestions.length]` and omits `toolCalls.length` and `resolvedReceipts.length`.
   - Programmatic `scrollTop = scrollHeight` updates fire `onScroll` asynchronously, and tall Markdown code blocks/tables or collapsible disclosures change container height without triggering a React dependency update, causing `isNearBottomRef` to falsely flip to `false`, dropping auto-follow and forcing manual scrolling.

3. **Non-IDE visual styling (`InteractiveCards.tsx`, `ChatWorkspace.tsx`)**:
   - Tool execution renders as giant multi-line `rounded-full` bright emerald pills (`bg-emerald-950/25`), duplicates file paths (`File AGENTS.md /workspace/repos/system-relay-agent/AGENTS.md`), stamps uppercase `COMPLETED` / `FAILED` box badges, and litters the bottom of turns with repeated `Approved · run_command` pills.
   - `PermissionCard` uses glowing amber/rose containers with neon-green buttons (`bg-emerald-500`) and `ChatWorkspace` uses bright `sky-500` primary buttons (`Send`, `New Session`), clashing with a restrained monochrome Antigravity-style Agent IDE control surface.

### Track 2: Cloud Server Skills Management (`mattpocock/skills` & Custom Skills)

Probing the deployed Oracle Cloud stack and `agy` v1.5.16 customization rules revealed three gaps blocking skill usage (such as installing `mattpocock/skills`):

1. **Host mount exists in bootstrap, but defaults to disabled**:
   - `deploy/bootstrap-host.sh` already creates `${WORKSPACE_ROOT}/skills` (`/srv/agent-workspace/skills`), and `deploy/docker-compose.prod.yml` already bind-mounts `${WORKSPACE_HOST_ROOT}` into `relay`.
   - However, `SANDBOX_SKILLS_ROOT` defaults to `""` in both `deploy/docker-compose.prod.yml` (`line 110`) and `deploy/.env.production.example` (`line 35`).
2. **Startup-frozen existence check (`src/server/sandboxLauncher.ts:381-382`)**:
   - `createDockerAcpRuntime()` evaluates `options.skillsRoot && fs.existsSync(options.skillsRoot)` once at server startup. Adding skills or creating the directory after `relay` starts has zero effect until the container restarts.
3. **No host-brokered installation or sync mechanism**:
   - `system-relay-sandbox` runs `--read-only` with outbound proxy restricted to Google Gemini/OAuth domains, and `agy-customizations` discovers global skills from `~/.gemini/config/skills/<name>/SKILL.md` (`AGY_SKILLS_CONTAINER_DIR = /home/relay-agent/.gemini/config/skills`).
   - There is no PWA UI, Relay API, or CLI helper to clone/sync a GitHub skill repository (such as `mattpocock/skills`), toggle individual skills, or recycle/fingerprint warm sandbox containers so `agy acp` picks them up cleanly.

---

## 2. Track 1 Spec: Antigravity-Style Turn Timeline & Auto-Follow Scroll

### 2.1 Strict Per-Turn Vertical Order & Sticky Decision Dock

Every assistant turn—whether streaming live, paused on a permission/question card, completed, or hydrated from SQLite after a reload—MUST render in this exact top-to-bottom order:

```mermaid
flowchart TD
  U["1. User Prompt (Right-aligned message bubble)"] --> A["2. Task / File / Command Activity Rail (Rolling 4-step live window; auto-collapses on turn_done)"]
  A --> R["3. Reasoning Disclosure (Collapsed 1-line Thinking toggle by default)"]
  R --> O["4. Streaming / Final Answer (MarkdownContent + Copy & token footer — ALWAYS at bottom)"]
  O -.-> D["Sticky Decision Dock above Composer (Active PermissionCard / QuestionCard, max-h-45dvh)"]
```

- **During active turn**:
  - `User Prompt` → live `ActivityTimeline` showing a **rolling window of the latest 4 steps** (with a `"Show all N steps"` expand toggle) → collapsed `ThoughtBlock` (`"Thinking…"` 1-line disclosure unless tapped) → streaming `MarkdownContent` at the very bottom of the scroll region.
  - Any active `PermissionCard` / `QuestionCard` **docks sticky directly above the composer** (`max-h-[45dvh] overflow-y-auto`) in the mobile thumb zone so blocking decisions are immediately actionable without scrolling past logs.
- **On `turn_done`**:
  - In-flight activity (`toolCalls`, `thoughtText`, `receipts`) is frozen onto `event.payload.message.id` inside `turnActivitiesByMessageId`, and live in-flight activity state is cleared.
  - `ActivityTimeline` **auto-collapses** to a compact 1-line summary (e.g., `14 steps · 8 files read, 5 commands`) directly above `ThoughtBlock` and the final answer.
  - Resolved approvals fold quietly **inside the `ActivityTimeline` rail** (zero floating `Approved · run_command` pill stacks).

### 2.2 Turn-Scoped Data Model & Zero-Migration Persistence

Extend `src/shared/chat.ts` without any SQLite schema migration:

```ts
export interface TurnToolCallRecord {
  callId: string;
  title: string;
  status: string;
  detail?: string;
}

export interface TurnApprovalReceipt {
  id: string;
  kind: "approval" | "question";
  label: string;
  decision?: ApprovalDecision;
}

export interface TurnActivityRecord {
  toolCalls: TurnToolCallRecord[];
  thoughtText: string;
  receipts: TurnApprovalReceipt[];
}
```

Update `GetSessionResponse` (`src/shared/chat.ts`):
- `turnActivities?: Record<string, TurnActivityRecord>;` (keyed by assistant `message.id`)
- `activeTurnActivity?: TurnActivityRecord | null;` (events after the last `turn_done`, when a turn is in progress or paused)

**Server reconstruction (`src/server/db.ts` `getSession`)**:
- Read ordered `events` for `sessionId` and fold `user_message`, `thought_delta`, `tool_call` (upserted by `callId`), `approval_resolved`, `question_answered`, `turn_done`, `turn_error`, and `turn_cancelled` into per-turn buckets.
- On `turn_done`, bind the accumulated bucket to `event.payload.message.id` in `turnActivities`.
- Any trailing non-empty activity after the last `turn_done` is returned as `activeTurnActivity` so mobile refreshes mid-turn restore the exact step rail, thoughts, and folded receipts above the streaming output.

### 2.3 Rock-Solid Auto-Follow Scroll (`src/web/useAutoFollowScroll.ts`)

Extract a dedicated scroll hook `useAutoFollowScroll`:
- **Refs & state**: `scrollContainerRef`, `contentRef`, `isFollowingRef` (default `true`), `isProgrammaticScrollRef`, and `showJumpToLatest` boolean state.
- **`ResizeObserver` + `requestAnimationFrame`**: Observe `contentRef`. Whenever content height changes (new streaming tokens, new tool step, expanded thought, docked card resize, table/code block layout) and `isFollowingRef.current === true`, set `isProgrammaticScrollRef.current = true`, update `el.scrollTop = el.scrollHeight` in `requestAnimationFrame`, and clear the programmatic flag in the next frame.
- **User-intent unpinning**: Inside `onScroll`, ignore events while `isProgrammaticScrollRef.current` is true. Compute `distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight`.
  - Unpin (`isFollowingRef.current = false`, `setShowJumpToLatest(true)`) only when `distanceFromBottom > 48`.
  - Re-pin (`isFollowingRef.current = true`, `setShowJumpToLatest(false)`) automatically when `distanceFromBottom <= 32`, on `jumpToLatest()`, on session change, or when the user submits a new prompt.
- **Floating Jump Pill**: Render a compact `"↓ Latest"` floating pill anchored above the composer/decision dock whenever `showJumpToLatest` is true.

### 2.4 Antigravity Monochrome IDE Visual Redesign

1. **Activity Step Rail (`src/web/ActivityTimeline.tsx`)**:
   - **Single collapsible summary header per turn**:
     - While turn is active: displays a live rolling window of the **latest 4 steps** with a `"Show all N steps"` toggle (`Working · Ran 3 commands, 5 files read`).
     - When turn finishes (`turn_done`): auto-collapses to a quiet 1-line bar (`14 steps · 8 files read, 5 commands`, with muted rose count if any step failed) that expands on tap.
   - **Compact single-line rows (28–32px height)** inside a quiet vertical rail (`border-l border-zinc-800/80 pl-3`):
     - Monochrome 14px inline SVG category icon (`file` / `edit` / `terminal` / `search` / `tool`)—no `rounded-full` multi-line bubbles, no neon emerald pill borders, no uppercase `COMPLETED` / `FAILED` box badges.
     - Smart parser extracts clean verb + concise target (strips `/workspace/repos/<repo>/` prefixes and eliminates duplicate `"File AGENTS.md /workspace/.../AGENTS.md"` repetition).
     - Subtle right-aligned status glyph (small check icon, subtle spinner dot while pending, or muted rose `×` on failure).
     - Clicking any row toggles an inline recessed detail block (`bg-[#111113] border border-zinc-800/90`) showing the full shell command or full path.
     - Resolved approvals/clarifications fold quietly inside the `ActivityTimeline` rail (inline step status / compact rail rows—zero floating `Approved · run_command` pill stack below the answer).

2. **Reasoning Disclosure (`ThoughtBlock` in `src/web/InteractiveCards.tsx`)**:
   - Positioned directly between `ActivityTimeline` and the assistant output.
   - **Collapsed by default** to a quiet 1-line borderless/hairline toggle (`ChevronRight` + `Thinking…` while streaming, `Reasoning` once settled; remains collapsed unless tapped).
   - Expanded thoughts render in a quiet left-bordered block (`border-l border-zinc-800 pl-3 text-xs text-zinc-400 leading-relaxed`) rather than a heavy bordered card.

3. **Full Antigravity Monochrome Restraint (`PermissionCard`, `QuestionCard`, `ChatWorkspace.tsx`)**:
   - **Surfaces**: Calm Agent IDE surfaces (`#141416` canvas, `bg-[#1a1a1f]` elevated cards, `1px` `border-zinc-800` hairlines, recessed `#111113` code/command/diff previews)—no glowing amber/rose full-bleed tinted containers.
   - **Primary buttons**: Crisp monochrome `bg-zinc-100 text-zinc-950 hover:bg-white` across `Approve`, `Send`, and `New Session`.
   - **Secondary & destructive buttons**: Quiet dark bordered `border-zinc-700 bg-zinc-900 text-zinc-200 hover:border-zinc-600` (`Approve for Session`, secondary actions) and subtle muted `border-rose-500/35 bg-rose-500/10 text-rose-300 hover:bg-rose-500/20` (`Deny`, separated cleanly on the right for Tier 2).
   - **Semantic color**: Reserved strictly for small status dots (`Tier 1 Approval` amber dot vs. `Tier 2 Approval` rose dot), git diff add/del lines, and error/warning indicators. Preserves `min-h-11` mobile targets and all accessible button/badge labels (`Approve`, `Approve for Session`, `Deny`, `Submit Answer`, `Tier 1 Approval`, `Tier 2 Approval`).

---

## 3. Track 2 Spec: Cloud Server Skills Management (`mattpocock/skills` & Per-Provider Targeting)

### 3.1 Host-Brokered Architecture & Runtime Fixes

```mermaid
flowchart LR
  PWA["iPad / iPhone PWA (ProviderInspector -> Skills)"] -->|"REST API (Git URL or owner/repo)"| Relay["Relay Container (:rw /srv/agent-workspace/skills)"]
  Relay -->|"execFile('git', ['clone', '--depth', '1']) + PAT fallback"| GH["GitHub (e.g. mattpocock/skills)"]
  Relay -->|"Flat install + .relay-skills.json (providers: ['*'] or ['agy',...])"| HostDir["/srv/agent-workspace/skills (:rw on host)"]
  Relay -->|"Recycle idle pool + update skillsFingerprint"| Pool["WarmAcpSessionPool"]
  HostDir -->|"All-provider root OR .providers/<providerId> :ro mount"| Sandbox["Ephemeral Sandbox (adapter.skillsContainerDir:ro)"]
  Sandbox -->|"Global skill discovery + PWA / slash picker"| Agy["Active CLI (agy / future providers)"]
```

**Foundational fixes required so sandbox skill mounting works cleanly out of the box**:
1. **`deploy/docker-compose.prod.yml` & `deploy/.env.production.example`**:
   - Set `SANDBOX_SKILLS_ROOT: "${SANDBOX_SKILLS_ROOT:-${WORKSPACE_HOST_ROOT:-/srv/agent-workspace}/skills}"` in `deploy/docker-compose.prod.yml` (so even existing cloud `.env` files with empty `SANDBOX_SKILLS_ROOT=` auto-activate `/srv/agent-workspace/skills` on deploy without manual SSH edits), and update `deploy/.env.production.example` to match.
2. **`src/server/config.ts`**:
   - When `SANDBOX_SKILLS_ROOT` is unset, fall back to `./workspace/skills` if that directory exists locally, or leave unset otherwise; normalize trimmed non-empty paths.
3. **`src/server/sandboxLauncher.ts` & `src/server/sessionPool.ts`**:
   - Remove startup-only `fs.existsSync(options.skillsRoot)` freeze in `createDockerAcpRuntime()`. Resolve the effective host skills directory dynamically per sandbox launch using `provider.id`:
     - When all enabled skills apply to `"*"`, mount `${skillsRoot}` directly `:ro` into `launchSpec.skillsContainerDir`.
     - When any enabled skill is scoped to specific providers (e.g. `["agy"]` vs `["codex"]`), mount `${skillsRoot}/.providers/<providerId>` `:ro` into `launchSpec.skillsContainerDir` (materialized via same-filesystem hardlinks with copy fallback so Docker `:ro` bind mounts never fail on symlinks).
   - Include a per-provider `skillsFingerprint` (hash/mtime of active skills for that provider + `.relay-skills.json`) in the `WarmAcpSessionPool` launch fingerprint alongside calling `invalidateByProvider` (which safely recycles idle containers while skipping `busy` turns), so any currently running session automatically spawns with updated skills on its next turn without interrupting the active turn.
4. **`docker/sandbox.Dockerfile` & `deploy/bootstrap-host.sh`**:
   - Pre-create `/home/relay-agent/.gemini/config/skills` with `1001:1001` ownership in both the sandbox image and the `system-relay-gemini-oauth` volume initialization so Docker's `:ro` bind mount onto `/home/relay-agent/.gemini/config/skills` never creates root-owned parent directories inside the OAuth volume.

### 3.2 `src/server/skillsManager.ts` & Extended `src/server/skills.ts`

1. **Manifest, Flat Store & Per-Provider Views (`${skillsRoot}/.relay-skills.json`)**:
   - Tracks installed skills: `{ skills: Record<string, InstalledSkillMeta> }` where `InstalledSkillMeta` holds `name`, `sourceType` (`"github"`), `sourceRepo` (e.g. `"mattpocock/skills"`), `ref`, `commitSha`, `installedAt`, `updatedAt`, `enabled`, and `providers: string[]` (default `["*"]` = applied to all providers, or explicit provider IDs such as `["agy"]`, `["codex"]`, `["claude-code"]`).
   - Active skills are stored flat at `${skillsRoot}/<skill-name>/SKILL.md` (not nested inside `<repo-name>/`) so CLI directory scanners discover them directly, while `.relay-skills.json` tracks `sourceRepo` so the UI groups and syncs by pack (e.g. `mattpocock/skills`, `pbakaus/impeccable`).
   - Disabled skills move cleanly to `${skillsRoot}/.disabled/<skill-name>/SKILL.md` — hidden from `discoverSkills()` (`entry.name.startsWith(".")`) and from every sandbox, while preserving files and metadata for 1-tap re-enabling.
   - Whenever skills are installed, synced, toggled, provider-scoped, or removed, `skillsManager.ts` updates `.relay-skills.json` and reconciles `${skillsRoot}/.providers/<providerId>/<skill-name>/` for registered providers using hardlinks (falling back to recursive copy if cross-device), keeping `:ro` container mounts self-contained with zero dangling symlinks.

2. **GitHub URL / Slug Parsing, Preview, Conflict Detection & Installation (`previewSkillsFromGitHub`, `installSkillsFromGitHub`, `syncSkillsFromSource`)**:
   - **Input & validation**:
     - Accepts **both** full GitHub HTTPS URLs (`https://github.com/mattpocock/skills`, `https://github.com/mattpocock/skills.git`, trailing slashes) **and** `owner/repo` slugs, normalizing strictly to `owner/repo` (`^[a-zA-Z0-9_.-]+/[a-zA-Z0-9_.-]+$`) on the server before invoking `execFile("git", ...)` directly (never invoking a shell/`sh` from Node).
     - `ref` (optional): strictly `^[a-zA-Z0-9._/-]{1,128}$`, rejecting `..` and leading `-`.
     - Skill directory names: strictly `^[a-z0-9][a-z0-9._-]{0,63}$`.
     - `providers` (optional on install, default `["*"]`): validated provider IDs or `"*"`.
   - **Supported repository layouts**:
     - Root-level `<skill-name>/SKILL.md` (the exact structure of `mattpocock/skills`).
     - Subdirectory `skills/<skill-name>/SKILL.md` (standard plugin/skills bundle layout).
   - **Conflict classification in preview**:
     - Each discovered skill reports `status: "new" | "update" | "conflict"` plus `existingSource?: string`:
       - `new`: not currently installed.
       - `update`: already installed from the same `sourceRepo`.
       - `conflict`: already installed from a different source/repo or unmanaged directory.
     - PWA pre-checks `new` and `update` items while leaving cross-source `conflict` items unchecked by default unless explicitly checked to overwrite.
   - **Safe shallow clone with automatic private PAT fallback**:
     - Attempt `execFile("git", ["clone", "--depth", "1", "--single-branch", ...(ref ? ["--branch", ref] : []), url, tmpDir])` unauthenticated first (`GIT_TERMINAL_PROMPT=0`).
     - If unauthenticated clone fails and host `GITHUB_PAT` is configured, retry automatically using ephemeral `http.extraHeader` (`Authorization: Basic ...`), strictly inside `relay` and redacted from all error strings/logs.
     - Inspect each candidate directory via `realpathSync`, rejecting symlink escapes, hidden entries, and size-quota violations (`MAX_SKILL_BYTES = 10 MiB`, `MAX_TOTAL_SKILLS_BYTES = 100 MiB`).
     - Copy selected skill directories atomically into `${skillsRoot}/<name>`, update `.relay-skills.json`, reconcile `.providers/` views, and trigger idle warm pool recycling + provider capability cache invalidation.

3. **Enable/Disable, Provider Scoping & Removal**:
   - `updateSkillSettings(name, { enabled?, providers? })`: moves directory between `${skillsRoot}/<name>` and `${skillsRoot}/.disabled/<name>` when `enabled` changes, updates `providers` in `.relay-skills.json`, reconciles `.providers/` views, and recycles idle warm containers.
   - `removeSkill(name)`: deletes from active, `.disabled`, and `.providers/*` directories, removes manifest entry, and recycles idle warm containers.

### 3.3 REST API Contracts (`src/server/app.ts`)

| Endpoint | Purpose | Response / Side Effect |
|---|---|---|
| `GET /api/skills` | List skills with provenance & optional `?providerId=<id>` filter | `{ skills: SkillRecord[], skillsRootConfigured: boolean }` (backward-compatible `name` & `description` preserved on `SkillSummary`, plus `enabled`, `providers`, `sourceRepo`, `commitSha`) |
| `POST /api/skills/preview-github` | Preview Git URL or `owner/repo` (`{ repo, ref? }`) before installing | `{ repo, ref, commitSha, availableSkills: SkillPreviewItem[] }` (includes `status: "new" \| "update" \| "conflict"`) |
| `POST /api/skills/install-github` | Install selected `skillNames[]` and target `providers[]` (default `["*"]`) from `{ repo, ref?, skillNames?, providers? }` | `{ installed: SkillRecord[], recycledCount: number }` |
| `POST /api/skills/sync` | Pull latest commit for `{ repo }` and refresh tracked skills | `{ updated: SkillRecord[], commitSha: string, recycledCount: number }` |
| `PATCH /api/skills/:name` | Update `{ enabled?: boolean, providers?: string[] }` | `{ skill: SkillRecord, recycledCount: number }` |
| `DELETE /api/skills/:name` | Remove an installed skill | `{ deleted: true, name, recycledCount: number }` |

*(Deferred from Phase 5 per `/grill-me`: in-app Custom `SKILL.md` editor and `POST /api/skills/custom`.)*

### 3.4 One-Time Setup → Automatic Session Availability, `/` Slash Picker & CLI Script

1. **One-Time Install → Automatic Availability in Every New Session**:
   - Once skills are installed and assigned (`"*"` or specific providers like `agy`), **no per-session skill setup is needed**: every new session (and resumed session on its next turn) automatically mounts its provider's active skills `:ro` into the sandbox.
   - `ChatWorkspace.tsx` fetches `GET /api/skills?providerId=<activeProviderId>` so the sidebar `Skills (N)` badge and the composer automatically reflect the skills active for the current session's provider.
2. **Antigravity IDE-Style `/` Slash Picker Integration (`ChatWorkspace.tsx`)**:
   - Merge active mounted skills (`GET /api/skills?providerId=...`) with runtime ACP `availableCommands` in the composer's **`/`** slash-command listbox (deduped by name, with subtle `skill` vs `command` tags and description text).
   - Typing `/` or tapping the `/` button on mobile/desktop immediately lets the user pick `/tdd`, `/code-review`, `/grill-me`, `/write-a-prd`, etc. in 1 tap—matching Antigravity IDE directly regardless of whether the underlying CLI emits skills in `available_commands_update`.
3. **PWA Skills Manager UI (`ProviderInspector.tsx` "Skills" tab + Sidebar shortcut)**:
   - Add a **Skills** tab to `ProviderInspector.tsx` (and turn the sidebar's `Skills (N)` header into a button that opens `ProviderInspector` directly to the `"skills"` tab):
     - **Install from GitHub**: Accepts either a full GitHub URL (`https://github.com/mattpocock/skills`) or `owner/repo` (`mattpocock/skills`) → choose target providers (`All Providers (*)` default, or specific providers like `agy`, `codex`) → `Preview` button lists discoverable skills with checkboxes (`new` and `update` pre-checked, cross-source `conflict` flagged and unchecked by default, plus `Select All` / `Clear`) → `Install Selected` (`min-h-11` mobile targets) → confirms install and warm sandbox recycle count.
     - **Installed Skills List**: Grouped by source pack (`mattpocock/skills @ <shortSha>` with a `Sync` button, plus unmanaged host skills), showing each skill's description, provider badges/selector (`All` or per-provider toggles), Enable/Disable toggle, and `Remove` (two-step inline confirmation).
4. **CLI Helper (`scripts/install-skills.sh`)**:
   - Portable bash script (`./scripts/install-skills.sh https://github.com/mattpocock/skills [skill1 skill2...]`) for optional headless server provisioning or SSH use, writing into `${WORKSPACE_HOST_ROOT:-/srv/agent-workspace}/skills` with `1001:1001` ownership and updating `.relay-skills.json`.

---

## 4. Phased Delivery & Verification Plan

### Phase 5A: Antigravity Timeline UI & Auto-Follow Scroll
1. Update `src/shared/chat.ts` (`TurnToolCallRecord`, `TurnApprovalReceipt`, `TurnActivityRecord`, `GetSessionResponse`).
2. Update `src/server/db.ts` (`getSession` event folding into `turnActivities` & `activeTurnActivity`).
3. Create `src/web/useAutoFollowScroll.ts` (`ResizeObserver` + `requestAnimationFrame` + user-intent threshold).
4. Create `src/web/ActivityTimeline.tsx` (rolling 4-step live window, auto-collapse on `turn_done`, monochrome SVG glyphs, smart path/command parsing, folded approval receipts).
5. Update `src/web/InteractiveCards.tsx` (collapsed-by-default `"Thinking…"` `ThoughtBlock`, full monochrome Agent IDE `PermissionCard` & `QuestionCard`).
6. Update `src/web/ChatWorkspace.tsx` (per-turn activity binding, strict DOM ordering, sticky decision dock above composer, monochrome `Send`/`New Session`, auto-follow + `"↓ Latest"` pill).
7. Add/update tests in `src/server/__tests__/session-store.test.ts` and `src/web/__tests__/PolishRegression.test.tsx` + run `App.test.tsx`.

### Phase 5B: Cloud Server Skills Manager, Per-Provider Mounts & `/` Slash Picker
1. Update `deploy/docker-compose.prod.yml`, `deploy/.env.production.example`, `deploy/bootstrap-host.sh`, `docker/sandbox.Dockerfile`, `src/server/config.ts`, `src/server/sandboxLauncher.ts`, `src/server/sessionPool.ts`.
2. Extend `src/server/skills.ts` and implement `src/server/skillsManager.ts` (Git URL + slug normalization via `execFile("git")`, flat `<skill>/SKILL.md` store, `.relay-skills.json` `providers` targeting, `.providers/<id>` hardlinked views).
3. Add `/api/skills*` routes in `src/server/app.ts` and client functions in `src/web/chatClient.ts`.
4. Add the **Skills** tab in `src/web/ProviderInspector.tsx`, sidebar shortcut, and merged `/` slash-picker integration in `src/web/ChatWorkspace.tsx`.
5. Add `scripts/install-skills.sh` (validated with `bash -n`).
6. Add comprehensive server + web tests (`src/server/__tests__/skills-manager.test.ts`, `src/web/__tests__/PolishRegression.test.tsx`, `src/web/__tests__/App.test.tsx`).

### Final Verification Gates
- `pnpm typecheck` (`tsc --noEmit`) and `tsc -p tsconfig.server.json --noEmit`
- `pnpm lint` (`eslint .`)
- `pnpm test` (`vitest run` on Node 20/22 — full server + web suite)
- `pnpm build`
- `bash -n scripts/install-skills.sh scripts/verify-docker-sandbox.sh deploy/bootstrap-host.sh deploy/deploy-compose.sh`

---

## 5. Locked Decisions Summary

| Area | Decision |
|---|---|
| Live streaming rail | Rolling window of latest 4 steps (`+ Show all N`), auto-collapses to 1-line summary on `turn_done` |
| Live reasoning block | Collapsed by default (`Thinking…` / `Reasoning` 1-line toggle), expanded on tap |
| Active decision cards | Sticky docked above composer (`max-h-[45dvh] overflow-y-auto`) in thumb zone |
| Resolved approvals | Folded quietly inside `ActivityTimeline` rail (no floating `Approved · run_command` pills) |
| Visual aesthetic | Full Antigravity monochrome (`#141416` / `#1a1a1f` / `#111113`, `bg-zinc-100 text-zinc-950` primary buttons, color only for status dots/diffs/warnings) |
| GitHub input & execution | Accept Git URL or `owner/repo`; normalize on server and clone via `execFile("git", ...)` (no `sh`) into flat `<skill>/SKILL.md` |
| GitHub skill preview | Pre-check `new` & same-repo `update`; flag cross-source `conflict` unchecked by default |
| Per-provider targeting | `.relay-skills.json` `providers: string[]` (`["*"]` default or explicit IDs); `.providers/<id>` `:ro` hardlinked view for scoped mounts |
| Private skill repos | Unauthenticated clone first, automatic host `GITHUB_PAT` fallback if private |
| Session & `/` picker UX | One-time install auto-applies to all future sessions; active skills merge into composer `/` picker with `skill` tags |
| Warm pool safety | Idle containers recycled immediately + per-provider `skillsFingerprint` ensures busy turns pick up new skills on next turn |
| Skills Manager UI | Dedicated **Skills** tab in `ProviderInspector` + sidebar shortcut; `scripts/install-skills.sh` included; Custom `SKILL.md` editor deferred |
| Deploy activation | `SANDBOX_SKILLS_ROOT` defaults to `${WORKSPACE_HOST_ROOT:-/srv/agent-workspace}/skills` in `docker-compose.prod.yml` |
