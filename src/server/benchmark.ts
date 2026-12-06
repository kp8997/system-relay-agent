import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { promisify } from "node:util";
import Database from "better-sqlite3";
import {
  percentile,
  type BenchmarkProbeResult,
  type BenchmarkRun,
  type BenchmarkUnit
} from "../shared/benchmark.js";

/**
 * Plan 36: the Monitor benchmark. A run times a fixed list of probes, one after another, and saves
 * the result. Probes never call a model, so a run costs no tokens. Each probe cleans up after
 * itself (scratch files, containers started with --rm) even when it fails.
 */

const execFileAsync = promisify(execFile);

/** What a probe returns: its measurements, or why it can't run here. */
export type ProbeOutcome = { samples: number[] } | { skipped: string };

export interface BenchmarkProbe {
  id: string;
  label: string;
  unit: BenchmarkUnit;
  better: "lower" | "higher";
  /** Whole-probe limit; past it the probe is recorded as an error and the suite moves on. */
  timeoutMs?: number;
  run(): Promise<ProbeOutcome>;
}

export interface BenchmarkStore {
  saveBenchmarkRun(run: BenchmarkRun): void;
  listBenchmarkRuns(limit: number): BenchmarkRun[];
  getBenchmarkRun(id: string): BenchmarkRun | null;
}

export interface BenchmarkRunnerOptions {
  store: BenchmarkStore;
  probes: readonly BenchmarkProbe[];
  /** True while agent turns are running; a run that sees one is flagged as measured under load. */
  isContended: () => boolean;
  relayStartedAt: string;
  buildSha: string | null;
  now?: () => Date;
}

export interface BenchmarkRunner {
  /** Starts a run in the background. Returns null when one is already running. */
  start(): BenchmarkRun | null;
  /** The run in progress, if any. */
  current(): BenchmarkRun | null;
  get(id: string): BenchmarkRun | null;
  list(limit: number): BenchmarkRun[];
  /** Resolves when the run in progress (if any) has finished; for tests and shutdown. */
  idle(): Promise<void>;
}

