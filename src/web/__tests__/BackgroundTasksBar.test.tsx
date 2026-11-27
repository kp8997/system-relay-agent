// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { BackgroundTasksBar } from "../BackgroundTasksBar.js";

describe("BackgroundTasksBar", () => {
  afterEach(() => {
    cleanup();
  });
  it("renders live running count, opens Background Tasks popover, expands details, and closes on Escape", async () => {
    const user = userEvent.setup();
    render(
      <BackgroundTasksBar
        isLive
        tasks={[
          {
            id: "sub-1",
            kind: "subagent",
            title: "Code Reviewer",
            subtitle: "research",
            status: "running",
            startedAt: new Date(Date.now() - 12_000).toISOString(),
            detail: "Inspect edge cases in background tracker"
          },
          {
            id: "cmd-1",
            kind: "command",
            title: "Run background check",
            subtitle: "pnpm test",
            status: "completed",
            startedAt: "2026-11-27T00:00:00.000Z",
            completedAt: "2026-11-27T00:00:04.000Z",
            exitCode: 0,
            detail: "All checks green"
          }
        ]}
      />
    );

    const trigger = screen.getByRole("button", { name: /1 running · 1 done/i });
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    await user.click(trigger);

    const dialog = screen.getByRole("dialog", { name: "Background tasks" });
    expect(within(dialog).getByText("Background Tasks")).toBeInTheDocument();
    expect(within(dialog).getByText("Code Reviewer")).toBeInTheDocument();
    expect(within(dialog).getByText("Run background check")).toBeInTheDocument();
    expect(within(dialog).getByText("exit 0")).toBeInTheDocument();

    await user.click(within(dialog).getByRole("button", { name: /Code Reviewer/i }));
    expect(within(dialog).getByText("Inspect edge cases in background tracker")).toBeInTheDocument();

    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "Background tasks" })).not.toBeInTheDocument();
  });

  it("renders a compact historical chip when turn is completed", () => {
    render(
      <BackgroundTasksBar
        isLive={false}
        tasks={[
          {
            id: "sub-1",
            kind: "subagent",
            title: "Code Reviewer",
            subtitle: "research",
            status: "completed",
            startedAt: "2026-11-27T00:00:00.000Z",
            completedAt: "2026-11-27T00:00:05.000Z"
          }
        ]}
      />
    );

    expect(screen.getByRole("button", { name: /1 subagent/i })).toBeInTheDocument();
  });
});
