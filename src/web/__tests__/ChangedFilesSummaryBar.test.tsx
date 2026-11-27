// @vitest-environment jsdom
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ChangedFilesSummaryBar } from "../ChangedFilesSummaryBar.js";

describe("ChangedFilesSummaryBar", () => {
  it("lists unstaged and untracked files with +N -M counts, opens diffs, confirms Reject all, and calls Accept all", async () => {
    const user = userEvent.setup();
    const onOpenFileDiff = vi.fn();
    const onAcceptAll = vi.fn().mockResolvedValue(undefined);
    const onRejectAll = vi.fn().mockResolvedValue(undefined);

    render(
      <ChangedFilesSummaryBar
        repoName="alpha"
        files={[
          {
            path: "src/server/db.ts",
            indexStatus: ".",
            workTreeStatus: "M",
            kind: "modified",
            staged: false,
            unstaged: true,
            untracked: false,
            linesAdded: 4,
            linesRemoved: 2
          },
          {
            path: "src/web/PlanStepsCard.tsx",
            indexStatus: "?",
            workTreeStatus: "?",
            kind: "untracked",
            staged: false,
            unstaged: false,
            untracked: true,
            linesAdded: 12,
            linesRemoved: 0
          },
          {
            path: "already-staged.ts",
            indexStatus: "M",
            workTreeStatus: ".",
            kind: "modified",
            staged: true,
            unstaged: false,
            untracked: false,
            linesAdded: 5,
            linesRemoved: 1
          }
        ]}
        onOpenFileDiff={onOpenFileDiff}
        onAcceptAll={onAcceptAll}
        onRejectAll={onRejectAll}
      />
    );

    const region = screen.getByRole("region", { name: "Changed files review bar for alpha" });
    const summaryToggle = within(region).getByRole("button", { name: /2 Files With Changes/i });
    expect(summaryToggle).toBeInTheDocument();
    expect(within(summaryToggle).getByText("+16")).toBeInTheDocument();
    expect(within(summaryToggle).getByText("-2")).toBeInTheDocument();
    expect(within(region).queryByText("already-staged.ts")).not.toBeInTheDocument();

    // Clicking file row opens WorkspaceEditorView Diff mode
    await user.click(within(region).getByRole("button", { name: /db\.ts/i }));
    expect(onOpenFileDiff).toHaveBeenCalledWith("src/server/db.ts");

    // 2-click confirmation before Reject all
    await user.click(within(region).getByRole("button", { name: "Reject all" }));
    expect(onRejectAll).not.toHaveBeenCalled();
    await user.click(within(region).getByRole("button", { name: "Cancel" }));
    expect(onRejectAll).not.toHaveBeenCalled();

    await user.click(within(region).getByRole("button", { name: "Reject all" }));
    await user.click(within(region).getByRole("button", { name: "Confirm Reject All" }));
    expect(onRejectAll).toHaveBeenCalledTimes(1);

    // Accept all triggers stage handler immediately
    await user.click(within(region).getByRole("button", { name: "Accept all" }));
    expect(onAcceptAll).toHaveBeenCalledTimes(1);
  });

  it("renders nothing when all changed files are already staged", () => {
    const { container } = render(
      <ChangedFilesSummaryBar
        repoName="alpha"
        files={[
          {
            path: "staged-only.ts",
            indexStatus: "M",
            workTreeStatus: ".",
            kind: "modified",
            staged: true,
            unstaged: false,
            untracked: false
          }
        ]}
        onOpenFileDiff={vi.fn()}
        onAcceptAll={vi.fn().mockResolvedValue(undefined)}
        onRejectAll={vi.fn().mockResolvedValue(undefined)}
      />
    );
    expect(container.firstChild).toBeNull();
  });
});
