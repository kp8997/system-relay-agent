# 23 — Sandbox workbench: let agents install, build and test by themselves

Status (2026-11-30): PR A built; PR B1 built (developer hosts, wildcards, install grant); PR B2 built (host prompts); PR C built (repo images); PR D built (repo services). Plan complete. The Autonomous AI Database ideas move to
plan 24.

## Why

A simple chat task stopped repeatedly because the sandbox couldn't do ordinary developer work.
Approvals were fixed in plan 22 (chat autonomy). This plan fixes the sandbox itself, for any
language or repo, while keeping it a security boundary.

## Review of the sandbox (2026-11-30)

Today (`src/server/sandboxLauncher.ts`, `docker/sandbox.Dockerfile`, `src/proxy/allowlist.ts`):
user 1001, read-only root filesystem, `--cap-drop=ALL`, `no-new-privileges`, internal network
behind the allowlist proxy, `/tmp` 256 MB tmpfs `noexec`, 2 GB / 1.5 CPU / 256 processes, `--rm`
after 10 minutes idle.

| # | Problem | Effect |
| --- | --- | --- |
| 1 | Egress allowlist = AI providers only (+ `EXTRA_ALLOWED_PROXY_HOSTS`), exact hostnames, no wildcards | No package registries, no GitHub release downloads (prebuilt native modules), no docs pages |
| 2 | Only Node in the image; no python3, compiler, Go, Ruby, … | Native modules can't compile (even this repo's `better-sqlite3`); other languages can't run tests |
| 3 | Read-only root and home, non-root | No `apt`, `npm -g`, `pip install`; nowhere to keep user-level tools |
| 4 | `/tmp` 256 MB `noexec` | `npx`, many build tools and native compiles fail |
| 5 | Nothing persists past the container | Every cold start downloads and installs again |
| 6 | 256 processes, 2 GB | Test runners and Playwright run out |
| 7 | No Docker or databases | Integration tests needing Postgres can't run |

## Security model (kept)

The sandbox holds the agents' sign-in tokens and can commit to repos, and with Auto/Full autonomy
a prompt injection (web page, issue, package README) could act without the user. The VPN protects
who reaches the app, not what the agent is tricked into. Layers:

1. Network: curated developer hosts + hosts the user approved per repo; private ranges always
   blocked (the proxy already does this).
2. GitHub: pushes go through the relay's broker; the sandbox token stays narrowly scoped; Auto
   never pushes or opens PRs without asking (plan 22).
3. Per-repo state: caches and tools are per repo, so a tricked session can't plant a tool another
   repo's session runs; system directories come first on PATH, so nothing replaces git/node/sh.
