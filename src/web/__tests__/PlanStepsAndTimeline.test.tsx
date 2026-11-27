// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ActivityTimeline } from "../ActivityTimeline.js";
import { PlanStepsCard } from "../PlanStepsCard.js";

afterEach(() => {
  cleanup();
});

describe("PlanStepsCard", () => {
  it("renders completed, in_progress, and pending steps with live focus", () => {
    const { rerender } = render(
      <PlanStepsCard
        steps={[
          { content: "Commit push and close #37", status: "completed" },
          { content: "Implement #49 live checklist", status: "in_progress" },
          { content: "Verify full test suite", status: "pending" }
        ]}
        focusText="Wiring ACP plan_update events"
        isLive
      />
    );

    const card = screen.getByRole("region", { name: "Working flow steps" });
    expect(within(card).getByLabelText("Completed")).toBeInTheDocument();
    expect(within(card).getByLabelText("In progress")).toBeInTheDocument();
    expect(within(card).getByLabelText("Pending")).toBeInTheDocument();
    expect(within(card).getByText("Commit push and close #37")).toBeInTheDocument();
    expect(within(card).getByText("Implement #49 live checklist")).toBeInTheDocument();
    expect(within(card).getByText("Verify full test suite")).toBeInTheDocument();
    expect(within(card).getByText("Wiring ACP plan_update events")).toBeInTheDocument();

    rerender(
      <PlanStepsCard
        steps={[{ content: "Commit push and close #37", status: "completed" }]}
        focusText="Should hide when no longer live"
        isLive={false}
      />
    );
    expect(screen.queryByText("Should hide when no longer live")).not.toBeInTheDocument();
  });
});

describe("ActivityTimeline (Antigravity formatting)", () => {
  it("formats Worked for duration, language badges, #L ranges, +N -M counts, and opens Diff/Code targets", async () => {
    const user = userEvent.setup();
    const onOpenExplorerFile = vi.fn();

    render(
      <ActivityTimeline
        isLive={false}
        repoName="alpha"
        durationMs={62_000}
        onOpenExplorerFile={onOpenExplorerFile}
        toolCalls={[
          {
            callId: "tc-read",
            kind: "read",
            title: "Read chat.ts",
            status: "completed",
            path: "/workspace/repos/alpha/src/shared/chat.ts",
            lineStart: 150,
            lineEnd: 220
          },
          {
            callId: "tc-edit",
            kind: "edit",
            title: "Edit db.ts",
            status: "completed",
            path: "src/server/db.ts",
            linesAdded: 4,
            linesRemoved: 2
          },
          {
            callId: "tc-cmd",
            kind: "execute",
            title: "Run verification suite",
            status: "completed",
            detail: "pnpm typecheck && pnpm test"
          }
        ]}
      />
    );

    const toggle = screen.getByRole("button", { name: /Worked for 1m · 3 steps/i });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    await user.click(toggle);

    expect(screen.getByText("Explored files, edited files, ran commands")).toBeInTheDocument();

    const readBtn = screen.getByRole("button", { name: /Analyzed.*TS.*chat\.ts.*#L150-220/i });
    await user.click(readBtn);
    expect(onOpenExplorerFile).toHaveBeenCalledWith({
      zone: "repos",
      repoName: "alpha",
      path: "src/shared/chat.ts",
      lineStart: 150,
      lineEnd: 220,
      mode: "code"
    });

    const editBtn = screen.getByRole("button", { name: /Edited.*TS.*db\.ts.*\+4.*-2/i });
    await user.click(editBtn);
    expect(onOpenExplorerFile).toHaveBeenCalledWith({
      zone: "repos",
      repoName: "alpha",
      path: "src/server/db.ts",
      mode: "diff"
    });

    const cmdBtn = screen.getByRole("button", { name: /Ran.*verification suite/i });
    expect(screen.queryByText("pnpm typecheck && pnpm test")).not.toBeInTheDocument();
    await user.click(cmdBtn);
    expect(screen.getByText("pnpm typecheck && pnpm test")).toBeInTheDocument();
  });

  it("renders delegated subagent steps and uses toolSummary on terminal steps", async () => {
    const user = userEvent.setup();
    render(
      <ActivityTimeline
        isLive={false}
        repoName="alpha"
        durationMs={30_000}
        toolCalls={[
          {
            callId: "sub-1",
            kind: "subagent",
            toolName: "invoke_subagent",
            title: "Run invoke_subagent",
            subagentType: "research",
            subagentRole: "Security Auditor",
            status: "completed",
            detail: "Inspect attachment MIME validation"
          },
          {
            callId: "cmd-1",
            kind: "execute",
            toolName: "run_command",
            title: "pnpm --filter web test -- BackgroundTasksBar",
            toolSummary: "Run BackgroundTasksBar unit tests",
            status: "completed"
          }
        ]}
      />
    );

    await user.click(screen.getByRole("button", { name: /Worked for 30s · 2 steps/i }));

    const subBtn = screen.getByRole("button", { name: /Delegated.*research.*Security Auditor/i });
    expect(screen.queryByText("Inspect attachment MIME validation")).not.toBeInTheDocument();
    await user.click(subBtn);
    expect(screen.getByText("Inspect attachment MIME validation")).toBeInTheDocument();

    const termBtn = screen.getByRole("button", { name: /Ran.*Run BackgroundTasksBar unit tests/i });
    expect(termBtn).toBeInTheDocument();
  });
});
