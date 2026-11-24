# System Relay Agent — Architecture & Product Plan

## 1. Product Vision & Goals

**System Relay Agent** is a mobile-first (**iPad landscape + iPhone portrait**) remote mission-control and code-review web application (PWA) for interacting with a persistent, server-side Gemini coding agent on a headless **Oracle Cloud Ubuntu server** (20 GB RAM, 200 GB storage) — packaged portably so it can move to any dedicated Docker "AI hub" server cleanly.

Rather than squeezing a desktop IDE or fragile SSH terminal onto a touch screen, the app acts as an **Antigravity-style control surface** tailored for mobile ergonomics:

- **Zero public attack surface & zero host ports**: Exposed exclusively over your private **Tailscale** tailnet via a dedicated **Tailscale Sidecar container** (`https://relay-agent.<tailnet>.ts.net:443`), with zero host ports published and zero interference with existing Nginx routes.
- **Gemini Pro & Gemini 4 Neon powered**: Uses **Antigravity CLI in ACP mode (`agy acp --stdio --disable-telemetry`)** so you leverage your existing Google AI Pro subscription and newest Gemini models (e.g., Gemini 4 Neon) while gaining native structured streaming, ACP `session/set_mode` Plan Mode, and interactive permission prompts.
- **Three-zone workspace confinement**: The AI agent can access only your designated workspace root—split into editable Git repositories (`/workspace/repos`), read-only local context (`/workspace/context`), and your PWA-uploaded personal knowledge library (`/workspace/uploaded_documents`, split into immutable `originals/` and Git-tracked Markdown `notes/`)—enforced at the OS/container level.
- **Resilient mobile streaming**: Real-time token streaming, tool progress, diffs, permission prompts, and structured questions survive iOS tab suspension and Wi-Fi/5G network switches via an append-only SQLite event log, client cursor persistence, and SSE replay.
- **Portable Docker Compose & CI/CD**: Runs identically on Oracle Cloud or any new Docker host via `deploy/docker-compose.prod.yml`, keeps the deployed stack strictly separated from your editable workspace, and deploys via **GitHub Actions** SSH (`SERVER_IP` / `SSH_PRIVATE_KEY`) with automatic image-tag rollback.

*(See [03_docker_compose_tailscale_sidecar.md](./03_docker_compose_tailscale_sidecar.md) for the detailed Phase 1.6 container topology and sequence diagrams.)*

---

## 2. System Architecture & Process Topology

The system runs cleanly as a self-contained **Docker Compose stack** (`tailscale` + `relay` + `relay-proxy`) spawning ephemeral `system-relay-sandbox` containers per turn—requiring **only Docker** on the Ubuntu host and leaving existing host Nginx untouched:

```mermaid
flowchart TB
  PWA["iPad / iPhone PWA (Service Worker + SSE/REST + IndexedDB Cursor)"]
  APNs["Apple Web Push Service (External Cloud APNs)"]
  TS["Tailscale Sidecar Container (Serve :443 -> 127.0.0.1:8787 + Tailscale-User-Login)"]
  Relay["Relay Container (network_mode: service:tailscale — Node 22 + PWA + docker-cli)"]
  DB["Docker Volume: system-relay-data (/var/lib/system-relay-agent/relay.db)"]
  GH["GitHub Action Broker (Fine-Grained PAT in Relay Env)"]
  GitHost["Git Inspector (Status, Branches, Diffs, Revert)"]
  DocMgr["Document Library Manager (Upload Validation, Extraction, Git Snapshots)"]
  Proxy["relay-proxy Container (Google Gemini/OAuth Domains Only)"]
  Sandbox["Ephemeral Sandbox Container (system-relay-sandbox, NO docker.sock)"]
  Runtime["Antigravity CLI in ACP Mode (agy acp --stdio --disable-telemetry)"]
  GeminiAuth["Docker Volume: system-relay-gemini-oauth (~/.gemini)"]
  Repos["/srv/agent-workspace/repos/* (Bind Mount :rw — gomoku, english-app, wogi-ruby, system-relay-agent)"]
  Context["/srv/agent-workspace/context/* (Bind Mount :ro)"]
  Originals["/srv/agent-workspace/uploaded_documents/originals/* (:ro — Immutable PRDs & PDFs)"]
  Notes["/srv/agent-workspace/uploaded_documents/notes/* (:ro in Sandbox — Git-Tracked .md Notes)"]

  PWA -->|"HTTPS :443 (Tailnet Only)"| TS
  APNs -->|"Lock-Screen Push Notification"| PWA
  TS -->|"127.0.0.1:8787 + Tailscale-User-Login"| Relay
  Relay -->|"web-push npm library (HTTPS)"| APNs
  Relay --> DB
  Relay --> GH
  Relay --> GitHost
  Relay --> DocMgr
  GitHost --> Repos
  DocMgr -->|"Immutable Store"| Originals
  DocMgr -->|"Approved Diffs + Auto Git Commit"| Notes
  Relay -->|"docker run --rm -i (stdio JSON-RPC)"| Sandbox
  Sandbox --> Runtime
  Runtime --> GeminiAuth
  Sandbox -->|"system-relay-internal"| Proxy
  Runtime -->|"Read / Write / Test"| Repos
  Runtime -->|"Read-Only Reference"| Context
  Runtime -->|"Read-Only Retrieval"| Originals
  Runtime -->|"Read-Only Retrieval"| Notes
```

