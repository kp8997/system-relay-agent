import { afterEach, describe, expect, it, vi } from "vitest";
import type { BackgroundTaskRecord } from "../../shared/chat.js";
import { createBackgroundTaskTracker } from "../backgroundTaskTracker.js";

describe("BackgroundTaskTracker", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("ignores fast <1s foreground commands and promotes long-running, async, daemon, or assistant-delta commands", () => {
    vi.useFakeTimers();
    const emitted: BackgroundTaskRecord[] = [];
    const tracker = createBackgroundTaskTracker({
      promotionDelayMs: 1500,
      onTaskUpdate(task) {
        emitted.push(task);
      }
    });

    // Fast foreground command completes in 100ms -> never promoted
    tracker.onToolCall({
      callId: "cmd-fast",
      toolName: "run_command",
      kind: "execute",
      title: "ls -la",
      status: "in_progress",
      rawInput: { CommandLine: "ls -la", WaitMsBeforeAsync: 5000 }
    });
    vi.advanceTimersByTime(100);
    tracker.onToolCall({
      callId: "cmd-fast",
      toolName: "run_command",
      kind: "execute",
      title: "ls -la",
      status: "completed",
      rawOutput: { output: "file.txt", exit_code: 0 }
    });
    expect(emitted).toHaveLength(0);

    // Async command with WaitMsBeforeAsync <= 1000 promotes immediately
    tracker.onToolCall({
      callId: "cmd-async",
      toolName: "run_command",
      kind: "execute",
      title: "npm test",
      status: "in_progress",
      rawInput: {
        CommandLine: "npm test",
        WaitMsBeforeAsync: 500,
        toolSummary: "Run unit tests"
      }
    });
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({
      id: "cmd-async",
      kind: "command",
      title: "Run unit tests",
      subtitle: "npm test",
      status: "running"
    });
    expect(tracker.hasRunningTasks()).toBe(true);

    // Slow foreground command promotes after 1500ms
    tracker.onToolCall({
      callId: "cmd-slow",
      toolName: "run_command",
      kind: "execute",
      title: "sleep 3",
      status: "in_progress",
      rawInput: { CommandLine: "sleep 3", WaitMsBeforeAsync: 5000 }
    });
    vi.advanceTimersByTime(1500);
    expect(emitted.some((t) => t.id === "cmd-slow" && t.status === "running")).toBe(true);

    // Assistant delta promotes another pending command immediately
    tracker.onToolCall({
      callId: "cmd-delta",
      toolName: "run_command",
      kind: "execute",
      title: "build",
      status: "in_progress",
      rawInput: { CommandLine: "pnpm build", WaitMsBeforeAsync: 5000 }
    });
    tracker.onAssistantDelta();
    expect(emitted.some((t) => t.id === "cmd-delta" && t.status === "running")).toBe(true);

    // Settling cmd-async with non-zero exitCode marks failed
    tracker.onToolCall({
      callId: "cmd-async",
      toolName: "run_command",
      kind: "execute",
      title: "npm test",
      status: "completed",
      rawOutput: { output: "1 failing test", exit_code: 1 }
    });
    const settledAsync = emitted.at(-1)!;
    expect(settledAsync.status).toBe("failed");
    expect(settledAsync.exitCode).toBe(1);
    expect(settledAsync.detail).toContain("1 failing test");

    tracker.dispose();
  });

  it("keeps invoke_subagent running despite immediate launcher completion until native update, kill, or turn settlement", () => {
    const emitted: BackgroundTaskRecord[] = [];
    const tracker = createBackgroundTaskTracker({
      onTaskUpdate(task) {
        emitted.push(task);
      }
    });

    tracker.onToolCall({
      callId: "sub-1",
      toolName: "invoke_subagent",
      kind: "other",
      title: "Run invoke_subagent",
      status: "in_progress",
      rawInput: {
        Role: "Code Reviewer",
        TypeName: "research",
        Prompt: "Check edge cases"
      }
    });
    expect(emitted.at(-1)).toMatchObject({
      id: "sub-1",
      kind: "subagent",
      title: "Code Reviewer",
      subtitle: "research",
      status: "running"
    });

    // Immediate launcher acknowledgment with status: "completed" must keep subagent running
    tracker.onToolCall({
      callId: "sub-1",
      toolName: "invoke_subagent",
      kind: "other",
      title: "Run invoke_subagent",
      status: "completed",
      rawInput: {
        Role: "Code Reviewer",
        TypeName: "research",
        Prompt: "Check edge cases"
      }
    });
    expect(tracker.hasRunningTasks()).toBe(true);
    expect(tracker.getSnapshot()[0]?.status).toBe("running");

    // Turn settlement completes remaining running subagent
    tracker.onTurnSettled("completed");
    expect(tracker.hasRunningTasks()).toBe(false);
    expect(tracker.getSnapshot()[0]?.status).toBe("completed");
    expect(tracker.getSnapshot()[0]?.completedAt).toBeTruthy();

    // Test manage_subagents kill_all cancels running subagent
    tracker.onToolCall({
      callId: "sub-2",
      toolName: "invoke_subagent",
      kind: "other",
      title: "Run invoke_subagent",
      status: "in_progress",
      rawInput: { Role: "Verifier", TypeName: "self", Prompt: "Verify" }
    });
    expect(tracker.hasRunningTasks()).toBe(true);
    tracker.onToolCall({
      callId: "kill-1",
      toolName: "manage_subagents",
      kind: "other",
      title: "manage_subagents",
      status: "completed",
      rawInput: { Action: "kill_all" }
    });
    expect(tracker.hasRunningTasks()).toBe(false);
    expect(tracker.getSnapshot().find((t) => t.id === "sub-2")?.status).toBe("cancelled");
  });

  it("names a Claude command after its real command line and settles it on Claude's bare completed frame", () => {
    // Production frames for one Claude Bash call (2026-12-01): the task stayed "Terminal" and
    // only ended at turn settlement, because later frames lack `kind` and the tool name.
    vi.useFakeTimers();
    const emitted: BackgroundTaskRecord[] = [];
    const tracker = createBackgroundTaskTracker({ promotionDelayMs: 1500, onTaskUpdate: (task) => emitted.push(task) });
    const id = "toolu_01DM6gHn48dBMwLFfhW9qYaK";
    const command = "cd /tmp/repro && pnpm install --frozen-lockfile";

    tracker.onToolCall({ callId: id, toolName: "Bash", kind: "execute", title: "Terminal", status: "pending" });
    tracker.onToolCall({ callId: id, kind: "execute", title: command, detail: command, status: "updated" });
    tracker.onToolCall({ callId: id, kind: "execute", title: "Tool call", detail: command, status: "updated" });
    vi.advanceTimersByTime(1600);
    expect(emitted.at(-1)).toMatchObject({ id, status: "running", subtitle: command, title: command });

    tracker.onToolCall({ callId: id, title: "Tool call", status: "updated", contentText: "Done in 4.2s" });
    tracker.onToolCall({ callId: id, title: "Tool call", status: "completed" });
    expect(emitted.at(-1)).toMatchObject({
      id,
      status: "completed",
      title: command,
      subtitle: command,
      detail: "Done in 4.2s"
    });
    expect(tracker.hasRunningTasks()).toBe(false);
  });

  it("renames a command that was already promoted when its command line arrives", () => {
    const emitted: BackgroundTaskRecord[] = [];
    const tracker = createBackgroundTaskTracker({ promotionDelayMs: 1500, onTaskUpdate: (task) => emitted.push(task) });
    tracker.onToolCall({ callId: "c1", toolName: "Bash", kind: "execute", title: "Terminal", status: "pending" });
    tracker.onAssistantDelta();
    expect(emitted.at(-1)).toMatchObject({ id: "c1", title: "Terminal" });
    tracker.onToolCall({
      callId: "c1",
      kind: "execute",
      title: "pnpm test",
      status: "in_progress",
      rawInput: { command: "pnpm test", description: "Run the test suite" }
    });
    expect(emitted.at(-1)).toMatchObject({ id: "c1", title: "Run the test suite", subtitle: "pnpm test" });
  });
});
