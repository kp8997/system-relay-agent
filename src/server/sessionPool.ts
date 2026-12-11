import {
  DEFAULT_PROVIDER_ID,
  isOrchestratorModelId,
  type AcpConfigOption,
  type ProviderMeta
} from "../shared/chat.js";
import {
  LiveAcpConnection,
  TurnCancelledError,
  type AcpCapabilitiesSnapshot,
  type AgentRuntime,
  type AutonomousTurnAttach,
  type AutonomousTurnHandler,
  type BuildAcpProcessSpec,
  type RunTurnInput,
  type RunTurnResult
} from "./acpRuntime.js";

const DEFAULT_WARM_IDLE_MS = 1_800_000;
const DEFAULT_MAX_WARM_SESSIONS = 4;

export interface WarmAcpSessionPoolOptions {
  buildProcessSpec: BuildAcpProcessSpec;
  extractProviderMeta?: (
    providerId: string,
    initResult: unknown,
    newSessionResult: unknown
  ) => ProviderMeta | null;
  getExtraFingerprint?: (providerId: string) => string;
  timeoutMs?: number;
  turnMaxMs?: number;
  quietNoticeMs?: number;
  autonomousSettleMs?: number;
  maxBackgroundHoldMs?: number;
  warmIdleMs?: number;
  maxWarmSessions?: number;
}

export interface WarmPoolEntrySnapshot {
  sessionId: string;
  providerId: string;
  busy: boolean;
  turnCount: number;
  lastUsedSeq: number;
  createdAt: string;
  lastUsedAt: string;
  /** The agent's turn ended but it still has background work open (a CI or deploy watch). */
  openBackgroundWork?: boolean;
}

interface PoolEntry {
  sessionId: string;
  providerId: string;
  fingerprint: string;
  connection: LiveAcpConnection;
  busy: boolean;
  turnCount: number;
  lastUsedSeq: number;
  createdAt: string;
  lastUsedAt: string;
  idleTimer: NodeJS.Timeout | null;
}

function normalizeAcpConfigForFingerprint(raw?: Record<string, string>): Record<string, string> {
  if (!raw) {
    return {};
  }
  const entries = Object.entries(raw).sort(([a], [b]) => a.localeCompare(b));
  return Object.fromEntries(entries);
}

function computeSessionFingerprint(input: RunTurnInput, extraFingerprint = ""): string {
  const mode = input.mode ?? (input.repoName === null ? "plan" : "execute");
  const providerId = input.providerId ?? DEFAULT_PROVIDER_ID;
  const normalizedResources = (input.attachedResources ?? [])
    .map((item) => ({
      zone: item.zone,
      path: item.path,
      kind: item.kind ?? ""
    }))
    .sort((a, b) => {
      if (a.zone !== b.zone) {
        return a.zone.localeCompare(b.zone);
      }
      if (a.path !== b.path) {
        return a.path.localeCompare(b.path);
      }
      return a.kind.localeCompare(b.kind);
    });

  return JSON.stringify({
    providerId,
    repoName: input.repoName,
    repoPath: input.repoPath,
    mode,
    model: input.model ?? null,
    effort: input.effort ?? null,
    acpConfig: normalizeAcpConfigForFingerprint(input.acpConfig),
    attachedResources: normalizedResources,
    extraFingerprint
  });
}

/**
 * Maintains warm long-lived ACP connections keyed by session ID across consecutive turns,
 * enforcing idle eviction, LRU capacity limits (without disturbing active turns),
 * fingerprint recycling on mode/resource switches, and clean shutdown disposal.
 */
export class WarmAcpSessionPool implements AgentRuntime {
  private readonly buildProcessSpec: BuildAcpProcessSpec;
  private readonly extractProviderMeta?: (
    providerId: string,
    initResult: unknown,
    newSessionResult: unknown
  ) => ProviderMeta | null;
  private readonly getExtraFingerprint?: (providerId: string) => string;
  private readonly timeoutMs: number | undefined;
  private readonly turnMaxMs: number | undefined;
  private readonly quietNoticeMs: number | undefined;
  private readonly autonomousSettleMs: number | undefined;
  private readonly maxBackgroundHoldMs: number | undefined;
  private readonly warmIdleMs: number;
  private readonly maxWarmSessions: number;
  private readonly entries = new Map<string, PoolEntry>();
  private readonly lastSnapshots = new Map<string, AcpCapabilitiesSnapshot>();
  private autonomousTurnHandler: AutonomousTurnHandler | null = null;
  private accessSeq = 0;
  private closing = false;

