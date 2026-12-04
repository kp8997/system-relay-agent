import type {
  AuditHistoryItem,
  AuditHistoryResponse,
  AuditHistorySource,
  UsageDailyRow,
  UsageHistoryResponse
} from "../../shared/memory.js";
import type { AdbClient } from "./client.js";

/**
 * Plan 32 Part B: durable usage and audit history store (`HistoryStore` port).
 *
 * Rows use natural keys equal to SQLite IDs so MERGE writes are strictly idempotent.
 */

export interface TurnUsageExportRow {
  id: string;
  sessionId: string;
  messageId: string | null;
  providerId: string;
  modelId: string | null;
  inputTokens: number;
  outputTokens: number;
  cachedReadTokens: number;
  cachedWriteTokens: number;
  thoughtTokens: number;
  totalTokens: number;
  stopReason: string | null;
  durationMs: number;
  createdAt: string;
}

export interface ApprovalExportRow {
  id: string;
  sessionId: string;
  repoName: string | null;
  toolName: string;
  tier: number;
  title: string;
  status: string;
  decision: string | null;
  detailJson: string;
  createdAt: string;
  resolvedAt: string | null;
}

export interface GitActionExportRow {
  id: string;
  sessionId: string | null;
  repoName: string;
  action: string;
  branch: string | null;
  outcome: string;
  url: string | null;
  detailJson: string;
  createdAt: string;
}

export interface BrokerAuditExportRow {
  id: string;
  sessionId: string;
  repoName: string | null;
  action: string;
  scope: string;
  outcome: string;
  detailJson: string;
  createdAt: string;
}

export interface HistoryExportBatch {
  turnUsage: readonly TurnUsageExportRow[];
  approvals: readonly ApprovalExportRow[];
  gitActions: readonly GitActionExportRow[];
  brokerAudits: readonly BrokerAuditExportRow[];
}

export interface AuditHistoryFilter {
  repoName?: string | null;
  source?: AuditHistorySource | "all";
  limit?: number;
}

export interface HistoryStore {
  readonly enabled: boolean;
  exportBatch(batch: HistoryExportBatch): Promise<{ exported: number }>;
  rollupDaily(): Promise<number>;
  getUsageHistory(days: number): Promise<UsageHistoryResponse>;
  getAuditHistory(filter?: AuditHistoryFilter): Promise<AuditHistoryResponse>;
  countRows(): Promise<number>;
}

/** Oracle `VARCHAR2(n)` defaults to n BYTES, so limits are enforced on UTF-8 bytes, not characters. */
const MAX_DETAIL_JSON_BYTES = 3900;
const TRUNCATION_MARK = "…[truncated]";

/** Cuts `value` to at most `maxBytes` UTF-8 bytes without splitting a character. */
export function truncateUtf8(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) {
    return value;
  }
  let out = "";
  let bytes = 0;
  for (const ch of value) {
    const size = Buffer.byteLength(ch, "utf8");
    if (bytes + size > maxBytes) {
      break;
    }
    out += ch;
    bytes += size;
  }
  return out;
}

export function truncateDetailJson(raw: string): string {
  if (Buffer.byteLength(raw, "utf8") <= MAX_DETAIL_JSON_BYTES) {
    return raw;
  }
  const markBytes = Buffer.byteLength(TRUNCATION_MARK, "utf8");
  return `${truncateUtf8(raw, MAX_DETAIL_JSON_BYTES - markBytes)}${TRUNCATION_MARK}`;
}

export class NoopHistoryStore implements HistoryStore {
  readonly enabled = false;

  async exportBatch(): Promise<{ exported: number }> {
    return { exported: 0 };
  }

  async rollupDaily(): Promise<number> {
    return 0;
  }

  async getUsageHistory(days: number): Promise<UsageHistoryResponse> {
    return {
      state: "off",
      days,
      rows: [],
      totals: { turns: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 }
    };
  }

  async getAuditHistory(): Promise<AuditHistoryResponse> {
    return { state: "off", items: [] };
  }

  async countRows(): Promise<number> {
    return 0;
  }
}

export class MemoryHistoryStore implements HistoryStore {
  readonly enabled = true;
  private readonly turns = new Map<string, TurnUsageExportRow>();
  private readonly approvals = new Map<string, ApprovalExportRow>();
  private readonly gitActions = new Map<string, GitActionExportRow>();
  private readonly brokerAudits = new Map<string, BrokerAuditExportRow>();
  private dailyRows: UsageDailyRow[] = [];
  private forceError: string | null = null;

