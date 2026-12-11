# Overview: what runs where

System Relay Agent lets you drive coding agents (Antigravity `agy` and Claude Code) from a phone or
iPad. The agents run in locked-down Docker containers on one cloud VM. You reach them only over
your Tailscale network. No port is published on the host.

The stack is four long-running containers from `deploy/docker-compose.prod.yml`. The relay starts
everything else (agent sandboxes, the repo terminal, backup jobs) on demand through the Docker
socket.

```mermaid
flowchart LR
  subgraph Device["Your iPhone / iPad"]
    PWA["PWA<br/>React app + service worker"]
  end

  subgraph Host["Cloud VM (Docker)"]
    subgraph Egress["network: system-relay-egress"]
      TS["tailscale<br/>HTTPS :443 → 127.0.0.1:8787"]
      Relay["relay<br/>Node + Hono, serves PWA and /api<br/>(shares the tailscale network)"]
    end
    Proxy["relay-proxy<br/>egress allowlist :3128"]
    subgraph Internal["network: system-relay-internal (no internet)"]
      Sandbox["agent sandbox<br/>agy acp · claude-agent-acp<br/>one per session, kept warm"]
    end
    Speech["relay-speech<br/>whisper.cpp speech-to-text<br/>(no network)"]
    DB[("relay.db<br/>SQLite volume")]
    WS[("/srv/agent-workspace<br/>repos · context · documents · outputs")]
  end

  Internet(("Model APIs, npm,<br/>GitHub, docs"))
  Ext(("GitHub API · Google Drive<br/>Web Push · OCI · Autonomous DB"))

  PWA -->|"HTTPS over tailnet"| TS
  TS --- Relay
  Relay -->|"docker run -i (ACP JSON-RPC over stdio)"| Sandbox
  Relay --> DB
  Relay -->|"voice clip (Unix socket)"| Speech
  Relay --> WS
  Sandbox -->|"bind mounts"| WS
  Sandbox -->|"HTTP(S)_PROXY"| Proxy
  Proxy -->|"allowlisted hosts only"| Internet
  Proxy -.->|"unknown host? ask (egress socket)"| Relay
  Sandbox -.->|"relay-ctl (broker socket)"| Relay
  Relay -->|"relay's own credentials"| Ext
```

## The containers

| Container | Job |
| --- | --- |
| **tailscale** | Joins the tailnet, terminates HTTPS on `:443` with a Let's Encrypt cert, forwards to the relay on loopback and adds the `Tailscale-User-Login` header the relay uses for auth. |
| **relay** | The brain. Serves the PWA and `/api/*`, stores sessions and the event log in SQLite, starts and talks to agent sandboxes, streams events to the PWA over SSE, and holds every credential the agent must not see (GitHub PAT, Drive, push keys, backups). Runs as `1001:1001` with access to the Docker socket. |
| **relay-proxy** | The only way out to the internet for sandboxes. Allows ports 80/443 to allowlisted hostnames, refuses raw IPs and anything that resolves to a private, loopback, Tailscale or metadata address. For a host not on the list, it asks the relay, which asks you. |
| **relay-speech** | Speech-to-text for voice input: whisper.cpp's server with the multilingual `small` model. It listens on a Unix socket in the `system-relay-speech` volume, shared only with the relay. No network (`network_mode: none`), read-only, no capabilities, 1 GB memory, up to 3 CPUs. See [plan 46](../../ai_plan/46_voice_input.md). |
| **agent sandbox** | One container per chat session, started by the relay with `docker run --rm -i`. Read-only root, all capabilities dropped, 4 GB / 2 CPU / 1024 pids, a 1 GB `/tmp`, no Docker socket, and only the internal network. Sessions stay warm for 30 minutes after the last turn (paused while post-turn background work is open; max 4 at once, least recently used is stopped first). |

## Agents

Both agents speak the Agent Client Protocol (ACP): JSON-RPC over the sandbox's stdin/stdout.

| Agent | Command in the sandbox | Credentials |
| --- | --- | --- |
| Antigravity (default) | `agy acp --stdio --disable-telemetry` | OAuth state on the `system-relay-gemini-oauth` volume |
| Claude Code | `claude-agent-acp` | `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY`, passed only to Claude sandboxes; config on `system-relay-claude-config` |

## What a sandbox can see

| Path in the sandbox | Source | Access |
| --- | --- | --- |
| `/workspace/repos/<repo>` | the session's repo | read-write |
| `/workspace/repos/<other>` | other repos attached to the session | read-only |
| `/workspace/context`, `/workspace/uploaded_documents` | reference material and the document library | read-only |
| `/workspace/session_attachments` | images and files you attached | read-only |
| `/workspace/outputs` | files the agent makes for you to download | read-write |
| skills folder, `/run/relay-broker` | skills (agents add one with `relay-ctl skill save`, after you approve), and the socket `relay-ctl` uses | read-only |
| `~/.gemini` or `~/.claude`, `/toolbox`, `/pnpm-store` | agent credentials, per-repo tools, package cache | read-write volumes |

## Where in the code

- Stack definition: `deploy/docker-compose.prod.yml`, images in `docker/`
- Relay entry point and routes: `src/server/index.ts`, `src/server/app.ts`
- Sandbox flags and mounts: `src/server/sandboxLauncher.ts`, warm pool: `src/server/sessionPool.ts`
- Agents: `src/server/providers/` (`agyProvider.ts`, `claudeProvider.ts`)
- Egress proxy: `src/proxy/allowlist.ts`, `src/proxy/server.ts`, approval gate `src/server/egressGate.ts`
- Agent-to-relay broker: `src/server/relayBroker.ts`, client `docker/relay-ctl.mjs`

Next: [Life of a chat turn](02_life_of_a_chat_turn.md). History: [the original architecture plan](../../ai_plan/01_system_relay_agent_architecture.md)
and [the Compose + Tailscale plan](../../ai_plan/03_docker_compose_tailscale_sidecar.md) (some of
their details are now out of date; this page is current).
