import fs from "node:fs";
import path from "node:path";
import type { AdbHealthState, AdbQuotaStage, AdbStatusResponse } from "../../shared/memory.js";
import type { AdbConfig } from "../config.js";
import {
  ADB_EMBED_MODEL_META_KEY,
  bootstrapAdbSchema,
  embedModelExists,
  type OracleConnectionLike
} from "./ddl.js";

/**
 * Plan 32: lazy Oracle ADB 26ai thin-mode pool with circuit breaker and 20 GB quota classification.
 *
 * - Never initializes an Instant Client (thin mode only).
 * - Never exports wallet paths or passwords outside the relay process.
 */

export interface OraclePoolLike {
  getConnection(): Promise<OracleConnectionLike>;
  close(drainTime?: number): Promise<void>;
}

export interface OracleModuleLike {
  thin?: boolean;
  outFormat?: number;
  fetchAsString?: unknown[];
  OUT_FORMAT_OBJECT?: number;
  CLOB?: unknown;
  DB_TYPE_CLOB?: unknown;
  DB_TYPE_JSON?: unknown;
  createPool(attrs: Record<string, unknown>): Promise<OraclePoolLike>;
}

export interface AdbClientOptions {
  config: AdbConfig;
  oracleModuleLoader?: () => Promise<OracleModuleLike>;
  failureThreshold?: number;
  cooldownMs?: number;
  now?: () => number;
}

export interface AdbHealthCheckResult {
  status: AdbStatusResponse;
  prunedQuotaStage: AdbQuotaStage;
}

export function classifyQuotaStage(usedBytes: number | null, config: AdbConfig): AdbQuotaStage {
  if (usedBytes === null || !Number.isFinite(usedBytes) || usedBytes < 0) {
    return "ok";
  }
  if (usedBytes >= config.hardStopBytes) {
    return "hard_stop";
  }
  if (usedBytes >= config.pauseIndexBytes) {
    return "pause_index";
  }
  if (usedBytes >= config.pruneBytes) {
    return "prune";
  }
  if (usedBytes >= config.warnBytes) {
    return "warn";
  }
  return "ok";
}

export function isStoppedOracleError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return /ORA-01033|ORA-01034|ORA-01089|ORA-12514|ORA-12541|ORA-12543|NJS-500|NJS-503|database.*stopped|not available/i.test(
    msg
  );
}

function hasUsableWallet(walletDir: string | null): walletDir is string {
  if (!walletDir) {
    return false;
  }
  try {
    return (
      fs.existsSync(walletDir) &&
      fs.existsSync(path.join(walletDir, "tnsnames.ora"))
    );
  } catch {
    return false;
  }
}

export class AdbClient {
  readonly config: AdbConfig;
  private readonly loadOracle: () => Promise<OracleModuleLike>;
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly now: () => number;

  private oracleModule: OracleModuleLike | null = null;
  private mainPool: OraclePoolLike | null = null;
  private historyPool: OraclePoolLike | null = null;
  private schemaReady = false;
  private consecutiveFailures = 0;
  private circuitOpenUntil = 0;
  private lastState: AdbHealthState;
  private lastError: string | null = null;
  private lastHealthStatus: AdbStatusResponse;

  constructor(options: AdbClientOptions) {
    this.config = options.config;
    this.loadOracle =
      options.oracleModuleLoader ??
      (async () => {
        const mod = await import("oracledb");
        return (mod.default ?? mod) as unknown as OracleModuleLike;
      });
    this.failureThreshold = options.failureThreshold ?? 3;
    this.cooldownMs = options.cooldownMs ?? 60_000;
    this.now = options.now ?? (() => Date.now());
    const missingOracleCreds =
      options.config.backend === "oracle" &&
      !(options.config.user && options.config.password && options.config.connectString);
    this.lastState =
      options.config.backend === "off"
        ? "off"
        : missingOracleCreds
          ? "degraded"
          : "ok";
    this.lastError = missingOracleCreds
      ? "Oracle ADB credentials are not configured (set ADB_USER, ADB_PASSWORD, ADB_CONNECT_STRING)"
      : null;
    this.lastHealthStatus = {
      backend: options.config.backend,
      state: this.lastState,
      latencyMs: null,
      usedBytes: null,
      capBytes: options.config.capBytes,
      quotaStage: "ok",
      embedModel: options.config.backend === "off" ? null : options.config.embedModel,
      counts: { items: 0, brainNotes: 0, edges: 0, historyRows: 0 },
      lastHealthCheckAt: null,
      degradedReason: this.lastError
    };
  }

  get enabled(): boolean {
    return this.config.backend !== "off";
  }

  get isOracle(): boolean {
    return this.config.backend === "oracle";
  }

  get state(): AdbHealthState {
    if (this.config.backend === "off") {
      return "off";
    }
    if (this.circuitOpenUntil > this.now()) {
      return this.lastState === "stopped" ? "stopped" : "degraded";
    }
    return this.lastState;
  }

