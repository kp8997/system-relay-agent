// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AgentSettingsResponse,
  ProviderCapabilitiesResponse,
  ProviderSettingsResponse,
  ProviderStatusResponse,
  SessionRecord
} from "../../shared/chat.js";
import { ChatWorkspace } from "../ChatWorkspace.js";
import { resetCursorStoreForTests } from "../cursorStore.js";
import { FALLBACK_AGY_AVAILABLE_MODELS } from "../orchestratorModels.js";
import { ProviderInspector } from "../ProviderInspector.js";

vi.mock("../CodeMirrorViewer.js", () => import("./codeMirrorTextareaMock.js"));

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" }
  });
}

afterEach(() => {
  cleanup();
  resetCursorStoreForTests();
  window.localStorage?.clear();
  vi.restoreAllMocks();
});

const AGY_SCHEMA: ProviderSettingsResponse["schema"] = [
  {
    key: "orchestrator",
    label: "Orchestrator Models",
    description: "Planner and executor models for Orchestrator mode.",
    type: "orchestrator"
  },
  {
    key: "agentMode",
    label: "Default Agent Mode",
    description: "Default mode for new agy sessions.",
    type: "select",
    defaultValue: "auto",
    options: [
      { value: "auto", label: "Auto (Default)" },
      { value: "accept-edits", label: "Accept Edits" },
      { value: "plan", label: "Plan" }
    ]
  },
  {
    key: "toolPermission",
    label: "Tool Permission",
    description: "Approval policy for commands.",
    type: "select",
    defaultValue: "request-review",
    options: [
      { value: "request-review", label: "Request review (Default)" },
      { value: "proceed-in-sandbox", label: "Proceed in sandbox" },
      { value: "always-proceed", label: "Always proceed (Turbo)" },
      { value: "strict", label: "Strict" }
    ]
  },
  {
    key: "showThinking",
    label: "Show Thinking Summary",
    description: "Show model reasoning summaries.",
    type: "boolean",
    defaultValue: true
  }
];

const CLAUDE_SCHEMA: ProviderSettingsResponse["schema"] = [
  {
    key: "thinkingMode",
    label: "Thinking Mode",
    description: "Controls Claude adaptive thinking or fixed budgets.",
    type: "select",
    defaultValue: "adaptive",
    options: [
      { value: "adaptive", label: "Adaptive (Default)" },
      { value: "disabled", label: "Disabled" },
      { value: "16000", label: "16k token budget" },
      { value: "32000", label: "32k token budget" }
    ]
  },
  {
    key: "autoCompact",
    label: "Auto-Compaction",
    description: "Automatically compact long contexts.",
    type: "boolean",
    defaultValue: true
  }
];

