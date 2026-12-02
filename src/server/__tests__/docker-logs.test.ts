import { describe, expect, it } from "vitest";
import {
  createDockerLogReader,
  demuxDockerLogStream,
  DockerLogError,
  MAX_LOG_BYTES,
  MAX_LOG_TAIL,
  parseSinceToUnixSeconds,
  type DockerContainerInfo
} from "../dockerLogs.js";

function muxFrame(streamType: 1 | 2, text: string): Buffer {
  const payload = Buffer.from(text, "utf8");
  const header = Buffer.alloc(8);
  header[0] = streamType;
  header.writeUInt32BE(payload.length, 4);
  return Buffer.concat([header, payload]);
}

describe("docker stream demuxer & since parser", () => {
  it("demuxes Docker multiplexed stdout and stderr frames and handles raw TTY text", () => {
    const muxed = Buffer.concat([
      muxFrame(1, "hello stdout\n"),
      muxFrame(2, "warn stderr\n"),
      muxFrame(1, "tail line\n")
    ]);
    expect(demuxDockerLogStream(muxed)).toBe("hello stdout\nwarn stderr\ntail line\n");

    const ttyRaw = Buffer.from("plain tty output\nsecond line\n", "utf8");
    expect(demuxDockerLogStream(ttyRaw)).toBe("plain tty output\nsecond line\n");
    expect(demuxDockerLogStream(Buffer.alloc(0))).toBe("");
  });

  it("parses relative durations, ISO dates, and unix seconds for --since", () => {
    const nowMs = 1_700_000_000_000;
    expect(parseSinceToUnixSeconds(undefined, nowMs)).toBeNull();
    expect(parseSinceToUnixSeconds("30s", nowMs)).toBe(1_699_999_970);
    expect(parseSinceToUnixSeconds("15m", nowMs)).toBe(1_699_999_100);
    expect(parseSinceToUnixSeconds("2h", nowMs)).toBe(1_699_992_800);
    expect(parseSinceToUnixSeconds("1d", nowMs)).toBe(1_699_913_600);
    expect(parseSinceToUnixSeconds("2026-12-02T10:00:00.000Z", nowMs)).toBe(
      Math.floor(Date.parse("2026-12-02T10:00:00.000Z") / 1000)
    );
    expect(parseSinceToUnixSeconds("1700000000", nowMs)).toBe(1_700_000_000);
    expect(() => parseSinceToUnixSeconds("not-a-duration", nowMs)).toThrow(DockerLogError);
    expect(() => parseSinceToUnixSeconds("-5m", nowMs)).toThrow(DockerLogError);
  });
});

describe("docker log allowlist reader", () => {
  const containers: DockerContainerInfo[] = [
    { Id: "app-id", Names: ["/system-relay-app"], State: "running", Created: 100, Labels: {} },
    { Id: "proxy-id", Names: ["/system-relay-proxy"], State: "running", Created: 100, Labels: {} },
    {
      Id: "verify-old",
      Names: ["/epic_banach"],
      State: "exited",
      Created: 200,
      Labels: { "system-relay.verification": "1" }
    },
    {
      Id: "verify-live",
      Names: ["/focused_euler"],
      State: "running",
      Created: 150,
      Labels: { "system-relay.verification": "1" }
    },
    {
      Id: "helper-1",
      Names: ["/backup-helper"],
      State: "exited",
      Created: 300,
      Labels: { "system-relay.storage-helper": "1" }
    },
    { Id: "ts-id", Names: ["/system-relay-tailscale"], State: "running", Created: 100, Labels: {} },
    { Id: "sbx-id", Names: ["/sandbox-beta"], State: "running", Created: 400, Labels: {} }
  ];

  it("allows app, proxy, verification, and storage helper targets while refusing other containers", async () => {
    const calls: Array<{ id: string; tail: number; since?: number }> = [];
    const reader = createDockerLogReader({
      listContainers: async () => containers,
      readContainerLogs: async (id, opts) => {
        calls.push({ id, ...opts });
        return muxFrame(1, `logs from ${id}\nline 2\n`);
      },
      now: () => 1_700_000_000_000
    });

    const appLogs = await reader.readLogs({ target: "app", tail: 50, since: "5m" });
    expect(appLogs).toEqual({
      container: "system-relay-app",
      lines: ["logs from app-id", "line 2"],
      truncated: false
    });
    expect(calls.at(-1)).toEqual({ id: "app-id", tail: 50, since: 1_699_999_700 });

    const proxyLogs = await reader.readLogs({ target: "proxy" });
    expect(proxyLogs.container).toBe("system-relay-proxy");

    // Running verification container is preferred over exited one.
    const verifyLogs = await reader.readLogs({ target: "verify" });
    expect(verifyLogs.container).toBe("focused_euler");

    const storageLogs = await reader.readLogs({ target: "storage" });
    expect(storageLogs.container).toBe("backup-helper");

    await expect(reader.readLogs({ target: "system-relay-tailscale" })).rejects.toMatchObject({
      status: 403
    });
    await expect(reader.readLogs({ target: "sandbox-beta" })).rejects.toMatchObject({
      status: 403
    });
    await expect(reader.readLogs({ target: "some-random-host-container" })).rejects.toMatchObject({
      status: 403
    });
  });

  it("clamps tail to MAX_LOG_TAIL and truncates output over MAX_LOG_BYTES", async () => {
    const seenTails: number[] = [];
    const reader = createDockerLogReader({
      listContainers: async () => containers,
      readContainerLogs: async (_id, opts) => {
        seenTails.push(opts.tail);
        const line = `${"x".repeat(250)}\n`;
        return Buffer.from(`FIRST_DROPPED\n${line.repeat(600)}LAST_KEPT\n`, "utf8");
      }
    });

    const res = await reader.readLogs({ target: "app", tail: 99_999 });
    expect(seenTails[0]).toBe(MAX_LOG_TAIL);
    expect(res.truncated).toBe(true);
    expect(res.lines.at(-1)).toBe("LAST_KEPT");
    expect(res.lines.join("\n")).not.toContain("FIRST_DROPPED");
    expect(Buffer.byteLength(res.lines.join("\n"), "utf8")).toBeLessThanOrEqual(MAX_LOG_BYTES);
  });
});
