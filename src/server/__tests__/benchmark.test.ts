import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createRelayApp } from "../app.js";
import {
  createBenchmarkRunner,
  createDiskWriteProbe,
  createGitStatusProbe,
  createSandboxStartProbe,
  createSearchProbe,
  createSqliteProbes,
  largestRepo,
  type BenchmarkProbe
} from "../benchmark.js";
import type { ServerConfig } from "../config.js";
import { createDatabase, type RelayDatabase } from "../db.js";
import { improvementRatio, percentile, type BenchmarkRun } from "../../shared/benchmark.js";

const tempDirs: string[] = [];
const databases: RelayDatabase[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-bench-"));
  tempDirs.push(dir);
  return dir;
}

function memoryDb(): RelayDatabase {
  const db = createDatabase(":memory:");
  databases.push(db);
  return db;
}

afterEach(() => {
  for (const db of databases.splice(0)) db.close();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function probe(id: string, run: BenchmarkProbe["run"], extra: Partial<BenchmarkProbe> = {}): BenchmarkProbe {
  return { id, label: id, unit: "ms", better: "lower", run, ...extra };
}

describe("benchmark math", () => {
  it("takes nearest-rank percentiles", () => {
    expect(percentile([], 50)).toBeNull();
    expect(percentile([5, 1, 3], 50)).toBe(3);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 95)).toBe(10);
    expect(percentile([1, 2, 3, 4], 50)).toBe(2);
  });

  it("reports improvement as positive whatever the unit", () => {
    expect(improvementRatio(80, 100, "lower")).toBeCloseTo(0.2);
    expect(improvementRatio(120, 100, "lower")).toBeCloseTo(-0.2);
    expect(improvementRatio(120, 100, "higher")).toBeCloseTo(0.2);
    expect(improvementRatio(null, 100, "lower")).toBeNull();
  });
});

describe("benchmark runner", () => {
  it("runs probes in order, keeps going past skips and failures, and saves the run", async () => {
    const db = memoryDb();
    const order: string[] = [];
    const runner = createBenchmarkRunner({
      store: db,
      relayStartedAt: "2026-12-06T00:00:00.000Z",
      buildSha: null,
      isContended: () => false,
      probes: [
        probe("a", async () => (order.push("a"), { samples: [3, 1, 2] })),
        probe("b", async () => (order.push("b"), { skipped: "no docker" })),
        probe("c", async () => {
          order.push("c");
          throw new Error("boom");
        }),
        probe("d", () => new Promise(() => undefined), { timeoutMs: 20 })
      ]
    });

    const started = runner.start();
    expect(started?.status).toBe("running");
    expect(runner.start()).toBeNull();
    await runner.idle();

    expect(order).toEqual(["a", "b", "c"]);
    const run = runner.get(started!.id)!;
    expect(run.status).toBe("done");
    expect(run.currentProbe).toBeNull();
    expect(run.results.map((r) => [r.id, r.status, r.p50, r.message ?? null])).toEqual([
      ["a", "ok", 2, null],
      ["b", "skipped", null, "no docker"],
      ["c", "error", null, "boom"],
      ["d", "error", null, "d timed out after 0 s"]
    ]);
    expect(runner.current()).toBeNull();
    expect(db.listBenchmarkRuns(10).map((r) => r.id)).toEqual([run.id]);
    expect(runner.start()).not.toBeNull();
    await runner.idle();
  });

  it("flags a run as contended when an agent turn runs during it", async () => {
    let busy = false;
    const runner = createBenchmarkRunner({
      store: memoryDb(),
      relayStartedAt: "x",
      buildSha: "abc123",
      isContended: () => busy,
      probes: [probe("a", async () => ((busy = true), { samples: [1] })), probe("b", async () => ({ samples: [1] }))]
    });
    const run = runner.start()!;
    expect(run.contended).toBe(false);
    await runner.idle();
    expect(runner.get(run.id)).toMatchObject({ contended: true, buildSha: "abc123" });
  });

  it("keeps only the newest 50 runs", () => {
    const db = memoryDb();
    for (let i = 0; i < 55; i += 1) {
      const run: BenchmarkRun = {
        id: `run-${i}`,
        status: "done",
        startedAt: new Date(Date.UTC(2026, 11, 1, 0, i)).toISOString(),
        finishedAt: null,
        relayStartedAt: "x",
        buildSha: null,
        contended: false,
        currentProbe: null,
        probeCount: 0,
        results: []
      };
      db.saveBenchmarkRun(run);
    }
    const runs = db.listBenchmarkRuns(100);
    expect(runs).toHaveLength(50);
    expect(runs[0]?.id).toBe("run-54");
    expect(db.getBenchmarkRun("run-0")).toBeNull();
  });
});

