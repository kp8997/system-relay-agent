# 25 — Autonomous DB: cross-session search and long-term history

Status: superseded (2026-12-03) by [32_autonomous_db_second_brain_and_rag_spec.md](./32_autonomous_db_second_brain_and_rag_spec.md). Originally proposed (2026-12-01), building on plan 21 (`storage_jobs` outbox, nightly scheduler, Oracle setup) and replacing the "Possible later plan: search across sessions" note at the end of plan 21.

## Why

The Always Free Autonomous AI Database (Oracle 23ai, ~20 GB, ~1 OCPU, ~20 sessions) is unused. SQLite
stays the hot path; the ADB is a **secondary store** for two things SQLite does badly or loses:

1. **Search across sessions.** FTS5 covers documents and artifacts only. Nothing finds "that session
   where the agent fixed the SSE replay bug", and keyword search misses paraphrases. 23ai has a
   native `VECTOR` type and similarity search.
2. **History that outlives sessions and the VM.** `turn_usage` and `approvals` have
   `ON DELETE CASCADE` from `sessions`, so deleting (or archiving away) a session erases its usage
   and its audit trail. The ADB keeps both. An audit trail off the VM also cannot be rewritten by
   whatever compromised the VM.

Goals, in order:

1. The relay works fully with the ADB off, stopped or unreachable.
2. Cross-session semantic search from the PWA.
3. Durable usage history and audit log with a Usage history tab.

Out of scope: moving live data (events, streamed chunks, transcripts, attachments, backups) into the
ADB. Those stay in SQLite, volumes and Object Storage. Not suited: write-heavy, large, or on the
live path.

## Principles

- **SQLite is the source of truth.** Every ADB row is derived and rebuildable (`reindex_all`).
  History tables (B) are the one exception in spirit: they are copied *before* local deletion, so
  an export job must confirm the copy before cascade-deleting.
- **Ports with an `off` default.** `SearchIndex` and `HistoryStore`, each with a no-op adapter and an
  Oracle adapter, chosen in `relay_settings`. Same pattern as `AgentProviderAdapter`.
- **Outbox, never inline.** All writes go through plan 21's `storage_jobs` (background lane,
  retries, idempotent via `MERGE` on natural keys). No request or stream path awaits the ADB.
- **Fail soft in the UI.** Search and Usage history show "index unavailable" and nothing else
  changes.

## Connection

- `oracledb` (node, thin mode, no Oracle Client) with the ADB wallet, mTLS.
- Wallet mounted read-only as a Docker secret into the `relay` container only (not the sandbox, not
  `relay-proxy`). Add the ADB host to the relay's egress, not the sandbox allowlist.
- Pool of 1-3 connections, short timeouts, circuit breaker: after N failures stop trying for a
  backoff window and mark the port `degraded` in Provider Inspector / Server monitor.
- The nightly job opens a connection every night, which also keeps the ADB from being stopped
  after 7 idle days (reclaimed after ~3 months stopped). If it is already stopped, the adapter
  reports `stopped`; starting it is a manual OCI action, not automatic.
- Same region as the VM. Credentials never reach the agent sandbox.

## Part A — search across sessions

### What is indexed

Message text only, **not** `events`: `messages` (user and assistant), session title, repo, and
document/note metadata later. Long messages are chunked (~500 tokens, overlap ~50). Tool output and
diffs are excluded in v1 (large, noisy).

### Schema (ADB)

```sql
search_chunks(
  id            VARCHAR2(64) PRIMARY KEY,   -- <messageId>:<chunkNo>
  session_id    VARCHAR2(64) NOT NULL,
  message_id    VARCHAR2(64) NOT NULL,
  role          VARCHAR2(16) NOT NULL,
  repo          VARCHAR2(512),
  created_at    TIMESTAMP WITH TIME ZONE NOT NULL,
  content       CLOB NOT NULL,
  embedding     VECTOR(1024, FLOAT32),
  model_id      VARCHAR2(64) NOT NULL       -- which embedding model, for re-embedding
);
CREATE VECTOR INDEX search_chunks_vx ON search_chunks(embedding)
  ORGANIZATION NEIGHBOR PARTITIONS DISTANCE COSINE;
CREATE INDEX search_chunks_session ON search_chunks(session_id);
```

Queries combine `VECTOR_DISTANCE` with an Oracle Text keyword score (hybrid) and filters on repo and
date. Dimension/model are set at implementation time; `model_id` makes a model change a
`reindex_all`, not a migration.

### Embeddings

In-ADB ONNX model (`VECTOR_EMBEDDING`), decided. No external call, nothing leaves Oracle. See
"Decisions from review". Never embed from the agent sandbox.

### Jobs (storage_jobs kinds)

| Job | When | Does |
| --- | --- | --- |
| `index_session` | Session idle N minutes after new messages, and on archive | Chunks new messages, upserts chunks and embeddings |
| `unindex_session` | Session deleted | Deletes its chunks |
| `reindex_all` | Manual, or `model_id` change | Rebuilds from SQLite |

Idle-triggered (not per-message) batching keeps ADB sessions and embedding work small. Archived
sessions (plan 21) stay searchable: their `messages` rows stay local, and the index holds text.

### API and UI

- `GET /api/search?q=&repo=&from=&to=&limit=` returns `{ hits: [{ sessionId, messageId, snippet,
  score, createdAt }], state: "ok" | "degraded" | "off" }`.
- PWA: "Search all sessions" in the session list header. Tapping a hit opens the session scrolled
  to the message (restoring it first if archived).

## Part B — usage and audit history

