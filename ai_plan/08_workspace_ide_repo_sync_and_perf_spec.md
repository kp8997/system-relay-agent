# Phase 6 Spec: Workspace IDE (`Explorer` + Jailed Terminal), Safe Repo Sync, Mermaid + Artifacts & Performance Foundation

- **Target Modules:** `vite.config.ts`, `src/shared/chat.ts`, `src/server/db.ts`, `src/server/gitInspector.ts`, `src/server/githubBroker.ts`, `src/server/sandboxLauncher.ts`, `src/server/repoExplorer.ts`, `src/server/repoTerminal.ts`, `src/server/artifacts.ts`, `src/server/app.ts`, `src/web/ChatWorkspace.tsx`, `src/web/MarkdownContent.tsx`, `src/web/ExplorerPanel.tsx`, `src/web/RepoTerminal.tsx`, `src/web/ArtifactsDrawer.tsx`, `src/web/MermaidBlock.tsx`, `src/web/chatClient.ts`, `deploy/*`
- **Status:** Approved Decisions — Ready for Phase 6A Implementation

---

## 1. Problem Statement & Goals

Following Phase 5 (Antigravity Timeline UI & Cloud Skills Manager), using System Relay Agent on real engineering repositories surfaced five interconnected gaps:

1. **Repository freshness (`git fetch` / `git pull`)**: Target repositories on the Relay host stay at whatever commit was checked out when the server last pulled. Sandboxes run behind `relay-proxy` with GitHub egress disabled by default, so agents can read stale files and have conversations against outdated branches unless the host syncs safely.
2. **Mermaid diagrams & conversation artifacts**: Assistant responses emit ` ```mermaid ` flowcharts/sequence diagrams (and inline LaTeX such as `$\to$`), but `MarkdownContent.tsx` currently displays raw Mermaid code in a plain `<CodeBlock>`. There is also no dedicated **Artifacts** history linked to conversations for revisiting generated plans, specs, and diagrams.
3. **Clickable file links & VS Code/Antigravity-style `Explorer` panel**: Responses mention workspace paths (e.g., `src/web/chatClient.ts:50`, `[chatClient.ts](file:///workspace/repos/...#L50)`, or `/workspace/context/...`), which `MarkdownContent.tsx` currently strips to unclickable `<span>` text. Clicking a file link should jump straight into an **Explorer** panel next to **Provider** with a directory tree, tabbed file viewer/editor (read-only for context/attached resources), and line highlighting.
4. **Strict single-repo terminal**: Users want a quick shell inside the active repository inside `Explorer` without SSHing into the server—while strictly guaranteeing the shell cannot `cd ../`, read sibling repositories, access host `.env` files, or read tokens/Docker sockets.
5. **Bundle size, streaming responsiveness & server resource budget**: `ChatWorkspace.tsx` (~89 KB) eagerly imports all drawers (`DiffViewer`, `DocumentLibrary`, `ProviderInspector`, `ResourcePicker`) and `vite.config.ts` emits a single bundle. Adding Mermaid, a code viewer, and `xterm.js` without strict code-splitting, streaming memoization, and server payload/container caps would bloat mobile load times and strain the 512 MiB `relay` container.

```mermaid
flowchart LR
  PWA["Mobile / Desktop PWA"] -->|"Lazy Chunks (Code-Split Drawers, Mermaid, CodeMirror, xterm)"| WebShell["ChatWorkspace (Lean Core + Memoized Timeline)"]
  WebShell -->|"Click file link / Explorer tab"| Explorer["Explorer Panel (Tree + Code Viewer + Bottom Terminal)"]
  WebShell -->|"Artifacts (N) / Mermaid SVG"| Artifacts["Artifacts Drawer + SQLite Index"]
  PWA -->|"REST + SSE + Terminal WS"| Relay["Relay Host Container (512 MiB cap)"]
  Relay -->|"TTL-throttled fetch / --ff-only pull / push + GITHUB_PAT"| Repos["/srv/agent-workspace/repos/<active-repo>"]
  Relay -->|"Single-repo :rw bind mount"| AgentSandbox["Agent Sandbox Container (agy acp)"]
  Relay -->|"Single-repo :rw mount (/workspace/repo) + --network=none"| TermSandbox["Jailed Terminal Container (node-pty -> Docker)"]
```

---

## 2. Track 1 — Performance & Resource Optimization Foundation (Ship First)

Every new IDE surface MUST stay pay-as-you-go so initial chat load and live token streaming feel faster than Phase 5 even as features grow.

### 2.1 Frontend Bundle Splitting & Streaming Optimization

1. **`vite.config.ts` manual chunks & `React.lazy()` drawers**:
   - Lazy-load every non-critical drawer/panel in `src/web/ChatWorkspace.tsx` via `React.lazy()` + `<Suspense fallback={...}>`:
     - `DiffViewer`, `DocumentLibrary`, `ProviderInspector`, `ResourcePicker`, `ExplorerPanel`, `ArtifactsDrawer`, `MermaidBlock`, `RepoTerminal`.
   - Configure `build.rollupOptions.output.manualChunks` in `vite.config.ts` so heavy third-party engines (`mermaid`, `@codemirror/*`, `@xterm/*`, `katex`) live in isolated async chunks and are **never downloaded** until the user opens that surface or renders a diagram.
2. **Break up `ChatWorkspace.tsx` (~89 KB) & memoize timeline rows**:
   - Extract `SidebarSessionList`, `MessageTurnItem`, and `ChatComposer` into focused components.
   - Wrap committed historical turns (`MessageTurnItem`) in `React.memo` keyed by `(message.id, message.content, turnActivity)` so incoming SSE `assistant_delta` / `thought_delta` tokens only re-render the active bottom streaming turn—never past Markdown tables or Mermaid SVGs.
3. **RAF-coalesced SSE delta updates**:
   - Buffer high-frequency `assistant_delta` and `thought_delta` chunks in refs inside the SSE handler and flush React state at most once per animation frame (`requestAnimationFrame`), cutting layout thrash during fast model streaming on mobile Safari/Chrome.

### 2.2 Backend Payload Caps & Sandbox Isolation Hardening

1. **Session history pagination (`GET /api/sessions/:id`)**:
   - Add optional `?limit=<N>&beforeMessageId=<id>` pagination (defaulting to the latest 60 messages + matching turn activities when omitted or configurable via `"Load earlier messages"`), preventing multi-hour sessions from deserializing megabytes of JSON on every reconnect.
2. **Bounded filesystem & file-read endpoints**:
   - Directory tree listing (`GET /api/repos/:name/tree` & existing `GET /api/resources`): 1-level lazy expansion per request, skipping `.git`, `node_modules`, `dist`, and symlinks escaping workspace/repo root, capped at `MAX_TREE_ENTRIES = 500`.
   - File content endpoints (`GET /api/repos/:name/file` and read-only `GET /api/resources/file?zone=&path=`): reject files over `MAX_FILE_VIEW_BYTES = 512 * 1024` (512 KiB) cleanly with truncation/too-large metadata and NUL-byte binary detection before decoding UTF-8.
3. **Single-repo mount tightening in `src/server/sandboxLauncher.ts`**:
   - Currently `buildDockerSandboxArgs()` mounts `${reposRoot}:/workspace/repos:rw`, exposing sibling repositories inside the agent sandbox.
   - Tighten to mount **only the active repository**:
     `-v ${path.join(reposRoot, repoName)}:${CONTAINER_WORKSPACE_ROOT}/repos/${repoName}:rw`
     (plus `:ro` mounts only for explicitly attached `repos` subpaths, and `tmpfs`/empty parent directory for `/workspace/repos`).

---

## 3. Track 2 — Host-Brokered Repo Sync (`git fetch` & Safe `--ff-only` Pull)

Because `relay` already holds host `GITHUB_PAT` and runs `execFile("git", ...)` directly (outside the sandbox), repo synchronization belongs in `src/server/githubBroker.ts` / `src/server/gitInspector.ts`.

### 3.1 Sync Rules, Triggers & Mid-Session Conflict Strategies

```mermaid
flowchart TD
  Trigger["Trigger: New Session / Return After Break (>3m) / Repo Switch / Manual Sync"] --> Throttle{"Fetched within TTL (180s)?"}
  Throttle -->|"Yes (and not forced)"| Status["Return cached ahead/behind"]
  Throttle -->|"No"| Fetch["Host runs: git fetch --prune (GITHUB_PAT if HTTPS)"]
  Fetch --> CheckClean{"status.clean && tracking upstream && !activeTurn?"}
  CheckClean -->|"No (dirty / detached / active turn)"| Badge["Show badge: ↓ N behind (skip pull; zero clobber)"]
  CheckClean -->|"Yes + autoPull enabled"| Pull["Host runs: git pull --ff-only"]
  Pull -->|"Success"| Fresh["HEAD updated; warm sandboxes see fresh files"]
  Pull -->|"Non-FF / Diverged"| Conflict["Return 409 Conflict + show ↑A ↓B Diverged badge"]
```

1. **Endpoints (`src/server/app.ts`)**:
   - `POST /api/repos/:name/git/fetch`:
     - Runs `git fetch --prune <remote>` using host `GITHUB_PAT` (`http.extraheader=Authorization: Basic ...`, redacted on error, reusing `githubBroker.ts` helpers).
     - Enforces an in-memory per-repo TTL cache (`180_000` ms, bypassed with `{ force: true }`) and coalesces concurrent fetch calls for the same repo so rapid clicks or tab switches never spawn duplicate `git fetch` processes.
     - Returns updated `GitRepoStatusResponse` (including `ahead`, `behind`, `upstream`, `lastFetchedAt`, and `headCommit`).
   - `POST /api/repos/:name/git/pull`:
     - Pre-flight guards (returns `409 Conflict` if any fails):
       1. Active agent turn is running on `repoName` (`hasActiveTurnForRepo(repoName)`).
       2. Working tree is dirty (`!status.clean`) — never clobbers uncommitted edits.
       3. Detached HEAD (`!status.branch`) or no configured upstream (`!status.upstream`).
     - Executes `git pull --ff-only <remote> <branch>` (never creates merge commits automatically). If branches have diverged, returns `409` with clear guidance.
2. **Auto-Sync Policy & Triggers**:
   - **New session creation** on a repo → TTL `fetch` + automatic `git pull --ff-only` when clean & idle.
   - **Returning to a session after a break** (selecting a session or returning to the tab after >3 min idle, when no turn is active) → TTL `fetch` + automatic `git pull --ff-only` when clean & idle.
   - **Switching repos / opening Git Inspector or Explorer** → TTL `fetch` so `↑ ahead / ↓ behind` stays accurate.
   - **Manual 1-tap `Sync` pill** (`main · ↓ 2`) → forces immediate `fetch` (bypassing TTL) + `pull --ff-only` if clean, degrading gracefully with a non-blocking warning if offline.
3. **Mid-session conflict & divergence strategies**:
   - Because `fetch` updates `origin/<branch>` without touching working files and `--ff-only` skips whenever the working tree is dirty or diverged, local work is never overwritten and `<<<<<<<` markers are never injected silently.
   - When the header shows `↓ N behind · dirty` or `↑ A ↓ B · Diverged`, the user chooses cleanly:
     1. **Feature branch (safest):** Create a branch (`git switch -c feat/...`) in the terminal or via the agent, commit locally, and push/open a PR via the host broker.
     2. **Agent-assisted rebase:** Ask the agent in chat to commit/stash edits, rebase onto the already-fetched `origin/<branch>`, resolve conflicts, and re-run tests.
     3. **Discard & snap:** Revert unwanted working-tree edits in **Git Inspector**, then tap **Pull (`--ff-only`)**.

---

## 4. Track 3 — Real Mermaid Diagrams (+ Optional Math) & Conversation Artifacts History

### 4.1 Lazy Mermaid & Math Rendering (`src/web/MermaidBlock.tsx`, `src/web/MarkdownContent.tsx`)

1. **Zero initial-bundle cost**:
   - `MarkdownContent.tsx` intercepts `<pre><code className="language-mermaid">` and delegates to `<MermaidBlock code={...} isStreaming={...} />`.
   - `MermaidBlock` dynamically calls `import("mermaid")` on first mount, initializes once with `startOnLoad: false`, `securityLevel: "strict"`, and a dark monochrome theme (`#141416` background, `#27272a` borders, `#e4e4e7` labels) matching the Antigravity IDE palette.
2. **Streaming-safe rendering & caching**:
   - While a message is actively streaming and the closing ```` ``` ```` fence has not yet arrived (or while tokens are arriving within a `300ms` debounce window), display the clean code block with a `"Rendering diagram…"` indicator instead of re-parsing partial syntax on every token. Once the fence closes / output finishes, render the SVG smoothly.
   - Cache rendered SVG strings in an in-memory LRU cache (`MAX_MERMAID_CACHE = 50`) keyed by content hash so scrolling or switching tabs never re-runs Mermaid layout.
   - On parse failure, fall back gracefully to the raw code block with a quiet inline syntax error note (never crashes the chat).
3. **Interactive controls on each diagram**:
   - Segmented toggle: **Diagram** | **Source**
   - Actions: **Zoom / Fullscreen Modal**, **Copy Source**, **Download `.svg`**, and **Open in Artifacts** (when indexed).
4. **Optional inline math (`remark-math` + lazy `rehype-katex` / KaTeX CSS)**:
   - Because assistant responses occasionally emit LaTeX tokens (e.g. `$\to$`), optionally add `remark-math` + lazy-loaded KaTeX rendering with strict `throwOnError: false` so literal `$` prices remain unaffected while genuine math renders cleanly.

### 4.2 Antigravity-Style Conversation Artifacts (`src/server/artifacts.ts`, `src/web/ArtifactsDrawer.tsx`)

1. **SQLite schema extension (migration in `src/server/db.ts`)**:
   - Add `artifacts` table (plus `artifacts_fts` FTS5 virtual table for instant search):
     - `id TEXT PRIMARY KEY`
     - `session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE`
     - `message_id TEXT`
     - `repo_name TEXT`
     - `kind TEXT NOT NULL` (`'file' | 'mermaid' | 'plan'`)
     - `title TEXT NOT NULL`
     - `file_path TEXT` *(nullable; set when referencing a repo/note `.md` file)*
     - `content TEXT NOT NULL`
     - `source_hash TEXT NOT NULL`
     - `created_at TEXT NOT NULL`
     - Unique index on `(session_id, message_id, source_hash)` so auto-indexing is idempotent.
2. **Automatic capture on `turn_done` (zero manual pinning UI clutter)**:
   - On `turn_done` in `src/server/app.ts`, automatically link artifacts produced during the completed turn directly to `(sessionId, assistantMessage.id)`:
     - **Created/edited Markdown plan/spec/doc files** touched during that turn (e.g. `ai_plan/*.md`, `docs/*.md`, `notes/*.md` observed in turn tool calls / file links).
     - **Final-answer Mermaid diagrams** (` ```mermaid `) and **Plan-mode structured outputs** so diagrams and plans appear in the conversation's **Artifacts** view even when answered purely in chat.
   - No manual `"Save as Artifact"` buttons or `POST /api/artifacts` pinning flows are needed in chat bubbles.
3. **API & UI (`ArtifactsDrawer.tsx`)**:
   - `GET /api/artifacts?sessionId=...&query=...&kind=...`
   - `DELETE /api/artifacts/:id`
   - Antigravity-style **`Artifacts (N)`** pill in the session bar (next to `Documents` and `Explorer`) opening a drawer with:
     - Scope filter: **This Conversation** (default) | **All History**
     - Search bar + kind chips (`All`, `Plans / Docs`, `Diagrams`)
     - Split preview rendering Mermaid diagrams & Markdown natively, plus **"Jump to Conversation"** (switches `activeSessionId` and scrolls to `messageId`) and **"Open in Explorer"** (when `file_path` is present).

---

## 5. Track 4 — Clickable File Links → `Explorer` Panel & Jailed Docker Terminal

### 5.1 Clickable File References in Chat (`src/web/MarkdownContent.tsx`)

1. **Supported formats**:
   - Explicit Markdown links targeting workspace/repo or attached resource files:
     - `[chatClient.ts](file:///workspace/repos/system-relay-agent/src/web/chatClient.ts#L50)`
     - `[notes.md](file:///workspace/context/notes.md#L10-L20)` or `[spec.md](file:///workspace/uploaded_documents/notes/spec.md)`
     - `[chatClient.ts](file:///Users/.../src/web/chatClient.ts#L10-L20)` (stripped when matching the active repo's relative path)
     - Relative links like `[chatClient.ts](src/web/chatClient.ts#L50)`
   - Inline backticked/plain workspace file tokens matching valid relative paths with known extensions (`src/web/chatClient.ts`, `src/web/chatClient.ts:50`, `src/web/chatClient.ts:50-72`), validated against a lightweight regex + optional workspace-root prefix check so URLs, timestamps, or non-path tokens (`foo:8080`) are never misclassified.
2. **Navigation callback (`onOpenExplorerFile({ zone, path, lineStart?, lineEnd? })`)**:
   - Clicking any recognized file reference opens the **Explorer** drawer/panel, expands parent folders in the tree, loads the file tab, scrolls to `lineStart`, and highlights `lineStart..lineEnd`:
     - **Active repo session (`repoName !== null`)**: resolves against the active repo (read-only by default with explicit `Edit` toggle), plus resolves `/workspace/context/...`, `/workspace/uploaded_documents/...`, or `:ro` attached repo paths strictly **read-only**.
     - **Context-only session (`repoName === null`)**: resolves against the session's attached `context`, `uploaded_documents`, or attached `repos` resources and opens directly in **Explorer** in **strictly read-only mode** (no `Edit` toggle, no `PUT`, and no Terminal dock).
   - Surface an inline toast (`"File not found in active repository or attached resources"`) only if the referenced file does not exist in the active repo or any attached context resource.

### 5.2 VS Code / Antigravity-Style `Explorer` Panel (`src/server/repoExplorer.ts`, `src/web/ExplorerPanel.tsx`)

1. **Backend API (`src/server/repoExplorer.ts` + `src/server/app.ts`)**:
   - Reuses `resolveRepoPath`, `resolveSafeRepoFilePath`, and `resolveAttachedResource` security boundaries (rejects `..`, NUL bytes, symlinks escaping root, and `.env*` / hidden dot-segments).
   - `GET /api/repos/:name/tree?path=<relDir>`:
     - Lists direct children of `<relDir>` (lazy 1-level expansion), sorted directories-first then case-insensitive alphabetical, excluding `.git`, `node_modules`, `.env*`, and symlink escapes.
     - Returns `{ repoName, path, entries: Array<{ name, path, kind: "directory" | "file", sizeBytes? }>, truncated }`.
   - `GET /api/repos/:name/file?path=<relPath>`:
     - Reads up to `512 KiB`, detects binary (`NUL` byte), and returns `{ repoName, path, content, language, sizeBytes, truncated, isBinary }`.
   - `GET /api/resources/file?zone=<zone>&path=<relPath>` (strictly read-only):
     - Allows `ExplorerPanel` to read attached `context`, `uploaded_documents`, or read-only `repos` files for context-only sessions (validated through `resources.ts` boundary checks, capped at `512 KiB`, binary-safe, never writable).
   - `PUT /api/repos/:name/file`:
     - Saves edited UTF-8 file content from `ExplorerPanel` **only** for the session's primary writable `repoName` when the user explicitly toggles **Edit** mode; disabled with `409 Conflict` while an agent turn is active on the repo, and rejected with `403` on `.env*` / hidden paths, symlink escapes, or context/attached read-only zones.
2. **Frontend UI (`ExplorerPanel.tsx`)**:
   - Accessible from a new **`Explorer`** tab button in the top session bar (right beside `Provider`), opening a wide `DrawerSheet` (`lg:max-w-6xl`) with IDE layout:
     - **Left Sidebar (Collapsible on mobile)**: Explorer tree with lazy folder expand/collapse (for the active repo and/or attached context zones), active file highlight, and quick file-filter input.
     - **Main Area**: Open file tabs bar + **CodeMirror 6** (`@codemirror/view`, `@codemirror/state`, lazy language packs) with line numbers, syntax highlighting, target-line range highlighting, **read-only by default** (preventing accidental touchscreen edits; `Edit` toggle is shown **only** for files in the session's primary writable repo and hidden/disabled for context-only sessions and attached read-only zones), and `"Attach to Chat"` shortcut.
     - **Bottom Dock**: Resizable/collapsible **Terminal** pane toggled via a `Terminal` chip in the Explorer header (shown only when a primary repository is selected; hidden in context-only sessions).

### 5.3 Strictly Jailed Docker Repo Terminal (`src/server/repoTerminal.ts`, `src/web/RepoTerminal.tsx`)

> [!IMPORTANT]
> **Security invariant (Approach A):** Never attempt to "sandbox" a host shell by intercepting `cd ..` strings—that is trivially bypassed via subshells, relative symlinks, `cat ../other-repo/.env`, or scripting runtimes (`node`, `python`). Isolation is enforced at the Linux container mount-namespace level with zero network and zero credentials.

1. **True Single-Repo Container Jail (`--network=none`, Zero Credentials)**:
   - Reuse `system-relay-sandbox:latest` (which already contains `git`, `bash`, `node`, `gh`, and user `1001:1001`).
   - Launch each terminal session via `docker run --rm -it` (attached to `node-pty` inside `relay`):
     - **Single-repo bind mount only**:
       `-v ${repoRealPath}:/workspace/repo:rw`
       `-w /workspace/repo`
     - **Hardened flags**:
       - `--user ${uid}:${gid}` (`1001:1001`)
       - `--read-only` root filesystem + `--tmpfs /tmp:rw,noexec,nosuid,size=128m`
       - `--cap-drop=ALL` & `--security-opt=no-new-privileges:true`
       - `--network=none` (strict offline shell: all local `git status/diff/log/commit/rebase origin/...`, tests, linters, and builds work; remote `fetch`/`pull`/`push`/PR stay exclusively on the host broker UI)
       - `--memory=512m --cpus=0.5 --pids-limit=64`
     - **Zero secrets or sibling mounts**: No sibling repos, no host workspace, no OAuth volume, no `GITHUB_PAT`, no `SANDBOX_GH_TOKEN`, and no Docker socket are mounted. Running `cd ..` reveals an immutable empty `/workspace` containing only `repo/`.
2. **WebSocket PTY Bridge & Lifecycle**:
   - Wire Hono WebSocket upgrade (`@hono/node-ws`) at `/api/repos/:name/terminal/ws` behind the existing Tailscale auth middleware (`ALLOWED_TAILSCALE_USER`) + same-origin check.
   - Multiplex JSON control frames (`resize`, `ping`) and terminal I/O frames cleanly.
   - Enforce `MAX_ACTIVE_TERMINALS = 2` globally (1 per repo/session) and a `10-minute` idle reaper that kills both the PTY and `docker rm -f`s the container (`--name relay-term-<id>`) on disconnect or timeout.
   - **Note on `deploy/docker-compose.prod.yml`**: `relay` already has `mem_limit: 512m` and `pids_limit: 128`, and spawns sandbox containers via `/var/run/docker.sock` on the host Docker daemon—so terminal containers do **not** consume `relay`'s 512 MiB memory cgroup; only the lightweight `node-pty` bridge runs inside `relay`.
3. **Mobile-Friendly `RepoTerminal.tsx`**:
   - Lazy-loaded `@xterm/xterm` + `@xterm/addon-fit`.
   - Compact quick-key toolbar above the mobile keyboard (`Esc`, `Tab`, `Ctrl+C`, `↑`, `↓`, `Clear`) so iPad/iPhone users can use interactive CLI tools smoothly.

---

## 6. Phased Delivery Plan

| Phase | Scope | Key Deliverables |
|---|---|---|
| **Phase 6A** | Performance Foundation & Safe Repo Sync | Vite `manualChunks`, `React.lazy()` drawers, `MessageTurnItem` memoization, RAF SSE coalescing, `GET /api/sessions/:id` pagination, `sandboxLauncher.ts` single-repo mount, `POST /api/repos/:name/git/fetch` & `pull` (`--ff-only`), header sync pill + new-session/return-from-break triggers |
| **Phase 6B** | Real Mermaid (+ Math) & Artifacts History | `MermaidBlock.tsx` (lazy `mermaid`, strict security, streaming-complete render, SVG cache, Diagram/Source/Zoom/Download), SQLite `artifacts` + FTS5 auto-captured on `turn_done`, `ArtifactsDrawer.tsx` |
| **Phase 6C** | Clickable File Links & `Explorer` Tree/Viewer | `MarkdownContent.tsx` workspace link parser, `repoExplorer.ts` (`tree`, `file`, read-only `/api/resources/file`, `PUT` gated by primary-repo Edit toggle & active-turn guard), `ExplorerPanel.tsx` (tree + CodeMirror 6 tabs + line highlight, strictly read-only for context sessions) |
| **Phase 6D** | Jailed Docker Repo Terminal | `@hono/node-ws` + `node-pty` + single-repo Docker jail (`--network=none`, `--cap-drop=ALL`, `--read-only`, zero credentials), `RepoTerminal.tsx` (`@xterm/xterm` + mobile quick-keys + idle reaper) |

### Verification Gates (Per Phase)
- `pnpm typecheck` (`tsc --noEmit` & `tsc -p tsconfig.server.json --noEmit`)
- `pnpm lint`
- `pnpm test` (unit + API security boundary tests: path traversal, `.env` rejection, dirty-tree pull refusal, context-session read-only enforcement, terminal mount isolation args, Mermaid/Artifact persistence)
- `pnpm build` (verify initial bundle size does **not** include `mermaid`, `codemirror`, or `xterm` in the main entry chunk)

---

## 7. Locked Decisions Summary

| Area | Final Decision |
|---|---|
| **Terminal network & Git push** | **Approach A (`--network=none`, zero credentials):** local Git (`status`, `diff`, `commit`, `branch`, `rebase origin/...`), tests, and builds run inside the jailed terminal; remote `fetch`, `pull`, `push`, and PR creation stay strictly on the `relay` host broker UI (`GITHUB_PAT` never enters containers). |
| **`Explorer` file viewing & editing** | **Named `Explorer` (matching Antigravity):** **Read-only by default + explicit `Edit` toggle** for the session's primary repo (`PUT /api/repos/:name/file`, blocked during active turns and on `.env*` / hidden paths). **Context-only sessions (`repoName === null`) and attached `context` / `uploaded_documents` / `:ro` links also navigate directly into `Explorer`, strictly read-only** (no `Edit` toggle, no `PUT`, no terminal). |
| **Repo sync & conflict safety** | **TTL auto-fetch (`180s`) + auto `git pull --ff-only`** on new session creation and returning to a session after >3 min idle (only when working tree is clean, branch tracks upstream, and no turn is active). Dirty/diverged repos skip pull cleanly and surface `↓ N behind` / `Diverged` for branch, agent-rebase, or revert recovery. |
| **Mermaid & Artifacts** | **Render Mermaid after block/output settles** (lazy `mermaid` chunk, `securityLevel: "strict"`). **Auto-capture Artifacts on `turn_done`** (created/edited `.md` plans/specs + Mermaid/Plan outputs linked directly to the conversation's `Artifacts (N)` drawer, with zero manual "Save as Artifact" UI clutter). |
| **Performance & resource budget** | **Pay-as-you-go architecture:** `React.lazy()` drawers, Vite `manualChunks`, `React.memo` timeline turns, RAF-coalesced SSE deltas, paginated session history, 1-level lazy tree, 512 KiB file cap, single-repo container mounts, and max 2 jailed terminal containers with 10-min idle reaper. |
