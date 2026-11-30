import { describe, expect, it, vi } from "vitest";
import { parseAgentRateLimit, parseUsageUpdate } from "../acpRuntime.js";
import { createDatabase } from "../db.js";
import { createProviderControl } from "../providerControl.js";
import {
  ClaudeUsageApiError,
  fetchClaudeOAuthUsage,
  parseClaudeOAuthUsage,
  parseClaudeResetText,
  parseClaudeUsageMarkdown,
  runClaudeUsageProbe
} from "../providers/claudeUsage.js";
import { CLAUDE_LIMITS_PENDING_NOTE } from "../providers/claudeProvider.js";
import { createClaudeProviderAdapter, createDefaultProviderRegistry } from "../providers/index.js";

// Output shape of claude-agent-acp 0.107.0 formatUsageResponse.
const USAGE_MARKDOWN = [
  "## Usage",
  "",
  "> Claude max subscription usage",
  "",
  "### Limits",
  "",
  "**5\\-hour limit** — **42%** · Resets Nov 29, 3:00 PM UTC",
  "",
  "`████░░░░░░`",
  "",
  "**Weekly · all models** — **18%** · Resets Dec 3, 9:00 AM UTC",
  "",
  "`██░░░░░░░░`",
  "",
  "---",
  "",
  "### This session"
].join("\n");

const NOW = new Date("2026-11-29T10:00:00.000Z");

const refusedApi = async (): Promise<never> => {
  throw new ClaudeUsageApiError("Claude usage request returned 403", 403);
};

// Shape of GET https://api.anthropic.com/api/oauth/usage.
const OAUTH_USAGE = {
  five_hour: { utilization: 95, resets_at: "2026-11-29T11:00:00.000Z" },
  seven_day: { utilization: 31.5, resets_at: "2026-12-03T09:00:00+00:00" },
  seven_day_opus: null,
  seven_day_oauth_apps: null
};

async function withOAuthToken<T>(run: () => Promise<T>): Promise<T> {
  const previous = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  process.env.CLAUDE_CODE_OAUTH_TOKEN = "sk-ant-oat01-secret";
  try {
    return await run();
  } finally {
    if (previous === undefined) {
      delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    } else {
      process.env.CLAUDE_CODE_OAUTH_TOKEN = previous;
    }
  }
}

describe("Claude plan usage endpoint", () => {
  it("reads both the 5-hour and the weekly window", () => {
    expect(parseClaudeOAuthUsage(OAUTH_USAGE)).toEqual([
      expect.objectContaining({ id: "claude-five-hour", window: "5h", usedValue: 95, remainingFraction: 0.05, resetAt: "2026-11-29T11:00:00.000Z" }),
      expect.objectContaining({ id: "claude-seven-day", label: "Weekly · all models", window: "weekly", windowLabel: "Weekly", remainingFraction: 0.685, resetAt: "2026-12-03T09:00:00.000Z" })
    ]);
    expect(parseClaudeOAuthUsage({ five_hour: null })).toEqual([]);
    expect(parseClaudeOAuthUsage("nope")).toEqual([]);
  });

  it("sends the token as a bearer with the OAuth beta header and reports HTTP failures", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(JSON.stringify(OAUTH_USAGE), { status: 200 }));
    const buckets = await fetchClaudeOAuthUsage({ token: "sk-ant-oat01-secret", fetchImpl });
    expect(buckets).toHaveLength(2);
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe("https://api.anthropic.com/api/oauth/usage");
    expect(init?.headers).toMatchObject({ Authorization: "Bearer sk-ant-oat01-secret", "anthropic-beta": "oauth-2025-04-20" });

    const denied = fetchClaudeOAuthUsage({
      token: "t",
      fetchImpl: async () => new Response("{\"error\":\"scope\"}", { status: 403 })
    });
    await expect(denied).rejects.toMatchObject({ httpStatus: 403 });
  });

  it("is the provider's first choice, so the weekly window shows without a sandbox probe", async () => {
    const probe = vi.fn(async () => USAGE_MARKDOWN);
    const snapshot = await withOAuthToken(() =>
      createClaudeProviderAdapter({ usageProbe: probe, usageApi: async () => parseClaudeOAuthUsage(OAUTH_USAGE) }).getQuotaSnapshot!({
        runtimeMode: "docker-acp"
      })
    );
    expect(snapshot).toMatchObject({ status: "available", source: "api" });
    expect(snapshot.groups[0]!.buckets.map((b) => b.window)).toEqual(["5h", "weekly"]);
    expect(probe).not.toHaveBeenCalled();
  });

  it("falls back to the /usage probe when the endpoint refuses the token", async () => {
    const probe = vi.fn(async () => USAGE_MARKDOWN);
    const snapshot = await withOAuthToken(() =>
      createClaudeProviderAdapter({ usageProbe: probe, usageApi: refusedApi }).getQuotaSnapshot!({ runtimeMode: "docker-acp" })
    );
    expect(snapshot).toMatchObject({ status: "available", source: "cli_usage" });
    expect(probe).toHaveBeenCalledOnce();
  });
});

