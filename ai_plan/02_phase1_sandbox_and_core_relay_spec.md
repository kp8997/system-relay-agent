# Phase 1 Spec: Hardened Sandbox, Allowlist Proxy & Core Relay

## Problem Statement

I host multiple Git repositories and live web applications behind Nginx on a headless Oracle Cloud Ubuntu server, and I want to interact with a Gemini coding agent against those source repositories directly from my iPad and iPhone without exposing any public endpoints, paying extra per-token API fees on top of my Gemini Pro subscription, or risking the agent reading or damaging anything outside the designated workspace directory.

## Solution

Deliver the foundational vertical slice of System Relay Agent: a private Tailscale-served web application backed by a single host Node.js Relay service, a SQLite session and event log, a Google-only outbound allowlist proxy, and a hardened multi-arch Docker sandbox running Gemini CLI in ACP mode (`gemini --acp`). By the end of Phase 1, opening the app over Tailscale from an iPad or iPhone lets me pick a mounted Git repository, send a prompt, and watch a Gemini Pro-backed response stream live via SSE—while the agent container stays strictly trapped inside the workspace mounts and blocked from touching host secrets or existing live Nginx applications.

## User Stories

1. As a solo developer on iPad or iPhone, I want to access the Relay web UI over a private Tailscale HTTPS endpoint on a dedicated port, so that no public internet ports are opened and existing Nginx sites remain untouched.
2. As the sole Tailnet owner, I want the Relay server to authenticate every request against my allowlisted `Tailscale-User-Login` identity header, so that unauthorized callers cannot access sessions or trigger agent turns even locally.
3. As a user opening the PWA, I want to see the live health and sandbox readiness status immediately upon loading, so that I know the Relay, database, and runtime boundary are operational before sending a prompt.
4. As a developer with multiple codebases in my workspace, I want to list available Git repositories inside the configured workspace repositories root and select one for a session, so that each conversation stays scoped to a single repository.
5. As a mobile user, I want to create a new session or reopen an existing session stored in SQLite, so that my conversation history persists across browser reloads and Relay restarts.
6. As a user asking questions about a repo, I want to submit a prompt from the PWA and watch the assistant's response stream in real time over SSE, so that I receive immediate feedback without refreshing.
7. As a mobile user prone to connection drops, I want every streamed token and turn event persisted in SQLite with a sequential monotonic integer ID and emitted on the SSE `id` field, so that the event stream has an auditable ordered history ready for gapless replay.
8. As a Gemini Pro subscriber, I want the Relay to drive `gemini --acp` over JSON-RPC 2.0 stdio inside the sandbox using a persistent OAuth credential volume, so that turns consume my existing Gemini Pro plan instead of requiring separate per-token API billing.
9. As a security-conscious server owner, I want the agent container to see only three explicit workspace mounts—editable repositories (`rw`), read-only context (`ro`), and read-only uploaded documents (`ro`)—so that host configs, Nginx setups, SSH keys, and other hosted applications do not exist inside the agent's filesystem namespace.
10. As a server owner, I want the agent container to run as a dedicated non-root user with a read-only root filesystem, dropped Linux capabilities, and a bounded temporary filesystem, so that container processes cannot escalate privileges or persist malware in system directories.
11. As a server owner running multiple live apps on the same Ubuntu host, I want the container attached only to an internal Docker network whose sole egress is an outbound allowlist proxy restricted to Google Gemini and OAuth endpoints, so that code run by the agent cannot probe localhost services or exfiltrate workspace files to arbitrary internet hosts.
12. As a server owner guarding against DNS rebinding and SSRF inside the proxy, I want the outbound allowlist proxy to reject loopback, link-local, RFC1918 private, and Tailscale CGNAT IPs even when resolved from hostnames, so that an allowlisted or spoofed DNS record cannot route traffic back into host or tailnet services.
13. As a host administrator sharing one server with `gomoku`, `english-app`, and `wogi-ruby`, I want strict CPU, memory, swap, and PID caps on both the Docker sandbox and the host Relay service, so that a runaway agent process cannot starve or OOM-kill live production apps.
14. As a developer planning self-hosted improvements, I want the live deployed Relay binary and its persistent SQLite database separated from the editable workspace repositories directory, so that future mid-turn edits to the source repo never crash the active Relay server.
15. As a developer running automated tests locally and in CI, I want the Relay tested end-to-end against real HTTP/SSE endpoints and a real SQLite database using a deterministic fake ACP stdio process, so that session persistence, auth enforcement, and SSE framing are verified without live Gemini OAuth credentials.
16. As an infrastructure maintainer, I want an automated proxy test suite and an automated Docker isolation verification script, so that any regression in network allowlisting, mount read/write permissions, or host invisibility fails immediately.
17. As an Oracle Cloud user who may run ARM64 Ampere or x86_64 hardware, I want the sandbox container image built to support both `linux/arm64` and `linux/amd64`, so that the sandbox runs natively without architecture mismatches.
18. As a user troubleshooting a failed or denied turn, I want runtime, auth, and proxy failures surfaced clearly in the SSE stream and UI rather than hanging silently, so that I always know why a request stopped.
19. As a server owner performing initial host provisioning, I want repeatable host deployment templates and setup instructions covering the separated runtime directory, persistent database directory, workspace directories, `systemd` unit, one-time Gemini OAuth login, and `tailscale serve` proxy, so that I can verify the full system live from my iPad and iPhone.

