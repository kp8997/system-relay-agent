// @vitest-environment jsdom
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRelayApp } from "../../server/app.js";
import type { ServerConfig } from "../../server/config.js";
import { createDatabase } from "../../server/db.js";
import type { ServerMetricsResponse } from "../../shared/serverMetrics.js";
import { App } from "../App";
import { formatBytes, formatUptime } from "../MonitorView";

const GiB = 1024 ** 3;

const snapshot: ServerMetricsResponse = {
  sampledAt: "2026-11-30T03:00:00.000Z",
  host: {
    uptimeSeconds: 3 * 86400 + 4 * 3600,
    cpuCount: 4,
    cpuPercent: 37,
    loadAverage: [0.42, 0.3, 0.25],
    memory: { totalBytes: 24 * GiB, availableBytes: 6 * GiB, usedBytes: 18 * GiB },
    swap: { totalBytes: 0, usedBytes: 0 }
  },
  disks: [{ label: "Workspace", path: "/srv/agent-workspace", totalBytes: 100 * GiB, usedBytes: 95 * GiB, availableBytes: 5 * GiB }],
  containers: {
    available: true,
    items: [
      { id: "aaaaaaaaaaaa", name: "system-relay-app", image: "relay:latest", status: "Up 2 days", cpuPercent: 12.5, memoryUsedBytes: 2 * GiB, memoryLimitBytes: null },
      { id: "bbbbbbbbbbbb", name: "system-relay-proxy", image: "proxy:latest", status: "Up 2 days", cpuPercent: null, memoryUsedBytes: null, memoryLimitBytes: null }
    ]
  }
};

const tempDirs: string[] = [];

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.localStorage.clear();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function wire() {
  const reposRoot = fs.mkdtempSync(path.join(os.tmpdir(), "relay-monitor-"));
  tempDirs.push(reposRoot);
  fs.mkdirSync(path.join(reposRoot, "alpha", ".git"), { recursive: true });
  const db = createDatabase(":memory:");
  const config = {
    host: "127.0.0.1",
    port: 8787,
    dbPath: ":memory:",
    reposRoot,
    auth: { allowedTailscaleUser: "owner@example.com", isProduction: false, devAuthBypass: false, devAuthUser: "dev@local" },
    runtimeMode: "fake-acp"
  } as ServerConfig;
  const app = createRelayApp({ config, db, serverMetrics: { snapshot: async () => snapshot } });
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(init?.headers);
    headers.set("Tailscale-User-Login", "owner@example.com");
    return app.request(url, { method: init?.method ?? "GET", headers, body: init?.body, signal: init?.signal });
  });
  return { db, fetchSpy };
}

describe("Monitor tab", () => {
  it("switches from Agent to Monitor, shows host, storage and services, and back without losing the workspace", async () => {
    const { db, fetchSpy } = wire();
    try {
      const user = userEvent.setup();
      render(<App />);

      const tabs = await screen.findByRole("navigation", { name: "App sections" });
      expect(within(tabs).getByRole("button", { name: "Agent" })).toHaveAttribute("aria-current", "page");
      expect(await screen.findByRole("button", { name: "New conversation" })).toBeInTheDocument();
      expect(fetchSpy.mock.calls.some(([input]) => String(input).includes("/api/server-metrics"))).toBe(false);

      await user.click(within(tabs).getByRole("button", { name: "Monitor" }));

      expect(await screen.findByRole("meter", { name: "CPU" })).toHaveAttribute("aria-valuenow", "37");
      expect(screen.getByRole("meter", { name: "Memory" })).toHaveAttribute("aria-valuenow", "75");
      expect(screen.getByText("18.0 GiB / 24.0 GiB")).toBeInTheDocument();
      // Swap with no size is hidden rather than shown as an empty bar.
      expect(screen.queryByRole("meter", { name: "Swap" })).not.toBeInTheDocument();
      expect(screen.getByRole("meter", { name: "Workspace" })).toHaveAttribute("aria-valuenow", "95");
      expect(screen.getByText("3d 4h")).toBeInTheDocument();

      const services = screen.getByRole("region", { name: "Services" });
      const rows = within(services).getAllByRole("row");
      expect(rows[1]).toHaveTextContent("system-relay-app");
      expect(rows[1]).toHaveTextContent("12.5%");
      // No container limit → share of host memory.
      expect(rows[1]).toHaveTextContent("2.0 GiB · 8%");
      expect(rows[2]).toHaveTextContent("—");

      // The agent workspace is hidden, not unmounted.
      expect(screen.queryByRole("button", { name: "New conversation" })).toBeNull();
      expect(screen.getByRole("button", { name: "New conversation", hidden: true })).toBeInTheDocument();
      await user.click(within(tabs).getByRole("button", { name: "Agent" }));
      expect(screen.getByRole("button", { name: "New conversation" })).toBeVisible();
      expect(screen.queryByRole("region", { name: "Services" })).not.toBeInTheDocument();
      expect(window.localStorage.getItem("relay.appTab")).toBe("agent");
    } finally {
      db.close();
    }
  });
});

describe("monitor formatting", () => {
  it("formats bytes and uptime compactly", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1536)).toBe("1.5 KiB");
    expect(formatBytes(200 * GiB)).toBe("200 GiB");
    expect(formatUptime(59 * 60)).toBe("59m");
    expect(formatUptime(5 * 3600 + 60)).toBe("5h 1m");
  });
});