describe("benchmark probes", () => {
  it("measures SQLite in a scratch database and leaves nothing behind", async () => {
    const dir = tempDir();
    for (const sqliteProbe of createSqliteProbes(dir)) {
      const outcome = await sqliteProbe.run();
      expect("samples" in outcome && outcome.samples.length).toBeGreaterThan(0);
    }
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("measures disk writes and deletes the scratch file", async () => {
    const dir = tempDir();
    const outcome = await createDiskWriteProbe("disk.x", "Disk", dir).run();
    expect("samples" in outcome && outcome.samples.every((mbps) => mbps > 0)).toBe(true);
    expect(fs.readdirSync(dir)).toEqual([]);
    expect(await createDiskWriteProbe("disk.y", "Disk", path.join(dir, "missing")).run()).toEqual({
      skipped: expect.stringContaining("does not exist")
    });
  });

  it("runs git status on the repo with the biggest index", async () => {
    const root = tempDir();
    for (const [name, files] of [
      ["small", 1],
      ["big", 20]
    ] as const) {
      const repo = path.join(root, name);
      fs.mkdirSync(repo);
      execFileSync("git", ["init", "-q"], { cwd: repo });
      for (let i = 0; i < files; i += 1) fs.writeFileSync(path.join(repo, `f${i}.txt`), `${i}`);
      execFileSync("git", ["add", "."], { cwd: repo });
    }
    expect(largestRepo(root)).toBe(path.join(root, "big"));
    const outcome = await createGitStatusProbe(root).run();
    expect("samples" in outcome && outcome.samples).toHaveLength(3);
    expect(await createGitStatusProbe(tempDir()).run()).toEqual({ skipped: "No git repositories in the workspace" });
  });

  it("times document search and skips the sandbox outside docker-acp", async () => {
    const queries: string[] = [];
    const outcome = await createSearchProbe((query) => queries.push(query)).run();
    expect(queries).toHaveLength(10);
    expect("samples" in outcome && outcome.samples).toHaveLength(10);
    expect(await createSandboxStartProbe(null).run()).toEqual({ skipped: "Sandboxes only run in docker-acp mode" });
  });
});

describe("benchmark routes", () => {
  const owner = { "Tailscale-User-Login": "owner@example.com" };
  const config = {
    host: "127.0.0.1",
    port: 8787,
    dbPath: ":memory:",
    reposRoot: "./workspace/repos",
    auth: { allowedTailscaleUser: "owner@example.com", isProduction: false, devAuthBypass: false, devAuthUser: "dev@local" },
    runtimeMode: "fake-acp"
  } as ServerConfig;

  it("starts a run, refuses a second one, then lists and returns it", async () => {
    const db = memoryDb();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const benchmarkRunner = createBenchmarkRunner({
      store: db,
      relayStartedAt: "2026-12-06T00:00:00.000Z",
      buildSha: null,
      isContended: () => false,
      probes: [probe("a", async () => (await gate, { samples: [4] }))]
    });
    const app = createRelayApp({ config, db, benchmarkRunner });

    expect((await app.request("/api/benchmarks", { method: "POST" })).status).toBe(401);
    const started = await app.request("/api/benchmarks", { method: "POST", headers: owner });
    expect(started.status).toBe(202);
    const { run } = (await started.json()) as { run: BenchmarkRun };
    expect((await app.request("/api/benchmarks", { method: "POST", headers: owner })).status).toBe(409);

    const listedWhileRunning = (await (await app.request("/api/benchmarks", { headers: owner })).json()) as {
      runs: BenchmarkRun[];
    };
    expect(listedWhileRunning.runs.map((r) => [r.id, r.status])).toEqual([[run.id, "running"]]);

    release();
    await benchmarkRunner.idle();
    const finished = (await (await app.request(`/api/benchmarks/${run.id}`, { headers: owner })).json()) as BenchmarkRun;
    expect(finished.status).toBe("done");
    expect(finished.results[0]?.p50).toBe(4);
    expect((await app.request("/api/benchmarks/nope", { headers: owner })).status).toBe(404);
  });
});
