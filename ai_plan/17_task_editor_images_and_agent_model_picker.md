# 17 — Task editor: pasted images and agent → model picker

## Requests (2026-11-30)

1. "+ New task" looked taller than "Download template".
2. Paste images while editing a PRD, shown in a strip like the chat composer's.
3. Dropdowns from what exists: agent, then that agent's models.

## Decisions

- **Button height:** the filled button gets the same 1px border as the outlined one (both `min-h-9`).
- **Where images live:** `uploaded_documents/tasks/_images/<sha256[:16]>.<ext>`, optimized by the same
  pipeline as chat images (size cap, re-encode), stored once per content. The PRD lists them in front matter:
  `images: [_images/<name>, …]`, so a task file stays self-describing and no database column is needed.
  Names are validated against `^[a-f0-9]{16}\.(png|jpg|jpeg|webp|gif)$` everywhere (parse, save, serve).
- **Limit:** 4 images per task, the same as a chat message, because they're sent with one prompt.
- **How the agent sees them:** on a task's first run the images are copied into its auto session as
  attachments of the first user message (the chat path), and the prompt notes how many are attached.
  Resume prompts don't repeat them; the session already has them.
- **Model picker:** each agent's model list comes from its capabilities (the composer's list). "Default
  agent" resolves to the relay's default agent setting. Changing agent clears a model the new agent doesn't
  list. A model set in an uploaded PRD stays selectable even if the agent doesn't list it. With no list
  (capabilities unavailable) the field falls back to free text.

## Follow-up: say which model "Default" is (2026-11-30)

**Problem:** the composer's model menu had two defaults, the relay's "Default Model" (no override) and
Claude's "Default (recommended)", and neither said which model runs. Claude Code's own picker shows
"Default (recommended) — Opus 5.5". Effort had the same duplicate ("Default Effort" + Claude's "Default").

**Finding:** `claude-agent-acp` 0.107.0 already sends the resolved model as the `description` of its
`default` option (`buildModelConfigOption`: `named?.displayName ?? defaultInfo.resolvedModel`); the relay
dropped it.

**Decision:**
- One default entry, named with what it resolves to: **"Default (recommended) · Opus 5.5"**. The relay's empty
  value (no override) stands for it, and the agent's own `default` entry is hidden. A stored `"default"` is
  treated as no override. Same in the composer, the New session dialog and the task editor's model menu.
- Effort: one "Default" entry. Claude doesn't report which level its default effort is unless the client
  declares the recommended-value capability, so effort keeps the plain label rather than a guess.
- Agents without a `default` option (Antigravity) keep "Default model" / "Default effort".

## Not done

- Images inline in the Markdown body (`![](…)`): the strip is the single place images are managed.
- Deleting unreferenced files from `_images/` (small; content-addressed, so re-pastes reuse them).
