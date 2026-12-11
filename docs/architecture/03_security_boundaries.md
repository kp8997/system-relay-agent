# Security boundaries

This page explains what stops an agent from doing harm. Treat the agent as untrusted: a prompt
in a README or a web page can trick it. So no single check is trusted alone. Each layer below
assumes the one before it might fail.

```mermaid
flowchart TB
  You["You (tailnet user)"] -->|"HTTPS, Tailscale-User-Login"| Auth["1. Auth<br/>one allowed tailnet login"]
  Auth --> Relay["relay<br/>holds every real secret"]
  Relay -->|"docker run"| Box
  subgraph Box["2. Sandbox container"]
    Agent["agent<br/>read-only root, no caps, non-root"]
  end
  Agent -->|"session/request_permission"| Guard["3. Path guard<br/>refuses out-of-scope paths"]
  Guard -->|"tier 1 or 2"| Rules["4. Autonomy rules<br/>or ask you"]
  Agent -->|"HTTP(S)_PROXY"| Proxy["5. Egress proxy<br/>allowlist, public IPs only"]
  Proxy -.->|"unknown host"| Gate["egress gate<br/>always asks you"]
  Agent -.->|"relay-ctl"| Broker["6. Actions broker<br/>scoped, audited, redacted"]
  Relay -->|"GITHUB_PAT stays here"| GH(("GitHub"))
```

## 1. Who can reach the relay

- No host port is published. The `tailscale` container serves `:443` on the tailnet and proxies to
  `http://127.0.0.1:8787` (`deploy/tailscale-serve.json`). The relay shares that container's network
  and listens on loopback only.
- Every `/api/*` route checks the `Tailscale-User-Login` header, which Tailscale Serve sets. It is
  lower-cased and must equal `ALLOWED_TAILSCALE_USER`. Missing header: `401`. Any other login: `403`.
- The dev bypass (`dev@local.tailnet`) only works when the header is missing **and** not in production.

Voice clips go to the `relay-speech` container over a Unix socket in a volume that only the relay
and that container mount. It has no network at all (`network_mode: none`), a read-only root and no
capabilities, so audio never leaves the VM and sandboxes can't reach it.

## 2. The sandbox container

`buildDockerSandboxArgs` starts every agent with these flags:

| Flag | Effect |
| --- | --- |
| `--user 1001:1001`, `--cap-drop=ALL`, `--security-opt=no-new-privileges:true` | not root, no Linux capabilities, `sudo` and setuid can't raise them |
| `--read-only`, `--tmpfs /tmp:rw,exec,nosuid,size=1g` | the image can't be changed; scratch space is a 1 GB RAM disk |
| `--memory=4g --memory-swap=4g --cpus=2 --pids-limit=1024` | a runaway build can't starve the host |
| `--network=system-relay-internal` | an `internal: true` network with no route out except the proxy |
| `--init`, `--rm` | reaps zombies; the container is deleted when it stops |