  setForcedError(message: string | null): void {
    this.forceError = message;
  }

  async exportBatch(batch: HistoryExportBatch): Promise<{ exported: number }> {
    if (this.forceError) {
      throw new Error(this.forceError);
    }
    let count = 0;
    for (const row of batch.turnUsage) {
      this.turns.set(row.id, row);
      count += 1;
    }
    for (const row of batch.approvals) {
      this.approvals.set(row.id, { ...row, detailJson: truncateDetailJson(row.detailJson) });
      count += 1;
    }
    for (const row of batch.gitActions) {
      this.gitActions.set(row.id, { ...row, detailJson: truncateDetailJson(row.detailJson) });
      count += 1;
    }
    for (const row of batch.brokerAudits) {
      this.brokerAudits.set(row.id, { ...row, detailJson: truncateDetailJson(row.detailJson) });
      count += 1;
    }
    await this.rollupDaily();
    return { exported: count };
  }

  async rollupDaily(): Promise<number> {
    if (this.forceError) {
      throw new Error(this.forceError);
    }
    const grouped = new Map<string, UsageDailyRow>();
    for (const row of this.turns.values()) {
      const dayUtc = row.createdAt.slice(0, 10);
      const modelId = row.modelId || "default";
      const key = `${dayUtc}\0${row.providerId}\0${modelId}`;
      const existing = grouped.get(key) ?? {
        dayUtc,
        providerId: row.providerId,
        modelId: row.modelId,
        turns: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedReadTokens: 0,
        thoughtTokens: 0,
        totalTokens: 0,
        totalDurationMs: 0
      };
      existing.turns += 1;
      existing.inputTokens += row.inputTokens;
      existing.outputTokens += row.outputTokens;
      existing.cachedReadTokens += row.cachedReadTokens;
      existing.thoughtTokens += row.thoughtTokens;
      existing.totalTokens += row.totalTokens;
      existing.totalDurationMs += row.durationMs;
      grouped.set(key, existing);
    }
    this.dailyRows = [...grouped.values()].sort(
      (a, b) =>
        b.dayUtc.localeCompare(a.dayUtc) ||
        a.providerId.localeCompare(b.providerId) ||
        (a.modelId ?? "").localeCompare(b.modelId ?? "")
    );
    return this.dailyRows.length;
  }

  async getUsageHistory(days: number): Promise<UsageHistoryResponse> {
    if (this.forceError) {
      return {
        state: "degraded",
        days,
        rows: [],
        totals: { turns: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        degradedReason: this.forceError
      };
    }
    const cutoff = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
    const rows = this.dailyRows.filter((row) => row.dayUtc >= cutoff);
    const totals = rows.reduce(
      (acc, row) => ({
        turns: acc.turns + row.turns,
        inputTokens: acc.inputTokens + row.inputTokens,
        outputTokens: acc.outputTokens + row.outputTokens,
        totalTokens: acc.totalTokens + row.totalTokens
      }),
      { turns: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 }
    );
    return { state: "ok", days, rows, totals };
  }

  async getAuditHistory(filter: AuditHistoryFilter = {}): Promise<AuditHistoryResponse> {
    if (this.forceError) {
      return { state: "degraded", items: [], degradedReason: this.forceError };
    }
    const source = filter.source ?? "all";
    const repo = filter.repoName?.trim() || null;
    const limit = Math.min(200, Math.max(1, filter.limit ?? 100));
    const items: AuditHistoryItem[] = [];
    if (source === "all" || source === "approval") {
      for (const row of this.approvals.values()) {
        if (repo && row.repoName !== repo) continue;
        items.push({
          id: row.id,
          source: "approval",
          sessionId: row.sessionId,
          repoName: row.repoName,
          action: `${row.toolName} (Tier ${row.tier})`,
          decisionOrOutcome: row.decision ?? row.status,
          detailSummary: row.title,
          url: null,
          createdAt: row.createdAt
        });
      }
    }
    if (source === "all" || source === "git_action") {
      for (const row of this.gitActions.values()) {
        if (repo && row.repoName !== repo) continue;
        items.push({
          id: row.id,
          source: "git_action",
          sessionId: row.sessionId,
          repoName: row.repoName,
          action: `git:${row.action}${row.branch ? ` (${row.branch})` : ""}`,
          decisionOrOutcome: row.outcome,
          detailSummary: row.detailJson,
          url: row.url,
          createdAt: row.createdAt
        });
      }
    }
    if (source === "all" || source === "broker") {
      for (const row of this.brokerAudits.values()) {
        if (repo && row.repoName !== repo) continue;
        items.push({
          id: row.id,
          source: "broker",
          sessionId: row.sessionId,
          repoName: row.repoName,
          action: `${row.action} (${row.scope})`,
          decisionOrOutcome: row.outcome,
          detailSummary: row.detailJson,
          url: null,
          createdAt: row.createdAt
        });
      }
    }
    items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return { state: "ok", items: items.slice(0, limit) };
  }

  async countRows(): Promise<number> {
    return (
      this.turns.size +
      this.approvals.size +
      this.gitActions.size +
      this.brokerAudits.size
    );
  }
}

export class OracleHistoryStore implements HistoryStore {
  readonly enabled = true;
  private readonly client: AdbClient;

