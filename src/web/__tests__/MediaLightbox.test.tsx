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
    // At fit (100%) the stage advertises zoom-in; once zoomed it advertises grab-to-pan.
    expect(stage.className).toContain("cursor-zoom-in");
    expect(stage.className).not.toContain("cursor-grab");
    expect(transformEl.style.transform).toContain("translate3d(0px, 0px, 0) scale(1)");

    // Zoom in via floating pill button.
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    expect(screen.getByText("screenshot.png (125%)")).toBeTruthy();
    expect(transformEl.style.transform).toContain("scale(1.25)");
    expect(stage.className).toContain("cursor-grab");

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

  it("renders via portal with translucent backdrop, fit-to-popup normalized SVG sizing, and zooms up to 800%", () => {
    const denseSvg =
      '<svg width="100%" height="24" style="max-width: 1800px; background-color: #18181b;" viewBox="0 0 1800 900"><rect x="0" y="0" width="1800" height="900"/></svg>';

    const { container } = render(
      <MediaLightbox
        open
        onClose={vi.fn()}
        title="Mermaid Diagram"
        media={{ kind: "svg", svg: denseSvg }}
      />
    );

    // Portaled to document.body outside component mount container.
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    const dialog = screen.getByRole("dialog", { name: "Mermaid Diagram" });
    expect(dialog.parentElement).toBe(document.body);
    expect(dialog.className).toContain("bg-black/35");

    // SVG container receives explicit fit-to-popup dimensions preserving aspect ratio,
    // and inline width/max-width constraints on the <svg> are stripped.
    const svgBox = screen.getByTestId("media-lightbox-svg-box");
    const boxWidth = Number.parseFloat(svgBox.style.width);
    const boxHeight = Number.parseFloat(svgBox.style.height);
    expect(boxWidth).toBeGreaterThan(200);
    expect(boxHeight).toBeGreaterThan(100);
    expect(Math.round(boxWidth / boxHeight)).toBe(2);

    const renderedSvg = svgBox.querySelector("svg");
    expect(renderedSvg?.getAttribute("width")).toBeNull();
    expect(renderedSvg?.getAttribute("height")).toBeNull();
    expect(renderedSvg?.getAttribute("preserveAspectRatio")).toBe("xMidYMid meet");

    // Supports zooming beyond 400% all the way to 800%.
    const zoomInBtn = screen.getByRole("button", { name: "Zoom in" }) as HTMLButtonElement;
    for (let i = 0; i < 28; i += 1) {
      fireEvent.click(zoomInBtn);
    }
    expect(screen.getByText("Mermaid Diagram (800%)")).toBeTruthy();
    expect(zoomInBtn.disabled).toBe(true);
  });
});
