// @vitest-environment jsdom

import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { formatThinkingDuration, ThoughtBlock } from "../InteractiveCards.js";

describe("reasoning timer", () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("formats durations", () => {
    expect(formatThinkingDuration(400)).toBe("<1s");
    expect(formatThinkingDuration(14_200)).toBe("14s");
    expect(formatThinkingDuration(65_000)).toBe("1m 05s");
  });

  it("ticks while thinking and freezes when the segment ends", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-29T10:00:10.000Z"));
    const startedAt = Date.parse("2026-11-29T10:00:00.000Z");
    const { rerender } = render(
      <ThoughtBlock thoughtText="hmm" isStreaming durationMs={2_000} segmentStartedAt={startedAt} />
    );
    expect(screen.getByText("Thinking · 12s")).toBeTruthy();

    act(() => {
      vi.advanceTimersByTime(3_000);
    });
    expect(screen.getByText("Thinking · 15s")).toBeTruthy();

    rerender(<ThoughtBlock thoughtText="hmm" isStreaming durationMs={15_000} />);
    expect(screen.getByText("Thought for 15s")).toBeTruthy();
  });

  it("shows the stored duration for finished turns, and plain Reasoning without one", () => {
    const { rerender } = render(<ThoughtBlock thoughtText="hmm" durationMs={14_000} />);
    expect(screen.getByText("Thought for 14s")).toBeTruthy();
    rerender(<ThoughtBlock thoughtText="hmm" />);
    expect(screen.getByText("Reasoning")).toBeTruthy();
  });
});