### Component Responsibilities

| Component | Location | Responsibility |
| :--- | :--- | :--- |
| **Installable PWA** | iPad / iPhone Safari | Responsive chat timeline, streaming markdown & reasoning blocks, diff viewer, permission/question cards, repo/context selector, Document Library UI, and local `lastEventId` cursor storage. |
| **`tailscale` Sidecar** | Docker (`system-relay-tailscale`) | Owns the shared loopback namespace (`:443` Tailnet HTTPS → `127.0.0.1:8787`), manages Let's Encrypt certs in `system-relay-tailscale-state`, strips spoofed headers, and injects `Tailscale-User-Login`. |
| **`relay` Container** | Docker (`system-relay-app`) | Shares `service:tailscale` loopback; serves the React PWA (`dist/web/`) and `/api/*`, bridges HTTP/SSE ↔ `agy acp` over `docker run --rm -i`, sends `web-push`, keeps GitHub PAT off sandbox, and persists SQLite. |
| **SQLite + FTS5 Store** | Docker Volume (`system-relay-data`) | Persists sessions, monotonic event log (`id = 1, 2, 3...`), pending approvals, push subscriptions, and full-text search indexes for `uploaded_documents` across redeploys. |
| **Document Library Manager** | Inside `relay` Container | Validates uploads, stores immutable files in `originals/`, applies host-brokered `.md` diffs with automatic local Git commits in `notes/`, and updates FTS5 indexes. |
| **Git Inspector** | Inside `relay` Container | Reads live `git status`, branches, and diffs across any active Git repo in `repos/` and `uploaded_documents/notes/` for zero-latency mobile rendering and 1-tap revert. |
| **GitHub Action Broker** | Inside `relay` Container | Executes approval-gated `git commit`, `git push`, and PR/issue actions using a **Fine-Grained GitHub PAT** kept out of the sandbox. |
| **`relay-proxy` Container** | Docker (`system-relay-proxy`) | Bridges `system-relay-internal` (`internal: true`) to `system-relay-egress`, granting outbound HTTPS **only** to Google Gemini/OAuth domains while blocking loopback, private IPs, and arbitrary hosts. |
| **`system-relay-sandbox`** | Ephemeral Docker (`--rm`) | Isolates `gemini --acp` and shell commands (`--user 1001:1001`, `--read-only`, `--cap-drop=ALL`, NO `docker.sock`) from host files, `relay` secrets, and existing Nginx apps. |
| **Antigravity CLI (`agy acp`)** | Inside Sandbox | Runs your Google AI Pro / Gemini 4 Neon agent loop via JSON-RPC 2.0 over `stdio`, with dedicated `system-relay-gemini-oauth` state (`antigravity-cli/antigravity-oauth-token`) and native `session/request_permission` / ACP `session/set_mode` support. |

---

## 3. Strict Folder-Only Isolation & Lightweight Auth

