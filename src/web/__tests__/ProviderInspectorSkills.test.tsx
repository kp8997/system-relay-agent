// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SkillRecord } from "../../shared/chat.js";
import { ProviderInspector } from "../ProviderInspector.js";

describe("ProviderInspector Skills Pack Accordions & Bulk Actions (#43)", () => {
  let installedSkills: SkillRecord[];

  beforeEach(() => {
    installedSkills = [
      {
        name: "tdd",
        description: "Red green refactor",
        enabled: true,
        providers: ["*"],
        sourceType: "github",
        sourceRepo: "mattpocock/skills",
        commitSha: "abc1234"
      },
      {
        name: "grill-me",
        description: "Stress test plans",
        enabled: true,
        providers: ["*"],
        sourceType: "github",
        sourceRepo: "mattpocock/skills",
        commitSha: "abc1234"
      },
      {
        name: "polish",
        description: "Frontend polish",
        enabled: true,
        providers: ["*"],
        sourceType: "github",
        sourceRepo: "pbakaus/impeccable",
        commitSha: "def5678"
      }
    ];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        const parsed = new URL(url, "http://127.0.0.1");

        if (parsed.pathname === "/api/skills") {
          return new Response(
            JSON.stringify({
              skills: installedSkills,
              skillsRootConfigured: true,
              externalSkills: []
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }

        if (parsed.pathname.startsWith("/api/skills/") && init?.method === "PATCH") {
          const skillName = decodeURIComponent(parsed.pathname.split("/").pop() ?? "");
          const body = JSON.parse(String(init.body ?? "{}")) as { enabled?: boolean };
          installedSkills = installedSkills.map((s) =>
            s.name === skillName && body.enabled !== undefined ? { ...s, enabled: body.enabled } : s
          );
          const updated = installedSkills.find((s) => s.name === skillName);
          return new Response(JSON.stringify({ skill: updated, recycledCount: 0 }), {
            status: 200,
            headers: { "Content-Type": "application/json" }
          });
        }

        if (parsed.pathname === "/api/providers/agy/status") {
          return new Response(
            JSON.stringify({
              providerId: "agy",
              displayName: "Antigravity CLI",
              cliVersion: "1.0.0",
              supportsSettings: false,
              checkedAt: new Date().toISOString(),
              auth: { configured: true, credentialFiles: [], configDirConfigured: true },
              proxy: { proxyUrl: "http://proxy:3128", healthy: true, latencyMs: 5 },
              image: { image: "sandbox:latest", available: true },
              skillsCount: installedSkills.length,
              warmPool: { activeCount: 0, maxWarmSessions: 4, warmIdleMs: 600000, entries: [] },
              capabilitiesCachedAt: null
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }

        if (parsed.pathname === "/api/providers/agy/settings") {
          return new Response(
            JSON.stringify({
              providerId: "agy",
              supportsSettings: false,
              settingsPath: null,
              allowedKeys: [],
              schema: [],
              settings: {}
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }

        return new Response(JSON.stringify({}), {
          status: 200,
          headers: { "Content-Type": "application/json" }
        });
      })
    );
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("collapses multiple packs by default, supports search & Expand/Collapse All, and runs pack Disable All / Enable All", async () => {
    const onSkillsChanged = vi.fn();

    render(
      <ProviderInspector
        open
        providers={[{ id: "agy", displayName: "Antigravity CLI", transport: "acp", isDefault: true, supportsSettings: false, supportsSlashCommands: true }]}
        initialProviderId="agy"
        initialTab="skills"
        activeSessionId={null}
        activeSessionTitle={null}
        contextUsage={null}
        onClose={() => {}}
        onSkillsChanged={onSkillsChanged}
      />
    );

    await waitFor(() => {
      expect(screen.getByText("Installed Workspace Skills (3)")).toBeTruthy();
      expect(screen.getByRole("button", { name: /mattpocock\/skills/ })).toBeTruthy();
      expect(screen.getByRole("button", { name: /pbakaus\/impeccable/ })).toBeTruthy();
    });

    // Collapsed by default because 2 packs exist
    expect(screen.queryByRole("button", { name: "Disable tdd" })).toBeNull();
    expect(screen.getByText("2/2 enabled")).toBeTruthy();
    expect(screen.getByText("1/1 enabled")).toBeTruthy();

    // Expanding mattpocock/skills reveals its skill cards only
    fireEvent.click(screen.getByRole("button", { name: /mattpocock\/skills/ }));
    expect(screen.getByRole("button", { name: "Disable tdd" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Disable polish" })).toBeNull();

    // Expand All reveals remaining packs
    fireEvent.click(screen.getByRole("button", { name: "Expand All" }));
    expect(screen.getByRole("button", { name: "Disable polish" })).toBeTruthy();

    // Collapse All hides cards again
    fireEvent.click(screen.getByRole("button", { name: "Collapse All" }));
    expect(screen.queryByRole("button", { name: "Disable tdd" })).toBeNull();

    // Search filters and auto-expands matching pack
    fireEvent.change(screen.getByLabelText("Filter installed skills"), {
      target: { value: "polish" }
    });
    expect(screen.getByRole("button", { name: "Disable polish" })).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Filter installed skills"), { target: { value: "" } });

    // Bulk Disable All on mattpocock/skills disables both tdd and grill-me
    const disableAllButtons = screen.getAllByRole("button", { name: /Disable All/ });
    fireEvent.click(disableAllButtons[0]!);
    await waitFor(() => {
      expect(screen.getByText("0/2 enabled")).toBeTruthy();
      expect(onSkillsChanged).toHaveBeenCalled();
    });

    // Bulk Enable All restores them
    fireEvent.click(screen.getByRole("button", { name: /Enable All/ }));
    await waitFor(() => {
      expect(screen.getByText("2/2 enabled")).toBeTruthy();
    });
  });
});
