# Plan 31: Document Library Rework (Unified Notes & Agent Task Backlog)

## Context

The Document Library previously split the drawer permanently into a 50/50 list+preview pane with an always-open upload strip on desktop, and swapped to a separate `TasksPanel` only when filtering to `Tasks`. Task PRDs also injected `<!-- ... -->` template comments and `# ...` YAML front-matter comments into saved `.md` files—causing noisy list snippets and polluting prompts sent to agents.

## Decisions

1. **Unified Document Library UI & Backlog Ergonomics**
   - **Compact control bar**: Left side hosts a compact search input (capped width, FTS5-backed) and filter pills (`All`, `Notes`, `Tasks`, `Archived`), plus a task-status filter when `Tasks` is selected. Right side hosts two square icon buttons: **New note** (`+`) and **Upload file** (toggles a collapsible upload strip, collapsed by default).
   - **Full-panel table list**: Uses the entire drawer area below the control bar. Concise rows show title, clean body snippet/metadata, type or task status tag (`Note`, `Draft`, `Queued`, `Running`, `Done`, `Failed`, etc.), relative update time, size, and a portaled `⋮` action menu (Execute / Stop / Retry, Open Session, Edit / View, Duplicate, Attach to Chat / Draft, Download, Archive / Unarchive, Delete).
   - **Full-panel editor / viewer**: Clicking a row or **New note** replaces the list with a focused editor/preview pane featuring a compact toolbar (`Back`, Write/Preview, **Agent task** / **Auto-run** toggle, **History** for existing living `.md` notes, **Download**, and Submit/Save returning to the list) and smooth motion respecting `prefers-reduced-motion`.

2. **Task Read-Only Lock Policy**
   - Active tasks (`queued`, `running`, `blocked`, `retrying`, `waiting_quota`) and completed tasks (`done`) are **read-only** (`LOCKED_TASK_STATES`), enforced on both `PUT /api/tasks/:id` (`409 Conflict`) and the editor UI (which offers **Duplicate** to start a new editable draft, plus **Stop** / **Open session** when applicable).
   - `draft`, `failed`, and `cancelled` tasks remain editable and retryable.

3. **Clean Markdown, Comment Stripping & FTS5 Indexing**
   - Remove `<!-- ... -->` comments from `PRD_TEMPLATE_BODY` and `# ...` inline comments from `serializePrd` (preserving `#` comment parsing in `parsePrd` for backwards compatibility).
   - Strip HTML comments outside fenced code blocks defensively inside `buildTaskPrompt` so legacy files never leak instructions to agents.
   - Index clean task body text (excluding YAML front matter) into `documents.extracted_text` so list snippets and FTS5 excerpts display meaningful content.
   - Remove the **Download template** button from the UI; any item remains downloadable as `.md` from the editor or `⋮` menu.

4. **Archive Lifecycle & Living Note Deletion**
   - Additive `archived_at TEXT` column on both `documents` and `tasks` (kept synchronized across both tables), plus `GET /api/documents?archived=active|archived|all` (default `active`), `PATCH /api/documents/:id`, and `PATCH /api/tasks/:id` `{ archived }`.
   - `DELETE /api/documents/notes/*` safely deletes living `.md` notes from disk, SQLite/FTS5, and commits the removal in `notes/.git`.
   - `DELETE /api/documents/:id` deletes task files via `deleteTaskFile` when the document corresponds to a task (rejecting `409` while `running` or `blocked`).
