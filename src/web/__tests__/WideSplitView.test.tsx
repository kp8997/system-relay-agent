// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatWorkspace } from "../ChatWorkspace.js";
import { getCursorStore, resetCursorStoreForTests } from "../cursorStore.js";

// jsdom has no PointerEvent; without it fireEvent.pointer* drops clientX/clientY and pointerId.
if (typeof window !== "undefined" && !("PointerEvent" in window)) {
  class PointerEventStub extends MouseEvent {
    pointerId: number;
    pointerType: string;
    constructor(type: string, init: PointerEventInit = {}) {
      super(type, init);
      this.pointerId = init.pointerId ?? 0;
      this.pointerType = init.pointerType ?? "mouse";
    }
  }
  (window as unknown as { PointerEvent: typeof PointerEventStub }).PointerEvent = PointerEventStub;
}

const SESSION = {
  id: "sess-w-1",
  repoName: "alpha",
  attachedResources: [],
  providerId: "agy",
  acpConfig: {},
  mode: "execute",
  model: null,
  effort: null,
  title: "Wide Session",
  createdAt: "2026-11-27T10:00:00Z",
  updatedAt: "2026-11-27T10:00:00Z"
};

function mockApi() {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : (input as Request).url;
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
    if (url === "/api/repos") return json({ repos: [{ name: "alpha" }] });
    if (url === "/api/providers") {
      return json({
        defaultProviderId: "agy",
        providers: [
          {
            id: "agy",
            displayName: "Antigravity",
            transport: "acp",
            isDefault: true,
            supportsSettings: false,
            supportsSlashCommands: true
          }
        ]
      });
    }
    if (url === "/api/skills" || url.startsWith("/api/notifications")) {
      if (url === "/api/notifications/stream") {
        return new Response("", { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }
      return json({ skills: [], notifications: [], unreadCount: 0, pendingApprovalCount: 0 });
    }
    if (url === "/api/sessions") return json({ sessions: [SESSION] });
    if (url.startsWith("/api/sessions/sess-w-1?limit=")) {
      return json({
        session: SESSION,
        messages: [
          { id: "m1", sessionId: SESSION.id, role: "user", content: "First question", createdAt: "2026-11-27T10:00:00Z" },
          { id: "m2", sessionId: SESSION.id, role: "assistant", content: "First answer", createdAt: "2026-11-27T10:00:05Z" }
        ],
        latestEventId: 2,
        activeTurn: false,
        pendingApprovals: [],
        pendingQuestions: [],
        lastTurnError: null,
        pendingAttachments: []
      });
    }
    if (url.includes("/events")) {
      return new Response("", { status: 200, headers: { "Content-Type": "text/event-stream" } });
    }
    if (url.includes("/capabilities")) return json({ providerId: "agy", supportsImagePrompt: true });
    return json({});
  });
}

