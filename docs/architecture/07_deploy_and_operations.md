# Deploy and operations

How a merged PR reaches the cloud VM, and how the running relay is kept healthy. There is no
image registry. GitHub Actions copies the source to the VM over SSH, and the VM builds every
image itself (it is an Arm64 Oracle Ampere host). If the new relay fails its health check, the
script puts the previous relay image back.

## From merge to running relay

```mermaid
flowchart TD
  PR["Pull request to master"] --> CI["ci.yml: typecheck, lint, test, build"]
  PR -->|"touches sandbox.Dockerfile"| SBX["sandbox-image.yml: arm64 build under QEMU"]
  Merge["Push to master"] --> Verify["deploy.yml verify job (same checks)"]
  Verify --> Ship["git archive HEAD, piped over SSH"]
  Ship --> Sync["Replace ~/system-relay-agent-deploy, keep .env"]
  Sync --> Script["deploy-compose.sh"]
  Script --> Tag["Tag system-relay-app:latest as :previous"]
  Tag --> BuildSbx["docker build sandbox image"]
  BuildSbx --> Up["docker compose up -d --build"]
  Up --> Health{"GET /api/health ok within 20 tries?"}
  Health -->|yes| Done["Remove :previous, prune dangling images"]
  Health -->|no| Logs["Print last 50 log lines"]
  Logs --> Roll["Tag :previous back to :latest, restart relay only"]
  Roll --> Fail["Exit 1, workflow fails"]
```

| Workflow | Runs on | Does |
| --- | --- | --- |
| `ci.yml` | PRs to `master`, pushes to `master` | `pnpm typecheck`, `lint`, `test`, `build`, then `bash -n` on the deploy scripts and a JSON parse of `tailscale-serve.json`. |
| `deploy.yml` | Pushes to `master`, manual run | Repeats the same checks, then deploys. One deploy at a time (`concurrency: deploy-cloud-compose`, queued, not cancelled). |
| `sandbox-image.yml` | PRs that change `docker/sandbox.Dockerfile`, manual run | Builds the sandbox for `linux/arm64` and checks that `agy` and `claude-agent-acp` are on the `PATH`. Nothing is pushed. |

## Images

| Image | Built from | Notes |
| --- | --- | --- |
| `system-relay-app:latest` | `docker/relay.Dockerfile` | Two stages on `node:22-bookworm-slim`. Adds the Docker CLI and runs as `relay-agent` (UID 1001). Keeps the full `node_modules`, because pruning broke backups. |
| `system-relay-proxy:latest` | `docker/proxy.Dockerfile` | `node:22-alpine`, compiles only `src/proxy`. |
| `system-relay-speech:latest` | `docker/speech.Dockerfile` | Builds whisper.cpp `v1.9.6` natively (NEON, dot-product) and bakes in the `small` model (`q8_0`) after a SHA-256 check. The first build takes a few minutes; later deploys reuse the cached layers. |
| `system-relay-sandbox:latest` | `docker/sandbox.Dockerfile` | Built by `deploy-compose.sh` before Compose, with `SANDBOX_UID`/`SANDBOX_GID`. Contains `agy`, `claude-agent-acp` (pinned version), pnpm, uv, `gh` and Playwright Chromium. |
| `system-relay-repo-<repo>-<hash>` | a repo's `.relay/sandbox.Dockerfile` | Optional, built by the relay at run time. See below. |

Only the relay image has a rollback. The proxy, speech and sandbox images are rebuilt in place and stay
on the new version even if the deploy fails.

## Setting up a host

`deploy/bootstrap-host.sh` is run once by hand on the VM. It checks Docker, creates
`/srv/agent-workspace` (repos, context, uploaded documents, skills) owned by 1001:1001, creates the
data, Gemini OAuth and Tailscale volumes, and copies `deploy/.env.production.example` to `.env`
with `DOCKER_GID` filled in. Each deploy then fixes the owner of the broker and speech socket volumes and the
ADB wallet folder.

