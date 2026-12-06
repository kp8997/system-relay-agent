import type { TaskRecord, TaskState } from "../shared/chat.js";
import type { RelayDatabase } from "./db.js";
import { formatSlashCommandLine, parseLeadingSlashCommand } from "../shared/slashCommand.js";
import { slugifyTaskTitle, stripHtmlComments } from "./prdTasks.js";
import { buildTaskVerificationInstructions } from "./verification.js";

/**
 * PRD task runner: ticked tasks run on their own, in auto sessions, with no browser attached.
 *
 *   draft ──tick Run automatically──▶ queued ──worker──▶ running ──▶ done | failed | cancelled
 *     ▲                                 │
 *     └────────untick Run automatically─┘
 *
 * Limits: TASK_MAX_CONCURRENT tasks at once (default 2) and never two on the same repository.
 */

export type TurnOutcome =
  | { kind: "done"; text: string }
  | { kind: "error"; error: string }
  | { kind: "cancelled" };

export interface StartedTaskTurn {
  sessionId: string;
  outcome: Promise<TurnOutcome>;
}

export interface TaskRunnerDeps {
  db: RelayDatabase;
  /** Continue a task in its existing session after a relay restart. */
  resumeTaskTurn?(sessionId: string, prompt: string): Promise<StartedTaskTurn | null>;
  /** When the task's agent reported its usage limit resets (live rate-limit info), if known. */
  quotaResetAt?(task: TaskRecord): string | null;
  /** Retry delays (ms) for transient failures; default 1 min then 5 min. */
  retryDelaysMs?: readonly number[];
  /** Wait when a usage limit was hit but no reset time is known (default 60 min). */
  quotaFallbackWaitMs?: number;
  /** How often waiting tasks are re-checked (default 30 s). */
  schedulerIntervalMs?: number;
  now?(): number;
  /** Read the PRD body (without front matter). */
  readBody(task: TaskRecord): string;
  /** Create an auto session for the task and start its first turn with `prompt`. */
  startTaskTurn(task: TaskRecord, prompt: string): Promise<StartedTaskTurn>;
  /** Cancel the running turn of a session. */
  stopSession(sessionId: string): Promise<void>;
  /** Run verification for a finished task (tasks with `verify` set) and wait for the result. */
  verifyTask?(task: TaskRecord, sessionId: string): Promise<{ state: "passed" | "failed" | "error" | string; reason: string | null }>;
  maxConcurrent?: number;
  onTaskChanged?(task: TaskRecord): void;
}

export interface TaskRunner {
  /** React to a task edit or auto-run toggle. */
  handleTaskChanged(task: TaskRecord): void;
  /** Start queued tasks that fit the limits. */
  tick(): void;
  stop(taskId: string): Promise<TaskRecord | null>;
  runAgain(taskId: string): TaskRecord | null;
  /**
   * Tasks left running by a previous relay process go back to the queue and continue in their own
   * session when the limits allow (ahead of other queued tasks).
   */
  recoverAfterRestart(): void;
  isRunning(taskId: string): boolean;
  /** Wait for every running task (tests and shutdown). */
  idle(): Promise<void>;
  /** Move retrying / waiting_quota tasks whose wait is over back to the queue. */
  releaseDueTasks(): void;
  /**
   * The relay is shutting down: start nothing new, and leave a task whose turn gets interrupted
   * in "running" so the next relay process resumes it (`recoverAfterRestart`).
   */
  beginDrain(): void;
  dispose(): void;
}

export type FailureClass =
  | { kind: "transient"; maxRetries: number }
  | { kind: "quota" }
  | { kind: "fatal"; message: string };

/**
 * Decide what a failed turn means for an unattended task:
 *  - transient (agent crash, sandbox or network trouble): retry twice;
 *  - stopped for silence (idle limit): retry once;
 *  - usage limit: wait for the reset;
 *  - everything else (not signed in, 60-min limit, other errors): fail with the reason.
 */
export function classifyTaskFailure(error: string): FailureClass {
  if (/isn't signed in|not signed in|authentication required|invalid (bearer token|api key)/i.test(error)) {
    return { kind: "fatal", message: error };
  }
  if (/turn limit|reached the .* limit/i.test(error)) {
    return { kind: "fatal", message: `Took longer than the turn limit. Retry gives it another run. (${error})` };
  }
  if (/rate.?limit|usage limit|quota|\b429\b|limit reached|overloaded|resource.?exhausted/i.test(error)) {
    return { kind: "quota" };
  }
  if (/timed out: no activity/i.test(error)) {
    return { kind: "transient", maxRetries: 1 };
  }
  if (/ACP process failed|exited|ECONNRESET|ETIMEDOUT|ECONNREFUSED|EAI_AGAIN|socket hang up|proxy|\b50[234]\b|docker|sandbox|connection is closed/i.test(error)) {
    return { kind: "transient", maxRetries: 2 };
  }
  return { kind: "fatal", message: error };
}

