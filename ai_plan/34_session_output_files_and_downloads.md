# Plan 34 — Session output files & downloads

## Problem

Agents are often asked to *make* something for the user: a CV as a PDF, a chart, a spreadsheet
export. Before this plan there was nowhere for such files to land and no way to get them out:

- Inside the sandbox only the active repo was writable and persistent. `/workspace/context` and
  `/workspace/uploaded_documents` are read-only, `/tmp` is a RAM disk, and sessions without a repo
  were fully read-only — a PDF made there was lost when the container stopped.
- Artifact capture only knew `.md` files, Mermaid diagrams and plans. Binary deliverables never
  showed up, and the only download was a client-side `.md` blob.

## Decision

1. **Per-session outputs folder.** The relay mounts `SESSION_OUTPUTS_ROOT/<sessionId>` read-write
   at `/workspace/outputs` in every sandbox (prod: `${WORKSPACE_HOST_ROOT}/session_outputs`, on the
   persistent workspace volume). It is also passed to the agent as an extra directory
   (`--add-dir` for agy, `additionalDirectories` for Claude).
2. **Agent instruction.** `RELAY_AGENT_INSTRUCTIONS` (system prompt for Claude, first-message note
   otherwise) tells agents to save user deliverables in `/workspace/outputs/` and name them in the reply.
3. **Path Guard outputs zone.** `/workspace/outputs/...` maps to the session's folder and is
   readable and writable, including in sessions without a repo (only when *every* target is inside
   it). Hidden entries and symlinks that leave the folder stay refused. Without an outputs folder,
   no-repo sessions stay read-only as before.
4. **`output` artifacts.** After each completed turn (after `turn_done`, so the turn end is never
   delayed) the relay records as `kind: "output"` artifacts:
   - every new or changed file in the outputs folder (including ones from earlier cut-off turns),
     newest first, max 50 per turn, no hidden entries or symlinks;
   - deliverable types (PDF, office docs, images, audio/video, archives, CSV) the turn wrote into
     the repo, found via `git status` (so ignored folders are never walked).
   Each version is de-duplicated per session by a fingerprint of location + path + size + mtime, so
   a file is listed once until it is rewritten. Rows carry `location` (`outputs` | `repo`),
   `size_bytes` and `mime_type`. The table is rebuilt once, losslessly, to widen the `kind` CHECK.
5. **Download API.** `GET /api/artifacts/:id/download` streams the file (or, for text artifacts,
   their captured Markdown). The path is resolved with realpath and must stay inside its folder;
   a removed file answers `410`. `?inline=1` previews only safe types (PDF, raster images,
   audio/video, plain text/CSV); HTML/SVG and everything else are always attachments. All
   responses carry `nosniff` and a `sandbox` CSP, except inline PDFs (Chrome's viewer refuses to
   render under `sandbox`; PDFs can't script the page).
6. **UI.**
   - Artifacts drawer: a **Files** filter, file rows with size and path, an inline preview
     (images, PDF) and **Open** / **Download** actions.
   - Chat: a "N files ready" strip with one-tap **Download** chips under the reply that made them,
     plus a link to the full library.
7. **Lifecycle.** The outputs folder is deleted with its session (delete, discard-if-empty, stale
   blank-session sweep).

## Not in scope (follow-ups)

- Backups/archives of `session_outputs` (Plan 21/27) — files survive deploys on the workspace
  volume but are not yet in the object-store backups.
- Uploading outputs to Google Drive, or sharing links outside the tailnet.
- Size quotas per session.