const AGY_CAPS: ProviderCapabilitiesResponse = {
  providerId: "agy",
  agentInfo: null,
  agentCapabilities: {},
  authMethods: [],
  configOptions: [
    {
      id: "model",
      category: "model",
      name: "Model",
      type: "select",
      currentValue: "gemini-4-neon",
      options: [
        { value: "gemini-4-neon", name: "Gemini 4 Neon" },
        { value: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
        { value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" }
      ]
    },
    {
      id: "thought_level",
      category: "thought_level",
      name: "Reasoning effort",
      type: "select",
      currentValue: "high",
      options: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
        { value: "xhigh", name: "Extra High" }
      ]
    }
  ],
  availableModels: [...FALLBACK_AGY_AVAILABLE_MODELS],
  modes: [{ id: "execute", name: "Execute" }],
  currentModeId: "execute",
  availableCommands: [],
  supportsImagePrompt: true,
  providerMeta: null,
  fetchedAt: "2026-12-11T00:00:00.000Z",
  cached: false
};

describe("ProviderInspectorSettings & Orchestrator composer integration", () => {
  it("renders concrete defaults without '(Unset / CLI Default)', audits all 5 tabs, saves Orchestrator settings, and supports Claude & Agent defaults", async () => {
    const user = userEvent.setup();
    let agySettings: ProviderSettingsResponse["settings"] = {};
    let claudeSettings: ProviderSettingsResponse["settings"] = {};
    let agentSettings: AgentSettingsResponse = {
      defaultProviderId: "agy",
      defaultModels: {},
      defaultEfforts: {},
      defaultAutonomy: "ask"
    };

    const agyStatus: ProviderStatusResponse = {
      providerId: "agy",
      displayName: "Antigravity CLI",
      cliVersion: "1.5.28",
      supportsSettings: true,
      checkedAt: "2026-12-11T00:00:00.000Z",
      auth: {
        configured: true,
        activeAccount: "owner@example.com",
        tier: { id: "g1-pro-tier", name: "Google AI Pro" },
        credentialFiles: [],
        configDirConfigured: true
      },
      proxy: { proxyUrl: "http://relay-proxy:3128", healthy: true, latencyMs: 5, error: null },
      image: {
        image: "system-relay-sandbox:latest",
        available: true,
        imageId: null,
        createdAt: null,
        error: null
      },
      skillsCount: 1,
      warmPool: {
        activeCount: 1,
        maxWarmSessions: 4,
        warmIdleMs: 600_000,
        entries: [
          {
            sessionId: "sess-warm",
            sessionTitle: "Warm Test",
            providerId: "agy",
            busy: false,
            turnCount: 3,
            lastUsedSeq: 4,
            idleMs: 120_000,
            createdAt: "2026-12-11T00:00:00.000Z",
            lastUsedAt: "2026-12-11T00:00:00.000Z"
          }
        ]
      },
      capabilitiesCachedAt: "2026-12-11T00:00:00.000Z"
    };

    const claudeStatus: ProviderStatusResponse = {
      ...agyStatus,
      providerId: "claude",
      displayName: "Claude Code",
      cliVersion: "2.1.76",
      warmPool: { activeCount: 0, maxWarmSessions: 4, warmIdleMs: 600_000, entries: [] }
    };

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";

      if (url === "/api/providers/agy/status") {
        return jsonResponse(agyStatus);
      }
      if (url === "/api/providers/claude/status") {
        return jsonResponse(claudeStatus);
      }
      if (url.startsWith("/api/providers/agy/quota")) {
        return jsonResponse({ status: "available", groups: [], source: "cli", cached: false });
      }
      if (url.startsWith("/api/providers/claude/quota")) {
        return jsonResponse({ status: "available", groups: [], source: "cli", cached: false });
      }
      if (url === "/api/providers/agy/capabilities") {
        return jsonResponse(AGY_CAPS);
      }
      if (url === "/api/providers/claude/capabilities") {
        return jsonResponse({
          providerId: "claude",
          agentInfo: null,
          agentCapabilities: {},
          authMethods: [],
          configOptions: [
            {
              id: "model",
              category: "model",
              name: "Model",
              type: "select",
              currentValue: "claude-opus-4-6",
              options: [
                { value: "claude-opus-4-6", name: "Claude Opus 4.6" },
                { value: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" }
              ]
            },
            {
              id: "thought_level",
              category: "thought_level",
              name: "Effort",
              type: "select",
              currentValue: "medium",
              options: [
                { value: "low", name: "Low" },
                { value: "medium", name: "Medium" },
                { value: "high", name: "High" }
              ]
            }
          ],
          modes: [],
          currentModeId: null,
          availableCommands: [],
          supportsImagePrompt: true,
          providerMeta: null,
          fetchedAt: "2026-12-11T00:00:00.000Z",
          cached: false
        });
      }
      if (url === "/api/providers/agy/settings" && method === "GET") {
        return jsonResponse({
          providerId: "agy",
          supportsSettings: true,
          settingsPath: "antigravity-cli/settings.json",
          allowedKeys: ["orchestrator", "agentMode", "toolPermission", "showThinking"],
          schema: AGY_SCHEMA,
          settings: agySettings
        });
      }
      if (url === "/api/providers/agy/settings" && method === "PATCH") {
        const body = JSON.parse(String(init?.body)) as { settings: Record<string, unknown> };
        const next: Record<string, unknown> = { ...agySettings };
        for (const [k, v] of Object.entries(body.settings)) {
          if (v === null) {
            delete next[k];
          } else {
            next[k] = v;
          }
        }
        agySettings = next as ProviderSettingsResponse["settings"];
        return jsonResponse({
          providerId: "agy",
          supportsSettings: true,
          settingsPath: "antigravity-cli/settings.json",
          allowedKeys: ["orchestrator", "agentMode", "toolPermission", "showThinking"],
          schema: AGY_SCHEMA,
          settings: agySettings,
          recycledCount: 0
        });
      }
      if (url === "/api/providers/claude/settings" && method === "GET") {
        return jsonResponse({
          providerId: "claude",
          supportsSettings: true,
          settingsPath: "Relay database (applied via Claude sandbox environment)",
          allowedKeys: ["thinkingMode", "autoCompact"],
          schema: CLAUDE_SCHEMA,
          settings: claudeSettings
        });
      }
      if (url === "/api/providers/claude/settings" && method === "PATCH") {
        const body = JSON.parse(String(init?.body)) as { settings: Record<string, unknown> };
        claudeSettings = {
          ...claudeSettings,
          ...(body.settings as ProviderSettingsResponse["settings"])
        };
        return jsonResponse({
          providerId: "claude",
          supportsSettings: true,
          settingsPath: "Relay database (applied via Claude sandbox environment)",
          allowedKeys: ["thinkingMode", "autoCompact"],
          schema: CLAUDE_SCHEMA,
          settings: claudeSettings
        });
      }
      if (url === "/api/settings/agents" && method === "GET") {
        return jsonResponse(agentSettings);
      }
      if (url === "/api/settings/agents" && method === "PUT") {
        agentSettings = JSON.parse(String(init?.body)) as AgentSettingsResponse;
        return jsonResponse(agentSettings);
      }
      return jsonResponse({ error: "not_found", message: url }, 404);
    });

    render(
      <ProviderInspector
        open
        providers={[
          {
            id: "agy",
            displayName: "Antigravity CLI",
            isDefault: true,
            transport: "acp",
            supportsSettings: true,
            supportsSlashCommands: true
          },
          {
            id: "claude",
            displayName: "Claude Code",
            isDefault: false,
            transport: "acp",
            supportsSettings: true,
            supportsSlashCommands: true
          }
        ]}
        initialProviderId="agy"
        initialTab="settings"
        hideSkillsTab
        capabilitiesByProvider={{ agy: AGY_CAPS }}
        activeSessionId="sess-warm"
        activeSessionTitle="Warm Test"
        activeModelId="gemini-pro-orchestrator-neon"
        contextUsage={{ used: 42_000, size: 1_048_576, percent: 4 }}
        turnUsages={[
          {
            id: "tu-1",
            sessionId: "sess-warm",
            messageId: "m1",
            providerId: "agy",
            modelId: "gemini-pro-orchestrator-neon",
            createdAt: "2026-12-11T00:00:00.000Z",
            totalTokens: 1500,
            inputTokens: 1000,
            outputTokens: 400,
            cachedReadTokens: 200,
            cachedWriteTokens: 0,
            thoughtTokens: 100,
            contextUsed: 42_000,
            contextSize: 1_048_576,
            durationMs: 1200,
            stopReason: "end_turn"
          }
        ]}
        onClose={vi.fn()}
      />
    );

    const dialog = await screen.findByRole("dialog", { name: "Provider Inspector" });

    // Settings tab for agy shows concrete defaults and NO "(Unset / CLI Default)"
    const modeSelect = await within(dialog).findByLabelText("Default Agent Mode");
    expect(modeSelect).toHaveValue("auto");
    expect(within(dialog).queryByText(/\(Unset \/ CLI Default\)/i)).not.toBeInTheDocument();

    // Orchestrator Settings card is rendered with Planner & Executor defaults
    const plannerModel = within(dialog).getByLabelText("Orchestrator Planner Model");
    const plannerEffort = within(dialog).getByLabelText("Orchestrator Planner Effort");
    const executorModel = within(dialog).getByLabelText("Orchestrator Executor Model");
    const executorEffort = within(dialog).getByLabelText("Orchestrator Executor Effort");
    expect(plannerModel).toHaveValue("gemini-4-neon");
    expect(plannerEffort).toHaveValue("high");
    expect(executorModel).toHaveValue("gemini-4-hydrogen");
    expect(executorEffort).toHaveValue("medium");

    // Customize planner effort to Extra High and save
    await user.selectOptions(plannerEffort, "xhigh");
    await user.selectOptions(modeSelect, "plan");
    await user.click(within(dialog).getByRole("button", { name: /^save settings$/i }));
    await within(dialog).findByText(/Settings saved/i);
    expect(agySettings.agentMode).toBe("plan");
    expect(agySettings.orchestrator).toEqual({
      planner: "gemini-4-neon-xhigh"
    });

    // Overview tab shows Orchestrator pairing summary
    await user.click(within(dialog).getByRole("tab", { name: "Overview" }));
    expect(await within(dialog).findByText(/Neon XHigh/)).toBeInTheDocument();

    // Warm Pool tab formats Warm Idle TTL nicely ("10m")
    await user.click(within(dialog).getByRole("tab", { name: "Warm Pool" }));
    expect(await within(dialog).findByText(/Idle TTL:\s*10m/)).toBeInTheDocument();
    expect(within(dialog).getByText("idle")).toBeInTheDocument();

    // Usage tab displays Active model badge and Cached metric
    await user.click(within(dialog).getByRole("tab", { name: "Usage" }));
    expect(
      await within(dialog).findByText("gemini-pro-orchestrator-neon")
    ).toBeInTheDocument();
    expect(within(dialog).getByText(/Cached:\s*200/)).toBeInTheDocument();

    // Switch provider to Claude Code and verify Claude runtime settings
    await user.selectOptions(within(dialog).getByLabelText("Inspector provider"), "claude");
    await user.click(within(dialog).getByRole("tab", { name: "Settings" }));
    const thinkingSelect = await within(dialog).findByLabelText("Thinking Mode");
    expect(thinkingSelect).toHaveValue("adaptive");
    await user.selectOptions(thinkingSelect, "16000");
    await user.click(within(dialog).getByRole("button", { name: /^save settings$/i }));
    await within(dialog).findByText(/Settings saved/i);
    expect(claudeSettings.thinkingMode).toBe("16000");

    // Agents tab supports default model, default effort, and default autonomy
    await user.click(within(dialog).getByRole("tab", { name: "Agents" }));
    const defaultAutonomySelect = await within(dialog).findByLabelText("Default session autonomy");
    expect(defaultAutonomySelect).toHaveValue("ask");
    await user.selectOptions(defaultAutonomySelect, "auto");
    await user.selectOptions(within(dialog).getByLabelText("Default effort for Claude Code"), "high");
    await user.click(within(dialog).getByRole("button", { name: /save defaults/i }));
    await within(dialog).findByText(/Saved\. New sessions use these defaults\./);
    expect(agentSettings).toMatchObject({
      defaultAutonomy: "auto",
      defaultEfforts: { claude: "high" }
    });
  });

  it("replaces broken composer Reasoning effort select with Orchestrator popover when an Orchestrator model is chosen", async () => {
    const user = userEvent.setup();

    let session: SessionRecord = {
      id: "sess-orch-1",
      title: "Orchestrator Chat",
      repoName: "demo",
      providerId: "agy",
      mode: "execute",
      autonomy: "ask",
      model: "gemini-4-neon",
      effort: "high",
      acpConfig: {},
      attachedResources: [],
      createdAt: "2026-12-11T00:00:00.000Z",
      updatedAt: "2026-12-11T00:00:00.000Z"
    };
    let orchestratorSaved: Record<string, unknown> = {};
    const patchPayloads: Array<Record<string, unknown>> = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";

      if (url === "/api/repos") {
        return jsonResponse({ repos: [{ name: "demo", branch: "main", dirty: false }] });
      }
      if (url === "/api/providers") {
        return jsonResponse({
          defaultProviderId: "agy",
          providers: [
            {
              id: "agy",
              displayName: "Antigravity CLI",
              isDefault: true,
              transport: "acp",
              supportsSettings: true,
              supportsSlashCommands: true
            }
          ]
        });
      }
      if (url === "/api/sessions") {
        return jsonResponse({ sessions: [session] });
      }
      if (url === `/api/sessions/${session.id}` && method === "GET") {
        return jsonResponse({
          session,
          messages: [],
          events: [],
          turnUsages: [],
          contextUsage: null,
          queuedMessages: [],
          activeTurnId: null
        });
      }
      if (url === `/api/sessions/${session.id}` && method === "PATCH") {
        const patch = JSON.parse(String(init?.body)) as Record<string, unknown>;
        patchPayloads.push(patch);
        session = {
          ...session,
          ...(patch as Partial<SessionRecord>)
        };
        return jsonResponse({ session });
      }
      if (url.startsWith("/api/skills")) {
        return jsonResponse({ skills: [] });
      }
      if (url.startsWith("/api/notifications")) {
        return jsonResponse({ notifications: [], unreadCount: 0 });
      }
      if (url === "/api/providers/agy/capabilities") {
        return jsonResponse(AGY_CAPS);
      }
      if (url === "/api/providers/agy/settings" && method === "GET") {
        return jsonResponse({
          providerId: "agy",
          supportsSettings: true,
          settingsPath: "antigravity-cli/settings.json",
          allowedKeys: ["orchestrator"],
          schema: AGY_SCHEMA,
          settings: Object.keys(orchestratorSaved).length > 0 ? { orchestrator: orchestratorSaved } : {}
        });
      }
      if (url === "/api/providers/agy/settings" && method === "PATCH") {
        const body = JSON.parse(String(init?.body)) as { settings: { orchestrator: Record<string, unknown> } };
        orchestratorSaved = body.settings.orchestrator;
        return jsonResponse({
          providerId: "agy",
          supportsSettings: true,
          settingsPath: "antigravity-cli/settings.json",
          allowedKeys: ["orchestrator"],
          schema: AGY_SCHEMA,
          settings: { orchestrator: orchestratorSaved }
        });
      }
      return jsonResponse({ error: "not_found", message: url }, 404);
    });

    render(<ChatWorkspace />);

    // Open session via sidebar
    await user.click(await screen.findByRole("button", { name: /Orchestrator Chat/i }));

    const modelSelect = await screen.findByLabelText("Session model");
    expect(screen.getByLabelText("Reasoning effort")).toBeInTheDocument();

    // Switch to Orchestrator model -> effort is cleared cleanly in PATCH and pill appears
    await user.selectOptions(modelSelect, "gemini-pro-orchestrator-neon");
    await waitFor(() => {
      expect(patchPayloads).toContainEqual({
        model: "gemini-pro-orchestrator-neon",
        effort: null
      });
    });

    expect(screen.queryByLabelText("Reasoning effort")).not.toBeInTheDocument();
    const orchBtn = await screen.findByRole("button", { name: "Orchestrator models and effort" });
    expect(orchBtn).toHaveTextContent("Plan: Neon High · Exec: Hydrogen Medium");

    // Open popover, update planner effort to Extra High & executor to Gemini 4 Carbon Medium, click Apply
    await user.click(orchBtn);
    const orchDialog = await screen.findByRole("dialog", { name: "Orchestrator configuration" });
    await user.selectOptions(
      within(orchDialog).getByLabelText("Orchestrator Planner Effort"),
      "xhigh"
    );
    await user.selectOptions(
      within(orchDialog).getByLabelText("Orchestrator Executor Model"),
      "gemini-4-carbon"
    );
    await user.click(within(orchDialog).getByRole("button", { name: /apply to orchestrator/i }));

    await waitFor(() => {
      expect(orchestratorSaved).toEqual({
        planner: "gemini-4-neon-xhigh",
        executor: "gemini-4-carbon-medium"
      });
    });
    expect(
      screen.getByRole("button", { name: "Orchestrator models and effort" })
    ).toHaveTextContent("Plan: Neon XHigh · Exec: Carbon Medium");
  });
});