  constructor(options: WarmAcpSessionPoolOptions) {
    this.buildProcessSpec = options.buildProcessSpec;
    this.extractProviderMeta = options.extractProviderMeta;
    this.getExtraFingerprint = options.getExtraFingerprint;
    this.timeoutMs = options.timeoutMs;
    this.turnMaxMs = options.turnMaxMs;
    this.quietNoticeMs = options.quietNoticeMs;
    this.autonomousSettleMs = options.autonomousSettleMs;
    this.maxBackgroundHoldMs = options.maxBackgroundHoldMs;
    this.warmIdleMs = Math.max(0, options.warmIdleMs ?? DEFAULT_WARM_IDLE_MS);
    this.maxWarmSessions = Math.max(1, options.maxWarmSessions ?? DEFAULT_MAX_WARM_SESSIONS);
  }

  onAutonomousTurn(handler: AutonomousTurnHandler | null): void {
    this.autonomousTurnHandler = handler;
  }

  getPoolSize(): number {
    return this.entries.size;
  }

  getSessionIds(): string[] {
    return [...this.entries.keys()];
  }

  getPoolSnapshot(): WarmPoolEntrySnapshot[] {
    return [...this.entries.values()].map((entry) => ({
      sessionId: entry.sessionId,
      providerId: entry.providerId,
      busy: entry.busy,
      turnCount: entry.turnCount,
      lastUsedSeq: entry.lastUsedSeq,
      createdAt: entry.createdAt,
      lastUsedAt: entry.lastUsedAt,
      openBackgroundWork: !entry.busy && entry.connection.hasOpenBackgroundWork()
    }));
  }

  private clearIdleTimer(entry: PoolEntry): void {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
  }

  private async disposeEntry(entry: PoolEntry): Promise<void> {
    this.clearIdleTimer(entry);
    if (this.entries.get(entry.sessionId) === entry) {
      this.entries.delete(entry.sessionId);
    }
    entry.busy = false;
    await entry.connection.close();
  }

  private async evictIdleToCapacity(maxAllowedEntries: number): Promise<void> {
    while (this.entries.size > maxAllowedEntries) {
      let oldestPlainIdle: PoolEntry | null = null;
      let oldestBackgroundIdle: PoolEntry | null = null;
      for (const candidate of this.entries.values()) {
        if (candidate.busy) {
          continue;
        }
        if (candidate.connection.hasOpenBackgroundWork()) {
          if (!oldestBackgroundIdle || candidate.lastUsedSeq < oldestBackgroundIdle.lastUsedSeq) {
            oldestBackgroundIdle = candidate;
          }
        } else {
          if (!oldestPlainIdle || candidate.lastUsedSeq < oldestPlainIdle.lastUsedSeq) {
            oldestPlainIdle = candidate;
          }
        }
      }
      const victim = oldestPlainIdle ?? oldestBackgroundIdle;
      if (!victim) {
        // Never terminate sessions actively executing a turn.
        break;
      }
      await this.disposeEntry(victim);
    }
  }

  private armIdleTimer(entry: PoolEntry): void {
    this.clearIdleTimer(entry);
    if (this.closing || this.warmIdleMs <= 0) {
      return;
    }
    const delayMs = entry.connection.hasOpenBackgroundWork()
      ? Math.max(1, entry.connection.getRemainingBackgroundHoldMs())
      : this.warmIdleMs;
    const timer = setTimeout(() => {
      if (this.entries.get(entry.sessionId) === entry && !entry.busy) {
        void this.disposeEntry(entry);
      }
    }, delayMs);
    timer.unref();
    entry.idleTimer = timer;
  }