const DEFAULT_PROBE_TIMEOUT_MS = 60_000;

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${Math.round(ms / 1000)} s`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export function createBenchmarkRunner(options: BenchmarkRunnerOptions): BenchmarkRunner {
  const now = options.now ?? (() => new Date());
  let running: BenchmarkRun | null = null;
  let runningPromise: Promise<void> = Promise.resolve();

  async function execute(run: BenchmarkRun): Promise<void> {
    try {
      for (const probe of options.probes) {
        run.currentProbe = probe.label;
        if (options.isContended()) {
          run.contended = true;
        }
        const base = { id: probe.id, label: probe.label, unit: probe.unit, better: probe.better };
        let result: BenchmarkProbeResult;
        try {
          const outcome = await withTimeout(probe.run(), probe.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS, probe.label);
          if ("skipped" in outcome) {
            result = { ...base, status: "skipped", message: outcome.skipped, samples: [], p50: null, p95: null };
          } else {
            const samples = outcome.samples.map(round);
            result = {
              ...base,
              status: "ok",
              samples,
              p50: percentile(samples, 50),
              p95: percentile(samples, 95)
            };
          }
        } catch (error) {
          result = {
            ...base,
            status: "error",
            message: error instanceof Error ? error.message : String(error),
            samples: [],
            p50: null,
            p95: null
          };
        }
        run.results.push(result);
      }
      if (options.isContended()) {
        run.contended = true;
      }
      run.status = "done";
    } catch (error) {
      run.status = "failed";
      run.error = error instanceof Error ? error.message : String(error);
    } finally {
      run.currentProbe = null;
      run.finishedAt = now().toISOString();
      try {
        options.store.saveBenchmarkRun(run);
      } finally {
        running = null;
      }
    }
  }

  return {
    start() {
      if (running) {
        return null;
      }
      const run: BenchmarkRun = {
        id: randomUUID(),
        status: "running",
        startedAt: now().toISOString(),
        finishedAt: null,
        relayStartedAt: options.relayStartedAt,
        buildSha: options.buildSha,
        contended: options.isContended(),
        currentProbe: null,
        probeCount: options.probes.length,
        results: []
      };
      running = run;
      runningPromise = execute(run);
      return structuredClone(run);
    },
    current() {
      return running ? structuredClone(running) : null;
    },
    get(id) {
      if (running?.id === id) {
        return structuredClone(running);
      }
      return options.store.getBenchmarkRun(id);
    },
    list(limit) {
      return options.store.listBenchmarkRuns(limit);
    },
    idle() {
      return runningPromise;
    }
  };
}

// ---- Probes --------------------------------------------------------------------------------

async function timed(fn: () => unknown | Promise<unknown>): Promise<number> {
  const start = performance.now();
  await fn();
  return performance.now() - start;
}

/** Lets live streams and requests run between synchronous SQLite samples. */
function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function removeQuietly(...files: string[]): void {
  for (const file of files) {
    fs.rmSync(file, { force: true });
  }
}

/**
 * SQLite on the data volume, in a scratch database next to relay.db (same disk, same settings),
 * so the relay's own database is never touched.
 * - commit: one row per transaction, like every event the relay appends.
 * - read: a 200-row page by index, like an SSE replay.
 */
export function createSqliteProbes(dataDir: string): BenchmarkProbe[] {
  const withScratch = async <T>(fn: (db: Database.Database) => Promise<T>): Promise<T> => {
    fs.mkdirSync(dataDir, { recursive: true });
    const file = path.join(dataDir, `.benchmark-${randomUUID()}.db`);
    const db = new Database(file);
    try {
      db.pragma("journal_mode = WAL");
      db.exec(
        "CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, type TEXT NOT NULL, payload_json TEXT NOT NULL, created_at TEXT NOT NULL);" +
          "CREATE INDEX idx_events_session_id ON events(session_id, id);"
      );
      return await fn(db);
    } finally {
      db.close();
      removeQuietly(file, `${file}-wal`, `${file}-shm`);
    }
  };
  const payload = JSON.stringify({ delta: "x".repeat(400) });

  return [
    {
      id: "sqlite.commit",
      label: "SQLite commit (1 event)",
      unit: "ms",
      better: "lower",
      run: () =>
        withScratch(async (db) => {
          const insert = db.prepare(
            "INSERT INTO events (session_id, type, payload_json, created_at) VALUES (?, ?, ?, ?)"
          );
          const samples: number[] = [];
          for (let i = 0; i < 50; i += 1) {
            const start = performance.now();
            insert.run("bench", "assistant_delta", payload, new Date().toISOString());
            samples.push(performance.now() - start);
            await yieldToEventLoop();
          }
          return { samples };
        })
    },
    {
      id: "sqlite.read",
      label: "SQLite read (200 events)",
      unit: "ms",
      better: "lower",
      run: () =>
        withScratch(async (db) => {
          const insert = db.prepare(
            "INSERT INTO events (session_id, type, payload_json, created_at) VALUES (?, ?, ?, ?)"
          );
          db.transaction(() => {
            for (let i = 0; i < 5000; i += 1) {
              insert.run(`s${i % 10}`, "assistant_delta", payload, new Date().toISOString());
            }
          })();
          const page = db.prepare("SELECT * FROM events WHERE session_id = ? AND id > ? ORDER BY id LIMIT 200");
          const samples: number[] = [];
          for (let i = 0; i < 30; i += 1) {
            const start = performance.now();
            page.all(`s${i % 10}`, (i * 37) % 2500);
            samples.push(performance.now() - start);
            await yieldToEventLoop();
          }
          return { samples };
        })
    }
  ];
}

/** The document library's full-text search, on the relay's real index. */
export function createSearchProbe(search: (query: string) => unknown): BenchmarkProbe {
  return {
    id: "fts.search",
    label: "Document search",
    unit: "ms",
    better: "lower",
    run: async () => {
      const samples: number[] = [];
      for (const query of ["relay", "session", "sandbox", "docker", "test", "agent", "plan", "note", "task", "error"]) {
        samples.push(await timed(() => search(query)));
        await yieldToEventLoop();
      }
      return { samples };
    }
  };
}

const DISK_TEST_BYTES = 64 * 1024 * 1024;

/** Write throughput with fsync: writes 64 MB to a hidden scratch file in `dir`, then deletes it. */
export function createDiskWriteProbe(id: string, label: string, dir: string): BenchmarkProbe {
  return {
    id,
    label,
    unit: "MB/s",
    better: "higher",
    run: async () => {
      if (!fs.existsSync(dir)) {
        return { skipped: `${dir} does not exist` };
      }
      const chunk = Buffer.alloc(1024 * 1024, 0x5a);
      const samples: number[] = [];
      for (let i = 0; i < 3; i += 1) {
        const file = path.join(dir, `.relay-benchmark-${randomUUID()}.tmp`);
        try {
          const ms = await timed(async () => {
            const handle = await fs.promises.open(file, "w");
            try {
              for (let written = 0; written < DISK_TEST_BYTES; written += chunk.length) {
                await handle.write(chunk);
              }
              await handle.sync();
            } finally {
              await handle.close();
            }
          });
          samples.push(DISK_TEST_BYTES / (1024 * 1024) / (ms / 1000));
        } finally {
          removeQuietly(file);
        }
      }
      return { samples };
    }
  };
}

/** The repo with the most tracked files, judged by the size of its git index. */
export function largestRepo(reposRoot: string): string | null {
  let best: { dir: string; size: number } | null = null;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(reposRoot, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(reposRoot, entry.name);
    try {
      const size = fs.statSync(path.join(dir, ".git", "index")).size;
      if (!best || size > best.size) best = { dir, size };
    } catch {
      // Not a git repo with an index.
    }
  }
  return best?.dir ?? null;
}

export function createGitStatusProbe(reposRoot: string): BenchmarkProbe {
  return {
    id: "git.status",
    label: "git status (largest repo)",
    unit: "ms",
    better: "lower",
    run: async () => {
      const repo = largestRepo(reposRoot);
      if (!repo) {
        return { skipped: "No git repositories in the workspace" };
      }
      const samples: number[] = [];
      for (let i = 0; i < 3; i += 1) {
        samples.push(
          await timed(() =>
            execFileAsync("git", ["status", "--porcelain"], {
              cwd: repo,
              env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" },
              timeout: 30_000,
              maxBuffer: 64 * 1024 * 1024
            })
          )
        );
      }
      return { samples };
    }
  };
}

/**
 * Start-up cost of a sandbox: `docker run --rm` of the sandbox image running `true`, with no
 * network. It doesn't start an agent, so it's a floor for the first turn of a session.
 */
export function createSandboxStartProbe(docker: { bin: string; image: string } | null): BenchmarkProbe {
  return {
    id: "sandbox.coldStart",
    label: "Sandbox start",
    unit: "ms",
    better: "lower",
    timeoutMs: 120_000,
    run: async () => {
      if (!docker) {
        return { skipped: "Sandboxes only run in docker-acp mode" };
      }
      const samples: number[] = [];
      for (let i = 0; i < 3; i += 1) {
        samples.push(
          await timed(() =>
            execFileAsync(
              docker.bin,
              ["run", "--rm", "--network=none", "--entrypoint", "true", docker.image],
              { timeout: 60_000 }
            )
          )
        );
      }
      return { samples };
    }
  };
}

export interface DefaultProbeOptions {
  dataDir: string;
  workspaceDir: string;
  reposRoot: string;
  searchDocuments: (query: string) => unknown;
  docker: { bin: string; image: string } | null;
}

export function createDefaultProbes(options: DefaultProbeOptions): BenchmarkProbe[] {
  return [
    ...createSqliteProbes(options.dataDir),
    createSearchProbe(options.searchDocuments),
    createDiskWriteProbe("disk.data", "Disk write (data volume)", options.dataDir),
    createDiskWriteProbe("disk.workspace", "Disk write (workspace)", options.workspaceDir),
    createGitStatusProbe(options.reposRoot),
    createSandboxStartProbe(options.docker)
  ];
}
