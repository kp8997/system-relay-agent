// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRelayApp } from "../../server/app.js";
import type { ServerConfig } from "../../server/config.js";
import { createDatabase } from "../../server/db.js";
import { App } from "../App";

function createTestConfig(): ServerConfig {
  return {
    host: "127.0.0.1",
    port: 8787,
    dbPath: ":memory:",
    auth: {
      allowedTailscaleUser: "owner@example.com",
      isProduction: false,
      devAuthBypass: false,
      devAuthUser: "dev@local.tailnet"
    },
    runtimeMode: "fake-acp"
  };
}

function wireAppFetch(tailscaleUser?: string) {
  const db = createDatabase(":memory:");
  const app = createRelayApp({ config: createTestConfig(), db });

  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(init?.headers);
    if (tailscaleUser) {
      headers.set("Tailscale-User-Login", tailscaleUser);
    }
    return app.request(url, { method: init?.method ?? "GET", headers });
  });

  return { db, spy };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Relay PWA Shell against Relay API contract", () => {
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
    const db = createDatabase(":memory:");
    const app = createRelayApp({ config: createTestConfig(), db });
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValueOnce(new Error("Network offline"))
      .mockImplementationOnce(async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        return app.request(url, {
          headers: { "Tailscale-User-Login": "owner@example.com" }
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
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    } finally {
      db.close();
    }
  });
});