> [!IMPORTANT]
> Never rely on system prompts alone to keep an agent inside a folder. If an agent can invoke shell commands (`bash`, `git`, test runners) or read symlinks, prompt rules can be bypassed accidentally or via prompt injection in a repository or uploaded file.

### Layer 1: OS / Container Mount Boundary (Hard Enforcement)
Run `agy acp` inside a hardened **Docker container** (`system-relay-sandbox`) configured with:
- **Explicit bind mounts only**:
  - Host `/srv/agent-workspace/repos` → Container `/workspace/repos` (`:rw`) for active Git repositories (`gomoku`, `english-app`, `wogi-ruby`, `system-relay-agent`, etc.).
  - Host `/srv/agent-workspace/context` → Container `/workspace/context` (`:ro`) for local docs, architecture notes, and reference codebases.
  - Host `/srv/agent-workspace/uploaded_documents` → Container `/workspace/uploaded_documents` (`:ro`) for your PWA-uploaded library (`originals/` and `notes/`).
- **Host invisibility & identical path mirroring**: Everything outside `/workspace` (`/etc`, `/home`, `~/.ssh`, `/var/run/docker.sock`, `system-relay-data` SQLite, `~/system-relay-agent-deploy`, Nginx configs, databases of existing apps) does not exist inside the sandbox container. *(The trusted `relay` container mounts `/srv/agent-workspace` at the identical path `/srv/agent-workspace` so Docker-out-of-Docker bind mounts resolve cleanly on the host Docker daemon.)*
- **Dedicated non-root UID/GID**: Host workspace files and container user run as `1001:1001` (`relay-agent`), `--read-only` root filesystem (with bounded `tmpfs` `/tmp` and XDG cache env vars), `--cap-drop=ALL`, `no-new-privileges`, and `--pids-limit` / CPU / memory caps.
- **Internal Docker Network + Allowlist Proxy**: Attach the sandbox **only** to `system-relay-internal` (`internal: true`) whose sole egress is `relay-proxy` permitting Google Antigravity/Gemini/OAuth endpoints (`generativelanguage.googleapis.com`, `oauth2.googleapis.com`, `accounts.google.com`, `cloudcode-pa.googleapis.com`, `daily-cloudcode-pa.googleapis.com`, `www.googleapis.com`, `cloudaicompanion.googleapis.com`, `aiplatform.googleapis.com`, `serviceusage.googleapis.com`, `cloudresourcemanager.googleapis.com`, `people.googleapis.com`). All connections to host loopback, RFC1918/Tailscale/NAT64/6to4 IPs, and non-Google domains are denied.

### Layer 2: Application Path Guard (Canonical Absolute Paths)
Even inside `/workspace`, multiple repositories (`gomoku`, `english-app`, `wogi-ruby`, `system-relay-agent`), `/workspace/context`, and `/workspace/uploaded_documents` coexist. Layer 2 locks the agent into **only** the directories selected for the active session:
- **Canonical absolute-path resolution**: Every file path requested by a tool (`read_file`, `write_file`, `edit_file`, `list_dir`, `grep`) is resolved via `realpath` into its canonical **absolute path** before access.
- **Blocks relative-path & symlink escapes**: Relative traversal (`../other-repo/.env`) and symlinks pointing outside the session's permitted target repo or attached context/library folders are rejected immediately.
- **Per-session scoping**: Writes are restricted strictly to `/workspace/repos/<active-repo>/...`, while `/workspace/context` and `/workspace/uploaded_documents` remain read-only.

### Layer 3: Human-in-the-Loop Permission Tiers & Lightweight Auth
Inspired by Antigravity's approval workflow, `agy acp` maps actions into explicit tiers using ACP `session/set_mode` (`plan` read-only exploration) and `session/request_permission` callbacks:

| Tier | Policy | Actions Covered |
| :--- | :--- | :--- |
| **Tier 0** | Auto-allow | Read files in allowed `/workspace` scope, search/grep, list directories, `git status`, `git diff`, `git log`. |
| **Tier 1** | Ask or session-approve | Create/edit files inside `/workspace/repos/<active-repo>`, run build/lint/test commands inside the container. |
| **Tier 2** | Always require explicit tap | Delete files, `git commit`, `git push`, open/update GitHub PRs, install dependencies, or apply proposed `.md` diffs to `uploaded_documents/notes/`. |

