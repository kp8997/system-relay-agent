# Tasks and verification

A task is a written request (a PRD) that an agent works on without you watching. You write it in the
**Tasks** panel, tick **Run automatically**, and the relay does the rest. It starts a new chat
session for the task, gives the agent the PRD and some working rules, and waits for the turn to end.
If you asked for verification, it then collects the agent's screenshots or video and uploads them
to Google Drive.

Three ideas carry the whole flow:

1. **The file is the task.** Each task is a Markdown file in `uploaded_documents/tasks/`. Its
   front matter holds the fields (`repo`, `agent`, `model`, `branch`, `verify`, `autonomy`, …). A
   `tasks` row in SQLite holds everything else: state, auto-run, attempts, last error.
2. **A run is an ordinary chat session.** It has `origin: "auto"` and a link to the task. It runs in
   the same kind of sandbox as any chat, and you can open it and watch or reply.
3. **The agent verifies, the relay publishes.** The agent runs Playwright in its own sandbox and
   saves captures to `.relay/verify-output/`. The relay copies them out and uploads them. Drive
   credentials never enter a sandbox.

## Task states

```mermaid
stateDiagram-v2
  [*] --> draft: create task
  draft --> queued: tick Run automatically
  queued --> draft: untick
  queued --> running: worker picks it up
  running --> blocked: approval or question
  blocked --> running: you answer
  running --> retrying: crash, sandbox or network error
  running --> waiting_quota: usage limit hit
  retrying --> queued: after 1 min, then 5 min
  waiting_quota --> queued: at reset time, else 60 min
  running --> done: RESULT done and verification passed
  running --> failed: RESULT failed, fatal error, or verification failed
  running --> cancelled: Stop
  queued --> cancelled: Stop
  done --> queued: Run again
  failed --> queued: Run again
  cancelled --> queued: Run again
```

- **Limits.** At most `TASK_MAX_CONCURRENT` tasks run at once (default 2), and never two on the same
  repo. The task updated longest ago goes first. A task with no repo fails at once.
- **Retries.** Agent crashes, sandbox, proxy and network errors retry twice. "No activity" timeouts
  retry once. "Not signed in" and the turn time limit fail straight away. Every attempt is a row in
  `task_runs` with its session, error and summary.
- **Locked while active.** A task that is queued, running, blocked, retrying, waiting or done can't be
  edited (`409`). Duplicate it to change it.
- **Relay restart.** On boot, a task left `running` or `blocked` is resumed in its **same session**
  with a "the relay restarted, continue" prompt, not started over. Resumes obey the same limits:
  a task without a free slot, or whose repo is busy, waits at the front of the queue and still
  resumes in its own session.

## What the agent is told

`buildTaskPrompt` puts working rules in front of the PRD body (HTML comments are stripped):

| Rule | Detail |
| --- | --- |
| Branch | Work on `branch`, or `task/<slug-of-title>`. Never commit to main or master. |
| Commit | Commit when done. Don't push unless the PRD says so. |
| Verify | Only when `verify` is set: run typecheck and tests, boot the app with local data, capture with Playwright, write `manifest.json`. |
| Result | End with `RESULT: done — …` or `RESULT: failed — …`. The last such line decides the outcome. |

**Skills.** Picking a skill in the editor puts `/skill-name` on the PRD's first line. The runner
moves that line to the very start of the prompt, so the agent runs it as a slash command. A skill
that asks questions makes the task `blocked` until you answer. Pasted images (up to the per-message
limit) are attached to the first message.

## Autonomy

The task's `autonomy` field decides which approvals are answered without you. It is read fresh on
every request, so a change applies mid-run. It replaces the session's own autonomy for task sessions.

| Value | Editor label | Auto-approves |
| --- | --- | --- |
| `ask` | Ask me (push notification) | nothing; each approval sets the task to `blocked` and sends a push |
| `auto_edits` | Auto-approve file edits | file writes with no shell command and no note proposal |
| `full` | Full auto | everything |

The editor suggests `auto_edits` when the task has a repo, no extra context, and no push, deploy,
delete, drop or migration words in the body. It never suggests `full`. An agent can start a task
with `relay-ctl` only in its own repo, and must ask you first if the task's autonomy is higher than
its session's.

