# System Relay Agent — Architecture & Product Plan

## 1. Product Vision & Goals

**System Relay Agent** is a mobile-first (**iPad landscape + iPhone portrait**) remote mission-control and code-review web application (PWA) for interacting with a persistent, server-side Gemini coding agent on a headless **Oracle Cloud Ubuntu server** (20 GB RAM, 200 GB storage).

Rather than squeezing a desktop IDE or fragile SSH terminal onto a touch screen, the app acts as an **Antigravity-style control surface** tailored for mobile ergonomics:

- **Zero public attack surface**: Exposed exclusively over your private **Tailscale** tailnet via HTTPS (`tailscale serve`), with zero-password Tailscale identity auth and no interference with your existing Nginx routes.
- **Gemini Pro subscription powered**: Uses **Gemini CLI in ACP mode (`gemini --acp`)** so you leverage your existing Gemini Pro plan quota while gaining native structured streaming, read-only Plan Mode, and interactive permission prompts.
- **Three-zone workspace confinement**: The AI agent can access only your designated workspace root—split into editable Git repositories (`/workspace/repos`), read-only local context (`/workspace/context`), and your PWA-uploaded personal knowledge library (`/workspace/uploaded_documents`, split into immutable `originals/` and Git-tracked Markdown `notes/`)—enforced at the OS/container level.
- **Resilient mobile streaming**: Real-time token streaming, tool progress, diffs, permission prompts, and structured questions survive iOS tab suspension and Wi-Fi/5G network switches via an append-only SQLite event log, client cursor persistence, and SSE replay.
- **Self-updating & multi-repo CI/CD**: Keeps the deployed live Relay instance completely separated from your agent-editable source workspace, with automated **GitHub Actions** CI/CD, health-checked rollbacks, and multi-repo push support across any active Git repo in `/workspace/repos`.

---

## 2. System Architecture & Process Topology