### What is copied

| Source (SQLite) | ADB table | Notes |
| --- | --- | --- |
| `turn_usage` | `usage_turns` | Tokens, model, provider, duration, stop reason. Copied when written. |
| `approvals` | `audit_approvals` | Tool, tier, decision, times. `detail_json` kept truncated. |
| Git actions via the GitHub broker | `audit_git_actions` | Commit, push, PR; session, repo, outcome, URL. |
| Server metrics (plan 18) | `usage_daily` | Daily rollup only, not raw samples. |

Natural keys equal the SQLite ids, so `MERGE` makes exports idempotent. Rows are append-only; the
relay never updates or deletes them. The ADB user the relay connects as has `INSERT`/`SELECT` only
on `audit_*`, so a compromised relay cannot rewrite history.

### Jobs

| Job | When | Does |
| --- | --- | --- |
| `export_history` | Every few minutes if new rows, and nightly | Pushes rows with `exported_at IS NULL`, then sets it |
| `rollup_usage` | Nightly | Builds `usage_daily` (per day x provider x model) in SQL |

Add `exported_at` columns to `turn_usage` and `approvals` (additive migration). **Before** any
session delete or archive cascades these rows, the delete path checks `exported_at`; unexported
rows are pushed first, or deletion proceeds with a logged warning when the ADB is off (the user
chose `off`).

### UI

A **Usage history** tab (next to Server monitor): tokens and turns per day, split by provider and
model, range 7/30/90/365 days, plus an audit list (approvals and git actions) filterable by repo.
Reads via `GET /api/history/*`; shows `state` the same way as search.

## Size budget (20 GB)

| Item | Estimate |
| --- | --- |
| Chunks + 1024-dim FLOAT32 vectors | ~4 KB vector + text per chunk; 1 M chunks ~ 5-6 GB |
| Vector index | ~1-1.5x the vectors |
| History | tens of MB per year |

A personal tool produces far fewer than 1 M chunks. Add a size check to the nightly job: warn at
12 GB, stop indexing at 16 GB (history still writes), and expose it in Server monitor.

## Rollout

1. **PR A: ADB plumbing.** Wallet secret, `oracledb` client, pool and circuit breaker, setting to
   enable, health in Server monitor, DDL bootstrap script. No data yet.
2. **PR B: history.** `HistoryStore`, `exported_at` migration, `export_history`, `rollup_usage`,
   delete-path check. Usage history tab. (Smaller, durable, low risk, so first.)
3. **PR C: search.** `SearchIndex`, chunking, embeddings, `index_session`/`unindex_session`/
   `reindex_all`, `/api/search`, UI.

## Decisions

- ADB is a secondary store only. Nothing on the hot path waits for it.
- Message text is indexed, `events` are not. Tool output and diffs are excluded in v1.
- History is append-only and written with an insert-only DB user.
- No automatic ADB start/stop. Stopped ADB means degraded, not an error.

## Decisions from review (2026-12-01)

- **Embeddings: inside the ADB** with an ONNX model loaded via `DBMS_VECTOR` and
  `VECTOR_EMBEDDING`. Nothing leaves Oracle and there is no per-call cost. The model file lives in
  the database, so it counts against the 20 GB (pick a small model, ~100-400 MB; dimension in the
  schema must match it).
- **Redaction: yes.** Run a secret-redaction pass (tokens, keys, `Authorization` headers, PEM
  blocks) on message text in the relay *before* it is sent for indexing. Redacted text is what the
  ADB stores. Needs a small redactor with tests; do not index if redaction throws.
- **Retention: size-driven, to avoid any charge.** History is tiny, so keep it for years. The
  nightly size check is the control:
  - history (`usage_*`, `audit_*`) is never pruned while total size < 12 GB;
  - search chunks are pruned oldest-first (by session last activity) when total size passes 16 GB;
  - at 18 GB, indexing stops and history writes continue until a hard stop at 19 GB.
  `unindex_session` also runs when a session is deleted.
- **No-charge guardrails.** Stay on the Always Free instance and never click "Upgrade to paid".
  Always Free cannot auto-scale or exceed its limits, so overage means writes fail, not a bill.
  The relay treats write failures as `degraded`. Keep the ADB in the home region.
- **Network path: verified (2026-12-01).** Free-tier ADBs have no private endpoint, so the relay
  connects over the public endpoint. Confirmed setup:
  - ADB `systemagent`, Always Free, version 26ai, region `ap-singapore-1` (same as the VM).
  - Access type "specified IPs and VCNs"; the access control list allows only the VM's **reserved**
    public IP (single IP-address rule). The VM reaches `adb.ap-singapore-1.oraclecloud.com:1522`.
  - mTLS **Required**, so the relay needs the wallet. Service `systemagent_low` (no parallelism,
    least CPU), `tcps` on port 1522, `ssl_server_dn_match=yes`.
  - Wallet: instance wallet unzipped on the VM at `~/adb-wallet/wallet` (`700`/`600`), outside any
    repo and outside every agent-readable mount. The relay container mounts it read-only; the wallet
    password is a Docker secret. The agent never reads the wallet, and no connection is made from the
    sandbox. Connectivity is verified by running a check on the VM and reading only its output.
  - If the VM's public IP ever changes (it is reserved, so only on instance replacement), update the
    access list or the relay is locked out.
  - Fallback if the wallet is awkward to deploy: switch mTLS to "Not required" (TLS only, no
    wallet); the access list and password remain.

## Open questions

- Which ONNX embedding model and dimension (set at PR C; update the `VECTOR(...)` size to match).
