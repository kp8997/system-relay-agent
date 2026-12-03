// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatWorkspace } from "../ChatWorkspace.js";
import { resetCursorStoreForTests } from "../cursorStore.js";

const originalInnerWidth = window.innerWidth;

function setViewportWidth(width: number) {
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    writable: true,
    value: width
  });
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" }
  });
}

afterEach(() => {
  cleanup();
  resetCursorStoreForTests();
  setViewportWidth(originalInnerWidth);
  window.localStorage?.clear();
  vi.restoreAllMocks();
});

describe("Session origin filter and active header badge", () => {
  it("filters between Manual, Auto, and All sessions with counts and marks active Auto session in the header", async () => {
    setViewportWidth(1280);
    const user = userEvent.setup();
    const now = "2026-12-03T02:00:00.000Z";

    const manualSession = {
      id: "sess-manual-1",
      repoName: "system-relay-agent",
      attachedResources: [],
      providerId: "agy",
      acpConfig: {},
      mode: "execute",
      model: null,
      effort: null,
      title: "Attach button UI glitches",
      createdAt: now,
      updatedAt: now,
      origin: "manual"
    };
    const autoSession = {
      id: "sess-auto-1",
      repoName: "system-relay-agent",
      attachedResources: [],
      providerId: "agy",
      acpConfig: {},
      mode: "execute",
      model: null,
      effort: null,
      title: "Relay restart session continuation",
      createdAt: now,
      updatedAt: now,
      origin: "auto",
      taskId: "task-1",
      taskState: "running"
    };

    const sessions = [autoSession, manualSession];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "/api/repos") {
        return jsonResponse({ repos: [{ name: "system-relay-agent" }] });
      }
      if (url === "/api/sessions") {
        return jsonResponse({ sessions });
      }
      if (url === "/api/skills") {
        return jsonResponse({ skills: [] });
      }
      if (url === "/api/providers") {
        return jsonResponse({
          defaultProviderId: "agy",
          providers: [
            {
              id: "agy",
              displayName: "Antigravity CLI",
              transport: "acp",
              isDefault: true,
              supportsSettings: false,
              supportsSlashCommands: true
            }
          ]
        });
      }
      if (url.includes("/api/providers/agy/capabilities")) {
        return jsonResponse({
          providerId: "agy",
          agentInfo: { name: "Antigravity ACP Server", version: "1.5.16" },
          agentCapabilities: {},
          authMethods: [],
          configOptions: [],
          modes: [],
          currentModeId: null,
          availableCommands: [],
          providerMeta: null,
          fetchedAt: now,
          cached: true
        });
      }
      if (/\/api\/sessions\/[^/]+\/events/.test(url)) {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              init?.signal?.addEventListener("abort", () => {
                try {
                  controller.close();
                } catch {
                  // Ignore
                }
              });
            }
          }),
          { status: 200, headers: { "Content-Type": "text/event-stream" } }
        );
      }
      if (url.startsWith("/api/sessions/sess-auto-1")) {
        return jsonResponse({
          session: autoSession,
          messages: [],
          latestEventId: 0,
          activeTurn: false,
          pendingApprovals: [],
          pendingQuestions: []
        });
      }
      if (url.startsWith("/api/sessions/sess-manual-1")) {
        return jsonResponse({
          session: manualSession,
          messages: [],
          latestEventId: 0,
          activeTurn: false,
          pendingApprovals: [],
          pendingQuestions: []
        });
      }
      if (url.startsWith("/api/notifications")) {
        return jsonResponse({ notifications: [] });
      }
      if (url.startsWith("/api/artifacts")) {
        return jsonResponse({ artifacts: [] });
      }
      if (url.startsWith("/api/git/status")) {
        return jsonResponse({
          repoName: "system-relay-agent",
          branch: "master",
          ahead: 0,
          behind: 0,
          files: []
        });
      }
      return jsonResponse({ error: "not_found", message: url }, 404);
    });

    render(<ChatWorkspace />);

    const group = await screen.findByRole("group", { name: "Session type" });
    const manualBtn = within(group).getByRole("button", { name: /Manual/i });
    const autoBtn = within(group).getByRole("button", { name: /Auto/i });
    const allBtn = within(group).getByRole("button", { name: /All/i });

    expect(manualBtn).toHaveAttribute("aria-pressed", "true");
    expect(manualBtn).toHaveTextContent("1");
    expect(autoBtn).toHaveTextContent("1");
    expect(allBtn).toHaveTextContent("2");

    // Default Manual filter hides the non-active Auto session and shows Manual
    expect(screen.getByTestId("session-row-sess-manual-1")).toHaveAttribute(
      "data-session-origin",
      "manual"
    );
    expect(screen.queryByTestId("session-row-sess-auto-1")).toBeNull();

    // Switch to All to inspect both side-by-side
    await user.click(allBtn);
    expect(allBtn).toHaveAttribute("aria-pressed", "true");
    const autoRow = screen.getByTestId("session-row-sess-auto-1");
    const manualRow = screen.getByTestId("session-row-sess-manual-1");
    expect(autoRow).toHaveAttribute("data-session-origin", "auto");
    expect(within(autoRow).getByLabelText("Auto session")).toBeInTheDocument();
    expect(manualRow).toHaveAttribute("data-session-origin", "manual");
    expect(within(manualRow).queryByLabelText("Auto session")).toBeNull();

    // Select Auto session -> active header shows Auto badge
    await user.click(within(autoRow).getByRole("button", { name: /Relay restart session continuation/i }));
    expect(await screen.findByTestId("active-session-auto-badge")).toHaveTextContent("Auto");

    // Select Manual session -> active header hides Auto badge
    await user.click(within(manualRow).getByRole("button", { name: /Attach button UI glitches/i }));
    expect(screen.queryByTestId("active-session-auto-badge")).toBeNull();

    // Switch to Auto filter -> shows Auto session (and open Manual session stays pinned in view)
    await user.click(autoBtn);
    expect(autoBtn).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("session-row-sess-auto-1")).toBeInTheDocument();
  });
});
