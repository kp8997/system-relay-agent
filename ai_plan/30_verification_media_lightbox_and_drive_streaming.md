# Plan 30: Verification Media Lightbox, Drive Streaming & 1-Day Retention

## Context

Plan 29 moved verification execution into Sandbox #1 and hardened Google Drive uploads. Two gaps remain for day-to-day usability and server disk footprint:

1. **14-day blind local retention:** Verification screenshots and videos stay on the relay disk for 14 days even after they have been uploaded to Google Drive.
2. **No Drive fallback & no in-app video viewer:** Once a local file expires, `GET /api/verification/media/:id` returns `410 Gone`, and `▶ Screen recording` links open in a new tab instead of an in-app lightbox.

## Goals

1. **Keep Drive-backed media locally for 1 day, local-only media for 14 days:**
   - Add `listVerificationMediaForPrune(driveCutoffIso, localOnlyCutoffIso)` in `src/server/db.ts` (never deleting SQLite rows so `drive_file_id` and `drive_url` stay intact).
   - Add `pruneVerificationMedia(db, mediaRoot, { driveRetentionDays: 1, localRetentionDays: 14 })` in `src/server/verification.ts` to unlink expired local files, remove empty job folders, and sweep orphaned directories older than 14 days.
   - Schedule an in-process timer in `src/server/app.ts` (1 minute after boot + every 6 hours, `.unref()`, `inFlight` guard, `try/catch`, cleared in `dispose()`).
2. **Stream from Google Drive on demand (`GET /api/verification/media/:id`):**
   - Add `download(fileId, range?)` to `DriveClient` in `src/server/googleDrive.ts` using the server's OAuth `accessToken()` (with `401` refresh retry) and forwarding `Range` headers so `<video>` seeking/scrubbing works.
   - Update `GET /api/verification/media/:id` in `src/server/app.ts` to support `Range` (`206 Partial Content`) on local files and fall back to streaming from Google Drive when the local file has expired (`410 Gone` if missing on Drive as well).
3. **New dedicated `VerificationMediaLightbox` component (`src/web/VerificationMediaLightbox.tsx`):**
   - Separate from `MediaLightbox.tsx` (which stays focused on zoomable/pannable SVG & image diagrams).
   - Supports both **images** (`<img>`) and **videos** (`<video controls autoPlay playsInline>`), with keyboard `Escape` support via `useEscapeLayer`, backdrop click to close, download button, and optional "Open in Drive" link.
   - Wire verification screenshots & `▶ Screen recording` links in `src/web/MarkdownContent.tsx` and verification captures in `src/web/TasksPanel.tsx` to open `VerificationMediaLightbox`.

## Verification Plan

- Server unit & integration tests:
  - `src/server/__tests__/verification.test.ts`: two-tier `pruneVerificationMedia` (1-day Drive-backed vs 14-day local-only, empty dir cleanup, orphan sweep), `DriveClient.download()` with `Range` and `401` refresh, and `GET /api/verification/media/:id` Drive streaming fallback + local `Range` support + `410` when deleted from Drive.
- Web component tests:
  - `src/web/__tests__/VerificationMediaLightbox.test.tsx`: image & video rendering, `Escape` close, download, Drive link.
  - `src/web/__tests__/MarkdownContent.test.tsx` & `src/web/__tests__/TasksPanel.test.tsx`: clicking verification screenshots and `▶ Screen recording` links opens `VerificationMediaLightbox`.
- Full checks: `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm build`.
