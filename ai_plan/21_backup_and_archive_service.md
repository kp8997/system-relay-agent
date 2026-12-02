# 21 — Backup and archive service (Oracle Object Storage)

Status: agreed design (2026-11-30). Build after plan 20 C (adapter storage convention). PR A can
start once the Oracle setup below is done and verified.

## Why

Everything the relay keeps lives on one VM disk: `relay.db` (sessions, tasks, events), the
workspace folder (repos, PRDs, attachments, skills) and the agent volumes (Claude transcripts, agy
conversations). Losing that disk or instance loses all of it. Disk space is not the problem (relay
data ≈ 210 MB, 127 GB free); durability is.

Goals, in order:

1. **Backups:** a recent, restorable copy of all relay state off the VM.
2. **Archive:** sessions with no activity for 30 days move off the VM and are restored when opened,
   instead of being deleted (plan 20's retention step).
3. **Never slow or break the app:** storage work runs in the background, survives restarts, retries
   on failure, and the relay works fully while the storage is unreachable.

Out of scope:

- Moving live data off the VM. Every streamed chunk is a database write and the agents read their
  transcripts from local files, so the hot path stays on local SQLite and volumes. The bucket only
  ever holds **copies**.
- The Autonomous AI Database and MySQL HeatWave. No job in this plan talks to either. Search
  across sessions is a possible separate plan (see the end).

## Two kinds of copy

| | Nightly backup | Archive |
| --- | --- | --- |
| What | The whole `relay.db`, agent volumes and workspace parts | One file per session |
| When | Every night at 03:00 server time | Sessions with no activity for 30 days |
| Object name | `backups/db/<date>/relay-<HHMMSS>Z.db.gz`, … | `archive/sessions/<sessionId>.tar.gz` |
| Local data afterwards | Unchanged | Heavy data deleted (session row and messages stay) |
| Used for | Disaster recovery (VM lost), by a manual script | Opening an old session, automatically |

The archive is named after the relay's `sessions.id`. The agent's own ID (`sessions.agent_session_id`,
plan 20) is how the archive finds the agent's files to pack and where it puts them back.

## Architecture

No new Docker service. The storage worker and its scheduler run inside the existing `relay`
container, like the metrics collector (plan 18). The relay owns the session lifecycle, which
archiving must coordinate with. The only new piece of infrastructure is the bucket, which Oracle
runs.

```
Oracle VM (same containers as today)
├─ tailscale ── private network to the PWA
│   └─ relay (shares tailscale's network)
│        ├─ hot path, unchanged: SQLite relay.db, workspace, agent volumes
│        └─ NEW storage worker (in-process, low priority)
│               scheduler → storage_jobs table (outbox in relay.db) → worker
│                       │
├─ relay-proxy (sandbox egress, unchanged)
└─ volumes          │ HTTPS via the VCN service gateway; auth = instance principal (no keys)
                    ▼
     ┌──────────── Object Storage bucket: relay-backups (private) ──────────────────────┐
     │  backups/db/<date>/relay-<HHMMSS>Z.db.gz    nightly database copy                │
     │  backups/volumes/<date>/<vol>-<t>Z.tar.gz   nightly agent volumes                │
     │  backups/workspace/<date>/<part>-<t>Z.tar.gz nightly workspace parts             │
     │  archive/sessions/<sessionId>.tar.gz        archived sessions                    │
     └──────────────────────────────────────────────────────────────────────────────────┘
```

Agent volumes are read through a short-lived helper container (the sandbox image, no network,
volume mounted read-only), the same pattern plan 20 uses to delete agent sessions. No compose
change. Compression is gzip (built into Node and both images); zstd would need an extra dependency
for a few percent.

## Components

### 1. `ObjectStore` port

```ts
interface ObjectStore {
  put(key: string, body: Readable, meta: { sha256: string; size: number }): Promise<void>;
  get(key: string): Promise<Readable>;
  head(key: string): Promise<{ size: number; sha256?: string } | null>;
  list(prefix: string): Promise<Array<{ key: string; size: number; modifiedAt: string }>>;
  delete(key: string): Promise<void>;
}
```

- `OciObjectStore`: OCI Object Storage via the OCI TypeScript SDK, authenticated with an
  **instance principal**. The VM is allowed into the bucket by an IAM policy, so no API keys are
  stored on the server.
- `FsObjectStore`: a local folder, for tests and development.
- Chosen by `STORAGE_BACKEND=oci|fs|off`. The default is `off`: every job below becomes a no-op,
  so the code can merge before the Oracle setup exists.
- Config: `OCI_BUCKET=relay-backups`, `OCI_REGION`, and `OCI_NAMESPACE` (optional, looked up once
  if unset).

### 2. `storage_jobs` outbox table and worker

```
storage_jobs(id, kind, target, lane, state, attempts, next_attempt_at, last_error,
             created_at, finished_at)
  kind:  backup_db | backup_volume | backup_workspace | prune | restore_test
         | archive_session | restore_session
  lane:  background | interactive
  state: queued | running | done | failed
```

- Work is written to this table first, then done by the worker. Nothing is lost on a crash or
  deploy: on startup, jobs left `running` go back to `queued`.
- **Two lanes.** `background` runs one job at a time, streamed (constant memory), with low CPU
  priority for compression. `interactive` is only for `restore_session`. It runs alongside the
  background lane, so a restore never waits behind a backup upload.
- Retries with backoff: 1 min, 5 min, 30 min, 2 h, then every 6 h. After 8 failures the job is
  `failed` and the relay sends a push notification (existing notification hub).
- Plan 20's drain pauses the worker. A half-finished upload is simply retried.
- Every upload is checked afterwards (`head`: size and SHA-256) before the job counts as done.

### 3. Scheduler (in-process, no system cron)

- At 03:00 server time it queues the nightly set: `backup_db`, one `backup_volume` per agent volume,
  one `backup_workspace` per part, then `prune` (and the archive sweep, PR C). Jobs in a lane run
  in the order they were queued.
- On startup, if the last successful `backup_db` is older than 24 hours (the relay was down at
  03:00, or this is the first start), it queues the nightly set at once.
- Sundays: `restore_test` after the nightly set.

## Jobs

Eight job kinds in total. None touch the Autonomous AI Database.

| # | Job | When | Touches |
| --- | --- | --- | --- |
| 1 | `backup_db` | Nightly 03:00 | SQLite (read), bucket |
| 2 | `backup_volume`, one per agent volume | Nightly | Volumes (read), bucket |
| 3 | `backup_workspace`: `uploaded_documents`, `session_attachments`, `skills` (install list + local skills only; not `context`: plan 26) | Nightly | Workspace (read), bucket |
| 4 | `prune` | Nightly, after backups are verified | Bucket |
| 5 | `restore_test` | Weekly | Bucket, temp file |
| 6 | Archive sweep (queues #7) | Nightly, after backups | SQLite |
| 7 | `archive_session` | One per idle session | SQLite, files, bucket |
| 8 | `restore_session` (interactive lane) | When an archived session is opened | Bucket, SQLite, files |

### Backups (jobs 1–5)

| Job | How | Why this way |
| --- | --- | --- |
| `backup_db` | SQLite online backup API (`db.backup()`) to a temp file → gzip → upload | A consistent snapshot while the relay keeps writing. Copying the live file could catch a half-written page. |
| `backup_volume` | Helper container, volume read-only → `tar` + gzip → upload | Works for any agent volume from plan 20's adapter convention. |
| `backup_workspace` | Same, per workspace part | Repos are excluded: they live on GitHub. |
| `prune` | Keep 7 daily + 4 weekly + 6 monthly copies, delete older ones | Never deletes a copy until a newer one is verified. |
| `restore_test` | Download the latest database copy → `PRAGMA integrity_check` | A backup that has never been restored isn't proven. |

Full copies, not incremental. Switch to incremental (content-addressed) uploads only if one
night's set grows past a few hundred MB compressed.

### Size cap and one-year growth (stay in the free tier)

**Hard cap:** `STORAGE_MAX_BYTES` (default 15 GiB, below the free 20 GB). Before every upload the
worker totals the bucket. If the new object would pass the cap, the job fails at once without
retrying and a push alert says so. Nothing is ever deleted to make room; `prune` is the only thing
that deletes backups. The Monitor card shows the bucket total against the cap.

**Rule:** volume and workspace backups never ship or run without `prune`. Without it each night
adds ≈ 300 MB, ≈ 100 GB a year, which would be billed.

Estimate (2026-11-30), from plan 20's measurements: `relay.db` 7 MB growing ≈ 1 MB/month, agy
volume 196 MB growing ≈ 30 MB/month (the VM started 2026-05-13), Claude volume 5 MB. Assumes
≈ 50% gzip ratio; "2×" doubles the growth rate.

| | Month 1 | Month 12 | Month 12 (2× growth) |
| --- | --- | --- | --- |
| Raw data per nightly set | 210 MB | ≈ 600 MB | ≈ 1 GB |
| Compressed per night | ≈ 100 MB | ≈ 300 MB | ≈ 500 MB |
| × 17 retained sets | ≈ 1.7 GB | ≈ 5 GB | ≈ 8.5 GB |
| + archived sessions (PR C) | 0 | ≈ 0.3 GB | ≈ 0.5 GB |
| **Bucket total** | **≈ 1.7 GB** | **≈ 5.3 GB** | **≈ 9 GB** |

Archiving lowers the nightly set: sessions idle for 30 days leave the volumes. Requests: ≈ 30 a
night plus a few per archived session, ≈ 1,000–2,000 a month (free: 50,000). Same-region traffic is
free. Measured 2026-11-30: the first production `backup_db` (7 MB database) was 1.3 MB gzipped (≈ 19%).
Until PR B, only the database is backed up and nothing is pruned: ≈ 1.3–3 MB a night, under 1 GB
after a year.

### Archive sweep and `archive_session` (jobs 6–7)

Replaces plan 20's delete-after-30-days. The sweep selects:

```sql
SELECT id FROM sessions
WHERE archived_at IS NULL
  AND pinned_at IS NULL                       -- pinned sessions are never archived
  AND updated_at < :now_minus_30_days         -- activity only: messages and turns
  AND id NOT IN (:sessions_with_a_running_turn)
```

"Activity" means messages and turns. Opening or reading a session does not reset the clock
(decided 2026-11-30). This matches how `updated_at` already behaves.

What an archive holds (decided while building PR C): only the heavy, rarely read parts. The
session's `events` rows (tool calls, streamed deltas: ≈ 40 KB per turn) and the agent's own files
for that session (found from `agent_session_id` via the adapter's `sessionPaths`). Messages,
`turn_usage`, approvals, questions and attachments stay local, so the session list, chat text,
usage totals and images keep working. Attachments are in the nightly workspace backup anyway.

For each session, `archive_session`:

1. Re-checks it is still eligible (not pinned, not busy, no activity since the cutoff).
2. Writes `archive/sessions/<id>.tar.gz`:
   ```
   manifest.json   { version, sessionId, providerId, agentSessionId, archivedAt, eventCount }
   events.jsonl    the session's events rows
   agent.tar.gz    the agent's files, packed in a helper container (volume read-only)
   ```
3. Uploads it through the size cap and checks it (size + SHA-256).
4. Only then, in one transaction that also checks `updated_at` hasn't changed: sets
   `sessions.archived_at` and `archive_key` and deletes the session's events. If a message arrived
   during the upload, nothing local changes and the uploaded object is deleted.
5. After the commit, deletes the agent's files from its volume (a failure here is only logged:
   the files stay, and a restore overwrites them).

`archived_at` is not activity: archiving doesn't touch `updated_at`.

Schema: `sessions.archived_at TEXT NULL`, `sessions.archive_key TEXT NULL` (added in place).

### `restore_session` (job 8)

```
GET /api/sessions/:id (opening the session in the PWA)
  archived_at IS NULL → as usual
  archived_at set     → restore_session on the interactive lane; the request waits for it (≤ 60 s)
                        → download → agent files back into the volume (helper container)
                        → events back + archived_at = NULL in one transaction
                        → delete the archive object (the session is local again)
                      → respond with the full session, as if it had never left
  still archived      → respond with the chat text and `archived.error`; the chat shows it
send / retry / revert on an archived session → same restore first; 409 if it can't be restored
```

Waiting in the request keeps the PWA simple: opening an old session takes a few seconds longer
and there is no half-restored state or event-cursor mismatch. If the archive object is missing,
the session is reopened without its tool history (its chat text is local) instead of staying
stuck. Deleting a session also deletes its archive object.

Opening doesn't count as activity, so a session that is opened but not used is archived again the
next night (re-uploaded under the same key). Sending a message makes it active.

Expected time (estimates from plan 20's sizes; measure in production):

| Step | Typical (few MB) | Largest today (≈ 50 MB agy) |
| --- | --- | --- |
| Download (same region) | < 1 s | 1–3 s |
| Unpack, restore events and files | < 1 s | 1–2 s |
| **Until the session opens** | **≈ 1–2 s** | **≈ 3–5 s** |
| Reopen the agent on the first message (plan 20) | 2–5 s | 2–5 s |

Archives stay on the Standard tier. A lifecycle rule moving them to the Archive tier would make a
restore take about an hour; not worth it at this size.

## Disaster recovery

`scripts/restore-from-backup.sh <date>`: on a fresh VM, after `bootstrap-host.sh`, download the
database, volumes and workspace parts for that date and put them back before the stack starts.
Repos are cloned from GitHub again. Archived sessions need nothing: they are already in the bucket
and `relay.db` still points at them.

## Visibility

Monitor tab card "Backups": last successful backup and its size, archived session count and size,
queued and failed jobs, and a "Back up now" button.

## Oracle setup (one time, done by the user in the OCI console)

0. On the server, read the VM's OCID, compartment and region:
   `curl -s -H "Authorization: Bearer Oracle" http://169.254.169.254/opc/v2/instance/ | grep -E '"(id|compartmentId|region|canonicalRegionName)"'`
1. **Bucket:** Storage → Object Storage → Buckets, in the VM's compartment → Create bucket
   `relay-backups`. Scope Namespace, Standard tier, private (default), uncommitted multipart
   cleanup on. Auto-tiering and object versioning **off**: with versioning, deleted backups stay
   as previous versions and keep counting toward the free 20 GB, so pruning would never free
   space. Our keys are unique (date + time), so nothing is ever overwritten anyway.
2. **Dynamic group:** Identity & Security → Domains → Default domain → Dynamic groups → Create
   `relay-host`, rule `instance.id = '<instance OCID>'`.
3. **Policy:** Identity & Security → Policies, in the VM's compartment → Create `relay-backups-access`:
   ```
   Allow dynamic-group relay-host to read buckets in compartment <compartment-name> where target.bucket.name = 'relay-backups'
   Allow dynamic-group relay-host to manage objects in compartment <compartment-name> where target.bucket.name = 'relay-backups'
   ```
   On an identity-domains tenancy that isn't the Default domain, write the group as
   `'<domain>'/'relay-host'`.
4. **Service gateway (recommended):** Networking → the VM's VCN → Service gateways → Create, with
   "All <region> Services in Oracle Services Network". Then in the VM subnet's route table add a
   rule: destination type Service, destination that same service, target the new gateway. Without
   it, uploads still work over the internet gateway (HTTPS).
5. **Verify from the relay's network path** (no install needed):
   ```bash
   docker run --rm --network container:system-relay-tailscale ghcr.io/oracle/oci-cli \
     os object list --bucket-name relay-backups --auth instance_principal
   ```
   `"data": []` means the setup is done. An authorization error means step 2 or 3 needs fixing.
   Policies can take a minute or two to apply.

## Security

- Private bucket, instance-principal auth, a policy limited to one bucket. No keys on disk.
- Oracle encrypts objects at rest by default. Agent transcripts can contain secrets that
  appeared in tool output, and the agent volumes hold the agents' sign-in files. Client-side encryption with a key in `.env` is possible, but losing the
  key loses every backup. Default: Oracle-managed encryption. Revisit if this bucket is ever shared.

## Cost

The Always Free tier includes 20 GB of Object Storage (all tiers combined, home region) and 50,000
API requests a month. Expected use: ≈ 1.5 GB of backups plus archives, and a few thousand requests
a month. Target: $0 on a Pay As You Go account, so versioning stays off and a $1 budget alert on
the tenancy emails on any charge.

## Delivery

| PR | Scope |
| --- | --- |
| A (#97, merged) | `ObjectStore` port (OCI + fs), `storage_jobs` table, worker with lanes and retries, scheduler, `backup_db`, Monitor card. |
| B (#98, merged) | Volume and workspace backups, `prune`, size cap, `restore_test`, restore script. |
| C | `archived_at`/`archive_key`, archive sweep, `archive_session`, `restore_session` (restore on open), wired into plan 20's retention step (archive instead of delete while backups are on). |

## Decisions (2026-11-30)

- No new Docker service. Everything runs in the `relay` process.
- Object Storage only. No job uses the Autonomous AI Database or MySQL HeatWave.
- Archive after 30 days with no activity (messages and turns, not opening). Pinned sessions are
  never archived.
- Restores get their own lane and never wait behind background jobs.
- Archives stay on the Standard tier.

## Possible later plan: search across sessions (now plan 25)

Not part of this plan. If wanted, a `SearchIndex` port with an Oracle (Autonomous AI Database
vector search) adapter and an `off` default. It would copy session info and message text with
embeddings (not `events`), and add three jobs: `index_session`, `unindex_session` and
`reindex_all`. SQLite stays the source of truth and the index can be rebuilt. The nightly
connection also keeps the Always Free database from being stopped after 7 idle days.

## Open questions

- Oracle setup done and verified (step 5) before PR A.
- Plan 20: does agy support `session/load` or `resume`? If not, a restored agy session reopens
  with the old chat replayed as text instead of the agent's own memory.
