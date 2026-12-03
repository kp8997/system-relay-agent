// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChangedFilesSummaryBar } from "../ChangedFilesSummaryBar.js";

describe("ChangedFilesSummaryBar", () => {
  afterEach(cleanup);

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
    expect(summaryToggle).toHaveAttribute("aria-expanded", "false");
    expect(within(summaryToggle).getByText("+16")).toBeInTheDocument();
    expect(within(summaryToggle).getByText("-2")).toBeInTheDocument();
    expect(within(region).queryByText("already-staged.ts")).not.toBeInTheDocument();

    // Expand file list, then click file row to open WorkspaceEditorView Diff mode
    await user.click(summaryToggle);
    expect(summaryToggle).toHaveAttribute("aria-expanded", "true");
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

  const dirtyFile = {
    path: "src/a.ts",
    indexStatus: ".",
    workTreeStatus: "M",
    kind: "modified" as const,
    staged: false,
    unstaged: true,
    untracked: false
  };

  it("disables Accept/Reject with a reason while another session holds the repo", () => {
    render(
      <ChangedFilesSummaryBar
        repoName="alpha"
        files={[dirtyFile]}
        disabled
        disabledReason="Another session is running on this repository."
        onOpenFileDiff={vi.fn()}
        onAcceptAll={vi.fn().mockResolvedValue(undefined)}
        onRejectAll={vi.fn().mockResolvedValue(undefined)}
      />
    );
    expect(screen.getByRole("status")).toHaveTextContent("Another session is running on this repository.");
    expect(screen.getByRole("button", { name: "Accept all" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Reject all" })).toBeDisabled();
  });

  it("clears a stale 'turn is active' error once the repo is free again", async () => {
    const user = userEvent.setup();
    const onAcceptAll = vi
      .fn()
      .mockRejectedValue(new Error("Cannot stage files while a turn is active on this repository"));
    const props = {
      repoName: "alpha",
      files: [dirtyFile],
      onOpenFileDiff: vi.fn(),
      onAcceptAll,
      onRejectAll: vi.fn().mockResolvedValue(undefined)
    };
    const { rerender } = render(<ChangedFilesSummaryBar {...props} />);

    await user.click(screen.getByRole("button", { name: "Accept all" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Cannot stage files while a turn is active");

    rerender(<ChangedFilesSummaryBar {...props} disabled disabledReason="Another session is running." />);
    expect(screen.getByRole("alert")).toBeInTheDocument();

    rerender(<ChangedFilesSummaryBar {...props} disabled={false} />);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("allows dismissing action errors and hiding the bar", async () => {
    const user = userEvent.setup();
    const onDismiss = vi.fn();
    const onAcceptAll = vi.fn().mockRejectedValue(new Error("Stage failed"));

    const { container } = render(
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
            untracked: false
          }
        ]}
        onOpenFileDiff={vi.fn()}
        onAcceptAll={onAcceptAll}
        onRejectAll={vi.fn().mockResolvedValue(undefined)}
        onDismiss={onDismiss}
      />
    );

    const view = within(container);
    await user.click(view.getByRole("button", { name: "Accept all" }));
    expect(view.getByRole("alert")).toHaveTextContent("Stage failed");

    await user.click(view.getByRole("button", { name: "Dismiss error" }));
    expect(view.queryByRole("alert")).not.toBeInTheDocument();

    await user.click(view.getByRole("button", { name: "Dismiss changed files bar" }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
});
