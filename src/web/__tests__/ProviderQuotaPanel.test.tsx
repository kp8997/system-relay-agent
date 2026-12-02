// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProviderQuotaResponse } from "../../shared/chat.js";
import { ProviderInspector } from "../ProviderInspector.js";
import { ProviderQuotaPanel } from "../ProviderQuotaPanel.js";

function makeAvailableQuota(overrides: Partial<ProviderQuotaResponse> = {}): ProviderQuotaResponse {
  const inFourHours = new Date(Date.now() + 4 * 3_600_000 + 15 * 60_000).toISOString();
  const inFiveDays = new Date(Date.now() + 5 * 24 * 3_600_000 + 2 * 3_600_000).toISOString();
  return {
    providerId: "agy",
    displayName: "Antigravity CLI (agy)",
    status: "available",
    tier: { id: "g1-pro-tier", name: "Google AI Pro" },
    summaryNote: "Rolling 5-hour and weekly rate limits across shared pools.",
    groups: [
      {
        id: "gemini-models",
        name: "Gemini Models",
        models: ["gemini-2.5-pro", "gemini-2.5-flash"],
        buckets: [
          {
            id: "gem-5h",
            label: "5h",
            window: "5h",
            remainingFraction: 0.86,
            resetAt: inFourHours
          },
          {
            id: "gem-wk",
            label: "weekly",
            window: "weekly",
            remainingFraction: 0.94,
            resetAt: inFiveDays
          }
        ]
      },
      {
        id: "claude-gpt",
        name: "Claude and GPT models",
        models: ["claude-sonnet-4.5", "gpt-oss-120b"],
        buckets: [
          {
            id: "cg-5h",
            label: "5h",
            window: "5h",
            remainingFraction: 0.15,
            resetAt: inFourHours
          },
          {
            id: "cg-wk",
            label: "weekly",
            window: "weekly",
            remainingFraction: 0.42,
            resetAt: inFiveDays
          }
        ]
      }
    ],
    source: "cli_usage",
    fetchedAt: new Date().toISOString(),
    cached: false,
    error: null,
    ...overrides
  };
}

