# 28 — Relay diagnostics and safe actions broker

Status: proposed (2026-12-02). Builds on plans 22 (chat autonomy) and 23 (sandbox workbench, egress gate).

## Problem

Sandboxed agents cannot inspect live relay state or re-run checks on their own:

1. **No visibility into `relay.db` or container logs.** Agents cannot read task runs, `verification_jobs` step outputs/errors, `verification_media` metadata, session history, or `system-relay-app` / `system-relay-proxy` / verification container logs. When a task or verification fails, the agent has to ask the user to click through **Library → Tasks** or **Monitor** and paste errors back.
2. **No way to trigger verification or retry repo tasks.** After fixing a bug in a repository, an agent cannot trigger the real verification pipeline (`relay-verify`) or re-run/stop a repo task to verify its fix end-to-end.

Granting raw host mounts (`relay.db` or `/var/run/docker.sock`) inside sandboxes would break the sandbox security model. Instead, the relay itself acts as a **broker** over a dedicated, identity-authenticated Unix socket.

## Security model (invariants kept)

1. **Never mount `relay.db` into sandboxes.**
   - `relay_settings` holds `vapid_private_key`, `push_subscriptions` holds Web Push `endpoint`/`p256dh`/`auth`, `egress_host_grants` and `repo_sandbox_approvals` hold security approvals, and `sessions`/`messages`/`events` span every repository.
   - Cross-container SQLite access also risks WAL/SHM corruption.
2. **Never mount `/var/run/docker.sock` into sandboxes.** Socket access is equivalent to root on the host VM.
3. **Dedicated Unix socket volume, isolated from `egress_control`.**
   - A new Docker volume `agent_broker` (`system-relay-agent-broker`) is mounted `:rw` into `relay` at `/run/relay-broker` and `:ro` into sandboxes at `/run/relay-broker:ro` (socket mode `0o666`, matching the `egress_control:/run/relay-egress:ro` pattern in `deploy/docker-compose.prod.yml` and `src/server/egressGate.ts`).
   - Completely separate from `egress_control` so a sandbox can never connect to `/egress/check`.
4. **Per-session HMAC identity.**
   - At startup, `loadServerConfig()` generates a fresh 32-byte random `broker.secret` (distinct from `egress.secret`).
   - Each sandbox receives `RELAY_BROKER_SOCKET=/run/relay-broker/broker.sock` and `RELAY_BROKER_TOKEN=<sessionId>:<hmac>` via environment variable forwarding (never argv, matching `GH_TOKEN` in `src/server/sandboxLauncher.ts`).
   - Verified server-side with `crypto.timingSafeEqual`. Verification containers do not receive `RELAY_BROKER_TOKEN` or mount the broker socket.