## Implementation Decisions

- **Architecture & Process Split**:
  - Run a single host Node.js TypeScript service (`RelayServer`) bound strictly to loopback, paired with an embedded SQLite database (`SessionStore`) stored in a persistent host data directory separate from both the deployed application binaries and the editable workspace directory.
  - Run `gemini --acp` inside a hardened Docker container (`SandboxLauncher`) connected exclusively to an internal Docker network with egress routed through a dedicated host/sidecar `OutboundAllowlistProxy`.
  - Expose the host Relay privately via `tailscale serve` on dedicated HTTPS port 8443 while leaving existing Nginx listeners untouched.
- **Core Modules & Interfaces**:
  - `TailscaleAuthGuard`: Middleware validating that every protected request carries a matching `Tailscale-User-Login` header matching the configured sole-owner Tailscale login (with an explicit dev-mode override flag disabled in production). Rejects missing or mismatched identities with HTTP 401/403.
  - `SessionStore`: SQLite persistence layer managing sessions (selected repository name, creation/update timestamps), user and assistant messages, and an append-only events table with autoincrementing integer IDs scoped for SSE emission.
  - `AgentRuntime` (ACP Adapter): Uniform runtime interface backed by a JSON-RPC 2.0 `stdio` client speaking `session/new` and `session/prompt` and consuming streaming `session/update` notifications. Supports swapping the spawned command between a local deterministic Fake ACP script (for tests) and `SandboxLauncher` spawning `gemini --acp` inside Docker.
  - `SandboxLauncher`: Builds and manages hardened `docker run` / `docker exec` invocations enforcing non-root UID/GID (`relay-agent`), read-only root filesystem with size-capped `tmpfs`, `--cap-drop=ALL`, `--security-opt=no-new-privileges`, memory/swap/CPU/PID cgroup limits, `--internal` network attachment, HTTP/HTTPS proxy environment configuration, a dedicated persistent Gemini OAuth credential volume, and explicit bind mounts for repositories (`rw`), context (`ro`), and uploaded documents (`ro`).
  - `OutboundAllowlistProxy`: HTTP and HTTPS `CONNECT` forward proxy validating target hostnames against an explicit Google Gemini/OAuth allowlist (`generativelanguage.googleapis.com`, `oauth2.googleapis.com`, `accounts.google.com`, `cloudcode-pa.googleapis.com`, and explicitly configured Gemini CLI auth/API subdomains). Performs DNS resolution before dialing and rejects any loopback, link-local, multicast, unspecified, RFC1918 private, or Tailscale CGNAT IP addresses.
  - `RelayPWA`: Minimal React + Vite + TypeScript + Tailwind PWA shell providing repository selection from `/api/repos`, session creation/listing, message submission, live streaming SSE output rendering, and health/connection status indicators.