describe("ProviderQuotaPanel & ProviderInspector quota integration", () => {
  it("shows what a limit report says when it has no percentage, not Unknown", () => {
    render(
      <ProviderQuotaPanel
        providerId="claude"
        quota={makeAvailableQuota({
          providerId: "claude",
          groups: [
            {
              id: "claude-plan",
              name: "Claude plan",
              models: [],
              buckets: [
                { id: "c-5h", label: "5-hour limit", window: "5h", remainingFraction: null, statusLabel: "Within the limit" },
                { id: "c-wk", label: "Weekly", window: "weekly", remainingFraction: null }
              ]
            }
          ]
        })}
        loading={false}
        refreshing={false}
        error={null}
        onRefresh={() => {}}
      />
    );
    expect(screen.getByText("Within the limit")).toBeTruthy();
    expect(screen.getAllByText("Unknown")).toHaveLength(1);
    cleanup();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("renders 5h and weekly quota pools, highlights active model pool, and handles unsupported/unauthenticated/error states", () => {
    const quota = makeAvailableQuota();
    const onRefresh = vi.fn();

    const { container, rerender } = render(
      <ProviderQuotaPanel
        providerId="agy"
        quota={quota}
        loading={false}
        refreshing={false}
        error={null}
        activeModelId="gemini-2.5-pro"
        onRefresh={onRefresh}
      />
    );

    expect(screen.getByText("Google AI Pro")).toBeTruthy();
    expect(screen.getByText("Gemini Models")).toBeTruthy();
    expect(screen.getByText("Claude and GPT models")).toBeTruthy();
    expect(screen.getByText("86% remaining")).toBeTruthy();
    expect(screen.getByText("94% remaining")).toBeTruthy();
    expect(screen.getByText("15% remaining")).toBeTruthy();
    expect(screen.getAllByText("5-Hour Limit").length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText("Weekly Limit").length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText("Active model")).toBeTruthy();
    expect(screen.getAllByText(/Resets in \d+h/).length).toBeGreaterThanOrEqual(2);

    const bars = container.querySelectorAll('[role="progressbar"]');
    expect(bars.length).toBe(4);
    expect(bars[0]?.getAttribute("aria-valuenow")).toBe("86");

    fireEvent.click(screen.getByRole("button", { name: "Refresh quotas" }));
    expect(onRefresh).toHaveBeenCalledTimes(1);

    rerender(
      <ProviderQuotaPanel
        providerId="plain"
        quota={{
          providerId: "plain",
          displayName: "Plain CLI",
          status: "unsupported",
          groups: [],
          source: "none",
          fetchedAt: new Date().toISOString(),
          cached: false
        }}
        loading={false}
        refreshing={false}
        error={null}
        onRefresh={onRefresh}
      />
    );
    expect(screen.getByText(/does not publish external quota buckets/i)).toBeTruthy();

    rerender(
      <ProviderQuotaPanel
        providerId="agy"
        quota={{
          providerId: "agy",
          displayName: "Antigravity CLI (agy)",
          status: "unauthenticated",
          groups: [],
          source: "cli_usage",
          fetchedAt: new Date().toISOString(),
          cached: false,
          error: "OAuth login required"
        }}
        loading={false}
        refreshing={false}
        error={null}
        onRefresh={onRefresh}
      />
    );
    expect(screen.getByText("OAuth login required")).toBeTruthy();

    rerender(
      <ProviderQuotaPanel
        providerId="agy"
        quota={null}
        loading={false}
        refreshing={false}
        error="Upstream proxy timed out"
        onRefresh={onRefresh}
      />
    );
    expect(screen.getByText("Upstream proxy timed out")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(onRefresh).toHaveBeenCalledTimes(2);
  });

  it("renders quotas in ProviderInspector Usage tab even with no active session and shows Overview Quota Summary", async () => {
    const quotaUrls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof Request ? input.url : "";
      if (url === "/api/providers/agy/status") {
        return new Response(
          JSON.stringify({
            providerId: "agy",
            displayName: "Antigravity CLI (agy)",
            cliVersion: "1.5.17",
            supportsSettings: true,
            checkedAt: new Date().toISOString(),
            auth: {
              configured: true,
              activeAccount: "dev@example.com",
              tier: { id: "g1-pro-tier", name: "Google AI Pro" },
              credentialFiles: [],
              configDirConfigured: true
            },
            proxy: { proxyUrl: "http://relay-proxy:3128", healthy: true, latencyMs: 5, error: null },
            image: { image: "sandbox:latest", available: true, imageId: "sha256:1", createdAt: null, error: null },
            skillsCount: 0,
            warmPool: { activeCount: 0, maxWarmSessions: 4, warmIdleMs: 600000, entries: [] },
            capabilitiesCachedAt: null
          }),
          { status: 200 }
        );
      }
      if (url === "/api/providers/agy/settings") {
        return new Response(
          JSON.stringify({
            providerId: "agy",
            supportsSettings: false,
            settingsPath: null,
            allowedKeys: [],
            schema: [],
            settings: {}
          }),
          { status: 200 }
        );
      }
      if (url.startsWith("/api/providers/agy/quota")) {
        quotaUrls.push(url);
        return new Response(JSON.stringify(makeAvailableQuota()), { status: 200 });
      }
      if (url.startsWith("/api/providers/agy/capabilities")) {
        return new Response(
          JSON.stringify({ providerId: "agy", availableCommands: [], configOptions: [], modes: [] }),
          { status: 200 }
        );
      }
      return new Response("{}", { status: 200 });
    });

    render(
      <ProviderInspector
        open
        providers={[
          {
            id: "agy",
            displayName: "Antigravity CLI (agy)",
            transport: "acp",
            isDefault: true,
            supportsSettings: true,
            supportsSlashCommands: true,
            supportsQuota: true
          }
        ]}
        initialProviderId="agy"
        initialTab="overview"
        activeSessionId={null}
        activeModelId="gemini-2.5-pro"
        onClose={() => {}}
      />
    );

    // Overview tab displays compact Quota Summary and jump link
    await waitFor(() => {
      expect(screen.getByText("Quota Summary")).toBeTruthy();
    });
    expect(screen.getByText(/5h 86%/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /View details in Usage/i }));

    // Usage tab shows ProviderQuotaPanel even when activeSessionId is null!
    await waitFor(() => {
      expect(screen.getByLabelText("Provider rate-limit quotas")).toBeTruthy();
    });
    expect(screen.getByText(/Select an active session to inspect token usage/i)).toBeTruthy();

    // Header Refresh Status also refreshes quota with ?refresh=1
    fireEvent.click(screen.getByRole("button", { name: "Refresh Status" }));
    await waitFor(() => {
      expect(quotaUrls.some((u) => u.includes("?refresh=1"))).toBe(true);
    });
  });
});

