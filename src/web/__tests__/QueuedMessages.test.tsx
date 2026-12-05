// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { QueuedMessage } from "../../shared/chat.js";
import { QueuedMessageList } from "../QueuedMessages.js";

afterEach(cleanup);

const items: QueuedMessage[] = [
  { id: "q1", sessionId: "s", content: "first follow-up", attachments: [], createdAt: "2026-12-05T00:00:00Z" },
  {
    id: "q2",
    sessionId: "s",
    content: "",
    attachments: [
      {
        id: "a1",
        sessionId: "s",
        filename: "shot.png",
        mimeType: "image/png",
        sizeBytes: 10,
        url: "/api/sessions/s/attachments/a1",
        createdAt: "2026-12-05T00:00:00Z"
      } as QueuedMessage["attachments"][number]
    ],
    createdAt: "2026-12-05T00:00:01Z"
  }
];

function setup(isTurnRunning: boolean) {
  const handlers = { onEdit: vi.fn(), onDelete: vi.fn(), onSendNow: vi.fn() };
  render(<QueuedMessageList items={items} isTurnRunning={isTurnRunning} busyId={null} {...handlers} />);
  return handlers;
}

describe("QueuedMessageList", () => {
  it("renders nothing for an empty queue", () => {
    const { container } = render(
      <QueuedMessageList items={[]} isTurnRunning busyId={null} onEdit={vi.fn()} onDelete={vi.fn()} onSendNow={vi.fn()} />
    );
    expect(container).toBeEmptyDOMElement();
  });

  it("marks messages as queued, numbered, and explains they start when the agent finishes", () => {
    setup(true);
    expect(screen.getByText("Queued #1")).toBeTruthy();
    expect(screen.getByText("Queued #2")).toBeTruthy();
    expect(screen.getByText(/2 queued · starts when the agent finishes/)).toBeTruthy();
    expect(screen.getByText("first follow-up")).toBeTruthy();
    expect(screen.getByText("(image only)")).toBeTruthy();
    expect(screen.getByAltText("shot.png")).toBeTruthy();
    expect(screen.queryByText("Send now")).toBeNull();
  });

  it("calls edit and delete for the right message", () => {
    const handlers = setup(true);
    fireEvent.click(screen.getAllByLabelText("Edit queued message (move back to the composer)")[1]!);
    expect(handlers.onEdit).toHaveBeenCalledWith(items[1]);
    fireEvent.click(screen.getAllByLabelText("Delete queued message")[0]!);
    expect(handlers.onDelete).toHaveBeenCalledWith(items[0]);
  });

  it("offers Send now on the first message when the queue is paused", () => {
    const handlers = setup(false);
    expect(screen.getByText(/2 queued · paused/)).toBeTruthy();
    fireEvent.click(screen.getByText("Send now"));
    expect(handlers.onSendNow).toHaveBeenCalledWith(items[0]);
  });
});