export const DEFAULT_TASK_MAX_CONCURRENT = 2;

const RESULT_LINE = /^\s*RESULT:\s*(done|failed)\b\s*[—–:-]*\s*(.*)$/gim;

/** Read the agent's closing "RESULT: done|failed — summary" line (last one wins). */
export function parseTaskResult(text: string): { status: "done" | "failed"; summary: string } | null {
  let last: { status: "done" | "failed"; summary: string } | null = null;
  for (const match of text.matchAll(RESULT_LINE)) {
    last = { status: match[1]!.toLowerCase() as "done" | "failed", summary: (match[2] ?? "").trim() };
  }
  return last;
}

export function taskBranchName(task: TaskRecord): string {
  return task.branch?.trim() || `task/${slugifyTaskTitle(task.title)}`;
}

/** The first prompt of an auto session: working rules, then the PRD. */
export function buildTaskPrompt(task: TaskRecord, body: string): string {
  const branch = taskBranchName(task);
  // A leading `/skill` must start the prompt, or Claude Code reads it as plain text.
  const command = parseLeadingSlashCommand(body);
  const prd = stripHtmlComments(command ? command.rest : body);
  const lead = command ? [formatSlashCommandLine(command), ""] : [];
  const verifyRules =
    task.verify !== "none" ? [buildTaskVerificationInstructions(task.verify)] : [];
  return [
    ...lead,
    "You are working on an automated task from the user's task queue. Nobody is watching live, so work",
    "carefully and only ask questions when you truly can't continue.",
    "",
    `Task: ${task.title}`,
    "",
    "Rules:",
    `- Work in the repository in the current directory, on the branch \`${branch}\`. Create it from the`,
    "  current branch if it doesn't exist. Never commit directly to main or master.",
    "- Commit your changes with clear messages when the work is done. Don't push unless the task says so.",
    "- Stay inside the task's scope; don't touch what it marks as out of scope.",
    ...verifyRules,
    "- End your final reply with exactly one line, either",
    "  `RESULT: done — <one-sentence summary>` or `RESULT: failed — <why it couldn't be done>`.",
    "",
    "---",
    "",
    prd.trim()
  ].join("\n");
}

export const RESUME_PROMPT =
  "The relay restarted while you were working on this task. Continue from where you stopped, " +
  "and end with the RESULT line as instructed.";

const RESTART_ERROR = "The relay restarted";

