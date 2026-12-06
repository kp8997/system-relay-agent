# Memory and search

How the system remembers things between sessions, and how you and the agents find them again.
There are two layers:

1. **Files and SQLite, always on.** Uploaded documents, notes and task PRDs live on disk under
   `uploaded_documents/`. Their text is kept in `relay.db` with SQLite FTS5 full-text search.
2. **Oracle Autonomous DB, optional.** With `ADB_BACKEND=oracle`, the relay also copies sessions,
   documents, notes, artifacts and verification results into one `memory_items` table with vector
   embeddings. This adds semantic search across everything, a link graph between notes, and the
   first-message brief. With `ADB_BACKEND=off` (the default) only the SQLite layer exists.

Agents never touch either database. They read `uploaded_documents/` through a read-only mount and
call `relay-ctl memory` to search. The relay holds all the database credentials.

## What gets written, and where

```mermaid
flowchart LR
  Upload["You upload a file<br/>POST /api/documents/upload"]
  NoteEdit["You edit a note<br/>PUT /api/documents/notes/..."]
  BrainUI["You create a Brain note<br/>POST /api/memory/brain"]
  AgentNote["Agent edits a note file<br/>(approval with diff)"]
  Propose["Agent: relay-ctl memory propose<br/>(always asks you)"]
  Turn["Turn ends<br/>(turn_done)"]
  Ver["Verification job ends"]

  Disk[("uploaded_documents/<br/>tasks/ · notes/ · notes/_images/")]
  Git["notes/ git repo<br/>one commit per save"]
  FTS[("relay.db<br/>documents_fts · artifacts_fts")]
  Jobs["storage_jobs queue<br/>adb_index_*"]
  ADB[("Oracle ADB<br/>memory_items · memory_chunks<br/>memory_edges")]

  Upload --> Disk
  NoteEdit --> Git
  BrainUI --> Git
  AgentNote --> Git
  Propose --> Git
  Git --> Disk
  Disk --> FTS
  Turn -->|"artifacts now,<br/>session after 5 min quiet"| Jobs
  Ver --> Jobs
  Upload --> Jobs
  NoteEdit --> Jobs
  BrainUI -->|"indexed straight away"| ADB
  Propose -->|"indexed straight away"| ADB
  Jobs -->|"redact secrets, embed"| ADB
```

## The pieces

| Piece | What it is |
| --- | --- |
| **Document library** | Files in `uploaded_documents/tasks/` (Markdown PRDs only) and `uploaded_documents/notes/` (`.md`, `.txt`, `.json`, `.yaml`, `.csv`, `.pdf`, `.docx`, images). Upload checks size, the library quota, magic bytes and path escapes. Text is extracted into the `documents` row and `documents_fts`. An image's caption becomes its searchable text. |
| **Living notes** | `notes/` is its own git repo. Every save (`saveLivingNote`) writes the file, commits it, and upserts the `documents` row, so notes have history, diffs and revert. |
| **Note images** | Stored once under `notes/_images/<sha256[:16]>.<ext>` and listed in an `images:` front-matter block. `_images/` is excluded from the notes git repo. Images are not indexed. |
| **Second Brain notes** | Notes under `notes/brain/*.md` with front matter: `id`, `title`, `kind` (`til`, `decision`, `pattern`, `postmortem`, `reference`), `status` (`active` or `superseded`), `repos`, `tags`, `derived_from`, `supersedes`, `links`. `[[wikilinks]]` in the body become graph edges. A `derived_from` of `session:<id>#<messageId>` links to that message (agent proposals point at the session's latest message). |
| **SQLite FTS5** | `documents_fts` and `artifacts_fts` in `relay.db`, ranked with `bm25`. Always on. Session messages are not in FTS; without ADB, sessions match on title only. |
| **Oracle ADB memory** | `memory_items` holds one row per message, document, task, Brain note, artifact or verification. Each has an embedding in `memory_chunks` (one chunk per item, made in the database with `VECTOR_EMBEDDING`). `memory_edges` plus the `relay_brain_graph` property graph hold `DERIVED_FROM`, `LINKS_TO` and `SUPERSEDES` links. |
| **ADB history** | Separate tables (`usage_turns`, `audit_approvals`, `audit_git_actions`, `audit_broker_actions`, `usage_daily`) get a copy of SQLite's usage and audit rows every 5 minutes. Not used for search. |

## How a search is answered

Each memory item has an authority tier: **3** for Brain notes, **2** for documents, tasks, artifacts
and verifications, **1** for session messages. With ADB on, a search takes the 30 closest items by
vector cosine distance, multiplies each score by 1.35 / 1.12 / 1.0 for its tier, keeps at most 2 hits
per source (one session, one document), and folds near-duplicates (lexical similarity ≥ 0.92) into the
higher-authority hit as "also in" links. Scopes narrow the kinds: `brain`, `docs`, `sessions`,
`history`, `all`.

When ADB is off, or a search (from the PWA or `relay-ctl`) gets an error from ADB, the relay answers
from SQLite instead (`searchLocalFallback`) and labels the response `fallback: "sqlite_fts"`.

Every text is passed through the secret redactor before it goes to ADB. If redaction throws, that item
is not written. Indexing pauses above 18 GB used and history export stops at 19 GB. At 16 GB the
oldest session messages are pruned, 200 at a time.

## An agent searches memory

```mermaid
sequenceDiagram
  participant A as Agent (sandbox)
  participant C as relay-ctl
  participant B as Broker (relay)
  participant M as Memory index
  participant DB as Oracle ADB or SQLite

  A->>C: relay-ctl memory search "flaky upload test"
  C->>B: GET /broker/memory/search?q=... over /run/relay-broker/broker.sock
  Note over C,B: Authorization: RELAY_BROKER_TOKEN (sessionId:hmac)
  B->>B: check token, resolve the session's repo
  opt --all (other repos)
    B->>B: needs admin_read approval from you
  end
  B->>M: search(query, scope, repo, limit 15)
  alt ADB on
    M->>DB: vector search on memory_chunks
    M->>M: authority boost, 2 per source, fold duplicates
  else ADB off or failing
    M->>DB: documents_fts, artifacts_fts, session titles
  end
  Note over B,M: keep this repo's items and global Brain notes<br/>(no repo: this session's items and global notes)
  B->>B: audit to broker_audit
  B-->>C: hits (id, kind, title, snippet, score)
  C-->>A: printed list
  A->>C: relay-ctl memory get brain:... / related brain:...
```

Other commands: `memory get <id>` returns the full item, and `memory related <id>` walks the note
graph. Both refuse items from another repo unless you pass `--all` and approve `admin_read`. The
built-in `relay-memory` skill tells agents when to use them.

With ADB on, "this repo" means items whose repo is the session's repo (or listed in a Brain note's
`repos`). Library documents have no repo, so a repo session's search does not return them; the
SQLite fallback does. If ADB is on but failing, the agent gets the same SQLite fallback as the PWA,
still labelled `degraded`.

