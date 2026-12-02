# 26 — Storage isolation and crash recovery

Status: agreed (2026-12-01).

## Incident (2026-12-01)

The nightly `backup_workspace` job for `context` (7.1 GB, almost all one folder) got stuck. Every
attempt ran inside the relay container (512 MB memory cap):

1. `tar -czf` into `/tmp/relay-backup-*/part.tar.gz` (5.8 GB, ~5–8 min).
2. `hashFile` read the 5.8 GB file on the relay's main thread (98% CPU).
3. The upload failed (OCI SDK load error), or the container was OOM-killed (Docker `oom`, exit 137).
4. On start the job was requeued (`requeued 1 job(s) interrupted by the last shutdown`) and ran
   again. Requeues don't count as attempts, so it never reached the retry limit through crashes:
   the relay restarted every ~8–9 minutes.

Every kill dropped all agent connections: endless "Reconnecting", turns cut off without a deploy,
failed tool calls. Each killed attempt left its 5.8 GB archive behind (4 left, ~23 GB).

A chat session (agy) shows what that did to a conversation. Its turn was killed mid-work (no
`turn_cancelled`: OOM, not a drain). The UI showed the stopped turn with Retry. Retry then:

- dropped the stopped turn's rebuilt output (plan 24 drops cut-off turns that follow a retried
  message), so its tool calls and plan disappeared;
- cleared `agent_session_id`, so agy started over from the short text summary and lost its own
  context. The next turns failed most of their tool calls.

Plan 21 put the storage worker in-process to avoid a new service. This incident shows a heavy job
then shares the relay's memory, CPU and fate.

## Decision

### A. Storage work can't take down the relay

- **Never back up `context`.** It holds copies of the owner's own files and can be large.
- **Pack in a helper container.** `du`, `tar`, `gzip` and `sha256sum` run in a short-lived
  `docker run --rm` (sandbox image, `--network none`, source read-only, `--memory 512m --cpus 1`,
  labelled `system-relay.storage-helper=1`). It writes the archive into the relay's data volume
  (`STORAGE_WORK_VOLUME`, the relay's `backup-work/` folder) and prints size and checksum. The relay
  only streams the finished file to the bucket, without hashing it again. A helper that runs out of
  memory dies alone.
- **Size limit first.** The helper measures the source before archiving. Over
  `STORAGE_PART_MAX_BYTES` (default 1 GiB) the job fails at once, without retries, with an alert.
- **Crash-loop guard.** `storage_jobs.interruptions` counts restarts that cut a job off. The second
  time, the job fails ("may be what is crashing the relay") instead of being requeued.
- **Start-up cleanup before any job runs:** remove helper containers a crash left running and
  unfinished work folders (`relay-backup-XXXXXX`, matched exactly).
- **Backup time zone.** `STORAGE_BACKUP_TIMEZONE` (deploy: `Asia/Singapore`), so
  `STORAGE_BACKUP_HOUR=3` means 03:00 in Singapore (02:00 in Vietnam), not 03:00 UTC.

### B. Crashed turns recover without Retry

- **Close turns a crash left open.** On start, a session whose last turn has no end event and is
  not running gets `turn_cancelled` ("The relay restarted unexpectedly"), with the text so far
  saved as its reply (plan 24), and is resumed like a deploy interruption (plan 20): same agent
  session, "Continue from where you stopped".
- **Retry keeps the record of a cut-off turn.** Retrying a message whose turn was cut off (nothing
  to remove) keeps that turn's rebuilt output above the new attempt.
- **Retry keeps the agent's context when nothing is removed.** The agent session is cleared only
  when the retry removes a reply. Otherwise the agent's transcript holds exactly the work the user
  wants continued.
- **No empty "Result ready".** A turn that ends with no reply text notifies "Session finished
  without a reply" instead of "Response ready".
- The cut-off label reads "Stopped by a relay restart" (a deploy or a crash).

As built (PR B): crashed turns are found by `listOpenTurns` (latest turn boundary is a
`user_message` or a retry, within the last hour, chat sessions only) and closed with
`RELAY_CRASH_REASON`. A saved cut-off reply that Retry deletes from `messages` is rebuilt from
its `turn_cancelled` / `turn_error` event as `interrupted-<eventId>-<messageId>`, so it stays
visible too.

### C. Important data is durable

The data that matters: `relay.db` (sessions, messages, approvals, questions, events, tasks) and
session attachments (images an agent saw, needed to debug, ask about, or retry with the same
context).

- **Database once a day** with the nightly set (owner's decision, 2026-12-01: the app isn't used
  around the clock, and the free 20 GB bucket comes first). `STORAGE_DB_BACKUP_HOURS` can add
  more frequent copies; default 0.
- **Each attachment uploaded once, when its message is sent**, to
  `attachments/<sessionId>/<storedName>`. Attachments never change, so this is a one-time copy,
  not a nightly tar.
- **Retry re-sends the message's images** to the agent (already locked in by
  `chat-and-sse.test.ts`: the retried reply carries `[IMAGES:1:image/png]`).

