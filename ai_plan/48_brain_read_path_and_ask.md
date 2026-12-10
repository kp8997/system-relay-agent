# 48 — Brain read path: answers you can actually get back

Status: accepted · 2026-12-10 · area: data

## Problem

The write path works: the Monitor shows sessions, documents and Brain notes landing in
`memory_items`. The read path returns almost nothing. Reproduced from a sandbox on 2026-12-10:

| Query | Scope | Result |
| --- | --- | --- |
| "which company did I work at, employment history CV" | `all` | *No matching memory items* |
| same | `docs` | one unrelated Brain note (library documents never appear) |
| same | `sessions` | nothing |

Asking "what company did I work at?" or "what did we do last session?" in chat gets nowhere.

### Root causes

1. **Filtering after the top-K cut.** `OracleMemoryIndex.search` takes the 30 closest items across
   *every* repo and kind, and only then drops what the caller may not see. With thousands of session
   messages from other repos, those 30 are usually all filtered out, so the result is empty.
2. **Ask Brain sessions are blind.** "Ask Brain" creates a session with no repo. For a session with no
   repo, the broker keeps only *that session's own items* plus global Brain notes. Your other
   sessions and your library documents are invisible, so an Ask Brain session can't answer anything
   about your history.
3. **Library documents are hidden from repo sessions.** Documents have no repo, and the repo filter
   only lets global *Brain notes* through.
4. **The brief only covers Brain notes, and only the first turn.** The auto-brief searches
   `scope: "brain"` once. Documents and past sessions are never offered to the agent.
5. **Only the start of an item is embedded.** Each item gets one chunk, made from its first 4000
   bytes, and the embedding model reads ~512 tokens of that. A CV or a long answer is only
   searchable by its first paragraph.

## Decisions

### D1. One memory visibility rule, applied before ranking

New module `src/server/memoryVisibility.ts` defines a `MemoryViewer` and `canViewMemoryItem`:

| Viewer | Can see |
| --- | --- |
| `all` (the PWA; Ask Brain sessions; `--all` with `admin_read`) | everything |
| `repo` (session on repo R) | items of repo R, Brain notes listing R, its own session's items, and **unscoped knowledge**: Brain notes with no repos, library documents and tasks with no repo |
| `personal` (session with no repo) | everything with no repo (unscoped knowledge plus other repo-less sessions' messages and artifacts) and its own session's items |

The Oracle query applies a SQL superset of this rule (`repo_name IS NULL OR repo_name = :repo OR
session_id = :sid`) in both the vector and keyword legs, before `FETCH FIRST`. The exact rule then runs
in JS. The candidate pool grows from 30 to 60. The `hvx` index mode can't take extra SQL, so for a
restricted viewer it ranks 300 candidates and filters them in JS. The broker, the in-memory index and the SQLite fallback
all use the same function, so the four copies of the repo filter become one.

### D2. Ask Brain sessions get `memoryAccess: "all"`

`sessions.memory_access` (`repo` | `all`, default `repo`). Only the PWA can set `all` when it creates a
session (`POST /api/sessions`), and the Brain tab's Ask box is the only place that does. A session
with `all` searches, gets and walks related memory across every repo without an `admin_read` card. It
can also list and read other sessions (`relay-ctl sessions`, `relay-ctl session <id>`). This is a
read-only widening. It is safe because you start the session yourself from the Brain tab, it runs
in `plan` mode, and every write (`memory propose`, note edits) still asks.

### D3. A richer brief

- The brief searches **all kinds** the viewer can see (Brain, documents, sessions, artifacts) and
  drops hits from the current session. It returns up to 6 hits with the search snippet (about 220
  characters, capped at 280).
- Ask Brain sessions (`memoryAccess: "all"`) get a brief on **every turn**, plus a "Recent sessions"
  block: the last 6 non-empty sessions with their id, title, repo and age. That lets the agent answer
  "what did we do last time?" with `relay-ctl session <id>`.
- Other `autoBrief` sessions keep a first-turn-only brief, now with the wider search.
- The time budget grows from 1.5 s to 2.5 s. On a timeout or error the turn runs without a brief.
- The brief code moves into `src/server/memoryBrief.ts` so it can be tested.

### D4. Several chunks per item

`upsertItems` in `chunks` mode splits `title + content` into windows of about 1,200 characters with a
200-character overlap (cut at paragraph or sentence boundaries where possible). Each item gets at most
12 chunks. Search already takes `MAX` similarity over an item's chunks. Existing items keep one chunk
until they are re-indexed; run **Reindex** in Monitor after deploy.

### D5. Include a library note in the Brain

New column `documents.in_brain_at`. **Add to Brain** / **Remove from Brain** on a notes-zone document
(not under `notes/brain/`) sets or clears it and re-indexes the document. A document in the Brain:

- is indexed with authority tier **3**, the same as a Brain note, and `metadata.inBrain: true`. It
  keeps `source_kind = 'document'` and its `doc:` id, and the file stays where it is.
- is matched by `scope: "brain"` searches and by the brief's Brain lookups.
- shows in the Documents tab's **Brain** filter and in the Brain tab's list, marked as "from Documents".

API: `GET /api/memory/brain-documents`, `PUT /api/memory/brain-documents/:docId`,
`DELETE /api/memory/brain-documents/:docId`.

### D6. A smaller Brain tab

The Brain sidebar keeps four things:

1. **Ask box**: type a question and press Ask. It creates an Ask Brain session (`plan` mode,
   `memoryAccess: "all"`, `autoBrief: true`, `notes/` attached) with the question as its first
   message and opens it.
2. **New note**: Quick Capture, unchanged, including the duplicate guard.
3. **Add from Documents**: a picker of library notes not yet in the Brain. Picking one adds it (D5).
4. **The note list**: Brain notes plus included documents, with a title filter. An included document
   has a Remove action.

The scope chips, the repo filter, the superseded toggle and the hybrid memory search list are removed
from the sidebar. Semantic search lives in Ask now. `/api/memory/search` stays for Monitor and for
`relay-ctl`.

### D7. Agents are told to use memory

The built-in `relay-memory` skill and the brief header tell the agent to run `relay-ctl memory search`
before saying it does not know something about you or your past work.

## Out of scope

- Re-ranking with an LLM, query rewriting.
- Changing which items are indexed or when (the write path).
- `hvx` index mode chunking (Oracle manages chunks there).

## Tickets

1. Memory visibility rule applied before ranking (D1)
2. Ask Brain sessions with full memory access and a per-turn brief with recent sessions (D2, D3, D7)
3. Several embedding chunks per memory item (D4)
4. Include library notes in the Brain (D5)
5. Brain tab: Ask box, New note, Add from Documents (D6). Blocked by 2 and 4.
6. Architecture guide update (06 memory page, decisions.json)