  constructor(client: AdbClient) {
    this.client = client;
  }

  async exportBatch(batch: HistoryExportBatch): Promise<{ exported: number }> {
    let exported = 0;
    await this.client.withConnection(
      async (conn) => {
        for (const row of batch.turnUsage) {
          await conn.execute(
            `MERGE INTO usage_turns t
             USING (SELECT :id AS id FROM DUAL) s ON (t.id = s.id)
             WHEN NOT MATCHED THEN INSERT (
               id, session_id, message_id, provider_id, model_id,
               input_tokens, output_tokens, cached_read_tokens, cached_write_tokens,
               thought_tokens, total_tokens, stop_reason, duration_ms, created_at
             ) VALUES (
               :id, :sessionId, :messageId, :providerId, :modelId,
               :inputTokens, :outputTokens, :cachedReadTokens, :cachedWriteTokens,
               :thoughtTokens, :totalTokens, :stopReason, :durationMs, :createdAt
             )`,
            {
              id: row.id,
              sessionId: row.sessionId,
              messageId: row.messageId,
              providerId: row.providerId,
              modelId: row.modelId,
              inputTokens: row.inputTokens,
              outputTokens: row.outputTokens,
              cachedReadTokens: row.cachedReadTokens,
              cachedWriteTokens: row.cachedWriteTokens,
              thoughtTokens: row.thoughtTokens,
              totalTokens: row.totalTokens,
              stopReason: row.stopReason,
              durationMs: row.durationMs,
              createdAt: new Date(row.createdAt)
            }
          );
          exported += 1;
        }
        for (const row of batch.approvals) {
          await conn.execute(
            `MERGE INTO audit_approvals t
             USING (SELECT :id AS id FROM DUAL) s ON (t.id = s.id)
             WHEN NOT MATCHED THEN INSERT (
               id, session_id, repo_name, tool_name, tier, title, status, decision, detail_json, created_at, resolved_at
             ) VALUES (
               :id, :sessionId, :repoName, :toolName, :tier, :title, :status, :decision, :detailJson, :createdAt, :resolvedAt
             )`,
            {
              id: row.id,
              sessionId: row.sessionId,
              repoName: row.repoName,
              toolName: row.toolName,
              tier: row.tier,
              title: truncateUtf8(row.title, 512),
              status: row.status,
              decision: row.decision,
              detailJson: truncateDetailJson(row.detailJson),
              createdAt: new Date(row.createdAt),
              resolvedAt: row.resolvedAt ? new Date(row.resolvedAt) : null
            }
          );
          exported += 1;
        }
        for (const row of batch.gitActions) {
          await conn.execute(
            `MERGE INTO audit_git_actions t
             USING (SELECT :id AS id FROM DUAL) s ON (t.id = s.id)
             WHEN NOT MATCHED THEN INSERT (
               id, session_id, repo_name, action, branch, outcome, url, detail_json, created_at
             ) VALUES (
               :id, :sessionId, :repoName, :action, :branch, :outcome, :url, :detailJson, :createdAt
             )`,
            {
              id: row.id,
              sessionId: row.sessionId,
              repoName: row.repoName,
              action: row.action,
              branch: row.branch,
              outcome: row.outcome,
              url: row.url ? truncateUtf8(row.url, 1024) : row.url,
              detailJson: truncateDetailJson(row.detailJson),
              createdAt: new Date(row.createdAt)
            }
          );
          exported += 1;
        }
        for (const row of batch.brokerAudits) {
          await conn.execute(
            `MERGE INTO audit_broker_actions t
             USING (SELECT :id AS id FROM DUAL) s ON (t.id = s.id)
             WHEN NOT MATCHED THEN INSERT (
               id, session_id, repo_name, action, scope, outcome, detail_json, created_at
             ) VALUES (
               :id, :sessionId, :repoName, :action, :scope, :outcome, :detailJson, :createdAt
             )`,
            {
              id: row.id,
              sessionId: row.sessionId,
              repoName: row.repoName,
              action: row.action,
              scope: row.scope,
              outcome: row.outcome,
              detailJson: truncateDetailJson(row.detailJson),
              createdAt: new Date(row.createdAt)
            }
          );
          exported += 1;
        }
        await conn.commit();
      },
      { role: "history", ensureSchema: true }
    );
    return { exported };
  }

