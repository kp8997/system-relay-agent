# Phase 3 Spec: Multi-Repo Switching, Document Library, Mobile Git Diffs & GitHub Broker

- **Parent Spec Issue:** [#15](https://github.com/kp8997/system-relay-agent/issues/15)
- **Sub-Issues:** `#16`, `#17`, `#18`, `#19`, `#20`

---

## Problem Statement

With Phase 1 and Phase 2 delivered, developers can run interactive ACP sessions (`agy acp`), manage Plan vs. Execute approvals, and resume cleanly on iPad/iPhone over Tailscale. However, mobile workflows still hit key friction points:
1. You cannot switch a conversation's target Git repository mid-session (e.g., jumping from a reference repo or read-only mode into another active repo), choose which `agy` model or reasoning effort a session uses, or expose curated read-only agent skill packs inside the sandbox.
2. There is no built-in way on mobile to inspect `git status`, active branches, or line-by-line file diffs after an agent run, or revert a bad file edit in one tap.
3. Personal reference material (PDF PRDs, `.docx` specs, screenshots) cannot be uploaded from iPad/iPhone into `uploaded_documents/originals/` with full-text search, and living career/architecture Markdown notes under `uploaded_documents/notes/` lack a PWA editor, automatic local Git history, and Tier-2 approval for AI-proposed `.md` updates.
4. Committing, pushing branches, and opening GitHub Pull Requests across repositories cannot be done from mobile because the sandbox intentionally lacks GitHub credentials.

## Solution

Deliver the Phase 3 control-plane workflows while keeping **all Phase 1/2 security boundaries strictly intact** (`system-relay-sandbox` keeps `:ro` access to `uploaded_documents`, `context`, and `skills`, keeps zero `docker.sock`, zero GitHub PAT, and remains trapped behind the Google-only proxy on `system-relay-internal`):

1. **Mid-Session Repo Switching, `agy` Model Selector & Curated `:ro` Skills Mount**: Allow updating a session's target repository (or switching to/from Read-Only mode), choosing the `agy` model/effort per session, and mounting a read-only curated skills directory into the sandbox while cleanly recycling any warm session container and updating Layer 2 Path Guard boundaries.
2. **Git Inspector, Mobile Diff Viewer & 1-Tap Per-File Revert**: Inspect live `git status`, branches, and file diffs inside the trusted Relay host across any valid repo in `/workspace/repos` or living Markdown `notes/`, rendered as unified diffs on iPhone and optional split diffs on iPad with 1-tap per-file revert.
3. **Document Library (`originals/`) & SQLite FTS5 Search**: Upload validated files (`.md`, `.txt`, `.pdf`, `.docx`, `.json`, `.yaml`, `.csv`, `.png`, `.jpg`, `.webp`) from iPad/iPhone into immutable `:ro` `originals/`, verify extension + MIME/magic bytes + quotas, extract searchable text into SQLite v4 FTS5, and search/attach documents to any chat session.
4. **Living Markdown Notes (`notes/`), Local Git Snapshots & Tier-2 Note Diff Approval**: Edit `.md` notes in the PWA or approve AI-proposed `.md` diffs via Tier-2 Permission Cards; the Relay host applies approved edits, creates automatic local Git commit snapshots in `notes/`, refreshes FTS5, and exposes full diff/revert history.
5. **Host-Brokered GitHub Action Broker**: Keep a Fine-Grained GitHub PAT strictly inside the trusted Relay host to execute Tier-2 confirmation-gated `git commit`, `git push`, and Pull Request creation/updates across any legitimate repository in `/workspace/repos`.

---

## Architecture Overlay (4-Container Compose + Host Workspace)

| Layer / Component | Already Built (Phase 1 + Phase 2) | Added in Phase 3 |
| :--- | :--- | :--- |
| **Container 1: `tailscale`** | Tailnet HTTPS `:443 -> 127.0.0.1:8787`, injects `Tailscale-User-Login`, zero host ports | Unchanged |
| **Container 2: `relay`** | Hono REST + SSE API, SQLite v3, Layer 2 `realpath` Path Guard, Tier 0/1/2 approvals, `WarmAcpSessionPool` | **Document Library Manager**, **Git Inspector**, **GitHub Action Broker (PAT)**, **SQLite v4 + FTS5**, mid-session repo switching + `agy` model selector |
| **SQLite Volume (`system-relay-data`)** | `sessions`, `messages`, `events`, `approvals`, `session_approved_tools`, `questions` | **`documents`** metadata table + **`documents_fts`** FTS5 virtual table |
| **Container 3: `relay-proxy`** | Google-only HTTPS allowlist on `system-relay-internal` | Unchanged (GitHub calls stay inside trusted `relay`, never `sandbox`) |
| **Container 4: `system-relay-sandbox`** | `agy acp --stdio --disable-telemetry`, `--add-dir`, ACP `session/set_mode: plan`, `1001:1001`, `--read-only`, `--cap-drop=ALL`, NO `docker.sock` | Optional **`--model` / effort** selection + optional **`:ro` curated skills mount** |
| **`/srv/agent-workspace/uploaded_documents`** | `:ro` zone mount + basic file browser/attacher | Split into **`originals/`** (immutable uploads + FTS5) and **`notes/`** (Markdown-only `.git` snapshots + Tier-2 AI diff approval) |

```mermaid
flowchart TD
    PWA["iPad / iPhone PWA (Chat, Doc Library, Diff Viewer, Commit/PR Sheet)"]
    Nginx["Host Nginx (:80/:443 — gomoku, english-app, wogi-ruby, Untouched)"]
    GitHub["GitHub API & Git Remotes (HTTPS via Fine-Grained PAT)"]

    subgraph Compose["Docker Compose Stack (~/system-relay-agent-deploy)"]
        TS["Container 1: tailscale (tailscale_state + serve :443 -> 127.0.0.1:8787)"]

        subgraph RelayBox["Container 2: relay (network_mode: service:tailscale)"]
            RelayCore["Relay API + Layer 2 Path Guard + WarmAcpSessionPool"]
            DocMgr["NEW Phase 3: Document Library Manager (Upload, Extract, FTS5, Note Commits)"]
            GitInsp["NEW Phase 3: Git Inspector (Status, Branches, Diffs, 1-Tap Revert)"]
            GHBroker["NEW Phase 3: GitHub Action Broker (Commit, Push, PR — Host PAT Only)"]
        end

        DB["SQLite Volume (system-relay-data -> v4 + FTS5 documents_fts)"]
        Proxy["Container 3: relay-proxy (Google-Only Outbound Allowlist)"]
    end

    DockerSock["Host Docker Daemon (/var/run/docker.sock)"]
    GoogleAPI["Google Gemini & OAuth APIs (HTTPS)"]

    subgraph SandboxBox["Container 4: Warm / Per-Session Sandbox (NO docker.sock, NO GitHub PAT)"]
        Agy["system-relay-sandbox (agy acp, --model, --add-dir, 1001:1001, --read-only, --cap-drop=ALL)"]
    end

    subgraph Workspace["Host Workspace (/srv/agent-workspace)"]
        Repos["repos/* (:rw in Sandbox — active repo only)"]
        Context["context/* (:ro in Sandbox — local reference code & docs)"]
        Originals["uploaded_documents/originals/* (:ro in Sandbox | write-once Upload in Relay)"]
        Notes["uploaded_documents/notes/* (:ro in Sandbox | .md + .git snapshots in Relay)"]
        Skills["skills/* (NEW Optional :ro in Sandbox — curated agent skills)"]
    end

    OAuthVol["Volume: system-relay-gemini-oauth (:rw -> /home/relay-agent/.gemini)"]

    PWA -->|"WireGuard Tailnet HTTPS :443"| TS
    TS -->|"127.0.0.1:8787 + Tailscale-User-Login"| RelayCore
    RelayCore <--> DB
    DocMgr <--> DB
    RelayCore -->|"docker run --rm -i (warm stdio JSON-RPC)"| DockerSock
    DockerSock -->|"Spawns trapped on system-relay-internal"| Agy
    Agy -->|"HTTP/HTTPS Proxy (system-relay-internal)"| Proxy
    Proxy -->|"system-relay-egress"| GoogleAPI

    GHBroker -->|"Tier-2 Approved git push & PR REST calls"| GitHub
    GitInsp <-->|"git status / diff / checkout revert"| Repos
    GitInsp <-->|"diff / commit history / revert"| Notes
    DocMgr -->|"Validated upload + chmod 0644 (immutable)"| Originals
    DocMgr -->|"Approved edit + auto git commit"| Notes

    Agy -->|"Read / Write / Test (active repo)"| Repos
    Agy -->|"Read-Only (:ro)"| Context
    Agy -->|"Read-Only (:ro)"| Originals
    Agy -->|"Read-Only (:ro)"| Notes
    Agy -->|"Read-Only (:ro)"| Skills
    Agy <-->|"Google AI Pro OAuth tokens"| OAuthVol
```

---

## Living Markdown Notes (`notes/`) & Host-Brokered Diff Workflow

```mermaid
sequenceDiagram
    participant User as "User (iPad / iPhone)"
    participant PWA as "PWA UI"
    participant Relay as "Relay Document Manager (Host)"
    participant NotesGit as "uploaded_documents/notes (.git)"
    participant FTS5 as "SQLite FTS5 Index"
    participant Sandbox as "Sandbox agy acp (notes mounted :ro)"

    Note over User,FTS5: Path A — Manual Edit from PWA Markdown Editor
    User->>PWA: Edit career-log-2026.md & tap Save
    PWA->>Relay: PUT /api/documents/notes/career-log-2026.md
    Relay->>NotesGit: Write .md + auto git commit snapshot
    Relay->>FTS5: Update documents + documents_fts
    Relay-->>PWA: Updated note + latest commit hash

    Note over Sandbox,FTS5: Path B — AI-Proposed Note Diff (notes stays :ro in Sandbox)
    Sandbox->>Relay: Propose diff on /workspace/uploaded_documents/notes/career-log-2026.md
    Relay->>Relay: Validate path & compute unified diff preview (NO disk write yet)
    Relay-->>PWA: Tier-2 Permission Card (proposed .md diff)
    User->>PWA: Review diff & tap Approve
    PWA->>Relay: POST /api/sessions/:id/approvals/:id (approve)
    Relay->>NotesGit: Apply patch + auto git commit snapshot
    Relay->>FTS5: Re-index extracted Markdown in documents_fts
    Relay-->>PWA: Diff committed (reuses Git Diff Viewer & 1-tap Revert)
```

---

## Mobile UI Wireframes (Document Library & Diff Viewer)

### iPad Landscape (3-Pane Antigravity Control Surface)

```text
+--------------------------------------------------------------------------------------------------------+
| [≡] System Relay Agent     Target: [system-relay-agent ▾] (branch: phase-3)   Model: [Neon ▾]  ● Online |
+------------------------+----------------------------------------------+--------------------------------+
| LEFT RAIL (Collapsible)| CENTER WORKSPACE (Streaming Timeline)        | RIGHT INSPECTOR PANE           |
|                        |                                              | [Diffs] [Docs] [Commit/PR]     |
| ▸ Repos (4)            | Session: "Replicate Auth + Update Notes"     |--------------------------------|
|   ● system-relay-agent | [Plan | Execute]  [+ Attach]  [Cancel]       | DOCUMENT LIBRARY               |
|   ○ gomoku             | Attached: [notes/career-log.md ×]            | Search: [oauth tokens_______]  |
|   ○ english-app        |                                              | Filter: [All][Originals][Notes]|
|   ○ wogi-ruby          | YOU:                                         | [+ Upload File]  [+ New Note]  |
|                        | Check checkout-v2.pdf & update my notes.     |                                |
| ▸ Context (:ro)        |                                              | ▸ originals/prds/              |
|   ○ legacy/auth        | ▸ Reasoning (1.4s)  [Read checkout-v2.pdf ✓] |   📄 checkout-v2.pdf (1.8 MB)  |
|                        |                                              |      [Attach to Chat]          |
| ▾ Document Library     | +------------------------------------------+ |                                |
|   🔍 Search docs...    | | TIER 2 APPROVAL · Proposed Note Diff     | | ▸ notes/ (Git: 14 commits)   |
|   📄 prds/checkout.pdf | | notes/career-log-2026.md                 | |   📝 career-log-2026.md      |
|   📝 career-log.md     | |  - Pending Phase 3 upload design         | |      [Attach] [Edit] [Diff]  |
|                        | |  + Implemented OAuth + FTS5 Note Broker  | |                                |
| ▸ Sessions             | |  [Approve] [Deny]                        | |   📝 architecture-notes.md   |
|   ● Current chat       | +------------------------------------------+ |      [Attach] [Edit] [Diff]  |
|   ○ Context-only audit |                                              |--------------------------------|
|                        | [ Prompt about system-relay-agent... ] [Send]| QUICK NOTE EDITOR (career-log) |
|                        |                                              | [Edit Markdown] | [Preview]    |
|                        |                                              | [Save Snapshot (git commit)]   |
+------------------------+----------------------------------------------+--------------------------------+
```

### iPhone Portrait (Compact Top Bar + Bottom Sheet Drawers)

```text
+------------------------------------------+
| System Relay   [repo ▾]  [Plan|Exec]     |
| Branch: main · M:4 files  [Neon ▾] ● Ok  |
+------------------------------------------+
| Session: Checkout Refactor               |
| Chips: [originals/prd.pdf ×] [+ Attach]  |
|------------------------------------------|
| YOU: Read prd.pdf and fix retry bug.     |
| [▸ Reasoning]  [Edit retry.ts · running] |
| +--------------------------------------+ |
| | Tier 1 Approval · Edit retry.ts      | |
| | [Approve] [Approve Session] [Deny]   | |
| +--------------------------------------+ |
|------------------------------------------|
| [Ask about system-relay-agent... ] [Send]|
| [📚 Docs (FTS5)] [± Diffs (4)] [↑ Push]  |
+------------------------------------------+
        |                 |            |
        v                 v            v
  +-----------+    +------------+  +-------------------+
  | Docs Sheet|    | Diffs Sheet|  | Commit & PR Sheet |
  | - Search  |    | - Unified  |  | - Commit msg      |
  | - Upload  |    |   +/- view |  | - Push branch     |
  | - New .md |    | - 1-tap    |  | - Open PR title   |
  | - Attach  |    |   Revert   |  | - Tier 2 Confirm  |
  +-----------+    +------------+  +-------------------+
```

---

## User Stories

1. As a mobile developer on iPad or iPhone, I want to switch an existing session's target Git repository (or move between Read-Only and Repo mode) without starting over, so that I can carry conversation context cleanly across projects.
2. As an Antigravity CLI user, I want to select the `agy` model (such as Gemini 4 Neon) and reasoning effort per session in the PWA, so that I can trade off latency vs. deep reasoning on demand.
3. As a developer who curates reusable agent skills (such as `mattpocock/skills`), I want those skills mounted read-only into sandbox sessions, so that `agy acp` can follow my preferred engineering workflows without being able to alter the skill definitions.
4. As a mobile reviewer, I want to see live modified, staged, and untracked files plus the active Git branch for the current repository right inside the PWA, so that I never need SSH just to check `git status`.
5. As an iPhone user in portrait orientation, I want readable unified (`+/-`) code diffs in a bottom sheet, and on iPad landscape an optional side-by-side split view, so that reviewing AI edits feels natural on both devices.
6. As a developer catching an unintended AI change, I want to revert a single file in one tap (after confirmation) without discarding good edits in other files.
7. As a mobile user working from specs on iPad/iPhone Files, I want to upload PRDs, PDFs, screenshots, JSON/YAML specs, and text documents into `originals/`, knowing uploads are strictly validated and immutable forever.
8. As a knowledge worker with dozens of uploaded specs and notes, I want instant SQLite FTS5 keyword search across filenames and extracted document text, plus 1-tap **Attach to Chat**.
9. As a developer maintaining evolving career logs, contribution trackers, and architecture notes in `notes/`, I want a lightweight Markdown editor in the PWA that automatically commits every save as a local Git snapshot so nothing is ever lost.
10. As a user letting the AI summarize progress into my notes, I want AI-proposed `.md` note diffs surfaced as a Tier-2 Permission Card and written exclusively by the Relay host after I tap **Approve**, so the sandboxed agent never gets `:rw` write access to my Document Library.
11. As a reviewer satisfied with changes in a repo, I want to type a commit message, push the branch, and open or update a GitHub Pull Request directly from the PWA behind explicit Tier-2 confirmation—without ever exposing my Fine-Grained GitHub PAT inside `system-relay-sandbox`.

---

## Testing Decisions

1. **Seam 1 (Existing — Relay HTTP/SSE API + Real SQLite + Temp Workspace)**: Test full server workflows against real SQLite (verifying v3 -> v4 FTS5 migration) and temporary directories with real `git init` repos, `originals/`, and `notes/` Git repos—covering upload magic-byte & quota rejection, FTS5 search, auto-commit snapshots, diff/revert accuracy, mid-session repo switching, and Layer 2 Path Guard confinement.
2. **Seam 2 (Single New External Boundary — GitHub Broker Transport)**: Test `git push` against real temporary bare Git repositories on disk and inject a lightweight HTTP transport double for GitHub REST PR/issue requests, asserting Tier-2 gating, remote URL/branch validation, and zero PAT leakage without calling live GitHub in CI.
3. **Seam 3 (Existing — PWA React Integration Seam)**: Extend the `jsdom` + Testing Library harness wired to the real in-process Hono Relay app to test repo switching, model picker, Document Library search/upload/attach, Living Note editor & Tier-2 note diff approval, mobile Diff Viewer + 1-tap revert, and Commit/Push/PR confirmation flows.

---

## Ticket Breakdown & Blocking Dependencies

| Ticket | Issue | Scope Summary | Blocked By |
| :--- | :--- | :--- | :--- |
| **Phase 3.1** | [#16](https://github.com/kp8997/system-relay-agent/issues/16) | Mid-Session Repo Switching, `agy` Model Selector & Read-Only Skills Mount | None |
| **Phase 3.2** | [#17](https://github.com/kp8997/system-relay-agent/issues/17) | Git Inspector, Mobile Diff Viewer & 1-Tap Per-File Revert | None |
| **Phase 3.3** | [#18](https://github.com/kp8997/system-relay-agent/issues/18) | Document Library Uploads (`originals/`) & SQLite FTS5 Search | None |
| **Phase 3.4** | [#19](https://github.com/kp8997/system-relay-agent/issues/19) | Living Markdown Notes (`notes/`), Local Git Snapshots & Tier-2 Note Diff Approval | `#17`, `#18` |
| **Phase 3.5** | [#20](https://github.com/kp8997/system-relay-agent/issues/20) | GitHub Action Broker (Host-Only Fine-Grained PAT) for Tier-2 Commit, Push & PRs | `#17` |

## Out of Scope

- Installable PWA manifest icons, `vite-plugin-pwa` Service Worker offline asset precaching, **"New version ready — Refresh"** update banner, and VAPID Apple Web Push (`web-push` to APNs) lock-screen notifications (**Phase 4**).
- Multi-user authentication or OAuth login for multiple Tailscale users (stays solo-owner Tailscale identity auth).