export function createTaskRunner(deps: TaskRunnerDeps): TaskRunner {
  const maxConcurrent = Math.max(1, deps.maxConcurrent ?? DEFAULT_TASK_MAX_CONCURRENT);
  const retryDelays = deps.retryDelaysMs ?? [60_000, 5 * 60_000];
  const quotaFallbackWaitMs = deps.quotaFallbackWaitMs ?? 60 * 60_000;
  const now = deps.now ?? (() => Date.now());
  const running = new Map<string, { sessionId: string | null; repo: string | null; done: Promise<void> }>();
  const stopping = new Set<string>();
  /** Tasks a restart interrupted, waiting for a slot to continue in their own session. */
  const resumeSessions = new Map<string, string>();

  const setState = (taskId: string, patch: Parameters<RelayDatabase["updateTaskState"]>[1]) => {
    const updated = deps.db.updateTaskState(taskId, patch);
    if (updated) {
      deps.onTaskChanged?.(updated);
    }
    return updated;
  };

  const finish = (task: TaskRecord, runId: string, state: TaskState, extra: { error?: string | null; summary?: string | null }) => {
    deps.db.finishTaskRun(runId, { state, error: extra.error ?? null, summary: extra.summary ?? null });
    setState(task.id, { state, lastError: state === "failed" ? extra.error ?? "Failed" : null, nextAttemptAt: null });
  };

  /** Retries in a row for this task (since the last run that wasn't an automatic retry). */
  const consecutiveRetries = (taskId: string): number => {
    let count = 0;
    for (const run of deps.db.listTaskRuns(taskId).slice(1)) {
      if (run.state !== "retrying") {
        break;
      }
      count += 1;
    }
    return count;
  };

  const handleFailure = (task: TaskRecord, runId: string, error: string) => {
    const failure = classifyTaskFailure(error);
    if (failure.kind === "quota") {
      const reset = deps.quotaResetAt?.(task) ?? null;
      const resumeAt =
        reset && Date.parse(reset) > now() ? reset : new Date(now() + quotaFallbackWaitMs).toISOString();
      deps.db.finishTaskRun(runId, { state: "waiting_quota", error });
      setState(task.id, { state: "waiting_quota", nextAttemptAt: resumeAt, lastError: `Usage limit reached; resuming at ${resumeAt}.` });
      ensureScheduler();
      return;
    }
    if (failure.kind === "transient") {
      const done = consecutiveRetries(task.id);
      if (done < Math.min(failure.maxRetries, retryDelays.length)) {
        const delay = retryDelays[done] ?? retryDelays.at(-1)!;
        deps.db.finishTaskRun(runId, { state: "retrying", error });
        setState(task.id, {
          state: "retrying",
          nextAttemptAt: new Date(now() + delay).toISOString(),
          lastError: `${error} (retry ${done + 1} of ${failure.maxRetries})`
        });
        ensureScheduler();
        return;
      }
      finish(task, runId, "failed", { error: `${error} (gave up after ${done} ${done === 1 ? "retry" : "retries"})` });
      return;
    }
    finish(task, runId, "failed", { error: failure.message });
  };

  let scheduler: ReturnType<typeof setInterval> | null = null;
  let disposed = false;
  let draining = false;
  const ensureScheduler = () => {
    if (scheduler || disposed) {
      return;
    }
    scheduler = setInterval(() => runner.releaseDueTasks(), deps.schedulerIntervalMs ?? 30_000);
    scheduler.unref?.();
  };

  const start = (task: TaskRecord, resumeSessionId: string | null = null) => {
    resumeSessions.delete(task.id);
    const attempt = task.attempts + 1;
    setState(task.id, { state: "running", attempts: attempt, lastError: null });
    const run = deps.db.startTaskRun({ taskId: task.id, sessionId: null, attempt });
    const entry: { sessionId: string | null; repo: string | null; done: Promise<void> } = {
      sessionId: null,
      repo: task.repo,
      done: Promise.resolve()
    };
    running.set(task.id, entry);

    entry.done = (async () => {
      try {
        if (!task.repo) {
          finish(task, run.id, "failed", { error: "Choose a repository for this task before running it." });
          return;
        }
        let body: string;
        try {
          body = deps.readBody(task);
        } catch {
          finish(task, run.id, "failed", { error: "The task's PRD file couldn't be read." });
          return;
        }
        const resumed =
          resumeSessionId && deps.resumeTaskTurn
            ? await deps.resumeTaskTurn(resumeSessionId, RESUME_PROMPT)
            : null;
        const started = resumed ?? (await deps.startTaskTurn(task, buildTaskPrompt(task, body)));
        entry.sessionId = started.sessionId;
        deps.db.finishTaskRun(run.id, { state: "running", sessionId: started.sessionId });
        const outcome = await started.outcome;
        if (draining && outcome.kind !== "done" && !stopping.has(task.id)) {
          // Interrupted by the relay shutting down, not by the user: keep it running.
          return;
        }
        if (outcome.kind === "cancelled" || stopping.has(task.id)) {
          finish(task, run.id, "cancelled", {});
        } else if (outcome.kind === "error") {
          handleFailure(task, run.id, outcome.error);
        } else {
          const result = parseTaskResult(outcome.text);
          const latest = deps.db.getTask(task.id) ?? task;
          if (result?.status === "failed") {
            finish(task, run.id, "failed", { error: result.summary || "The agent reported it couldn't finish.", summary: result.summary });
          } else if (latest.verify !== "none" && deps.verifyTask && !stopping.has(task.id)) {
            // Done only once verification passes; the media lands in the run history.
            const verdict = await deps.verifyTask(latest, started.sessionId);
            if (stopping.has(task.id)) {
              finish(task, run.id, "cancelled", {});
            } else if (verdict.state === "passed") {
              finish(task, run.id, "done", { summary: [result?.summary, "verified"].filter(Boolean).join(" · ") });
            } else {
              finish(task, run.id, "failed", {
                error: `Verification ${verdict.state === "failed" ? "failed" : "couldn't run"}: ${verdict.reason ?? "see the report in the session"}`,
                summary: result?.summary ?? null
              });
            }
          } else {
            finish(task, run.id, "done", { summary: result?.summary ?? null });
          }
        }
      } catch (error) {
        handleFailure(task, run.id, error instanceof Error ? error.message : String(error));
      } finally {
        running.delete(task.id);
        stopping.delete(task.id);
        queueMicrotask(() => {
          try {
            runner.tick();
          } catch {
            // Database closed during shutdown.
          }
        });
      }
    })().catch(() => {
      // Recording the outcome failed (database closed during shutdown); nothing left to do.
    });
  };

  const runner: TaskRunner = {
    handleTaskChanged(task) {
      if (task.autoRun && task.state === "draft") {
        setState(task.id, { state: "queued" });
      } else if (!task.autoRun && task.state === "queued") {
        setState(task.id, { state: "draft" });
      }
      runner.tick();
    },

    tick() {
      if (draining || running.size >= maxConcurrent) {
        return;
      }
      const busyRepos = new Set([...running.values()].map((entry) => entry.repo).filter(Boolean));
      const queued = deps.db
        .listTasks()
        .filter((task) => task.state === "queued" && !running.has(task.id))
        // Tasks a restart interrupted go first: they were already running.
        .sort(
          (a, b) =>
            Number(resumeSessions.has(b.id)) - Number(resumeSessions.has(a.id)) ||
            a.updatedAt.localeCompare(b.updatedAt)
        );
      for (const task of queued) {
        if (running.size >= maxConcurrent) {
          break;
        }
        if (task.repo && busyRepos.has(task.repo)) {
          continue;
        }
        if (task.repo) {
          busyRepos.add(task.repo);
        }
        start(task, resumeSessions.get(task.id) ?? null);
      }
    },

    async stop(taskId) {
      const entry = running.get(taskId);
      if (!entry) {
        const task = deps.db.getTask(taskId);
        if (task && (task.state === "queued" || task.state === "retrying" || task.state === "waiting_quota")) {
          resumeSessions.delete(taskId);
          return setState(taskId, { state: "cancelled", nextAttemptAt: null });
        }
        return task;
      }
      stopping.add(taskId);
      if (entry.sessionId) {
        await deps.stopSession(entry.sessionId);
      }
      await entry.done;
      return deps.db.getTask(taskId);
    },

    runAgain(taskId) {
      const task = deps.db.getTask(taskId);
      if (!task || running.has(taskId)) {
        return task;
      }
      deps.db.setTaskAutoRun(taskId, true);
      const queued = setState(taskId, { state: "queued", lastError: null, nextAttemptAt: null });
      runner.tick();
      return queued;
    },

    recoverAfterRestart() {
      for (const task of deps.db.listTasks()) {
        if (running.has(task.id)) {
          continue;
        }
        if (task.state === "running" || task.state === "blocked") {
          // Close the interrupted run and queue the task to continue in the same session (not from
          // scratch) once the concurrency and one-per-repository limits allow it.
          const lastRun = deps.db.listTaskRuns(task.id)[0];
          if (lastRun && lastRun.state === "running") {
            deps.db.finishTaskRun(lastRun.id, { state: "cancelled", error: RESTART_ERROR });
          }
          if (lastRun?.sessionId) {
            resumeSessions.set(task.id, lastRun.sessionId);
          }
          setState(task.id, { state: "queued", attempts: Math.max(0, task.attempts - 1) });
        }
      }
      runner.releaseDueTasks();
      runner.tick();
    },

    releaseDueTasks() {
      let stillWaiting = false;
      for (const task of deps.db.listTasks()) {
        if (task.state !== "retrying" && task.state !== "waiting_quota") {
          continue;
        }
        if (!task.nextAttemptAt || Date.parse(task.nextAttemptAt) <= now()) {
          setState(task.id, { state: "queued", nextAttemptAt: null });
        } else {
          stillWaiting = true;
        }
      }
      // Only keep the scheduler alive while something is waiting.
      if (stillWaiting) {
        ensureScheduler();
      } else if (scheduler) {
        clearInterval(scheduler);
        scheduler = null;
      }
      runner.tick();
    },

    beginDrain() {
      draining = true;
    },

    dispose() {
      disposed = true;
      if (scheduler) {
        clearInterval(scheduler);
        scheduler = null;
      }
    },

    isRunning(taskId) {
      return running.has(taskId);
    },

    async idle() {
      while (running.size > 0) {
        await Promise.all([...running.values()].map((entry) => entry.done));
      }
    }
  };
  // Queued tasks an earlier restart interrupted, and the relay restarted again before they got a
  // slot, still continue in their own session.
  for (const task of deps.db.listTasks()) {
    if (task.state !== "queued") {
      continue;
    }
    const lastRun = deps.db.listTaskRuns(task.id)[0];
    if (lastRun?.state === "cancelled" && lastRun.error === RESTART_ERROR && lastRun.sessionId) {
      resumeSessions.set(task.id, lastRun.sessionId);
    }
  }
  runner.releaseDueTasks();
  return runner;
}