  async rollupDaily(): Promise<number> {
    return this.client.withConnection(async (conn) => {
      const res = await conn.execute(
        `MERGE INTO usage_daily d
         USING (
           SELECT TO_CHAR(SYS_EXTRACT_UTC(created_at), 'YYYY-MM-DD') AS day_utc,
                  provider_id,
                  NVL(model_id, 'default') AS model_id,
                  COUNT(*) AS turns,
                  NVL(SUM(input_tokens), 0) AS input_tokens,
                  NVL(SUM(output_tokens), 0) AS output_tokens,
                  NVL(SUM(cached_read_tokens), 0) AS cached_read_tokens,
                  NVL(SUM(thought_tokens), 0) AS thought_tokens,
                  NVL(SUM(total_tokens), 0) AS total_tokens,
                  NVL(SUM(duration_ms), 0) AS total_duration_ms
           FROM usage_turns
           GROUP BY TO_CHAR(SYS_EXTRACT_UTC(created_at), 'YYYY-MM-DD'), provider_id, NVL(model_id, 'default')
         ) s
         ON (d.day_utc = s.day_utc AND d.provider_id = s.provider_id AND d.model_id = s.model_id)
         WHEN MATCHED THEN UPDATE SET
           d.turns = s.turns,
           d.input_tokens = s.input_tokens,
           d.output_tokens = s.output_tokens,
           d.cached_read_tokens = s.cached_read_tokens,
           d.thought_tokens = s.thought_tokens,
           d.total_tokens = s.total_tokens,
           d.total_duration_ms = s.total_duration_ms,
           d.updated_at = SYSTIMESTAMP
         WHEN NOT MATCHED THEN INSERT (
           day_utc, provider_id, model_id, turns, input_tokens, output_tokens,
           cached_read_tokens, thought_tokens, total_tokens, total_duration_ms, updated_at
         ) VALUES (
           s.day_utc, s.provider_id, s.model_id, s.turns, s.input_tokens, s.output_tokens,
           s.cached_read_tokens, s.thought_tokens, s.total_tokens, s.total_duration_ms, SYSTIMESTAMP
         )`
      );
      await conn.commit();
      return Number(res.rowsAffected ?? 0);
    });
  }

  async getUsageHistory(days: number): Promise<UsageHistoryResponse> {
    try {
      const cutoff = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
      const rows = await this.client.withConnection(async (conn) => {
        const res = await conn.execute<{
          DAY_UTC: string;
          PROVIDER_ID: string;
          MODEL_ID: string;
          TURNS: number;
          INPUT_TOKENS: number;
          OUTPUT_TOKENS: number;
          CACHED_READ_TOKENS: number;
          THOUGHT_TOKENS: number;
          TOTAL_TOKENS: number;
          TOTAL_DURATION_MS: number;
        }>(
          `SELECT day_utc AS DAY_UTC, provider_id AS PROVIDER_ID, model_id AS MODEL_ID,
                  turns AS TURNS, input_tokens AS INPUT_TOKENS, output_tokens AS OUTPUT_TOKENS,
                  cached_read_tokens AS CACHED_READ_TOKENS, thought_tokens AS THOUGHT_TOKENS,
                  total_tokens AS TOTAL_TOKENS, total_duration_ms AS TOTAL_DURATION_MS
           FROM usage_daily
           WHERE day_utc >= :cutoff
           ORDER BY day_utc DESC, provider_id ASC, model_id ASC`,
          { cutoff }
        );
        return (res.rows ?? []).map(
          (r): UsageDailyRow => ({
            dayUtc: r.DAY_UTC,
            providerId: r.PROVIDER_ID,
            modelId: r.MODEL_ID === "default" ? null : r.MODEL_ID,
            turns: Number(r.TURNS ?? 0),
            inputTokens: Number(r.INPUT_TOKENS ?? 0),
            outputTokens: Number(r.OUTPUT_TOKENS ?? 0),
            cachedReadTokens: Number(r.CACHED_READ_TOKENS ?? 0),
            thoughtTokens: Number(r.THOUGHT_TOKENS ?? 0),
            totalTokens: Number(r.TOTAL_TOKENS ?? 0),
            totalDurationMs: Number(r.TOTAL_DURATION_MS ?? 0)
          })
        );
      });
      const totals = rows.reduce(
        (acc, r) => ({
          turns: acc.turns + r.turns,
          inputTokens: acc.inputTokens + r.inputTokens,
          outputTokens: acc.outputTokens + r.outputTokens,
          totalTokens: acc.totalTokens + r.totalTokens
        }),
        { turns: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 }
      );
      return { state: "ok", days, rows, totals };
    } catch (error) {
      return {
        state: this.client.state === "stopped" ? "stopped" : "degraded",
        days,
        rows: [],
        totals: { turns: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 },
        degradedReason: error instanceof Error ? error.message : String(error)
      };
    }
  }

