// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionRecord } from "../../shared/chat.js";
import { formatFootprint, SessionListItem } from "../SessionListItem.js";

const session: SessionRecord = {
  id: "s1",
  repoName: "intro-hub",
  attachedResources: [],
  providerId: "agy",
  acpConfig: {},
  mode: "execute",
  model: null,
  effort: null,
  title: "Create CV Landing Page",
  createdAt: "2026-11-29T10:00:00.000Z",
  updatedAt: "2026-11-29T10:00:00.000Z",
  pinnedAt: null
};

function renderItem(overrides: Partial<Parameters<typeof SessionListItem>[0]> = {}) {
  const props = {
    session,
    isSelected: false,
    relativeLabel: "10m",
    timestamp: session.updatedAt,
    fullTimestamp: "29 Nov 2026",
    hasPendingAlert: false,
    hasUnreadResult: false,
    onSelect: vi.fn(),
    onRename: vi.fn().mockResolvedValue(undefined),
    onTogglePin: vi.fn().mockResolvedValue(undefined),
    onDelete: vi.fn().mockResolvedValue(undefined),
    loadFootprint: vi.fn().mockResolvedValue({
      messageCount: 12,
      imageCount: 4,
      artifactCount: 2,
      totalBytes: 3.1 * 1024 * 1024
    }),
    ...overrides
  };
  render(<SessionListItem {...props} />);
  return props;
}

describe("SessionListItem", () => {
  afterEach(() => cleanup());

  it("renames in place with Enter and cancels with Escape", async () => {
    const props = renderItem();
    fireEvent.click(screen.getByRole("button", { name: "More session actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Rename" }));

    const input = screen.getByLabelText("Session name") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "Landing page v2" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(props.onRename).toHaveBeenCalledWith("Landing page v2"));
    expect(props.onRename).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "More session actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Rename" }));
    const again = screen.getByLabelText("Session name") as HTMLInputElement;
    fireEvent.change(again, { target: { value: "Discard me" } });
    fireEvent.keyDown(again, { key: "Escape" });
    expect(props.onRename).toHaveBeenCalledTimes(1);
  });

  it("toggles pin and shows Unpin for pinned sessions", async () => {
    const props = renderItem({ session: { ...session, pinnedAt: "2026-11-29T11:00:00.000Z" } });
    expect(screen.getByLabelText("Pinned")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "More session actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Unpin" }));
    await waitFor(() => expect(props.onTogglePin).toHaveBeenCalledTimes(1));
  });

  it("confirms delete with the storage footprint", async () => {
    const props = renderItem();
    fireEvent.click(screen.getByRole("button", { name: "More session actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));

    const dialog = screen.getByRole("alertdialog");
    await waitFor(() =>
      expect(dialog.textContent).toContain("12 messages · 4 images · 2 artifacts · 3.1 MB")
    );
    expect(props.onDelete).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(props.onDelete).toHaveBeenCalledTimes(1));
  });

  it("blocks delete while a turn is running", () => {
    renderItem({ isBusy: true, isSelected: true });
    fireEvent.click(screen.getByRole("button", { name: "More session actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("shows the linked task's state and auto badge on auto sessions", () => {
    renderItem({ session: { ...session, origin: "auto", taskId: "t1" }, taskState: "running" });
    const row = screen.getByTestId("session-row-s1");
    expect(row.getAttribute("data-session-origin")).toBe("auto");
    expect(screen.getByLabelText("Auto session")).toBeTruthy();
    expect(screen.getByLabelText("Task Running")).toBeTruthy();
    expect(screen.getByText("intro-hub")).toBeTruthy();
    expect(screen.getByText("running")).toBeTruthy();
  });

  it("marks manual sessions distinctly without an auto badge", () => {
    renderItem({ session: { ...session, origin: "manual" } });
    const row = screen.getByTestId("session-row-s1");
    expect(row.getAttribute("data-session-origin")).toBe("manual");
    expect(screen.queryByLabelText("Auto session")).toBeNull();
    expect(screen.getByText("intro-hub")).toBeTruthy();
    expect(screen.getByText("execute")).toBeTruthy();
  });

  it("renders auto badge with session mode when taskState is null", () => {
    renderItem({ session: { ...session, origin: "auto", taskId: "t2" }, taskState: null });
    expect(screen.getByTestId("session-row-s1").getAttribute("data-session-origin")).toBe("auto");
    expect(screen.getByLabelText("Auto session")).toBeTruthy();
    expect(screen.getByText("execute")).toBeTruthy();
  });

  it("shows alert and unread indicators on the leading tile", () => {
    renderItem({
      session: { ...session, origin: "auto", taskId: "t1" },
      taskState: "blocked",
      hasPendingAlert: true
    });
    expect(screen.getByLabelText("Session awaiting approval")).toBeTruthy();
    cleanup();

    renderItem({ hasUnreadResult: true });
    expect(screen.getByLabelText("Session has unread result")).toBeTruthy();
  });

  it("formats singular counts", () => {
    expect(
      formatFootprint({ messageCount: 1, imageCount: 0, artifactCount: 1, totalBytes: 512 })
    ).toBe("1 message · 0 images · 1 artifact · 512 B");
  });
});
