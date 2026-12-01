import type {
  BackgroundTaskKind,
  BackgroundTaskRecord,
  BackgroundTaskStatus,
  ToolCallKind
} from "../shared/chat.js";

const DEFAULT_COMMAND_PROMOTION_DELAY_MS = 1_500;
const MAX_TASK_DETAIL_CHARS = 4_096;
const MAX_SUBAGENT_PROMPT_CHARS = 500;

export interface RawToolCallMetadata {
  callId: string;
  toolName?: string;
  title: string;
  status: string;
  detail?: string;
  kind?: ToolCallKind;
  rawInput?: Record<string, unknown>;
  rawOutput?: Record<string, unknown>;
  contentText?: string;
}

export interface BackgroundTaskTracker {
  onToolCall(meta: RawToolCallMetadata): void;
  onNativeBackgroundUpdate(task: BackgroundTaskRecord): void;
  onAssistantDelta(): void;
  onTurnSettled(outcome: "completed" | "failed" | "cancelled"): void;
  hasRunningTasks(): boolean;
  getSnapshot(): BackgroundTaskRecord[];
  dispose(): void;
}

export interface CreateBackgroundTaskTrackerOptions {
  onTaskUpdate: (task: BackgroundTaskRecord) => void;
  promotionDelayMs?: number;
}

function truncateHead(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) {
    return trimmed;
  }
  return `${trimmed.slice(0, maxChars - 1)}…`;
}

function truncateTail(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) {
    return trimmed;
  }
  return `…${trimmed.slice(-(maxChars - 1))}`;
}

function shortenCommandLine(command: string): string {
  const collapsed = command.replace(/\s+/g, " ").trim();
  if (!collapsed) {
    return "Background command";
  }
  if (collapsed.length <= 72) {
    return collapsed;
  }
  return `${collapsed.slice(0, 69)}…`;
}

/**
 * Titles that name the tool, not the command. Claude's first frame for a Bash call is
 * `"Terminal"`, and later frames without a title arrive as `"Tool call"`; the command itself
 * comes in an update. Never let these replace a real command line.
 */
const PLACEHOLDER_TITLES = new Set(["terminal", "tool call", "bash", "run_command", "execute", ""]);

function isPlaceholderTitle(text: string | undefined): boolean {
  return PLACEHOLDER_TITLES.has((text ?? "").trim().toLowerCase());
}

function isSettledToolStatus(rawStatus: string): boolean {
  const normalized = rawStatus.trim().toLowerCase();
  return (
    normalized === "completed" ||
    normalized === "done" ||
    normalized === "success" ||
    normalized === "succeeded" ||
    normalized === "failed" ||
    normalized === "error" ||
    normalized === "cancelled" ||
    normalized === "denied"
  );
}

function isFailureOrCancelStatus(rawStatus: string): "failed" | "cancelled" | null {
  const normalized = rawStatus.trim().toLowerCase();
  if (normalized === "cancelled") {
    return "cancelled";
  }
  if (normalized === "failed" || normalized === "error" || normalized === "denied") {
    return "failed";
  }
  return null;
}

function mapTerminalStatus(
  rawStatus: string,
  exitCode?: number
): Exclude<BackgroundTaskStatus, "running"> {
  const failureOrCancel = isFailureOrCancelStatus(rawStatus);
  if (failureOrCancel) {
    return failureOrCancel;
  }
  if (typeof exitCode === "number" && exitCode !== 0) {
    return "failed";
  }
  return "completed";
}

function readStringField(
  obj: Record<string, unknown> | undefined,
  keys: readonly string[]
): string | undefined {
  if (!obj) {
    return undefined;
  }
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim();
    }
  }
  return undefined;
}

function readNumberField(
  obj: Record<string, unknown> | undefined,
  keys: readonly string[]
): number | undefined {
  if (!obj) {
    return undefined;
  }
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "number" && Number.isFinite(val)) {
      return val;
    }
  }
  return undefined;
}

