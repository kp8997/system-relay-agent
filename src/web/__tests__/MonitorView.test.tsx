// @vitest-environment jsdom
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRelayApp, type RelayAppDependencies } from "../../server/app.js";
import { loadAdbConfig, loadStorageConfig, type ServerConfig } from "../../server/config.js";
import { createFsObjectStore, type ObjectStore } from "../../server/storage/objectStore.js";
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

function wire(
  objectStore: ObjectStore | null = null,
  extraConfig: Partial<ServerConfig> = {},
  extraDeps: Partial<RelayAppDependencies> = {}
) {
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
    runtimeMode: "fake-acp",
    ...extraConfig
  } as ServerConfig;
  const app = createRelayApp({
    config: objectStore ? { ...config, storage: { ...loadStorageConfig({}), backend: "fs" } } : config,
    db,
    serverMetrics: { snapshot: async () => snapshot },
    objectStore,
    ...extraDeps
  });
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

  it("avoids horizontal min-width overflow on Services table, keeps CPU/Memory nowrap, and nests inline status on mobile", async () => {
    const { db } = wire();
    try {
      window.localStorage.setItem("relay.appTab", "monitor");
      render(<App />);

      const services = await screen.findByRole("region", { name: "Services" });
      const table = within(services).getByRole("table");
      expect(table.className).not.toContain("min-w-[28rem]");

      const rows = within(services).getAllByRole("row");
      const headers = within(rows[0]!).getAllByRole("columnheader");
      expect(headers).toHaveLength(4);
      const statusHeader = headers[3]!;
      expect(statusHeader).toHaveTextContent("Status");
      expect(statusHeader.className).toContain("hidden");
      expect(statusHeader.className).toContain("sm:table-cell");

      for (const row of rows.slice(1)) {
        const cells = row.querySelectorAll("td");
        expect(cells).toHaveLength(4);
        const containerCell = cells[0]!;
        const cpuCell = cells[1]!;
        const memoryCell = cells[2]!;
        const statusCell = cells[3]!;

        expect(containerCell.className).toContain("w-full");
        expect(containerCell.className).toContain("max-w-0");
        const mobileStatus = containerCell.querySelector(".sm\\:hidden");
        expect(mobileStatus).not.toBeNull();
        expect(mobileStatus).toHaveTextContent("Up 2 days");

        expect(cpuCell.className).toContain("whitespace-nowrap");
        expect(memoryCell.className).toContain("whitespace-nowrap");

        expect(statusCell.className).toContain("hidden");
        expect(statusCell.className).toContain("sm:table-cell");
        expect(statusCell).toHaveTextContent("Up 2 days");
      }
    } finally {
      db.close();
    }
  });
});

