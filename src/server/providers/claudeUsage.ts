import { spawn } from "node:child_process";
import type { AgentRateLimitInfo, ProviderQuotaBucket, ProviderQuotaGroup } from "../../shared/chat.js";
import { parseAgentRateLimit } from "../acpRuntime.js";

/**
 * Claude plan usage (5-hour and weekly windows).
 *
 * Source: the ACP adapter's `/usage` command, answered from Claude Code's own structured usage
 * data (no model tokens are spent). The pinned adapter (0.107.0) renders it as Markdown lines:
 *   **5-hour limit** — **42%** · Resets Nov 29, 3:00 PM UTC
 *   **Weekly · all models** — **18%** · Resets Dec 3, 9:00 AM UTC
 */

const LIMIT_LINE = /^\*\*(.+?)\*\*\s+—\s+\*\*(\d+(?:\.\d+)?)%\*\*(?:\s+·\s+Resets\s+(.+))?$/;
const RESET_TEXT = /^([A-Z][a-z]{2})\s+(\d{1,2}),\s+(\d{1,2}):(\d{2})\s+([AP]M)\s+(UTC|GMT(?:[+-]\d{1,2}(?::?\d{2})?)?)$/;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "Nov 29, 3:00 PM UTC" → ISO, choosing the year that puts it closest after `now`. */
export function parseClaudeResetText(text: string, now: Date = new Date()): string | null {
  const match = RESET_TEXT.exec(text.trim().replace(/\\(.)/g, "$1"));
  if (!match) {
    return null;
  }
  const [, monthName, day, hour, minute, meridiem, zone] = match;
  const month = MONTHS.indexOf(monthName!);
  if (month < 0) {
    return null;
  }
  let hours = Number(hour) % 12;
  if (meridiem === "PM") {
    hours += 12;
  }
  let offsetMinutes = 0;
  const offset = /^GMT([+-])(\d{1,2})(?::?(\d{2}))?$/.exec(zone!);
  if (offset) {
    offsetMinutes = (offset[1] === "-" ? -1 : 1) * (Number(offset[2]) * 60 + Number(offset[3] ?? 0));
  }
  for (const year of [now.getUTCFullYear(), now.getUTCFullYear() + 1]) {
    const utc = Date.UTC(year, month, Number(day), hours, Number(minute)) - offsetMinutes * 60_000;
    // Resets are in the future; allow a little clock skew.
    if (utc >= now.getTime() - 3_600_000) {
      return new Date(utc).toISOString();
    }
  }
  return null;
}

/** Parse the adapter's `/usage` Markdown into quota buckets. */
export function parseClaudeUsageMarkdown(
  markdown: string,
  now: Date = new Date()
): { groups: ProviderQuotaGroup[]; subscription: string | null } {
  const buckets: ProviderQuotaBucket[] = [];
  let subscription: string | null = null;
  for (const rawLine of markdown.split(/\r?\n/)) {
    const line = rawLine.trim();
    const sub = /^>\s+Claude\s+(.+?)\s+subscription usage$/.exec(line);
    if (sub) {
      subscription = sub[1]!.replace(/\\(.)/g, "$1");
      continue;
    }
    const match = LIMIT_LINE.exec(line);
    if (!match) {
      continue;
    }
    const label = match[1]!.replace(/\\(.)/g, "$1");
    const utilization = Math.min(100, Number(match[2]));
    const isFiveHour = /^5-hour/i.test(label);
    const window = isFiveHour ? "5h" : /^Weekly/i.test(label) ? "weekly" : "custom";
    buckets.push({
      id: `claude-${label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}`,
      label,
      window,
      windowLabel: isFiveHour ? "5h" : window === "weekly" ? "Weekly" : label,
      remainingFraction: Math.max(0, Math.round((100 - utilization) * 100) / 10_000),
      usedValue: utilization,
      limitValue: 100,
      unit: "%",
      resetAt: match[3] ? parseClaudeResetText(match[3], now) : null
    });
  }
  if (buckets.length === 0) {
    return { groups: [], subscription };
  }
  return {
    subscription,
    groups: [
      {
        id: "claude-plan",
        name: subscription ? `Claude ${subscription[0]!.toUpperCase()}${subscription.slice(1)}` : "Claude plan",
        models: [],
        buckets
      }
    ]
  };
}

