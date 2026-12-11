# Data and storage

Where every piece of state lives, and how it survives a deploy, a crash or a lost VM. There are
three places on the VM: one SQLite file, a few Docker volumes, and the workspace folder on the host.
Copies go to an OCI Object Storage bucket every night, when backups are on.

```mermaid
flowchart LR
  subgraph VM["Cloud VM"]
    DB[("relay.db<br/>volume system-relay-data")]
    AV[("agent home volumes<br/>gemini-oauth · claude-config")]
    TB[("toolbox and pnpm volumes<br/>caches only")]
    WS[("/srv/agent-workspace<br/>repos · context · documents<br/>attachments · outputs · skills")]
  end
  subgraph Bucket["OCI bucket (STORAGE_BACKEND=oci)"]
    B1["backups/db, volumes, workspace<br/>dated copies, pruned"]
    B2["conversations/provider/session<br/>one object per session"]
    B3["attachments/session/file<br/>uploaded once"]
    B4["archive/sessions/session<br/>idle sessions"]
  end
  GH(("GitHub"))
  DB -->|"nightly snapshot"| B1
  AV -->|"nightly, minus conversations and logs"| B1
  AV -->|"nightly, only if changed"| B2
  WS -->|"uploaded_documents, skills"| B1
  WS -->|"image sent with a message"| B3
  DB -->|"events of idle session"| B4
  AV -->|"agent files of idle session"| B4
  WS -.->|"repos live here"| GH
```

## The SQLite database

`relay.db` sits at `/var/lib/system-relay-agent/relay.db` on the `system-relay-data` volume. It runs
in WAL mode. The schema is created and migrated in `createDatabase` on every start (schema version
11). Most rows hang off a session and go with it (`ON DELETE CASCADE`).

```mermaid
erDiagram
  sessions ||--o{ messages : has
  sessions ||--o{ events : logs
  sessions ||--o{ approvals : asks
  sessions ||--o{ questions : asks
  sessions ||--o{ queued_messages : waits
  sessions ||--o| pending_turns : resumes
  sessions ||--o| background_waits : wakes
  sessions ||--o{ turn_usage : counts
  sessions ||--o{ message_attachments : holds
  sessions ||--o{ artifacts : saves
  sessions ||--o{ notifications : raises
  messages ||--o| turn_usage : costs
  tasks ||--o{ task_runs : runs
  tasks ||--o{ sessions : starts
  sessions {
    text id PK
    text provider_id
    text agent_session_id
    text repo_name
    text task_id
    text archived_at
    text archive_key
  }
  messages {
    text id PK
    text session_id FK
    text role
    text content
  }
  events {
    integer id PK
    text session_id FK
    text type
    text payload_json
  }
  approvals {
    text id PK
    text session_id FK
    text tool_name
    text status
  }
  questions {
    text id PK
    text session_id FK
    text status
    text answer_json
  }
  queued_messages {
    text id PK
    text session_id FK
    text content
  }
  pending_turns {
    text session_id PK
    text kind
    text message_id
  }
  background_waits {
    text session_id PK
    text started_at
  }
  turn_usage {
    text id PK
    text session_id FK
    text message_id FK
    integer total_tokens
  }
  message_attachments {
    text id PK
    text session_id FK
    text message_id FK
    text stored_name
  }
  artifacts {
    text id PK
    text session_id FK
    text kind
    text content
  }
  notifications {
    text id PK
    text session_id FK
    text kind
    text status
  }
  tasks {
    text id PK
    text path
    text state
  }
  task_runs {
    text id PK
    text task_id FK
    text session_id
    text state
  }
```

| Table | What it holds |
| --- | --- |
| `sessions` | One row per chat: provider, model, mode, autonomy, repo and attached resources, the agent's own session ID, archive marker. |
| `events` | The append-only stream log (text deltas, tool calls, turn ends). The integer `id` is the SSE cursor. This is the heavy table. |
| `messages` | Final user and assistant text. Survives archiving, so the chat stays readable. |
| `approvals`, `questions` | Permission requests and agent questions, pending until you answer. |
| `queued_messages`, `pending_turns` | Messages waiting for the current turn, and turns to resume after a restart. |
| `background_waits` | Sessions whose turn ended while the agent was still waiting on background work (a CI or deploy watch). Kept in step with the warm pool while the wait lasts, so after any restart, crash or deploy, the session is asked to check and report back. |
| `turn_usage` | Tokens, context size, stop reason and duration per turn. |
| `benchmark_runs` | Finished Monitor benchmark runs as JSON, newest 50 kept. |
| `message_attachments`, `artifacts` | Index of attached files (bytes are on disk) and saved plans, diagrams and output files. |
| `documents`, `tasks`, `task_runs` | Document library index (zones `tasks`, `notes`, `originals`) and the task queue. |
| `storage_jobs`, `conversation_backups` | Backup job outbox, and what each conversation looked like when last uploaded. |
| others | grants (`session_approved_tools`, `egress_host_grants`, `relay_broker_grants`, `repo_sandbox_approvals`), audits (`broker_audit`, `git_action_audit`), `verification_jobs` and `verification_media`, `push_subscriptions`, `relay_settings`, FTS5 indexes `documents_fts` and `artifacts_fts`. |

## Agent storage

Each agent keeps its own transcript on its home volume. The relay only stores the agent's session
ID (`sessions.agent_session_id`) and reopens that session on the next turn.

| Agent | Volume | Files for one session |
| --- | --- | --- |
| Antigravity | `system-relay-gemini-oauth` | `antigravity-cli/conversations/<id>.db` (plus WAL files), `antigravity-cli/brain/<id>` |
| Claude Code | `system-relay-claude-config` | `projects/*/<id>.jsonl`, `projects/*/<id>/` |

