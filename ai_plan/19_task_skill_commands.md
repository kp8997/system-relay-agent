# 19 — Run skills from a task's PRD

## Problem

A task PRD that said `/implement` never ran the skill. The relay wraps every task PRD in its own
preamble, so the command was no longer at the start of the prompt, and Claude Code only treats a
slash command as a command reliably when it starts the prompt. In tests on Claude Code 2.1.326:
a leading command ran 3/3 times; mid-sentence on the first line, 1–3 of 3; after a blank line or a
preamble, 0/3.

Many installed skills (`implement`, `grill-me`, `to-spec`…) set `disable-model-invocation: true`
upstream: only a user can start them, and the agent isn't shown them. So the agent couldn't fall
back to calling them either.

The same applied to chat sessions: when the relay prepends "Workspace scope" (attached context, no
repository, fallback images, history), a typed `/command` was pushed off the start.

## Decision

- A PRD whose **first non-blank line** is `/skill [args]` runs that skill. `buildTaskPrompt` moves
  the command to the very start of the prompt; the relay preamble and the PRD follow as its input.
- `formatPromptWithContext` keeps a leading `/command` first when it adds its own sections.
- The task editor has a **Run with skill** picker. It only edits the PRD's first line, so the PRD
  file stays the single source of truth and uploaded PRDs behave the same as edited ones.
- A `/skill` anywhere else in the PRD stays plain text.

This keeps the skill authors' intent: the agent still can't choose user-only skills by itself; a
command the user wrote in their own PRD is the user's explicit choice, made ahead of time.

## Caveats

- Skills that interview the user (`grill-me`) will wait for answers through the relay's question
  flow, since nobody is watching a task live.
- Verified with the Claude Code CLI; behaviour through `claude-agent-acp` in the sandbox should be
  confirmed on the first real task run.
