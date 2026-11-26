# Phase 4 Spec: Modular CLI Control Plane, Dynamic ACP Capabilities, Token Telemetry & Provider Inspector

- **Parent Spec Issue:** [#22](https://github.com/kp8997/system-relay-agent/issues/22)
- **Sub-Issues:** `#23`, `#24`, `#25`, `#26`

---

## Problem Statement

With Phases 1–3 deployed, developers can launch interactive ACP sessions (`agy acp`), manage Plan vs. Execute approvals, browse diffs/PRs, and curate Document Library notes from iPad/iPhone over Tailscale. However, controlling and observing the underlying agent CLI from the PWA hits five concrete blockers discovered in production:

1. **Hardcoded models & mismatched `configId` break Orchestrator / model switching**:
   - `src/shared/chat.ts` hardcodes only 3 presets in `AGY_MODEL_PRESETS` (`gemini-4-neon`, `gemini-3.1-pro-preview`, `gemini-3-flash-preview`).
   - `src/server/acpRuntime.ts` (`ensureInitialized()`) sends `session/set_model` and `session/set_config_option` with hardcoded `configId: "reasoning_effort"`, while silently swallowing `-32601` / `unsupported` errors.
   - Live server probing against `agy` v1.5.16 showed that `agy acp` expects `configOptions` with `id: "model"` (including Orchestrator variants such as `gemini-pro-orchestrator-neon`) and `id: "thought_level"` (`low | medium | high | xhigh`), NOT `reasoning_effort`.
2. **Chat prompts cannot inspect or reconfigure the CLI**:
   - Trying to switch models (e.g., `neon` → `orchestrator`) or check CLI status via a normal chat prompt fails inside `system-relay-sandbox` with permission errors because ACP `session/prompt` cannot execute interactive TUI slash commands (`/model`, `/config`, `/stats`) and Layer 2 Path Guard (`assertPathWithinScope`) intentionally blocks sandbox reads/writes to `/home/relay-agent/.gemini/settings.json`.
3. **ACP capabilities, commands & token telemetry are discarded**:
   - `acpRuntime.ts` ignores the full `initialize` result (`agentInfo`, `agentCapabilities`, `authMethods`), ignores `session/new` metadata (`configOptions`, `models`, `modes`, `_meta.antigravity.tier`), drops `session/update` notifications (`usage_update`, `available_commands_update`, `config_option_update`, `current_mode_update`, `session_info_update`), and ignores `session/prompt` results (`stopReason`, `usage`).
4. **No server runtime visibility or warm container control**:
   - The PWA has no way to check CLI version, sandbox image status, `relay-proxy` health, non-secret OAuth volume health, subscription tier, mounted `:ro` skills, warm container slots (`WarmAcpSessionPool`), or safely view/adjust allowlisted CLI settings.
5. **Tight coupling to `agy`**:
   - `sandboxLauncher.ts`, `acpRuntime.ts`, `sessionPool.ts`, and `config.ts` embed `agy acp` binary/flags and `~/.gemini` volume paths directly, making it harder to support other LLM CLIs in the future.

---

## Live Server Probe Reference (`agy` v1.5.16)

Captured directly against the deployed `system-relay-sandbox:latest` container on Oracle Cloud (`Antigravity ACP Server` `1.5.16`):

| Protocol / Storage Surface | Exact Observed Shape |
| :--- | :--- |
| **`initialize` result** | `agentInfo: { name: "Antigravity ACP Server", version: "1.5.16" }`, `agentCapabilities` (`loadSession`, `promptCapabilities: { image: true, audio: false, embeddedContext: true }`, `sessionCapabilities: { resume, load, list, close, additionalDirectories }`, `auth: { logout }`, `_meta.antigravity`), `authMethods` (`oauth-personal`, `oauth-business`, `gemini-api-key`, `agent-platform`) |
| **`session/new` `configOptions`** | `id: "model"` (`category: "model"`, `type: "select"`): `gemini-4-neon`, `gemini-4-carbon`, `gemini-4-argon`, `gemini-4-hydrogen`, `gemini-pro-orchestrator-neon`, `gemini-pro-orchestrator`, `gemini-pro-orchestrator-argon`, `gemini-3.8-flash`, `claude-opus-5-5`, `claude-sonnet-5-5`, `gpt-oss-120b-medium`<br>`id: "thought_level"` (`category: "thought_level"`, `type: "select"`): `low`, `medium`, `high`, `xhigh`<br>`id: "mode"` (`category: "mode"`, `type: "select"`): `default`, `accept-edits`, `auto`, `plan` |
| **`session/new` legacy & `_meta`** | `models: { availableModels, currentModelId }` (combined e.g. `gemini-4-neon-high`), `modes: { availableModes, currentModeId }`, `_meta.antigravity.tier: { name: "Google AI Pro", id: "g1-pro-tier", upgradeUri }` |
| **`session/update` notifications** | `usage_update: { used, size }` (e.g. `9469 / 1048576`)<br>`available_commands_update: { availableCommands: [{ name, description }] }` (`/goal`, `/compact`, `/schedule`, `/browser`, `/plan`, `/grill-me`, `/teamwork`, `/learn`, `/boost`, skills)<br>`session_info_update: { title }`<br>`config_option_update`, `current_mode_update` |
| **`session/prompt` result** | `{ stopReason: "end_turn", usage: { inputTokens, outputTokens, cachedReadTokens, cachedWriteTokens, thoughtTokens, totalTokens } }` |
| **`/home/relay-agent/.gemini` volume** | `settings.json` & `google_accounts.json` at `~/.gemini/`; secret credential files `antigravity-oauth-token` (`0600`) under `antigravity-cli/` and `gemini-credentials.json` (`0600`) at root |

---

## Modular Multi-CLI Architecture (`AgentProviderAdapter` + `ProviderRegistry`)

Rather than building Phase 4 solely around `agy`, the host runtime introduces a **pluggable CLI Provider / Adapter** boundary (ACP-first) so future LLM CLIs (Claude Code, Codex CLI, Gemini CLI, OpenCode, etc.) can be added cleanly without rewriting session orchestration, SQLite storage, SSE streaming, or PWA controls.

| Layer / Component | Provider-Agnostic Core (Shared) | Pluggable Adapter (`AgyProviderAdapter` First; Others Future) |
| :--- | :--- | :--- |
| **Provider Registry (`src/server/providers/`)** | `AgentProviderAdapter` contract, `ProviderRegistry`, `GET /api/providers` | `AgyProviderAdapter` (`id: "agy"`, default); future `ClaudeCodeAdapter`, `CodexAdapter`, `GeminiCliAdapter`, `OpenCodeAdapter` |
| **Sandbox Launch (`sandboxLauncher.ts`)** | Hardened `--read-only`, `--cap-drop=ALL`, `--network=system-relay-internal`, `--user 1001:1001`, repo/`:ro` mounts | Adapter supplies binary/command args, auth/config volume mount, skills mount path, and allowed proxy egress host metadata |
| **ACP Runtime & Telemetry (`acpRuntime.ts`)** | Captures `initialize`, `configOptions`, `usage_update`, `available_commands_update`, `session_info_update`, `session/prompt` usage; executes `session/set_config_option` | Adapter parses provider-specific `_meta` (e.g. `_meta.antigravity.tier` → generic `ProviderMeta`) |
| **Warm Pool (`sessionPool.ts`)** | Pool keying by `sessionId + providerId + fingerprint`, LRU eviction, recycle API | `GET /api/providers/:id/status`, `POST /api/providers/:id/pool/recycle` |
| **Host Control & Settings (`providerControl.ts`)** | Route handlers, error normalization, warm-pool invalidation on settings change | Adapter inspects non-secret auth health/version and enforces provider-specific allowlist on `settings.json` |
| **SQLite Volume (`system-relay-data`)** | Migrates v5 → **v6**: `sessions.provider_id`, `sessions.acp_config_json`, `turn_usage` table, expanded `events.type` CHECK | Stores normalized `provider_id` per session and per-turn usage row |
| **PWA (`ChatWorkspace.tsx`, `ProviderInspector.tsx`)** | Dynamic controls rendered from `configOptions`, `/` command picker, Context-Window Meter pill, 4-tab **Inspector** | Zero `agy`-specific UI branches; renders whatever `configOptions` & `providerMeta` active provider returns |

```mermaid
flowchart TD
    PWA["iPad / iPhone PWA (Dynamic configOptions, / Picker, Context Meter, Provider Inspector)"]
    Nginx["Host Nginx (:80/:443 — Untouched)"]

    subgraph Compose["Docker Compose Stack (~/system-relay-agent-deploy)"]
        TS["Container 1: tailscale (:443 -> 127.0.0.1:8787)"]

        subgraph RelayBox["Container 2: relay"]
            RelayCore["Relay API + Layer 2 Path Guard"]
            Registry["NEW Phase 4: ProviderRegistry (default: 'agy', extensible to future CLIs)"]
            AgyAdapter["NEW: AgyProviderAdapter"]
            FutureAdapter["Future Adapters (Claude Code / Codex / Gemini CLI / OpenCode)"]
            Ctrl["NEW Phase 4: ProviderControl (Capabilities, Non-Secret Status, Pool Recycle, Allowlisted Settings)"]
            Pool["WarmAcpSessionPool (providerId-aware)"]
        end

        DB["SQLite Volume (v6: provider_id, acp_config_json, turn_usage)"]
        Proxy["Container 3: relay-proxy (Outbound Allowlist)"]
    end

    DockerSock["Host Docker Daemon (/var/run/docker.sock)"]
    UpstreamAPI["Provider Upstream APIs (Google / Gemini OAuth for agy)"]

    subgraph SandboxBox["Container 4: Isolated Provider Sandbox (NO docker.sock)"]
        CLI["Active Provider Binary (e.g. agy acp --stdio --disable-telemetry)"]
    end

    AuthVol["Provider Auth/Config Volume (e.g. system-relay-gemini-oauth -> /home/relay-agent/.gemini)"]

    PWA -->|"Tailnet HTTPS :443"| TS
    TS -->|"Tailscale-User-Login"| RelayCore
    RelayCore --> Registry
    Registry --> AgyAdapter
    Registry -.->|"Plug-in seam"| FutureAdapter
    RelayCore <--> Ctrl
    Ctrl --> Pool
    RelayCore <--> DB
    Pool -->|"docker run --rm -i (provider launch spec)"| DockerSock
    DockerSock -->|"Trapped on system-relay-internal"| CLI
    CLI -->|"HTTP/HTTPS Proxy"| Proxy
    Proxy --> UpstreamAPI
    CLI <-->|"Provider runtime config & OAuth"| AuthVol
    Ctrl -.->|"Non-secret stat + allowlisted settings.json ONLY"| AuthVol
```

### Extension Contract (`AgentProviderAdapter`)

Future CLI providers implement a single server-side module implementing `AgentProviderAdapter` (`src/server/providers/types.ts`) and register it in `ProviderRegistry`:

```ts
export interface ProviderLaunchSpec {
  command: string[];
  volumeMounts: string[];
  env?: Record<string, string>;
  skillsContainerDir?: string;
}

export interface AgentProviderAdapter {
  readonly id: string;
  readonly displayName: string;
  readonly transport: "acp";
  readonly allowedEgressHosts: readonly string[];

  buildLaunchSpec(ctx: ProviderLaunchContext): ProviderLaunchSpec;
  extractProviderMeta(initResult: unknown, newSessionResult: unknown): ProviderMeta | null;
  getStatusSnapshot(ctx: ProviderStatusContext): Promise<ProviderStatusSnapshot>;
  getAllowlistedSettings?(ctx: ProviderSettingsContext): Promise<Record<string, unknown>>;
  updateAllowlistedSettings?(
    ctx: ProviderSettingsContext,
    patch: Record<string, unknown>
  ): Promise<Record<string, unknown>>;
}
```

Adding a new CLI provider later (e.g. `claude-code`, `codex`, `gemini-cli`) requires only:
1. Packaging its binary/ACP wrapper in a sandbox image (or multi-CLI sandbox image) and registering its outbound API hostnames in `relay-proxy` (`ALLOWED_PROXY_HOSTS`).
2. Implementing an `AgentProviderAdapter` subclass/object defining its launch command, auth volume path, non-secret status probe, and optional allowlisted settings keys.
3. Registering the adapter in `ProviderRegistry` — `GET /api/providers`, dynamic `configOptions`, usage telemetry, warm pool recycling, and Provider Inspector tabs work automatically.

---

## Verified ACP Config Switching & Telemetry Sequence

```mermaid
sequenceDiagram
    participant User as "User (iPad / iPhone)"
    participant PWA as "PWA UI"
    participant Relay as "Relay API + ProviderControl"
    participant Pool as "WarmAcpSessionPool / LiveAcpConnection"
    participant Sandbox as "Sandbox (agy acp --stdio)"

    Note over PWA,Sandbox: 1. Dynamic Capability Discovery
    PWA->>Relay: GET /api/providers/agy/capabilities
    Relay->>Sandbox: initialize + session/new (or read cached warm snapshot)
    Sandbox-->>Relay: agentInfo(1.5.16), configOptions(model, thought_level, mode), availableCommands, _meta.antigravity.tier
    Relay-->>PWA: Normalized capabilities -> renders Orchestrator, Neon, Carbon, xhigh, / commands

    Note over User,Sandbox: 2. Verified Runtime Switch (Fixing neon -> orchestrator)
    User->>PWA: Select Model = "Orchestrator (Neon)"
    PWA->>Relay: PATCH /api/sessions/:id { model: "gemini-pro-orchestrator-neon" }
    Relay->>Pool: setConfigOption(configId: "model", value: "gemini-pro-orchestrator-neon")
    Pool->>Sandbox: session/set_config_option
    Sandbox-->>Pool: updated configOptions (or JSON-RPC error)
    Relay-->>PWA: Persisted session + config_option_update (or visible error if rejected)

    Note over User,Sandbox: 3. Live Token & Context Telemetry
    User->>PWA: Send prompt
    Relay->>Sandbox: session/prompt
    Sandbox-->>Relay: session/update (usage_update: { used: 0, size: 1048576 })
    Sandbox-->>Relay: agent_message_chunk(s) + session/update (usage_update: { used: 9469, size: 1048576 })
    Sandbox-->>Relay: session/prompt result { stopReason: "end_turn", usage: { inputTokens, outputTokens, thoughtTokens, totalTokens } }
    Relay->>Relay: Persist turn_usage row in SQLite v6
    Relay-->>PWA: Stream SSE usage_update + turn_done -> updates Header Context Meter & Turn Breakdown
```

---

## SQLite v6 Schema & API Contracts

### SQLite Migration (v5 → v6 in `src/server/db.ts`)
- **`sessions` additions**:
  - `provider_id TEXT NOT NULL DEFAULT 'agy'`
  - `acp_config_json TEXT NOT NULL DEFAULT '{}'` (stores latest confirmed `{ [configId]: value }`, e.g. `model`, `thought_level`, `mode`)
- **New `turn_usage` table** (`ON DELETE CASCADE` to `sessions(id)`):
  - `id TEXT PRIMARY KEY`
  - `session_id TEXT NOT NULL`
  - `provider_id TEXT NOT NULL`
  - `model_id TEXT`
  - `input_tokens INTEGER NOT NULL DEFAULT 0`
  - `output_tokens INTEGER NOT NULL DEFAULT 0`
  - `cached_read_tokens INTEGER NOT NULL DEFAULT 0`
  - `cached_write_tokens INTEGER NOT NULL DEFAULT 0`
  - `thought_tokens INTEGER NOT NULL DEFAULT 0`
  - `total_tokens INTEGER NOT NULL DEFAULT 0`
  - `context_used INTEGER`
  - `context_size INTEGER`
  - `stop_reason TEXT`
  - `duration_ms INTEGER NOT NULL DEFAULT 0`
  - `created_at TEXT NOT NULL`
- **`events.type` CHECK expansion**:
  - Preserve existing Phase 1–3 types and add `usage_update`, `config_option_update`, `available_commands_update`, `session_info_update`.
- All existing v5 tables (`sessions`, `messages`, `events`, `approvals`, `session_approved_tools`, `questions`, `documents`, `documents_fts`) and rows must migrate without data loss and pass `PRAGMA foreign_key_check`.

### New & Updated REST / SSE Endpoints
- `GET /api/providers` — lists registered adapters (`id`, `displayName`, `transport`, `isDefault`).
- `GET /api/providers/:id/capabilities` — returns `{ providerId, agentInfo, agentCapabilities, authMethods, configOptions, modes, availableCommands, providerMeta, fetchedAt }` (cached; `?refresh=1` forces re-probe).
- `GET /api/providers/:id/status` — returns CLI version, sandbox image metadata, `relay-proxy` health, non-secret auth status (`hasOAuthToken`, `tokenMtime`, `accountEmail` — zero secrets), subscription tier, mounted `:ro` skills, and `WarmAcpSessionPool` slots.
- `POST /api/providers/:id/pool/recycle` — recycles `{ sessionId }` or `{ all: true }` warm containers cleanly.
- `GET /api/providers/:id/settings` & `PATCH /api/providers/:id/settings` — read/write strictly allowlisted non-secret keys in `~/.gemini/settings.json`; triggers warm idle container recycle after `PATCH`.
- `POST /api/sessions` & `PATCH /api/sessions/:id` — accept `providerId` (on create) and dynamic `configValues` alongside `model`/`effort`/`mode`, applying verified `session/set_config_option` calls on live containers.
- `GET /api/sessions/:id/usage` — returns `{ sessionId, latestContext: { used, size, percent } | null, totals, turns }`.

---

## Mobile & Desktop UI Wireframes

### iPad Landscape (Dynamic Header Controls, Context Meter, `/` Picker & Provider Inspector Drawer)

```text
+----------------------------------------------------------------------------------------------------------+
| [≡] System Relay   Target: [system-relay-agent ▾]  CLI: [agy 1.5.16 · Google AI Pro]  ● 9.5k/1.0M (1%)   |
|                    Model: [Orchestrator (Neon) ▾]  Thought: [High ▾]  Mode: [Plan ▾]   [⚙ Inspector]    |
+-------------------------+-----------------------------------------------+--------------------------------+
| LEFT RAIL               | CENTER WORKSPACE                              | RIGHT INSPECTOR DRAWER         |
|                         |                                               | [Overview][Pool][Usage][Settings]
| ▸ Repos / Docs          | YOU:                                          |--------------------------------|
| ▸ Sessions              | Refactor pool keying for multi-CLI support.   | PROVIDER: agy (1.5.16)         |
|   ● auth-control-plan   |                                               | Tier: Google AI Pro            |
|                         | ASSISTANT:                                    | Auth: ✓ OAuth token present    |
|                         | Updated WarmAcpSessionPool...                 |       (user@gmail.com)         |
|                         | ▸ 9,469 tok · 1,240ms · end_turn              | Proxy: ● relay-proxy healthy   |
|                         |                                               | Skills (:ro): 13 loaded        |
|                         | +-------------------------------------------+ |--------------------------------|
|                         | | /compact   Summarize history to free ctx  | | WARM POOL (1 / 4 active)       |
|                         | | /plan      Plan before executing           | | • sess_8f2a (agy · orchestrator)
|                         | | /goal      Run until goal is finished     | |   idle 42s    [Recycle]        |
|                         | +-------------------------------------------+ | [Recycle All]  [Refresh Probe] |
|                         | [/comp______________________________] [Send]  |                                |
+-------------------------+-----------------------------------------------+--------------------------------+
```

### iPhone Portrait (Compact Top Pill + Context Meter + Inspector Bottom Sheet)

```text
+------------------------------------------+
| System Relay   [agy · Orchestrator ▾]    |
| [Plan ▾] [High ▾]  9.5k/1.0M [Compact]   |
+------------------------------------------+
| YOU: Check status and switch model.      |
| ASSISTANT: Switched to Orchestrator...   |
| ▸ 9,469 tok (in 9.4k · thk 20 · out 22)  |
|------------------------------------------|
| [/] [Ask about repo...          ] [Send] |
| [📚 Docs]  [± Diffs]  [⚙ Provider]       |
+------------------------------------------+
                    |
                    v
      +-----------------------------+
      | Provider Inspector Sheet    |
      | [Overview][Pool][Usage][Cfg]|
      | • CLI: agy 1.5.16 (Pro)     |
      | • Auth: ✓ user@gmail.com    |
      | • Warm containers: 1 / 4    |
      |   [Recycle All]             |
      +-----------------------------+
```

---

## Security Invariants

1. **Zero raw secret or token leakage**: Never read, log, store in SQLite, or transmit to the PWA any raw contents of `antigravity-oauth-token`, `gemini-credentials.json`, or `GITHUB_PAT`. Auth status checks read file stats (`exists`, `mtime`, `size`) and non-secret metadata (`google_accounts.json`) only.
2. **Strict `settings.json` allowlist**: Only explicitly allowlisted non-secret keys (e.g., `agentMode`, `toolPermission`, `enableTerminalSandbox`, `modelProvider`) can be viewed or updated. Reject unknown keys, shell-executing hooks (`statusLine`), unvetted `mcpServers`, and credential fields with `400`.
3. **Layer 2 Path Guard & Sandbox isolation remain intact**: Chat turns never gain read/write access to `/home/relay-agent/.gemini/settings.json` or `docker.sock`; all CLI inspection and reconfiguration flows strictly through the authenticated Relay host API and ACP protocol.

---

## Testing Decisions

1. **Seam 1 (Provider Adapter & Runtime Harness)**: Test `ProviderRegistry`, `AgyProviderAdapter`, and a second stub `AgentProviderAdapter` end-to-end against an upgraded `scripts/fake-acp-agent.mjs` matching the exact `agy` v1.5.16 JSON-RPC payloads (`initialize`, `session/new` `configOptions`, `available_commands_update`, `usage_update`, `config_option_update`, `session_info_update`, `session/prompt` `usage`).
2. **Seam 2 (Real SQLite v5 → v6 + Temp Auth/Settings Volume Fixtures)**: Verify v5 → v6 SQLite migration preserves all existing data and passes `PRAGMA foreign_key_check`; test non-secret auth stats and strict allowlisted `settings.json` edits against temporary directories containing dummy token files while asserting raw token strings never appear in HTTP responses.
3. **Seam 3 (PWA React Integration Seam)**: Extend `src/web/__tests__/App.test.tsx` (`jsdom` + Testing Library + real Hono Relay app) to verify dynamic `configOptions` selectors (including Orchestrator + non-`agy` mock configs), switch error display, live header Context-Window Meter + `/compact` quick trigger, `/` command picker, and the 4-tab Provider Inspector.

---

## Ticket Breakdown & Blocking Dependencies

| Ticket | Issue | Scope Summary | Blocked By |
| :--- | :--- | :--- | :--- |
| **Phase 4.1** | [#23](https://github.com/kp8997/system-relay-agent/issues/23) | Modular `AgentProviderAdapter`, `ProviderRegistry`, `GET /api/providers` & SQLite v6 Schema | None |
| **Phase 4.2** | [#24](https://github.com/kp8997/system-relay-agent/issues/24) | Dynamic ACP Capability Discovery, Verified `configOptions` Switching & `/` Slash Command Picker | `#23` |
| **Phase 4.3** | [#25](https://github.com/kp8997/system-relay-agent/issues/25) | Live Token Usage (`usage_update`, `session/prompt`), Context-Window Meter & Per-Turn Telemetry | `#23` |
| **Phase 4.4** | [#26](https://github.com/kp8997/system-relay-agent/issues/26) | Provider Status (`GET /api/providers/:id/status`), Warm Pool Control & Allowlisted Settings Inspector | `#23`, `#24`, `#25` |

## Out of Scope

- Full non-`agy` container images and runtime adapters (Claude Code CLI, Codex CLI, Gemini CLI, OpenCode) — Phase 4 builds and verifies the `AgentProviderAdapter` seam + dynamic UI with `AgyProviderAdapter` + test stubs; concrete additional CLI containers follow cleanly in a future phase.
- Installable PWA offline Service Worker precaching (`vite-plugin-pwa`) and Apple Web Push (`web-push` VAPID lock-screen alerts) — tracked separately from the CLI Control Plane.