**Lightweight Solo-Owner Auth (Decided)**:
- **PWA → Relay Auth**: Zero-password **Tailscale identity header** (`Tailscale-User-Login`) injected automatically by the `tailscale` sidecar and verified by `relay` against `ALLOWED_TAILSCALE_USER`.
- **Relay → GitHub Auth**: Single **Fine-Grained GitHub PAT** stored in `relay`'s deploy `.env` (`chmod 600`), scoped strictly to your selected repositories (`Contents: Read & Write`, `Pull requests: Read & Write`, `Issues: Read & Write`). Never passed into `system-relay-sandbox`.
- **Antigravity CLI Auth**: Stored in a dedicated Docker volume (`system-relay-gemini-oauth` → `~/.gemini/antigravity-cli/antigravity-oauth-token`) outside `/workspace`, isolated from repos and blocked by outbound proxy rules from reaching non-Google hosts.

---

## 3.5 Shared-Server Coexistence & Blast-Radius Protection (Oracle Cloud + Nginx)

Your **Oracle Cloud Ubuntu server (20 GB RAM, 200 GB storage)** already runs **Nginx** hosting live applications (`gomoku`, `english-app`, `wogi-ruby`). Keeping the entire Relay stack inside Docker Compose with a Tailscale Sidecar protects your live apps cleanly:

1. **Zero Host Ports — Nginx Completely Untouched**:
   - Neither `tailscale` nor `relay` binds any port on the Ubuntu host network (`network_mode: service:tailscale` keeps `127.0.0.1:8787` internal to the Compose pair).
   - Gives the PWA a clean `:443` Tailnet URL (`https://relay-agent.<tailnet>.ts.net`), keeping Service Worker `scope` and manifest paths clean.
   - *(All Docker images build natively on the server during deploy so `uname -m`—`arm64` or `amd64`—matches automatically.)*
2. **Preventing Lateral Movement to Hosted Apps**:
   - `system-relay-sandbox` attaches **only** to `system-relay-internal` (`internal: true`) with access **only** to `relay-proxy`, blocking `127.0.0.1`, RFC1918, Tailscale CGNAT, and internal ports of `gomoku`, `english-app`, `wogi-ruby`, or their databases.
   - **Never** mount `/var/run/docker.sock` inside `system-relay-sandbox`.
3. **Resource Guardrails & Disk Quotas**:
   - Hard cgroup caps across all containers (`tailscale` 128M, `relay` 512M, `relay-proxy` 256M, `system-relay-sandbox` `2g` / `1.5` CPUs / `256` PIDs) ensure even 4 active 1M-token sessions (~40–80 MB extra transcript heap each) leave ~14+ GB RAM free for your existing apps.
   - Enforce per-file (e.g., 25 MB) and total storage quotas on `uploaded_documents`.
4. **Dedicated Low-Privilege Container UID**:
   - Both `relay` and `system-relay-sandbox` run as non-root UID/GID `1001:1001` (`relay-agent`), with host access strictly limited to `/srv/agent-workspace` and `system-relay-data`.

---

## 3.6 Personal Knowledge Library (`/workspace/uploaded_documents`)

To support uploading personal documents from iPad/iPhone without risking corruption of original PRDs or complex multi-format editing:

### 1. Two-Folder Split (Decided)
- **`uploaded_documents/originals/` (Strictly Read-Only Forever)**:
  - Stores PRDs, architecture PDFs, `.docx`, images, and frozen reference `.md` files.
  - Mounted `:ro` into Docker and **never editable** by either the AI or in-app editor.
- **`uploaded_documents/notes/` (Markdown-Only Living Notes + Local Git History)**:
  - Stores structured `.md` files you want to evolve over time (e.g., job contribution trackers, experience logs, career notes).
  - Kept `:ro` inside Docker so the container can never overwrite files directly, and tracked in a local `git` repository managed by `relay`.
  - **Low complexity**: Reuses the exact same diff viewer and 1-tap revert pipeline built for `/workspace/repos`, without needing multi-format (`.pdf`/`.docx`) web editors.
  - Updates happen either via a lightweight PWA Markdown editor or via an AI-proposed `.md` diff shown as a **Tier-2 Permission Card**; tapping **Approve** writes the file from `relay` and creates an automatic `git commit` snapshot.