/**
 * Claude plan usage from Anthropic's OAuth usage endpoint — the same source Claude Code's own
 * `/usage` reads. It answers every window at once (5-hour and weekly) without spending model
 * tokens, unlike the live `rate_limit_event`, which only carries the window closest to its limit.
 *
 *   GET https://api.anthropic.com/api/oauth/usage
 *   { "five_hour": { "utilization": 42.0, "resets_at": "2026-11-29T15:00:00Z" },
 *     "seven_day": { "utilization": 18.0, "resets_at": "2026-12-03T09:00:00Z" },
 *     "seven_day_opus": null, ... }
 */
export const CLAUDE_OAUTH_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";

const OAUTH_USAGE_WINDOWS: Array<{ key: string; label: string; window: "5h" | "weekly" }> = [
  { key: "five_hour", label: "5-hour limit", window: "5h" },
  { key: "seven_day", label: "Weekly · all models", window: "weekly" },
  { key: "seven_day_opus", label: "Weekly · Opus", window: "weekly" },
  { key: "seven_day_sonnet", label: "Weekly · Sonnet", window: "weekly" }
];

/** Parse the OAuth usage JSON into quota buckets (unknown or empty windows are skipped). */
export function parseClaudeOAuthUsage(body: unknown): ProviderQuotaBucket[] {
  if (!body || typeof body !== "object") {
    return [];
  }
  const record = body as Record<string, unknown>;
  const buckets: ProviderQuotaBucket[] = [];
  for (const { key, label, window } of OAUTH_USAGE_WINDOWS) {
    const entry = record[key];
    if (!entry || typeof entry !== "object") {
      continue;
    }
    const { utilization, resets_at: resetsAt } = entry as { utilization?: unknown; resets_at?: unknown };
    if (typeof utilization !== "number" || !Number.isFinite(utilization)) {
      continue;
    }
    const used = Math.max(0, Math.min(100, utilization));
    const resetMs = typeof resetsAt === "string" ? Date.parse(resetsAt) : Number.NaN;
    buckets.push({
      id: `claude-${key.replace(/_/g, "-")}`,
      label,
      window,
      windowLabel: window === "5h" ? "5h" : "Weekly",
      remainingFraction: Math.round((100 - used) * 100) / 10_000,
      usedValue: used,
      limitValue: 100,
      unit: "%",
      resetAt: Number.isFinite(resetMs) ? new Date(resetMs).toISOString() : null
    });
  }
  return buckets;
}

export class ClaudeUsageApiError extends Error {
  constructor(
    message: string,
    readonly httpStatus: number | null
  ) {
    super(message);
    this.name = "ClaudeUsageApiError";
  }
}

export interface ClaudeUsageApiOptions {
  token: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** Read the plan windows for a subscription token. Throws {@link ClaudeUsageApiError}. */
export async function fetchClaudeOAuthUsage(options: ClaudeUsageApiOptions): Promise<ProviderQuotaBucket[]> {
  const timeout = AbortSignal.timeout(options.timeoutMs ?? 10_000);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  let response: Response;
  try {
    response = await (options.fetchImpl ?? fetch)(CLAUDE_OAUTH_USAGE_URL, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${options.token}`,
        "anthropic-beta": "oauth-2025-04-20",
        Accept: "application/json"
      },
      signal
    });
  } catch (error) {
    throw new ClaudeUsageApiError(
      `Claude usage request failed: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300),
      null
    );
  }
  if (!response.ok) {
    const detail = (await response.text().catch(() => "")).replace(/\s+/g, " ").trim().slice(0, 200);
    throw new ClaudeUsageApiError(`Claude usage request returned ${response.status}${detail ? `: ${detail}` : ""}`, response.status);
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new ClaudeUsageApiError("Claude usage response was not JSON", response.status);
  }
  return parseClaudeOAuthUsage(body);
}

export interface ClaudeUsageProbeOptions {
  command: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  /**
   * Send one short prompt before `/usage`. Claude Code learns the plan windows from its own API
   * responses, so a session that has made no request answers `/usage` without them. This spends
   * one small turn of the user's quota: only on an explicit Refresh.
   */
  warmUp?: boolean;
  /**
   * Limit reports Claude attaches to the warm-up turn (`_meta["_claude/rateLimit"]` on usage
   * updates). Fresh numbers even when `/usage` and the usage endpoint can't answer.
   */
  onRateLimit?: (info: AgentRateLimitInfo) => void;
}

export const CLAUDE_WARM_UP_PROMPT = "Reply with just the word: ok";