describe("Wide view and split view", () => {
  afterEach(() => {
    cleanup();
    resetCursorStoreForTests();
    vi.restoreAllMocks();
    window.localStorage?.clear();
  });

  it("widens the chat, offers split view only when wide, and remembers the choice", async () => {
    mockApi();
    await getCursorStore().setActiveSessionId("sess-w-1");
    render(<ChatWorkspace />);

    await waitFor(() => expect(screen.getAllByText("First answer").length).toBe(1));
    expect(screen.queryByRole("button", { name: "Split view" })).toBeNull();
    expect(screen.getByTestId("chat-panes").className).toContain("max-w-3xl");

    fireEvent.click(screen.getByRole("button", { name: "Read mode" }));
    expect(screen.getByTestId("chat-panes").className).toContain("max-w-[100rem]");
    expect(window.localStorage.getItem("relay:chatWide")).toBe("1");

    fireEvent.click(screen.getByRole("button", { name: "Split view" }));
    expect(screen.getByTestId("chat-split-pane")).toBeTruthy();
    // Same session rendered in both panes.
    expect(screen.getAllByText("First answer").length).toBe(2);
    expect(screen.getByTestId("chat-panes").className).toContain("md:flex-row");

    // Leaving wide mode also closes the split.
    fireEvent.click(screen.getByRole("button", { name: "Exit read mode" }));
    expect(screen.queryByTestId("chat-split-pane")).toBeNull();
    expect(window.localStorage.getItem("relay:chatSplit")).toBeNull();
    expect(screen.getAllByText("First answer").length).toBe(1);
  });

  it("read mode hides the sidebar rail, reports to the app shell and offers the header toggle", async () => {
    mockApi();
    await getCursorStore().setActiveSessionId("sess-w-1");
    const onReadModeChange = vi.fn();
    const onToggleToolbarPinned = vi.fn();
    render(
      <ChatWorkspace
        onReadModeChange={onReadModeChange}
        onToggleToolbarPinned={onToggleToolbarPinned}
        toolbarPinned={false}
      />
    );
    await waitFor(() => expect(screen.getAllByText("First answer").length).toBe(1));
    expect(screen.queryByRole("button", { name: "Pin toolbar" })).toBeNull();
    expect(screen.getByTestId("chat-workspace").getAttribute("data-read-mode")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Read mode" }));
    await waitFor(() => expect(onReadModeChange).toHaveBeenLastCalledWith(true));
    expect(screen.getByTestId("chat-workspace").getAttribute("data-read-mode")).toBe("true");
    expect(screen.queryByLabelText("Workspace sidebar")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Pin toolbar" }));
    expect(onToggleToolbarPinned).toHaveBeenCalledTimes(1);

    // The sidebar can be brought back with its own toggle.
    fireEvent.click(screen.getByRole("button", { name: "Toggle sidebar" }));
    expect(screen.getByLabelText("Workspace sidebar")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Exit read mode" }));
    await waitFor(() => expect(onReadModeChange).toHaveBeenLastCalledWith(false));

    // Esc also leaves read mode, like leaving browser fullscreen.
    fireEvent.click(screen.getByRole("button", { name: "Read mode" }));
    await waitFor(() => expect(onReadModeChange).toHaveBeenLastCalledWith(true));
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(onReadModeChange).toHaveBeenLastCalledWith(false));
    expect(screen.getByRole("button", { name: "Read mode" })).toBeTruthy();
  });

  it("read mode keeps the composer to one line until it's used", async () => {
    mockApi();
    await getCursorStore().setActiveSessionId("sess-w-1");
    render(<ChatWorkspace />);
    await waitFor(() => expect(screen.getAllByText("First answer").length).toBe(1));
    const prompt = screen.getByLabelText("Prompt");
    const form = prompt.closest("form") as HTMLFormElement;
    // Normal mode: full composer.
    expect(prompt.getAttribute("data-rows")).toBe("2");
    expect(form.getAttribute("data-compact")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Read mode" }));
    expect(prompt.getAttribute("data-rows")).toBe("1");
    expect(form.getAttribute("data-compact")).toBe("true");
    expect(screen.getByRole("button", { name: "Send" }).closest("div.hidden")).toBeTruthy();

    // Focusing it brings the tools back; a tap inside the form (Attach, Send) keeps them.
    fireEvent.focus(prompt);
    expect(prompt.getAttribute("data-rows")).toBe("2");
    expect(screen.getByRole("button", { name: "Send" }).closest("div.hidden")).toBeNull();
    const tapOn = (el: Element, from = { x: 50, y: 50 }, to = from) => {
      fireEvent.pointerDown(el, { pointerId: 1, clientX: from.x, clientY: from.y });
      fireEvent.pointerUp(el, { pointerId: 1, clientX: to.x, clientY: to.y });
    };
    tapOn(screen.getByRole("button", { name: "+ Attach" }));
    expect(form.getAttribute("data-compact")).toBeNull();

    const panes = screen.getByTestId("chat-panes");
    // A swipe on the chat must not fold it: that would resize the pane mid-scroll and iOS stops the scroll.
    tapOn(panes, { x: 50, y: 100 }, { x: 50, y: 400 });
    expect(form.getAttribute("data-compact")).toBeNull();
    // Nor when the browser takes the touch over for scrolling.
    fireEvent.pointerDown(panes, { pointerId: 2, clientX: 50, clientY: 50 });
    fireEvent.pointerCancel(panes, { pointerId: 2 });
    fireEvent.pointerUp(panes, { pointerId: 2, clientX: 50, clientY: 50 });
    expect(form.getAttribute("data-compact")).toBeNull();

    // A tap elsewhere with nothing typed folds it back to one line and lets go of the prompt...
    prompt.focus();
    expect(document.activeElement).toBe(prompt);
    tapOn(panes);
    expect(form.getAttribute("data-compact")).toBe("true");
    expect(document.activeElement).not.toBe(prompt);
    // ...but a draft keeps it open.
    fireEvent.focus(prompt);
    prompt.textContent = "draft";
    fireEvent.input(prompt);
    tapOn(panes);
    expect(form.getAttribute("data-compact")).toBeNull();
  });

  it("jump buttons float over the composer in normal mode and are left out in read mode", async () => {
    mockApi();
    await getCursorStore().setActiveSessionId("sess-w-1");
    render(<ChatWorkspace />);
    await waitFor(() => expect(screen.getAllByText("First answer").length).toBe(1));

    const pane = screen.getByTestId("chat-primary-pane");
    const scrollUp = () => {
      Object.defineProperty(pane, "scrollHeight", { value: 5000, configurable: true });
      Object.defineProperty(pane, "clientHeight", { value: 800, configurable: true });
      pane.scrollTop = 1000;
      fireEvent.scroll(pane);
    };

    // The first frames after load are the hook's own scroll-to-bottom; keep scrolling until it lets go.
    await waitFor(() => {
      scrollUp();
      expect(screen.getByTestId("jump-buttons")).toBeTruthy();
    });
    const row = screen.getByTestId("jump-buttons");
    // Positioned out of flow, so showing it cannot resize the scroll pane.
    expect(row.className).toContain("absolute");
    expect(row.className).toContain("bottom-full");
    expect(screen.getByRole("button", { name: "Jump to latest" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Read mode" }));
    scrollUp();
    expect(screen.queryByTestId("jump-buttons")).toBeNull();
    expect(screen.queryByRole("button", { name: "Jump to latest" })).toBeNull();
  });

  it("split view: each pane keeps its own scroll, and the reference pane opens a screen above the main pane", async () => {
    mockApi();
    await getCursorStore().setActiveSessionId("sess-w-1");
    // jsdom has no layout: give the two scroll panes sizes so the open position can be checked.
    const sizes: Record<string, { scrollHeight: number; clientHeight: number }> = {
      "chat-primary-pane": { scrollHeight: 3000, clientHeight: 600 },
      "chat-split-scroll": { scrollHeight: 6000, clientHeight: 600 }
    };
    const size = (el: Element, key: "scrollHeight" | "clientHeight") =>
      sizes[el.getAttribute("data-testid") ?? ""]?.[key] ?? 0;
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) {
      return size(this, "scrollHeight");
    });
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) {
      return size(this, "clientHeight");
    });
    render(<ChatWorkspace />);
    await waitFor(() => expect(screen.getAllByText("First answer").length).toBe(1));
    fireEvent.click(screen.getByRole("button", { name: "Read mode" }));

    const primary = screen.getByTestId("chat-primary-pane");
    expect(primary.className).toContain("overscroll-y-contain");
    primary.scrollTop = 1200; // halfway through its 2400px range

    fireEvent.click(screen.getByRole("button", { name: "Split view" }));
    const split = screen.getByTestId("chat-split-scroll");
    expect(split.className).toContain("overscroll-y-contain");
    // One screen above halfway through its 5400px range: earlier messages, not stuck at the top.
    expect(split.scrollTop).toBe(2700 - 600);
  });

  it("restores wide + split from the saved preference", async () => {
    window.localStorage.setItem("relay:chatWide", "1");
    window.localStorage.setItem("relay:chatSplit", "1");
    mockApi();
    await getCursorStore().setActiveSessionId("sess-w-1");
    render(<ChatWorkspace />);
    await waitFor(() => expect(screen.getByTestId("chat-split-pane")).toBeTruthy());
    expect(screen.getByRole("button", { name: "Close split view" })).toBeTruthy();
  });

  it("opening the left sidebar in auto-hide read mode calls onHideChrome and orders z-index above chat-header", async () => {
    mockApi();
    await getCursorStore().setActiveSessionId("sess-w-1");
    const onHideChrome = vi.fn();
    render(<ChatWorkspace chromeAutoHide chromeRevealed onHideChrome={onHideChrome} />);
    await waitFor(() => expect(screen.getAllByText("First answer").length).toBe(1));

    fireEvent.click(screen.getByRole("button", { name: "Read mode" }));
    const toggleBtn = screen.getByRole("button", { name: "Toggle sidebar" });
    expect(toggleBtn.hasAttribute("data-chrome-no-pin")).toBe(true);
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");

    const chatHeader = screen.getByTestId("chat-header");
    expect(chatHeader.className).toContain("z-[32]");
    expect(chatHeader.className).not.toContain("z-40");

    fireEvent.click(toggleBtn);
    await waitFor(() => expect(onHideChrome).toHaveBeenCalledTimes(1));
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("true");
    expect(toggleBtn.hasAttribute("data-chrome-no-pin")).toBe(true);
    expect(screen.getByTestId("sidebar-backdrop").className).toContain("z-40");
    expect(screen.getByTestId("sidebar-drawer").className).toContain("z-[45]");
    expect(screen.getByTestId("chat-header").className).toContain("z-[32]");
  });
});