5. **Server-side enforcement only.** The `relay-ctl` CLI is an untrusted convenience wrapper; every authentication, repo-scope, autonomy-ceiling, redaction, prompt-gating, and rate-limit check executes in the relay process.
6. **Server-side secret redaction (`src/server/redactor.ts`), fail-closed.**
   - Applied to every returned log line, message excerpt, error string, and verification step output.
   - Scrubs:
     - `Authorization`, `Bearer`, `Cookie`, `Set-Cookie`, and `X-Api-Key` headers/values;
     - known token formats (`ghp_`, `github_pat_`, `gho_`, `ghs_`, `sk-`, `AIza`, PEM private key blocks, proxy URL credentials `http://<id>:<token>@`);
     - exact values of sensitive relay process secrets (`GITHUB_PAT`, `SANDBOX_GH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_API_KEY`, `AGY_OAUTH_TOKEN_B64`, `GOOGLE_DRIVE_CLIENT_SECRET`, `GOOGLE_DRIVE_REFRESH_TOKEN`, `VERIFY_PASS`, `RELAY_VAPID_PRIVATE_KEY`, and in-memory `egress.secret` / `broker.secret`).
   - **Fail-closed:** if redaction throws, the broker returns `500` and never sends unredacted text (matching plan 25's redaction rule).
7. **Hard-blocked operations (never exposed on the broker):**
   - Reading or editing secrets (`relay_settings` secret keys, `push_subscriptions`, `.env`, OAuth/Drive credentials).
   - Mutating security policies (`egress_host_grants`, `repo_sandbox_approvals`, `relay_broker_grants`, `.relay/sandbox.Dockerfile` / `.relay/services.json` approvals, session `autonomy`).
   - Deleting any data (sessions, tasks, documents, artifacts, notes, media).
   - Network/host actions leaving the machine (`git push`, `gh pr`, arbitrary Docker API calls, container restarts/deploys).
   - Accessing or acting on a *different* repo's tasks, or escalating into a higher-autonomy task.

## Three-tier capability & authorization model

### Tier A — Repo-scoped reads (automatic)

Available automatically to any session, strictly scoped by the calling session's `repoName`:

- **Repo sessions (`session.repoName !== null`):** read tasks & `task_runs`, `verification_jobs` (step names, status, command output, exit errors, and `verification_media` metadata), and recent sessions/messages/approvals belonging to `session.repoName`.
- **Context-only sessions (`session.repoName === null`):** may read only their own session, its verifications (if any), and its messages; cross-session reads are denied (`403`).

### Tier B — Safe repo actions (same-repo, autonomy-gated + rate-limited)

All actions require an active `session.repoName` (`403` for context-only sessions) and operate only on the calling session or tasks belonging to the same `repoName`:

| Action | Behavior & Guardrails |
| --- | --- |
| `verify run` | Enqueues a verification job (`screenshots` or `video`) for the calling session via the same `verificationRunner.enqueue(...)` path as `POST /api/sessions/:id/verify`. Rejects `409` if a verification job is already `queued` or `running` for that session/repo. Rate-limited (e.g. 30 s cooldown, max 10/hour per session). |
| `task run <taskId>` | Triggers `taskRunner.runAgain(taskId)` for a task strictly matching `task.repo === session.repoName` (`403` on mismatch). Rejects `409` if already running (`taskRunner.isRunning`). **Autonomy ceiling check:** refuses (`403`) if the task's autonomy exceeds the calling session's autonomy (`ask < auto < full`, mapping task `auto_edits` to `auto`), preventing privilege escalation. Rate-limited (max 5/10 min per session). |
| `task stop <taskId>` | Calls `taskRunner.stop(taskId)` for a task strictly matching `task.repo === session.repoName` (`403` on mismatch). |

**Interaction with `pathGuard.ts`, `autonomy.ts`, and `Ask first` anti-bypass:**

- In `src/server/pathGuard.ts`:
  - Clean single-command read-only `relay-ctl` invocations (no shell chaining `;`, `&&`, `||`, `|`, redirection, or `$(...)` / backticks, matching `isReadOnlyGitCommand`) classify as **Tier 0 (`read`)** so Tier A reads run smoothly even in `Ask first`.
  - Clean `relay-ctl verify run`, `relay-ctl task run <id>`, and `relay-ctl task stop <id>` classify as **Tier 1 (`write`)** so they auto-run in `Auto` / `Full auto` (and task `full`), and prompt in `Ask first`.
  - Chained/obfuscated shell commands containing `relay-ctl` follow normal Tier 1/2 classification.
- **Anti-bypass for `Ask first`:** an agent inside `Ask first` could bypass ACP `relay-ctl` classification by calling the Unix socket directly from `node` or `curl` inside another shell command. Therefore, on every Tier B `POST` request:
  - When effective autonomy (`autoApproves` for the session/task) allows the action, execute immediately.
  - When effective autonomy does **not** allow it (`Ask first`), the broker checks whether a clean ACP `relay-ctl` approval for that action was granted in the current turn (or a matching `broker:actions` session grant exists). If not, the broker holds the request (up to `120 s`) and raises a Tier 1 approval prompt in the UI before executing, preventing unapproved raw-socket calls while avoiding double prompts when the user already approved `relay-ctl`.

### Tier C — Relay-wide & admin diagnostics (`admin_read`)

Allows cross-repo visibility and host/relay container diagnostics:

- **Container logs (`GET /broker/logs`):**
  - Strictly limited to allowlisted targets: `system-relay-app`, `system-relay-proxy`, and containers labeled `system-relay.verification=1` (added to `verificationRunner` `buildContainer` in `app.ts` in PR C) or `system-relay.storage-helper=1` (`STORAGE_HELPER_LABEL`).
  - Never allows reading logs from arbitrary host containers or other sessions' agent sandboxes.
  - Docker's 8-byte multiplexed log framing (`stdout`/`stderr`) is demuxed server-side before redaction; capped at `tail <= 1000` lines and `128 KB` response body.
- **Server Monitor snapshot (`GET /broker/monitor`):** combines `serverMetricsCollector.snapshot()`, `repoImageService.statuses()`, and `repoServices.statuses()`.
- **Backup & storage status (`GET /broker/backups`):** storage health, last backup summary, and recent `storage_jobs` rows (no OCI/bucket credentials or keys).
- **Provider status & quota (`GET /broker/providers`):** non-secret provider summaries, warm pool counts, and quota/limit snapshots from `providerControl` (never raw OAuth tokens).
- **Cross-repo queries (`?all=1`):** lifts the `repoName` filter on `GET /broker/tasks`, `GET /broker/verifications`, and `GET /broker/sessions`.

**Authorization order (server-side, evaluated per request):**

1. **`RELAY_BROKER_ADMIN_REPOS` allowlist:** if `session.repoName` is listed in `RELAY_BROKER_ADMIN_REPOS` (comma-separated repo names validated with `assertValidRepoName`, default empty), `admin_read` is immediately allowed.
2. **Existing DB / in-memory grants:** allowed if `relay_broker_grants` has `(repo_name = session.repoName, scope = 'admin_read')`, or `session_approved_tools` has `broker:admin_read`, or an active 10-minute `Allow once` grant exists.
3. **Interactive Tier 2 approval prompt:** otherwise, hold the request (up to `120 s`, max 3 open broker prompts per session, session-level deny memory — mirroring `src/server/egressGate.ts`) and emit a Tier 2 approval (`detail.kind = "relay_broker"`, `scope = "admin_read"`) offering:
   - `Approve` (Allow once — 10 min for this session)
   - `Approve for Session` (`session_approved_tools` key `broker:admin_read`)
   - `Always for <repoName>` (`relay_broker_grants` row for `(repoName, 'admin_read')`, when `session.repoName !== null`)
   - `Deny`
   - **Autonomy (`Auto` / `Full auto`) never auto-approves Tier C prompts.**

## Broker HTTP-over-Unix-Socket API

Every request requires `Authorization: Bearer <sessionId>:<hmac>` over `/run/relay-broker/broker.sock`. All JSON and log payloads pass through `redactor.ts` before serialization. Every request writes an entry to `broker_audit`.

| Method & Path | Tier | Query / Body | Response / Error Codes |
| --- | --- | --- | --- |
| `GET /broker/health` | A | — | `200` `{ ok, sessionId, repoName, autonomy, adminGranted }` |
| `GET /broker/tasks` | A / C | `?state=&limit=&all=1` | `200` `{ tasks }` (`all=1` requires Tier C) |
| `GET /broker/tasks/:id` | A / C | — | `200` `{ task, runs }` / `403` cross-repo without Tier C / `404` |
| `GET /broker/verifications` | A / C | `?sessionId=&limit=&all=1` | `200` `{ jobs }` (`all=1` requires Tier C) |
| `GET /broker/verifications/:id` | A / C | — | `200` `{ job, media }` (metadata only, redacted steps/error) |
| `GET /broker/sessions` | A / C | `?limit=&all=1` | `200` `{ sessions }` |
| `GET /broker/sessions/:id/messages` | A / C | `?limit=50` | `200` `{ session, messages, approvals }` |
| `POST /broker/verify/run` | B | `{ kind?: "screenshots" \| "video" }` | `202` `{ job }` / `403` / `409` active job / `429` rate limit |
| `POST /broker/tasks/:id/run` | B | — | `202` `{ task }` / `403` cross-repo or autonomy ceiling / `409` running / `429` |
| `POST /broker/tasks/:id/stop` | B | — | `200` `{ task }` / `403` cross-repo / `404` |
| `GET /broker/logs` | C | `?target=app\|proxy\|verify\|<name>&tail=200&since=...` | `200` `{ container, lines }` / `403` disallowed target or denied / `500` redaction error |
| `GET /broker/monitor` | C | — | `200` `{ metrics, repoImages, repoServices }` |
| `GET /broker/backups` | C | `?limit=20` | `200` `{ status, jobs }` |
| `GET /broker/providers` | C | — | `200` `{ providers }` |

Common error responses: `401` invalid/missing HMAC token, `403` denied / scope violation / autonomy ceiling, `404` resource not found, `409` already running, `429` rate limited, `500` redaction failure (fail-closed) or internal error.

## CLI (`docker/relay-ctl.mjs`) and managed skill

- **CLI:** Pure Node 22 script (`docker/relay-ctl.mjs`, copied to `/usr/local/bin/relay-ctl` with `0755` in `docker/sandbox.Dockerfile`, zero new dependencies). Uses `node:http` over `RELAY_BROKER_SOCKET` with `RELAY_BROKER_TOKEN`. Supports `--json` on every subcommand:
  - `relay-ctl status`
  - `relay-ctl tasks [--all] [--state <state>] [--limit N]`
  - `relay-ctl task <taskId>`
  - `relay-ctl task run <taskId>`
  - `relay-ctl task stop <taskId>`
  - `relay-ctl verifications [--all] [--limit N]`
  - `relay-ctl verification <jobId>`
  - `relay-ctl verify run [--video]`
  - `relay-ctl sessions [--all] [--limit N]`
  - `relay-ctl session <sessionId> [--limit N]`
  - `relay-ctl logs [app|proxy|verify|<container>] [--tail N] [--since <duration>]`
  - `relay-ctl monitor`
  - `relay-ctl backups`
  - `relay-ctl providers`
- **Built-in skill (`src/server/builtinSkills.ts`):** Add a `relay-diagnostics` managed skill (`relay-managed: true`, `relay-version: 1`) installed into `skillsRoot` alongside `verify-feature`, so both Antigravity (`agy`) and Claude Code (`claude`) discover `relay-ctl` automatically instead of asking the user to copy errors from the UI.

## Database, config, Docker & UI changes

### SQLite (`src/server/db.ts`)

- **`relay_broker_grants`:**
  ```sql
  CREATE TABLE IF NOT EXISTS relay_broker_grants (
    repo_name TEXT NOT NULL,
    scope TEXT NOT NULL,
    granted_at TEXT NOT NULL,
    PRIMARY KEY (repo_name, scope)
  );
  ```
- **`broker_audit`:**
  ```sql
  CREATE TABLE IF NOT EXISTS broker_audit (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    repo_name TEXT,
    action TEXT NOT NULL,
    scope TEXT NOT NULL,
    outcome TEXT NOT NULL,
    detail_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL
  );
  ```
  (Pruned automatically by retention window, e.g. 30 days, to keep `relay.db` bounded.)
- **Generalized repo approvals:** Update `resolveApprovalTx` in `src/server/db.ts` and `POST /api/sessions/:id/approvals/:approvalId` in `src/server/app.ts` so `approve_repo` supports both `detail.kind === "network_host"` (`egress_host_grants`) and `detail.kind === "relay_broker"` (`relay_broker_grants`).

### Config & Docker (`src/server/config.ts`, `deploy/docker-compose.prod.yml`, `deploy/.env.production.example`)

- `RELAY_BROKER_SOCKET`: socket path inside `relay` (default `/run/relay-broker/broker.sock` in compose; empty disables the broker server and fails closed).
- `SANDBOX_BROKER_VOLUME`: Docker volume mounted `:ro` at `/run/relay-broker` inside sandboxes (default `system-relay-agent-broker` in compose; `off` disables mount).
- `RELAY_BROKER_ADMIN_REPOS`: comma-separated repo names auto-granted `admin_read` (default empty; validated via `assertValidRepoName`; `.env.production.example` documents `RELAY_BROKER_ADMIN_REPOS=system-relay-agent`).

### Relay HTTP API & PWA UI (`src/server/app.ts`, `src/web/InteractiveCards.tsx`, `src/web/MonitorView.tsx`)

- `GET /api/broker-grants` → `{ grants: BrokerGrantRecord[], envAdminRepos: string[] }`.
- `DELETE /api/broker-grants/:repoName/:scope` → revokes a DB repo grant.
- `InteractiveCards.tsx`: extend `PermissionCard` / `approvalSessionOption` to recognize `approval.detail.kind === "relay_broker"` (matching `network_host` so `Allow once`, `Allow for Session`, `Always for <repoName>`, and `Deny` render cleanly).
- `MonitorView.tsx`: add a **"Relay access"** card alongside **"Allowed hosts"**, listing `.env`-configured `RELAY_BROKER_ADMIN_REPOS` (read-only badge) and persisted DB grants (with a **Remove** button calling `DELETE /api/broker-grants/:repoName/:scope`).

## Delivery

| PR | Scope |
| --- | --- |
| **A (this branch)** | `ai_plan/28_relay_diagnostics_and_actions_broker.md` design spec for review. |
| **B** | `src/server/redactor.ts`; `src/server/relayBroker.ts` (HMAC identity, Unix socket server, Tier A repo-scoped reads, `broker_audit`); `config.ts` & `sandboxLauncher.ts` broker socket/token wiring; `docker/relay-ctl.mjs` + `docker/sandbox.Dockerfile`; `deploy/docker-compose.prod.yml` & `deploy/.env.production.example`; `pathGuard.ts` Tier 0/1 `relay-ctl` rules; `builtinSkills.ts` `relay-diagnostics` skill; unit + integration tests. |
| **C** | `relay_broker_grants` table + generalized `resolveApprovalTx`; Tier C endpoints (`/broker/logs` with Docker multiplexed stream demux and `system-relay.verification=1` / `STORAGE_HELPER_LABEL` allowlist, `/broker/monitor`, `/broker/backups`, `/broker/providers`, `?all=1`); `RELAY_BROKER_ADMIN_REPOS`; `InteractiveCards.tsx` broker prompt card; `/api/broker-grants` + `MonitorView.tsx` "Relay access" card; tests. |
| **D** | Tier B safe repo actions (`/broker/verify/run`, `/broker/tasks/:id/run`, `/broker/tasks/:id/stop`); autonomy ceiling enforcement; `Ask first` anti-bypass prompt gating; per-session rate limiting; end-to-end tests. |

## Testing

- **Identity & fail-closed:** missing/forged/mismatched HMAC tokens return `401`; disabled `RELAY_BROKER_SOCKET` does not mount socket or expose endpoints.
- **Repo scoping:** session in Repo A cannot read Repo B's tasks, verifications, or sessions (`403`) without `admin_read`; context-only session cannot read other sessions.
- **Redactor:** strips `Authorization`/`Bearer`/`Cookie`, GitHub/Anthropic/Google tokens, PEM keys, proxy URL credentials, and exact relay secret env values; throwing inside redactor fails closed with `500`.
- **Logs allowlist:** allows `system-relay-app`, `system-relay-proxy`, `system-relay.verification=1`, and `system-relay.storage-helper=1`; demuxes Docker frames cleanly; refuses arbitrary container names or other sessions' sandboxes (`403`); enforces `tail` and byte caps.
- **Tier C grants:** repo listed in `RELAY_BROKER_ADMIN_REPOS` succeeds without prompting; non-admin repo triggers Tier 2 `relay_broker` prompt that `Auto` / `Full auto` never auto-approves; `Allow once` expires after 10 min, `Allow for Session` stays in `session_approved_tools`, `Allow for <repo>` persists in `relay_broker_grants`, `Deny` remembers for session, and `DELETE /api/broker-grants/:repo/:scope` revokes it.
- **Tier B safety & anti-bypass:** `verify run` rejects concurrent jobs (`409`) and enforces cooldown (`429`); `task run` rejects cross-repo tasks (`403`), rejects running tasks (`409`), and enforces autonomy ceiling (`ask`/`auto` cannot start a `full` task -> `403`); raw-socket `POST` under `Ask first` without ACP approval prompts instead of bypassing; clean ACP `relay-ctl` approval does not double-prompt.
- **Path Guard:** clean `relay-ctl status|tasks|verifications|logs|monitor` classify as Tier 0 (`read`), clean `relay-ctl verify run|task run|task stop` classify as Tier 1 (`write`), and chained/subshell invocations fall back to standard shell rules.

## Decided

- **Scope (user, 2026-12-02):** Option 2 (brokered diagnostics + safe repo actions), plus `RELAY_BROKER_ADMIN_REPOS` in `.env` so trusted repos (such as `system-relay-agent`) can read relay-wide diagnostics without repeated prompts.
- **Process (user, 2026-12-02):** Spec first on a dedicated PR/branch (`docs/plan-28-relay-diagnostics-broker`), then implement Option 2 after review.

## Open questions (before PR B)

1. **Autonomy ceiling behavior on `task run`:** when an `Auto` chat session runs `relay-ctl task run <id>` for a `full`-autonomy task, should the broker return a hard `403`, or hold for an explicit Tier 2 user confirmation? (Spec defaults to hard `403` for simplicity and strict non-escalation.)
2. **Default rate limits:** confirm `verify run` cooldown (`30 s`, max `10/hour`) and `task run` limit (`5/10 min`) fit normal debugging loops.
3. **Verification logs target:** `verificationRunner` (`src/server/app.ts`) currently creates `--rm` verification containers without a Docker `--label`. PR C proposes adding `--label system-relay.verification=1` (and keeping/identifying the job ID via label) so `relay-ctl logs verify` can find the active or most recent verification container cleanly — confirm if short-lived `--rm` containers also need a brief retention or if `verification_jobs.steps_json` / `error` (already in Tier A) covers finished runs while `logs verify` tails live ones.