### 2. Upload Security & Search
- **Upload validation**: `relay` checks allowlisted extensions + MIME/magic bytes (`.md`, `.txt`, `.pdf`, `.docx`, `.json`, `.yaml`, `.csv`, `.png`, `.jpg`, `.webp`), sanitizes filenames, sets `chmod 0644`, and enforces per-file/total disk quotas.
- **Fast retrieval**: `relay` extracts plain text on upload/update and indexes title, tags, folder (`originals`/`notes`), and content in **SQLite FTS5** for instant PWA search and scoped session attachment.

---

## 4. Interactive Agent Flow, Web Push & `Last-Event-ID` Storage

Mobile browsers (especially Safari / standalone PWAs on iOS) suspend background connections within seconds of locking the screen or switching apps, and moving between Wi-Fi and 5G drops active sockets.

```mermaid
sequenceDiagram
  participant PWA as "iPad / iPhone PWA (IndexedDB lastEventId)"
  participant APNs as "Apple Web Push (External APNs Cloud)"
  participant TS as "Tailscale Sidecar (:443)"
  participant Relay as "Relay Container + SQLite"
  participant Agent as "Sandboxed agy acp (Docker --rm)"

  PWA->>TS: "POST /sessions/:id/messages (HTTPS)"
  TS->>Relay: "Forward with Tailscale-User-Login"
  Relay->>Relay: "Persist turn & assign monotonic event IDs (1, 2, 3...)"
  Relay->>Agent: "docker run --rm -i (ACP initialize -> session/new -> session/prompt)"
  Agent-->>Relay: "ACP session/update (thoughts, text deltas, tool pills)"
  Relay-->>PWA: "SSE stream via Tailscale Sidecar (id: N)"
  PWA->>PWA: "Save latest N in IndexedDB / localStorage"
  Agent->>Relay: "ACP session/request_permission (edit / command / note diff)"
  Relay->>Relay: "Pause turn & persist pending approval"
  Relay-->>PWA: "SSE approval_required event (id: N+1)"
  Relay->>APNs: "web-push HTTPS call (if PWA disconnected / backgrounded)"
  APNs-->>PWA: "Lock-screen notification banner"
  PWA->>Relay: "POST /approvals/:id (Approve / Deny / Answer)"
  Relay->>Agent: "JSON-RPC permission response"
  Agent-->>Relay: "Complete changes & emit summary"
  Relay-->>PWA: "SSE turn_done + updated Git diff summary"
```

### How `Last-Event-ID` & Web Push Work Together
- **Where events and cursors live**:
  - **Server (SQLite)**: Stores the full append-only stream of events per session with monotonic integer IDs (`1, 2, 3...`).
  - **Client (iPad/iPhone PWA)**: Stores only the lightweight cursor (`lastEventId` per session) in **`IndexedDB` (or `localStorage`)** in addition to `EventSource`'s in-memory `Last-Event-ID`. Even if iOS completely kills the PWA process in the background, reopening reads the persisted `lastEventId` and reconnects with `?after=<lastEventId>` / `Last-Event-ID` so the Relay replays only missed events from SQLite with zero gaps or duplicates.
- **How Web Push fits in**: Web Push never communicates with `agy acp`. It is simply the `web-push` npm library inside the `relay` container sending an HTTPS request to **Apple's external APNs servers** whenever the agent pauses for permission or finishes a run while your iPad/iPhone stream is inactive.

---

## 5. iPad & iPhone PWA Experience (Antigravity-Inspired)

### Responsive Dual Layout
- **iPad (Landscape & Split View)**:
  - **Left collapsible rail**: Repositories, read-only local context folders, **Document Library (`originals` & `notes`)**, and session history.
  - **Center workspace**: Streaming conversation timeline + sticky composer bar.
  - **Right inspector pane**: Live changed-files list, syntax-highlighted diff viewer, and Git status/branch controls.
