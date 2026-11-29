import type { TaskRecord, TaskState } from "../shared/chat.js";
import type { RelayDatabase } from "./db.js";
import { slugifyTaskTitle } from "./prdTasks.js";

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
  /** Read the PRD body (without front matter). */
  readBody(task: TaskRecord): string;
  /** Create an auto session for the task and start its first turn with `prompt`. */
  startTaskTurn(task: TaskRecord, prompt: string): Promise<StartedTaskTurn>;
  /** Cancel the running turn of a session. */
  stopSession(sessionId: string): Promise<void>;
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
  /** Tasks left running by a previous relay process go back to the queue. */
  recoverAfterRestart(): void;
  isRunning(taskId: string): boolean;
  /** Wait for every running task (tests and shutdown). */
  idle(): Promise<void>;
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
  return [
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
    "- End your final reply with exactly one line, either",
    "  `RESULT: done — <one-sentence summary>` or `RESULT: failed — <why it couldn't be done>`.",
    "",
    "---",
    "",
    body.trim()
  ].join("\n");
}

export function createTaskRunner(deps: TaskRunnerDeps): TaskRunner {
  const maxConcurrent = Math.max(1, deps.maxConcurrent ?? DEFAULT_TASK_MAX_CONCURRENT);
  const running = new Map<string, { sessionId: string | null; repo: string | null; done: Promise<void> }>();
  const stopping = new Set<string>();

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

  const start = (task: TaskRecord) => {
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
        const started = await deps.startTaskTurn(task, buildTaskPrompt(task, body));
        entry.sessionId = started.sessionId;
        deps.db.finishTaskRun(run.id, { state: "running", sessionId: started.sessionId });
        const outcome = await started.outcome;
        if (outcome.kind === "cancelled" || stopping.has(task.id)) {
          finish(task, run.id, "cancelled", {});
        } else if (outcome.kind === "error") {
          finish(task, run.id, "failed", { error: outcome.error });
        } else {
          const result = parseTaskResult(outcome.text);
          if (result?.status === "failed") {
            finish(task, run.id, "failed", { error: result.summary || "The agent reported it couldn't finish.", summary: result.summary });
          } else {
            finish(task, run.id, "done", { summary: result?.summary ?? null });
          }
        }
      } catch (error) {
        finish(task, run.id, "failed", { error: error instanceof Error ? error.message : String(error) });
      } finally {
        running.delete(task.id);
        stopping.delete(task.id);
        queueMicrotask(() => runner.tick());
      }
    })();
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
      if (running.size >= maxConcurrent) {
        return;
      }
      const busyRepos = new Set([...running.values()].map((entry) => entry.repo).filter(Boolean));
      const queued = deps.db
        .listTasks()
        .filter((task) => task.state === "queued" && !running.has(task.id))
        .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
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
        start(task);
      }
    },

    async stop(taskId) {
      const entry = running.get(taskId);
      if (!entry) {
        const task = deps.db.getTask(taskId);
        if (task && (task.state === "queued" || task.state === "retrying" || task.state === "waiting_quota")) {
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
        if (task.state === "running" && !running.has(task.id)) {
          setState(task.id, { state: "queued" });
        }
      }
      runner.tick();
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
  return runner;
}