/** The cheapest model the session offers (Haiku), from session/new's config options. */
export function pickWarmUpModel(configOptions: unknown): string | null {
  if (!Array.isArray(configOptions)) {
    return null;
  }
  const model = configOptions.find(
    (option): option is { id: string; options?: unknown[] } =>
      Boolean(option) && typeof option === "object" && ((option as { id?: unknown }).id === "model" || (option as { category?: unknown }).category === "model")
  );
  const choices: Array<{ value?: unknown; name?: unknown }> = [];
  for (const entry of (model?.options ?? []) as Array<Record<string, unknown>>) {
    // Choices may be grouped: { group, options: [...] }.
    if (Array.isArray(entry?.options)) {
      choices.push(...(entry.options as Array<{ value?: unknown; name?: unknown }>));
    } else if (entry) {
      choices.push(entry);
    }
  }
  const haiku = choices.find(
    (choice) => typeof choice.value === "string" && /haiku/i.test(`${choice.value} ${String(choice.name ?? "")}`)
  );
  return model && haiku ? (haiku.value as string) : null;
}

/**
 * Drive a throwaway Claude ACP session just far enough to run `/usage` (optionally after one
 * short warm-up turn), and return the `/usage` text. The agent's own client requests are
 * refused; nothing else is executed.
 */
export async function runClaudeUsageProbe(options: ClaudeUsageProbeOptions): Promise<string> {
  const timeoutMs = options.timeoutMs ?? 30_000;
  return await new Promise<string>((resolve, reject) => {
    const child = spawn(options.command, options.args, {
      env: options.env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"]
    });
    let buffer = "";
    let stderr = "";
    let text = "";
    let sessionId: string | null = null;
    let settled = false;
    const finish = (error: Error | null, value?: string) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      child.stdin.end();
      child.kill("SIGTERM");
      if (error) {
        reject(error);
      } else {
        resolve(value ?? "");
      }
    };
    const timer = setTimeout(
      () => finish(new Error(`Claude usage probe timed out after ${timeoutMs}ms`)),
      timeoutMs
    );
    timer.unref();
    const send = (message: Record<string, unknown>) => {
      if (!child.stdin.destroyed) {
        child.stdin.write(`${JSON.stringify(message)}\n`);
      }
    };
    child.on("error", (error) => finish(error));
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-2_000);
    });
    child.on("close", (code) => {
      finish(new Error(`Claude usage probe exited (${code}): ${stderr.trim().slice(0, 300)}`));
    });
    const askUsage = () => {
      // Only the /usage answer is parsed, not the warm-up reply.
      text = "";
      send({
        jsonrpc: "2.0",
        id: 3,
        method: "session/prompt",
        params: { sessionId, prompt: [{ type: "text", text: "/usage" }] }
      });
    };
    const sendWarmUp = () => {
      send({
        jsonrpc: "2.0",
        id: 5,
        method: "session/prompt",
        params: { sessionId, prompt: [{ type: "text", text: CLAUDE_WARM_UP_PROMPT }] }
      });
    };
    child.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
        if (!line) {
          continue;
        }
        let message: Record<string, unknown>;
        try {
          message = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (typeof message.method === "string" && message.id !== undefined) {
          send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Not available in usage probe" } });
          continue;
        }
        if (message.method === "session/update") {
          const update = (message.params as { update?: Record<string, unknown> } | undefined)?.update;
          const content = update?.content as { type?: string; text?: string } | undefined;
          const meta = update?._meta as Record<string, unknown> | undefined;
          const rateLimit = meta ? parseAgentRateLimit(meta["_claude/rateLimit"]) : null;
          if (rateLimit) {
            options.onRateLimit?.(rateLimit);
          }
          if (update?.sessionUpdate === "agent_message_chunk" && content?.type === "text") {
            text += content.text ?? "";
          }
          continue;
        }
        if (message.id === 1) {
          if (message.error) {
            finish(new Error(`initialize failed: ${JSON.stringify(message.error)}`));
            return;
          }
          send({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/tmp", mcpServers: [] } });
        } else if (message.id === 2) {
          const result = message.result as { sessionId?: string } | undefined;
          if (message.error || !result?.sessionId) {
            const detail = JSON.stringify(message.error ?? {}).slice(0, 300);
            finish(new Error(`session/new failed: ${detail}`));
            return;
          }
          sessionId = result.sessionId;
          if (!options.warmUp) {
            askUsage();
            return;
          }
          const model = pickWarmUpModel((message.result as { configOptions?: unknown }).configOptions);
          if (model) {
            send({
              jsonrpc: "2.0",
              id: 4,
              method: "session/set_config_option",
              params: { sessionId, configId: "model", value: model }
            });
          } else {
            sendWarmUp();
          }
        } else if (message.id === 4) {
          // A rejected model switch only means the warm-up runs on the default model.
          sendWarmUp();
        } else if (message.id === 5) {
          if (message.error) {
            finish(new Error(`warm-up turn failed: ${JSON.stringify(message.error).slice(0, 300)}`));
            return;
          }
          askUsage();
        } else if (message.id === 3) {
          if (message.error) {
            finish(new Error(`/usage failed: ${JSON.stringify(message.error).slice(0, 300)}`));
            return;
          }
          finish(null, text);
        }
      }
    });
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } });
  });
}

