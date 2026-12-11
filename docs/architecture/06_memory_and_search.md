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
  BrainDoc["You add a library note to the Brain<br/>PUT /api/memory/brain-documents/:id"]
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
  BrainDoc -->|"re-indexed as tier 3"| ADB
  Propose -->|"indexed straight away"| ADB
  Jobs -->|"redact secrets, embed"| ADB
```

## The pieces

| Piece | What it is |
| --- | --- |
| **Document library** | Files in `uploaded_documents/tasks/` (Markdown PRDs only) and `uploaded_documents/notes/` (`.md`, `.txt`, `.json`, `.yaml`, `.csv`, `.pdf`, `.docx`, images). Upload checks size, the library quota, magic bytes and path escapes. Text is extracted into the `documents` row and `documents_fts`. An image's caption becomes its searchable text. |
| **Living notes** | `notes/` is its own git repo. Every save (`saveLivingNote`) writes the file, commits it, and upserts the `documents` row, so notes have history, diffs and revert. |
| **Brain documents** | A library note (notes zone, outside `notes/brain/`) with `documents.in_brain_at` set, from **Add to Brain** in Documents or **Add from Documents** in the Brain tab. The file stays where it is. It is indexed as a `document` with authority tier 3 and `metadata.inBrain`, and `scope: brain` searches match it. |
| **Note images** | Stored once under `notes/_images/<sha256[:16]>.<ext>` and listed in an `images:` front-matter block. `_images/` is excluded from the notes git repo. Images are not indexed. |
| **Second Brain notes** | Notes under `notes/brain/*.md` with front matter: `id`, `title`, `kind` (`til`, `decision`, `pattern`, `postmortem`, `reference`), `status` (`active` or `superseded`), `repos`, `tags`, `derived_from`, `supersedes`, `links`. `[[wikilinks]]` in the body become graph edges. A `derived_from` of `session:<id>#<messageId>` links to that message (agent proposals point at the session's latest message). |
| **SQLite FTS5** | `documents_fts` and `artifacts_fts` in `relay.db`, ranked with `bm25`. Always on. Session messages are not in FTS; without ADB, sessions match on title only. |
| **Oracle ADB memory** | `memory_items` holds one row per message, document, task, Brain note, artifact or verification. Its text is split into windows of about 1,200 characters (200 overlap, at most 12), each with its own embedding in `memory_chunks`, made in the database with `VECTOR_EMBEDDING`. A search scores an item by its best chunk. Items indexed before plan 48 keep one chunk until you run Reindex. `memory_edges` plus the `relay_brain_graph` property graph hold `DERIVED_FROM`, `LINKS_TO` and `SUPERSEDES` links. |
| **ADB history** | Separate tables (`usage_turns`, `audit_approvals`, `audit_git_actions`, `audit_broker_actions`, `usage_daily`) get a copy of SQLite's usage and audit rows every 5 minutes. Not used for search. |

## Who can see what

One rule (`src/server/memoryVisibility.ts`) decides which items a search may return. The broker, the
ADB search, the in-memory index and the SQLite fallback all use it.

| Reader | Sees |
| --- | --- |
| You (the PWA), an **Ask Brain** session, `--all` with `admin_read` | everything |
| A session on repo R | items of R, Brain notes that list R, its own session, and unscoped knowledge: Brain notes with no repos, library documents and tasks with no repo |
| A session with no repo | every item with no repo (unscoped knowledge plus repo-less sessions' messages and artifacts), and its own session |

Ask Brain sessions have `sessions.memory_access = 'all'`. Only the PWA can set it, when you start one
from the Brain tab's Ask box. They run in `plan` mode. Without an `admin_read` card they can search,
get and walk memory in every repo, and list and read other sessions (`relay-ctl sessions`,
`relay-ctl session <id>`). Tasks, logs and verifications in other repos still need `admin_read`.

## How a search is answered

Each memory item has an authority tier: **3** for Brain notes and Brain documents, **2** for documents,
tasks, artifacts and verifications, **1** for session messages. With ADB on, the visibility rule is
applied in SQL first (`repo_name` / `session_id`), so other repos' rows never take up places. Then a
search takes the 60 closest items by vector cosine distance plus the 60 best Oracle Text keyword matches (in `hvx` index mode, which cannot take the extra SQL, 300 candidates filtered afterwards), multiplies each score by 1.35 / 1.12 / 1.0 for its tier, keeps at most 2 hits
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
  B->>M: search(query, scope, viewer, limit 15)
  alt ADB on
    M->>DB: vector search on memory_chunks
    M->>M: authority boost, 2 per source, fold duplicates
  else ADB off or failing
    M->>DB: documents_fts, artifacts_fts, session titles
  end
  Note over B,M: visibility rule applied before ranking<br/>(repo, no repo, or Ask Brain: everything)
  B->>B: audit to broker_audit
  B-->>C: hits (id, kind, title, snippet, score)
  C-->>A: printed list
  A->>C: relay-ctl memory get brain:... / related brain:...
```

Other commands: `memory get <id>` returns the full item, and `memory related <id>` walks the note
graph. Both refuse items from another repo unless you pass `--all` and approve `admin_read`. The
built-in `relay-memory` skill tells agents when to use them.

"This repo" means items whose repo is the session's repo, or listed in a Brain note's `repos`. Library
documents have no repo and count as unscoped knowledge, so every session can find them. If ADB is on
but failing, the agent gets the same SQLite fallback as the PWA, still labelled `degraded`.

## What needs your approval

| Write | How it is gated |
| --- | --- |
| `relay-ctl memory propose` (new Brain note) | Always a tier 2 approval card titled "Save agent-proposed Brain note". Autonomy settings and session grants never skip it. It times out after 2 minutes. The card warns when a similar note (≥ 0.85) already exists. On approval the note is redacted, saved to `notes/brain/`, committed and indexed. |
| Agent edits a file in `uploaded_documents/notes/` | The mount is read-only, so the edit arrives as a permission request. You see a diff; on approval the relay writes, commits and indexes it. `Auto` session autonomy and `auto_edits` task autonomy still ask; only `full` skips the card. |
| Search or read in other repos (`--all`) | `admin_read` approval. |
| `relay-ctl skill save` (new global skill) | Always a tier 2 card showing the skill's `SKILL.md`; autonomy never skips it. See [Security boundaries](03_security_boundaries.md). |

## The memory brief

`src/server/memoryBrief.ts` builds a brief that goes in front of the prompt. It goes to the agent
only and is not saved in your message.

- **Ask Brain sessions**: on every turn.
- **Other sessions with auto brief on** (`autoBrief`, per session or per task): on the first turn.

It searches every kind the session may see (Brain, documents, sessions, artifacts) with the first 600
characters of your message, leaves out the session's own messages, and waits at most 2.5 seconds. Up
to 6 hits become `[Relevant memory …]` lines with id, kind, title, path and the search snippet (about 220 characters).
Ask Brain sessions also get a `[Recent sessions …]` block: the last 6 sessions with id, title, repo
and age, so "what did we do last time?" can be answered with `relay-ctl session <id>`. With ADB off
or failing, the brief uses the SQLite fallback.

## The Brain tab

The sidebar has an **Ask** box (starts an Ask Brain session with your question as its first message,
`notes/` attached), **Note** (Quick Capture with the duplicate guard), **Add from Documents**
(includes a library note), and the list of Brain notes and Brain documents with a title filter.

## Where in the code

- Library and uploads: `src/server/documents.ts`; living notes, git and note images: `src/server/notes.ts`
- Brain note format and edges: `src/server/brainNotes.ts`; shared types: `src/shared/memory.ts`
- Visibility rule: `src/server/memoryVisibility.ts`; brief: `src/server/memoryBrief.ts`; chunking:
  `src/server/adb/chunking.ts`
- SQLite tables, FTS and `searchDocuments`: `src/server/db.ts`
- ADB: `src/server/adb/client.ts` (pool, circuit breaker, quota), `ddl.ts` (schema), `memoryIndex.ts`
  (search, graph), `indexer.ts` (what is indexed, SQLite fallback), `dedup.ts` (ranking),
  `historyStore.ts`, `routes.ts` (`/api/memory/*`, `/api/adb/*`)
- Index jobs, the 5-minute session debounce and the broker's memory hooks: `src/server/app.ts`
  (`scheduleSessionIndex`, `buildMemoryBrief`, `proposeBrainNote`); note edit approvals: `src/server/pathGuard.ts`,
  `src/server/autonomy.ts`
- Broker routes and approvals: `src/server/relayBroker.ts`; sandbox client: `docker/relay-ctl.mjs`;
  skill text: `src/server/builtinSkills.ts`

Previous: [Overview](01_overview.md), [Life of a chat turn](02_life_of_a_chat_turn.md). History:
[ADB search (superseded)](../../ai_plan/25_autonomous_db_search_and_history.md),
[broker](../../ai_plan/28_relay_diagnostics_and_actions_broker.md),
[document library](../../ai_plan/31_document_library_rework.md),
[Second Brain and RAG](../../ai_plan/32_autonomous_db_second_brain_and_rag_spec.md),
[note images](../../ai_plan/33_note_images_along_with_markdown.md),
[Brain read path](../../ai_plan/48_brain_read_path_and_ask.md).
