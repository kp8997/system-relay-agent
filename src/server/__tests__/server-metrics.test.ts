import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createRelayApp } from "../app.js";
import type { ServerConfig } from "../config.js";
import { createDatabase } from "../db.js";
import { createServerMetricsCollector, readDisks, type DockerGet } from "../serverMetrics.js";
import type { ServerMetricsResponse } from "../../shared/serverMetrics.js";

function fakeProc(cpuLine: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-proc-"));
  fs.writeFileSync(path.join(dir, "stat"), `${cpuLine}\ncpu0 1 2 3 4\n`);
  fs.writeFileSync(path.join(dir, "uptime"), "93784.52 180000.10\n");
  fs.writeFileSync(path.join(dir, "loadavg"), "0.50 0.25 0.10 1/700 4242\n");
  fs.writeFileSync(
    path.join(dir, "meminfo"),
    ["MemTotal:       20000000 kB", "MemFree:         1000000 kB", "MemAvailable:   15000000 kB", "SwapTotal:       2000000 kB", "SwapFree:        1500000 kB"].join("\n")
  );
  return dir;
}

describe("server metrics collector", () => {
  it("reads host memory, swap, load and uptime, and CPU as a delta between snapshots", async () => {
    const procRoot = fakeProc("cpu  100 0 100 800 0 0 0 0 0 0");
    let clock = 0;
    const collector = createServerMetricsCollector({
      procRoot,
      disks: [{ label: "Workspace", path: os.tmpdir() }, { label: "Same disk", path: os.tmpdir() }],
      dockerGet: null,
      now: () => clock
    });

    const first = await collector.snapshot();
    expect(first.host.cpuPercent).toBeNull();
    expect(first.host.uptimeSeconds).toBe(93784);
    expect(first.host.loadAverage).toEqual([0.5, 0.25, 0.1]);
    expect(first.host.memory).toEqual({
      totalBytes: 20000000 * 1024,
      availableBytes: 15000000 * 1024,
      usedBytes: 5000000 * 1024
    });
    expect(first.host.swap).toEqual({ totalBytes: 2000000 * 1024, usedBytes: 500000 * 1024 });
    expect(first.disks.map((disk) => disk.label)).toEqual(["Workspace"]);
    expect(first.containers).toEqual({ available: false, reason: expect.any(String) });

    // 100 more busy ticks out of 200 more total ticks → 50%.
    fs.writeFileSync(path.join(procRoot, "stat"), "cpu  150 0 150 900 0 0 0 0 0 0\n");
    clock = 1000;
    expect((await collector.snapshot()).host.cpuPercent).toBeNull(); // still cached
    clock = 5000;
    expect((await collector.snapshot()).host.cpuPercent).toBe(50);
  });

  it("lists running containers by memory, without reclaimable page cache, with CPU from the previous sample", async () => {
    let tick = 0;
    const dockerGet: DockerGet = async (apiPath) => {
      if (apiPath === "/containers/json") {
        return [
          { Id: "aaaaaaaaaaaaaaaa", Names: ["/system-relay-app"], Image: "system-relay-app:latest", Status: "Up 2 days" },
          { Id: "bbbbbbbbbbbbbbbb", Names: ["/system-relay-proxy"], Image: "system-relay-proxy:latest", Status: "Up 2 days" }
        ];
      }
      const isApp = apiPath.includes("aaaa");
      return {
        cpu_stats: {
          cpu_usage: { total_usage: (isApp ? 500 : 100) * tick },
          system_cpu_usage: 10000 * tick,
          online_cpus: 4
        },
        precpu_stats: {},
        memory_stats: {
          usage: isApp ? 300 : 50,
          limit: 512,
          stats: { inactive_file: isApp ? 100 : 0 }
        }
      };
    };
    let clock = 0;
    const collector = createServerMetricsCollector({ procRoot: fakeProc("cpu  1 0 1 8"), disks: [], dockerGet, now: () => clock });

    tick = 1;
    const first = await collector.snapshot();
    expect(first.containers.available).toBe(true);
    if (!first.containers.available) return;
    expect(first.containers.items.map((item) => [item.name, item.memoryUsedBytes, item.cpuPercent])).toEqual([
      ["system-relay-app", 200, null],
      ["system-relay-proxy", 50, null]
    ]);

    tick = 2;
    clock = 10_000;
    const second = (await collector.snapshot()).containers;
    if (!second.available) throw new Error("expected containers");
    // 500 / 10000 of all 4 cores → 20% of one core.
    expect(second.items[0]).toMatchObject({ id: "aaaaaaaaaaaa", cpuPercent: 20, memoryLimitBytes: 512 });
    expect(second.items[1]!.cpuPercent).toBe(4);
  });

  it("reports Docker as unavailable instead of failing the snapshot", async () => {
    const collector = createServerMetricsCollector({
      procRoot: fakeProc("cpu  1 0 1 8"),
      disks: [],
      dockerGet: async () => {
        throw new Error("connect EACCES /var/run/docker.sock");
      }
    });
    expect((await collector.snapshot()).containers).toEqual({
      available: false,
      reason: "connect EACCES /var/run/docker.sock"
    });
  });
});

describe("GET /api/server-metrics", () => {
  it("serves the collector's snapshot to the signed-in owner", async () => {
    const db = createDatabase(":memory:");
    const snapshot: ServerMetricsResponse = {
      sampledAt: "2026-11-29T00:00:00.000Z",
      host: { uptimeSeconds: 1, cpuCount: 4, cpuPercent: 12, loadAverage: [1, 1, 1], memory: null, swap: null },
      disks: [],
      containers: { available: false, reason: "none" }
    };
    const config: ServerConfig = {
      host: "127.0.0.1",
      port: 8787,
      dbPath: ":memory:",
      reposRoot: "./workspace/repos",
      auth: { allowedTailscaleUser: "owner@example.com", isProduction: false, devAuthBypass: false, devAuthUser: "dev@local" },
      runtimeMode: "fake-acp"
    } as ServerConfig;
    try {
      const app = createRelayApp({ config, db, serverMetrics: { snapshot: async () => snapshot } });
      const denied = await app.request("/api/server-metrics");
      expect(denied.status).toBe(401);
      const response = await app.request("/api/server-metrics", {
        headers: { "Tailscale-User-Login": "owner@example.com" }
      });
      expect(response.status).toBe(200);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      await expect(response.json()).resolves.toEqual(snapshot);
    } finally {
      db.close();
    }
  });
});

describe("disk list", () => {
  it("shows one disk once even when its free space changes between the two reads", () => {
    const real = fs.statfsSync;
    let calls = 0;
    // The second read sees 100 fewer free blocks, as when another process writes meanwhile.
    const spy = (target: fs.PathLike) => {
      const stats = real(target);
      calls += 1;
      return calls === 1 ? stats : { ...stats, bfree: stats.bfree - 100, bavail: stats.bavail - 100 };
    };
    (fs as { statfsSync: unknown }).statfsSync = spy;
    try {
      expect(
        readDisks([
          { label: "Workspace", path: os.tmpdir() },
          { label: "Same disk", path: os.tmpdir() }
        ]).map((disk) => disk.label)
      ).toEqual(["Workspace"]);
    } finally {
      (fs as { statfsSync: unknown }).statfsSync = real;
    }
  });
});

