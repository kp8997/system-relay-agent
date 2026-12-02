# 27 — Incremental session backups

Status: agreed (2026-12-02): one copy per conversation, replaced when it changes. Builds on plans 20 (per-session agent files), 21 (backups, archive)
and 26 (helper container, per-image uploads).

## Problem

The bucket is capped by the Always Free tier (20 GB; the relay stops at `STORAGE_MAX_BYTES`, 15 GB).
Each nightly backup copies everything again, whether it changed or not:

| Part | Per night (compressed, 2026-12-02) | Changes daily? |
| --- | --- | --- |
| Database | 4.1 MB | Yes: keep full copies (owner's decision) |
| agy volume | 11.6 MB | Only the sessions used that day |
| Claude volume | 8.0 MB | Only the sessions used that day |
| Session attachments | 7.0 MB | Never: each image is already uploaded once when sent (plan 26) |
| Uploaded documents | 0.5 MB | Rarely |

Retention keeps at most 17 nightly sets (7 daily, 4 weekly, 6 monthly), so today the bucket
levels off near 17 × 31 MB ≈ 0.5 GB rather than growing forever. But every set holds every
conversation, so the bucket grows with the number of conversations kept, ×17. Old,
unchanged conversations are copied again every night and stored up to 17 times.

## What the agents offer

Neither agent has an incremental backup or export feature. agy's ACP server advertises session
`list`, `load`, `resume` and `close`; Claude's adapter has `resume`. None of these exports a
session. But both keep one self-contained set of files per session (plan 20), which the relay can
already list with modification times (`listAgentSessions`) and pack (the plan 21 archiver):

| Agent | One session's files | Written how |
| --- | --- | --- |
| agy | `antigravity-cli/conversations/<id>.db` (+ `-wal`/`-shm`), `antigravity-cli/brain/<id>/` | SQLite, rewritten in place |
| Claude | `projects/<cwd>/<id>.jsonl` | Appended |

So an incremental backup at the file level, per agent session, works for both, and for future
agents through the same adapter convention.

## Decision

### 1. Database: unchanged

Nightly full copy, 7 daily / 4 weekly / 6 monthly (about 17 × 4 MB ≈ 70 MB). It holds every
session's messages, events, approvals and attachment records.

### 2. Agent conversations: one current copy per session, uploaded only when it changed

- Nightly, for each agent: list its sessions with modification times. Upload
  `sessions/<providerId>/<agentSessionId>.tar.gz` only for sessions changed since their last
  upload. That's usually the few sessions used that day.
- **One copy per session, overwritten.** Conversations only grow (Claude appends; agy adds to its
  database), so the latest copy contains the earlier ones. Point-in-time history stays in the
  database backups.
- The relay records each upload (`agent_session_backups`: provider, agent session, modified time,
  size, key), so it knows what changed without listing the bucket.
- **Consistency:** skip a session while its turn is running; it is picked up the next night.
  agy's SQLite file is copied with SQLite's backup command in the helper container, not as raw
  bytes.
- **Deleting** a relay session deletes its object. Orphan agent sessions (plan 20 sweep) aren't
  backed up.
- **Archived sessions** (plan 21: idle 30 days) already have `archive/sessions/<id>.tar.gz`. Their
  `sessions/` object is deleted once the archive is verified, so a conversation is stored once.

### 3. The rest of each agent volume: small nightly copy

Settings, state, summaries, built-in files: the volume minus every session's files (and agy's
logs, plan 26), well under 1 MB. It keeps the 7/4/6 retention.

### 4. Session attachments: no nightly copy

Every image is uploaded once when its message is sent (`attachments/<sessionId>/<storedName>`,
plan 26). Drop the nightly `session_attachments` tar after a one-time backfill uploads images sent
before plan 26 C (the job already skips ones in the bucket).

### 5. Uploaded documents: unchanged

0.5 MB nightly with retention; revisit if it grows.

### 6. Restore