- **iPhone (Portrait)**:
  - **Single-column timeline**: Maximized reading width with a compact top bar showing active repo, current branch, and **Plan / Execute** mode.
  - **Bottom sheets**: One-tap swipe-up drawers for **Changed Files / Diffs**, **Context & Document Library**, and **Command Output**.

### Core Interactive Primitives
1. **Streaming Timeline**: Collapsible reasoning/thought blocks, compact tool-call pills (`Read auth.ts`, `Ran pnpm test`), and streaming Markdown with code copy buttons.
2. **Permission Prompt Cards**: Clear inline cards showing the exact file path, diff preview (including proposed `.md` diffs in `notes/`), or shell command, with thumb-friendly **Approve**, **Approve for Session**, and **Deny** buttons.
3. **Structured Question Cards**: Lets the agent present multiple-choice questions (and optional free-text fallback) so you can guide design decisions with one tap instead of typing paragraphs on mobile.
4. **Plan vs. Execute Mode**: Run in read-only **Plan Mode** (`session/set_mode` `plan`) while reviewing architecture or debugging on your phone; tap **Approve Plan** to transition into **Execute Mode**.
5. **First-Class Code & Note Diffs**: Unified diff layout on iPhone (easy vertical scrolling) and optional side-by-side split view on iPad, plus 1-tap per-file revert and an approval-gated **Commit & Push / Open PR** sheet.
6. **Document Library & Multi-Repo Scoping**: Upload PRDs/notes from iPad/iPhone Files, search via SQLite FTS5, edit living `.md` notes with Git history, and attach only the relevant repos/docs to each session.
7. **iOS 16.4+ Web Push + Self-Update Banner**: Lock-screen notifications when review is needed, plus a 1-tap **"New version ready — Refresh"** banner when CI deploys a new PWA build.

---

## 6. Technical Decisions & Recommended Stack

| Area | Recommendation | Rationale |
| :--- | :--- | :--- |
| **Agent Engine** | **Primary: Antigravity CLI (`agy acp`)** behind `AgentRuntime` adapter | Uses your existing **Google AI Pro** plan (and newest models like Gemini 4 Neon), speaks structured JSON-RPC 2.0 over `stdio`, and supports native `--add-dir` + ACP `session/set_mode` + `session/request_permission`. |
| **Auth** | **Tailscale Identity Header + Host-Only Fine-Grained GitHub PAT** | Zero-password auth for a solo owner (`Tailscale-User-Login`), with GitHub push/PR credentials kept strictly inside `relay`. |
| **Transport & Replay** | **SSE (`Last-Event-ID` + `IndexedDB` cursor) + REST `POST`** | Survives iOS background kills, tab freezes, and Wi-Fi/5G handoffs with gapless replay from SQLite. |
| **Networking & Deployment** | **Docker Compose + Tailscale Sidecar (`:443`)** | Portable to any Docker host with zero host Node/pnpm/`systemd`/ports, untouched Nginx, and automatic Let's Encrypt HTTPS. |
| **Document Library** | **SQLite FTS5 + `originals/` (`:ro`) + Git-tracked `.md` `notes/`** | Zero-complexity reuse of the code diff/revert viewer for `.md` living notes while keeping PRDs/PDFs strictly immutable. |
| **Backend Stack** | **Node.js + TypeScript + Hono + SQLite (`better-sqlite3`) + `web-push`** | Single low-footprint container sharing TypeScript schemas with the React PWA. |
| **Frontend Stack** | **React + Vite + TypeScript + Tailwind CSS + `vite-plugin-pwa`** | Touch-friendly UI, Service Worker auto-update prompt, and clean iOS standalone mode. |

---

## 6.5 Self-Hosting, Two-Copy Isolation & Multi-Repo CI/CD (GitHub Actions)

Because `system-relay-agent` itself will live in `/srv/agent-workspace/repos/` so the agent can help improve its own codebase, **never run the live Relay directly out of `/srv/agent-workspace`** (otherwise a broken mid-turn edit or syntax error would crash the server you are using to talk to the agent).

### Two-Copy Server Layout
- **Copy 1 — Working Source (Agent-Editable)**:
  - `/srv/agent-workspace/repos/system-relay-agent` (alongside `gomoku`, `english-app`, `wogi-ruby`, etc.).
  - Mounted into sandbox at `/workspace/repos/system-relay-agent:rw`.