## Run, verify, publish

```mermaid
sequenceDiagram
  autonumber
  participant R as Task runner
  participant S as Sandbox (agent)
  participant C as Collector (relay)
  participant D as Google Drive
  participant P as PWA

  R->>S: new auto session, first turn = rules + PRD
  S->>S: edit, commit, typecheck, tests
  S->>S: Playwright captures into .relay/verify-output/
  S-->>R: turn_done with RESULT line
  alt verify is set and nothing was captured
    R->>S: one nudge prompt asking it to verify now
  end
  R->>C: collect .relay/verify-output/
  C->>C: copy media to verification_media/, read manifest, delete the folder
  C->>D: resumable upload into agent-media/day subject/
  C->>P: report message in the session with steps, media, Drive link
  R->>R: done if passed, else failed with the reason
```

**What is collected.** `.png .jpg .jpeg .webp` screenshots up to 20 MB and `.webm .mp4` videos up
to 200 MB, plus an optional `manifest.json` with `passed`, `summary`, `steps` and `media`. Symlinks
that leave the folder are skipped. The job fails if the manifest is invalid, says `passed: false`,
has a failed step, or (for tasks) no media was saved. The job also records the commit SHA.
`.relay/verify-output/` is added to `.git/info/exclude` so it is never committed.

**Other ways in.** The **Verify** button in a chat (`POST /api/sessions/:id/verify`) sends a verify
prompt and collects after the turn. An agent can call `relay-ctl verify publish`, which asks you
first unless the session runs at Auto or higher. And any normal chat turn that leaves files in `.relay/verify-output/` gets collected
automatically.

## Google Drive and retention

The relay uses your Google account with the `drive.file` scope, so it only sees what it created.
Files go to `system-relay-agent/agent-media/<YYYY-MM-DD> <task or session title>/`, named
`<slug>__<short sha>__<file>`. Without the `GOOGLE_DRIVE_*` keys, media stays on the relay only.

| Media | Kept on the relay |
| --- | --- |
| Uploaded to Drive | 1 day, then streamed from Drive on demand |
| Not uploaded (no Drive, or upload failed) | 14 days, so **Retry Drive upload** still works |

A sweep runs a minute after boot and then every 6 hours. Database rows are kept, so links keep working.

## In the PWA

- **Tasks panel:** state, run history with linked sessions, the last three verification jobs with
  step chips, thumbnails and a Drive retry button.
- **The task's session:** the report message (steps table, screenshots, video link, Drive note).
- **Media:** `GET /api/verification/media/:id` serves the local copy with Range support, else
  streams from Drive, else `410`. `VerificationMediaLightbox` shows images and plays video.
- **Monitor tab:** Drive health and a **Test** button.

## Where in the code

- PRD format and template: `src/server/prdTasks.ts`; files and images: `src/server/taskLibrary.ts`
- Runner, states, retries, prompt: `src/server/taskRunner.ts`; wiring (`startTaskTurn`,
  `verifyTask`, task routes): `src/server/app.ts`
- Autonomy: `src/shared/taskAutonomy.ts`, `autoApproves` in `src/server/autonomy.ts`
- Collect, prune, report: `src/server/verification.ts`; Drive client: `src/server/googleDrive.ts`
- `relay-ctl` task and verify routes: `src/server/relayBroker.ts`
- PWA: `src/web/TasksPanel.tsx`, `src/web/VerifyButton.tsx`, `src/web/VerificationMediaLightbox.tsx`

Previous: [Life of a chat turn](02_life_of_a_chat_turn.md), [Overview](01_overview.md). History:
[task queue](../../ai_plan/15_env_provider_auth_claude_task_queue_and_verification_media_spec.md),
[task editor](../../ai_plan/17_task_editor_images_and_agent_model_picker.md),
[skill commands](../../ai_plan/19_task_skill_commands.md),
[verification rework](../../ai_plan/29_agent_verification_and_drive_rework.md),
[media and retention](../../ai_plan/30_verification_media_lightbox_and_drive_streaming.md).