As built (PR C): `STORAGE_DB_BACKUP_HOURS` (default 0 = off) queues `backup_db` on a timer. Nightly
catch-up after downtime now checks the last `prune` (only the nightly set runs it), since the
database is backed up more often. `backup_attachment` (target `<sessionId>/<storedName>`) is
queued when a chat message with images is sent, skips images already in the bucket, and deleting
a session deletes `attachments/<sessionId>/`. Prune never touches `attachments/`; the bucket cap
counts them.

## Delivery

| PR | Scope |
| --- | --- |
| A | Drop `context`; helper-container packing; size limit; crash-loop guard; start-up cleanup; time zone. |
| B | Close and resume crashed turns; retry keeps cut-off output and agent context; honest notification. |
| C | 6-hourly database backup; per-attachment upload; retry-with-images test. |

## Testing

- A: oversized source fails without retry and leaves no files; a job cut off twice fails with an
  alert; cleanup runs before any job; helper arguments (no network, caps, label, mounts); next run
  at 03:00 Singapore = 19:00 UTC, including across DST in other zones.
- B: an open turn at start is closed, keeps its output, and resumes with the same agent session;
  retry with nothing removed keeps the cut-off turn and the agent session.
- C: sending a message with an image uploads it once; retry passes the image again.
- Production: relay restart count stays 0 through a nightly backup; no `relay-backup-*` left over.

## Follow-ups (2026-12-01)

- **Backup helper path.** The data volume is mounted at relay.db's folder, so the helper's
  archive path is translated relative to that mount (`volumeMountPath`), not to `backup-work/`.
- **Database backups once a day** (`STORAGE_DB_BACKUP_HOURS=0` by default), the owner's choice.
- **Which conversation a turn continued.** Checking agy's own conversation files showed the relay
  reopened agy's conversation across deploys (agy advertises `session/resume`), and that each
  Retry started a new one (fixed in PR B). The relay now logs how every cold start opened the
  agent's conversation, and records `agent_session_opened` when it matters (reopened, or a stored
  one couldn't be). The turn shows "Continued Antigravity's conversation" or "Started a new
  Antigravity conversation: the old one couldn't be reopened".
  The new event type needs the `events` CHECK changed: `ensureEventsTableTypes` rebuilds only
  `events`, keeping ids. It deliberately avoids the full schema rebuild, which copies `sessions`
  with an older column list and would drop `agent_session_id`, `archived_at` and `autonomy`.
- **Claude background tasks.** Claude's first frame for a Bash call is a bare `"Terminal"`; the
  command arrives in a later update, and the final `completed` frame has no `kind` or tool name.
  The tracker kept the placeholder title and missed the completion (tasks only ended at turn
  settlement). It now remembers command call ids, renames a task when its command line arrives,
  and keeps output seen before the bare completion.
