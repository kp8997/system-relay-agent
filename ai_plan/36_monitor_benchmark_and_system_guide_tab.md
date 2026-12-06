# 36 — Monitor benchmark and Guide tab

## Goal

Two separate additions:

1. **Benchmark in Monitor.** Add a *Run benchmark* button to the existing Monitor tab. It measures
   how fast the main parts of the stack are, saves each run, and compares the new run with the
   previous one so a regression is visible after a deploy.
2. **A new "Guide" tab for learning the system.** Header tabs become `Agent | Monitor | Guide`.
   (Not "System": Monitor already has a "System" sub-tab.)
   It holds architecture pages with Mermaid diagrams and the history of design decisions. Its
   job is to explain how the system works, not to show live numbers. Monitor keeps the live data.

## Part 1 — Benchmark in Monitor

### What it measures

The suite has a fixed list of probes, run one after another. Each takes a few samples and records
the median (p50), p95 and any error. None of them call a model, so a run costs no tokens; a run
takes a few seconds plus the sandbox starts.

| Probe | What it times | Why |
| --- | --- | --- |
| `sqlite.commit` | 50 single-row inserts, each its own transaction, in a scratch WAL database next to `relay.db` | Every event the relay appends is one such commit |
| `sqlite.read` | 30 indexed 200-row pages from 5000 rows in the same scratch database | The query shape of an SSE replay |
| `fts.search` | 10 fixed queries against the real document search | Document library and memory search |
| `disk.data` / `disk.workspace` | Write 64 MB with fsync to a hidden scratch file on the data volume and on the workspace, 3 times (MB/s) | Slow disk shows up in git, backups and SQLite |
| `git.status` | `git status --porcelain` ×3 on the repo with the biggest git index | Speed of the file-changes bar and the Git Inspector |
| `sandbox.coldStart` | `docker run --rm --network=none --entrypoint true <sandbox image>` ×3 | A floor for the first turn of a session |

`sandbox.coldStart` is skipped outside `docker-acp` mode, and `git.status` when there are no repos.
The scratch database means the relay's own `relay.db` is never written to.

Left out for now, because each needs a lot of extra wiring for a first version:

- `acp.handshake`: starting an agent needs its credentials and a session-shaped launch.
- `proxy.egress`: the proxy refuses requests without a signed per-session identity.

### Server

- `src/server/benchmark.ts`: `createBenchmarkRunner({ store, probes, isContended, relayStartedAt,
  buildSha })`. A probe is `{ id, label, unit, better, timeoutMs?, run() }`, where `run` returns
  its samples or `{ skipped: reason }`, so each probe is tested on its own.
- Only one run at a time; `POST` while one is running returns `409`. The run in progress lives in
  memory and is saved when it ends.
- If agent turns run at any point during the run, it is flagged `contended: true` and the UI says
  the numbers were measured under load.
- Each probe has a time limit (60 s; 120 s for sandboxes). A probe that fails or times out is
  recorded as an error and the suite moves on. Probes delete their scratch files even on failure.
  SQLite samples yield to the event loop between samples so live streams keep flowing.
- Table `benchmark_runs(id, started_at, run_json)`; the newest 50 runs are kept.
- Runs are labelled with the relay's start time, since every deploy restarts the relay, and with
  `RELAY_BUILD_SHA` when set. Deploys ship a `git archive` with no `.git`, so passing the commit
  in is a follow-up for the deploy workflow.
- Routes, behind the usual auth:
  - `POST /api/benchmarks` → `202 { run }`, runs in the background
  - `GET /api/benchmarks/:id` → progress (`currentProbe`, `probeCount`) and results
  - `GET /api/benchmarks?limit=20` → newest first, the running one included
- Contract: `src/shared/benchmark.ts`.

### Client

- `BenchmarkCard.tsx`, under the Services card in Monitor → System:
  - *Run benchmark*, and "Running 3 of 7 · Disk write (workspace)" while it runs (polls every 1 s).
  - A table of probes: median, p95, the change from the previous run where the probe produced a
    number, and a sparkline of the last 10 medians. The change always reads as better/worse
    whatever the unit (▲ better, ▼ slower in amber, red past 20%, "≈ same" under 5%), so colour is
    never the only signal.
  - Skipped and failed probes show their reason.
  - On a phone the p95 and sparkline columns are hidden.
- No chart library. The sparklines are inline SVG with the values in their accessible name.

