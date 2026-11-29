import { spawn } from "node:child_process";
import type { ProviderQuotaBucket, ProviderQuotaGroup } from "../../shared/chat.js";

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

export interface ClaudeUsageProbeOptions {
  command: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

/**
 * Drive a throwaway Claude ACP session just far enough to run `/usage`, and return its text.
 * The agent's own client requests are refused; nothing else is executed.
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
          send({
            jsonrpc: "2.0",
            id: 3,
            method: "session/prompt",
            params: { sessionId, prompt: [{ type: "text", text: "/usage" }] }
          });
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
