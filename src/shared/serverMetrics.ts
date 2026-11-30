/** GET /api/server-metrics — one snapshot of the host and its containers for the Monitor tab. */

export interface ServerMetricsResponse {
  /** ISO time the snapshot was taken. */
  sampledAt: string;
  host: HostMetrics;
  disks: DiskUsage[];
  containers: ContainerMetricsResult;
}

export interface HostMetrics {
  /** Seconds since the host booted. */
  uptimeSeconds: number | null;
  cpuCount: number;
  /** Busy share of all cores since the previous snapshot, 0–100; null on the first snapshot. */
  cpuPercent: number | null;
  /** 1, 5 and 15 minute load averages. */
  loadAverage: [number, number, number] | null;
  memory: { totalBytes: number; availableBytes: number; usedBytes: number } | null;
  swap: { totalBytes: number; usedBytes: number } | null;
}

export interface DiskUsage {
  /** What lives on this disk, e.g. "Workspace". */
  label: string;
  path: string;
  totalBytes: number;
  usedBytes: number;
  availableBytes: number;
}

export type ContainerMetricsResult =
  | { available: true; items: ContainerMetrics[] }
  | { available: false; reason: string };

export interface ContainerMetrics {
  id: string;
  name: string;
  image: string;
  /** Docker's status line, e.g. "Up 3 days". */
  status: string;
  /** Share of one core (100 = one full core); null on the first snapshot. */
  cpuPercent: number | null;
  memoryUsedBytes: number | null;
  /** The container's memory limit, or the host total when it has none. */
  memoryLimitBytes: number | null;
}