  getSnapshot(): AdbStatusResponse {
    return {
      ...this.lastHealthStatus,
      state: this.state,
      degradedReason: this.state === "ok" || this.state === "off" ? null : this.lastError
    };
  }

  setCachedSnapshot(patch: Partial<AdbStatusResponse>): void {
    this.lastHealthStatus = {
      ...this.lastHealthStatus,
      ...patch
    };
    if (patch.state) {
      this.lastState = patch.state;
    }
    if (patch.degradedReason !== undefined) {
      this.lastError = patch.degradedReason;
    }
  }

  isConfiguredForOracle(): boolean {
    return Boolean(
      this.config.backend === "oracle" &&
        this.config.user &&
        this.config.password &&
        this.config.connectString
    );
  }

  private assertCircuitAllowsCall(): void {
    if (this.circuitOpenUntil > this.now()) {
      throw new Error(
        `ADB circuit open (${this.lastState}): ${this.lastError ?? "recent connection failures"}`
      );
    }
  }

  private recordSuccess(): void {
    this.consecutiveFailures = 0;
    this.circuitOpenUntil = 0;
    this.lastState = "ok";
    this.lastError = null;
  }

  recordFailure(error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    this.consecutiveFailures += 1;
    this.lastError = message;
    this.lastState = isStoppedOracleError(error) ? "stopped" : "degraded";
    if (this.consecutiveFailures >= this.failureThreshold) {
      this.circuitOpenUntil = this.now() + this.cooldownMs;
    }
  }

  private async ensurePool(role: "main" | "history"): Promise<OraclePoolLike> {
    if (!this.isConfiguredForOracle()) {
      throw new Error("Oracle ADB credentials are not configured (set ADB_USER, ADB_PASSWORD, ADB_CONNECT_STRING)");
    }
    if (role === "history" && (!this.config.historyUser || !this.config.historyPassword)) {
      return this.ensurePool("main");
    }
    const existing = role === "history" ? this.historyPool : this.mainPool;
    if (existing) {
      return existing;
    }
    const oracledb = await this.loadOracle();
    this.oracleModule = oracledb;
    if (typeof oracledb.OUT_FORMAT_OBJECT === "number") {
      oracledb.outFormat = oracledb.OUT_FORMAT_OBJECT;
    }
    if (oracledb.CLOB !== undefined) {
      oracledb.fetchAsString = [oracledb.CLOB];
    }
    const user = role === "history" ? this.config.historyUser! : this.config.user!;
    const password = role === "history" ? this.config.historyPassword! : this.config.password!;
    const poolAttrs: Record<string, unknown> = {
      user,
      password,
      connectString: this.config.connectString!,
      poolMin: 0,
      poolMax: this.config.poolMax,
      poolIncrement: 1,
      queueTimeout: Math.min(this.config.callTimeoutMs, 5_000)
    };
    if (hasUsableWallet(this.config.walletDir)) {
      poolAttrs.configDir = this.config.walletDir;
      poolAttrs.walletLocation = this.config.walletDir;
      if (this.config.walletPassword) {
        poolAttrs.walletPassword = this.config.walletPassword;
      }
    }
    const pool = await oracledb.createPool(poolAttrs);
    if (role === "history") {
      this.historyPool = pool;
    } else {
      this.mainPool = pool;
    }
    return pool;
  }

  /**
   * Bind long text as a CLOB. In thin mode a plain string longer than the database's max string
   * size is sent as a LONG bind, which Oracle rejects in MERGE/INSERT ... SELECT statements
   * (seen as ORA-03146 while indexing long messages and documents).
   */
  clobBind(text: string): unknown {
    const type = this.oracleModule?.DB_TYPE_CLOB ?? this.oracleModule?.CLOB;
    return type === undefined ? text : { val: text, type };
  }

  async withConnection<T>(
    fn: (conn: OracleConnectionLike) => Promise<T>,
    options: { role?: "main" | "history"; ensureSchema?: boolean } = {}
  ): Promise<T> {
    this.assertCircuitAllowsCall();
    const role = options.role ?? "main";
    let conn: OracleConnectionLike | null = null;
    try {
      const pool = await this.ensurePool(role);
      conn = await pool.getConnection();
      if (options.ensureSchema !== false && !this.schemaReady && role === "main") {
        await bootstrapAdbSchema(conn, {
          embedModel: this.config.embedModel,
          embedModelUri: this.config.embedModelUri
        });
        this.schemaReady = true;
      }
      const result = await fn(conn);
      this.recordSuccess();
      return result;
    } catch (error) {
      this.recordFailure(error);
      throw error;
    } finally {
      if (conn) {
        await conn.close().catch(() => {});
      }
    }
  }

