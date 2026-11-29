// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TurnToolCallRecord } from "../../shared/chat.js";
import { ActivityTimeline } from "../ActivityTimeline.js";
import { ThoughtBlock } from "../InteractiveCards.js";

const makeSteps = (count: number): TurnToolCallRecord[] =>
  Array.from({ length: count }, (_, idx) => ({
    callId: `call-${idx}`,
    title: `Run command ${idx}`,
    status: "completed",
    kind: "execute"
  }));

describe("long section collapse UX", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("makes the open activity header sticky and collapses from the footer, revealing the header", () => {
    const scrollSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollSpy;
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      cb(0);
      return 0;
    });

    render(<ActivityTimeline toolCalls={makeSteps(5)} durationMs={15_000} />);

    const header = screen.getByRole("button", { name: /Worked for/ });
    expect(header.className).not.toContain("sticky");

    fireEvent.click(header);
    expect(header.getAttribute("aria-expanded")).toBe("true");
    expect(header.className).toContain("sticky");

    fireEvent.click(screen.getByRole("button", { name: "Collapse activity" }));
    expect(header.getAttribute("aria-expanded")).toBe("false");
    expect(header.className).not.toContain("sticky");
    expect(scrollSpy).toHaveBeenCalledWith({ block: "nearest" });
    expect(screen.queryByRole("button", { name: "Collapse activity" })).toBeNull();
  });

  it("omits the footer for short sections", () => {
    render(<ActivityTimeline toolCalls={makeSteps(2)} durationMs={4_000} />);
    fireEvent.click(screen.getByRole("button", { name: /Worked for/ }));
    expect(screen.queryByRole("button", { name: "Collapse activity" })).toBeNull();
  });

  it("collapses an open reasoning block from its footer", () => {
    Element.prototype.scrollIntoView = vi.fn();
    const { container } = render(<ThoughtBlock thoughtText={"line\n".repeat(50)} />);
    const details = container.querySelector("details")!;

    details.open = true;
    fireEvent(details, new Event("toggle"));
    const summary = container.querySelector("summary")!;
    expect(summary.className).toContain("sticky");

    fireEvent.click(screen.getByRole("button", { name: "Collapse reasoning" }));
    expect(details.open).toBe(false);
    expect(summary.className).not.toContain("sticky");
  });
});