### Later (not in this plan)

- Passive pipeline metrics from real traffic: time to first token, turn duration and approval wait
  time, computed from the timestamps in `events`. This needs a check of which event types mark
  the first token.
- An opt-in "real prompt" probe that sends a short prompt to each agent. It costs tokens.
- `acp.handshake` and `proxy.egress` (above), and `RELAY_BUILD_SHA` from the deploy workflow.

## Part 2 — Guide tab (learn the architecture)

### Decision: docs live in the repo, bundled at build time

The pages are Markdown files in `docs/architecture/`. Vite bundles them with
`import.meta.glob("…/*.md", { query: "?raw" })` and the existing `MarkdownContent` + `MermaidBlock`
render them.

- No server endpoint, and no extra library (Mermaid and react-markdown are already dependencies).
- The docs are versioned with the code. A PR that changes the architecture updates its page in the
  same diff, so the deployed app always describes the deployed code.
- `GuideView` is lazy-loaded, so the architecture pages and Mermaid only download when the Guide
  tab is opened. Each plan is its own chunk (they add up to ~600 KB) and downloads when it is
  opened. The plan list uses titles from the file names, so the list needs no plan content.
- Links between guide pages (`02_life_of_a_chat_turn.md`, `../../ai_plan/18_….md`) open inside the
  tab: `MarkdownContent` takes an optional `resolveDocLink` prop, because it otherwise drops
  relative links.

### Pages (first set)

Each page is short and built around one or two diagrams, with a "Where in the code" list of file
links at the end.

1. **Overview**: the containers, networks and mounts, plus what each one is responsible for
   (updated from the plan 01 / 03 diagrams to match the current stack).
2. **Life of a chat turn**: a sequence diagram covering PWA → relay → session pool → sandbox → ACP
   agent → events table → SSE → PWA, including approvals, questions and the message queue.
3. **Sandbox and security boundaries**: the workspace zones, the path guard, the egress proxy
   allowlist, the GitHub and actions brokers, and the redactor.
4. **Data and storage**: an ER diagram of the main SQLite tables, the agent storage isolation,
   backups and archives.
5. **Tasks and verification**: the task queue, the task runner, verification and Drive uploads.
6. **Memory and search**: Second Brain notes, FTS and RAG, and how `relay-ctl memory` reaches them.
7. **Deploy**: CI/CD, image tags, rollback and crash recovery.

### Tab layout

- Left list of pages, the selected page on the right. On iPhone the list becomes a dropdown.
- **Decisions** is a chart, not a list of 36 links: a timeline with one lane per area (platform &
  security, agents, chat, workspace, tasks, data & memory, operations) and each plan as a numbered
  dot on the day it was added. Same-day plans in one lane stack vertically. Hover or focus shows
  the title; tap opens the plan, with a "← All decisions" button back. A List tab shows the same
  data as a table (the chart's accessible fallback).
  - Data: `docs/architecture/decisions.json` (date added from git history, area, short title).
    Every lane shares one colour because the lane's position already says the area.
  - Layout measures its frame: day columns stretch to fill it, and below 560 px the lane labels
    move above the dots so a phone shows the whole range without scrolling sideways.
- Diagrams use the existing `MermaidBlock`, so they already support full screen, zoom (via the
  lightbox), copy and download.
- The selected page is kept in `localStorage` (`relay.guidePage`), like `relay.appTab`.

### Keeping the docs true

- Add a rule to `AGENTS.md`: a change that adds or removes a container, table, route group or
  boundary updates the matching `docs/architecture/` page in the same PR.
- A unit test (`GuideDocs.test.ts`) parses every Mermaid block in `docs/architecture/` and
  `ai_plan/` with `mermaid.parse()`, so a broken diagram fails CI instead of the tab. It also checks
  that every `.md` link in an architecture page points at a bundled doc.

### Later (not in this plan)

- Live overlay on the Overview diagram: colour each container node with its health from
  `/api/server-metrics`.
- Diagrams generated from the code (route list, DB schema), checked in CI for staleness.

## Order of work

1. Guide tab skeleton + Overview and Life of a chat turn pages + Decisions list + Mermaid test.
2. Remaining architecture pages.
3. Benchmark server (runner, table, routes) with tests for each probe.
4. `BenchmarkCard` in Monitor.

The two parts don't depend on each other and can ship as separate PRs.
