# 21 — Backup and archive service (Oracle Object Storage)

Status: design, not scheduled. Depends on plan 20 (agent session IDs and the adapter storage
convention).

## Why

Everything the relay keeps lives on one VM disk: `relay.db` (sessions, tasks, events), the
workspace folder (repos, PRDs, attachments, skills) and the agent volumes (Claude transcripts, agy
conversations). Losing that disk or instance loses all of it. Disk space is not the problem (relay
data ≈ 210 MB, 127 GB free); durability is.

Goals, in order:

1. **Backups:** a recent, restorable copy of all relay state off the VM.
2. **Archive:** sessions untouched for 30 days move off the VM and can be restored on demand,
   instead of being deleted (plan 20's retention step).
3. **Never slow or break the app:** storage work runs in the background, survives restarts, retries
   on failure, and the relay works fully while the storage is unreachable.

Out of scope: moving live data to a remote database. Every streamed chunk is a database write, and
the agents read their transcripts from local files, so the hot path stays on local SQLite and
volumes.

## Where data goes

```
                 ┌──────────────────────── Oracle VM (Ubuntu) ─────────────────────────┐
                 │                                                                     │
  PWA ──HTTPS──▶ │  relay (Hono)                                                       │
                 │   ├─ hot path: SQLite relay.db, workspace, agent volumes (local)    │
                 │   └─ storage worker (background, 1 job at a time)                   │
                 │        reads storage_jobs (outbox table in relay.db)                │
                 │        │                                                            │
                 └────────┼────────────────────────────────────────────────────────────┘
                          │ HTTPS via the VCN's service gateway (no public internet)
                          │ auth: instance principal (no keys on disk)
                          ▼
                 ┌──────────── Object Storage bucket: relay-backups (private) ─────────┐
                 │  backups/db/<date>/relay.db.gz              nightly database copy   │
                 │  backups/volumes/<date>/<volume>.tar.zst    nightly agent volumes   │
                 │  backups/workspace/<date>/<part>.tar.zst    nightly workspace parts │
                 │  archive/sessions/<sessionId>.tar.zst       archived sessions       │
                 └─────────────────────────────────────────────────────────────────────┘
```

No new container: the worker runs inside the relay at low priority, like the metrics collector in
plan 18. The relay owns the session lifecycle, which archiving must coordinate with.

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

- `OciObjectStore`: OCI Object Storage, authenticated with an **instance principal**. The VM itself
  is allowed into the bucket by an IAM policy, so no API keys are stored on the server.
- `FsObjectStore`: a local folder, for tests and development.
- Chosen by `STORAGE_BACKEND=oci|fs|off` (default `off`: everything below becomes a no-op).

### 2. `storage_jobs` outbox table

```
storage_jobs(id, kind, target, state, attempts, next_attempt_at, last_error, created_at, finished_at)
  kind:  backup_db | backup_volume | backup_workspace | archive_session | restore_session | prune
  state: queued | running | done | failed
```

- Work is written to this table first, then done by the worker. Nothing is lost on a crash or
  deploy: on startup, jobs left `running` go back to `queued`.
- One job at a time, streamed (constant memory), with low CPU priority for compression.
- Retries with backoff: 1 min, 5 min, 30 min, 2 h, then every 6 h. After 8 failures the job is
  `failed` and the relay sends a push notification (existing notification hub).
- Plan 20's drain pauses the worker; a half-finished upload is simply retried.

### 3. Nightly backups (03:00 server time)

| Job | How | Why this way |
| --- | --- | --- |
| `backup_db` | SQLite online backup API (`db.backup()`) to a temp file → gzip → upload | A consistent snapshot while the relay keeps writing; copying the live file could catch a half-written page. |
| `backup_volume` (one per agent volume) | Short helper container mounts the volume read-only → `tar` + `zstd` → upload | The relay doesn't mount the Claude volume; this works for any agent volume from plan 20's adapter convention. |
| `backup_workspace` | Same, for `uploaded_documents`, `session_attachments`, `context`, `skills` | Repos are excluded: they live on GitHub. |

- Every upload is checked afterwards (`head`: size and SHA-256) before the job counts as done.
- Full copies, not incremental. Total today ≈ 210 MB, ≈ 60–80 MB compressed per night. Incremental
  (content-addressed) uploads only if this grows past a few GB.
- **Retention:** 7 daily + 4 weekly + 6 monthly copies ≈ 17 copies ≈ 1.5 GB at today's size. The
  `prune` job deletes older copies after the newer one is verified.

### 4. Archive (replaces plan 20's delete-after-30-days)

`archive_session` for a session untouched for 30 days:

1. Pack: its `events`, approvals, questions and usage rows (JSON lines), its attachment files, and
   its agent files (via the adapter's `sessions.pathsFor`), into `archive/sessions/<id>.tar.zst`.
2. Upload and verify (size + SHA-256).
3. Only then, in one transaction: set `sessions.archived_at` and `archive_key`, and delete the
   local rows and files. The session row and its `messages` stay, so the list and chat text still
   show.
4. If anything fails before step 3, nothing local is touched; the job retries.

`restore_session` when an archived session is opened: the UI shows "Restoring…", the worker
downloads and unpacks the archive, restores the rows and files, and clears `archived_at`. The
session then reopens with full agent context (plan 20). Restore jumps the job queue.

### 5. Disaster recovery

- `scripts/restore-from-backup.sh <date>`: on a fresh VM, after `bootstrap-host.sh`, download the
  database, volumes and workspace parts for that date and put them back before the stack starts.
  Repos are cloned from GitHub again.
- **Restore test:** a weekly job downloads the latest database copy and runs
  `PRAGMA integrity_check`. A backup that has never been restored isn't proven.

### 6. Visibility

Monitor tab card "Backups": last successful backup and its size, archived session count and size,
queued and failed jobs, and a "Back up now" button.

## Oracle setup (one time, in the OCI console)

1. **Bucket:** Storage → Buckets → Create `relay-backups`. Standard tier, private (no public
   access), object versioning on.
2. **Dynamic group** matching the relay's instance OCID.
3. **Policy:** `Allow dynamic-group relay-host to manage objects in compartment <c> where
   target.bucket.name = 'relay-backups'`. Objects only, this bucket only.
4. **Service gateway** on the VCN, with a route for "All <region> Services in Oracle Services
   Network", so traffic to Object Storage stays inside Oracle's network.
5. Optional: a lifecycle rule moving `archive/` objects older than 90 days to the Archive tier.
   Archive-tier objects take about an hour to restore, so the UI would say so.

## Security

- Private bucket, instance-principal auth, policy limited to one bucket. No keys on disk.
- Oracle encrypts objects at rest by default. Agent transcripts can contain secrets that
  appeared in tool output; client-side encryption with a key in `.env` is possible but means
  losing the key loses every backup. Default: Oracle-managed encryption. Revisit if this bucket is
  ever shared.

## Cost

The Always Free tier includes 20 GB of Object Storage and 50,000 API requests a month. Expected
use: ≈ 1.5 GB of backups plus archives, and a few hundred requests a day.

## Delivery

| PR | Scope |
| --- | --- |
| A | `ObjectStore` port (OCI + fs), `storage_jobs` table and worker with retries, `backup_db`, Monitor card. |
| B | Volume and workspace backups, retention and prune, restore script, weekly restore test. |
| C | Archive and restore of sessions, wired into plan 20's retention step. |

## Open questions

- Confirm the bucket, dynamic group, policy and service gateway exist before PR A.
- The two databases (Autonomous AI Database, MySQL HeatWave) aren't needed here. Possible later
  uses: semantic search across sessions (Autonomous AI Database vector search), usage and cost
  analytics (HeatWave). Separate plan if wanted.
