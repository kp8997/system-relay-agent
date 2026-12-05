// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { MediaLightbox } from "../MediaLightbox";
import { MarkdownContent } from "../MarkdownContent";

beforeAll(() => {
  if (typeof window.PointerEvent === "undefined") {
    class MockPointerEvent extends MouseEvent {
      pointerId: number;
      pointerType: string;
      constructor(type: string, params: PointerEventInit = {}) {
        super(type, params);
        this.pointerId = params.pointerId ?? 1;
        this.pointerType = params.pointerType ?? "mouse";
      }
    }
    window.PointerEvent = MockPointerEvent as unknown as typeof PointerEvent;
  }
});

describe("session image gallery", () => {
  afterEach(cleanup);

  it("MediaLightbox shows arrows, wires arrow keys, and disables missing directions", () => {
    const onPrev = vi.fn();
    const onNext = vi.fn();
    render(
      <MediaLightbox
        open
        onClose={() => {}}
        title="b.png"
        media={{ kind: "image", src: "b", alt: "b" }}
        onPrev={onPrev}
        onNext={onNext}
        position={{ index: 1, total: 3 }}
      />
    );
    fireEvent.keyDown(window, { key: "ArrowLeft" });
    fireEvent.keyDown(window, { key: "ArrowRight" });
    fireEvent.click(screen.getByRole("button", { name: "Next image" }));
    expect(onPrev).toHaveBeenCalledTimes(1);
    expect(onNext).toHaveBeenCalledTimes(2);
    expect(screen.getByText(/2\/3/)).toBeTruthy();
  });

  it("steps through every image in the session container", async () => {
    render(
      <div data-session-images>
        <MarkdownContent content="![one](/a.png)" />
        <MarkdownContent content="![two](/b.png)" />
      </div>
    );
    fireEvent.click(screen.getByRole("button", { name: "Inspect image one" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.querySelector("img")?.getAttribute("alt")).toBe("one");
    expect((screen.getByRole("button", { name: "Previous image" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Next image" }));
    expect(screen.getByRole("dialog").querySelector("img")?.getAttribute("alt")).toBe("two");
    expect((screen.getByRole("button", { name: "Next image" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("swipes left/right on touch to step, but not when zoomed in", () => {
    const onPrev = vi.fn();
    const onNext = vi.fn();
    render(
      <MediaLightbox
        open
        onClose={() => {}}
        title="b.png"
        media={{ kind: "image", src: "b", alt: "b" }}
        onPrev={onPrev}
        onNext={onNext}
        position={{ index: 1, total: 3 }}
      />
    );
    const stage = screen.getByTestId("media-lightbox-stage");
    const swipe = (fromX: number, toX: number) => {
      fireEvent.pointerDown(stage, { pointerId: 1, pointerType: "touch", clientX: fromX, clientY: 100 });
      fireEvent.pointerMove(stage, { pointerId: 1, pointerType: "touch", clientX: toX, clientY: 105 });
      fireEvent.pointerUp(stage, { pointerId: 1, pointerType: "touch", clientX: toX, clientY: 105 });
    };
    swipe(250, 100);
    expect(onNext).toHaveBeenCalledTimes(1);
    swipe(100, 250);
    expect(onPrev).toHaveBeenCalledTimes(1);
    swipe(100, 130);
    expect(onNext).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    swipe(250, 100);
    expect(onNext).toHaveBeenCalledTimes(1);
  });
});
