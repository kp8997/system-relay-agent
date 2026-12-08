// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoHideChrome } from "../useAutoHideChrome.js";

function Probe({ active }: { active: boolean }) {
  const { revealed } = useAutoHideChrome(active);
  return (
    <div>
      <div data-chrome-overlay data-testid="bar" />
      <span data-testid="state">{revealed ? "shown" : "hidden"}</span>
    </div>
  );
}

function movePointer(clientY: number, pointerType = "mouse") {
  const event = new Event("pointermove", { bubbles: true }) as Event & {
    clientY: number;
    pointerType: string;
  };
  event.clientY = clientY;
  event.pointerType = pointerType;
  act(() => {
    document.dispatchEvent(event);
  });
}

describe("useAutoHideChrome", () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("shows the bars briefly, hides them, reveals at the top edge and hides when the pointer leaves", () => {
    vi.useFakeTimers();
    render(<Probe active />);
    expect(screen.getByTestId("state").textContent).toBe("shown");

    act(() => {
      vi.advanceTimersByTime(2500);
    });
    expect(screen.getByTestId("state").textContent).toBe("hidden");

    movePointer(300);
    expect(screen.getByTestId("state").textContent).toBe("hidden");
    movePointer(2);
    expect(screen.getByTestId("state").textContent).toBe("shown");
    // Bar has no layout in jsdom (bottom 0): moving well below it hides again.
    movePointer(200);
    expect(screen.getByTestId("state").textContent).toBe("hidden");
  });

  it("ignores touch pointers and stays hidden when inactive", () => {
    vi.useFakeTimers();
    const { rerender } = render(<Probe active />);
    act(() => {
      vi.advanceTimersByTime(2500);
    });
    movePointer(1, "touch");
    expect(screen.getByTestId("state").textContent).toBe("hidden");

    rerender(<Probe active={false} />);
    movePointer(1);
    expect(screen.getByTestId("state").textContent).toBe("hidden");
  });

  it("keeps the bars open while a menu inside them is expanded", () => {
    vi.useFakeTimers();
    function WithMenu() {
      const { revealed } = useAutoHideChrome(true);
      return (
        <div>
          <div data-chrome-overlay>
            <button aria-expanded="true">menu</button>
          </div>
          <span data-testid="s">{revealed ? "shown" : "hidden"}</span>
        </div>
      );
    }
    render(<WithMenu />);
    act(() => {
      vi.advanceTimersByTime(2500);
    });
    movePointer(1);
    expect(screen.getByTestId("s").textContent).toBe("shown");
    movePointer(500);
    expect(screen.getByTestId("s").textContent).toBe("shown");
    fireEvent.blur(document.body);
  });
});