- **Copy 2 — Live Deployed Stack (Invisible to Sandbox)**:
  - `~/system-relay-agent-deploy` running `deploy/docker-compose.prod.yml` (`tailscale` + `relay` + `relay-proxy`), completely outside `/srv/agent-workspace` and never mounted into `system-relay-sandbox`.
  - Persistent Docker volumes (`system-relay-tailscale-state`, `system-relay-data`, `system-relay-gemini-oauth`) survive container rebuilds and rollbacks without losing chat history, Tailscale node identity, or Gemini OAuth.

### Multi-Repo Push Support
- Any legitimate active Git repository under `/workspace/repos/<repo>` (verified by canonical `realpath`, valid `.git` directory, and configured `origin` remote) can be inspected, diffed, committed, and pushed from the PWA via the **GitHub Action Broker** inside `relay` after Tier-2 tap approval—triggering that repo's own CI/CD workflow.

### Automated Self-Deploy via GitHub Actions (`ruby-wogi` SSH Compose Pattern)
1. **Commit & Push from PWA (or local dev)**: Review diffs in `system-relay-agent` and push/merge to `master`.
2. **CI Gate (`ci.yml` / `deploy.yml` `verify` job)**: PRs and pushes to `master` run `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm build`, and shell/config checks.
3. **Safe Compose SSH Deploy (`deploy.yml` + `deploy/deploy-compose.sh`)**:
   - Connects over SSH using `SERVER_IP`, `SSH_PRIVATE_KEY`, and `ubuntu` (`appleboy/ssh-action`).
   - Updates `~/system-relay-agent-deploy` cleanly, tags `system-relay-app:latest` as `system-relay-app:previous`, rebuilds `system-relay-sandbox:latest` for the host CPU arch (`uname -m`), and runs `docker compose -f deploy/docker-compose.prod.yml --env-file .env up -d --build`.
   - Polls `http://127.0.0.1:8787/api/health` inside `system-relay-app`; on failure, restores `system-relay-app:previous`, restarts `relay`, and fails the workflow cleanly.
4. **PWA Update**: On next reconnect or reload, `vite-plugin-pwa` (Phase 4) detects the new Service Worker and shows a 1-tap **"New version ready — Refresh"** banner on your iPad/iPhone without losing active session history.

---

## 7. Phased Delivery Roadmap

### Phase 1 — Hardened Sandbox, Allowlist Proxy, Core Relay & Portable Docker Compose CI/CD
- Build Relay backend + PWA shell + SQLite session/event log + ACP `stdio` runtime + Google-only Outbound Allowlist Proxy + hardened multi-arch `system-relay-sandbox`.
- Package the control plane in `docker/relay.Dockerfile` + `deploy/docker-compose.prod.yml` with a **Tailscale Sidecar** (`deploy/tailscale-serve.json`) serving HTTPS `:443` with zero host ports and `network_mode: service:tailscale`.
- Set up GitHub Actions CI (`ci.yml`) and `ruby-wogi`-style SSH Compose CD (`deploy.yml` + `deploy/bootstrap-host.sh` + `deploy/deploy-compose.sh`) with `system-relay-app:previous` health-check rollback.
- **Done looks like**: Merging to `master` deploys cleanly via SSH to Oracle Cloud (or any new Docker host), and opening `https://relay-agent.<tailnet>.ts.net` on iPad/iPhone streams an `agy acp` response powered by your Google AI Pro plan, while existing Nginx apps and host files stay isolated.

### Phase 2 — Interactive ACP Approvals, Warm Session Optimization & Mobile Resilience
- Bridge ACP `session/request_permission` and `session/set_mode` (`plan` mode) to PWA **Plan vs. Execute Mode** and inline **Permission Cards**.
- Add **Structured Question Cards**, Layer 2 canonical `realpath` scope enforcement per session, and optional warm session container pooling (keeping `stdio` open for active chats with idle auto-cleanup so Turn 2+ boot overhead drops from ~3s to <200ms).
- Wire up SQLite monotonic event IDs + client `IndexedDB` `lastEventId` persistence + SSE replay so iOS app kills/locks resume gaplessly.
- **Done looks like**: Agent proposes a plan, pauses on file edits or commands for one-tap approval, asks structured questions, and survives iOS backgrounding/restarts without losing state.