describe("Claude /usage parsing", () => {
  it("reads the 5-hour and weekly windows with reset times", () => {
    const parsed = parseClaudeUsageMarkdown(USAGE_MARKDOWN, NOW);
    expect(parsed.subscription).toBe("max");
    expect(parsed.groups[0]!.name).toBe("Claude Max");
    expect(parsed.groups[0]!.buckets).toEqual([
      expect.objectContaining({ label: "5-hour limit", window: "5h", remainingFraction: 0.58, resetAt: "2026-11-29T15:00:00.000Z" }),
      expect.objectContaining({ label: "Weekly · all models", window: "weekly", remainingFraction: 0.82, resetAt: "2026-12-03T09:00:00.000Z" })
    ]);
  });

  it("rolls reset dates into next year and honours GMT offsets", () => {
    expect(parseClaudeResetText("Jan 2, 1:00 AM UTC", NOW)).toBe("2027-01-02T01:00:00.000Z");
    expect(parseClaudeResetText("Nov 29, 9:00 PM GMT+7", NOW)).toBe("2026-11-29T14:00:00.000Z");
    expect(parseClaudeResetText("soon", NOW)).toBeNull();
  });

  it("returns no groups when limits aren't available (API key accounts)", () => {
    expect(parseClaudeUsageMarkdown("## Usage\n\n### This session", NOW).groups).toEqual([]);
  });
});

describe("Claude /usage probe", () => {
  it("drives initialize → session/new → /usage and returns the text, refusing agent requests", async () => {
    const script = [
      "const rl = require('node:readline').createInterface({ input: process.stdin });",
      "const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');",
      "rl.on('line', (line) => { const m = JSON.parse(line);",
      "  if (m.method === 'initialize') send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1 } });",
      "  else if (m.method === 'session/new') send({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'u1' } });",
      "  else if (m.method === 'session/prompt') {",
      "    if (m.params.prompt[0].text !== '/usage') process.exit(3);",
      "    send({ jsonrpc: '2.0', id: 'perm', method: 'session/request_permission', params: {} });",
      `    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'u1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ${JSON.stringify(USAGE_MARKDOWN)} } } } });`,
      "  } else if (m.id === 'perm') { if (m.error && m.error.code === -32601) send({ jsonrpc: '2.0', id: 3, result: { stopReason: 'end_turn' } }); }",
      "});"
    ].join("\n");
    const text = await runClaudeUsageProbe({ command: process.execPath, args: ["-e", script], timeoutMs: 5_000 });
    expect(text).toBe(USAGE_MARKDOWN);
  });

  it("builds a hardened, network-proxied probe with the token by name only", async () => {
    const probe = vi.fn<(options: { args: string[]; env?: NodeJS.ProcessEnv }) => Promise<string>>(
      async () => USAGE_MARKDOWN
    );
    const previous = process.env.CLAUDE_CODE_OAUTH_TOKEN;
    process.env.CLAUDE_CODE_OAUTH_TOKEN = "sk-ant-oat01-secret";
    try {
      const snapshot = await createClaudeProviderAdapter({ usageProbe: probe, usageApi: refusedApi }).getQuotaSnapshot!({
        runtimeMode: "docker-acp",
        dockerBin: "docker",
        image: "system-relay-sandbox:latest",
        network: "system-relay-internal",
        proxyUrl: "http://relay-proxy:3128"
      });
      expect(snapshot.status).toBe("available");
      const call = probe.mock.calls[0]![0] as { args: string[]; env: NodeJS.ProcessEnv };
      expect(call.args).toEqual(expect.arrayContaining(["--read-only", "--cap-drop=ALL", "-e", "CLAUDE_CODE_OAUTH_TOKEN"]));
      expect(call.args.join(" ")).not.toContain("sk-ant-oat01-secret");
      expect(call.env.CLAUDE_CODE_OAUTH_TOKEN).toBe("sk-ant-oat01-secret");
    } finally {
      if (previous === undefined) {
        delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
      } else {
        process.env.CLAUDE_CODE_OAUTH_TOKEN = previous;
      }
    }
  });

  it("explains that limits come after the first turn when a fresh session has none", async () => {
    // What the adapter answered on the real server: no requests yet, so no Limits section.
    const freshSession = [
      "## Usage", "", "---", "", "### This session", "", "| Cost | API time | Active |", "|:--|:--|:--|",
      "| $0.00 | 0s | 1s |", "", "### What’s using your limits?", "", "**Last 24h** · 0 requests · 0 sessions"
    ].join("\n");
    const previous = process.env.CLAUDE_CODE_OAUTH_TOKEN;
    process.env.CLAUDE_CODE_OAUTH_TOKEN = "sk-ant-oat01-secret";
    try {
      const snapshot = await createClaudeProviderAdapter({ usageProbe: async () => freshSession, usageApi: refusedApi }).getQuotaSnapshot!({
        runtimeMode: "docker-acp"
      });
      expect(snapshot.status).toBe("unsupported");
      // Not a red error in the panel (status stays unsupported), but kept for the fallback card.
      expect(snapshot.error).toBe("Anthropic's usage endpoint refused this token (403).")
      expect(snapshot.summaryNote).toContain(CLAUDE_LIMITS_PENDING_NOTE);
      expect(snapshot.summaryNote).toContain("refused this token (403)");
    } finally {
      if (previous === undefined) {
        delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
      } else {
        process.env.CLAUDE_CODE_OAUTH_TOKEN = previous;
      }
    }
  });
});