  private handleAutonomousTurnRequest(entry: PoolEntry, attach: AutonomousTurnAttach): boolean {
    if (
      this.closing ||
      entry.busy ||
      !this.autonomousTurnHandler ||
      this.entries.get(entry.sessionId) !== entry ||
      !entry.connection.isAlive()
    ) {
      return false;
    }

    this.clearIdleTimer(entry);
    entry.busy = true;
    entry.lastUsedSeq = ++this.accessSeq;
    entry.lastUsedAt = new Date().toISOString();

    let attachCalled = false;
    const wrappedAttach: AutonomousTurnAttach = async (handlers) => {
      attachCalled = true;
      try {
        const result = await attach(handlers);
        this.lastSnapshots.set(entry.providerId, entry.connection.getCapabilitiesSnapshot());
        entry.turnCount += 1;
        entry.busy = false;
        entry.lastUsedSeq = ++this.accessSeq;
        entry.lastUsedAt = new Date().toISOString();

        if (this.closing || this.warmIdleMs === 0 || !entry.connection.isAlive()) {
          await this.disposeEntry(entry);
        } else {
          if (this.entries.size > this.maxWarmSessions) {
            await this.evictIdleToCapacity(this.maxWarmSessions);
          }
          if (this.entries.get(entry.sessionId) === entry && entry.connection.isAlive()) {
            this.armIdleTimer(entry);
          }
        }
        return result;
      } catch (error) {
        await this.disposeEntry(entry);
        throw error;
      }
    };

    let accepted = false;
    try {
      accepted = this.autonomousTurnHandler(entry.sessionId, wrappedAttach);
    } catch {
      accepted = false;
    }

    if (!accepted || !attachCalled) {
      entry.busy = false;
      if (!this.closing && this.entries.get(entry.sessionId) === entry && entry.connection.isAlive()) {
        this.armIdleTimer(entry);
      }
      return false;
    }
    return true;
  }

  async runTurn(input: RunTurnInput): Promise<RunTurnResult> {
    if (this.closing) {
      throw new Error("Warm ACP session pool is closed");
    }
    if (input.signal?.aborted) {
      throw new TurnCancelledError();
    }

    const providerId = input.providerId ?? DEFAULT_PROVIDER_ID;
    const fingerprint = computeSessionFingerprint(
      input,
      this.getExtraFingerprint?.(providerId) ?? ""
    );
    let entry = this.entries.get(input.sessionId);

    if (entry) {
      if (entry.busy) {
        throw new Error(`Session "${input.sessionId}" already has an active turn in the pool`);
      }
      this.clearIdleTimer(entry);
      if (!entry.connection.isAlive() || entry.fingerprint !== fingerprint) {
        await this.disposeEntry(entry);
        entry = undefined;
      }
    }

    const includePriorHistory = !entry;

    if (!entry) {
      if (this.warmIdleMs > 0) {
        await this.evictIdleToCapacity(this.maxWarmSessions - 1);
      }

      const providerId = input.providerId ?? DEFAULT_PROVIDER_ID;
      const spec = this.buildProcessSpec({
        sessionId: input.sessionId,
        providerId,
        repoName: input.repoName,
        repoPath: input.repoPath,
        attachedResources: input.attachedResources,
        attachedScopePaths: input.attachedScopePaths,
        mode: input.mode,
        model: input.model,
        effort: input.effort,
        acpConfig: input.acpConfig,
        prompt: input.prompt,
        priorMessages: input.priorMessages
      });

      const extractMeta = this.extractProviderMeta;
      const entryRef: { current?: PoolEntry } = {};
      const connection = new LiveAcpConnection({
        spec,
        providerId,
        defaultSessionId: input.sessionId,
        defaultRepoPath: input.repoPath,
        initialMode: input.mode,
        initialModel: input.model,
        initialEffort: input.effort,
        initialAcpConfig: input.acpConfig,
        initialRepoName: input.repoName,
        resumeAgentSessionId: input.agentSessionId,
        onAgentSession: input.onAgentSession,
        extractProviderMeta: extractMeta
          ? (initRes, newSessionRes) => extractMeta(providerId, initRes, newSessionRes)
          : undefined,
        timeoutMs: this.timeoutMs,
        turnMaxMs: this.turnMaxMs,
        quietNoticeMs: this.quietNoticeMs,
        autonomousSettleMs: this.autonomousSettleMs,
        maxBackgroundHoldMs: this.maxBackgroundHoldMs,
        onAutonomousTurnRequest: (attach) =>
          entryRef.current ? this.handleAutonomousTurnRequest(entryRef.current, attach) : false,
        onBackgroundWorkChange: () => {
          const current = entryRef.current;
          if (current && !this.closing && this.entries.get(input.sessionId) === current && !current.busy) {
            this.armIdleTimer(current);
          }
        }
      });

      const now = new Date().toISOString();
      const createdEntry: PoolEntry = {
        sessionId: input.sessionId,
        providerId,
        fingerprint,
        connection,
        busy: true,
        turnCount: 0,
        lastUsedSeq: ++this.accessSeq,
        createdAt: now,
        lastUsedAt: now,
        idleTimer: null
      };
      entryRef.current = createdEntry;

      connection.onUnexpectedClose(() => {
        if (this.entries.get(input.sessionId) === createdEntry && !createdEntry.busy) {
          this.clearIdleTimer(createdEntry);
          this.entries.delete(input.sessionId);
        }
      });

      this.entries.set(input.sessionId, createdEntry);
      entry = createdEntry;
    } else {
      entry.busy = true;
      entry.lastUsedSeq = ++this.accessSeq;
      entry.lastUsedAt = new Date().toISOString();
    }

    try {
      const wrappedInput: RunTurnInput = {
        ...input,
        onCapabilitiesObserved: (snapshot) => {
          this.lastSnapshots.set(entry!.providerId, snapshot);
          input.onCapabilitiesObserved?.(snapshot);
        }
      };
      const result = await entry.connection.executeTurn(wrappedInput, { includePriorHistory });
      this.lastSnapshots.set(entry.providerId, entry.connection.getCapabilitiesSnapshot());
      entry.turnCount += 1;
      entry.busy = false;
      entry.lastUsedSeq = ++this.accessSeq;
      entry.lastUsedAt = new Date().toISOString();

      if (this.closing || this.warmIdleMs === 0 || !entry.connection.isAlive()) {
        await this.disposeEntry(entry);
      } else {
        if (this.entries.size > this.maxWarmSessions) {
          await this.evictIdleToCapacity(this.maxWarmSessions);
        }
        if (this.entries.get(input.sessionId) === entry && entry.connection.isAlive()) {
          this.armIdleTimer(entry);
        }
      }
      return result;
    } catch (error) {
      await this.disposeEntry(entry);
      throw error;
    }
  }

