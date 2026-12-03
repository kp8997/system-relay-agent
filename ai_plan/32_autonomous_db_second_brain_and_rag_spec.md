# 32 — Oracle Autonomous AI DB: Second Brain, Hybrid RAG, and Durable History

Status: proposed (2026-12-03). Supersedes and expands plan 25 (`25_autonomous_db_search_and_history.md`). Builds on plans 21 (`storage_jobs` outbox, nightly scheduler, OCI Object Storage setup), 26 (storage isolation), 28 (`relayBroker.ts`, `relay-ctl`, fail-closed `redactor.ts`), and 31 (unified Document Library rework, `DocumentEditorView`, `DocumentRowMenu`, synchronized `archived_at` lifecycle, clean frontmatter/comment stripping).

## Why

The Always Free Oracle Autonomous AI Database 26ai (`systemagent`, `ap-singapore-1`, 20 GB storage, 30 concurrent sessions, CPU-only) is currently unused. Local SQLite stays the hot path for streaming, approvals, and workspace operations; the ADB serves as a **secondary converged store** for three capabilities SQLite alone cannot provide:

1. **Unified Hybrid RAG across app history and knowledge.** SQLite FTS5 covers documents and artifacts only, missing cross-session semantic recall (*"that session where we fixed the iOS SSE gap"*) and mixing badly with exact-token lookups (`relayBroker.ts`, `ECONNRESET`). Oracle 26ai combines Oracle Text + in-DB ONNX vectors (`CREATE HYBRID VECTOR INDEX` + `DBMS_HYBRID_VECTOR.SEARCH`) in one index.
2. **A Git-backed Second Brain with graph relationships.** Raw chat transcripts contain dead ends, noisy debugging, and superseded plans. Separating automatic episodic history from curated Markdown notes (`uploaded_documents/notes/brain/*.md` with YAML frontmatter), linked via a zero-duplication Oracle 26ai SQL/PGQ Property Graph (`CREATE PROPERTY GRAPH` / `GRAPH_TABLE`), turns past sessions, ADRs, tasks, verifications, and new learnings into compounding, queryable memory for both the user and sandboxed ACP agents.
3. **Durable usage and audit history off the VM.** In `src/server/db.ts`, `turn_usage` and `approvals` use `ON DELETE CASCADE` from `sessions`, and `broker_audit` is pruned locally. Exporting them to an append-only, insert-only Oracle ADB schema preserves long-term cost/token analytics and a tamper-resistant audit trail across session deletes and VM rebuilds.

### Goals (in priority order)

1. **Zero hard dependency on ADB:** The relay, chat, Document Library, and sandboxes work 100% when ADB is `off`, `stopped`, or unreachable. UI search falls back gracefully to local SQLite FTS5 and session filtering.
2. **Durable off-VM usage & audit history:** Exported via outbox jobs before local cascades, surfaced in a Monitor **Usage history** sub-tab.
3. **Unified Hybrid RAG + Second Brain UX:** Dedicated **Brain** tab on the left `ActivityRail` for fast mobile/desktop recall, Quick Capture, and graph browsing, tightly integrated with Plan 31's `DocumentLibrary`.
4. **Pull-based Agentic RAG & safe capture:** Sandboxed agents query memory and propose curated notes through Plan 28's broker (`relay-ctl memory`) and a new relay-managed skill (`relay-memory`), keeping ADB credentials strictly outside sandboxes.

### Out of scope / Explicitly rejected

- **Moving hot-path data to ADB:** `events`, `pending_turns`, active session state, `message_attachments` binary files, `verification_media`, and backups stay in local SQLite, volumes, Google Drive, and OCI Object Storage.
- **Indexing raw repository source code or raw image/video pixels:** Agents inspect code directly inside the sandbox; indexing raw code churns and exhausts the 20 GB cap. Binary media cannot be embedded by text ONNX models and stays on disk / Drive (indexed via surrounding text/metadata only).
- **Oracle Select AI / Select AI Agent (`DBMS_CLOUD_AI`, `DBMS_CLOUD_AI_AGENT`):** Requires Oracle to invoke external paid LLM or OCI GenAI APIs. Our existing ACP providers (`agy`, `claude`, and future CLIs) already provide superior code/knowledge reasoning on existing provider auth.
- **Direct Oracle 26ai MCP connections from sandboxes:** Exposes DB/wallet credentials and violates the sandbox security boundary. All agent access routes through `/run/relay-broker/broker.sock`.

---

## Principles, Security & Always Free Guardrails

1. **SQLite + Git are canonical; ADB is secondary & rebuildable.**
   - Every `memory_items` row and `memory_edges` relationship in ADB is derived from SQLite or Git (`uploaded_documents/notes/` and `uploaded_documents/tasks/`) and can be rebuilt from scratch via `adb_reindex_all`.
   - History tables (`usage_*`, `audit_*`) are the archival exception: rows are confirmed exported to ADB *before* SQLite session deletion cascades local `turn_usage`/`approvals`.
2. **Ports with an `off` default.**
   - Introduce `MemoryIndex` and `HistoryStore` interfaces with `noop` and `oracle` adapters selected in `relay_settings` / server config (same pattern as `AgentProviderAdapter` and `ObjectStore`).
