# Plan 33: Living Note Images Along With Markdown

## Problem

Task PRDs (`tasks/*.md`) already support uploading, pasting, dragging, storing (`tasks/_images/<sha256[:16]>.<ext>`), and previewing images alongside Markdown. Living notes (`notes/*.md`) currently only store plain `.md` text, so users cannot attach or view images alongside living notes, paste screenshots directly into the note editor, carry attached images over when promoting a note to an agent task, or upload a `.md` note bundled with images in one action.

## Architecture & Data Model

### 1. Storage Layout
- Store optimized note images under `<uploadedDocsRoot>/notes/_images/<sha256[:16]>.<ext>` (matching `tasks/_images/` and `NOTE_IMAGE_NAME = /^[a-f0-9]{16}\.(png|jpg|jpeg|webp|gif)$/`).
- Because `<uploadedDocsRoot>` is mounted read-only inside sandboxes at `${CONTAINER_WORKSPACE_ROOT}/uploaded_documents`, `notes/_images/*` is automatically readable by sandboxed agents without extra mounts.
- Keep `notes/_images/` outside `notes/` tracked document indexing (`indexUploadedDocuments` ignores image asset helper folders, and FTS `extracted_text` keeps clean Markdown body text without YAML front matter).

### 2. Markdown Serialization & Backward Compatibility
- Living notes with **0 images** serialize identically to plain `.md` (no empty `---\n---\n` front-matter header).
- Living notes with `1..MAX_IMAGES_PER_MESSAGE` (20) images store a minimal YAML front-matter header inside the versioned `.md` file:
  ```yaml
  ---
  images:
    - <sha256[:16]>.png
  ---
  ```
- Reading (`getLivingNote`) parses `images` from front matter, filters out missing image files cleanly, and returns clean `content` (body without front-matter boilerplate) alongside structured `images: NoteImageRef[]`.
- Saving (`saveLivingNote`) accepts optional `images?: string[]`:
  - When `images` is explicitly provided (even `[]`), validate against `NOTE_IMAGE_NAME` & existing files on disk (deduped, max `MAX_IMAGES_PER_MESSAGE`), serialize accordingly, and record `extractedText: bodyContent` in SQLite.
  - When `images === undefined` (for example AI note diffs or `revertLivingNote`), preserve valid front-matter `images` from the incoming content so existing attachments are not dropped accidentally.

### 3. API Routes & Hono Ordering
- Register static image routes **before** wildcard `/api/documents/notes/*`:
  - `POST /api/documents/notes/images` — accepts raw `image/*` request body with `X-Filename`, optimizes/hashes via `attachmentStore.optimizeAndHashUpload`, writes to `notes/_images/<hash>.<ext>`, returns `201` `{ image: NoteImageRef }`.
  - `GET /api/documents/notes/images/:name` — validates `NOTE_IMAGE_NAME`, streams image with `Cache-Control: private, max-age=31536000, immutable` and `X-Content-Type-Options: nosniff`.
- Extend `PUT /api/documents/notes/*` to forward optional `images` array to `saveLivingNote`.
- Extend `POST /api/documents/upload` (`handleDocumentUpload`) to accept an optional `images` field (comma/JSON/repeated fields) when uploading a `.md` note or `.md` task and persist those images alongside the `.md` file.

### 4. Note → Task Promotion Interoperability
- In `src/server/taskLibrary.ts` (`cleanImageList`), if an image filename matches `TASK_IMAGE_NAME` (`^[a-f0-9]{16}\.(png|jpg|jpeg|webp|gif)$`) and is not yet in `tasks/_images/`, check `notes/_images/<name>` and copy it into `tasks/_images/` automatically. Promoting a living note with attached images into a task carries its images over seamlessly without re-uploading.

### 5. Frontend UX
- **`DocumentEditorView.tsx`**: Enable image picker (`+ Image`), clipboard paste, drag-and-drop, thumbnail strip (`View` in `MediaLightbox`, `Remove`, and `Insert` inline `![name](url)` at cursor), dirty-state tracking for `images`, and relative `_images/<hash>.<ext>` image URL rewriting in `<MarkdownContent />` Preview for both living notes and task PRDs.
- **`DocumentLibrary.tsx`**: Support selecting or dropping multiple files (`1 .md` + `1..MAX_IMAGES_PER_MESSAGE` `image/*` files) in the Upload strip, pre-uploading images to the matching zone endpoint (`/api/documents/notes/images` or `/api/tasks/images`) and attaching their hashed names to the `.md` upload request, while keeping single-file uploads unchanged.

## Verification Plan
- Server unit/integration tests in `src/server/__tests__/notes.test.ts`: image upload/fetch routes, saving/reloading/reverting notes with images, clean FTS body indexing, multipart `.md + images` upload, and Note → Task image promotion.
- Frontend tests in `src/web/__tests__/DocumentLibrary.test.tsx`: attaching and inserting images on living notes, saving/reloading persistence, promoting note with image to task, and bundled `.md + image` upload.
- Full repo checks: `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm build`, plus `deploy.yml` shell/JSON syntax checks, CI on PR, squash merge to `master`, and live deploy workflow verification.
