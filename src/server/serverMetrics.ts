import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import type {
  ContainerMetrics,
  ContainerMetricsResult,
  DiskUsage,
  HostMetrics,
  ServerMetricsResponse
} from "../shared/serverMetrics.js";

/**
 * Server Monitor: host and container resource usage, read in-process by the relay.
 *
 * - Host CPU, memory, swap, load and uptime come from /proc. Those files are not namespaced, so
 *   inside the relay container they describe the whole host.
 * - Disk usage comes from statfs on paths the relay already mounts (the workspace bind mount and
 *   the data volume), which report the host disks they live on.
 * - Per-container usage comes from the Docker Engine API on the socket the relay already has.
 *
 * CPU percentages are deltas between consecutive snapshots, so the first snapshot has none.
 */

export interface DiskTarget {
  label: string;
  path: string;
}

export type DockerGet = (apiPath: string) => Promise<unknown>;

export interface ServerMetricsCollectorOptions {
  procRoot?: string;
  disks: readonly DiskTarget[];
  /** null when there is no Docker socket (dev / fake-acp). */
  dockerGet: DockerGet | null;
  /** Snapshots newer than this are reused, so several open tabs don't multiply the work. */
  cacheMs?: number;
  now?: () => number;
}

export interface ServerMetricsCollector {
  snapshot(): Promise<ServerMetricsResponse>;
}

interface CpuSample {
  busy: number;
  total: number;
}

interface ContainerCpuSample {
  containerTotal: number;
  systemTotal: number;
}

const DOCKER_TIMEOUT_MS = 4000;

export function createServerMetricsCollector(options: ServerMetricsCollectorOptions): ServerMetricsCollector {
  const procRoot = options.procRoot ?? "/proc";
  const cacheMs = options.cacheMs ?? 2000;
  const now = options.now ?? Date.now;
  let previousHostCpu: CpuSample | null = null;
  const previousContainerCpu = new Map<string, ContainerCpuSample>();
  let cached: { at: number; value: Promise<ServerMetricsResponse> } | null = null;

  async function collect(): Promise<ServerMetricsResponse> {
    const cpuSample = readCpuSample(procRoot);
    const cpuPercent =
      cpuSample && previousHostCpu ? cpuPercentBetween(previousHostCpu, cpuSample) : null;
    if (cpuSample) {
      previousHostCpu = cpuSample;
    }

    const host: HostMetrics = {
      uptimeSeconds: readUptime(procRoot),
      cpuCount: os.cpus().length || 1,
      cpuPercent,
      loadAverage: readLoadAverage(procRoot),
      ...readMemory(procRoot)
    };

    const containers = options.dockerGet
      ? await readContainers(options.dockerGet, previousContainerCpu)
      : ({ available: false, reason: "Docker socket is not available here." } as const);

    return {
      sampledAt: new Date(now()).toISOString(),
      host,
      disks: readDisks(options.disks),
      containers
    };
  }

  return {
    snapshot() {
      const at = now();
      if (cached && at - cached.at < cacheMs) {
        return cached.value;
      }
      const value = collect();
      cached = { at, value };
      value.catch(() => {
        cached = null;
      });
      return value;
    }
  };
}

