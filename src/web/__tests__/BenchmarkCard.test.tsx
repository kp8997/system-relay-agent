// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BenchmarkProbeResult, BenchmarkRun } from "../../shared/benchmark";
import { BenchmarkCard, formatBenchmarkValue } from "../BenchmarkCard";

function result(id: string, p50: number | null, extra: Partial<BenchmarkProbeResult> = {}): BenchmarkProbeResult {
  return {
    id,
    label: id,
    unit: "ms",
    better: "lower",
    status: "ok",
    samples: p50 === null ? [] : [p50],
    p50,
    p95: p50,
    ...extra
  };
}

function run(id: string, startedAt: string, results: BenchmarkProbeResult[], extra: Partial<BenchmarkRun> = {}): BenchmarkRun {
  return {
    id,
    status: "done",
    startedAt,
    finishedAt: startedAt,
    relayStartedAt: "2026-12-06T07:00:00.000Z",
    buildSha: null,
    contended: false,
    currentProbe: null,
    probeCount: results.length,
    results,
    ...extra
  };
}

const older = run("r1", "2026-12-05T10:00:00.000Z", [
  result("SQLite commit", 2),
  result("Disk write", 400, { unit: "MB/s", better: "higher" }),
  result("git status", 100)
]);
const newer = run(
  "r2",
  "2026-12-06T10:00:00.000Z",
  [
    result("SQLite commit", 3),
    result("Disk write", 480, { unit: "MB/s", better: "higher" }),
    result("git status", 102),
    result("Sandbox start", null, { status: "skipped", message: "Sandboxes only run in docker-acp mode" })
  ],
  { contended: true }
);

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("BenchmarkCard", () => {
  it("formats values for each unit", () => {
    expect(formatBenchmarkValue(0.123, "ms")).toBe("0.12 ms");
    expect(formatBenchmarkValue(4.56, "ms")).toBe("4.6 ms");
    expect(formatBenchmarkValue(812.4, "ms")).toBe("812 ms");
    expect(formatBenchmarkValue(1530, "ms")).toBe("1.5 s");
    expect(formatBenchmarkValue(412.7, "MB/s")).toBe("413 MB/s");
    expect(formatBenchmarkValue(null, "ms")).toBe("—");
  });

  it("compares the newest run with the previous one", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => json({ runs: [newer, older] }));
    render(<BenchmarkCard />);

    const table = await screen.findByRole("table");
    const rows = within(table).getAllByRole("row");
    // 2 → 3 ms is 50% slower: past the regression threshold.
    expect(rows[1]).toHaveTextContent("▼ 50% slower");
    // Throughput: higher is better.
    expect(rows[2]).toHaveTextContent("▲ 20% better");
    expect(rows[3]).toHaveTextContent("≈ same");
    expect(rows[4]).toHaveTextContent("Skipped: Sandboxes only run in docker-acp mode");
    expect(screen.getByText(/measured under load/)).toBeInTheDocument();
    expect(within(rows[1]!).getByRole("img", { name: /last 2 runs: 2.0 ms, 3.0 ms/ })).toBeInTheDocument();
  });

  it("starts a run, shows progress, and shows the result when it finishes", async () => {
    const running = run("r3", "2026-12-06T11:00:00.000Z", [], {
      status: "running",
      finishedAt: null,
      currentProbe: "SQLite commit",
      probeCount: 7
    });
    const done = run("r3", "2026-12-06T11:00:00.000Z", [result("SQLite commit", 2)]);
    let finished = false;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (init?.method === "POST") return json({ run: running }, 202);
      if (url.startsWith("/api/benchmarks/r3")) {
        finished = true;
        return json(done);
      }
      return json({ runs: finished ? [done, older] : [older] });
    });
    const user = userEvent.setup();
    render(<BenchmarkCard />);

    await user.click(await screen.findByRole("button", { name: "Run benchmark" }));
    expect(await screen.findByText("Running 1 of 7 · SQLite commit")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Running…" })).toBeDisabled();

    await waitFor(() => expect(screen.getByRole("button", { name: "Run benchmark" })).toBeEnabled(), {
      timeout: 3000
    });
    expect(within(screen.getByRole("table")).getAllByRole("row")[1]).toHaveTextContent("≈ same");
  });

  it("shows why a run could not start", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) =>
      init?.method === "POST"
        ? json({ error: "conflict", message: "A benchmark is already running" }, 409)
        : json({ runs: [] })
    );
    const user = userEvent.setup();
    render(<BenchmarkCard />);
    expect(await screen.findByText(/No runs yet/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Run benchmark" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("A benchmark is already running");
  });
});