4. Anything that widens the sandbox (a host allowlist, a repo's image) is stored or approved in the
   relay, never taken from a file the agent can edit.

## Delivery

| PR | Scope |
| --- | --- |
| A (this) | Lean base image: python3 + venv, `uv`, `build-essential`, `jq`, `ripgrep`, `unzip`, `xz-utils`. Per-repo **toolbox** volume `system-relay-toolbox-<repo>-<hash>` at `/toolbox`: npm/pip/uv/go/cargo caches, `npm -g` prefix, `pip --user`, `uv tool`, `go install`, `GEM_HOME`; PATH = system dirs, then toolbox bins. `/tmp` 1 GB and executable (`SANDBOX_TMP_SIZE`). Defaults 4 GB / 2 CPUs / 1024 processes. `SANDBOX_TOOLBOX=off` restores /tmp caches. |
| B | Network: built-in developer host list (npm, PyPI + files, Go proxy/sum, crates, RubyGems, GitHub incl. release and raw downloads, common docs), wildcard entries (`*.githubusercontent.com`), and a one-time "Allow `<host>` for repo X?" prompt when the agent hits a blocked host, remembered per repo in the relay DB. The proxy learns which session/repo a request comes from. |
| B1 | The developer host list and `*.domain` wildcards in the proxy (`PROXY_DEVELOPER_HOSTS`, default on). "Allow installs for Session" on new-dependency prompts: the relay stores a narrow `@new-dependency` grant (not the whole shell tool, even though installs are tier 2) and keeps telling the agent "once", so later installs come back to the relay, which approves them unless the command also deletes, pushes or uses sudo. |
| B2 | Host prompts. Each sandbox's proxy URL carries `<sessionId>:<token>` (HMAC with a secret the relay makes at start), so the proxy knows the session. For a host outside its list the proxy asks the relay over a Unix socket in the `system-relay-egress-control` volume (relay rw, proxy ro, never sandboxes); the relay checks the token, then grants (Allow once = 10 min for that session, session grant, repo grant in `egress_host_grants`), otherwise shows "Allow network access to `<host>`?" and holds the connection up to 2 min. Deny is remembered for the session (no prompt spam); a late answer still applies. Autonomy never answers these. Private IPs stay blocked after DNS. Monitor → "Allowed hosts" lists and removes repo grants. Off when `RELAY_EGRESS_SOCKET`/`PROXY_RELAY_SOCKET` are empty, or if the relay can't be reached (the proxy refuses). |
| C | Per-repo sandbox image: the repo declares `.relay/sandbox.Dockerfile` (FROM the base image). The relay builds it, and asks the user to approve it whenever its content changes (hash), since the agent can edit it. |
| C (built) | `.relay/sandbox.Dockerfile`: must be exactly `FROM <SANDBOX_IMAGE>`; only RUN/ENV/ARG/WORKDIR/LABEL/USER; no COPY/ADD, RUN flags, heredocs or parser directives (`# syntax=` would pull a build frontend). At each turn the relay reads it; new content (sha256) gets a tier 2 prompt showing the whole file, which autonomy never answers. On approve: stored in `repo_sandbox_approvals` (kind `image`), built in the background with `docker build -` (no context, 20 min limit) as `system-relay-repo-<repo>-<hash>:<content+base hash>`; the old tag is removed. Sessions keep the last ready image (or the base) until the build finishes; a rebuilt base image rebuilds approved repo images without a new prompt. Deny is remembered until the file changes. Monitor → "Sandbox images" shows state and errors. `SANDBOX_REPO_IMAGES=off` ignores the files. Note: build steps (RUN) have internet access; that's why every content change is approved. |
| D (built) | `.relay/services.json`: up to 4 services, each only `name`, `image`, `env`, `command` (no ports, volumes, privileges; reserved names like `relay-proxy` refused). Approved per content like C (tier 2, `repo_sandbox_approvals` kind `services`, never by autonomy; deny remembered until the file changes). At a turn's start the relay creates the session's own `--internal` network `system-relay-svc-<hash>` and runs each service there (`--rm`, cap-drop ALL + CHOWN/SETUID/SETGID/DAC_OVERRIDE/FOWNER for database images, no-new-privileges, 512 MB, 1 CPU, 512 processes, alias = name), then restarts the session's warm sandbox so it joins that network too (needs Docker ≥ 25 for two `--network` flags). Services start at the next message after approval, never mid-turn. A sweep every minute stops services whose sandbox is gone; relay start removes all labeled leftovers. Monitor → "Sandbox images" shows each repo's services state. `SANDBOX_REPO_SERVICES=off` ignores the files. |

## Notes

- Existing servers whose `.env` sets `SANDBOX_MEMORY=2g`, `SANDBOX_CPUS=1.5`,
  `SANDBOX_PIDS_LIMIT=256` keep those until edited (the example now shows 4g / 2 / 1024).
  `/tmp` counts toward the memory limit. With 4 warm sessions × 4 GB the limits sum to 16 GB on a
  23 GB host, but limits are caps, not reservations.
- Toolbox volumes are caches: not backed up. They grow with use; a later cleanup can drop volumes
  of repos that no longer exist (they're named by repo + hash).
- Since B1 the hosts once added by hand (`api.github.com`, `github.com`, `registry.npmjs.org`,
  `*.githubusercontent.com`) are built in; `EXTRA_ALLOWED_PROXY_HOSTS` can be emptied.