- **Back up only what matters** (owner's decision, 2026-12-02: storage first).
  - **Skills:** all 40 installed skills came from GitHub (`mattpocock/skills`, `pbakaus/impeccable`),
    and the install list (`.relay-skills.json`) records repo and commit for each. The skills part
    now archives only that list plus local skills (and folders the list doesn't know). Without a
    list, the whole folder is kept. The restore script prints the repos to reinstall.
  - **Agent volumes** hold the agents' conversations (agy: `conversations/` 36 MB, `brain/` 13 MB;
    Claude: `projects/` 14 MB). Adapters may declare `backupExclude`; agy leaves out its debug
    logs (`antigravity-cli/log`, 11 MB) and `tmp`.
  - Packers take `only` / `except` paths (`selectionArgs`, plain relative paths only).
  - Measured on production: skills 0.9 MB → 1 KB, agy 12.7 MB → 11.6 MB compressed.

## Follow-up: Claude usage stuck on an old reading (2026-12-02)

The Usage tab kept showing "Weekly 14% remaining, as of 21 h ago" (Claude Code said 95% used),
even after Refresh, and again after closing and reopening the panel. Three causes:

1. Opening the panel starts a normal load (a probe of up to 30 s). A Refresh pressed meanwhile was
   handed that same in-flight load, which has no fresh numbers. Now a Refresh always runs its own
   probe, and a normal load that finishes after it doesn't overwrite it in the cache. The web
   panels also apply only each agent's newest response.
2. The limits Claude reports during the Refresh turn were shown once but never stored, so the next
   normal load fell back to the old turn's report. They are now stored like limits from real turns.
3. The last full plan reading lived in memory and every deploy lost it. It is now kept in
   `relay_settings` (`last_plan:<agent>`).

## Follow-up: first run of plan 27 (2026-12-02, 03:55Z)

- Conversations: 8 uploaded (9.8 MB), 1 busy (picked up the next night).
- Images: 38 uploaded; 15 are listed in the database but their files are gone. They were sent
  before 2026-11-30 10:47 (`ef43dac`), when images still lived inside the container and every
  deploy deleted them. Nothing to recover; later runs only check the last two days.
- Volumes: agy 0.4 MB, Claude 7 KB. Prune removed 20 objects (75 MB).
- The Monitor's set size (12.0 MiB) still counted the old `session_attachments` part from the
  previous night. It now counts only parts queued in the same run as the database backup.

After that fix, Refresh showed only "5-Hour Limit: Unknown" and no weekly window. The weekly
window had reset at 12:00 UTC, which correctly dropped its old reading. Claude's limit report
then named only the 5-hour window, without a percentage: Claude gives one only when a window
nears its limit. A window with no percentage now reads "Within the limit" (or "Near the limit",
"Limit reached"). A Refresh also keeps the window it didn't report, from earlier reports: shown
as a new window ("Reset 3 h ago") once its reset has passed, or with the age of the old reading.

## Follow-up: Path Guard refused any "../" in a command (2026-12-02)

A Claude agent in "Full auto" couldn't add a test: its command wrote a file through a heredoc,
and the test's `import("../providers/x.js")` contained `../`. The guard refused every command
whose text contained `../`, ahead of autonomy. It now checks where paths lead:

- Heredoc bodies only written to a file (`cat > f <<'EOF'`, `cat >> f`, `tee [-a] f`) are file
  content and aren't scanned. Only with a quoted delimiter (no `$(...)` expansion) and nothing
  after it on the line (no `| sh`). Bodies fed to an interpreter are still scanned.
- A path with `..` is resolved the way the kernel does and must stay inside the session's scope.
  Relative ones only after the command's own `cd /absolute/path`; with no such `cd` or after a
  directory change the guard can't follow (`cd ..`, `pushd`, subshells), they are refused.
- `..` right after a symlink, or after a folder that doesn't exist yet, is refused: the kernel
  would leave the link's target, not the folder the text names. Tokens with `$`, `~`, backticks
  or globs are refused.
