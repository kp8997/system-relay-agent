# Plan 29: Pure Sandbox #1 Verification & Google Drive Publisher Rework

- **Status:** In implementation (`feat/plan-29-verification-drive-rework`).
- **Supersedes:** Phase 13 Track C's Sandbox #2 (`relay-verify`) container model in [`ai_plan/15_env_provider_auth_claude_task_queue_and_verification_media_spec.md`](./15_env_provider_auth_claude_task_queue_and_verification_media_spec.md).

---

## 1. Why the Previous Flow Failed in Production

Live inspection via `relay-ctl verifications` and a review of `src/server/verification.ts`, `docker/relay-verify.mjs`, `src/server/googleDrive.ts`, and `src/server/app.ts` revealed why verification jobs had zero successful task runs:

1. **All observed production runs failed in Sandbox #2 before Playwright ever launched.** Four consecutive runs (`cf4753cf`, `ed4edd0f`, `035848c1`, `4716832e`) passed `tsc --noEmit` (~27–31 s) and then ran `vitest run` inside a 1-CPU `--cpu-shares 128` container for ~205–212 s, hitting 5 s test timeouts (`sandbox-launcher.test.ts`) and `/tmp` `EACCES` before the Dec 1 patch. Whenever `Tests` failed, `relay-verify.mjs` skipped `Screenshots` completely, producing zero media and never reaching Google Drive.
2. **Sandbox #2 lacked Plan 23 parity.** `buildContainer()` spawned the bare base `SANDBOX_IMAGE` without `.relay/sandbox.Dockerfile`, `/toolbox`, `/pnpm-store`, `.relay/services.json` (ephemeral DBs like Postgres/Redis), or per-repo approved egress hosts.
3. **Empty UI / hidden crash logs.** Complex repos with multiple DBs or services cannot be driven by a single blind `"start"` string in `.relay/verify.json` (`stdio: "ignore"`), and without seeded or mocked data, generic home-page screenshots render blank or login walls.
4. **Tasks never told the agent to verify.** `buildTaskPrompt()` did not tell the agent when `task.verify` was enabled or how to prepare verification output.
5. **Google Drive & UI gaps.**
   - `taskRunner` resolved as soon as the container exited, before Drive uploads finished, so `TasksPanel` missed `driveUrl`.
   - `createDriveClient()` loaded whole videos via `fs.readFileSync()` into the 512 MB relay container, hid OAuth error details (`invalid_grant`, `invalid_client`), had no transient retries, broke permanently if the cached folder was trashed or `GOOGLE_DRIVE_FOLDER_ID` violated `drive.file` scope, and had no health check / Monitor UI / manual retry button.
   - `MarkdownContent.tsx`'s `sanitizeHref()` stripped relative `/api/verification/media/...` screen-recording links into unclickable text.

---

## 2. Target Architecture: Pure Sandbox #1 + Relay Collector & Drive Publisher

Retire Sandbox #2 (`docker/relay-verify.mjs` and the extra `relay-verify` container). Verification execution moves into **Sandbox #1 (the agent's sandbox)**, while **Media Collection, Traceability, and Google Drive Publishing** remain **100% Relay-owned** (Drive credentials never enter any sandbox).

```mermaid
flowchart LR
    T["Task (verify: screenshots|video)<br/>or Chat 'Verify' button"] --> S1["Sandbox #1 (Agent)<br/>1. Typecheck & tests<br/>2. Boot UI with local data<br/>   (ephemeral DB / services.json / page.route mocks)<br/>3. Capture PNG/WEBM + manifest.json<br/>   into .relay/verify-output/"]
    S1 --> C["Relay Collector<br/>Validates files (realpath + size caps),<br/>records commitSha & steps,<br/>saves 14d local copy, cleans repo"]
    C --> D["Relay Google Drive Publisher<br/>Streams resumable upload to Drive,<br/>self-heals folders, retries transient errors"]
    D --> UI["Chat report (clickable video + Drive link)<br/>Tasks panel (steps + Drive retry)<br/>Monitor tab (Google Drive health + Test)"]
```

### Key Design Choices

1. **Standardized Handoff Directory (`.relay/verify-output/`):**
   - Excluded automatically via `.git/info/exclude` on session turns and collection.
   - Contains captured images/videos (`.png`, `.jpg`, `.jpeg`, `.webp`, `.webm`, `.mp4`) and an optional `manifest.json`:
     ```json
     {
       "passed": true,
       "summary": "Verified feature on desktop and mobile",
       "steps": [
         { "name": "Typecheck", "status": "passed", "durationMs": 1200, "detail": "" },
         { "name": "Playwright capture", "status": "passed", "durationMs": 4800, "detail": "Captured 2 screenshots" }
       ],
       "media": [
         { "file": "desktop.png", "kind": "screenshot" }
       ]
     }
     ```
   - `manifest.json` is optional: if the agent simply drops PNG/WEBM files into `.relay/verify-output/`, the collector still discovers them cleanly.
   - Symlinks pointing outside `.relay/verify-output/` are rejected using `fs.realpathSync()` boundary checks.