  async healthCheck(options: { bypassCircuit?: boolean } = {}): Promise<AdbStatusResponse> {
    if (this.config.backend === "off") {
      return this.getSnapshot();
    }
    if (options.bypassCircuit) {
      this.circuitOpenUntil = 0;
    }
    if (this.config.backend === "memory") {
      this.setCachedSnapshot({
        state: "ok",
        latencyMs: 1,
        lastHealthCheckAt: new Date(this.now()).toISOString(),
        degradedReason: null
      });
      return this.getSnapshot();
    }
    const started = this.now();
    try {
      const measured = await this.withConnection(async (conn) => {
        await conn.execute("SELECT 1 FROM DUAL");
        let usedBytes: number | null = null;
        try {
          const segRes = await conn.execute<{ USED_BYTES?: number }>(
            "SELECT NVL(SUM(bytes), 0) AS USED_BYTES FROM USER_SEGMENTS"
          );
          const raw = segRes.rows?.[0]?.USED_BYTES;
          if (typeof raw === "number" && Number.isFinite(raw)) {
            usedBytes = raw;
          }
        } catch {
          usedBytes = null;
        }
        let items = 0;
        let brainNotes = 0;
        let edges = 0;
        let historyRows = 0;
        let embedModel = this.config.embedModel;
        try {
          const cntRes = await conn.execute<{
            ITEMS?: number;
            BRAIN_NOTES?: number;
          }>(
            `SELECT COUNT(*) AS ITEMS,
                    SUM(CASE WHEN source_kind = 'brain_note' THEN 1 ELSE 0 END) AS BRAIN_NOTES
             FROM memory_items`
          );
          items = Number(cntRes.rows?.[0]?.ITEMS ?? 0);
          brainNotes = Number(cntRes.rows?.[0]?.BRAIN_NOTES ?? 0);
          const edgeRes = await conn.execute<{ EDGES?: number }>(
            "SELECT COUNT(*) AS EDGES FROM memory_edges"
          );
          edges = Number(edgeRes.rows?.[0]?.EDGES ?? 0);
          const histRes = await conn.execute<{ N?: number }>(
            `SELECT (SELECT COUNT(*) FROM usage_turns)
                  + (SELECT COUNT(*) FROM audit_approvals)
                  + (SELECT COUNT(*) FROM audit_git_actions)
                  + (SELECT COUNT(*) FROM audit_broker_actions) AS N FROM DUAL`
          );
          historyRows = Number(histRes.rows?.[0]?.N ?? 0);
          const metaRes = await conn.execute<{ VALUE?: string }>(
            "SELECT value AS VALUE FROM memory_meta WHERE key = :key",
            { key: ADB_EMBED_MODEL_META_KEY }
          );
          if (metaRes.rows?.[0]?.VALUE) {
            embedModel = metaRes.rows[0].VALUE;
          }
        } catch {
          // Schema tables may not have rows yet.
        }
        // A reachable database without the model can't index or search (ORA-40284), so the
        // health check must not report it as ok.
        const modelPresent = await embedModelExists(conn, this.config.embedModel);
        return { usedBytes, items, brainNotes, edges, historyRows, embedModel, modelPresent };
      });
      const quotaStage = classifyQuotaStage(measured.usedBytes, this.config);
      const modelMissing = measured.modelPresent === false;
      const nextState: AdbHealthState =
        quotaStage === "hard_stop" || modelMissing ? "degraded" : "ok";
      this.setCachedSnapshot({
        backend: "oracle",
        state: nextState,
        latencyMs: Math.max(1, this.now() - started),
        usedBytes: measured.usedBytes,
        capBytes: this.config.capBytes,
        quotaStage,
        embedModel: measured.embedModel,
        counts: {
          items: measured.items,
          brainNotes: measured.brainNotes,
          edges: measured.edges,
          historyRows: measured.historyRows
        },
        lastHealthCheckAt: new Date(this.now()).toISOString(),
        degradedReason:
          quotaStage === "hard_stop"
            ? "ADB storage reached 19 GB hard-stop guardrail"
            : modelMissing
              ? `Embedding model ${this.config.embedModel} is not loaded in this database: load it with DBMS_VECTOR.LOAD_ONNX_MODEL or set ADB_EMBED_MODEL_URI`
              : null
      });
      return this.getSnapshot();
    } catch (error) {
      this.setCachedSnapshot({
        state: this.state,
        latencyMs: Math.max(1, this.now() - started),
        lastHealthCheckAt: new Date(this.now()).toISOString(),
        degradedReason: error instanceof Error ? error.message : String(error)
      });
      return this.getSnapshot();
    }
  }

  async close(): Promise<void> {
    await Promise.all([
      this.mainPool?.close(2).catch(() => {}),
      this.historyPool?.close(2).catch(() => {})
    ]);
    this.mainPool = null;
    this.historyPool = null;
  }
}