| Where | Names |
| --- | --- |
| GitHub secrets | `SERVER_IP`, `SSH_PRIVATE_KEY` (required); `SERVER_USER` (default `ubuntu`), `SERVER_PORT` (default `22`) |
| `.env`, required | `ALLOWED_TAILSCALE_USER`; `TS_AUTHKEY` until the Tailscale state volume exists. The deploy stops if either still holds the example value. |
| `.env`, agents | `AGY_OAUTH_TOKEN_B64`, `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY` |
| `.env`, relay-only integrations | `GITHUB_PAT`, `SANDBOX_GH_TOKEN`, `GOOGLE_DRIVE_*`, `RELAY_VAPID_*`, `STORAGE_BACKEND` + `OCI_*`, `ADB_*` |

The full list with defaults is the `relay` service's `environment` block in
`deploy/docker-compose.prod.yml`.

## A graceful redeploy

Compose stops the old relay with `SIGTERM` and waits up to `stop_grace_period: 60s`. The relay
uses that time to drain.

```mermaid
sequenceDiagram
  participant C as docker compose
  participant Old as Old relay
  participant DB as relay.db
  participant New as New relay
  participant S as Sandbox

  C->>Old: SIGTERM
  Old->>Old: draining = true, task runner and backups pause
  Note over Old: up to RELAY_DRAIN_TIMEOUT_MS (30 s) for running turns
  Old->>DB: new message arrives? save it + pending_turns (kind message), reply 202 queued
  Old->>DB: turns still running: pending_turns (kind resume)
  Old->>DB: last sync of background_waits (ended turns still watching CI or a deploy)
  Old->>S: abort those turns
  Old->>Old: wait up to 10 s for them to record, then close
  Old->>S: close warm sandboxes
  C->>New: start
  New->>DB: recoverCrashedTurns, then resumePendingTurns
  New->>S: resume: continue prompt in the same agent session
  New->>S: message: start the saved turn
  New->>S: background_waits: ask the agent to check that work and report back
```

- **Drain.** `index.ts` calls `drain()` then `close()` on the first `SIGTERM` or `SIGINT`. A
  second signal exits at once. `RELAY_DRAIN_TIMEOUT_MS=0` interrupts at once.
- **Background work.** An agent can end its reply while still watching something, such as a CI run
  or this very deploy (plan 49 keeps its sandbox warm for that). Any restart stops the watch. While
  the wait is open, the session is kept in `background_waits` (updated when a turn ends, every 15 s,
  and once more in the drain). On boot each session left there gets a prompt to check the result and
  tell you how it went. This works the same after a crash, because the row was written before it
  (plans 50 and 51). Waits older than 6 hours are dropped.
- **Tasks.** Task sessions get no `pending_turns` row. The task stays `running`, and the task
  runner's `recoverAfterRestart` picks it up.
- **Crash recovery.** A crash or OOM kill leaves no `pending_turns`. On boot, the relay finds turns
  from the last hour that never ended, saves the text they had streamed, sends `turn_cancelled`, and
  sends a continue prompt. If the cut-off turn was itself a crash resume, it is not resumed again.
- **Other leftovers on boot.** Orphaned backup helper containers and half-written backup folders
  are removed. Repo service containers from before the restart are removed.

## Watching the running system

