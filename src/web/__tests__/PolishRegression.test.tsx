// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatWorkspace } from "../ChatWorkspace.js";
import { resetCursorStoreForTests } from "../cursorStore.js";
import { DocumentLibrary } from "../DocumentLibrary.js";
import { DrawerSheet } from "../DrawerSheet.js";
import { ProviderInspector } from "../ProviderInspector.js";

vi.mock("../CodeMirrorViewer.js", () => import("./codeMirrorTextareaMock.js"));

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

describe("Polish regression checks", () => {
  it("closes DrawerSheet on Escape and backdrop click", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();

    render(
      <DrawerSheet open onClose={onClose} ariaLabel="Test Drawer">
        <button type="button">Inside Action</button>
      </DrawerSheet>
    );

    const dialog = screen.getByRole("dialog", { name: "Test Drawer" });
    expect(dialog).toBeInTheDocument();

    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledTimes(1);

    fireEvent.click(dialog.parentElement!);
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("supports ProviderInspector Escape/backdrop close, tablist arrow nav, busy-pool confirmation, and clearing a setting", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();

    let savedSettingsPayload: Record<string, unknown> | null = null;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/providers/agy/status")) {
        return jsonResponse({
          providerId: "agy",
          displayName: "Antigravity CLI",
          cliVersion: "1.5.16",
          supportsSettings: true,
          checkedAt: "2026-11-26T00:00:00.000Z",
          auth: {
            configured: true,
            activeAccount: "owner@example.com",
            tier: { id: "g1-pro-tier", name: "Google AI Pro" },
            credentialFiles: [],
            configDirConfigured: true
          },
          proxy: { proxyUrl: "http://relay-proxy:3128", healthy: true, latencyMs: 3, error: null },
          image: {
            image: "system-relay-sandbox:latest",
            available: true,
            imageId: null,
            createdAt: null,
            error: null
          },
          skillsCount: 2,
          warmPool: {
            activeCount: 1,
            maxWarmSessions: 4,
            warmIdleMs: 600_000,
            entries: [
              {
                sessionId: "sess-busy",
                sessionTitle: "Busy Session",
                providerId: "agy",
                busy: true,
                turnCount: 1,
                lastUsedSeq: 2,
                createdAt: "2026-11-26T00:00:00.000Z",
                lastUsedAt: "2026-11-26T00:00:00.000Z"
              }
            ]
          },
          capabilitiesCachedAt: "2026-11-26T00:00:00.000Z"
        });
      }
      if (url.includes("/api/providers/agy/settings") && (!init?.method || init.method === "GET")) {
        return jsonResponse({
          providerId: "agy",
          supportsSettings: true,
          settingsPath: "/home/relay-agent/.gemini/settings.json",
          allowedKeys: ["agentMode"],
          schema: [
            {
              key: "agentMode",
              label: "Default Agent Mode",
              description: "Mode used for new sessions",
              type: "select",
              options: [
                { value: "plan", label: "Plan" },
                { value: "auto", label: "Auto" }
              ]
            }
          ],
          settings: { agentMode: "plan" }
        });
      }
      if (url.includes("/api/providers/agy/settings") && init?.method === "PATCH") {
        savedSettingsPayload = JSON.parse(String(init.body)) as Record<string, unknown>;
        return jsonResponse({
          providerId: "agy",
          supportsSettings: true,
          settingsPath: "/home/relay-agent/.gemini/settings.json",
          allowedKeys: ["agentMode"],
          schema: [
            {
              key: "agentMode",
              label: "Default Agent Mode",
              description: "Mode used for new sessions",
              type: "select",
              options: [
                { value: "plan", label: "Plan" },
                { value: "auto", label: "Auto" }
              ]
            }
          ],
          settings: savedSettingsPayload.settings ?? {},
          recycledCount: 0
        });
      }
      if (url.includes("/api/providers/agy/pool/recycle")) {
        return jsonResponse({
          providerId: "agy",
          recycledCount: 1,
          recycledSessionIds: ["sess-busy"],
          warmPool: { activeCount: 0, maxWarmSessions: 4, warmIdleMs: 600_000, entries: [] }
        });
      }
      return jsonResponse({ error: "not_found", message: `Unhandled ${url}` }, 404);
    });

    render(
      <ProviderInspector
        open
        providers={[
          {
            id: "agy",
            displayName: "Antigravity CLI",
            transport: "acp",
            isDefault: true,
            supportsSettings: true,
            supportsSlashCommands: true
          }
        ]}
        initialProviderId="agy"
        activeSessionId={null}
        onClose={onClose}
      />
    );

    const dialog = await screen.findByRole("dialog", { name: "Provider Inspector" });
    expect(await within(dialog).findByText("Auth Status (Metadata Only)")).toBeInTheDocument();
    expect(within(dialog).getByRole("tabpanel")).toBeInTheDocument();

    // Navigate tablist with ArrowRight -> Warm Pool
    const overviewTab = within(dialog).getByRole("tab", { name: "Overview" });
    overviewTab.focus();
    await user.keyboard("{ArrowRight}");
    expect(within(dialog).getByRole("tab", { name: "Warm Pool" })).toHaveAttribute(
      "aria-selected",
      "true"
    );

    // Busy warm container requires explicit confirmation on Recycle All
    await user.click(within(dialog).getByRole("button", { name: "Recycle All" }));
    expect(
      await within(dialog).findByText(/Active sessions are running\. Confirm Recycle All\?/i)
    ).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Confirm Recycle All" }));
    expect(await within(dialog).findByText(/Recycled 1 warm session/i)).toBeInTheDocument();

    // Clear a setting to unset and verify Save Settings enables
    await user.click(within(dialog).getByRole("tab", { name: "Settings" }));
    const modeSelect = await within(dialog).findByLabelText("Default Agent Mode");
    const saveBtn = within(dialog).getByRole("button", { name: "Save Settings" });
    expect(saveBtn).toBeDisabled();

    await user.selectOptions(modeSelect, "");
    expect(saveBtn).toBeEnabled();
    await user.click(saveBtn);
    await waitFor(() => {
      expect(savedSettingsPayload).toEqual({ settings: {} });
    });

    // Escape & backdrop close
    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.click(dialog.parentElement!);
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("renders rich Markdown in DocumentLibrary note preview via MarkdownContent with no orphan li", async () => {
    const user = userEvent.setup();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith("/api/documents")) {
        return jsonResponse({
          documents: [],
          totalBytes: 0,
          maxFileBytes: 10_000,
          maxTotalBytes: 100_000
        });
      }
      return jsonResponse({ error: "not_found", message: url }, 404);
    });

    render(
      <DocumentLibrary
        open
        hasActiveSession={false}
        onClose={vi.fn()}
        onAttachToChat={vi.fn()}
      />
    );

    const dialog = await screen.findByRole("dialog", { name: "Document Library" });
    await user.click(within(dialog).getByRole("button", { name: "New note" }));
    await user.type(within(dialog).getByLabelText("Title"), "roadmap.md");

    const editor = await within(dialog).findByLabelText("Markdown editor");
    fireEvent.change(editor, {
      target: {
        value: [
          "## Roadmap",
          "",
          "| Area | Status |",
          "| --- | --- |",
          "| Mobile | Ready |",
          "",
          "- Item one",
          "- Item two",
          "",
          "```ts",
          "const ok = true;",
          "```"
        ].join("\n")
      }
    });

    await user.click(within(dialog).getByRole("button", { name: "Preview" }));
    const preview = await within(dialog).findByLabelText("Markdown preview");
    expect(within(preview).getByRole("table")).toBeInTheDocument();
    expect(within(preview).getByText("const ok = true;")).toBeInTheDocument();

    const listItems = Array.from(preview.querySelectorAll("li"));
    expect(listItems).toHaveLength(2);
    for (const li of listItems) {
      expect(li.parentElement?.tagName).toBe("UL");
    }
  });

  it("guards unsaved note edits behind a discard prompt when returning to the list", async () => {
    const user = userEvent.setup();
    const now = "2026-11-26T00:00:00.000Z";
    const noteDoc = {
      id: "doc-note",
      zone: "notes",
      relativePath: "notes/a.md",
      title: "a.md",
      filename: "a.md",
      extension: ".md",
      mimeType: "text/markdown",
      sizeBytes: 10,
      extractionStatus: "indexed",
      createdAt: now,
      updatedAt: now,
      snippet: ""
    };
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith("/api/documents/notes/")) {
        return jsonResponse({ document: noteDoc, content: "# A\n", commitHash: "abc1234", commits: [] });
      }
      if (url.startsWith("/api/documents")) {
        return jsonResponse({
          documents: [noteDoc],
          totalBytes: 10,
          maxFileBytes: 10_000,
          maxTotalBytes: 100_000
        });
      }
      return jsonResponse({ error: "not_found", message: url }, 404);
    });

    render(
      <DocumentLibrary open hasActiveSession={false} onClose={vi.fn()} onAttachToChat={vi.fn()} />
    );

    const dialog = await screen.findByRole("dialog", { name: "Document Library" });
    await user.click(await within(dialog).findByRole("button", { name: "Open a.md" }));
    const editor = await within(dialog).findByLabelText("Markdown editor");
    await waitFor(() => expect(editor).toHaveValue("# A\n"));

    await user.type(editor, "extra");
    expect(within(dialog).getByText("Unsaved changes")).toBeInTheDocument();

    await user.click(within(dialog).getByRole("button", { name: "Back to list" }));
    expect(await within(dialog).findByText(/you have unsaved changes/i)).toBeInTheDocument();

    await user.click(within(dialog).getByRole("button", { name: "Keep Editing" }));
    expect(within(dialog).queryByText(/you have unsaved changes/i)).not.toBeInTheDocument();
    expect(editor).toHaveValue("# A\nextra");
  });

  it("collapses sidebar on mobile, restores prompt on send failure, shows calm Reconnecting status on SSE drop, and navigates slash commands via keyboard", async () => {
    setViewportWidth(390);
    const user = userEvent.setup();
    const encoder = new TextEncoder();

    const now = "2026-11-26T00:00:00.000Z";
    const session = {
      id: "sess-mobile",
      repoName: "alpha",
      attachedResources: [],
      providerId: "agy",
      acpConfig: {},
      mode: "plan",
      model: "gemini-4-neon",
      effort: "high",
      title: "Mobile Session",
      createdAt: now,
      updatedAt: now
    };

    let eventsAttempt = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "/api/repos") {
        return jsonResponse({ repos: [{ name: "alpha" }] });
      }
      if (url === "/api/sessions") {
        return jsonResponse({ sessions: [session] });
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
              supportsSettings: true,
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
          availableCommands: [
            { name: "compact", description: "Compact context" },
            { name: "plan", description: "Switch to plan" }
          ],
          providerMeta: null,
          fetchedAt: now,
          cached: true
        });
      }
      if (url.split("?")[0] === "/api/sessions/sess-mobile") {
        return jsonResponse({
          session,
          messages: [],
          latestEventId: 0,
          activeTurn: false,
          pendingApprovals: [],
          pendingQuestions: []
        });
      }
      if (url.includes("/api/sessions/sess-mobile/events")) {
        eventsAttempt += 1;
        if (eventsAttempt === 1) {
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(encoder.encode(": connected\n\n"));
                controller.error(new Error("Transient cellular handoff"));
              }
            }),
            { status: 200, headers: { "Content-Type": "text/event-stream" } }
          );
        }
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
      if (url === "/api/sessions/sess-mobile/messages" && init?.method === "POST") {
        return jsonResponse({ error: "network", message: "Gateway offline" }, 502);
      }
      return jsonResponse({ error: "not_found", message: url }, 404);
    });

    render(<ChatWorkspace />);

    // Mobile 390px starts with sidebar closed
    expect(screen.queryByLabelText("Workspace sidebar")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Toggle sidebar" }));
    expect(screen.getByLabelText("Workspace sidebar")).toBeInTheDocument();

    // Selecting a session auto-closes the mobile sidebar
    const sessionBtn = await screen.findByRole("button", { name: /Mobile Session/i });
    await user.click(sessionBtn);
    await waitFor(() => {
      expect(screen.queryByLabelText("Workspace sidebar")).not.toBeInTheDocument();
    });

    // Transient SSE drop shows calm Reconnecting status rather than Turn Error
    expect(await screen.findByText(/Reconnecting/i)).toBeInTheDocument();
    expect(screen.queryByText(/Turn Error:/i)).not.toBeInTheDocument();

    // Slash menu ArrowDown + Enter selects second command (/plan)
    const promptInput = await screen.findByLabelText("Prompt");
    await user.type(promptInput, "/");
    expect(await screen.findByRole("listbox", { name: "Slash commands menu" })).toBeInTheDocument();
    await user.keyboard("{ArrowDown}{Enter}");
    expect(promptInput.textContent).toBe("/plan ");

    // Failed send restores promptInput
    await user.clear(promptInput);
    await user.type(promptInput, "Keep my prompt safe");
    await user.click(screen.getByRole("button", { name: /^Send$/i }));
    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(/Gateway offline/i);
      expect(promptInput.textContent).toBe("Keep my prompt safe");
    });
  });

  it("renders strict Antigravity per-turn order (ActivityTimeline -> Reasoning -> Final Answer at bottom), auto-collapses on turn_done, docks pending approvals above composer, and merges mounted skills into / slash menu", async () => {
    setViewportWidth(1280);
    const user = userEvent.setup();
    const encoder = new TextEncoder();
    const now = "2026-11-26T00:00:00.000Z";

    const session = {
      id: "sess-timeline",
      repoName: "alpha",
      attachedResources: [],
      providerId: "agy",
      acpConfig: {},
      mode: "execute",
      model: "gemini-4-neon",
      effort: "high",
      title: "Timeline Order Session",
      createdAt: now,
      updatedAt: now
    };

    const userMsg = {
      id: "msg-u1",
      sessionId: "sess-timeline",
      role: "user",
      content: "Review architecture and run checks",
      createdAt: now
    };
    const assistantMsg = {
      id: "msg-a1",
      sessionId: "sess-timeline",
      role: "assistant",
      content: "Final architecture answer at bottom.",
      createdAt: now
    };
    const pendingApproval = {
      id: "appr-1",
      sessionId: "sess-timeline",
      toolName: "run_command",
      tier: 1,
      title: "Run unit suite",
      detail: { command: "pnpm test" },
      status: "pending",
      decision: null,
      createdAt: now,
      resolvedAt: null
    };

    let pushSse!: (chunk: string) => void;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "/api/repos") {
        return jsonResponse({ repos: [{ name: "alpha" }] });
      }
      if (url === "/api/sessions") {
        return jsonResponse({ sessions: [session] });
      }
      if (url === "/api/skills") {
        return jsonResponse({
          skillsRootConfigured: true,
          skills: [
            {
              name: "tdd",
              description: "Test-driven workflow",
              enabled: true,
              providers: ["*"],
              sourceType: "github",
              sourceRepo: "mattpocock/skills"
            }
          ]
        });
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
              supportsSettings: true,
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
          availableCommands: [{ name: "compact", description: "Compact context" }],
          providerMeta: null,
          fetchedAt: now,
          cached: true
        });
      }
      if (url.split("?")[0] === "/api/sessions/sess-timeline") {
        return jsonResponse({
          session,
          messages: [],
          latestEventId: 0,
          activeTurn: false,
          pendingApprovals: [],
          pendingQuestions: []
        });
      }
      if (url.includes("/api/sessions/sess-timeline/events")) {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              pushSse = (chunk: string) => controller.enqueue(encoder.encode(chunk));
              controller.enqueue(encoder.encode(": connected\n\n"));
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
      if (url === "/api/sessions/sess-timeline/approvals/appr-1" && init?.method === "POST") {
        return jsonResponse({
          approval: {
            ...pendingApproval,
            status: "approved",
            decision: "approve",
            resolvedAt: now
          }
        });
      }
      return jsonResponse({ error: "not_found", message: url }, 404);
    });

    render(<ChatWorkspace />);

    // Wait for session + skills to load
    await user.click(await screen.findByRole("button", { name: /Timeline Order Session/i }));

    // Merged "/" menu includes mounted skill "tdd" with skill tag alongside command "compact"
    const promptInput = await screen.findByLabelText("Prompt");
    await user.click(screen.getByRole("button", { name: "Slash commands" }));
    const slashMenu = await screen.findByRole("listbox", { name: "Slash commands menu" });
    expect(within(slashMenu).getByRole("option", { name: /\/tdd/i })).toHaveTextContent("mattpocock");
    await user.click(within(slashMenu).getByRole("option", { name: /\/tdd/i }));
    expect(promptInput.textContent).toBe("/tdd ");

    // Emit a live multi-step turn (6 tool calls, thought, approval_required, then resolve + turn_done)
    const emitEvent = (id: number, type: string, payload: unknown) => {
      pushSse(
        `id: ${id}\nevent: ${type}\ndata: ${JSON.stringify({
          id,
          sessionId: "sess-timeline",
          type,
          payload,
          createdAt: now
        })}\n\n`
      );
    };

    emitEvent(1, "user_message", { message: userMsg });
    for (let i = 1; i <= 6; i += 1) {
      emitEvent(1 + i, "tool_call", {
        callId: `c${i}`,
        title: `File src/file${i}.ts`,
        status: "completed",
        detail: `/workspace/repos/alpha/src/file${i}.ts`
      });
    }
    emitEvent(8, "thought_delta", { delta: "Analyzing step order" });
    emitEvent(9, "approval_required", { approval: pendingApproval });

    // Rolling window shows latest 4 steps and "+ Show all 6 steps"
    expect(await screen.findByRole("button", { name: /\+ Show all 6 steps/i })).toBeInTheDocument();
    expect(screen.queryByText("file1.ts")).not.toBeInTheDocument();
    expect(screen.getByText("file6.ts")).toBeInTheDocument();

    // Pending approval is docked outside the scroll container above composer
    const decisionDock = screen.getByLabelText("Pending decisions");
    expect(within(decisionDock).getByText("Tier 1 Approval")).toBeInTheDocument();
    await user.click(within(decisionDock).getByRole("button", { name: /^Approve$/i }));
    emitEvent(10, "approval_resolved", {
      approval: { ...pendingApproval, status: "approved", decision: "approve", resolvedAt: now }
    });
    emitEvent(11, "turn_done", { message: assistantMsg });

    // Final answer is rendered; activity summary auto-collapses; DOM order is strictly U -> A -> R -> O
    const answerEl = await screen.findByText("Final architecture answer at bottom.");
    const summaryBtn = screen.getByRole("button", { name: /6 steps/i });
    expect(summaryBtn).toHaveAttribute("aria-expanded", "false");
    // "Reasoning", or "Thought for Ns" once any thinking time was measured.
    const reasoningEl = screen.getByText(/^(Reasoning|Thought for )/);

    expect(
      summaryBtn.compareDocumentPosition(reasoningEl) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    expect(
      reasoningEl.compareDocumentPosition(answerEl) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();

    // Expanding collapsed activity shows resolved approval folded quietly inside rail (no floating stack outside)
    expect(screen.queryByText("Approved · run_command")).not.toBeInTheDocument();
    await user.click(summaryBtn);
    expect(screen.getByText("Approved · run_command")).toBeInTheDocument();
  });

  it("supports ProviderInspector Skills tab preview (conflict unchecked), install, sync, enable/disable, and remove", async () => {
    const user = userEvent.setup();
    let skillsState = [
      {
        name: "existing-skill",
        description: "Already local",
        enabled: true,
        providers: ["*"],
        sourceType: "local"
      }
    ];
    let installedPayload: unknown = null;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/providers/agy/status")) {
        return jsonResponse({
          providerId: "agy",
          displayName: "Antigravity CLI",
          cliVersion: "1.5.16",
          supportsSettings: false,
          checkedAt: "2026-11-26T00:00:00.000Z",
          auth: { configured: true, activeAccount: "owner@example.com", tier: null, credentialFiles: [], configDirConfigured: true },
          proxy: { proxyUrl: "http://relay-proxy:3128", healthy: true, latencyMs: 2, error: null },
          image: { image: "system-relay-sandbox:latest", available: true, error: null },
          skillsCount: skillsState.length,
          warmPool: { activeCount: 0, maxWarmSessions: 4, warmIdleMs: 600_000, entries: [] },
          capabilitiesCachedAt: null
        });
      }
      if (url.includes("/api/providers/agy/settings")) {
        return jsonResponse({
          providerId: "agy",
          supportsSettings: false,
          settingsPath: null,
          allowedKeys: [],
          schema: [],
          settings: {}
        });
      }
      if (url === "/api/skills" && (!init?.method || init.method === "GET")) {
        return jsonResponse({ skills: skillsState, skillsRootConfigured: true });
      }
      if (url === "/api/skills/preview-github" && init?.method === "POST") {
        return jsonResponse({
          repo: "mattpocock/skills",
          ref: null,
          commitSha: "abcdef1234567",
          availableSkills: [
            { name: "tdd", description: "TDD skill", status: "new" },
            {
              name: "existing-skill",
              description: "Conflicting",
              status: "conflict",
              existingSource: "local"
            }
          ]
        });
      }
      if (url === "/api/skills/install-github" && init?.method === "POST") {
        installedPayload = JSON.parse(String(init.body));
        const newSkill = {
          name: "tdd",
          description: "TDD skill",
          enabled: true,
          providers: ["*"],
          sourceType: "github",
          sourceRepo: "mattpocock/skills",
          commitSha: "abcdef1234567"
        };
        skillsState = [...skillsState, newSkill];
        return jsonResponse({
          installed: [newSkill],
          commitSha: "abcdef1234567",
          recycledCount: 1
        });
      }
      if (url === "/api/skills/tdd" && init?.method === "PATCH") {
        const patch = JSON.parse(String(init.body)) as { enabled?: boolean };
        skillsState = skillsState.map((s) =>
          s.name === "tdd" ? { ...s, enabled: patch.enabled ?? s.enabled } : s
        );
        return jsonResponse({
          skill: skillsState.find((s) => s.name === "tdd"),
          recycledCount: 0
        });
      }
      if (url === "/api/skills/sync" && init?.method === "POST") {
        return jsonResponse({
          repo: "mattpocock/skills",
          updated: skillsState.filter((s) => s.name === "tdd"),
          commitSha: "fedcba7654321",
          recycledCount: 0
        });
      }
      if (url === "/api/skills/tdd" && init?.method === "DELETE") {
        skillsState = skillsState.filter((s) => s.name !== "tdd");
        return jsonResponse({ deleted: true, name: "tdd", recycledCount: 0 });
      }
      return jsonResponse({ error: "not_found", message: url }, 404);
    });

    const onSkillsChanged = vi.fn();
    render(
      <ProviderInspector
        open
        providers={[
          {
            id: "agy",
            displayName: "Antigravity CLI",
            transport: "acp",
            isDefault: true,
            supportsSettings: false,
            supportsSlashCommands: true
          }
        ]}
        initialProviderId="agy"
        initialTab="skills"
        activeSessionId={null}
        onClose={vi.fn()}
        onSkillsChanged={onSkillsChanged}
      />
    );

    const dialog = await screen.findByRole("dialog", { name: "Provider Inspector" });
    expect(within(dialog).getByRole("tab", { name: "Skills" })).toHaveAttribute(
      "aria-selected",
      "true"
    );

    await user.type(within(dialog).getByLabelText("GitHub repository or URL"), "mattpocock/skills");
    await user.click(within(dialog).getByRole("button", { name: "Preview Skills" }));

    expect(await within(dialog).findByText("Conflict · local")).toBeInTheDocument();
    const installBtn = within(dialog).getByRole("button", { name: /Install Selected \(1\)/i });
    await user.click(installBtn);

    await waitFor(() => {
      expect(installedPayload).toEqual({
        repo: "mattpocock/skills",
        skillNames: ["tdd"],
        providers: ["*"]
      });
      expect(onSkillsChanged).toHaveBeenCalled();
    });

    // Toggle Disable -> Sync -> Remove with confirmation
    await user.click(within(dialog).getByRole("button", { name: "Disable tdd" }));
    expect(await within(dialog).findByRole("button", { name: "Enable tdd" })).toBeInTheDocument();

    await user.click(within(dialog).getByRole("button", { name: "Sync" }));
    expect(await within(dialog).findByText(/Synced 1 skill\(s\) from mattpocock\/skills/i)).toBeInTheDocument();

    await user.click(within(dialog).getByRole("button", { name: "Remove tdd" }));
    await user.click(within(dialog).getByRole("button", { name: "Confirm Remove" }));
    await waitFor(() => {
      expect(within(dialog).queryByRole("button", { name: "Disable tdd" })).not.toBeInTheDocument();
      expect(within(dialog).queryByRole("button", { name: "Enable tdd" })).not.toBeInTheDocument();
    });
  });

  it("loads paginated session history on demand via Load earlier messages and mounts drawers lazily", async () => {
    setViewportWidth(1280);
    const user = userEvent.setup();
    const now = "2026-11-26T00:00:00.000Z";
    const session = {
      id: "sess-paginated",
      repoName: "alpha",
      attachedResources: [],
      providerId: "agy",
      acpConfig: {},
      mode: "execute",
      model: null,
      effort: null,
      title: "Paginated Session",
      createdAt: now,
      updatedAt: now
    };
    const msg1 = { id: "m-1", sessionId: session.id, role: "user", content: "Old question", createdAt: now };
    const msg2 = { id: "m-2", sessionId: session.id, role: "assistant", content: "Old answer", createdAt: now };
    const msg3 = { id: "m-3", sessionId: session.id, role: "user", content: "Recent question", createdAt: now };
    const msg4 = { id: "m-4", sessionId: session.id, role: "assistant", content: "Recent answer", createdAt: now };

    const seenSessionUrls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "/api/repos") {
        return jsonResponse({ repos: [{ name: "alpha" }] });
      }
      if (url === "/api/sessions") {
        return jsonResponse({ sessions: [session] });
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
      if (url.startsWith("/api/sessions/sess-paginated/events")) {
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
      if (url.startsWith("/api/sessions/sess-paginated")) {
        seenSessionUrls.push(url);
        if (url.includes("beforeMessageId=m-3")) {
          return jsonResponse({
            session,
            messages: [msg1, msg2],
            latestEventId: 4,
            activeTurn: false,
            pendingApprovals: [],
            pendingQuestions: [],
            hasMoreMessages: false,
            totalMessageCount: 4
          });
        }
        return jsonResponse({
          session,
          messages: [msg3, msg4],
          latestEventId: 4,
          activeTurn: false,
          pendingApprovals: [],
          pendingQuestions: [],
          hasMoreMessages: true,
          totalMessageCount: 4
        });
      }
      if (url.startsWith("/api/documents")) {
        return jsonResponse({
          documents: [],
          totalBytes: 0,
          maxFileBytes: 1000,
          maxTotalBytes: 10000
        });
      }
      return jsonResponse({ error: "not_found", message: url }, 404);
    });

    render(<ChatWorkspace />);

    await user.click(await screen.findByRole("button", { name: /Paginated Session/i }));
    expect(await screen.findByText("Recent answer")).toBeInTheDocument();
    expect(screen.queryByText("Old answer")).not.toBeInTheDocument();
    expect(screen.queryByRole("dialog", { name: "Document Library" })).not.toBeInTheDocument();

    const loadEarlierBtn = screen.getByRole("button", { name: "Load earlier messages" });
    await user.click(loadEarlierBtn);

    expect(await screen.findByText("Old answer")).toBeInTheDocument();
    expect(screen.getByText("Recent answer")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Load earlier messages" })).not.toBeInTheDocument();
    expect(seenSessionUrls.some((u) => u.includes("limit=60"))).toBe(true);
    expect(seenSessionUrls.some((u) => u.includes("beforeMessageId=m-3"))).toBe(true);

    // Lazy DocumentLibrary mounts on demand when opened
    await user.click(screen.getByRole("button", { name: "Documents" }));
    expect(await screen.findByRole("dialog", { name: "Document Library" })).toBeInTheDocument();
  });
});
