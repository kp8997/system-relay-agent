// @vitest-environment jsdom
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRelayApp } from "../../server/app.js";
import type { ServerConfig } from "../../server/config.js";
import { createDatabase, type RelayDatabase } from "../../server/db.js";
import { App } from "../App";

const tempDirs: string[] = [];

function createWorkspaceRepos(repoNames: string[]): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "relay-web-test-"));
  tempDirs.push(root);
  for (const name of repoNames) {
    fs.mkdirSync(path.join(root, name, ".git"), { recursive: true });
  }
  return root;
}

function createTestConfig(reposRoot: string): ServerConfig {
  return {
    host: "127.0.0.1",
    port: 8787,
    dbPath: ":memory:",
    reposRoot,
    auth: {
      allowedTailscaleUser: "owner@example.com",
      isProduction: false,
      devAuthBypass: false,
      devAuthUser: "dev@local.tailnet"
    },
    runtimeMode: "fake-acp"
  };
}

function wireAppFetch(
  tailscaleUser?: string,
  options: { repos?: string[]; db?: RelayDatabase } = {}
) {
  const reposRoot = createWorkspaceRepos(options.repos ?? ["alpha"]);
  const db = options.db ?? createDatabase(":memory:");
  const app = createRelayApp({ config: createTestConfig(reposRoot), db });

  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(init?.headers);
    if (tailscaleUser) {
      headers.set("Tailscale-User-Login", tailscaleUser);
    }
    return app.request(url, {
      method: init?.method ?? "GET",
      headers,
      body: init?.body,
      signal: init?.signal
    });
  });

  return { db, spy, reposRoot };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Relay PWA Shell and Chat Workspace against Relay API contract", () => {
  it("renders live Relay and SQLite health status when authenticated", async () => {
    const { db } = wireAppFetch("owner@example.com");
    try {
      render(<App />);

      expect(await screen.findByText("Connected")).toBeInTheDocument();
      expect(screen.getByText("connected")).toBeInTheDocument();
      expect(screen.getByText("fake-acp")).toBeInTheDocument();
      expect(screen.getByText("owner@example.com")).toBeInTheDocument();
    } finally {
      db.close();
    }
  });

  it("displays an authentication error banner when /api/health returns 401 or 403", async () => {
    const unauth = wireAppFetch(undefined);
    try {
      render(<App />);
      const alert401 = await screen.findByRole("alert");
      expect(alert401).toHaveTextContent(/authentication failed/i);
      expect(alert401).toHaveTextContent(/HTTP 401/i);
    } finally {
      unauth.db.close();
    }

    cleanup();
    vi.restoreAllMocks();

    const forbidden = wireAppFetch("intruder@example.com");
    try {
      render(<App />);
      const alert403 = await screen.findByRole("alert");
      expect(alert403).toHaveTextContent(/authentication failed/i);
      expect(alert403).toHaveTextContent(/HTTP 403/i);
    } finally {
      forbidden.db.close();
    }
  });

  it("displays a Degraded banner when SQLite returns 503 instead of Unreachable", async () => {
    const { db } = wireAppFetch("owner@example.com");
    db.close();

    render(<App />);

    expect(await screen.findByText("Degraded")).toBeInTheDocument();
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent(/Relay Database Degraded/i);
    expect(alert).toHaveTextContent(/error/i);
  });

  it("displays an unreachable error banner on network failure and recovers on Retry", async () => {
    const reposRoot = createWorkspaceRepos(["alpha"]);
    const db = createDatabase(":memory:");
    const app = createRelayApp({ config: createTestConfig(reposRoot), db });
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValueOnce(new Error("Network offline"))
      .mockImplementation(async (input, init) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const headers = new Headers(init?.headers);
        headers.set("Tailscale-User-Login", "owner@example.com");
        return app.request(url, {
          method: init?.method ?? "GET",
          headers,
          body: init?.body,
          signal: init?.signal
        });
      });

    try {
      const user = userEvent.setup();
      render(<App />);

      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent(/Relay Server Unreachable/i);

      await user.click(screen.getByRole("button", { name: /retry/i }));

      await waitFor(() => {
        expect(screen.getByText("Connected")).toBeInTheDocument();
      });
      const healthCalls = fetchSpy.mock.calls.filter(([input]) =>
        String(input).includes("/api/health")
      );
      expect(healthCalls).toHaveLength(2);
    } finally {
      db.close();
    }
  });

  it("lets user select a repo, create a session, stream live SSE output, and reopen persisted history", async () => {
    const { db } = wireAppFetch("owner@example.com", { repos: ["alpha", "gomoku"] });
    try {
      const user = userEvent.setup();
      render(<App />);

      const repoSelect = await screen.findByLabelText(/repository/i);
      await waitFor(() => {
        expect(screen.getByRole("option", { name: "gomoku" })).toBeInTheDocument();
      });

      await user.selectOptions(repoSelect, "gomoku");
      await user.type(screen.getByLabelText(/session title/i), "Gomoku Review");
      await user.click(screen.getByRole("button", { name: /new session/i }));

      expect(await screen.findByRole("button", { name: /Gomoku Review/i })).toBeInTheDocument();

      const promptInput = screen.getByLabelText(/prompt/i);
      await user.type(promptInput, "Check win detector");
      await user.click(screen.getByRole("button", { name: /send/i }));

      expect(await screen.findByText("Check win detector")).toBeInTheDocument();
      await waitFor(() => {
        expect(screen.getByText(/\[gomoku\].*Check win detector/)).toBeInTheDocument();
        expect(screen.queryByText(/Assistant \(Streaming\)/i)).not.toBeInTheDocument();
      });

      // Simulate reload / reopen using the same underlying SQLite database
      cleanup();
      vi.restoreAllMocks();

      const { db: reopenedDb } = wireAppFetch("owner@example.com", {
        repos: ["alpha", "gomoku"],
        db
      });
      expect(reopenedDb).toBe(db);

      render(<App />);
      const savedSessionBtn = await screen.findByRole("button", { name: /Gomoku Review/i });
      await user.click(savedSessionBtn);

      expect(await screen.findByText("Check win detector")).toBeInTheDocument();
      await waitFor(() => {
        expect(screen.getByText(/\[gomoku\].*Check win detector/)).toBeInTheDocument();
        expect(screen.queryByText(/Assistant \(Streaming\)/i)).not.toBeInTheDocument();
      });
    } finally {
      db.close();
    }
  });

  it("displays a clear error banner when turn_error arrives from the runtime", async () => {
    const { db } = wireAppFetch("owner@example.com", { repos: ["english-app"] });
    try {
      const user = userEvent.setup();
      render(<App />);

      await waitFor(() => {
        expect(screen.getByRole("option", { name: "english-app" })).toBeInTheDocument();
      });

      await user.click(screen.getByRole("button", { name: /new session/i }));
      const promptInput = await screen.findByLabelText(/prompt/i);
      await user.type(promptInput, "Please run [[FORCE_ERROR]");
      await user.click(screen.getByRole("button", { name: /send/i }));

      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent(/FORCE_ERROR|Forced error/i);
    } finally {
      db.close();
    }
  });
});