/**
 * Per-turn tracker synthesizing live `BackgroundTaskRecord` transitions from ACP
 * `tool_call` / `tool_call_update` frames and forward-compatible native updates.
 */
export function createBackgroundTaskTracker(
  options: CreateBackgroundTaskTrackerOptions
): BackgroundTaskTracker {
  const promotionDelayMs = options.promotionDelayMs ?? DEFAULT_COMMAND_PROMOTION_DELAY_MS;
  const tasks = new Map<string, BackgroundTaskRecord>();
  const pendingCommands = new Map<
    string,
    { candidate: BackgroundTaskRecord; timer?: NodeJS.Timeout }
  >();
  /** Calls known to be commands: later frames may omit `kind` and the tool name (Claude). */
  const commandCallIds = new Set<string>();
  /** Output seen while a command runs: Claude sends it before a bare "completed" frame. */
  const commandOutput = new Map<string, string>();
  let disposed = false;

  const emitTask = (task: BackgroundTaskRecord) => {
    if (disposed) {
      return;
    }
    const copy = { ...task };
    tasks.set(copy.id, copy);
    options.onTaskUpdate(copy);
  };

  const clearPendingCommand = (callId: string) => {
    const pending = pendingCommands.get(callId);
    if (!pending) {
      return;
    }
    if (pending.timer) {
      clearTimeout(pending.timer);
    }
    pendingCommands.delete(callId);
  };

  const promotePendingCommand = (callId: string) => {
    const pending = pendingCommands.get(callId);
    if (!pending) {
      return;
    }
    clearPendingCommand(callId);
    if (!tasks.has(callId)) {
      emitTask(pending.candidate);
    }
  };

  return {
    onToolCall(meta: RawToolCallMetadata): void {
      if (disposed) {
        return;
      }

      const toolName = meta.toolName?.trim().toLowerCase() ?? "";
      const rawInput = meta.rawInput;
      const rawOutput = meta.rawOutput;
      const now = new Date().toISOString();

      if (toolName === "manage_subagents") {
        const action = readStringField(rawInput, ["Action", "action"])?.toLowerCase();
        if (action === "kill_all") {
          for (const task of tasks.values()) {
            if (task.kind === "subagent" && task.status === "running") {
              emitTask({ ...task, status: "cancelled", completedAt: now });
            }
          }
        } else if (action === "kill") {
          const rawConversationIds = rawInput?.ConversationIds;
          const ids = Array.isArray(rawConversationIds)
            ? rawConversationIds.filter((item): item is string => typeof item === "string")
            : [];
          for (const task of tasks.values()) {
            if (
              task.kind === "subagent" &&
              task.status === "running" &&
              (ids.includes(task.id) || (task.parentCallId && ids.includes(task.parentCallId)))
            ) {
              emitTask({ ...task, status: "cancelled", completedAt: now });
            }
          }
        }
        return;
      }

      if (toolName === "manage_task") {
        const action = readStringField(rawInput, ["Action", "action"])?.toLowerCase();
        const targetTaskId = readStringField(rawInput, ["TaskId", "taskId"]);
        if (action === "kill" && targetTaskId) {
          for (const task of tasks.values()) {
            if (
              task.status === "running" &&
              (task.id === targetTaskId || targetTaskId.endsWith(`/${task.id}`))
            ) {
              emitTask({ ...task, status: "cancelled", completedAt: now });
            }
          }
        }
        return;
      }

      if (toolName === "invoke_subagent" || meta.kind === "subagent") {
        const existing = tasks.get(meta.callId);
        const role = readStringField(rawInput, ["Role", "role"]);
        const typeName = readStringField(rawInput, ["TypeName", "typeName"]);
        const prompt = readStringField(rawInput, ["Prompt", "prompt"]);
        const failureOrCancel = isFailureOrCancelStatus(meta.status);
        const outputError = readStringField(rawOutput, ["error"]);

        if (!existing) {
          emitTask({
            id: meta.callId,
            kind: "subagent",
            title: role || typeName || meta.title || "Subagent",
            ...(typeName ? { subtitle: typeName } : {}),
            status: failureOrCancel ?? (outputError ? "failed" : "running"),
            startedAt: now,
            ...(failureOrCancel || outputError ? { completedAt: now } : {}),
            ...(prompt
              ? { detail: truncateHead(prompt, MAX_SUBAGENT_PROMPT_CHARS) }
              : outputError
                ? { detail: truncateTail(outputError, MAX_TASK_DETAIL_CHARS) }
                : {})
          });
          return;
        }

        // agy acp v1.5.17 emits an immediate launcher "completed" tool_call_update while
        // the child subagent keeps running asynchronously until turn settlement.
        if (failureOrCancel || outputError) {
          emitTask({
            ...existing,
            status: failureOrCancel ?? "failed",
            completedAt: now,
            ...(outputError ? { detail: truncateTail(outputError, MAX_TASK_DETAIL_CHARS) } : {})
          });
        }
        return;
      }

      if (toolName === "run_workflow" || toolName === "schedule") {
        const kind: BackgroundTaskKind = toolName === "run_workflow" ? "workflow" : "schedule";
        const existing = tasks.get(meta.callId);
        const isDaemon = rawInput?.IsDaemon === true;
        const durationSeconds = readNumberField(rawInput, ["DurationSeconds", "durationSeconds"]);
        const cronExpr = readStringField(rawInput, ["CronExpression", "cronExpression"]);
        const description = readStringField(rawInput, ["Description", "description"]);
        const defaultTitle =
          kind === "workflow"
            ? description || meta.title || "Workflow"
            : cronExpr ||
              (durationSeconds !== undefined ? `${durationSeconds}s timer` : meta.title || "Scheduled task");
        const failureOrCancel = isFailureOrCancelStatus(meta.status);
        const outputText = readStringField(rawOutput, ["output", "error"]) ?? meta.contentText;

        if (!existing) {
          const settled = isSettledToolStatus(meta.status);
          emitTask({
            id: meta.callId,
            kind,
            title: defaultTitle,
            status: failureOrCancel ?? (settled && !isDaemon ? "completed" : "running"),
            startedAt: now,
            ...(isDaemon ? { isDaemon: true } : {}),
            ...(settled && !isDaemon ? { completedAt: now } : {}),
            ...(outputText ? { detail: truncateTail(outputText, MAX_TASK_DETAIL_CHARS) } : {})
          });
          return;
        }

        if (failureOrCancel) {
          emitTask({
            ...existing,
            status: failureOrCancel,
            completedAt: now,
            ...(outputText ? { detail: truncateTail(outputText, MAX_TASK_DETAIL_CHARS) } : {})
          });
        } else if (isSettledToolStatus(meta.status) && !existing.isDaemon && rawOutput) {
          emitTask({
            ...existing,
            status: "completed",
            completedAt: now,
            ...(outputText ? { detail: truncateTail(outputText, MAX_TASK_DETAIL_CHARS) } : {})
          });
        }
        return;
      }

      if (toolName === "run_command" || meta.kind === "execute" || commandCallIds.has(meta.callId)) {
        commandCallIds.add(meta.callId);
        const knownCommand =
          readStringField(rawInput, ["CommandLine", "command", "Command"]) ??
          (isPlaceholderTitle(meta.detail) ? undefined : meta.detail) ??
          (isPlaceholderTitle(meta.title) ? undefined : meta.title);
        const commandLine = knownCommand ?? meta.title;
        const description = readStringField(rawInput, ["description", "Description"]);
        const toolSummary = readStringField(rawInput, ["toolSummary"]);
        const isDaemon = rawInput?.IsDaemon === true;
        const waitMs = readNumberField(rawInput, ["WaitMsBeforeAsync", "waitMsBeforeAsync"]);
        const exitCode = readNumberField(rawOutput, ["exit_code", "exitCode"]);
        const outputText =
          readStringField(rawOutput, ["output", "stderr", "stdout"]) ?? meta.contentText;

        /** A later frame carries the real command: name the task after it (Claude, plan 26). */
        const withCommand = (task: BackgroundTaskRecord): BackgroundTaskRecord =>
          knownCommand && (isPlaceholderTitle(task.subtitle) || isPlaceholderTitle(task.title))
            ? {
                ...task,
                title: toolSummary || description || shortenCommandLine(knownCommand),
                subtitle: knownCommand
              }
            : task;

        if (!isSettledToolStatus(meta.status)) {
          if (outputText) {
            commandOutput.set(meta.callId, outputText);
          }
          const pending = pendingCommands.get(meta.callId);
          if (pending) {
            pending.candidate = withCommand(pending.candidate);
            return;
          }
          const running = tasks.get(meta.callId);
          if (running) {
            const named = withCommand(running);
            if (named !== running) {
              emitTask(named);
            }
            return;
          }
          const candidate: BackgroundTaskRecord = {
            id: meta.callId,
            kind: "command",
            title: toolSummary || description || shortenCommandLine(commandLine),
            subtitle: commandLine,
            status: "running",
            startedAt: now,
            ...(isDaemon ? { isDaemon: true } : {})
          };

          if (isDaemon || (waitMs !== undefined && waitMs <= 1_000)) {
            emitTask(candidate);
            return;
          }

          const timer = setTimeout(() => {
            promotePendingCommand(meta.callId);
          }, promotionDelayMs);
          timer.unref?.();
          pendingCommands.set(meta.callId, { candidate, timer });
          return;
        }

        clearPendingCommand(meta.callId);
        const finalOutput = outputText ?? commandOutput.get(meta.callId);
        commandOutput.delete(meta.callId);
        const existing = tasks.get(meta.callId);
        if (!existing) {
          return;
        }
        emitTask({
          ...withCommand(existing),
          status: mapTerminalStatus(meta.status, exitCode),
          completedAt: now,
          ...(exitCode !== undefined ? { exitCode } : {}),
          ...(finalOutput ? { detail: truncateTail(finalOutput, MAX_TASK_DETAIL_CHARS) } : {})
        });
      }
    },

    onNativeBackgroundUpdate(task: BackgroundTaskRecord): void {
      if (disposed) {
        return;
      }
      clearPendingCommand(task.id);
      const existing = tasks.get(task.id);
      const merged: BackgroundTaskRecord = {
        ...(existing ?? {}),
        ...task,
        startedAt: existing?.startedAt || task.startedAt || new Date().toISOString(),
        ...(task.detail
          ? { detail: truncateTail(task.detail, MAX_TASK_DETAIL_CHARS) }
          : existing?.detail
            ? { detail: existing.detail }
            : {}),
        ...(task.subtitle ?? existing?.subtitle
          ? { subtitle: task.subtitle ?? existing?.subtitle }
          : {})
      };
      emitTask(merged);
    },

    onAssistantDelta(): void {
      if (disposed || pendingCommands.size === 0) {
        return;
      }
      for (const callId of [...pendingCommands.keys()]) {
        promotePendingCommand(callId);
      }
    },

    onTurnSettled(outcome: "completed" | "failed" | "cancelled"): void {
      for (const callId of [...pendingCommands.keys()]) {
        clearPendingCommand(callId);
      }
      if (disposed) {
        return;
      }
      const now = new Date().toISOString();
      for (const task of tasks.values()) {
        if (task.status === "running") {
          emitTask({
            ...task,
            status: outcome,
            completedAt: task.completedAt ?? now
          });
        }
      }
    },

    hasRunningTasks(): boolean {
      for (const task of tasks.values()) {
        if (task.status === "running") {
          return true;
        }
      }
      return false;
    },

    getSnapshot(): BackgroundTaskRecord[] {
      return [...tasks.values()].map((task) => ({ ...task }));
    },

    dispose(): void {
      disposed = true;
      for (const callId of [...pendingCommands.keys()]) {
        clearPendingCommand(callId);
      }
    }
  };
}
