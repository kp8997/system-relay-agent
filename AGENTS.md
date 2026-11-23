# System Relay Agent — Agent Instructions

## Plans & architecture decisions

Store all plans, architecture specs, and decision records under `ai_plan/` as the single source of truth using zero-padded sequential filenames: `ai_plan/<NN>_<name>.md` (for example, `ai_plan/01_system_relay_agent_architecture.md`).

## Agent skills

### Issue tracker

GitHub Issues via the `gh` CLI (`kp8997/system-relay-agent`). See `docs/agents/issue-tracker.md`.

### Triage labels

Default five canonical triage labels (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context layout (`GLOSSARY.md` + `docs/adr/` at repo root). See `docs/agents/domain.md`.
