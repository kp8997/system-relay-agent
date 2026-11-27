// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NewSessionModal } from "../NewSessionModal.js";
import { WorkspaceScopePopover } from "../WorkspaceScopePopover.js";

afterEach(() => {
  cleanup();
});

describe("WorkspaceScopePopover (#46)", () => {
  it("shows primary repo + attached paths count and lets user switch repo, add, inspect, or remove paths", async () => {
    const onChangeRepo = vi.fn();
    const onSyncRepo = vi.fn();
    const onRemoveResource = vi.fn();
    const onOpenResource = vi.fn();

    render(
      <WorkspaceScopePopover
        repoName="alpha"
        repos={[{ name: "alpha" }, { name: "beta" }]}
        attachedResources={[
          { zone: "context", path: "specs/arch" },
          { zone: "uploaded_documents", path: "originals/prd.md" }
        ]}
        repoSyncStatus={{
          repoName: "alpha",
          branch: "master",
          headCommit: "abc123",
          upstream: "origin/master",
          ahead: 1,
          behind: 0,
          clean: true,
          files: []
        }}
        isSyncingRepo={false}
        onChangeRepo={onChangeRepo}
        onSyncRepo={onSyncRepo}
        onAttachResource={vi.fn()}
        onRemoveResource={onRemoveResource}
        onOpenResource={onOpenResource}
      />
    );

    const trigger = screen.getByRole("button", { name: "Workspace scope" });
    expect(trigger.textContent).toContain("alpha");
    expect(trigger.textContent).toContain("+2");

    fireEvent.click(trigger);

    const dialog = screen.getByRole("dialog", { name: "Workspace scope" });
    expect(dialog.textContent).toContain("context/specs/arch");
    expect(dialog.textContent).toContain("uploaded_documents/originals/prd.md");

    fireEvent.click(screen.getByRole("button", { name: "Sync repository" }));
    expect(onSyncRepo).toHaveBeenCalledTimes(1);

    fireEvent.change(screen.getByLabelText("Switch target repo"), { target: { value: "beta" } });
    expect(onChangeRepo).toHaveBeenCalledWith("beta");

    fireEvent.click(screen.getByRole("button", { name: "Remove context/specs/arch" }));
    expect(onRemoveResource).toHaveBeenCalledWith({ zone: "context", path: "specs/arch" });

    fireEvent.click(screen.getByRole("button", { name: "context/specs/arch" }));
    expect(onOpenResource).toHaveBeenCalledWith({ zone: "context", path: "specs/arch" });
  });

  it("disables removing the last attachment when session is read-only", () => {
    render(
      <WorkspaceScopePopover
        repoName={null}
        repos={[{ name: "alpha" }]}
        attachedResources={[{ zone: "context", path: "team-a" }]}
        repoSyncStatus={null}
        isSyncingRepo={false}
        onChangeRepo={vi.fn()}
        onSyncRepo={vi.fn()}
        onAttachResource={vi.fn()}
        onRemoveResource={vi.fn()}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: "Workspace scope" }));
    const removeBtn = screen.getByRole("button", { name: "Remove context/team-a" }) as HTMLButtonElement;
    expect(removeBtn.disabled).toBe(true);
  });
});

describe("NewSessionModal (#46)", () => {
  it("submits creation form and closes modal on success", async () => {
    const onCreateSession = vi.fn().mockResolvedValue(true);
    const onClose = vi.fn();

    render(
      <NewSessionModal
        open
        repos={[{ name: "alpha" }]}
        providers={[{ id: "agy", displayName: "Antigravity CLI", transport: "acp", isDefault: true, supportsSettings: true, supportsSlashCommands: true }]}
        selectedRepo="alpha"
        onChangeSelectedRepo={vi.fn()}
        sessionTitle=""
        onChangeSessionTitle={vi.fn()}
        selectedProviderId="agy"
        onChangeProviderId={vi.fn()}
        draftMode="execute"
        onChangeDraftMode={vi.fn()}
        draftModel=""
        onChangeDraftModel={vi.fn()}
        draftEffort=""
        onChangeDraftEffort={vi.fn()}
        modelChoices={[{ value: "gemini-4-neon", name: "Gemini 4 Neon" }]}
        effortChoices={[{ value: "high", name: "High" }]}
        draftAttachments={[]}
        onAttachDraft={vi.fn()}
        onRemoveDraft={vi.fn()}
        canCreateSession
        isCreatingSession={false}
        onCreateSession={onCreateSession}
        onClose={onClose}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: "New Session" }));
    await waitFor(() => {
      expect(onCreateSession).toHaveBeenCalledTimes(1);
      expect(onClose).toHaveBeenCalledTimes(1);
    });
  });
});