describe("Backups card", () => {
  it("says backups are off when no storage is configured", async () => {
    const { db } = wire();
    try {
      window.localStorage.setItem("relay.appTab", "monitor");
      render(<App />);
      const card = await screen.findByRole("region", { name: "Backups" });
      expect(await within(card).findByText(/Backups are off/)).toBeInTheDocument();
      expect(within(card).queryByRole("button", { name: "Back up now" })).toBeNull();
    } finally {
      db.close();
    }
  });

  it("shows the last backup and runs another one on Back up now", async () => {
    const bucket = fs.mkdtempSync(path.join(os.tmpdir(), "relay-bucket-"));
    tempDirs.push(bucket);
    const { db, fetchSpy } = wire(createFsObjectStore(bucket));
    try {
      const user = userEvent.setup();
      window.localStorage.setItem("relay.appTab", "monitor");
      render(<App />);
      const card = await screen.findByRole("region", { name: "Backups" });
      // The relay catches up on a missing backup at start.
      expect(await within(card).findByText(bucket)).toBeInTheDocument();
      const button = await within(card).findByRole("button", { name: "Back up now" }, { timeout: 5000 });
      expect(within(card).queryByText("None yet")).toBeNull();

      await user.click(button);
      expect(
        fetchSpy.mock.calls.some(
          ([input, init]) => String(input).includes("/api/storage/backup-now") && init?.method === "POST"
        )
      ).toBe(true);
      // Finished: the button is back once the fast poll sees the job done.
      expect(await within(card).findByRole("button", { name: "Back up now" }, { timeout: 5000 })).toBeEnabled();
    } finally {
      db.close();
    }
    // Two 5 s waits above: the test's own limit must cover both, or a slow CI runner times it out.
  }, 20_000);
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

describe("Allowed hosts card (plan 23 B2)", () => {
  it("lists hosts allowed for a repo and removes one", async () => {
    const { db } = wire();
    try {
      const session = db.createSession({ title: "t", repoName: "alpha", mode: "execute" });
      const approval = db.createApproval({
        sessionId: session.id,
        toolName: "network",
        tier: 1,
        title: "Allow network access to docs.example.dev?",
        detail: { kind: "network_host", host: "docs.example.dev", repoGrant: { repoName: "alpha", host: "docs.example.dev" } }
      });
      db.resolveApproval(session.id, approval.id, "approve_repo");

      const user = userEvent.setup();
      window.localStorage.setItem("relay.appTab", "monitor");
      render(<App />);
      const card = await screen.findByRole("region", { name: "Allowed hosts" });
      expect(await within(card).findByText("docs.example.dev")).toBeInTheDocument();
      await user.click(within(card).getByRole("button", { name: "Remove docs.example.dev for alpha" }));
      expect(await within(card).findByText(/None yet/)).toBeInTheDocument();
      expect(db.hasEgressHostGrant("alpha", "docs.example.dev")).toBe(false);
    } finally {
      db.close();
    }
  });
});

describe("Relay access card (plan 28 C)", () => {
  it("lists .env admin repos and DB-granted repos and lets the user revoke DB grants", async () => {
    const { db } = wire(null, {
      broker: { socketPath: "/tmp/unused-broker.sock", secret: "s", adminRepos: ["system-relay-agent"] }
    });
    try {
      const session = db.createSession({ title: "t", repoName: "alpha", mode: "execute" });
      const approval = db.createApproval({
        sessionId: session.id,
        toolName: "relay_broker",
        tier: 2,
        title: "Allow relay-wide diagnostics access?",
        detail: {
          kind: "relay_broker",
          scope: "admin_read",
          sessionGrant: "broker:admin_read",
          repoGrant: { repoName: "alpha", scope: "admin_read" }
        }
      });
      db.resolveApproval(session.id, approval.id, "approve_repo");

      const user = userEvent.setup();
      window.localStorage.setItem("relay.appTab", "monitor");
      render(<App />);
      const card = await screen.findByRole("region", { name: "Relay access" });
      expect(await within(card).findByText("system-relay-agent")).toBeInTheDocument();
      expect(within(card).getByText("from .env")).toBeInTheDocument();
      expect(within(card).getByText("alpha")).toBeInTheDocument();
      await user.click(within(card).getByRole("button", { name: "Remove admin_read for alpha" }));
      expect(within(card).queryByText("alpha")).toBeNull();
      expect(db.hasBrokerGrant("alpha", "admin_read")).toBe(false);
    } finally {
      db.close();
    }
  });
});

describe("Google Drive card (plan 29)", () => {
  it("shows unconfigured guidance when GOOGLE_DRIVE_* keys are absent and tests connection when configured", async () => {
    const { db } = wire();
    try {
      window.localStorage.setItem("relay.appTab", "monitor");
      render(<App />);
      const card = await screen.findByRole("region", { name: "Google Drive" });
      expect(await within(card).findByText(/Not configured/)).toBeInTheDocument();
    } finally {
      db.close();
    }
    cleanup();

    const prevEnv = { ...process.env };
    process.env.GOOGLE_DRIVE_CLIENT_ID = "cid";
    process.env.GOOGLE_DRIVE_CLIENT_SECRET = "sec";
    process.env.GOOGLE_DRIVE_REFRESH_TOKEN = "rt";
    delete process.env.GOOGLE_DRIVE_FOLDER_ID;
    const { db: db2 } = wire(null, {}, {
      driveFetch: (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "https://oauth2.googleapis.com/token") {
          return new Response(JSON.stringify({ access_token: "ya29", expires_in: 3600 }), { status: 200 });
        }
        if (url.startsWith("https://www.googleapis.com/drive/v3/files?q=")) {
          return new Response(JSON.stringify({ files: [{ id: "f-media", webViewLink: "https://drive.google.com/drive/folders/f-media" }] }), { status: 200 });
        }
        return new Response(
          JSON.stringify({ id: "f-media", name: "agent-media", webViewLink: "https://drive.google.com/drive/folders/f-media", trashed: false }),
          { status: 200 }
        );
      }) as typeof fetch
    });
    try {
      const user = userEvent.setup();
      window.localStorage.setItem("relay.appTab", "monitor");
      render(<App />);
      const card = await screen.findByRole("region", { name: "Google Drive" });
      const testBtn = await within(card).findByRole("button", { name: "Test connection" });
      await user.click(testBtn);
      const link = await within(card).findByRole("link", { name: "agent-media" });
      expect(link).toHaveAttribute("href", "https://drive.google.com/drive/folders/f-media");
    } finally {
      process.env = prevEnv;
      db2.close();
    }
  });
});

describe("ADB status card and Usage/Audit History tabs (Plan 32)", () => {
  it("renders Oracle Autonomous AI DB card and switches to Usage History tab", async () => {
    const { db } = wire(null, {
      adb: loadAdbConfig({ ADB_BACKEND: "memory" })
    });
    try {
      const user = userEvent.setup();
      window.localStorage.setItem("relay.appTab", "monitor");
      render(<App />);

      const adbCard = await screen.findByRole("region", { name: "Oracle Autonomous AI DB & Second Brain" });
      expect(await within(adbCard).findByText("RELAY_EMBED_MODEL")).toBeInTheDocument();
      expect(within(adbCard).getByRole("meter", { name: "ADB 20 GiB free-tier budget" })).toBeInTheDocument();
      // Brain index jobs are reported on this card, not on the Backups card.
      expect(within(adbCard).getByText("Index jobs")).toBeInTheDocument();
      // Start-up indexing may still be queued when the card first loads (slow CI), so accept
      // either state; what matters is that the jobs row is on this card.
      expect(within(adbCard).getByText(/^(Idle|\d+ running · \d+ queued)/)).toBeInTheDocument();

      await user.click(within(adbCard).getByRole("button", { name: "Test connection" }));
      expect(await within(adbCard).findByText(/ADB connection check: ok/i)).toBeInTheDocument();

      await user.click(screen.getByRole("tab", { name: "Usage History" }));
      expect(await screen.findByRole("region", { name: "Usage History" })).toBeInTheDocument();
      expect(screen.getByRole("region", { name: "Audit History" })).toBeInTheDocument();
    } finally {
      db.close();
    }
  });
});