  async invalidateSession(sessionId: string): Promise<void> {
    const entry = this.entries.get(sessionId);
    if (!entry || entry.busy) {
      return;
    }
    await this.disposeEntry(entry);
  }

  async invalidateByProvider(providerId: string): Promise<number> {
    const idleMatches = [...this.entries.values()].filter(
      (entry) => entry.providerId === providerId && !entry.busy
    );
    await Promise.all(idleMatches.map((entry) => this.disposeEntry(entry)));
    return idleMatches.length;
  }

  getCachedCapabilities(providerId: string): AcpCapabilitiesSnapshot | null {
    for (const entry of this.entries.values()) {
      if (entry.providerId === providerId && entry.connection.isAlive()) {
        return entry.connection.getCapabilitiesSnapshot();
      }
    }
    return this.lastSnapshots.get(providerId) ?? null;
  }

  async setSessionConfigOptions(
    sessionId: string,
    configPatch: Record<string, string>
  ): Promise<{ configOptions: AcpConfigOption[]; configValues: Record<string, string> } | null> {
    const entry = this.entries.get(sessionId);
    if (!entry || entry.busy || !entry.connection.isAlive()) {
      return null;
    }
    const result = await entry.connection.setConfigOptions(configPatch);
    this.lastSnapshots.set(entry.providerId, entry.connection.getCapabilitiesSnapshot());
    // Update the pool fingerprint to match the newly configured model/effort/acpConfig
    // so subsequent turns reuse this live container instead of needlessly respawning.
    const prev = JSON.parse(entry.fingerprint) as {
      providerId: string;
      repoName: string | null;
      repoPath: string;
      mode: string;
      model: string | null;
      effort: string | null;
      acpConfig: Record<string, string>;
      attachedResources: unknown[];
      extraFingerprint?: string;
    };
    const nextAcpConfig = { ...prev.acpConfig, ...result.configValues };
    const nextModel = nextAcpConfig.model ?? configPatch.model ?? prev.model;
    let nextEffort: string | null;
    if (isOrchestratorModelId(nextModel)) {
      delete nextAcpConfig.thought_level;
      delete nextAcpConfig.reasoning_effort;
      nextEffort = null;
    } else {
      nextEffort =
        nextAcpConfig.thought_level ??
        nextAcpConfig.reasoning_effort ??
        configPatch.thought_level ??
        configPatch.effort ??
        prev.effort;
    }
    entry.fingerprint = JSON.stringify({
      ...prev,
      model: nextModel,
      effort: nextEffort,
      acpConfig: normalizeAcpConfigForFingerprint(nextAcpConfig)
    });
    return result;
  }

  async close(): Promise<void> {
    this.closing = true;
    const snapshot = [...this.entries.values()];
    for (const entry of snapshot) {
      this.clearIdleTimer(entry);
    }
    await Promise.all(snapshot.map((entry) => this.disposeEntry(entry)));
  }
}
