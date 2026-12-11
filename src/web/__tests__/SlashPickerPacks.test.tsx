// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatWorkspace } from "../ChatWorkspace.js";

describe("ChatWorkspace Pack-Aware Slash Command Picker (#44)", () => {
  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        const parsed = new URL(url, "http://127.0.0.1");

        if (parsed.pathname === "/api/repos") {
          return new Response(JSON.stringify({ repos: [{ name: "alpha" }] }), {
            status: 200,
            headers: { "Content-Type": "application/json" }
          });
        }
        if (parsed.pathname === "/api/providers") {
          return new Response(
            JSON.stringify({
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
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        if (parsed.pathname === "/api/providers/agy/capabilities") {
          return new Response(
            JSON.stringify({
              providerId: "agy",
              agentInfo: null,
              agentCapabilities: {},
              authMethods: [],
              configOptions: [],
              modes: [],
              currentModeId: null,
              availableCommands: [{ name: "compact", description: "Compact context" }],
              providerMeta: null,
              fetchedAt: new Date().toISOString(),
              cached: true
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        if (parsed.pathname === "/api/skills") {
          return new Response(
            JSON.stringify({
              skills: [
                {
                  name: "tdd",
                  description: "Red green refactor",
                  enabled: true,
                  providers: ["*"],
                  sourceType: "github",
                  sourceRepo: "mattpocock/skills"
                },
                {
                  name: "polish",
                  description: "Final UI spacing pass",
                  enabled: true,
                  providers: ["*"],
                  sourceType: "github",
                  sourceRepo: "pbakaus/impeccable"
                }
              ]
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        if (parsed.pathname === "/api/sessions") {
          return new Response(
            JSON.stringify({
              sessions: [
                {
                  id: "sess-1",
                  repoName: "alpha",
                  attachedResources: [],
                  providerId: "agy",
                  acpConfig: {},
                  mode: "execute",
                  model: null,
                  effort: null,
                  title: "UI cleanup",
                  createdAt: new Date().toISOString(),
                  updatedAt: new Date().toISOString()
                }
              ]
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        if (parsed.pathname === "/api/sessions/sess-1") {
          return new Response(
            JSON.stringify({
              session: {
                id: "sess-1",
                repoName: "alpha",
                attachedResources: [],
                providerId: "agy",
                acpConfig: {},
                mode: "execute",
                model: null,
                effort: null,
                title: "UI cleanup",
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString()
              },
              messages: [],
              latestEventId: 0,
              activeTurn: false,
              pendingApprovals: [],
              pendingQuestions: [],
              artifactCount: 0
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        if (parsed.pathname === "/api/sessions/sess-1/messages") {
          return new Response(
            JSON.stringify({
              status: "accepted",
              userMessage: {
                id: "msg-sent-1",
                sessionId: "sess-1",
                role: "user",
                content: "first line",
                attachments: [],
                createdAt: new Date().toISOString()
              }
            }),
            { status: 202, headers: { "Content-Type": "application/json" } }
          );
        }
        if (parsed.pathname === "/api/sessions/sess-1/events") {
          return new Response(": connected\n\n", {
            status: 200,
            headers: { "Content-Type": "text/event-stream" }
          });
        }
        if (parsed.pathname === "/api/repos/alpha/git/status") {
          return new Response(
            JSON.stringify({
              repoName: "alpha",
              branch: "main",
              ahead: 0,
              behind: 0,
              clean: true,
              files: []
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        if (parsed.pathname === "/api/repos/alpha/git/fetch") {
          return new Response(
            JSON.stringify({ repoName: "alpha", fetched: true, fromCache: true }),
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

  it("displays source pack badges on slash skills and filters by typing /<pack>", async () => {
    render(<ChatWorkspace />);

    const sessionBtn = await screen.findByRole("button", { name: /UI cleanup/ });
    fireEvent.click(sessionBtn);

    const setPromptText = (el: HTMLElement, text: string) => {
      el.textContent = text;
      const sel = window.getSelection();
      if (sel) {
        const range = document.createRange();
        range.selectNodeContents(el);
        range.collapse(false);
        sel.removeAllRanges();
        sel.addRange(range);
      }
      fireEvent.input(el);
    };

    const promptInput = await screen.findByLabelText("Prompt");
    setPromptText(promptInput, "/");

    const listbox = await screen.findByRole("listbox", { name: "Slash commands menu" });
    expect(within(listbox).getByText("mattpocock")).toBeTruthy();
    expect(within(listbox).getByText("impeccable")).toBeTruthy();
    expect(within(listbox).getByText("command")).toBeTruthy();

    setPromptText(promptInput, "/impeccable");
    await waitFor(() => {
      expect(within(listbox).getByText("/polish")).toBeTruthy();
      expect(within(listbox).queryByText("/tdd")).toBeNull();
      expect(within(listbox).queryByText("/compact")).toBeNull();
    });
  });

  it("sends the prompt on Enter and keeps Shift+Enter for a newline", async () => {
    render(<ChatWorkspace />);

    fireEvent.click(await screen.findByRole("button", { name: /UI cleanup/ }));
    const promptInput = await screen.findByLabelText("Prompt");
    const fetchMock = vi.mocked(fetch);
    const sentMessages = () =>
      fetchMock.mock.calls.filter(
        ([input, init]) =>
          String(input).endsWith("/api/sessions/sess-1/messages") && init?.method === "POST"
      );

    promptInput.textContent = "first line";
    fireEvent.input(promptInput);
    fireEvent.keyDown(promptInput, { key: "Enter", shiftKey: true });
    expect(sentMessages()).toHaveLength(0);

    fireEvent.keyDown(promptInput, { key: "Enter" });
    await waitFor(() => {
      expect(sentMessages()).toHaveLength(1);
    });
    expect(JSON.parse(String(sentMessages()[0]![1]!.body))).toEqual({ content: "first line" });
  });

  it("suggests commands for a second /token and replaces only that token", async () => {
    render(<ChatWorkspace />);

    fireEvent.click(await screen.findByRole("button", { name: /UI cleanup/ }));
    const promptInput = await screen.findByLabelText("Prompt");

    const setPromptAtEnd = (text: string) => {
      promptInput.textContent = text;
      const sel = window.getSelection();
      if (sel) {
        const range = document.createRange();
        range.selectNodeContents(promptInput);
        range.collapse(false);
        sel.removeAllRanges();
        sel.addRange(range);
      }
      fireEvent.input(promptInput);
    };

    setPromptAtEnd("/tdd then /pol");

    const listbox = await screen.findByRole("listbox", { name: "Slash commands menu" });
    await waitFor(() => {
      expect(within(listbox).getByText("/polish")).toBeTruthy();
      expect(within(listbox).queryByText("/tdd")).toBeNull();
    });

    fireEvent.keyDown(promptInput, { key: "Enter" });
    await waitFor(() => {
      expect(promptInput.textContent).toBe("/tdd then /polish ");
    });
    expect(screen.queryByRole("listbox", { name: "Slash commands menu" })).toBeNull();

    // A path containing "/" mid-word never opens the menu.
    setPromptAtEnd("look at src/web");
    expect(screen.queryByRole("listbox", { name: "Slash commands menu" })).toBeNull();
  });
});
