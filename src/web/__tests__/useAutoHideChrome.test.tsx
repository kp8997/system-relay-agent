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

  it("touch: scrolling up never reveals; scrolling down or tapping outside hides", () => {
    vi.useFakeTimers();
    function WithPane() {
      const { revealed, toggle } = useAutoHideChrome(true);
      return (
        <div>
          <div data-chrome-overlay data-testid="bar" />
          <div data-testid="pane" />
          <button type="button" data-chrome-handle data-testid="handle" onClick={toggle} />
          <span data-testid="s">{revealed ? "shown" : "hidden"}</span>
        </div>
      );
    }
    render(<WithPane />);
    act(() => {
      vi.advanceTimersByTime(2500);
    });
    const pane = screen.getByTestId("pane");
    const touchDown = (target: Element) => {
      const ev = new Event("pointerdown", { bubbles: true }) as Event & { pointerType: string };
      ev.pointerType = "touch";
      act(() => {
        target.dispatchEvent(ev);
      });
    };
    const scrollTo = (top: number) => {
      Object.defineProperty(pane, "scrollTop", { value: top, configurable: true });
      act(() => {
        pane.dispatchEvent(new Event("scroll"));
      });
    };

    touchDown(pane);
    scrollTo(1000); // baseline
    scrollTo(1020); // under threshold
    expect(screen.getByTestId("s").textContent).toBe("hidden");
    scrollTo(900); // up 100px: reading back must not bring the bars over the content
    expect(screen.getByTestId("s").textContent).toBe("hidden");
    scrollTo(400); // far up
    expect(screen.getByTestId("s").textContent).toBe("hidden");

    // The handle brings them back; scrolling down puts them away again.
    act(() => {
      fireEvent.click(screen.getByTestId("handle"));
    });
    expect(screen.getByTestId("s").textContent).toBe("shown");
    scrollTo(500); // down 100px
    expect(screen.getByTestId("s").textContent).toBe("hidden");

    act(() => {
      fireEvent.click(screen.getByTestId("handle"));
    });
    expect(screen.getByTestId("s").textContent).toBe("shown");
    // A tap inside the bars keeps them; a tap outside hides them.
    touchDown(screen.getByTestId("bar"));
    expect(screen.getByTestId("s").textContent).toBe("shown");
    touchDown(pane);
    expect(screen.getByTestId("s").textContent).toBe("hidden");
  });

  it("mouse scrolling does not toggle the bars", () => {
    vi.useFakeTimers();
    function WithPane() {
      const { revealed } = useAutoHideChrome(true);
      return (
        <div>
          <div data-testid="pane" />
          <span data-testid="s">{revealed ? "shown" : "hidden"}</span>
        </div>
      );
    }
    render(<WithPane />);
    act(() => {
      vi.advanceTimersByTime(2500);
    });
    const pane = screen.getByTestId("pane");
    movePointer(400);
    for (const top of [1000, 500]) {
      Object.defineProperty(pane, "scrollTop", { value: top, configurable: true });
      act(() => {
        pane.dispatchEvent(new Event("scroll"));
      });
    }
    expect(screen.getByTestId("s").textContent).toBe("hidden");
  });

  it("ignores aria-expanded controls marked data-chrome-no-pin while still pinning open menus", () => {
    vi.useFakeTimers();
    function WithNoPinAndMenu({ menuOpen }: { menuOpen: boolean }) {
      const { revealed } = useAutoHideChrome(true);
      return (
        <div>
          <div data-chrome-overlay data-testid="bar">
            <button type="button" aria-expanded="true" data-chrome-no-pin="">
              sidebar
            </button>
            <button type="button" aria-expanded={menuOpen}>
              menu
            </button>
          </div>
          <div data-testid="pane" />
          <span data-testid="s">{revealed ? "shown" : "hidden"}</span>
        </div>
      );
    }
    const { rerender } = render(<WithNoPinAndMenu menuOpen={false} />);
    act(() => {
      vi.advanceTimersByTime(2500);
    });
    expect(screen.getByTestId("s").textContent).toBe("hidden");

    // Moving to the top edge reveals, and moving away hides even though data-chrome-no-pin has aria-expanded="true".
    movePointer(1);
    expect(screen.getByTestId("s").textContent).toBe("shown");
    movePointer(500);
    expect(screen.getByTestId("s").textContent).toBe("hidden");

    // Touch outside also hides when only data-chrome-no-pin is expanded.
    movePointer(1);
    expect(screen.getByTestId("s").textContent).toBe("shown");
    const touchDown = (target: Element) => {
      const ev = new Event("pointerdown", { bubbles: true }) as Event & { pointerType: string };
      ev.pointerType = "touch";
      act(() => {
        target.dispatchEvent(ev);
      });
    };
    touchDown(screen.getByTestId("pane"));
    expect(screen.getByTestId("s").textContent).toBe("hidden");

    // A standard menu (without data-chrome-no-pin) still keeps the bars open.
    rerender(<WithNoPinAndMenu menuOpen />);
    movePointer(1);
    expect(screen.getByTestId("s").textContent).toBe("shown");
    movePointer(500);
    expect(screen.getByTestId("s").textContent).toBe("shown");
  });

  it("hide() hides revealed toolbars immediately and cancels the intro timer", () => {
    vi.useFakeTimers();
    function WithHide() {
      const { revealed, toggle, hide } = useAutoHideChrome(true);
      return (
        <div>
          <button type="button" data-testid="toggle" onClick={toggle} />
          <button type="button" data-testid="hide" onClick={hide} />
          <span data-testid="s">{revealed ? "shown" : "hidden"}</span>
        </div>
      );
    }
    render(<WithHide />);
    expect(screen.getByTestId("s").textContent).toBe("shown");

    act(() => {
      fireEvent.click(screen.getByTestId("hide"));
    });
    expect(screen.getByTestId("s").textContent).toBe("hidden");

    // Re-opening before INTRO_MS elapses stays revealed past the original intro timeout.
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    act(() => {
      fireEvent.click(screen.getByTestId("toggle"));
    });
    expect(screen.getByTestId("s").textContent).toBe("shown");

    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(screen.getByTestId("s").textContent).toBe("shown");
  });
});
