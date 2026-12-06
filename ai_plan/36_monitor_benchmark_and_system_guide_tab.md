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

The suite has a fixed list of probes. Each one runs a few times and records p50, p95 and errors.
None of them call a model, so a run costs no tokens.

| Probe | What it times | Why |
| --- | --- | --- |
| `sqlite.write` / `sqlite.read` | N inserts and selects in a scratch table, inside one transaction and outside one | The event log and SSE replay depend on SQLite speed |
| `fts.search` | One fixed query against the document/brain FTS index | RAG and the document search |
| `disk.workspace` / `disk.data` | Write then read 64 MB in a temp file on the workspace bind mount and on the data volume, then delete it | Slow disk shows up in git operations and backups |
| `git.status` | `git status --porcelain` on the largest repo in `/workspace/repos` | Speed of the file-changes bar and the Git Inspector |
| `sandbox.coldStart` | `docker run --rm <sandbox image> true` | Overhead added to the first turn of every session |
| `acp.handshake` | Start the agent CLI in a sandbox, wait for the ACP `initialize` response, then stop it (no prompt) | Time before a turn can begin |
| `proxy.egress` | A request from a sandbox through `relay-proxy` to an allowlisted host | Network path the agent's API traffic takes |

`sandbox.coldStart`, `acp.handshake` and `proxy.egress` are skipped with a reason when the Docker
socket is missing, like the Monitor's Services card does in dev and fake-acp.

### Server

- `src/server/benchmark.ts`: `createBenchmarkRunner({ db, docker, paths, config })`. Each probe is
  `{ id, label, run(): Promise<number> }`, so a probe can be tested on its own with fakes.
- Only one run at a time. `POST` while a run is active returns `409`.
- If agent turns are running, the run still starts but is flagged `contended: true` and the UI
  says so. Results measured under load aren't comparable with the others.
- Probes clean up after themselves (temp files, scratch table, containers started with `--rm`)
  even when a probe fails. A probe that times out is recorded as an error and the suite moves on.
- Table `benchmark_runs(id, started_at, finished_at, git_sha, contended, results_json)`. Keep the
  last 50 runs.
- Routes, behind the usual auth:
  - `POST /api/benchmarks` → `{ runId }`, starts the run in the background
  - `GET /api/benchmarks/:id` → progress and results; the UI polls it while the run is going
  - `GET /api/benchmarks?limit=20` → history
- Contract: `src/shared/benchmark.ts`.

### Client

- `BenchmarkCard` in `MonitorView.tsx`:
  - The *Run benchmark* button and a progress line showing which probe is running.
  - A table of probes with p50, p95, the change from the previous run (green when faster, red
    when more than 20% slower) and a small sparkline of the last 10 runs.
  - Each run is labelled with the git SHA it ran on, so a change in the numbers can be matched to
    a deploy.
- No chart library. The sparklines are inline SVG.

### Later (not in this plan)

- Passive pipeline metrics from real traffic: time to first token, turn duration and approval wait
  time, computed from the timestamps in `events`. This needs a check of which event types mark
  the first token.
- An opt-in "real prompt" probe that sends a short prompt to each agent. It costs tokens.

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
