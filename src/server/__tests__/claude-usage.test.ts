import { describe, expect, it, vi } from "vitest";
import type { AgentRateLimitInfo } from "../../shared/chat.js";
import { parseAgentRateLimit, parseUsageUpdate } from "../acpRuntime.js";
import { createDatabase } from "../db.js";
import { createProviderControl } from "../providerControl.js";
import {
  CLAUDE_WARM_UP_PROMPT,
  ClaudeUsageApiError,
  fetchClaudeOAuthUsage,
  parseClaudeOAuthUsage,
  parseClaudeResetText,
  parseClaudeUsageMarkdown,
  otherKnownWindows,
  pickWarmUpModel,
  rateLimitBuckets,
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

  it("on warm-up, switches to Haiku, sends one short turn, then returns only the /usage answer", async () => {
    // The fake agent echoes the calls it received at the start of its /usage answer.
    const script = [
      "const rl = require('node:readline').createInterface({ input: process.stdin });",
      "const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');",
      "const chunk = (text) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'u1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });",
      "const calls = [];",
      "rl.on('line', (line) => { const m = JSON.parse(line);",
      "  if (m.method === 'initialize') send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1 } });",
      "  else if (m.method === 'session/new') send({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'u1', configOptions: [",
      "    { id: 'model', category: 'model', type: 'select', currentValue: 'default', options: [",
      "      { value: 'default', name: 'Default (Opus)' }, { value: 'haiku', name: 'Haiku' } ] } ] } });",
      "  else if (m.method === 'session/set_config_option') { calls.push('model=' + m.params.value); send({ jsonrpc: '2.0', id: m.id, result: {} }); }",
      "  else if (m.method === 'session/prompt') {",
      "    const text = m.params.prompt[0].text; calls.push('prompt=' + text);",
      `    chunk(text === '/usage' ? calls.join('|') + '\\n' + ${JSON.stringify(USAGE_MARKDOWN)} : 'ok');`,
      "    send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });",
      "  }",
      "});"
    ].join("\n");
    const text = await runClaudeUsageProbe({ command: process.execPath, args: ["-e", script], timeoutMs: 5_000, warmUp: true });
    const [calls, ...rest] = text.split("\n");
    expect(calls).toBe(`model=haiku|prompt=${CLAUDE_WARM_UP_PROMPT}|prompt=/usage`);
    // The warm-up reply ("ok") isn't part of the parsed text.
    expect(rest.join("\n")).toBe(USAGE_MARKDOWN);
  });

  it("hands over the limit Claude reports during the warm-up turn", async () => {
    const script = [
      "const rl = require('node:readline').createInterface({ input: process.stdin });",
      "const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');",
      "rl.on('line', (line) => { const m = JSON.parse(line);",
      "  if (m.method === 'initialize') send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1 } });",
      "  else if (m.method === 'session/new') send({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'u1' } });",
      "  else if (m.method === 'session/prompt') {",
      "    if (m.params.prompt[0].text !== '/usage') send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'u1', update: {",
      "      sessionUpdate: 'usage_update', used: 10, size: 200000,",
      "      _meta: { '_claude/rateLimit': { rateLimitType: 'seven_day', utilization: 0.95, resetsAt: 1796219940, status: 'allowed_warning' } } } } });",
      "    send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });",
      "  }",
      "});"
    ].join("\n");
    const reported: unknown[] = [];
    await runClaudeUsageProbe({
      command: process.execPath,
      args: ["-e", script],
      timeoutMs: 5_000,
      warmUp: true,
      onRateLimit: (info) => reported.push(info)
    });
    expect(reported).toEqual([
      expect.objectContaining({ window: "weekly", label: "Weekly · all models", utilization: 95, status: "allowed_warning" })
    ]);
  });

  it("shows the warm-up turn's limit as the current reading when /usage has none", async () => {
    // Production, 2026-12-02: endpoint 403, /usage empty; the card showed an 18 h old 86%.
    const probe = vi.fn(async (options: { onRateLimit?: (info: AgentRateLimitInfo) => void }) => {
      options.onRateLimit?.({
        window: "weekly",
        label: "Weekly · all models",
        utilization: 95,
        resetsAt: "2026-12-02T11:59:00.000Z",
        status: "allowed_warning"
      });
      return "## Usage\n\n### This session";
    });
    const snapshot = await withOAuthToken(() =>
      createClaudeProviderAdapter({ usageProbe: probe, usageApi: refusedApi }).getQuotaSnapshot!({
        runtimeMode: "docker-acp",
        refresh: true
      })
    );
    expect(snapshot.status).toBe("available");
    expect(snapshot.groups[0]!.buckets).toEqual([
      expect.objectContaining({ label: "Weekly · all models", usedValue: 95, remainingFraction: 0.05 })
    ]);
    expect(snapshot.summaryNote).toMatch(/one short Claude turn just now/);
  });

  it("picks the Haiku model from flat or grouped choices, and nothing when there is none", () => {
    expect(
      pickWarmUpModel([{ id: "model", options: [{ value: "opus", name: "Opus" }, { value: "claude-haiku-4-5", name: "Haiku 4.5" }] }])
    ).toBe("claude-haiku-4-5");
    expect(pickWarmUpModel([{ id: "model", options: [{ group: "Fast", options: [{ value: "haiku", name: "Haiku" }] }] }])).toBe("haiku");
    expect(pickWarmUpModel([{ id: "model", options: [{ value: "opus", name: "Opus" }] }])).toBeNull();
    expect(pickWarmUpModel(undefined)).toBeNull();
  });

  it("warms up only on Refresh, and shows the last reading on normal loads", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    try {
      const probe = vi.fn<(options: { warmUp?: boolean }) => Promise<string>>(async () => USAGE_MARKDOWN);
      await withOAuthToken(async () => {
        const adapter = createClaudeProviderAdapter({ usageProbe: probe, usageApi: refusedApi });
        const refreshed = await adapter.getQuotaSnapshot!({ runtimeMode: "docker-acp", refresh: true });
        expect(refreshed).toMatchObject({ status: "available", source: "cli_usage" });
        expect(refreshed.groups[0]!.buckets.map((b) => b.window)).toEqual(["5h", "weekly"]);
        expect(probe.mock.calls[0]![0].warmUp).toBe(true);

        // Opening the panel later costs nothing: no new probe, the last reading is shown.
        const later = await adapter.getQuotaSnapshot!({ runtimeMode: "docker-acp" });
        expect(probe).toHaveBeenCalledTimes(1);
        expect(later.groups).toEqual(refreshed.groups);
        expect(later.summaryNote).toMatch(/From your last Refresh/);
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("never warms up on a normal load", async () => {
    const probe = vi.fn<(options: { warmUp?: boolean }) => Promise<string>>(async () => "## Usage\n\n### This session");
    const snapshot = await withOAuthToken(() =>
      createClaudeProviderAdapter({ usageProbe: probe, usageApi: refusedApi }).getQuotaSnapshot!({ runtimeMode: "docker-acp" })
    );
    expect(probe.mock.calls[0]![0].warmUp).toBe(false);
    expect(snapshot.summaryNote).toBe(CLAUDE_LIMITS_PENDING_NOTE);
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

  it("asks for a Refresh when a fresh session has no limits, keeping the endpoint's reason", async () => {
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
      expect(snapshot.error).toBe("press Refresh to read it (one short Claude turn on the cheapest model).");
      expect(snapshot.summaryNote).toBe(CLAUDE_LIMITS_PENDING_NOTE);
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
      expect(noPercent.groups[0]!.buckets[0]).toMatchObject({ remainingFraction: null });
      // Plan 26: a report from a past turn says how old it is (it read 14% left at 95% used).
      expect(noPercent.groups[0]!.buckets[0]!.description).toBe(
        "Within the limit (no percentage reported). As of 1 min ago; press Refresh for now"
      );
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

  // Plan 26 follow-up: the panel kept showing "14% remaining, as of 21 h ago" after a Refresh.
  describe("a Refresh replaces the old reading", () => {
    const weekly = (utilization: number) => ({
      window: "weekly" as const,
      label: "Weekly · all models",
      utilization,
      resetsAt: new Date(Date.now() + 86_400_000).toISOString(),
      status: "allowed" as const
    });
    const baseOptions = (db: ReturnType<typeof createDatabase>) => ({
      config: { host: "127.0.0.1", port: 1, dbPath: ":memory:", reposRoot: "/tmp", auth: { allowedTailscaleUser: "x", isProduction: false, devAuthBypass: false, devAuthUser: "x" }, runtimeMode: "docker-acp" as const },
      providerRegistry: createDefaultProviderRegistry(),
      db
    });
    const unsupported = () => ({ status: "unsupported" as const, groups: [], source: "cli_usage" as const, fetchedAt: new Date().toISOString(), summaryNote: CLAUDE_LIMITS_PENDING_NOTE });

    it("stores limits the Refresh turn reported, so the next normal load shows them", async () => {
      const db = createDatabase(":memory:");
      try {
        const control = createProviderControl({
          ...baseOptions(db),
          quotaCacheTtlMs: 0,
          quotaFetcher: async (_adapter, ctx) => {
            if (ctx.refresh) ctx.onRateLimit?.(weekly(95));
            return unsupported();
          }
        });
        control.noteRateLimit!("claude", weekly(86)); // an old turn
        await control.getQuota("claude", { refresh: true });
        const reopened = await control.getQuota("claude");
        expect(reopened.groups[0]!.buckets[0]).toMatchObject({ remainingFraction: 0.05 });
      } finally {
        db.close();
      }
    });

    it("doesn't hand a Refresh the normal load already running", async () => {
      const db = createDatabase(":memory:");
      try {
        let releaseNormal!: () => void;
        const control = createProviderControl({
          ...baseOptions(db),
          quotaFetcher: async (_adapter, ctx) => {
            if (!ctx.refresh) {
              await new Promise<void>((resolve) => (releaseNormal = resolve));
              return unsupported();
            }
            ctx.onRateLimit?.(weekly(95));
            return unsupported();
          }
        });
        control.noteRateLimit!("claude", weekly(86));
        const normal = control.getQuota("claude");
        const refreshed = await control.getQuota("claude", { refresh: true });
        expect(refreshed.groups[0]!.buckets[0]).toMatchObject({ remainingFraction: 0.05 });
        releaseNormal();
        await normal;
        // The slower normal load finished last but doesn't replace the Refresh in the cache.
        expect((await control.getQuota("claude")).groups[0]!.buckets[0]).toMatchObject({ remainingFraction: 0.05 });
      } finally {
        db.close();
      }
    });

    it("keeps the last full plan reading across a relay restart", async () => {
      const db = createDatabase(":memory:");
      try {
        const plan = { status: "available" as const, groups: [{ id: "plan", name: "Claude plan", models: [], buckets: [] }], source: "cli_usage" as const, fetchedAt: new Date().toISOString() };
        const options = {
          ...baseOptions(db),
          quotaFetcher: async (_adapter: unknown, ctx: { refresh?: boolean; rememberedPlan?: { get(): unknown; set(v: unknown): void } }) => {
            if (ctx.refresh) {
              ctx.rememberedPlan!.set({ snapshot: plan, at: Date.now() });
              return plan;
            }
            return (ctx.rememberedPlan!.get() as { snapshot: typeof plan } | null)?.snapshot ?? unsupported();
          }
        };
        await createProviderControl(options as never).getQuota("claude", { refresh: true });
        const afterRestart = await createProviderControl(options as never).getQuota("claude");
        expect(afterRestart.groups[0]!.id).toBe("plan");
      } finally {
        db.close();
      }
    });
  });

  // Plan 26 follow-up: after the weekly reset, Refresh showed only "5-Hour Limit: Unknown".
  describe("windows without a percentage", () => {
    const now = Date.parse("2026-12-02T15:13:00Z");
    const fiveHour: AgentRateLimitInfo = { window: "5h", label: "5-hour limit", utilization: null, resetsAt: "2026-12-02T17:30:00Z", status: "allowed" };
    const oldWeekly = { window: "weekly" as const, label: "Weekly · all models", utilization: 86, resetsAt: "2026-12-02T12:00:00Z", status: "allowed_warning" as const, seenAt: now - 21 * 3_600_000 };

    it("says a window with no percentage is within the limit", () => {
      expect(rateLimitBuckets([fiveHour])[0]).toMatchObject({
        statusLabel: "Within the limit",
        remainingFraction: null,
        description: "Claude gives a percentage only when a window nears its limit."
      });
      expect(rateLimitBuckets([{ ...fiveHour, status: "allowed_warning" }])[0]).toMatchObject({ statusLabel: "Near the limit" });
      expect(rateLimitBuckets([{ ...fiveHour, utilization: 99, status: "rejected" }])[0]).toMatchObject({ statusLabel: "Limit reached" });
    });

    it("keeps the weekly window the Refresh turn didn't report, as a new window once it has reset", () => {
      expect(otherKnownWindows([fiveHour], [oldWeekly], now)).toEqual([
        expect.objectContaining({
          label: "Weekly · all models",
          window: "weekly",
          remainingFraction: null,
          resetAt: null,
          statusLabel: "Within the limit",
          description: "Reset 3 h ago; Claude reports it again when it nears the limit."
        })
      ]);
    });

    it("shows an earlier report still in its window with its age", () => {
      const current = { ...oldWeekly, resetsAt: "2026-12-05T12:00:00Z" };
      expect(otherKnownWindows([fiveHour], [current], now)[0]).toMatchObject({
        remainingFraction: 0.14,
        description: "As of 21 h ago"
      });
      // A window the turn did report isn't repeated.
      expect(otherKnownWindows([fiveHour], [{ ...fiveHour, seenAt: now }], now)).toEqual([]);
    });
  });
});