On your Oracle Cloud Ubuntu server, the system runs as **two clearly separated execution layers** alongside your existing Nginx setup:
1. **Host Layer (`systemd` + Tailscale + untouched Nginx)**: A single lightweight Node.js **Relay Backend** process (which embeds SQLite on disk and calls Apple's external APNs cloud via the `web-push` npm library — *not* a separate container), fronted by `tailscale serve --https=8443`.
2. **Container Layer (Docker)**: One hardened **Sandbox Container** running `gemini --acp`, connected via a `--internal` Docker network to a tiny Google-only Outbound Allowlist Proxy.

```mermaid
flowchart TB
  PWA["iPad / iPhone PWA (Service Worker + SSE/REST + IndexedDB Cursor)"]
  APNs["Apple Web Push Service (External Cloud APNs)"]
  TS["Tailscale Serve (:8443 MagicDNS + Auto TLS, isolated from Nginx :80/:443)"]
  Relay["Host Relay Service (1 Node.js systemd process on 127.0.0.1:8787)"]
  DB["SQLite + FTS5 File (/var/lib/system-relay-agent/relay.db)"]
  GH["GitHub Action Broker (Fine-Grained PAT on Host)"]
  GitHost["Git Inspector (Status, Branches, Diffs, Revert)"]
  DocMgr["Document Library Manager (Upload Validation, Extraction, Git Snapshots)"]
  Proxy["Outbound Allowlist Proxy (Google Gemini/OAuth Domains Only)"]
  Sandbox["Hardened Sandbox Container (Docker, Internal Network)"]
  Runtime["Gemini CLI in ACP Mode (gemini --acp via JSON-RPC stdio)"]
  GeminiAuth["~/.gemini OAuth Volume"]
  Repos["/workspace/repos/* (Bind Mount :rw — gomoku, english-app, wogi-ruby, system-relay-agent)"]
  Context["/workspace/context/* (Bind Mount :ro)"]
  Originals["/workspace/uploaded_documents/originals/* (:ro — Immutable PRDs & PDFs)"]
  Notes["/workspace/uploaded_documents/notes/* (:ro in Docker — Git-Tracked .md Notes)"]

  PWA -->|"HTTPS :8443 (Tailnet Only)"| TS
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
  Relay -->|"JSON-RPC stdio (docker exec / socket)"| Sandbox
  Sandbox --> Runtime
  Runtime --> GeminiAuth
  Sandbox -->|"Internal Docker Network"| Proxy
  Runtime -->|"Read / Write / Test"| Repos
  Runtime -->|"Read-Only Reference"| Context
  Runtime -->|"Read-Only Retrieval"| Originals
  Runtime -->|"Read-Only Retrieval"| Notes
```

### Component Responsibilities

| Component | Location | Responsibility |
| :--- | :--- | :--- |
| **Installable PWA** | iPad / iPhone Safari | Responsive chat timeline, streaming markdown & reasoning blocks, diff viewer, permission/question cards, repo/context selector, Document Library UI, and local `lastEventId` cursor storage. |
| **`tailscale serve`** | Ubuntu Host (`127.0.0.1:8787`) | Serves on `:8443` inside your tailnet only (leaving Nginx `:80`/`:443` untouched), terminates valid Let's Encrypt TLS, and injects the authenticated `Tailscale-User-Login` header. |
| **Host Relay Service** | Ubuntu Host (`systemd` Node.js) | Single process managing sessions, Tailscale identity check, HTTP/SSE ↔ `gemini --acp` JSON-RPC bridge, `web-push` calls to APNs, host-only GitHub actions, and SQLite persistence. |
| **SQLite + FTS5 Store** | `/var/lib/system-relay-agent/` | Persists sessions, monotonic event log (`id = 1, 2, 3...`), pending approvals, push subscriptions, and full-text search indexes for `uploaded_documents` outside the deploy directory. |
| **Document Library Manager** | Inside Host Relay | Validates uploads, stores immutable files in `originals/`, applies host-brokered `.md` diffs with automatic local Git commits in `notes/`, and updates FTS5 indexes. |
| **Git Inspector** | Inside Host Relay | Reads live `git status`, branches, and diffs across any active Git repo in `repos/` and `uploaded_documents/notes/` for zero-latency mobile rendering and 1-tap revert. |
| **GitHub Action Broker** | Inside Host Relay | Executes approval-gated `git commit`, `git push`, and PR/issue actions using a host-only **Fine-Grained GitHub PAT**. |
| **Outbound Allowlist Proxy** | Host / Internal Sidecar | Grants the sandbox container outbound HTTPS **only** to Google Gemini/OAuth domains while blocking Ubuntu `127.0.0.1`, private IPs, and arbitrary internet hosts. |
| **Sandbox Container** | Docker (`linux/arm64` or `amd64`) | Isolates `gemini --acp` and shell commands from the Ubuntu host filesystem, environment variables, deployed `/opt/system-relay-agent`, and existing Nginx apps. |
| **Gemini CLI (`gemini --acp`)** | Inside Sandbox | Runs your Gemini Pro quota-backed agent loop via JSON-RPC 2.0 over `stdio`, with dedicated `~/.gemini` OAuth state and native `session/request_permission` / `--approval-mode=plan` support. |

---

## 3. Strict Folder-Only Isolation & Lightweight Auth

> [!IMPORTANT]
> Never rely on system prompts alone to keep an agent inside a folder. If an agent can invoke shell commands (`bash`, `git`, test runners) or read symlinks, prompt rules can be bypassed accidentally or via prompt injection in a repository or uploaded file.

### Layer 1: OS / Container Mount Boundary (Hard Enforcement)
Run `gemini --acp` inside a hardened **Docker container** configured with:
- **Explicit bind mounts only**:
  - Host `/srv/agent-workspace/repos` → Container `/workspace/repos` (`:rw`) for active Git repositories (`gomoku`, `english-app`, `wogi-ruby`, `system-relay-agent`, etc.).
  - Host `/srv/agent-workspace/context` → Container `/workspace/context` (`:ro`) for local docs, architecture notes, and reference codebases.
  - Host `/srv/agent-workspace/uploaded_documents` → Container `/workspace/uploaded_documents` (`:ro`) for your PWA-uploaded library (`originals/` and `notes/`).
- **Host invisibility**: Everything outside those bind mounts (`/etc`, `/home`, `~/.ssh`, `/opt/system-relay-agent`, `/var/lib/system-relay-agent`, Nginx configs, databases of existing apps) does not exist inside the container's mount namespace.
- **Dedicated non-root UID/GID**: Create a low-privilege Linux user (`relay-agent`, e.g., UID/GID `1001:1001`), `chown` **only** `/srv/agent-workspace` to `1001:1001`, and run the container with `--user 1001:1001`, `--read-only` root filesystem (with a size-capped `tmpfs` for `/tmp`), `--cap-drop=ALL`, and `--pids-limit` / CPU / memory caps.
- **Internal Docker Network + Allowlist Proxy**: Attach the container **only** to a `--internal` Docker network whose sole egress is the **Outbound Allowlist Proxy** permitting Google Gemini/OAuth endpoints (`generativelanguage.googleapis.com`, `oauth2.googleapis.com`, `accounts.google.com`, `cloudcode-pa.googleapis.com`). All connections to Ubuntu `127.0.0.1`, RFC1918/Tailscale IPs, and non-Google domains are denied.

### Layer 2: Application Path Guard (Canonical Absolute Paths)
Even inside `/workspace`, multiple repositories (`gomoku`, `english-app`, `wogi-ruby`, `system-relay-agent`), `/workspace/context`, and `/workspace/uploaded_documents` coexist. Layer 2 locks the agent into **only** the directories selected for the active session:
- **Canonical absolute-path resolution**: Every file path requested by a tool (`read_file`, `write_file`, `edit_file`, `list_dir`, `grep`) is resolved via `realpath` into its canonical **absolute path** before access.
- **Blocks relative-path & symlink escapes**: Relative traversal (`../other-repo/.env`) and symlinks pointing outside the session's permitted target repo or attached context/library folders are rejected immediately.
- **Per-session scoping**: Writes are restricted strictly to `/workspace/repos/<active-repo>/...`, while `/workspace/context` and `/workspace/uploaded_documents` remain read-only.

### Layer 3: Human-in-the-Loop Permission Tiers & Lightweight Auth
Inspired by Antigravity's approval workflow, `gemini --acp` maps actions into explicit tiers using `--approval-mode=plan` (read-only exploration) and `session/request_permission` callbacks:

| Tier | Policy | Actions Covered |
| :--- | :--- | :--- |
| **Tier 0** | Auto-allow | Read files in allowed `/workspace` scope, search/grep, list directories, `git status`, `git diff`, `git log`. |
| **Tier 1** | Ask or session-approve | Create/edit files inside `/workspace/repos/<active-repo>`, run build/lint/test commands inside the container. |
| **Tier 2** | Always require explicit tap | Delete files, `git commit`, `git push`, open/update GitHub PRs, install dependencies, or apply proposed `.md` diffs to `uploaded_documents/notes/`. |

**Lightweight Solo-Owner Auth (Decided)**:
- **PWA → Relay Auth**: Zero-password **Tailscale identity header** (`Tailscale-User-Login`) injected automatically by `tailscale serve` and verified by the Relay against your single allowlisted Tailscale account (no OAuth server, JWT login UI, or session cookies to maintain).
- **Relay → GitHub Auth**: Single **Fine-Grained GitHub PAT** stored host-only (`chmod 600`, loaded via `systemd` `EnvironmentFile`), scoped strictly to your selected repositories (`Contents: Read & Write`, `Pull requests: Read & Write`, `Issues: Read & Write`). Never passed into the Docker container.
- **Gemini CLI Auth**: Stored in a dedicated container volume (`~/.gemini`) outside `/workspace`, isolated from repos and blocked by outbound proxy rules from reaching non-Google hosts.

---

## 3.5 Shared-Server Coexistence & Blast-Radius Protection (Oracle Cloud + Nginx)

Your **Oracle Cloud Ubuntu server (20 GB RAM, 200 GB storage)** already runs **Nginx** hosting live applications (`gomoku`, `english-app`, `wogi-ruby`). That gives ample headroom while requiring strict isolation so nothing collides or degrades existing apps:

1. **Nginx Coexistence via `tailscale serve --https=8443`**:
   - Leaves Nginx on `:80`/`:443` completely untouched—zero risk of breaking existing virtual hosts or accidentally exposing the Relay publicly.
   - Gives the PWA a clean root origin (`https://<host>.<tailnet>.ts.net:8443/`), keeping Service Worker `scope` and manifest paths clean.
   - *(Note: Verify server CPU architecture with `uname -m`—Oracle Cloud Ampere instances are `linux/arm64`—so Docker images and CI/CD artifacts match.)*
2. **Preventing Lateral Movement to Hosted Apps**:
   - Keep the sandbox container on a `--internal` Docker network with access **only** to the Google-only Outbound Allowlist Proxy so commands or tests run by Gemini cannot reach `127.0.0.1` or internal ports of `gomoku`, `english-app`, `wogi-ruby`, or their databases.
   - **Never** mount `/var/run/docker.sock` inside the sandbox container.
3. **Resource Guardrails & Disk Quotas**:
   - Cap sandbox container resources (`--cpus`, `--memory`, `--memory-swap`, `--pids-limit`) and set `systemd` `MemoryMax`/`CPUQuota` on the host Relay so heavy builds or tests cannot impact your other live apps.
   - Enforce per-file (e.g., 25 MB) and total storage quotas on `uploaded_documents`.
4. **Dedicated OS User**:
   - Run the Relay daemon as `relay-agent`, with read/write access limited to `/srv/agent-workspace` and `/var/lib/system-relay-agent`—isolated from your other apps' runtime directories and secrets.

---

## 3.6 Personal Knowledge Library (`/workspace/uploaded_documents`)

To support uploading personal documents from iPad/iPhone without risking corruption of original PRDs or complex multi-format editing:

### 1. Two-Folder Split (Decided)
- **`uploaded_documents/originals/` (Strictly Read-Only Forever)**:
  - Stores PRDs, architecture PDFs, `.docx`, images, and frozen reference `.md` files.
  - Mounted `:ro` into Docker and **never editable** by either the AI or in-app editor.
- **`uploaded_documents/notes/` (Markdown-Only Living Notes + Local Git History)**:
  - Stores structured `.md` files you want to evolve over time (e.g., job contribution trackers, experience logs, career notes).
  - Kept `:ro` inside Docker so the container can never overwrite files directly, and tracked in a local `git` repository managed by the host Relay.
  - **Low complexity**: Reuses the exact same diff viewer and 1-tap revert pipeline built for `/workspace/repos`, without needing multi-format (`.pdf`/`.docx`) web editors.
  - Updates happen either via a lightweight PWA Markdown editor or via an AI-proposed `.md` diff shown as a **Tier-2 Permission Card**; tapping **Approve** writes the file on the host and creates an automatic `git commit` snapshot.

### 2. Host-Side Upload Security & Search
- **Upload validation**: Host Relay checks allowlisted extensions + MIME/magic bytes (`.md`, `.txt`, `.pdf`, `.docx`, `.json`, `.yaml`, `.csv`, `.png`, `.jpg`, `.webp`), sanitizes filenames, sets `chmod 0644`, and enforces per-file/total disk quotas.
- **Fast retrieval**: Host Relay extracts plain text on upload/update and indexes title, tags, folder (`originals`/`notes`), and content in **SQLite FTS5** for instant PWA search and scoped session attachment.

---

## 4. Interactive Agent Flow, Web Push & `Last-Event-ID` Storage

Mobile browsers (especially Safari / standalone PWAs on iOS) suspend background connections within seconds of locking the screen or switching apps, and moving between Wi-Fi and 5G drops active sockets.

```mermaid
sequenceDiagram
  participant PWA as "iPad / iPhone PWA (IndexedDB lastEventId)"
  participant APNs as "Apple Web Push (External APNs Cloud)"
  participant Relay as "Host Relay Service + SQLite (1 Node.js Process)"
  participant Agent as "Sandboxed gemini --acp (Docker Container)"

  PWA->>Relay: "POST /sessions/:id/messages (prompt + repo/doc scope)"
  Relay->>Relay: "Persist turn & assign monotonic event IDs (1, 2, 3...)"
  Relay->>Agent: "ACP session/prompt via JSON-RPC stdio"
  Agent-->>Relay: "ACP session/update (thoughts, text deltas, tool pills)"
  Relay-->>PWA: "SSE stream (id: N)"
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
- **How Web Push fits in**: Web Push never communicates with `gemini --acp`. It is simply the `web-push` npm library inside the single host **Relay** process sending an HTTPS request to **Apple's external APNs servers** whenever the agent pauses for permission or finishes a run while your iPad/iPhone stream is inactive. Tapping the notification opens the PWA, which replays the pending card from SQLite.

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
4. **Plan vs. Execute Mode**: Run in read-only **Plan Mode** (`--approval-mode=plan`) while reviewing architecture or debugging on your phone; tap **Approve Plan** to transition into **Execute Mode**.
5. **First-Class Code & Note Diffs**: Unified diff layout on iPhone (easy vertical scrolling) and optional side-by-side split view on iPad, plus 1-tap per-file revert and an approval-gated **Commit & Push / Open PR** sheet.
6. **Document Library & Multi-Repo Scoping**: Upload PRDs/notes from iPad/iPhone Files, search via SQLite FTS5, edit living `.md` notes with Git history, and attach only the relevant repos/docs to each session.
7. **iOS 16.4+ Web Push + Self-Update Banner**: Lock-screen notifications when review is needed, plus a 1-tap **"New version ready — Refresh"** banner when CI deploys a new PWA build.

---

## 6. Technical Decisions & Recommended Stack

| Area | Recommendation | Rationale |
| :--- | :--- | :--- |
| **Agent Engine** | **Primary: Gemini CLI (`gemini --acp`)** behind `AgentRuntime` adapter | Uses your existing **Gemini Pro plan** quota, speaks structured JSON-RPC 2.0 over `stdio`, and supports native `--approval-mode=plan` + `session/request_permission`. |
| **Auth** | **Tailscale Identity Header + Host-Only Fine-Grained GitHub PAT** | Zero-password auth for a solo owner (`Tailscale-User-Login`), with GitHub push/PR credentials kept strictly on the host Relay. |
| **Transport & Replay** | **SSE (`Last-Event-ID` + `IndexedDB` cursor) + REST `POST`** | Survives iOS background kills, tab freezes, and Wi-Fi/5G handoffs with gapless replay from SQLite. |
| **Networking & TLS** | **`tailscale serve --https=8443`** | Valid Let's Encrypt HTTPS for iOS PWA/Web Push without touching existing Nginx `:80`/`:443` apps. |
| **Document Library** | **SQLite FTS5 + `originals/` (`:ro`) + Git-tracked `.md` `notes/`** | Zero-complexity reuse of the code diff/revert viewer for `.md` living notes while keeping PRDs/PDFs strictly immutable. |
| **Backend Stack** | **Node.js + TypeScript + Fastify/Hono + SQLite (`better-sqlite3` / Drizzle) + `web-push`** | Single low-footprint host `systemd` process sharing TypeScript schemas with the React PWA. |
| **Frontend Stack** | **React + Vite + TypeScript + Tailwind CSS + `vite-plugin-pwa`** | Touch-friendly UI, Service Worker auto-update prompt, and clean iOS standalone mode. |

---

## 6.5 Self-Hosting, Two-Copy Isolation & Multi-Repo CI/CD (GitHub Actions)

Because `system-relay-agent` itself will live in `/srv/agent-workspace/repos/` so the agent can help improve its own codebase, **never run the live Relay directly out of the workspace directory** (otherwise a broken mid-turn edit or syntax error would crash the server you are using to talk to the agent).

### Two-Copy Server Layout
- **Copy 1 — Working Source (Agent-Editable)**:
  - `/srv/agent-workspace/repos/system-relay-agent` (alongside `gomoku`, `english-app`, `wogi-ruby`, etc.).
  - Mounted into Docker at `/workspace/repos/system-relay-agent:rw`.
- **Copy 2 — Live Deployed Instance (Invisible to Agent)**:
  - `/opt/system-relay-agent/releases/<sha>` with an atomic `/opt/system-relay-agent/current` symlink, outside `/srv/agent-workspace` and never mounted into Docker.
  - Persistent SQLite database stored separately at `/var/lib/system-relay-agent/relay.db` so deployments and rollbacks never wipe chat history or sessions.

### Multi-Repo Push Support
- Any legitimate active Git repository under `/workspace/repos/<repo>` (verified by canonical `realpath`, valid `.git` directory, and configured `origin` remote) can be inspected, diffed, committed, and pushed from the PWA via the host **GitHub Action Broker** after Tier-2 tap approval—triggering that repo's own CI/CD workflow (e.g., `gomoku`, `english-app`, `wogi-ruby`, or `system-relay-agent`).

### Automated Self-Deploy via GitHub Actions (SSH to Oracle Cloud)
1. **Commit & Push from PWA (or local dev)**: Review diffs in `system-relay-agent` and push/merge to `master`.
2. **CI Gate (`ci.yml` / `deploy.yml` `verify` job)**: PRs and pushes to `master` run `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm build`, and shell syntax checks.
3. **Safe Atomic SSH Deploy (`deploy.yml` + `deploy/deploy-release.sh`)**: Only when `verify` passes, GitHub Actions packages the release archive (`git archive`), transfers it over SSH (`DEPLOY_HOST`, `DEPLOY_USER`, `DEPLOY_SSH_KEY`), extracts into `/opt/system-relay-agent/releases/<sha>`, builds native Node/PWA assets and Docker sandbox/proxy images directly on the Oracle host (matching `uname -m` automatically), swaps the `current` symlink, installs/restarts `system-relay-agent.service`, and polls `http://127.0.0.1:8787/api/health`. If the health check fails, it immediately rolls the symlink back to the previous release.
4. **PWA Update**: On next reconnect or reload, `vite-plugin-pwa` (Phase 4) detects the new Service Worker and shows a 1-tap **"New version ready — Refresh"** banner on your iPad/iPhone without losing active session history.

---

## 7. Phased Delivery Roadmap

### Phase 1 — Hardened Sandbox, Allowlist Proxy, Core Relay & SSH CI/CD
- Provision Docker sandbox container on Oracle Cloud (`relay-agent` UID/GID, matching server CPU arch) mounting `/workspace/repos` (`:rw`), `/workspace/context` (`:ro`), and `/workspace/uploaded_documents` (`:ro`), plus dedicated `~/.gemini` OAuth volume and Google-only Outbound Allowlist Proxy on a `--internal` network (`deploy/docker-compose.proxy.yml`).
- Set up GitHub Actions CI (`ci.yml`) and SSH atomic CD (`deploy.yml` + `deploy/bootstrap-oracle-host.sh` + `deploy/deploy-release.sh`) deploying green `master` builds to `/opt/system-relay-agent` with persistent SQLite in `/var/lib/system-relay-agent/relay.db` and `/api/health` auto-rollback.
- Configure `tailscale serve --bg --https=8443` proxy to `127.0.0.1:8787` with `Tailscale-User-Login` enforcement, leaving Nginx untouched.
- Build Relay backend with SQLite and `gemini --acp` streaming chat scoped to a single repository.
- **Done looks like**: Merging to `master` deploys cleanly via SSH to Oracle Cloud, and opening `https://<host>.<tailnet>.ts.net:8443` on iPad/iPhone streams a `gemini --acp` response powered by your Gemini Pro plan, while existing Nginx apps and host files stay isolated.

### Phase 2 — Interactive ACP Approvals & Mobile Resilience
- Bridge ACP `session/request_permission` and `--approval-mode=plan` to PWA **Plan vs. Execute Mode** and inline **Permission Cards**.
- Add **Structured Question Cards** and Layer 2 canonical `realpath` scope enforcement per session.
- Wire up SQLite monotonic event IDs + client `IndexedDB` `lastEventId` persistence + SSE replay so iOS app kills/locks resume gaplessly.
- **Done looks like**: Agent proposes a plan, pauses on file edits or commands for one-tap approval, asks structured questions, and survives iOS backgrounding/restarts without losing state.

### Phase 3 — Multi-Repo Scoping, Document Library, Diffs & GitHub Broker
- Add multi-repo (`gomoku`, `english-app`, `wogi-ruby`, `system-relay-agent`) and `/workspace/context` selector per session.
- Build the **Document Library (`uploaded_documents`)**: validated upload pipeline into `originals/` (`:ro`), SQLite FTS5 search, session attachment picker, and `.md`-only living `notes/` with host-brokered diff approval + automatic local Git snapshots.
- Build host-side Git Inspector feeding a mobile-friendly diff viewer (unified on iPhone, split option on iPad) with per-file revert.
- Add host-side **GitHub Action Broker** (using Fine-Grained GitHub PAT) for approval-gated `git commit`, `git push`, and PR/issue actions across any legitimate repo in `/workspace/repos`.
- **Done looks like**: You can switch repos, manage original PRDs and Git-tracked `.md` notes, review every diff on iPad/iPhone, revert files, and tap to commit/push to GitHub.

### Phase 4 — iOS/iPadOS PWA Polish & Web Push Notifications
- Configure PWA manifest, icons, safe-area insets, virtual keyboard handling, Service Worker caching, and **"New version ready — Refresh"** update banner.
- Implement VAPID `web-push` notifications (from the host Relay to Apple APNs) when the agent pauses for permission/input or completes a turn while disconnected.
- Polish iPad split-pane workspace and iPhone bottom-sheet ergonomics.
- **Done looks like**: Installed on iPad/iPhone Home Screens, wakes you via lock-screen notification when review is needed, and refreshes smoothly whenever SSH CI/CD rolls out a new build.

---

## 8. Decisions & Remaining Open Items

### Decided
- **Agent Runtime**: **Gemini CLI (`gemini --acp`)** inside Docker, backed by your Gemini Pro subscription + Google-only Outbound Allowlist Proxy.
- **Server & Proxy**: **Oracle Cloud Ubuntu (20 GB RAM, 200 GB storage)** with existing **Nginx** untouched on `:80`/`:443` and Relay exposed solely via `tailscale serve --https=8443`.
- **Docker Engine**: Installed on the Oracle Cloud Ubuntu server.
- **Auth**: Zero-password **Tailscale identity header** (`Tailscale-User-Login`) for PWA → Relay, plus host-only **Fine-Grained GitHub PAT** for solo multi-repo Git push/PRs.
- **Document Library (`uploaded_documents`)**: Split into immutable `originals/` (`:ro` forever for PRDs/PDFs/docs) and Markdown-only `notes/` (host-brokered diff approval + local Git commits reusing the repo diff/revert UI).
- **Issue Tracker & Repo Setup (`/setup-matt-pocock-skills`)**: Complete (`AGENTS.md`, `docs/agents/*`, GitHub repo `kp8997/system-relay-agent`, and all 5 default triage labels created).
- **CI/CD & Two-Copy Isolation (Pulled Forward into Phase 1.5)**: Working source in `/srv/agent-workspace/repos/system-relay-agent`, live deployed Relay in `/opt/system-relay-agent`, persistent SQLite in `/var/lib/system-relay-agent/`, deployed over **SSH** via GitHub Actions (`ci.yml` + `deploy.yml`) with native on-host builds and `/api/health` rollback.

### Remaining Pre-Flight Check (Covered by `deploy/bootstrap-oracle-host.sh`)
1. **Oracle Cloud One-Time Bootstrap & Secrets**: Run `deploy/bootstrap-oracle-host.sh` (which detects `uname -m` automatically for native builds), set `ALLOWED_TAILSCALE_USER` in `/etc/system-relay-agent/relay.env`, add `DEPLOY_HOST`/`DEPLOY_USER`/`DEPLOY_SSH_KEY` GitHub secrets, and complete one-time Gemini OAuth login.