`restore-from-backup.sh` restores the chosen database date, then the newest `sessions/` copy of
every agent session that database references, then the volume remainder and images. A
conversation newer than the chosen database date is still restored as its newest copy. That's
harmless: the relay only reopens sessions it knows.

## Expected size

| Part | Bucket, steady state |
| --- | --- |
| Database | ~70 MB (17 copies), growing slowly with history |
| Conversations | one copy of each live conversation: ~20 MB today, bounded by the 30-day archive |
| Archived conversations | one copy each (already the case) |
| Images | one copy each: ~7 MB today, +what you send |
| Volume remainder, documents | ~10 MB |

Today: about 110 MB instead of about 0.5 GB, and it grows with new conversations and images, not
×17. A night uploads the database plus the sessions used that day (typically 5–15 MB).

## Delivery

| PR | Scope |
| --- | --- |
| A | `agent_session_backups` table; `backup_agent_sessions` job (list, diff, pack in helper, upload, record); SQLite-safe copy for agy; delete with the session and on archive. |
| B | Volume backups exclude session files (adapter `sessionPaths`); one-time image backfill; drop the `session_attachments` nightly part; restore script and docs. |

## Testing

- Unchanged sessions aren't uploaded again; changed ones overwrite their object; busy ones wait.
- agy's database copy opens and passes `integrity_check` while agy holds it open.
- Deleting or archiving a session removes its `sessions/` object.
- The volume remainder contains no session files.
- The image backfill uploads only images missing from the bucket.
- Restore drill on a scratch volume: database + sessions + remainder → the relay reopens a
  restored agy and Claude conversation.

## Decided

- **Zero duplication for conversations** (owner, 2026-12-02): each conversation exists once in the
  bucket. When a session gets new messages, its object is replaced by the whole updated
  conversation (old + new). No per-day copies. The same holds for images (one object each).

- **Database keeps 7 daily / 4 weekly / 6 monthly copies** (owner, 2026-12-02): the one deliberate
  exception, about 70 MB. It is the only point-in-time history, and it protects against a damaged
  database being backed up over the good one.

## Open questions

- OCI Always Free also limits API requests (50,000 a month). Nightly listing plus a few uploads is
  well under that, but per-session uploads should be batched into the nightly run, not done after
  every turn.

## As built (PR A)

- Objects are keyed by relay session: `conversations/<sessionId>.tar.gz`. A Retry or a failed
  reopen that gives a session a new agent conversation replaces the same object. The agent and its
  session ID come from the database at restore time.
- Change detection: a fingerprint over all of a conversation's files (newest change time, total
  bytes, file count) via `find -printf` in the helper; agy's write-ahead log changes don't move
  the `.db` file's time.
- The helper image has no `sqlite3` CLI, so agy's database is copied together with its
  `-wal`/`-shm` files while no turn runs in that session (busy sessions wait a night). PR B's
  restore drill checks the copy opens cleanly.
- Removal is reconciled nightly: sessions deleted, archived (plan 21) or without files lose their
  object.
- Conversations over `STORAGE_PART_MAX_BYTES` are skipped with a warning.
- Volume backups still include conversations until PR B.

## As built (PR B)

- Objects are named `conversations/<agent>/<sessionId>.tar.gz`, so the restore script knows the
  volume without reading the database. Nothing had been uploaded under PR A's name yet.
- Volume backups leave out every conversation file: the adapter's `sessionPaths` with `{id}`
  replaced by `*`, passed as `--exclude` patterns (`*` is allowed in exclusions only). Measured
  on production: agy 11.6 MB → 0.4 MB, Claude 8.0 MB → 7 KB.
- `backup_attachments` (nightly) replaces the `session_attachments` folder copy. Its first run
  uploads every sent image missing from the bucket (54 on 2026-12-02); later runs check images
  from the last two days, which also covers task images. One bucket listing per run.
- `restore-from-backup.sh` restores the newest `conversations/` copy into each agent's volume
  after the volume remainder, and copies `attachments/` into `session_attachments`.