## What needs your approval

| Write | How it is gated |
| --- | --- |
| `relay-ctl memory propose` (new Brain note) | Always a tier 2 approval card titled "Save agent-proposed Brain note". Autonomy settings and session grants never skip it. It times out after 2 minutes. The card warns when a similar note (≥ 0.85) already exists. On approval the note is redacted, saved to `notes/brain/`, committed and indexed. |
| Agent edits a file in `uploaded_documents/notes/` | The mount is read-only, so the edit arrives as a permission request. You see a diff; on approval the relay writes, commits and indexes it. `Auto` session autonomy and `auto_edits` task autonomy still ask; only `full` skips the card. |
| Search or read in other repos (`--all`) | `admin_read` approval. |

## The first-message brief

When a session has **auto brief** on (`autoBrief`, per session or per task) and ADB is on, the relay
searches Brain notes before the session's first turn. It uses the first 600 characters of your
message, this repo plus global notes, and waits at most 1.5 seconds. Up to 3 hits are put in front of
the prompt as `[Relevant Second Brain notes …]` lines with their ids, so the agent can
`relay-ctl memory get` them. The brief goes to the agent only; it is not saved in your message.

## Where in the code

- Library and uploads: `src/server/documents.ts`; living notes, git and note images: `src/server/notes.ts`
- Brain note format and edges: `src/server/brainNotes.ts`; shared types: `src/shared/memory.ts`
- SQLite tables, FTS and `searchDocuments`: `src/server/db.ts`
- ADB: `src/server/adb/client.ts` (pool, circuit breaker, quota), `ddl.ts` (schema), `memoryIndex.ts`
  (search, graph), `indexer.ts` (what is indexed, SQLite fallback), `dedup.ts` (ranking),
  `historyStore.ts`, `routes.ts` (`/api/memory/*`, `/api/adb/*`)
- Index jobs, the 5-minute session debounce, the brief and the broker's memory hooks: `src/server/app.ts`
  (`scheduleSessionIndex`, `autoBrief`, `proposeBrainNote`); note edit approvals: `src/server/pathGuard.ts`,
  `src/server/autonomy.ts`
- Broker routes and approvals: `src/server/relayBroker.ts`; sandbox client: `docker/relay-ctl.mjs`;
  skill text: `src/server/builtinSkills.ts`

Previous: [Overview](01_overview.md), [Life of a chat turn](02_life_of_a_chat_turn.md). History:
[ADB search (superseded)](../../ai_plan/25_autonomous_db_search_and_history.md),
[broker](../../ai_plan/28_relay_diagnostics_and_actions_broker.md),
[document library](../../ai_plan/31_document_library_rework.md),
[Second Brain and RAG](../../ai_plan/32_autonomous_db_second_brain_and_rag_spec.md),
[note images](../../ai_plan/33_note_images_along_with_markdown.md).
