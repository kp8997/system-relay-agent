# 18 — Server Monitor tab and grouped model picker

## Goal

See the Oracle Cloud host's state from the PWA instead of SSH-ing in to run `htop`: CPU, memory,
swap, load, uptime, disk usage, and per-container CPU/memory for our services. Everything chat/task
related moves under an **Agent** tab; the new view is the **Monitor** tab. More tabs can join later.

Small extra: the model `<select>`s group their entries under small family headers (Claude, Gemini,
OpenAI, Other).

## Decision: no new container — the relay reads metrics in-process

We considered a separate metrics sidecar (node-exporter, cAdvisor, Netdata, or a small custom one).
We rejected it for this scope:

| Need | Where the relay already gets it |
| --- | --- |
| Host CPU, memory, swap, load, uptime | `/proc/stat`, `/proc/meminfo`, `/proc/loadavg`, `/proc/uptime`. These are not namespaced, so inside the relay container they describe the whole host. |
| Disk usage | `statfs` on paths the relay already mounts: the workspace bind mount, the data volume and `/`. Rows that resolve to the same filesystem collapse into one. |
| Per-container CPU / memory | Docker Engine API (`/containers/json`, `/containers/:id/stats?one-shot=true`) over `/var/run/docker.sock`, which the relay already mounts to launch sandboxes. |

A sidecar would add another image to build, another process using RAM on a small VM, and another
port to secure behind Tailscale, without giving us any data the relay can't read itself. If we later
want history (graphs over days) or alerting, a Prometheus + node-exporter pair would be the step up.
That's out of scope here.

```
PWA (Monitor tab) ──GET /api/server-metrics every 5 s, only while open & visible──▶ relay (Hono)
                                                                          │
                     ┌────────────────────────────────────────────────────┼─────────────────────┐
                     ▼                                                    ▼                     ▼
               /proc (host)                                   statfs(mounted paths)   docker.sock → Engine API
```

## Server

- `src/server/serverMetrics.ts`: `createServerMetricsCollector({ disks, dockerGet })`.
  - CPU % is a delta between consecutive snapshots: the first snapshot reports `null` ("measuring…").
  - Container CPU uses Docker's `precpu_stats` when present, otherwise our previous sample.
    Container memory excludes reclaimable page cache (`inactive_file`), matching `docker stats`.
  - Snapshots are cached for 2 s so several open tabs don't multiply the work.
  - With no Docker socket (dev, fake-acp), `containers` is `{ available: false, reason }` and the
    rest of the snapshot still works.
- `GET /api/server-metrics` (behind the usual Tailscale auth, `Cache-Control: no-store`).
- Contract: `src/shared/serverMetrics.ts`.

## Client

- `App.tsx`: header tabs `Agent | Monitor`. The choice is remembered in `localStorage`
  (`relay.appTab`). `ChatWorkspace` stays mounted (hidden) while Monitor is open, so live SSE
  streams and drafts survive a tab switch.
- `MonitorView.tsx`: three cards (Host, Storage, Services). It has no chart library and no animation:
  plain `role="meter"` bars and a table. Bars are green below 70%, amber below 90%, red above. Colour is
  the only signal. It polls every 5 s only while mounted and the document is visible. On a failed poll
  it keeps the last numbers and marks them stale.

## Model groups

- `modelLabels.ts`: `modelFamily()` / `groupModelChoices()` classify by id or name (Claude aliases
  such as `opus`/`sonnet` count as Claude; Antigravity's "Orchestrator" ids are `gemini-*`).
- Used in the session model picker (`ChatWorkspace`) and the task editor's model picker
  (`TasksPanel`) as native `<optgroup>`s.