function readText(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

export function readCpuSample(procRoot: string): CpuSample | null {
  const text = readText(`${procRoot}/stat`);
  const line = text?.split("\n").find((entry) => entry.startsWith("cpu "));
  if (!line) {
    return null;
  }
  // user nice system idle iowait irq softirq steal (guest fields are already counted in user/nice)
  const fields = line.trim().split(/\s+/).slice(1, 9).map(Number);
  if (fields.length < 4 || fields.some((value) => !Number.isFinite(value))) {
    return null;
  }
  const total = fields.reduce((sum, value) => sum + value, 0);
  const idle = fields[3]! + (fields[4] ?? 0);
  return { busy: total - idle, total };
}

function cpuPercentBetween(previous: CpuSample, current: CpuSample): number | null {
  const totalDelta = current.total - previous.total;
  if (totalDelta <= 0) {
    return null;
  }
  return clampPercent(((current.busy - previous.busy) / totalDelta) * 100);
}

function readUptime(procRoot: string): number | null {
  const value = Number(readText(`${procRoot}/uptime`)?.split(/\s+/)[0]);
  return Number.isFinite(value) ? Math.floor(value) : null;
}

function readLoadAverage(procRoot: string): [number, number, number] | null {
  const parts = readText(`${procRoot}/loadavg`)?.split(/\s+/).slice(0, 3).map(Number);
  if (!parts || parts.length < 3 || parts.some((value) => !Number.isFinite(value))) {
    return null;
  }
  return [parts[0]!, parts[1]!, parts[2]!];
}

function readMemory(procRoot: string): Pick<HostMetrics, "memory" | "swap"> {
  const text = readText(`${procRoot}/meminfo`);
  if (!text) {
    return { memory: null, swap: null };
  }
  const kib = new Map<string, number>();
  for (const line of text.split("\n")) {
    const match = /^(\w+):\s+(\d+)/.exec(line);
    if (match) {
      kib.set(match[1]!, Number(match[2]) * 1024);
    }
  }
  const total = kib.get("MemTotal");
  const available = kib.get("MemAvailable") ?? kib.get("MemFree");
  const swapTotal = kib.get("SwapTotal");
  const swapFree = kib.get("SwapFree");
  return {
    memory:
      total !== undefined && available !== undefined
        ? { totalBytes: total, availableBytes: available, usedBytes: Math.max(0, total - available) }
        : null,
    swap:
      swapTotal !== undefined && swapFree !== undefined
        ? { totalBytes: swapTotal, usedBytes: Math.max(0, swapTotal - swapFree) }
        : null
  };
}

/** One row per physical disk: paths on the same filesystem collapse into the first label. */
export function readDisks(targets: readonly DiskTarget[]): DiskUsage[] {
  const disks: DiskUsage[] = [];
  const seen = new Set<string>();
  for (const target of targets) {
    let stats: fs.StatsFs;
    try {
      stats = fs.statfsSync(target.path);
    } catch {
      continue;
    }
    const totalBytes = stats.blocks * stats.bsize;
    if (totalBytes <= 0) {
      continue;
    }
    // Overlay and bind mounts of one disk report the same block counts. Only fixed properties of
    // the filesystem: free space changes between two reads while anything writes (it made one
    // disk show twice).
    const key = `${stats.blocks}:${stats.bsize}:${stats.files}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    const availableBytes = stats.bavail * stats.bsize;
    disks.push({
      label: target.label,
      path: target.path,
      totalBytes,
      usedBytes: Math.max(0, totalBytes - stats.bfree * stats.bsize),
      availableBytes
    });
  }
  return disks;
}

interface DockerContainerSummary {
  Id?: string;
  Names?: string[];
  Image?: string;
  Status?: string;
}

interface DockerStats {
  cpu_stats?: { cpu_usage?: { total_usage?: number }; system_cpu_usage?: number; online_cpus?: number };
  precpu_stats?: { cpu_usage?: { total_usage?: number }; system_cpu_usage?: number };
  memory_stats?: {
    usage?: number;
    limit?: number;
    stats?: { inactive_file?: number; total_inactive_file?: number };
  };
}

async function readContainers(
  dockerGet: DockerGet,
  previous: Map<string, ContainerCpuSample>
): Promise<ContainerMetricsResult> {
  let list: DockerContainerSummary[];
  try {
    const body = await dockerGet("/containers/json");
    list = Array.isArray(body) ? (body as DockerContainerSummary[]) : [];
  } catch (error) {
    return {
      available: false,
      reason: error instanceof Error ? error.message : "Docker did not answer."
    };
  }

  const liveIds = new Set<string>();
  const items = await Promise.all(
    list
      .filter((entry): entry is DockerContainerSummary & { Id: string } => typeof entry.Id === "string")
      .map(async (entry): Promise<ContainerMetrics> => {
        liveIds.add(entry.Id);
        const base = {
          id: entry.Id.slice(0, 12),
          name: (entry.Names?.[0] ?? entry.Id.slice(0, 12)).replace(/^\//, ""),
          image: entry.Image ?? "",
          status: entry.Status ?? ""
        };
        let stats: DockerStats;
        try {
          stats = (await dockerGet(
            `/containers/${encodeURIComponent(entry.Id)}/stats?stream=false&one-shot=true`
          )) as DockerStats;
        } catch {
          return { ...base, cpuPercent: null, memoryUsedBytes: null, memoryLimitBytes: null };
        }
        return { ...base, ...containerUsage(entry.Id, stats, previous) };
      })
  );

  for (const id of previous.keys()) {
    if (!liveIds.has(id)) {
      previous.delete(id);
    }
  }

  items.sort((a, b) => (b.memoryUsedBytes ?? -1) - (a.memoryUsedBytes ?? -1));
  return { available: true, items };
}

export function containerUsage(
  id: string,
  stats: DockerStats,
  previous: Map<string, ContainerCpuSample>
): Pick<ContainerMetrics, "cpuPercent" | "memoryUsedBytes" | "memoryLimitBytes"> {
  const containerTotal = stats.cpu_stats?.cpu_usage?.total_usage;
  const systemTotal = stats.cpu_stats?.system_cpu_usage;
  const onlineCpus = stats.cpu_stats?.online_cpus || os.cpus().length || 1;

  let cpuPercent: number | null = null;
  if (typeof containerTotal === "number" && typeof systemTotal === "number") {
    // Older engines ignore one-shot and fill precpu_stats themselves; otherwise use our last sample.
    const precpuSystem = stats.precpu_stats?.system_cpu_usage;
    const precpuTotal = stats.precpu_stats?.cpu_usage?.total_usage;
    const before =
      precpuSystem && typeof precpuTotal === "number"
        ? { containerTotal: precpuTotal, systemTotal: precpuSystem }
        : previous.get(id);
    if (before) {
      const systemDelta = systemTotal - before.systemTotal;
      const containerDelta = containerTotal - before.containerTotal;
      if (systemDelta > 0 && containerDelta >= 0) {
        cpuPercent = Math.max(0, (containerDelta / systemDelta) * onlineCpus * 100);
      }
    }
    previous.set(id, { containerTotal, systemTotal });
  }

  const usage = stats.memory_stats?.usage;
  const inactive =
    stats.memory_stats?.stats?.inactive_file ?? stats.memory_stats?.stats?.total_inactive_file ?? 0;
  const limit = stats.memory_stats?.limit;
  return {
    cpuPercent,
    // Same as `docker stats`: page cache that can be dropped doesn't count as used.
    memoryUsedBytes: typeof usage === "number" ? Math.max(0, usage - inactive) : null,
    memoryLimitBytes: typeof limit === "number" && limit > 0 ? limit : null
  };
}

function clampPercent(value: number): number {
  return Math.min(100, Math.max(0, value));
}

/** GET against the Docker Engine API over its unix socket; resolves with parsed JSON. */
export function createDockerSocketGet(socketPath: string): DockerGet | null {
  if (!fs.existsSync(socketPath)) {
    return null;
  }
  return (apiPath) =>
    new Promise((resolve, reject) => {
      const request = http.get(
        { socketPath, path: apiPath, headers: { Host: "docker" }, timeout: DOCKER_TIMEOUT_MS },
        (response) => {
          const chunks: Buffer[] = [];
          response.on("data", (chunk: Buffer) => chunks.push(chunk));
          response.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            if ((response.statusCode ?? 500) >= 400) {
              reject(new Error(`Docker API ${response.statusCode}: ${text.slice(0, 200)}`));
              return;
            }
            try {
              resolve(JSON.parse(text));
            } catch {
              reject(new Error("Docker API returned invalid JSON."));
            }
          });
          response.on("error", reject);
        }
      );
      request.on("timeout", () => request.destroy(new Error("Docker API timed out.")));
      request.on("error", reject);
    });
}