2. **Three Data Strategies for UI Verification (via updated `verify-feature` skill v2):**
   - **Ephemeral DB + seed:** temp SQLite under `/tmp` or sidecar DBs via `.relay/services.json`, migrated and seeded before starting the app server.
   - **Mocked APIs (`page.route`):** deterministic UI verification when external SaaS/DBs aren't practical locally.
   - **Hybrid:** real local DB/backend with stubbed external APIs.
   - Playwright (`1.65.1`) and headless Chromium remain baked into `docker/sandbox.Dockerfile` (`NODE_PATH=/usr/local/lib/node_modules`, `PLAYWRIGHT_BROWSERS_PATH=/ms-playwright`).

3. **Triggers & Turn Integration:**
   - **Automated Tasks (`task.verify !== "none"`):**
     - `buildTaskPrompt()` explicitly embeds verification rules and requires captures in `.relay/verify-output/` before the final `RESULT:` line.
     - After the turn, `taskRunner.verifyTask()` checks whether the agent already published via `relay-ctl verify publish` or left `.relay/verify-output/`.
     - If nothing was produced yet, the relay runs **one short automatic nudge turn** asking the agent to run the verification capture and save into `.relay/verify-output/`.
     - `taskRunner` awaits `collectAndPublishVerification()` (including Google Drive upload) before resolving so `TasksPanel` gets final `driveUrl`s and `driveStatus` right away.
   - **Manual Chat Verification (`POST /api/sessions/:id/verify`):**
     - Rejects with `409 Conflict` if a turn is already active.
     - If `.relay/verify-output/` already has captures, collects & publishes immediately.
     - Otherwise queues a `"running"` `verification_jobs` row and starts an agent verification turn in the session, which is collected & published when the turn finishes.
   - **Manual Opportunistic Collection:**
     - If any manual chat turn completes with files in `.relay/verify-output/` (and wasn't already published via `relay-ctl verify publish`), the relay automatically collects, uploads to Drive, and posts the verification report.
   - **Optional In-Turn Publishing (`relay-ctl verify publish [--video]`):**
     - `POST /broker/verify/publish` (with `/broker/verify/run` kept as a backwards-compatible alias) lets an agent explicitly publish `.relay/verify-output/` mid-turn and receive the Drive folder/file URLs back without waiting for turn end. Double-collection at turn end is prevented by tracking `publishedJobBySessionTurn`.

4. **Decoupled Task Outcome vs. Google Drive:**
   - A task's pass/fail status (`verification_jobs.state`) depends **only** on the verification checks/captures (`passed` / `failed` / `error`).
   - Google Drive upload status is tracked separately on `verification_jobs`:
     - `drive_status`: `"not_configured" | "uploaded" | "partial" | "failed" | "skipped"`
     - `drive_folder_url`, `drive_error`
   - If Google Drive fails (token expired, network blip, etc.), local copies stay on disk for 14 days and can be retried without failing an otherwise-verified coding task.

5. **Google Drive Hardening (`src/server/googleDrive.ts`):**
   - **Streaming resumable uploads:** `Readable.toWeb(fs.createReadStream(localPath))` with `duplex: "half"`, preventing OOM in the 512 MB relay container on multi-MB videos.
   - **Actionable OAuth diagnostics:** parses Google's OAuth JSON errors (`invalid_grant` → explains 7-day Testing-mode expiry & how to publish + re-run `scripts/setup-relay-env.sh`; `invalid_client` → check Client ID/Secret; `404` on `GOOGLE_DRIVE_FOLDER_ID` → explains `drive.file` scope restriction).
   - **Self-healing folder resolution:** auto-clears `drive_media_folder_id` in `relay_settings` and recreates `system-relay-agent/agent-media` if the cached root folder was deleted/trashed (`404` or `trashed: true`), and evicts stale day/subject entries from `folderCache` on `404`.
   - **Transient retries:** retries HTTP `429`, `5xx`, and network errors with configurable backoff (default `[1000, 3000]` ms).
   - **Idempotent job retries (`POST /api/verification/jobs/:id/retry-drive`):** only uploads `verification_media` rows where `driveUrl === null`.
   - **Drive Health Check (`GET /api/verification/drive/status`, `POST /api/verification/drive/test`):** exposed in the **Monitor** tab via `GoogleDriveCard`.

6. **Retired Sandbox #2 Artifacts:**
   - Removed `docker/relay-verify.mjs`, `src/server/__tests__/relay-verify-script.test.ts`, stale `.relay/verify/claude-weekly-usage.spec.ts`, `.relay/verify.json`, and the `relay-verify` copy step in `docker/sandbox.Dockerfile`.
   - Removed `VERIFY_PROXY_PORT`, `VERIFY_ALLOWED_HOSTS`, `SANDBOX_VERIFY_PROXY_URL`, `VERIFY_USER`, and `VERIFY_PASS` from `deploy/docker-compose.prod.yml` and `deploy/.env.production.example` (proxy & config code remain tolerant if an existing server `.env` still defines them).
