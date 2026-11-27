// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { MediaLightbox } from "../MediaLightbox";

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

describe("MediaLightbox", () => {
  afterEach(() => {
    cleanup();
  });

  it("supports zoom in/out, wheel zoom, double-click zoom, pointer drag-to-pan, and reset", () => {
    const onClose = vi.fn();
    const onDownload = vi.fn();

    render(
      <MediaLightbox
        open
        onClose={onClose}
        title="screenshot.png"
        media={{ kind: "image", src: "blob:test-image", alt: "Preview screenshot" }}
        onDownload={onDownload}
      />
    );

    const dialog = screen.getByRole("dialog", { name: "screenshot.png" });
    expect(dialog).toBeTruthy();
    expect(screen.getByText("screenshot.png (100%)")).toBeTruthy();
    expect(screen.getByAltText("Preview screenshot").getAttribute("src")).toBe("blob:test-image");

    const stage = screen.getByTestId("media-lightbox-stage");
    const transformEl = screen.getByTestId("media-lightbox-transform");
    expect(stage.className).toContain("cursor-grab");
    expect(transformEl.style.transform).toContain("translate3d(0px, 0px, 0) scale(1)");

    // Zoom in via floating pill button.
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    expect(screen.getByText("screenshot.png (125%)")).toBeTruthy();
    expect(transformEl.style.transform).toContain("scale(1.25)");

    // Wheel zoom in further.
    fireEvent.wheel(stage, { deltaY: -120 });
    expect(screen.getByText("screenshot.png (150%)")).toBeTruthy();

    // Pointer-capture drag-to-pan moves translate3d coordinates cleanly.
    fireEvent.pointerDown(stage, { pointerId: 1, button: 0, clientX: 100, clientY: 100 });
    expect(stage.className).toContain("cursor-grabbing");
    fireEvent.pointerMove(stage, { pointerId: 1, clientX: 145, clientY: 80 });
    expect(transformEl.style.transform).toBe("translate3d(45px, -20px, 0) scale(1.5)");
    fireEvent.pointerUp(stage, { pointerId: 1 });
    expect(stage.className).toContain("cursor-grab");

    // Reset button restores 100% zoom and 0px pan.
    fireEvent.click(screen.getByRole("button", { name: "Reset zoom" }));
    expect(screen.getByText("screenshot.png (100%)")).toBeTruthy();
    expect(transformEl.style.transform).toBe("translate3d(0px, 0px, 0) scale(1)");

    // Double-click toggles 200% zoom, and again returns to 100%.
    fireEvent.doubleClick(stage);
    expect(screen.getByText("screenshot.png (200%)")).toBeTruthy();
    fireEvent.doubleClick(stage);
    expect(screen.getByText("screenshot.png (100%)")).toBeTruthy();

    // Download & Close actions.
    fireEvent.click(screen.getByRole("button", { name: "Download" }));
    expect(onDownload).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
