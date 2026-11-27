import { useEffect, useId, useRef, useState } from "react";
import type { BackgroundTaskKind, BackgroundTaskRecord } from "../shared/chat.js";
import { IconButton } from "./IconButton.js";
import {
  CheckIcon,
  ChevronRightIcon,
  ClockIcon,
  LayersIcon,
  SubagentIcon,
  TerminalIcon,
  XIcon
} from "./icons.js";
import { useEscapeLayer } from "./keyboardLayers.js";

export interface BackgroundTasksBarProps {
  tasks?: readonly BackgroundTaskRecord[];
  isLive?: boolean;
}

function formatTaskElapsed(startedAt: string, completedAt: string | undefined, nowMs: number): string {
  const startMs = Date.parse(startedAt);
  if (!Number.isFinite(startMs)) {
    return "0s";
  }
  const endMs = completedAt ? Date.parse(completedAt) : nowMs;
  const totalSec = Math.max(0, Math.floor(((Number.isFinite(endMs) ? endMs : nowMs) - startMs) / 1000));
  if (totalSec < 60) {
    return `${totalSec}s`;
  }
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}m ${String(secs).padStart(2, "0")}s`;
}

function TaskKindIcon({ kind }: { kind: BackgroundTaskKind }) {
  if (kind === "command") {
    return <TerminalIcon className="h-3.5 w-3.5 shrink-0 text-zinc-400" />;
  }
  if (kind === "subagent") {
    return <SubagentIcon className="h-3.5 w-3.5 shrink-0 text-violet-300" />;
  }
  if (kind === "workflow") {
    return <LayersIcon className="h-3.5 w-3.5 shrink-0 text-sky-300" />;
  }
  return <ClockIcon className="h-3.5 w-3.5 shrink-0 text-amber-300" />;
}

/**
 * Antigravity-style inline background task trigger ("N task(s) running") and
 * toggleable "Background Tasks" popover for live turns and completed turn summaries.
 */
export function BackgroundTasksBar({ tasks = [], isLive = false }: BackgroundTasksBarProps) {
  const [open, setOpen] = useState(false);
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [nowMs, setNowMs] = useState(() => Date.now());
  const containerRef = useRef<HTMLDivElement | null>(null);
  const popoverId = useId();

  useEscapeLayer(open, () => setOpen(false), 200);

  const runningCount = tasks.filter((task) => task.status === "running").length;
  const completedCount = tasks.length - runningCount;

  useEffect(() => {
    if (!open && runningCount === 0) {
      return;
    }
    setNowMs(Date.now());
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [open, runningCount]);

  useEffect(() => {
    if (!open) {
      return;
    }
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (containerRef.current && target && !containerRef.current.contains(target)) {
        setOpen(false);
      }
    };
    document.addEventListener("pointerdown", handlePointerDown);
    return () => document.removeEventListener("pointerdown", handlePointerDown);
  }, [open]);

  if (tasks.length === 0) {
    return null;
  }

  let triggerLabel: string;
  if (isLive) {
    if (runningCount > 0 && completedCount > 0) {
      triggerLabel = `${runningCount} running · ${completedCount} done`;
    } else if (runningCount > 0) {
      triggerLabel = `${runningCount} task${runningCount === 1 ? "" : "s"} running`;
    } else {
      triggerLabel = `${tasks.length} background task${tasks.length === 1 ? "" : "s"} finished`;
    }
  } else {
    const allSubagents = tasks.every((t) => t.kind === "subagent");
    triggerLabel = allSubagents
      ? `${tasks.length} subagent${tasks.length === 1 ? "" : "s"}`
      : `${tasks.length} background task${tasks.length === 1 ? "" : "s"}`;
  }

  return (
    <div ref={containerRef} className="relative inline-flex flex-col items-start">
      <button
        type="button"
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-controls={open ? popoverId : undefined}
        onClick={() => setOpen((prev) => !prev)}
        className="inline-flex min-h-8 cursor-pointer items-center gap-2 rounded-lg border border-zinc-800/90 bg-[#151518] px-2.5 py-1 text-xs text-zinc-300 transition hover:border-zinc-700 hover:text-zinc-100 focus-visible:ring-2 focus-visible:ring-zinc-400"
      >
        {isLive && runningCount > 0 ? (
          <span
            aria-hidden="true"
            className="h-1.5 w-1.5 shrink-0 rounded-full bg-sky-400 motion-safe:animate-pulse"
          />
        ) : (
          <CheckIcon className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
        )}
        <span className="font-medium tabular-nums">{triggerLabel}</span>
        <ChevronRightIcon
          className={`h-3 w-3 shrink-0 text-zinc-500 transition-transform ${open ? "rotate-90" : ""}`}
        />
      </button>

      {open && (
        <div
          id={popoverId}
          role="dialog"
          aria-label="Background tasks"
          className="z-30 mt-1.5 w-[min(24rem,90vw)] rounded-xl border border-zinc-800 bg-[#151518] p-3 text-xs text-zinc-200 shadow-2xl"
        >
          <div className="mb-2 flex items-center justify-between gap-2 border-b border-zinc-800/80 pb-2">
            <div className="flex items-center gap-2">
              <span className="font-semibold text-zinc-100">Background Tasks</span>
              <span className="rounded-full border border-zinc-700 bg-zinc-900 px-2 py-0.5 font-mono text-[10px] text-zinc-300 tabular-nums">
                {runningCount > 0 ? `${runningCount} active` : `${tasks.length} total`}
              </span>
            </div>
            <IconButton
              label="Close background tasks"
              tooltip="Close"
              size="sm"
              onClick={() => setOpen(false)}
            >
              <XIcon />
            </IconButton>
          </div>

          <ul className="max-h-72 space-y-1.5 overflow-y-auto pr-0.5">
            {tasks.map((task) => {
              const hasDetail = Boolean(task.detail || (task.subtitle && task.subtitle !== task.title));
              const detailExpanded = Boolean(expandedIds[task.id]);
              const elapsed = formatTaskElapsed(task.startedAt, task.completedAt, nowMs);

              return (
                <li
                  key={task.id}
                  className="rounded-lg border border-zinc-800/90 bg-[#111113] p-2"
                >
                  <div className="flex items-start justify-between gap-2">
                    <button
                      type="button"
                      disabled={!hasDetail}
                      aria-expanded={hasDetail ? detailExpanded : undefined}
                      onClick={() => {
                        if (!hasDetail) {
                          return;
                        }
                        setExpandedIds((prev) => ({ ...prev, [task.id]: !prev[task.id] }));
                      }}
                      className={`flex min-w-0 flex-1 items-start gap-2 text-left ${
                        hasDetail ? "cursor-pointer" : "cursor-default"
                      }`}
                    >
                      <span className="mt-0.5">
                        <TaskKindIcon kind={task.kind} />
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="truncate font-medium text-zinc-100">{task.title}</span>
                          {task.subtitle && (
                            <span className="rounded bg-zinc-800 px-1.5 py-0.5 font-mono text-[10px] text-zinc-300">
                              {task.subtitle}
                            </span>
                          )}
                          {task.isDaemon && (
                            <span className="rounded border border-sky-500/30 bg-sky-500/10 px-1.5 py-0.5 font-mono text-[10px] text-sky-300">
                              daemon
                            </span>
                          )}
                          {task.exitCode !== undefined && (
                            <span
                              className={`rounded px-1.5 py-0.5 font-mono text-[10px] tabular-nums ${
                                task.exitCode === 0
                                  ? "bg-emerald-500/15 text-emerald-300"
                                  : "bg-rose-500/15 text-rose-300"
                              }`}
                            >
                              exit {task.exitCode}
                            </span>
                          )}
                        </div>
                      </div>
                    </button>

                    <div className="flex shrink-0 items-center gap-1.5 font-mono text-[10px] tabular-nums">
                      <span className="text-zinc-400">{elapsed}</span>
                      <span
                        className={`rounded-full px-1.5 py-0.5 ${
                          task.status === "running"
                            ? "bg-sky-500/15 text-sky-300"
                            : task.status === "completed"
                              ? "bg-emerald-500/15 text-emerald-300"
                              : task.status === "cancelled"
                                ? "bg-amber-500/15 text-amber-300"
                                : "bg-rose-500/15 text-rose-300"
                        }`}
                      >
                        {task.status}
                      </span>
                    </div>
                  </div>

                  {detailExpanded && (task.detail || task.subtitle) && (
                    <pre className="mt-2 max-h-36 overflow-auto whitespace-pre-wrap break-words rounded border border-zinc-800 bg-zinc-950 p-2 font-mono text-[11px] leading-relaxed text-zinc-300">
                      {task.detail ?? task.subtitle}
                    </pre>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </div>
  );
}