- **API & Event Contracts**:
  - `GET /api/health`: Returns Relay readiness, runtime mode, and database connectivity status.
  - `GET /api/repos`: Lists valid Git repositories discovered as direct children under the configured workspace repositories root, rejecting traversal attempts outside that root.
  - `GET /api/sessions` and `POST /api/sessions`: Lists existing sessions and creates a new session bound to a validated repository name.
  - `GET /api/sessions/:id` and `GET /api/sessions/:id/events`: Fetches session metadata/messages and opens a persistent `text/event-stream` SSE channel emitting JSON payloads tagged with monotonic `id: <eventId>` lines.
  - `POST /api/sessions/:id/messages`: Persists the user message, initiates an `AgentRuntime` turn in the session's repository, records streamed deltas and completion/error events in SQLite, and returns the accepted turn metadata.
- **Multi-Arch & Resource Guardrails**:
  - Container build definitions target both `linux/arm64` and `linux/amd64`.
  - Host `systemd` service template enforces `MemoryMax` and `CPUQuota`, binds only to loopback, runs under the dedicated `relay-agent` user, and isolates runtime data from existing hosted apps.

## Testing Decisions

- **External Behavior Focus**: All automated tests exercise public HTTP/SSE endpoints, real SQLite state transitions, proxy network responses, and container boundary enforcement rather than internal helper functions or mock assertions.
- **Application Seam (HTTP/SSE + SQLite + Fake ACP `stdio`)**:
  - Integration tests boot the real `RelayServer` wired to a real temporary SQLite `SessionStore` and `TailscaleAuthGuard`, substituting only the external Gemini CLI process with a deterministic Fake ACP `stdio` child process speaking real JSON-RPC 2.0 (`session/new`, `session/prompt`, `session/update`).
  - Verifies auth rejection (missing/wrong header), repo discovery scoping, session creation/reloading, prompt submission, SSE event streaming with sequential integer IDs, persistence across turns, and runtime error propagation.
- **Allowlist Proxy Seam**:
  - Real integration tests against `OutboundAllowlistProxy` verifying that allowlisted Google endpoints succeed (or reach TLS handshake/upstream test double), while arbitrary external domains, raw IPs, `127.0.0.1`, private RFC1918 ranges, Tailscale CGNAT IPs, and hostnames resolving to loopback/private IPs are blocked with 403.
- **Docker Sandbox Isolation Seam**:
  - Automated Docker smoke verification script run against the built container image verifying: non-root execution UID, failure when attempting to write to the root filesystem, success writing inside the repositories mount, rejection writing to the read-only context and uploaded-documents mounts, absence of host filesystem markers outside the workspace mounts, and blocked network access to host loopback and non-allowlisted destinations.
- **PWA Frontend Verification**:
  - Component/UI tests against mocked or local test server responses verifying auth/error display, repository picker, session switching, prompt submission, and incremental rendering of streamed SSE chunks.
- **Prior Art / Baseline**: This is a greenfield repository with no existing test suite yet; Ticket 1 establishes the workspace test runner, TypeScript typecheck, and lint baseline used by all subsequent tickets.

## Out of Scope

- Interactive Tier-1/Tier-2 permission prompt cards (`session/request_permission` pause/resume), Plan vs. Execute mode toggle, and structured multiple-choice question cards (Phase 2).
- Client-side `IndexedDB` `lastEventId` persistence and automatic gapless reconnect replay across iOS app kills (Phase 2).
- Mid-session multi-repo switching, read-only context picker UI, Document Library upload/FTS5 search/living `.md` notes workflow, mobile Git diff viewer, per-file revert, and Fine-Grained GitHub PAT push/PR broker (Phase 3).
- Installable Service Worker offline caching, VAPID Web Push notifications to Apple APNs, PWA self-update banner, and automated GitHub Actions CI/CD deployment pipeline (Phase 4).

## Further Notes

- Architecture source of truth: `01_system_relay_agent_architecture` in `ai_plan/`.
- Target Oracle Cloud host baseline: Ubuntu server with 20 GB RAM, 200 GB storage, Docker Engine installed, and Nginx hosting `gomoku`, `english-app`, and `wogi-ruby`.