### Phase 3 — Multi-Repo Scoping, Document Library, Diffs & GitHub Broker
- Add multi-repo (`gomoku`, `english-app`, `wogi-ruby`, `system-relay-agent`) and `/workspace/context` selector per session.
- Build the **Document Library (`uploaded_documents`)**: validated upload pipeline into `originals/` (`:ro`), SQLite FTS5 search, session attachment picker, and `.md`-only living `notes/` with host-brokered diff approval + automatic local Git snapshots.
- Build Git Inspector feeding a mobile-friendly diff viewer (unified on iPhone, split option on iPad) with per-file revert.
- Add **GitHub Action Broker** (using Fine-Grained GitHub PAT) for approval-gated `git commit`, `git push`, and PR/issue actions across any legitimate repo in `/workspace/repos`.
- **Done looks like**: You can switch repos, manage original PRDs and Git-tracked `.md` notes, review every diff on iPad/iPhone, revert files, and tap to commit/push to GitHub.

### Phase 4 — iOS/iPadOS PWA Polish & Web Push Notifications
- Configure PWA manifest, icons, safe-area insets, virtual keyboard handling, Service Worker caching, and **"New version ready — Refresh"** update banner.
- Implement VAPID `web-push` notifications (from `relay` to Apple APNs) when the agent pauses for permission/input or completes a turn while disconnected.
- Polish iPad split-pane workspace and iPhone bottom-sheet ergonomics.
- **Done looks like**: Installed on iPad/iPhone Home Screens, wakes you via lock-screen notification when review is needed, and refreshes smoothly whenever SSH CI/CD rolls out a new build.

---

## 8. Decisions & Remaining Pre-Flight Setup

### Decided
- **Agent Runtime**: **Antigravity CLI (`agy acp --stdio --disable-telemetry`)** inside ephemeral `system-relay-sandbox` Docker containers, backed by your Google AI Pro subscription + Google-only `relay-proxy`.
- **Portable Host Stack (Phase 1.6)**: **Docker Compose + Tailscale Sidecar** (`deploy/docker-compose.prod.yml`), exposing zero host ports alongside existing **Nginx** on `:80`/`:443`, running Relay on shared `127.0.0.1:8787` via `network_mode: service:tailscale`, serving clean `:443` HTTPS on Tailnet.
- **Auth**: Zero-password **Tailscale identity header** (`Tailscale-User-Login`) for PWA → Relay, plus **Fine-Grained GitHub PAT** kept strictly inside `relay` for solo multi-repo Git push/PRs.
- **Document Library (`uploaded_documents`)**: Split into immutable `originals/` (`:ro` forever for PRDs/PDFs/docs) and Markdown-only `notes/` (brokered diff approval + local Git commits reusing the repo diff/revert UI).
- **Issue Tracker & Repo Setup (`/setup-matt-pocock-skills`)**: Complete (`AGENTS.md`, `docs/agents/*`, GitHub repo `kp8997/system-relay-agent`, and all 5 default triage labels created).
- **CI/CD & Two-Copy Isolation**: Working source in `/srv/agent-workspace/repos/system-relay-agent`, live deployed stack in `~/system-relay-agent-deploy`, persistent Docker volumes (`system-relay-data`, `system-relay-tailscale-state`, `system-relay-gemini-oauth`), deployed via `ruby-wogi`-style SSH (`SERVER_IP` / `SSH_PRIVATE_KEY` / `ubuntu`) with `system-relay-app:previous` health-check rollback.

### Remaining Pre-Flight Setup (One-Time on Target Cloud Host)
1. **Bootstrap & Secrets**: Run `bash deploy/bootstrap-host.sh`, configure `TS_AUTHKEY` & `ALLOWED_TAILSCALE_USER` in `.env`, add `SERVER_IP` & `SSH_PRIVATE_KEY` GitHub secrets, and complete one-time `agy acp --login` OAuth login into `system-relay-gemini-oauth`.