  async getAuditHistory(filter: AuditHistoryFilter = {}): Promise<AuditHistoryResponse> {
    try {
      const repo = filter.repoName?.trim() || null;
      const source = filter.source ?? "all";
      const limit = Math.min(200, Math.max(1, filter.limit ?? 100));
      const items = await this.client.withConnection(async (conn) => {
        const res = await conn.execute<{
          ID: string;
          SOURCE: AuditHistorySource;
          SESSION_ID: string | null;
          REPO_NAME: string | null;
          ACTION: string;
          OUTCOME: string;
          DETAIL_SUMMARY: string | null;
          URL: string | null;
          CREATED_AT: Date | string;
        }>(
          `SELECT * FROM (
             SELECT id AS ID, 'approval' AS SOURCE, session_id AS SESSION_ID, repo_name AS REPO_NAME,
                    tool_name || ' (Tier ' || TO_CHAR(tier) || ')' AS ACTION,
                    NVL(decision, status) AS OUTCOME, title AS DETAIL_SUMMARY,
                    CAST(NULL AS VARCHAR2(1024)) AS URL, created_at AS CREATED_AT
             FROM audit_approvals
             WHERE (:source = 'all' OR :source = 'approval')
               AND (:repo IS NULL OR repo_name = :repo)
             UNION ALL
             SELECT id AS ID, 'git_action' AS SOURCE, session_id AS SESSION_ID, repo_name AS REPO_NAME,
                    'git:' || action || CASE WHEN branch IS NOT NULL THEN ' (' || branch || ')' ELSE '' END AS ACTION,
                    outcome AS OUTCOME, detail_json AS DETAIL_SUMMARY, url AS URL, created_at AS CREATED_AT
             FROM audit_git_actions
             WHERE (:source = 'all' OR :source = 'git_action')
               AND (:repo IS NULL OR repo_name = :repo)
             UNION ALL
             SELECT id AS ID, 'broker' AS SOURCE, session_id AS SESSION_ID, repo_name AS REPO_NAME,
                    action || ' (' || scope || ')' AS ACTION,
                    outcome AS OUTCOME, detail_json AS DETAIL_SUMMARY,
                    CAST(NULL AS VARCHAR2(1024)) AS URL, created_at AS CREATED_AT
             FROM audit_broker_actions
             WHERE (:source = 'all' OR :source = 'broker')
               AND (:repo IS NULL OR repo_name = :repo)
           )
           ORDER BY CREATED_AT DESC
           FETCH FIRST :lim ROWS ONLY`,
          { source, repo, lim: limit }
        );
        return (res.rows ?? []).map(
          (r): AuditHistoryItem => ({
            id: r.ID,
            source: r.SOURCE,
            sessionId: r.SESSION_ID ?? null,
            repoName: r.REPO_NAME ?? null,
            action: r.ACTION,
            decisionOrOutcome: r.OUTCOME,
            detailSummary: r.DETAIL_SUMMARY ?? "",
            url: r.URL ?? null,
            createdAt: r.CREATED_AT instanceof Date ? r.CREATED_AT.toISOString() : String(r.CREATED_AT)
          })
        );
      });
      return { state: "ok", items };
    } catch (error) {
      return {
        state: this.client.state === "stopped" ? "stopped" : "degraded",
        items: [],
        degradedReason: error instanceof Error ? error.message : String(error)
      };
    }
  }

  async countRows(): Promise<number> {
    return this.client.getSnapshot().counts.historyRows;
  }
}
