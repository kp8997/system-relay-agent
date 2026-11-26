# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Solo developer/owner operating remote coding agents on a private self-hosted Docker server (Oracle Cloud Ubuntu or any portable Docker host), primarily from iPhone (portrait) and iPad (landscape / Split View), with desktop browser fallback. Strictly a private personal tool accessed over Tailscale—not a public or multi-tenant product.

## Product Purpose

Provide a mobile-first, installable PWA control surface and code-review interface for directing persistent, server-side ACP coding agents without squeezing a desktop IDE or fragile SSH terminal onto a touch screen. Success means safely reviewing plans, answering agent questions, approving file/command/note actions, inspecting diffs, and shipping commits or PRs from iPhone or iPad—even across iOS tab suspensions and Wi-Fi/5G network handoffs.

## Positioning

Unlike generic chat wrappers or mobile SSH terminals, System Relay Agent combines:
- **Zero-public-port Tailscale isolation**: Exposed exclusively via a private Tailscale Sidecar HTTPS endpoint with zero-password `Tailscale-User-Login` identity auth, leaving host Nginx untouched.
- **Three-zone workspace confinement**: Container-enforced mount boundaries (`repos/` read-write, `context/` read-only, `uploaded_documents/originals/` immutable read-only, `uploaded_documents/notes/` host-brokered Git-tracked Markdown), Layer 2 canonical absolute-path scoping, and an egress-allowlisted `relay-proxy`.
- **Resilient mobile streaming**: Append-only SQLite monotonic event log paired with client `IndexedDB` `lastEventId` cursor persistence and SSE replay so live runs survive iOS background kills and network switches without gaps or duplicates.
- **Modular multi-CLI control plane**: Pluggable `AgentProviderAdapter` + `ProviderRegistry` architecture that dynamically discovers capabilities, models, reasoning effort, slash commands, and token telemetry from ACP providers (`agy acp` first, extensible to future CLIs).
- **Host-brokered GitHub actions**: Approval-gated commits, pushes, and PR operations keep the Fine-Grained GitHub PAT strictly outside the ephemeral agent sandbox.

## Operating Context

- **Devices & posture**: Primary daily use on iPhone portrait (one-handed thumb ergonomics for rapid approvals, diffs, and Plan/Execute switches) and iPad landscape / Split View (multi-pane review and session management), with desktop browser fallback.
- **Runtime environment**: Standalone iOS Safari PWA and browser over private Tailscale HTTPS (`https://relay-agent.<tailnet>.ts.net`), where iOS aggressively suspends backgrounded tabs and mobile networks switch between Wi-Fi and 5G.
- **Core workflows**:
  - Creating or resuming repo-scoped or read-only sessions and attaching workspace folders/files or documents.
  - Switching between read-only **Plan Mode** and **Execute Mode**, with one-tap plan approval.
  - Monitoring streaming responses, collapsible thoughts, tool-call pills, and context-window/token telemetry (including `/compact` when context grows).
  - Resolving inline **Permission Cards** (Tier 1 / Tier 2) and multiple-choice **Question Cards**.
  - Inspecting Git status, branches, and diffs in **Git Inspector**, reverting individual files, and executing approval-gated Commit / Push / PR actions.
  - Uploading and FTS5-searching PRDs/references (`originals/`) and curating Git-tracked living Markdown notes (`notes/`) in **Document Library**.
  - Checking provider runtime health, warm container pool slots, mounted read-only skills, and allowlisted CLI settings in **Provider Inspector**.
- **Two-copy self-hosting boundary**: The live deployed stack (`~/system-relay-agent-deploy`) stays strictly separated from the agent-editable repository at `/srv/agent-workspace/repos/system-relay-agent`.

## Capabilities and Constraints