| Tool | What it gives | Who can use it |
| --- | --- | --- |
| **Monitor tab** | Host CPU, memory, swap, load and uptime from `/proc`; disk use for workspace, relay data and `/`; CPU and memory per container from the Docker API. | You, in the PWA. It polls `GET /api/server-metrics` every 5 s while visible. The server reuses a snapshot for 2 s. |
| **Monitor benchmark** | On demand: SQLite commit and read speed, document search, disk write speed on the data volume and workspace, `git status` on the largest repo, and sandbox start time. Each run is compared with the previous one, with a trend of the last 10. No model calls. | You, in the PWA (Monitor → System → Benchmark). `POST /api/benchmarks` starts a run (one at a time); the last 50 runs are kept in `benchmark_runs`. |
| `GET /api/health` | `ok` or `degraded` from a database check (`503` when degraded). | The deploy script, and anything on the tailnet. |
| `relay-ctl logs [target]` | Last lines of `app`, `proxy`, the newest `verify` container or the newest `storage` helper. Up to 1000 lines and 128 KB. Other containers, including Tailscale and other sessions' sandboxes, are refused. | An agent, after you grant `admin_read` (or the repo is in `RELAY_BROKER_ADMIN_REPOS`). |
| `relay-ctl monitor`, `backups`, `providers` | The Monitor snapshot, backup jobs, provider status and quota. | Same `admin_read` grant. |
| `relay-ctl tasks`, `verifications`, `sessions` | Recent runs and their errors. Own repo by default, `--all` needs `admin_read`. | Any agent in a repo session. |

`relay-ctl` talks to the relay broker over `/run/relay-broker/broker.sock`, using a per-session
HMAC token. Every reply is passed through the secret scrubber, and every call is written to
`broker_audit`. Sandboxes never get the Docker socket or `relay.db`.

## Per-repo sandbox images

A repo can add `.relay/sandbox.Dockerfile` to install extra tools. Because the agent can edit that
file, the relay treats it as untrusted:

- It must start with exactly `FROM <SANDBOX_IMAGE>` and may only use `RUN`, `ENV`, `ARG`, `WORKDIR`,
  `LABEL` and `USER`. No `COPY`, heredocs or parser directives. 16 KB at most.
- Each new content hash needs your approval. The build runs in the background with no build
  context (`docker build -`, 20-minute limit). The session keeps the last ready image until then.
- The tag includes the base image id, so a deploy that rebuilds the sandbox rebuilds repo images
  on the next session, with no new prompt. Once the new image is ready, the relay asks Docker for
  that repo's other `system-relay-repo-…` tags and removes them (an image a container still uses
  is skipped until a later cleanup).
- The same run flags (read-only root, no capabilities, internal network, limits) apply.

## Where in the code

- Workflows: `.github/workflows/ci.yml`, `.github/workflows/deploy.yml`, `.github/workflows/sandbox-image.yml`
- Images: `docker/relay.Dockerfile`, `docker/proxy.Dockerfile`, `docker/sandbox.Dockerfile`
- Host and deploy: `deploy/bootstrap-host.sh`, `deploy/deploy-compose.sh`, `deploy/docker-compose.prod.yml`,
  `deploy/.env.production.example`, `deploy/README.md` (setup steps)
- Signals and drain timeout: `src/server/index.ts`; `drain`, `resumePendingTurns`, `recoverCrashedTurns`
  and `/api/health`, `/api/server-metrics` in `src/server/app.ts`; tasks in `src/server/taskRunner.ts`
- Monitor: `src/server/serverMetrics.ts`, `src/web/MonitorView.tsx`; benchmark: `src/server/benchmark.ts`,
  `src/web/BenchmarkCard.tsx`
- Diagnostics: `src/server/relayBroker.ts`, `src/server/dockerLogs.ts`, client `docker/relay-ctl.mjs`
- Repo images: `src/server/repoImage.ts`

Related: [Overview](01_overview.md), [Life of a chat turn](02_life_of_a_chat_turn.md). History:
[Compose + Tailscale](../../ai_plan/03_docker_compose_tailscale_sidecar.md),
[Monitor tab](../../ai_plan/18_server_monitor_tab_and_model_groups.md),
[resume and graceful deploys](../../ai_plan/20_agent_session_resume_drain_and_cleanup.md),
[crash recovery](../../ai_plan/26_storage_isolation_and_crash_recovery.md),
[relay diagnostics broker](../../ai_plan/28_relay_diagnostics_and_actions_broker.md).
