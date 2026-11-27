import type { PlanStepEntry } from "../shared/chat.js";
import { CheckCircleIcon, CircleIcon } from "./icons.js";

export interface PlanStepsCardProps {
  steps: readonly PlanStepEntry[];
  focusText?: string;
  isLive?: boolean;
}

function InProgressDotsIcon() {
  return (
    <span
      aria-label="In progress"
      className="mt-1 grid h-3.5 w-3.5 shrink-0 grid-cols-2 gap-[2px] p-[2px]"
    >
      <span className="h-1 w-1 rounded-full bg-zinc-200 motion-safe:animate-pulse" />
      <span className="h-1 w-1 rounded-full bg-zinc-400 motion-safe:animate-pulse" />
      <span className="h-1 w-1 rounded-full bg-zinc-400 motion-safe:animate-pulse" />
      <span className="h-1 w-1 rounded-full bg-zinc-200 motion-safe:animate-pulse" />
    </span>
  );
}

/**
 * Displays Antigravity-style live working-flow checklist items streamed over ACP `plan_update`.
 */
export function PlanStepsCard({ steps, focusText, isLive = false }: PlanStepsCardProps) {
  if (steps.length === 0 && (!isLive || !focusText)) {
    return null;
  }

  return (
    <section
      aria-label="Working flow steps"
      className="rounded-xl border border-zinc-800/90 bg-[#151518] px-3.5 py-2.5 text-xs"
    >
      {steps.length > 0 && (
        <ul className="flex flex-col gap-1.5">
          {steps.map((step, index) => (
            <li key={`${index}:${step.content}`} className="flex items-start gap-2.5 leading-5">
              {step.status === "completed" ? (
                <CheckCircleIcon
                  aria-label="Completed"
                  className="mt-0.5 h-3.5 w-3.5 shrink-0 text-zinc-500"
                />
              ) : step.status === "in_progress" ? (
                <InProgressDotsIcon />
              ) : (
                <CircleIcon
                  aria-label="Pending"
                  className="mt-0.5 h-3.5 w-3.5 shrink-0 text-zinc-500"
                />
              )}
              <span
                className={
                  step.status === "in_progress"
                    ? "font-medium text-zinc-100"
                    : step.status === "completed"
                      ? "text-zinc-400"
                      : "text-zinc-300"
                }
              >
                {step.content}
              </span>
            </li>
          ))}
        </ul>
      )}
      {isLive && focusText && (
        <p
          className={`${steps.length > 0 ? "mt-2 border-t border-zinc-800/80 pt-1.5 " : ""}text-[11px] text-zinc-400`}
        >
          {focusText}
        </p>
      )}
    </section>
  );
}
