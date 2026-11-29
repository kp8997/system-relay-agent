// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TurnLivenessBar } from "../TurnLivenessBar.js";

describe("TurnLivenessBar", () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("shows how long the agent has been quiet", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-29T10:01:20.000Z"));
    render(
      <TurnLivenessBar
        liveness={{ quietSince: "2026-11-29T10:00:00.000Z", limitAt: null }}
        onKeepGoing={vi.fn()}
      />
    );
    expect(screen.getByRole("status").textContent).toContain("Still working · quiet for 1m 20s");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("warns before the turn limit and offers Keep going", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-29T10:50:00.000Z"));
    const onKeepGoing = vi.fn();
    render(
      <TurnLivenessBar
        liveness={{ quietSince: null, limitAt: "2026-11-29T11:00:00.000Z" }}
        onKeepGoing={onKeepGoing}
      />
    );
    expect(screen.getByRole("alert").textContent).toContain("This turn stops in 10m");
    fireEvent.click(screen.getByRole("button", { name: "Keep going (+30 min)" }));
    expect(onKeepGoing).toHaveBeenCalledTimes(1);
  });

  it("renders nothing when there is nothing to report", () => {
    const { container } = render(
      <TurnLivenessBar liveness={{ quietSince: null, limitAt: null }} onKeepGoing={vi.fn()} />
    );
    expect(container.textContent).toBe("");
  });
});