- **Confirmed capabilities**: Tailscale identity auth; ephemeral hardened Docker sandboxes (`system-relay-sandbox`, `--read-only`, `--cap-drop=ALL`, non-root `1001:1001`, no `docker.sock`); ACP streaming with Plan/Execute mode, Tier 0/1/2 approvals, and structured question cards; SQLite v6 + FTS5 persistence (sessions, monotonic event log, approvals, questions, documents, `turn_usage`); dynamic provider capabilities, context-window meter, slash command picker, and Provider Inspector; Git Inspector + Diff Viewer + GitHub Action Broker; Document Library (`originals/` immutable, `notes/` Git-tracked Markdown).
- **Durable constraints**:
  - **Provider-agnostic UX**: Avoid hardcoding `agy`/Antigravity-only labels, model lists, or UI branches; render controls from provider-reported capabilities and `configOptions` so future CLIs (Claude Code, Codex, Gemini CLI, OpenCode, etc.) fit naturally.
  - **Security invariants**: Never weaken container/path isolation, never expose GitHub PATs or OAuth credentials to the sandbox or client, and never add public host ports.
  - **iPhone portrait ergonomics**: Preserve one-handed thumb reach and large tap targets for high-frequency actions (approvals, diffs, mode switching, composer controls).
- **Domain terminology**: `Session`, `Plan Mode` / `Execute Mode`, `Permission Card` (Tier 0/1/2), `Question Card`, `Git Inspector`, `Document Library` (`originals` / `notes`), `Provider Inspector`, `Warm Pool`.
- **Open / undecided product facts**:
  - Rollout order of future CLI providers beyond `agy` (e.g., Claude Code, Codex, Gemini CLI, OpenCode) is undecided.
  - iOS 16.4+ Web Push (APNs) notifications and the PWA self-update refresh banner are specified in architecture (`ai_plan/01_system_relay_agent_architecture.md`) and not yet fully implemented in the UI.

## Brand Commitments

- **Name**: `System Relay Agent` (short name: `Relay Agent`, matching `public/manifest.webmanifest`).
- **Voice**: Technical, direct, control-surface copy—concise operational status, exact file paths/commands/token counts, no marketing fluff or playful persona.
- **Identity scope**: Personal mission-control surface; keep the product identity distinct from any single underlying agent CLI.

## Evidence on Hand

- Product architecture and phase specifications in `ai_plan/01_system_relay_agent_architecture.md` through `ai_plan/06_modular_cli_control_plane_and_telemetry_spec.md` and `README.md`.
- Existing React + Vite + Tailwind CSS v4 PWA implementation under `src/web/` (`App.tsx`, `ChatWorkspace.tsx`, `DiffViewer.tsx`, `DocumentLibrary.tsx`, `GitHubActionSheet.tsx`, `InteractiveCards.tsx`, `MarkdownContent.tsx`, `ProviderInspector.tsx`, `ResourcePicker.tsx`) and `public/manifest.webmanifest`.
- **Absences (do not fabricate)**: No external customers, testimonials, case studies, press, pricing, public landing copy, or custom logo/icon image assets beyond `public/manifest.webmanifest`.

## Product Principles

1. **Mobile-first mission control over desktop shrinkage**: Prioritize rapid scanning, one-handed iPhone portrait ergonomics, and low-friction taps (approvals, diffs, mode switches) over dense IDE chrome.
2. **Unmistakable scope and risk at every boundary**: Make active repository, read-only attachments, Plan vs. Execute mode, and exact file/command/diff previews clear before any write or external action executes.
3. **Resilient across mobile interruptions**: Assume iOS will suspend tabs and networks will switch; keep state, pending prompts, and streaming progress recoverable without lost context or duplicate actions.
4. **Provider-agnostic by design**: Treat `agy` as the first adapter rather than the product identity; drive models, reasoning effort, slash commands, telemetry, and runtime inspection from provider capabilities.
5. **Direct, verifiable operational telemetry**: Surface real runtime health, context/token budgets, and tool execution concisely without decorative noise or fabricated metrics.

## Accessibility & Inclusion

- **Contrast**: Meet WCAG AA contrast across interactive controls, status badges, diff lines, and code/markdown views.
- **Keyboard & assistive tech**: Maintain full keyboard operability and screen-reader parity (accessible names, semantic roles for dialogs/sheets/listboxes, and polite live regions for streaming/status updates).
- **Touch & motion**: Provide large, thumb-friendly tap targets on iPhone portrait for frequent actions and respect `prefers-reduced-motion`.
