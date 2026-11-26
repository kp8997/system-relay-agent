// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExplorerPanel } from "../ExplorerPanel.js";

const { mockTerminalWrite, mockTerminalDispose, mockFit } = vi.hoisted(() => ({
  mockTerminalWrite: vi.fn(),
  mockTerminalDispose: vi.fn(),
  mockFit: vi.fn()
}));

vi.mock("@xterm/xterm/css/xterm.css", () => ({}));
vi.mock("@xterm/xterm", () => ({
  Terminal: class MockTerminal {
    cols = 80;
    rows = 24;
    loadAddon() {}
    open() {}
    write(data: string) {
      mockTerminalWrite(data);
    }
    clear() {}
    focus() {}
    onData() {
      return { dispose: () => {} };
    }
    dispose() {
      mockTerminalDispose();
    }
  }
}));
vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class MockFitAddon {
    fit() {
      mockFit();
    }
  }
}));

class MockWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 3;
  static instances: MockWebSocket[] = [];

  readonly url: string;
  readonly sent: string[] = [];
  readyState = MockWebSocket.OPEN;
  private listeners = new Map<string, Array<(event: { data?: string }) => void>>();

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
  }

  addEventListener(type: string, cb: (event: { data?: string }) => void) {
    const existing = this.listeners.get(type) ?? [];
    existing.push(cb);
    this.listeners.set(type, existing);
  }

  emit(type: string, event: { data?: string } = {}) {
    for (const cb of this.listeners.get(type) ?? []) {
      cb(event);
    }
  }

  send(data: string) {
    this.sent.push(data);
  }

  close() {
    this.readyState = MockWebSocket.CLOSED;
  }
}

describe("ExplorerPanel & RepoTerminal (#41)", () => {
  beforeEach(() => {
    MockWebSocket.instances = [];
    mockTerminalWrite.mockReset();
    mockTerminalDispose.mockReset();
    mockFit.mockReset();

    vi.stubGlobal("WebSocket", MockWebSocket);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/api/repos/demo-repo/tree")) {
          return new Response(
            JSON.stringify({
              repoName: "demo-repo",
              path: "",
              entries: [],
              truncated: false
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response(
          JSON.stringify({ zone: "context", currentPath: "", entries: [] }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      })
    );
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("hides Terminal button in context-only sessions and opens jailed WS terminal in repo sessions", async () => {
    const { rerender } = render(
      <ExplorerPanel
        open
        repoName={null}
        attachedResources={[{ zone: "context", path: "", kind: "directory" }]}
        onClose={() => {}}
      />
    );

    expect(screen.queryByRole("button", { name: "Terminal" })).toBeNull();

    rerender(
      <ExplorerPanel
        open
        repoName="demo-repo"
        attachedResources={[]}
        onClose={() => {}}
      />
    );

    const terminalBtn = screen.getByRole("button", { name: "Terminal" });
    fireEvent.click(terminalBtn);

    await waitFor(() => {
      expect(screen.getByTestId("repo-terminal")).toBeTruthy();
      expect(MockWebSocket.instances).toHaveLength(1);
    });

    const ws = MockWebSocket.instances[0]!;
    expect(ws.url).toContain("/api/repos/demo-repo/terminal/ws");

    ws.emit("message", {
      data: JSON.stringify({ type: "ready", repoName: "demo-repo", containerName: "relay-term-1" })
    });
    ws.emit("message", {
      data: JSON.stringify({ type: "output", data: "$ " })
    });

    await waitFor(() => {
      expect(screen.getByText("Connected")).toBeTruthy();
      expect(mockTerminalWrite).toHaveBeenCalledWith("$ ");
    });

    fireEvent.click(screen.getByRole("button", { name: "Ctrl+C" }));
    expect(ws.sent.some((raw) => raw.includes('"type":"input"') && raw.includes("\\u0003"))).toBe(
      true
    );
  });
});