The relay does not mount these volumes. To list, pack or delete agent files it runs a short helper
container (sandbox image, `--network none`) with the volume at `/h`. Session IDs must match a strict
pattern before they go into the shell script. A daily job (a minute after start, then every 24
hours) deletes agent files no relay session points to and untouched for a day
(`AGENT_SESSION_SWEEP=on|dry-run|off`). With backups off, it also deletes agent sessions idle for
`AGENT_SESSION_RETENTION_DAYS` (30) and clears the ID; the chat text stays.

Per-repo `system-relay-toolbox-<repo>-<hash>` volumes and the shared `system-relay-pnpm-store` hold
caches and tools only. They are not backed up.

Docker's build cache lives in `/var/lib/containerd` on the host. Each relay deploy ends with
`docker builder prune --filter until=168h`, so cached build steps older than a week are dropped.

## Workspace folders on the host

All under `WORKSPACE_HOST_ROOT` (default `/srv/agent-workspace`), bind-mounted into the relay at the
same path.

| Folder | Holds | Backed up |
| --- | --- | --- |
| `repos/` | Git checkouts | No, they live on GitHub |
| `context/` | Copies of your own reference files | No, too large (plan 26) |
| `uploaded_documents/` | Document library, task files, Second Brain notes | Nightly tar |
| `session_attachments/<session>/` | Images and files you attached | Each sent image, once |
| `session_outputs/<session>/` | Files the agent made for you (`/workspace/outputs`) | No |
| `skills/` | Skills folder (only the manifest and local skills) | Nightly tar |

## Backups and archives

`STORAGE_BACKEND` is `off` (default), `fs` (a local folder, for dev) or `oci` (the bucket, signed
in as the VM by instance principal). All work goes through the `storage_jobs` table, so a crash or
deploy loses nothing. Jobs retry with backoff up to 8 attempts, then send a push alert.

- **Nightly set** at `STORAGE_BACKUP_HOUR` (3) in `STORAGE_BACKUP_TIMEZONE`: `backup_db` (SQLite
  online backup, gzipped), `backup_conversations`, `backup_attachments`, one `backup_volume` per agent
  volume, one `backup_workspace` per folder, then `prune`. `STORAGE_DB_BACKUP_HOURS` adds extra
  database copies (default 0).
- **Incremental conversations** (plan 27). Each session's agent files are one object at
  `conversations/<provider>/<session>.tar.gz`. It is replaced only when the fingerprint (newest
  change, total bytes, file count) changes. Busy sessions wait a night. Volume backups leave these
  files out.
- **Attachments.** Each image is uploaded when its message is sent; the nightly sweep catches misses.
- **Prune** keeps 7 daily, 4 weekly and 6 monthly dates under `backups/`, one copy per part per day.
  It never touches `attachments/`, `conversations/` or `archive/`. A `restore_test` on Sundays (in that zone)
  restores the latest database and runs `integrity_check`.
- **Archive.** A session idle for 30 days (not pinned, no turn running) is packed to
  `archive/sessions/<id>.tar.gz`: its `events` rows and agent files. After a verified upload, one
  transaction deletes the local events, but only if the session did not change meanwhile. Messages,
  usage and approvals stay. Opening it queues `restore_session` on a separate lane, waits up to 60 s,
  puts the events back and deletes the archive object.

Heavy packing runs in a helper container capped at 512 MB, never in the relay. A part over
`STORAGE_PART_MAX_BYTES` (1 GB) fails at once. The bucket is capped by `STORAGE_MAX_BYTES` (15 GB).

## Redeploy and crash

Everything above is on named volumes or the host folder, so a redeploy keeps it. Only the sandbox
`/tmp` (a tmpfs) and the relay image's own `./workspace` default are lost, which is why compose
points every root at `/srv/agent-workspace`. On start, storage jobs left `running` are requeued; a
job cut off by a restart a second time fails instead, in case it caused the crash. Leftover helper
containers and `relay-backup-*` folders are removed. Turn recovery is described in
[Life of a chat turn](02_life_of_a_chat_turn.md).

## Where in the code

- Schema, migrations, queries: `src/server/db.ts`
- Agent files on volumes: `src/server/agentStorage.ts`; per-agent paths in `sessionStorage` of
  `src/server/providers/agyProvider.ts` and `src/server/providers/claudeProvider.ts`
- Job queue and scheduler: `src/server/storage/jobStore.ts`, `src/server/storage/storageService.ts`
- Backup jobs and prune: `src/server/storage/backupJobs.ts`; conversations:
  `src/server/storage/conversationBackups.ts`
- Archive and restore: `src/server/storage/sessionArchive.ts`, `src/server/storage/sessionArchiveStore.ts`
- Bucket: `src/server/storage/objectStore.ts`, `src/server/storage/ociObjectStore.ts`; wiring in
  `src/server/app.ts`; volumes and roots in `deploy/docker-compose.prod.yml`

Previous: [Overview](01_overview.md), [Life of a chat turn](02_life_of_a_chat_turn.md). History:
[backup and archive](../../ai_plan/21_backup_and_archive_service.md),
[storage isolation and crash recovery](../../ai_plan/26_storage_isolation_and_crash_recovery.md),
[incremental session backups](../../ai_plan/27_incremental_session_backups.md),
[document library](../../ai_plan/31_document_library_rework.md),
[session output files](../../ai_plan/34_session_output_files_and_downloads.md).