/**
 * What a limit report says when it has no percentage. Claude gives one only once a window nears
 * its limit, so "allowed" without one means the window is well within it.
 */
export function rateLimitStatusLabel(info: AgentRateLimitInfo): string | undefined {
  if (info.status === "rejected") return "Limit reached";
  if (info.utilization !== null) return undefined;
  if (info.status === "allowed_warning") return "Near the limit";
  if (info.status === "allowed") return "Within the limit";
  return undefined;
}

const NO_PERCENT_NOTE = "Claude gives a percentage only when a window nears its limit.";

/** Quota buckets from limit reports Claude attached to turns (one per window, newest wins). */
export function rateLimitBuckets(infos: readonly AgentRateLimitInfo[]): ProviderQuotaBucket[] {
  const byLabel = new Map<string, AgentRateLimitInfo>();
  for (const info of infos) byLabel.set(info.label, info);
  return [...byLabel.values()].map((info) => {
    const statusLabel = rateLimitStatusLabel(info);
    return {
      id: rateLimitBucketId(info),
      label: info.label,
      window: info.window,
      windowLabel: info.window === "5h" ? "5h" : "Weekly",
      remainingFraction:
        info.utilization === null ? null : Math.max(0, Math.round((100 - info.utilization) * 100) / 10_000),
      usedValue: info.utilization,
      limitValue: info.utilization === null ? null : 100,
      unit: "%",
      resetAt: info.resetsAt,
      ...(statusLabel ? { statusLabel } : {}),
      ...(info.utilization === null && info.status !== "rejected" ? { description: NO_PERCENT_NOTE } : {})
    };
  });
}

function rateLimitBucketId(info: AgentRateLimitInfo): string {
  return `claude-${info.label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}`;
}

/**
 * Plan windows a Refresh turn didn't report, from earlier reports (Claude names only the window
 * closest to its limit). A window whose reset has passed is a new, unreported window: since the
 * turn's report wasn't a warning, it is within the limit. An older report still in its window is
 * shown with its age.
 */
export function otherKnownWindows(
  reported: readonly AgentRateLimitInfo[],
  known: readonly (AgentRateLimitInfo & { seenAt: number })[],
  now = Date.now()
): ProviderQuotaBucket[] {
  const reportedWindows = new Set(reported.map((info) => info.window));
  const nearLimit = reported.some((info) => info.status !== "allowed");
  const buckets: ProviderQuotaBucket[] = [];
  for (const info of known) {
    if (reportedWindows.has(info.window)) continue;
    reportedWindows.add(info.window);
    const resetMs = info.resetsAt ? Date.parse(info.resetsAt) : Number.NaN;
    if (Number.isFinite(resetMs) && resetMs <= now) {
      buckets.push({
        id: rateLimitBucketId(info),
        label: info.label,
        window: info.window,
        windowLabel: info.window === "5h" ? "5h" : "Weekly",
        remainingFraction: null,
        usedValue: null,
        limitValue: null,
        unit: "%",
        resetAt: null,
        ...(nearLimit ? {} : { statusLabel: "Within the limit" }),
        description: `Reset ${formatAgo(now - resetMs)} ago; Claude reports it again when it nears the limit.`
      });
    } else {
      const [bucket] = rateLimitBuckets([info]);
      buckets.push({
        ...bucket!,
        description: [bucket!.description, `As of ${formatAgo(now - info.seenAt)} ago`].filter(Boolean).join(" ")
      });
    }
  }
  return buckets;
}

function formatAgo(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours} h` : `${Math.round(hours / 24)} days`;
}