3. **Outbox, never inline.**
   - Every ADB write runs asynchronously through Plan 21's `storage_jobs` (`background` lane, idempotent `MERGE` on natural keys, exponential backoff retries). No chat stream, HTTP request, or ACP turn ever awaits an ADB write.
4. **Fail-closed secret redaction (`src/server/redactor.ts`).**
   - Every payload leaving the VM for ADB passes through `redactValue` before leaving the relay process.
   - Add `ADB_PASSWORD` and `ADB_WALLET_PASSWORD` to `DEFAULT_SECRET_ENV_KEYS` in `src/server/redactor.ts` so DB credentials can never leak into indexed text or broker logs.
   - **Fail-closed:** if redaction throws, abort the index job and never write unredacted text to ADB.
5. **Zero sandbox credentials.**
   - The ADB wallet (`~/adb-wallet/wallet`, permissions `700`/`600`) lives outside any repo and outside every sandbox-readable mount.
   - Only the `relay` container (`deploy/docker-compose.prod.yml`) mounts the wallet read-only and receives `ADB_PASSWORD` / `ADB_WALLET_PASSWORD` as secrets/env. Neither `relay-proxy` nor `system-relay-sandbox` can reach or read them.
6. **Verified Always Free network & connection profile (carried from Plan 25).**
   - Instance: `systemagent`, Always Free, Oracle AI Database 26ai, region `ap-singapore-1` (same region as VM).
   - Network ACL: Always Free has no private endpoint, so the public endpoint (`adb.ap-singapore-1.oraclecloud.com:1522`) uses "Specified IPs and VCNs" restricted to the VM's reserved public IP. Update the ACL if the VM IP is ever replaced.
   - Transport: mTLS **Required**, service `systemagent_low` (no parallelism, lowest CPU overhead), `tcps` on port `1522`, `ssl_server_dn_match=yes`. Fallback if wallet distribution is ever awkward: switch mTLS to "Not required" (TLS-only + IP ACL + DB password).
   - Driver: `oracledb` (Node.js **thin mode**, zero Oracle Instant Client), passing `configDir` + `walletLocation` (containing `tnsnames.ora` and `ewallet.pem`) and `walletPassword`. Pool of `1–3` connections (well under Always Free's 30-session cap), short query/connect timeouts, and a circuit breaker that marks the ADB port `degraded` in Monitor after consecutive failures.
7. **Always Free lifecycle & 20 GB no-charge guardrails.**
   - **Keep-alive:** Always Free ADB auto-stops after 7 consecutive days of inactivity and is reclaimed after ~90 cumulative stopped days. A nightly `adb_health_check` job inside Plan 21's scheduler keeps it active automatically. Never auto-start a stopped DB from code; if stopped, report `stopped` (non-fatal) in Monitor.
   - **Size-driven retention (20 GB ceiling):** Always Free cannot auto-scale or incur overage charges—exceeding 20 GB simply fails writes. The nightly `adb_health_check` checks tablespace bytes (`USER_SEGMENTS` / ADB storage metrics):
     - `< 12 GB`: normal operation (`ok`).
     - `>= 12 GB`: surface warning in Monitor and push alert (`warn`).
     - `>= 16 GB`: prune oldest Layer 1 `session_message` rows (by session `last_activity`) in batches. **Never** auto-prune `brain_note` items or `usage_*`/`audit_*` history.
     - `>= 18 GB`: pause new `memory_*` indexing; `usage_*` and `audit_*` history writes continue.
     - `>= 19 GB`: hard stop all ADB writes and mark state `degraded` (`quota_guard`).

---

## Two-Layer Memory Model, Data Inventory & Anti-Duplication

To make the database richer over time without poisoning RAG with verbatim duplicates or stale chat transcripts, all indexed memory is split into two distinct layers.

### Layer 1 — Automatic Episodic & App History (Zero LLM Token Cost)

Generated deterministically by Node.js background jobs from SQLite/files → `redactor.ts` → ADB:

| `source_kind` | Source in App | What Gets Indexed | Excluded |
| --- | --- | --- | --- |
| `session_message` | `messages` (`role IN ('user', 'assistant')`) joined with `sessions.title`, `sessions.repo_name`, and `message_attachments` | Redacted message text, session title, repo, timestamp. If `message_attachments` exist on `message_id`, prepend `[Attached image: <filename>]` so your prompt + the multimodal assistant's analysis make chat screenshots searchable automatically. | `events` stream, `thought_delta`, raw tool stdout, full git diffs |
| `artifact` | `artifacts` (`file`, `mermaid`, `plan`) | Title, `file_path`, repo, content (redacted), deduped against `messages` via `content_sha256` | Duplicate raw plan text already captured in the originating `assistant` message |
| `document` | `documents` (`originals`, non-brain `notes`, `tasks`) via `extracted_text` | Title, `relative_path`, zone, extracted text (PDF/DOCX/MD/TXT/JSON/YAML/CSV) with HTML comments stripped. For binary images uploaded to `originals/` (`extraction_status = 'binary'`), index `title`, `filename`, and optional user caption stored in `extracted_text`. | Raw binary bytes (PDF blobs, PNG/JPEG/WEBP pixels) |
| `verification` | `verification_jobs`, `verification_media`, `task_runs` | Repo, kind, state, manifest `steps_json` (step names, status, detail), `error`, `drive_folder_url`, media filenames, and `task_runs.summary` / `error` | Screenshot/video files, Playwright traces |
| `task` | `tasks` + PRD file body (`prdTasks.ts`) | Title, clean body (`stripHtmlComments`), repo, branch, labels, state | HTML template comments, `#` YAML comments |

*Note on raw repo code & `ai_plan/` / `docs/adr/`:* Existing repositories (`repos/`) are not bulk-indexed by default; however, `.md` artifacts created in sessions and living `notes/` are indexed, and `adb_index_repo_docs` may optionally index a repo's `ai_plan/` and `docs/` Markdown files when explicitly enabled per repo.

### Layer 2 — Curated Second Brain (`brain_note`)

Canonical Second Brain entries live inside the **existing Git-tracked Markdown folder** at `uploaded_documents/notes/brain/*.md` (managed by `src/server/notes.ts`, backed up by Plan 21 to OCI Object Storage, and viewable/editable in Plan 31's `DocumentLibrary`).

Using `uploaded_documents/notes/brain/` means:
- **Zero lock-in:** If Always Free ADB is ever stopped or lost, `adb_reindex_all` rebuilds every vector, metadata filter, and graph edge directly from Git.
- **Full history & Obsidian compatibility:** Every change gets Git commits, diffs, and revert support in `notes/.git`.

#### Frontmatter & Wikilink Schema (`src/server/brainNotes.ts`)

Add a small, zero-dependency parser modeled directly on `src/server/prdTasks.ts` (line-oriented key/value + inline list parsing, never executing YAML):

```markdown
---
id: brain_01JXYZ9A
title: Oracle ADB Thin Mode mTLS Wallet Setup
kind: til            # til | decision | pattern | postmortem | reference
status: active       # active | superseded
repos: [system-relay-agent]
tags: [oracle-adb, node-oracledb, tls]
derived_from: [session:sess_abc123]
supersedes: []       # optional list of older brain_<id> entries replaced by this note
links: [notes/brain/docker-secrets.md]
created_at: 2026-12-03T07:00:00Z
updated_at: 2026-12-03T07:00:00Z
---

## Takeaway
`node-oracledb` thin mode reads `ewallet.pem` (not `cwallet.sso`)...
```

- When indexing a `brain_note`, strip the YAML frontmatter and HTML comments (`stripHtmlComments`) from `content` (matching Plan 31's clean body extraction) while populating structured columns and extracting `derived_from`, `supersedes`, `links`, and inline `[[slug]]` wikilinks into `memory_edges`.

### 4-Layer Anti-Duplication & Authority Ranking

1. **Ingest dedup (`content_sha256`):** Normalize whitespace on redacted text and compute SHA-256 before writing to ADB. If an identical `content_sha256` already exists within the same `source_group_key` (for example, a Plan written as an `assistant` message, extracted as an `artifact`, and saved as a repo doc), keep the highest `authority_tier` copy as the single indexed vector item and append the secondary IDs to `metadata.also_in` + a `SAME_SOURCE` edge.
2. **Authority tiers & status:**
   - Tier `3`: `brain_note` (curated truth)
   - Tier `2`: `artifact`, `document`, `task`, `verification`
   - Tier `1`: `session_message` (episodic history)
   - Default searches filter `status = 'active'` (excluding `superseded` and `archived` unless requested) and weight scores by authority tier so clean Brain notes outrank noisy raw chat turns.
3. **Query-time diversity & near-duplicate collapse:**
   - Over-fetch top `25–30` candidates from hybrid search, cap to at most `2` hits per `source_group_key` (`ROW_NUMBER() OVER (PARTITION BY source_group_key ORDER BY final_score DESC)`), and collapse near-identical snippets across remaining hits (cosine similarity `> 0.92` on top items) by keeping the highest-authority hit and attaching `"alsoIn": [...]` references.
4. **Capture-time similarity guard:**
   - Before saving a new `brain_note` (from the UI or via `relay-ctl memory propose`), `POST /api/memory/similar` checks active `brain_note` rows for cosine similarity `>= 0.85` and surfaces choices: **Update existing**, **Supersede old note**, **Link as related**, or **Keep separate**.

---

## Oracle AI Database 26ai Schema, ONNX Model, Hybrid Vector Index & SQL/PGQ Graph

### 1. In-DB ONNX Embedding Model

- Load a pre-augmented ONNX embedding model directly from OCI Object Storage (reusing Plan 21's bucket/OCI setup) via `DBMS_VECTOR.LOAD_ONNX_MODEL_CLOUD` so embeddings run locally in ADB at **$0 per call** and zero text leaves Oracle:
  - **Recommended default:** `multilingual_e5_small` (`384` dims, `FLOAT32`) if mixing English and Vietnamese/multilingual notes; adapter prepends `"passage: "` when indexing and `"query: "` when searching.
  - **Alternative:** `all_MiniLM_L12_v2` (`384` dims, `FLOAT32`) for English-only notes (no prefix required).
- Store the active model name, dimension, and prefix convention in `memory_meta`. Changing model triggers `adb_reindex_all` (no schema drop needed when dimension stays `384`).
- **Footprint estimate:** 384-dim `FLOAT32` is ~1.5 KB per chunk; 100,000 chunks ≈ 150 MB of vector data + ~150–250 MB index + ~150–400 MB ONNX model, fitting easily inside the 20 GB Always Free limit.

### 2. Part A Schema — Memory & Property Graph

```sql
CREATE TABLE memory_meta (
  key         VARCHAR2(64) PRIMARY KEY,
  value       VARCHAR2(512) NOT NULL,
  updated_at  TIMESTAMP WITH TIME ZONE NOT NULL
);

CREATE TABLE memory_items (
  id                VARCHAR2(128) PRIMARY KEY,       -- e.g. brain:01J..., msg:<id>, art:<id>, doc:<id>, ver:<id>, task:<id>
  source_kind       VARCHAR2(24) NOT NULL,           -- brain_note | artifact | document | task | verification | session_message
  authority_tier    NUMBER(1) NOT NULL,              -- 3=brain_note, 2=artifact/doc/task/ver, 1=session_message
  status            VARCHAR2(16) DEFAULT 'active' NOT NULL, -- active | superseded | archived
  source_group_key  VARCHAR2(128) NOT NULL,          -- session:<id> | doc:<id> | brain:<id> | task:<id>
  repo_name         VARCHAR2(256),
  session_id        VARCHAR2(64),
  message_id        VARCHAR2(64),
  file_path         VARCHAR2(512),
  title             VARCHAR2(512),
  content           CLOB NOT NULL,
  content_sha256    VARCHAR2(64) NOT NULL,
  metadata          JSON,
  created_at        TIMESTAMP WITH TIME ZONE NOT NULL,
  updated_at        TIMESTAMP WITH TIME ZONE NOT NULL
);

CREATE INDEX idx_memory_items_filter
  ON memory_items (status, source_kind, repo_name, updated_at DESC);
CREATE INDEX idx_memory_items_session
  ON memory_items (session_id);
CREATE INDEX idx_memory_items_sha
  ON memory_items (content_sha256);
```

#### Native 26ai Hybrid Vector Index

Configure a vectorizer preference tuned for Always Free RAM (`IVF` instead of memory-heavy `HNSW`) and explicit batch sync so background indexing jobs don't thrash CPU per row:

```sql
BEGIN
  DBMS_VECTOR_CHAIN.CREATE_PREFERENCE(
    pref_name => 'relay_memory_vectorizer',
    pref_type => DBMS_VECTOR_CHAIN.VECTORIZER,
    params    => JSON('{
      "vector_idxtype": "ivf",
      "distance": "cosine",
      "model": "RELAY_EMBED_MODEL",
      "by": "words",
      "max": 300,
      "overlap": 40
    }')
  );
END;
/

CREATE HYBRID VECTOR INDEX memory_items_hvx
  ON memory_items (content)
  FILTER BY (source_kind, status, repo_name, authority_tier)
  PARAMETERS ('VECTORIZER relay_memory_vectorizer MAINTENANCE MANUAL SYNC (MANUAL)');
```

- **Sync strategy:** At the end of each `storage_jobs` ADB batch (and immediately after an interactive `brain_note` save when ADB is online), call `CTX_DDL.SYNC_INDEX('memory_items_hvx')`.
- **Querying:** Execute `DBMS_HYBRID_VECTOR.SEARCH` with `"search_fusion": "RERANK"`, `"search_scorer": "WRRF"` (Weighted Reciprocal Rank Fusion), and `"filter_by"` predicates (`status = 'active'`, optional `repo_name`, `source_kind`), followed by a SQL outer query applying `authority_tier` weighting and `ROW_NUMBER() OVER (PARTITION BY source_group_key ...)` diversity capping.
- **Fallback clause:** If any Always Free service restriction prevents a specific `CREATE HYBRID VECTOR INDEX` option on `systemagent`, `OracleMemoryIndex` transparently falls back to an explicit `memory_chunks(embedding VECTOR(384, FLOAT32))` table with `CREATE VECTOR INDEX ... ORGANIZATION NEIGHBOR PARTITIONS` (`IVF`) + Oracle Text index + SQL RRF—keeping all APIs, broker tools, and UI identical.

#### Zero-Duplication SQL/PGQ Property Graph

```sql
CREATE TABLE memory_edges (
  id          VARCHAR2(128) PRIMARY KEY,
  src_id      VARCHAR2(128) NOT NULL REFERENCES memory_items(id) ON DELETE CASCADE,
  dst_id      VARCHAR2(128) NOT NULL REFERENCES memory_items(id) ON DELETE CASCADE,
  rel_type    VARCHAR2(32) NOT NULL,  -- DERIVED_FROM | LINKS_TO | SUPERSEDES | APPLIES_TO | SAME_SOURCE
  created_at  TIMESTAMP WITH TIME ZONE NOT NULL
);

CREATE INDEX idx_memory_edges_src ON memory_edges (src_id, rel_type);
CREATE INDEX idx_memory_edges_dst ON memory_edges (dst_id, rel_type);

CREATE PROPERTY GRAPH relay_brain_graph
  VERTEX TABLES (
    memory_items
      KEY (id)
      LABEL item
      PROPERTIES (id, source_kind, authority_tier, status, repo_name, title, file_path)
  )
  EDGE TABLES (
    memory_edges
      KEY (id)
      SOURCE KEY (src_id) REFERENCES memory_items (id)
      DESTINATION KEY (dst_id) REFERENCES memory_items (id)
      LABEL rel
      PROPERTIES (rel_type)
  );
```

Used via `GRAPH_TABLE(relay_brain_graph MATCH ...)` to fetch 1–2 hop backlinks, provenance (`DERIVED_FROM`), superseding chains (`SUPERSEDES`), and repo-level links combined with vector similarity neighbors in a single query.

### 3. Part B Schema — Durable Usage & Audit History

Carried forward from Plan 25 and extended with Plan 28's `broker_audit`:

| SQLite Source | ADB Table | Natural Key (`MERGE`) | Notes |
| --- | --- | --- | --- |
| `turn_usage` | `usage_turns` | `turn_usage.id` | Tokens, provider, model, duration, stop reason |
| `approvals` | `audit_approvals` | `approvals.id` | Tool, tier, status, decision, truncated `detail_json` |
| GitHub broker actions | `audit_git_actions` | `<actionId>` | Commit, push, PR; session, repo, outcome, URL |
| `broker_audit` | `audit_broker_actions` | `broker_audit.id` | Plan 28 Tier A/B/C broker requests & outcomes |
| Nightly SQL rollup | `usage_daily` | `(day_utc, provider_id, model_id)` | Built nightly in SQL inside ADB |

- **SQLite migration (additive):** Add `exported_at TEXT` to `turn_usage`, `approvals`, and `broker_audit` in `src/server/db.ts`.
- **Pre-delete export guard:** Before `deleteSession` (or transcript-pruning archive) cascades `turn_usage` and `approvals`, attempt a flush of unexported rows for that session when ADB is enabled. If ADB is `off`, log and proceed normally; if `on` and reachable, export and set `exported_at` first.
- **Least privilege:** Connect history writes using a separate DB user (or role) granted `INSERT, SELECT` only on `audit_*` and `usage_*` (never `UPDATE` or `DELETE` on audit rows), separating tamper-resistant audit history from rebuildable `memory_*` upserts.

---

## Background Jobs (`storage_jobs` Integration)

Extend `STORAGE_JOB_KINDS` in `src/shared/storage.ts` and register handlers in `src/server/storage/`:

| Job Kind | Trigger | Action |
| --- | --- | --- |
| `adb_index_session` | Session idle 5 min after new messages, and on archive | Read `messages` + `message_attachments` filenames, run fail-closed `redactor.ts`, dedup by `content_sha256`, `MERGE` into `memory_items`, sync HVX index |
| `adb_unindex_session` | Session deleted | Delete `session_message` rows for `session_id` (keep linked `brain_note` rows and update their provenance status if needed; keep `usage_*`/`audit_*` intact) |
| `adb_index_document` | Document uploaded, living note saved, task saved, or `archived_at` toggled | Read clean body (stripping HTML comments & Brain YAML frontmatter), run `redactor.ts`, dedup, `MERGE` into `memory_items` + rebuild `memory_edges`, sync HVX index |
| `adb_unindex_document` | Document or living note deleted (`DELETE /api/documents/...`) | Remove `memory_items` row & outgoing `memory_edges`, sync HVX index |
| `adb_index_artifact` | Artifact extracted at end of turn (`artifacts.ts`) | Run `redactor.ts`, check `content_sha256` against existing `session_message` / `document`, `MERGE` or link via `metadata.also_in` |
| `adb_index_verification` | Verification job or task run completes | Redact summary/steps/error/media filenames, `MERGE` into `memory_items` |
| `adb_reindex_all` | Manual button in Monitor or embedding model change | Rebuild all Layer 1 + Layer 2 `memory_items` and `memory_edges` from SQLite + `uploaded_documents/` |
| `adb_export_history` | Every 5 min when `exported_at IS NULL` rows exist, nightly, and pre-session-delete | Export `turn_usage`, `approvals`, `broker_audit`, and GitHub actions; stamp `exported_at` in SQLite |
| `adb_rollup_usage` | Nightly (after `adb_export_history`) | Aggregate `usage_daily` in SQL inside ADB |
| `adb_health_check` | Nightly (and manual Monitor check) | Ping ADB (keeps Always Free awake < 7 days), record tablespace GB, enforce 16/18/19 GB pruning/guardrails |

---

## Agentic RAG via Plan 28 Broker (`relay-ctl memory`) & Built-in Skill (`relay-memory`)

Sandboxed agents query memory and propose new Second Brain notes strictly through `src/server/relayBroker.ts` over `/run/relay-broker/broker.sock`, preserving every Plan 28 security invariant.

### 1. Broker Endpoints & CLI (`docker/relay-ctl.mjs`)

| CLI Command | Broker Endpoint | Tier & Scope Rules |
| --- | --- | --- |
| `relay-ctl memory search "<q>" [--repo R] [--kind K] [--scope S] [--all] [--limit N]` | `GET /broker/memory/search` | **Tier A (automatic, `pathGuard` Tier 0 `read`).** Repo sessions search global `brain_note`s (`repos = []` or matching `session.repoName`) plus `session.repoName`'s artifacts, docs, tasks, verifications, and sessions. Context-only sessions (`repoName === null`) search `brain_note`s + their own session/attached docs. Passing `--all` to search *other* repos' sessions requires Tier C `admin_read` grant (matching `relay-ctl sessions --all`). |
| `relay-ctl memory get <id>` | `GET /broker/memory/items/:id` | **Tier A (`pathGuard` Tier 0 `read`).** Returns full redacted content + frontmatter/metadata; enforces the same repo/global-brain visibility rules (`403` otherwise). |
| `relay-ctl memory related <id>` | `GET /broker/memory/items/:id/related` | **Tier A (`pathGuard` Tier 0 `read`).** Runs SQL/PGQ 1–2 hop graph query + vector neighbors, filtering results by caller visibility. |
| `relay-ctl memory propose --mode create\|update\|supersede --title "..." --kind <k> --body-file <path> [--target <id>] [--repos ...] [--tags ...]` | `POST /broker/memory/propose` | **Tier B (ALWAYS user-approved).** `pathGuard.ts` classifies clean `relay-ctl memory propose` as Tier 1/2 (never Tier 0). Server runs fail-closed `redactor.ts` + ADB similarity check (`>= 0.85`), holds up to `120 s`, and emits an interactive approval card (`detail.kind = "brain_note_propose"`, **never** auto-approved silently by `auto` or `full` autonomy) showing the exact redacted Markdown content/diff and similar-note warnings. On **Approve**, writes via `src/server/notes.ts` to `notes/brain/*.md` (Git-committed) and enqueues `adb_index_document`. |

Every broker response passes through `redactValue` (fail-closed `500` on error) and writes an entry to `broker_audit`.

### 2. Relay-Managed Built-in Skill (`relay-memory` in `src/server/builtinSkills.ts`)

Ship a third relay-managed skill alongside `verify-feature` and `relay-diagnostics`:
- **When to recall:** Before writing a complex plan, when diagnosing a recurring error, or when checking user architectural decisions/conventions, run `relay-ctl memory search "<topic>"` and `relay-ctl memory related <id>`.
- **How to capture proactively:** When the user asks to save a takeaway, decision, or postmortem to their Second Brain:
  1. Search first (`relay-ctl memory search`) to avoid creating duplicates.
  2. Decide whether to `create`, `update`, or `supersede` an existing `brain_note`.
  3. Draft a concise, atomic Markdown note with `derived_from: session:<id>` (never copy raw secrets or huge diffs).
  4. Submit via `relay-ctl memory propose` so the user approves the clean redacted note in one tap.

---

## HTTP API & PWA UI Design

### 1. REST Endpoints (`/api/memory/*`, `/api/history/*`)

- `GET /api/memory/search?q=&scope=all|brain|sessions|docs|history&repo=&kind=&includeSuperseded=&limit=`
  - Returns `{ state: "ok" | "degraded" | "off", fallback?: "sqlite_fts", degradedReason?, hits: MemorySearchHit[] }`.
  - When ADB is `off` or `degraded`, automatically queries SQLite `documents_fts` + `artifacts_fts` + session title/message substring fallback so search always returns local results cleanly.
- `GET /api/memory/items/:id` and `GET /api/memory/items/:id/related` (graph edges + semantic neighbors).
- `POST /api/memory/similar` `{ title, content, excludeId? }` → returns active `brain_note` matches with similarity `>= 0.85` for the capture duplicate guard.
- `GET /api/memory/brain?kind=&repo=&status=&archived=` → lists `notes/brain/*.md` directly from SQLite/Git (works 100% offline from ADB).
- `POST /api/memory/brain`, `PUT /api/memory/brain/:id`, `POST /api/memory/brain/:id/supersede` → validates frontmatter, commits via `notes.ts`, updates `documents` (respecting Plan 31's clean body extraction), and enqueues `adb_index_document`.
- `POST /api/memory/reindex` → enqueues `adb_reindex_all`.
- `GET /api/history/usage?days=7|30|90|365` & `GET /api/history/audit?repo=&kind=&limit=` → reads from `HistoryStore` (returns `{ state, ... }`).

### 2. UI 1 — New `Brain` Tab on Left `ActivityRail`

Files: `src/web/ActivityRail.tsx`, `src/web/ChatWorkspace.tsx`, new `src/web/BrainSidebar.tsx`, new `src/web/BrainNoteView.tsx`.

- **Activity Rail order:** Add `"brain"` to `ActivityRailTab` directly below `"sessions"`:
  `Sessions` | **`Brain`** | `Files` | `Source Control` | `Skills` | `Documents` | `Provider`
- **Inline `<aside>` sidebar (`BrainSidebar.tsx`)** (matching `Sessions` mobile slide-over drawer + desktop pane ergonomics):
  - **Header:** `Brain`, `+ Note` (opens Quick Capture modal/drawer with live pre-save similarity guard against existing Brain notes), and `Ask Brain` (launches a normal repo-less context session pre-attached to `notes/brain/`—no separate session type needed).
  - **Unified Search:** Compact search box with scope pills (`All | Brain | Sessions | Docs | History`), optional repo filter, and `Include superseded` toggle. Displays a quiet `"Local search (ADB offline)"` pill whenever ADB falls back to SQLite.
  - **Browse mode (when search is empty):** Filterable list of `notes/brain/` by `kind` (`til | decision | pattern | postmortem | reference`) or repo, showing status (`active` / `superseded`) and update time.
  - **Hit interactions:**
    - `session_message` hit → opens that session scrolled to `messageId` (auto-restoring archived session via Plan 21 if needed).
    - `brain_note` / `document` / `artifact` / `verification` hit → opens `BrainNoteView` (or jumps to the Document Library / Verification view), featuring:
      - **Related Memory** strip (SQL/PGQ graph links + backlinks + semantic neighbors).
      - One-tap **Attach to active chat** (adds to `attachedResources`), **Edit**, **Supersede** (creates a new note pre-linked with `supersedes: [<oldId>]` and flips old status to `superseded`), and **Open in Library**.

### 3. UI 2 — Cohesive Integration with Plan 31's `DocumentLibrary`

Files: `src/web/DocumentLibrary.tsx`, `src/web/DocumentEditorView.tsx`, `src/web/DocumentRowMenu.tsx`, `src/server/documents.ts`, `src/server/notes.ts`.

Aligns directly with Plan 31's unified control bar, full-panel list, `⋮` `DocumentRowMenu`, and `DocumentEditorView`:

1. **`Brain` filter pill & badge in Plan 31's control bar:** Extend `LibraryFilter` from `All | Notes | Tasks | Archived` to `All | Notes | Brain | Tasks | Archived` and render a subtle `Brain` badge on `notes/brain/*.md` rows. All notes remain unified in `uploaded_documents/notes/` Git history (no split note stores).
2. **Hybrid search upgrade in Library:** Keep Plan 31's compact search input in the control bar; when ADB state is `ok`, query ADB hybrid search (scoped to documents/notes/tasks) and fall back seamlessly to SQLite FTS5 when ADB is `off` or `degraded`.
3. **Unified clean extraction & lifecycle sync:**
   - Extend Plan 31's `stripHtmlComments` + frontmatter stripping to `notes/brain/*.md` so `documents.extracted_text` (and FTS5 snippets) never display raw YAML frontmatter or comments.
   - Sync Plan 31's `PATCH /api/documents/:id` `{ archived }` and `DELETE /api/documents/notes/*` directly with ADB (`status = 'archived'` on archive; `adb_unindex_document` on delete).
4. **Menu & editor actions:**
   - Add **Distill to Brain** (pre-fills Quick Capture with `derived_from: document:<id>`) and **Supersede** (for `notes/brain/` items) to `DocumentRowMenu.tsx`.
   - Reuse `DocumentEditorView.tsx` when editing `notes/brain/` files from the Library, showing optional collapsible Brain frontmatter controls (`kind`, `repos`, `tags`, `status`) and a **Related Memory** footer while preserving Plan 31's Write/Preview, History/Diff/Revert, and Download toolbar.
5. **Caption field for uploaded images:** Inside Plan 31's collapsible upload strip, show an optional **Caption / description** input when an image file is selected; save it into `documents.extracted_text` so standalone uploaded diagrams/screenshots are immediately searchable in both FTS5 and ADB.

### 4. UI 3 — Smart Attach, Chat Capture & Optional Auto-Briefing

- **`NewSessionModal.tsx` Suggested Memory chips:** As the user chooses a repo or types a session title, fetch up to 3 relevant active `brain_note` / `artifact` items and show them as 1-tap attachable chips (`draftAttachments` → existing `attachedResources` read-only mount pipeline).
- **In-chat "Save to Brain" action:** Button on assistant messages / session header that either opens Quick Capture pre-filled with `derived_from: session:<id>` and `repo`, or drops a `/relay-memory` prompt into the composer so the current agent distills and proposes the note.
- **Optional Auto-Briefing (opt-in):** A toggle on `NewSessionModal` and PRD task frontmatter (`auto_brief: true`, default `false` for manual sessions) that prepends a compact ~200-token **Memory Index** (`[id] title — 1-line summary`) to turn 1. The agent decides whether to run `relay-ctl memory get <id>` for full content.

### 5. UI 4 — Monitor: ADB Health, 20 GB Budget & Usage History

Files: `src/web/MonitorView.tsx`.

- **ADB Status Card:** Connection state (`ok | degraded | stopped | off`), latency, tablespace usage meter against the `12 / 16 / 18 / 19 GB` thresholds, loaded ONNX model name, indexed item/edge counts, last `adb_health_check`, and manual **Reindex all** button.
- **Usage History Sub-Tab:** Token & turn volume per day split by provider and model (`7 / 30 / 90 / 365` days) + searchable audit table (`audit_approvals`, `audit_git_actions`, `audit_broker_actions`) filterable by repo and kind.

---

## Phased PR Rollout

1. **PR A — ADB Plumbing, Secrets & Monitor Health**
   - `oracledb` thin mode dependency, wallet mount + secret wiring in `deploy/docker-compose.prod.yml` and `deploy/.env.production.example`, `ADB_PASSWORD`/`ADB_WALLET_PASSWORD` in `redactor.ts`, connection pool + circuit breaker, `relay_settings` toggle, DDL bootstrap script, nightly `adb_health_check`, Monitor ADB health card.
2. **PR B — Durable Usage & Audit History**
   - `HistoryStore` port + `NoopHistoryStore` / `OracleHistoryStore`, SQLite additive `exported_at` migration on `turn_usage`, `approvals`, and `broker_audit`, `adb_export_history` + `adb_rollup_usage` jobs, delete/archive pre-export guard, `/api/history/*` routes, Usage History sub-tab in `MonitorView`.
3. **PR C — Second Brain Format, Hybrid Vector Index & Ingestion**
   - `src/server/brainNotes.ts` parser/serializer, ONNX cloud-load helper, `memory_meta` / `memory_items` / `HYBRID VECTOR INDEX` (with explicit `memory_chunks` fallback) / `memory_edges` / `relay_brain_graph` DDL, `MemoryIndex` port/adapters with `content_sha256` dedup + diversity collapse, `storage_jobs` indexers (`session`, `document`, `artifact`, `verification`, `reindex_all`), image upload caption support in `documents.ts`, `/api/memory/*` routes.
4. **PR D — Brain Left-Rail Tab, Document Library Integration & Smart Attach UX**
   - `ActivityRail` `"brain"` tab, `BrainSidebar`, `BrainNoteView` (Related Memory, Supersede, Quick Capture + similarity guard, `Ask Brain`), `DocumentLibrary` (`Brain` filter pill, hybrid search upgrade, upload image caption, `DocumentRowMenu` Distill/Supersede, `DocumentEditorView` frontmatter/related integration), `NewSessionModal` suggested-memory chips, chat "Save to Brain" action.
5. **PR E — Agentic RAG (`relay-ctl memory`) & `relay-memory` Skill**
   - `relayBroker.ts` `/broker/memory/*` Tier A reads & Tier B `brain_note_propose` approval flow, `pathGuard.ts` Tier 0/1 rules, `docker/relay-ctl.mjs` `memory` subcommands, `relay-memory` skill in `src/server/builtinSkills.ts`, opt-in ~200-token Auto-Briefing for tasks/sessions.

---

## Verification & Testing Strategy

All unit/integration tests run in Vitest/JSDOM using in-memory/fake `MemoryIndex` and `HistoryStore` adapters (zero dependency on a live Oracle instance inside CI or sandboxes):

- **Server tests:**
  - `redactor.ts`: ADB passwords scrubbed, fail-closed abort when redactor throws before any ADB write.
  - `brainNotes.ts`: safe YAML frontmatter parsing/serialization, HTML comment stripping, `[[wikilink]]` extraction, `supersedes` edge generation.
  - Dedup & ranking: `content_sha256` ingest dedup across `session_message` + `artifact` + `document`, `authority_tier` ordering, per-`source_group_key` capping, `> 0.92` near-duplicate collapse, and `>= 0.85` capture similarity guard.
  - History & retention: SQLite `exported_at` migration, pre-delete export guard on `deleteSession`, 16/18/19 GB pruning/write-guard thresholds.
  - Broker & security: `pathGuard` Tier 0 vs Tier 1 classification, cross-repo isolation on `relay-ctl memory search` without `admin_read`, `brain_note_propose` never auto-approved silently by `auto`/`full` autonomy.
- **UI tests:**
  - `ActivityRail` renders `"brain"` tab; `BrainSidebar` supports search, scope pills, offline FTS5 fallback indicator, Quick Capture similarity warning, and `Ask Brain` launch.
  - `DocumentLibrary` + `DocumentEditorView` + `DocumentRowMenu` support the `Brain` filter, hybrid-to-FTS5 fallback, image caption upload, and Distill/Supersede flows.
  - `NewSessionModal` renders suggested-memory 1-tap attach chips.
- **Host VM smoke checklist (manual, host VM only—never from sandbox):**
  - Verify `oracledb` thin-mode mTLS connection from `relay` container to `systemagent_low`.
  - Load ONNX model from OCI Object Storage via `DBMS_VECTOR.LOAD_ONNX_MODEL_CLOUD`.
  - Create `memory_items_hvx` Hybrid Vector Index and `relay_brain_graph` Property Graph; verify `DBMS_HYBRID_VECTOR.SEARCH`, `GRAPH_TABLE`, and `CTX_DDL.SYNC_INDEX` round-trips; check `USER_SEGMENTS` size reporting.

---

## Open Decisions

- **Final ONNX model at PR C:** Choose between `multilingual_e5_small` (384-dim, supports English + Vietnamese + 90+ languages; requires `"passage: "`/`"query: "` prefixes) vs `all_MiniLM_L12_v2` (384-dim, English-only, no prefix). Both use 384-dim `FLOAT32` columns and are tracked via `memory_meta`.