describe("live rate limits and estimates", () => {
  it("parses Claude's rate_limit_info from usage updates", () => {
    expect(
      parseUsageUpdate({
        used: 1000,
        size: 200000,
        _meta: { "_claude/rateLimit": { status: "allowed_warning", rateLimitType: "five_hour", utilization: 0.81, resetsAt: 1_796_000_000 } }
      })
    ).toEqual({
      used: 1000,
      size: 200000,
      rateLimit: { window: "5h", label: "5-hour limit", utilization: 81, resetsAt: new Date(1_796_000_000_000).toISOString(), status: "allowed_warning" }
    });
    expect(parseAgentRateLimit({ rateLimitType: "overage" })).toBeNull();
  });

  it("falls back to live limits and relay estimates when the probe can't answer", async () => {
    const db = createDatabase(":memory:");
    try {
      const session = db.createSession({ repoName: "alpha", providerId: "claude" });
      db.recordTurnUsage({
        sessionId: session.id,
        providerId: "claude",
        modelId: "sonnet",
        inputTokens: 1000,
        outputTokens: 500,
        cachedReadTokens: 0,
        cachedWriteTokens: 0,
        thoughtTokens: 0,
        totalTokens: 1500,
        contextUsed: null,
        contextSize: null,
        stopReason: "end_turn",
        durationMs: 1000
      });
      const control = createProviderControl({
        config: { host: "127.0.0.1", port: 1, dbPath: ":memory:", reposRoot: "/tmp", auth: { allowedTailscaleUser: "x", isProduction: false, devAuthBypass: false, devAuthUser: "x" }, runtimeMode: "docker-acp" },
        providerRegistry: createDefaultProviderRegistry(),
        db,
        quotaFetcher: async () => ({ status: "error", groups: [], source: "cli_usage", fetchedAt: new Date().toISOString(), error: "probe failed" })
      });

      const estimateOnly = await control.getQuota("claude", { refresh: true });
      expect(estimateOnly).toMatchObject({ status: "available", source: "estimate" });
      expect(estimateOnly.groups[0]!.buckets[0]).toMatchObject({ label: "Last 5 hours", usedValue: 1500, unit: "tokens" });

      control.noteRateLimit!("claude", {
        window: "5h",
        label: "5-hour limit",
        utilization: 64,
        resetsAt: new Date(Date.now() + 3_600_000).toISOString(),
        status: "allowed"
      });
      const withLive = await control.getQuota("claude", { refresh: true });
      expect(withLive.source).toBe("api");
      expect(withLive.groups[0]!.buckets[0]).toMatchObject({ label: "5-hour limit", remainingFraction: 0.36 });
      expect(withLive.groups[0]!.description).toMatch(/weekly window shows here once Claude reports it/);
      // The reason the full plan view is missing is visible on the card itself.
      expect(withLive.groups[0]!.description).toMatch(/^Full plan usage unavailable: probe failed /);

      control.noteRateLimit!("claude", {
        window: "5h",
        label: "5-hour limit",
        utilization: null,
        resetsAt: new Date(Date.now() + 3_600_000).toISOString(),
        status: "allowed"
      });
      const noPercent = await control.getQuota("claude", { refresh: true });
      expect(noPercent.groups[0]!.buckets[0]).toMatchObject({
        remainingFraction: null,
        description: "Within the limit (no percentage reported)"
      });
    } finally {
      db.close();
    }
  });

  it("keeps limits reported during turns across a relay restart", async () => {
    const db = createDatabase(":memory:");
    try {
      const options = {
        config: { host: "127.0.0.1", port: 1, dbPath: ":memory:", reposRoot: "/tmp", auth: { allowedTailscaleUser: "x", isProduction: false, devAuthBypass: false, devAuthUser: "x" }, runtimeMode: "docker-acp" as const },
        providerRegistry: createDefaultProviderRegistry(),
        db,
        quotaFetcher: async () => ({ status: "unsupported" as const, groups: [], source: "cli_usage" as const, fetchedAt: new Date().toISOString(), summaryNote: CLAUDE_LIMITS_PENDING_NOTE })
      };
      const before = createProviderControl(options);
      expect((await before.getQuota("claude", { refresh: true })).status).toBe("unsupported");
      before.noteRateLimit!("claude", {
        window: "weekly",
        label: "Weekly · all models",
        utilization: 20,
        resetsAt: new Date(Date.now() + 86_400_000).toISOString(),
        status: "allowed"
      });

      const after = createProviderControl(options);
      const quota = await after.getQuota("claude", { refresh: true });
      expect(quota).toMatchObject({ status: "available", source: "api" });
      expect(quota.groups[0]!.buckets[0]).toMatchObject({ label: "Weekly · all models", remainingFraction: 0.8 });
      expect(quota.groups[0]!.description).toBeUndefined();
    } finally {
      db.close();
    }
  });
});
