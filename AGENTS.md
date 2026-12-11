# System Relay Agent — Agent Instructions

## Plans & architecture decisions

Store all plans, architecture specs, and decision records under `ai_plan/` as the single source of truth using zero-padded sequential filenames: `ai_plan/<NN>_<name>.md` (for example, `ai_plan/01_system_relay_agent_architecture.md`).

## Architecture guide

`docs/architecture/<NN>_<name>.md` describes the system as it is now and is shown in the app's Guide tab. Plans in `ai_plan/` record how it got there and are not updated afterwards. When a change adds, removes or reshapes a container, network, mount, table, route group, agent provider or security boundary, update the matching page and its Mermaid diagrams in the same PR. When you add a plan, also add it to `docs/architecture/decisions.json` (date added, area, short title) so it appears on the Guide's decision timeline. `src/web/__tests__/GuideDocs.test.ts` fails if a diagram doesn't parse, a page links to a doc that doesn't exist, or a plan is missing from `decisions.json`.

## Agent skills

### Worktree & fix-to-deploy workflow

When asked to fix or change code in a shared checkout, always `git fetch origin master` first and create an isolated worktree under `.worktrees/<name>` from `origin/master` (never switch branches, stash, reset, or run `gh pr merge --delete-branch` in the repository root). For fix → PR → merge → deploy requests, follow `_agents/skills/fix-pr-deploy/SKILL.md`.

### Issue tracker

GitHub Issues via the `gh` CLI (`kp8997/system-relay-agent`). See `docs/agents/issue-tracker.md`.

### Triage labels

Default five canonical triage labels (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context layout (`GLOSSARY.md` + `docs/adr/` at repo root). See `docs/agents/domain.md`.