describe("Usage tab with several agents", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("shows every agent's limits at once, with Claude's first-turn note instead of an error", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof Request ? input.url : "";
      if (url.startsWith("/api/providers/agy/quota")) {
        return new Response(JSON.stringify(makeAvailableQuota()), { status: 200 });
      }
      if (url.startsWith("/api/providers/claude/quota")) {
        const claude: ProviderQuotaResponse = {
          providerId: "claude",
          displayName: "Claude Code",
          status: "unsupported",
          groups: [],
          source: "cli_usage",
          fetchedAt: new Date().toISOString(),
          cached: false,
          summaryNote: "Claude shares its 5-hour and weekly limits after its first turn on this relay."
        };
        return new Response(JSON.stringify(claude), { status: 200 });
      }
      const status = /^\/api\/providers\/(\w+)\/status/.exec(url);
      if (status) {
        return new Response(
          JSON.stringify({
            providerId: status[1],
            displayName: status[1],
            cliVersion: null,
            supportsSettings: false,
            checkedAt: new Date().toISOString(),
            auth: { configured: true, activeAccount: null, tier: null, credentialFiles: [], configDirConfigured: true },
            proxy: { proxyUrl: null, healthy: true, latencyMs: 1, error: null },
            image: { image: "sandbox:latest", available: true, imageId: null, createdAt: null, error: null },
            skillsCount: 0,
            warmPool: { activeCount: 0, maxWarmSessions: 4, warmIdleMs: 600000, entries: [] },
            capabilitiesCachedAt: null
          }),
          { status: 200 }
        );
      }
      const settings = /^\/api\/providers\/(\w+)\/settings/.exec(url);
      if (settings) {
        return new Response(
          JSON.stringify({ providerId: settings[1], supportsSettings: false, settingsPath: null, allowedKeys: [], schema: [], settings: {} }),
          { status: 200 }
        );
      }
      return new Response("{}", { status: 200 });
    });

    render(
      <ProviderInspector
        open
        providers={[
          { id: "agy", displayName: "Antigravity", transport: "acp", isDefault: true, supportsSettings: true, supportsSlashCommands: true, supportsQuota: true },
          { id: "claude", displayName: "Claude Code", transport: "acp", isDefault: false, supportsSettings: false, supportsSlashCommands: true, supportsQuota: true }
        ]}
        initialProviderId="agy"
        initialTab="usage"
        activeSessionId={null}
        onClose={() => {}}
      />
    );

    await waitFor(() => {
      expect(screen.getByText("Gemini Models")).toBeTruthy();
      expect(screen.getByText(/after its first turn on this relay/)).toBeTruthy();
    });
    expect(document.querySelector('[data-agent-quota="agy"]')).toBeTruthy();
    expect(document.querySelector('[data-agent-quota="claude"]')).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