No Docker socket, no `relay.db`, no egress-control socket. Writable mounts are only the session's
repo, `/workspace/outputs`, and the agent's credential, toolbox and package-store volumes. Other
repos, context, documents, attachments and skills are mounted `:ro`. The full list is in
[Overview](01_overview.md#what-a-sandbox-can-see).

## 3. The path guard

When the agent asks permission (ACP `session/request_permission`), `classifyPermissionRequest`
collects every path in the tool call, plus any `/workspace/...` path named in a shell command. It
resolves them with `realpath` and sorts the call into a tier. If any check fails, the call is
denied before you see it (`auto_deny`, recorded in the log). Some agents (Antigravity) end the
whole turn when a call is denied. If the agent writes nothing after a denied call, the relay sends a
follow-up message naming what was blocked and why, so the agent carries on another way or asks
you. It does this at most twice in a row, and not in task sessions or when you have a message queued.

It refuses:

- paths with `..`, backslashes, NUL or newlines, and symlinks that dangle or point outside the zone
- `/workspace/...` paths outside the known zones (repos, context, uploaded documents, outputs)
- writes outside the active repo, except `/workspace/outputs`
- writes to hidden paths in the repo (`.git`, `.env`, `.claude/`, `.relay/`). The exceptions are
  `.worktrees/<name>/`, `.relay/verify-output/`, and skill and rule folders (`.agents/skills/`,
  `.agents/rules/`, `.agent/skills/`, `.agent/rules/`, `.claude/skills/`). Those can also be read;
  the rest of `.agents/` and `.claude/` (settings, hooks, MCP keys) stays blocked
- any write in a context-only session (no repo), except `/workspace/outputs`
- reads outside the repo, the attached resources and `/workspace/outputs`
- note edits that are not a `.md` file under `uploaded_documents/notes/`. Valid ones become a diff
  you review.

| Tier | What | Default |
| --- | --- | --- |
| 0 | reads, `git status/diff/log/show/branch`, read-only `relay-ctl` | allowed |
| 1 | file writes, ordinary shell commands | ask; "Allow for this session" remembers the tool name |
| 2 | deletes, `rm`, `sudo`, `git commit/push/merge/rebase/reset --hard`, `gh pr/issue/release/repo`, package installs, note edits | ask every time |

## 4. Autonomy rules

Calls the guard lets through are checked by `autoApproves` before you are asked. Chat sessions
use the session's level and task sessions use the task's.

| Level | Runs without asking |
| --- | --- |
| `ask` (chat default) | nothing beyond tier 0 |
| `auto` | edits, ordinary commands, restoring declared deps (`pnpm install`, `npm ci`, `uv sync`), `git commit`, read-only `gh ... view/list/checks`. Still asks for `rm`, `sudo`, `git push/merge/rebase/reset --hard`, other `gh` calls, `npm publish`, `curl -X POST`, new packages, `curl ... \| sh`, delete tools, note edits |
| `auto_edits` (tasks) | plain file writes only |
| `full` | everything the guard allows |

"Allow installs for this session" adds the narrow `@new-dependency` grant. Tier 2 can't be approved
for the session any other way. Host prompts, sandbox image prompts, tier 2 broker prompts and
global skill saves are never answered by autonomy.

### Global skills

The skills folder is mounted read-only, because a skill there loads into every future session.
An agent saves one with `relay-ctl skill save <folder>` (the built-in `learn` skill explains how).
The relay checks it first: a name matching `SKILL.md`, text files only, at most 20 files and
512 KB, and no relay secret in it. A skill installed from GitHub or shipped with the relay is
never replaced. Then it shows a tier 2 card with the full `SKILL.md` (a diff when updating). On
approval the skill is installed as a `local` skill for every provider, and idle sandboxes restart
to load it. The guard lets the `relay-ctl skill save` command itself through without a prompt, so
you are asked once.

## 5. Network egress

```mermaid
sequenceDiagram
  participant A as Agent
  participant X as relay-proxy
  participant G as Relay egress gate
  participant U as You (PWA)
  A->>X: CONNECT host:443 with sessionId and token
  X->>X: raw IP? bad port? refuse
  alt host on allowlist
    X->>X: resolve DNS, every IP must be public
  else not listed
    X->>G: POST /egress/check (egress socket)
    G->>G: check HMAC token, session and repo grants
    G->>U: approval_required (network_host)
    U->>G: once / session / repo / deny
    G-->>X: allow true or false
  end
  X-->>A: tunnel or 403
```

- **Allowlist.** Hosts for the enabled agents (`PROXY_PROVIDERS`, default `agy`: Google APIs; `claude`
  adds `api.anthropic.com`, `console.anthropic.com`, `statsig.anthropic.com`, `claude.ai`). It
  also has developer hosts: npm, PyPI, Go, crates, RubyGems, GitHub, Playwright and docs.
  `PROXY_DEVELOPER_HOSTS=off` drops those, and `EXTRA_ALLOWED_PROXY_HOSTS` adds more.
- **Ports.** `80` and `443`. `CONNECT` only to `443`.
- **Addresses.** Raw IPs are refused. If any DNS answer is private, loopback, CGNAT/Tailscale
  `100.64/10`, link-local/metadata `169.254/16`, multicast or reserved, the request is refused.
- **Identity.** The proxy URL carries `<sessionId>:<token>`, an HMAC with a secret only the relay
  knows. Requests without it are never prompted for.
- **Gate limits.** You have 120 s to answer. "Once" covers 10 minutes. Each session can have at most
  3 open host prompts, and more are refused. Grants live in the relay DB, not in files.
- The egress socket volume is mounted by the relay (rw) and the proxy (ro) only.

## 6. Secrets: on the relay vs in the sandbox

| Secret | Where it lives | Sandbox sees it? |
| --- | --- | --- |
| `GITHUB_PAT` | relay; `githubBroker.ts` uses it for push, PRs, clone as a one-off `http.extraheader` | no |
| `SANDBOX_GH_TOKEN` (optional; fine-grained, no Administration or Secrets permission) | relay, forwarded as `GH_TOKEN` | yes, if set |
| `CLAUDE_CODE_OAUTH_TOKEN` / `ANTHROPIC_API_KEY` | relay env | Claude sandboxes only, by name (`-e NAME`), never in argv |
| `AGY_OAUTH_TOKEN_B64` | seeded once into the `system-relay-gemini-oauth` volume | the token file in `~/.gemini` |
| Drive, VAPID, ADB, OCI, egress and broker secrets | relay only | no |
| `RELAY_BROKER_TOKEN` | `<sessionId>:<hmac>` for this session | yes, via spawn env |

The actions broker (`relay-ctl`, socket at `/run/relay-broker/broker.sock`, mounted `:ro`) is how the
agent reaches relay data instead of `relay.db` or the Docker socket. It checks the HMAC token.
Same-repo reads are allowed. Cross-repo and relay-wide reads (logs, monitor, backups) need an
`admin_read` grant. There is one exception: an **Ask Brain** session (`sessions.memory_access = 'all'`).
Only the PWA can set that, when you start one from the Brain tab, and it runs in `plan` mode. It may
search, get and walk memory in every repo and list and read other sessions without `admin_read`.
Tasks, verifications, logs and the other relay-wide reads still need the grant. Memory reads in every
other session follow one visibility rule (`memoryVisibility.ts`; see
[Memory and search](06_memory_and_search.md#who-can-see-what)).
Actions (`verify run`, `task run/stop`) need `auto` or higher, or your approval.
They are rate-limited (verify: 30 s cooldown, 10 per hour; task run: 5 per 10 minutes). Second Brain
note proposals always ask. Every call is written to `broker_audit`.

## 7. The redactor

Every broker response goes through `createSecretRedactor` before it reaches the sandbox. So does
text the relay indexes for memory search (Autonomous DB). It replaces:

- the exact value of each known secret env var (6+ characters), plus the egress, broker and VAPID keys
  for the indexer
- PEM private keys
- `Authorization`, `Cookie`, `X-Api-Key` headers and `Bearer` tokens
- `user:pass@` in URLs
- token shapes: `ghp_`, `github_pat_`, `sk-`, `sk-ant-`, `AIza`, `tskey-` and JWTs

It fails closed. If redaction throws, the response is a `500`, not raw data. `githubBroker.ts` has
its own `redactCredentials` for git output.

## Where in the code

- Auth: `src/server/auth.ts`, wired in `src/server/app.ts`; Tailscale Serve: `deploy/tailscale-serve.json`
- Sandbox flags and mounts: `src/server/sandboxLauncher.ts`; networks and volumes: `deploy/docker-compose.prod.yml`
- Path guard and tiers: `src/server/pathGuard.ts`; autonomy: `src/server/autonomy.ts`
- Approval flow: `onPermissionRequest` and `POST /api/sessions/:id/approvals/:approvalId` in `src/server/app.ts`; grant rules in `resolveApproval` in `src/server/db.ts`
- Egress: `src/proxy/allowlist.ts`, `src/proxy/server.ts`, gate `src/server/egressGate.ts`
- Secrets: `src/server/githubBroker.ts`, `src/server/relayBroker.ts`, `src/server/credentialSeeder.ts`, `src/server/providers/`
- Redaction: `src/server/redactor.ts`

Previous: [Life of a chat turn](02_life_of_a_chat_turn.md). See also [Overview](01_overview.md). History:
[sandbox and core relay](../../ai_plan/02_phase1_sandbox_and_core_relay_spec.md),
[GitHub broker](../../ai_plan/05_phase3_docs_git_and_github_broker_spec.md),
[chat autonomy](../../ai_plan/22_chat_autonomy_and_sandbox_packages.md),
[sandbox workbench and host prompts](../../ai_plan/23_sandbox_workbench.md),
[diagnostics and actions broker](../../ai_plan/28_relay_diagnostics_and_actions_broker.md).
