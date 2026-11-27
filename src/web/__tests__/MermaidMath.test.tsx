// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MarkdownContent } from "../MarkdownContent";
import { clearMermaidCacheForTests } from "../MermaidBlock";

const { mockInitialize, mockRender } = vi.hoisted(() => ({
  mockInitialize: vi.fn(),
  mockRender: vi.fn()
}));

vi.mock("mermaid", () => ({
  default: {
    initialize: mockInitialize,
    render: mockRender
  }
}));

describe("MarkdownContent Mermaid and Math extensions", () => {
  beforeEach(() => {
    clearMermaidCacheForTests();
    mockInitialize.mockReset();
    mockRender.mockReset();
    mockRender.mockResolvedValue({
      svg: '<svg data-testid="rendered-mermaid-svg" viewBox="0 0 100 40"><text>A -&gt; B</text></svg>'
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("defers Mermaid rendering during streaming and renders strict SVG once finished", async () => {
    const diagram = "```mermaid\nflowchart LR\n  A --> B\n```";
    const { rerender, container } = render(<MarkdownContent content={diagram} isStreaming />);

    expect(await screen.findByText("Waiting for completion…")).toBeTruthy();
    expect(mockRender).not.toHaveBeenCalled();

    rerender(<MarkdownContent content={diagram} isStreaming={false} />);

    await waitFor(() => {
      expect(mockInitialize).toHaveBeenCalledWith(
        expect.objectContaining({
          startOnLoad: false,
          securityLevel: "strict",
          theme: "dark"
        })
      );
      expect(mockRender).toHaveBeenCalledTimes(1);
      expect(container.querySelector('[data-testid="rendered-mermaid-svg"]')).toBeTruthy();
    });
  });

  it("supports Diagram/Source toggle, fullscreen Zoom modal, and SVG export", async () => {
    const createObjectUrlSpy = vi.fn(() => "blob:mock-mermaid-svg");
    const revokeObjectUrlSpy = vi.fn();
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      writable: true,
      value: createObjectUrlSpy
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      writable: true,
      value: revokeObjectUrlSpy
    });
    const anchorClickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

    const diagram = "```mermaid\ngraph TD\n  Start --> Done\n```";
    const { container } = render(<MarkdownContent content={diagram} />);

    await waitFor(() => {
      expect(container.querySelector('[data-testid="rendered-mermaid-svg"]')).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: "Source" }));
    expect(container.querySelector('[data-testid="rendered-mermaid-svg"]')).toBeNull();
    expect(screen.getByText(/Start --> Done/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Diagram" }));
    expect(container.querySelector('[data-testid="rendered-mermaid-svg"]')).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Zoom" }));
    expect(screen.getByRole("dialog", { name: "Expanded Mermaid diagram" })).toBeTruthy();
    expect(screen.getByText("Mermaid Diagram (100%)")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    expect(screen.getByText("Mermaid Diagram (125%)")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog", { name: "Expanded Mermaid diagram" })).toBeNull();

    // Clicking the rendered diagram surface directly opens the lightbox as well.
    fireEvent.click(screen.getByRole("button", { name: "Open Mermaid diagram viewer" }));
    expect(screen.getByRole("dialog", { name: "Expanded Mermaid diagram" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog", { name: "Expanded Mermaid diagram" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Download SVG" }));
    expect(createObjectUrlSpy).toHaveBeenCalledTimes(1);
    expect(anchorClickSpy).toHaveBeenCalledTimes(1);
    expect(revokeObjectUrlSpy).toHaveBeenCalledWith("blob:mock-mermaid-svg");
  });

  it("falls back to raw Mermaid source with error banner when syntax fails", async () => {
    mockRender.mockRejectedValueOnce(new Error("Parse error on line 2"));

    render(<MarkdownContent content={"```mermaid\nbad syntax ???\n```"} />);

    await waitFor(() => {
      expect(screen.getByText("Mermaid syntax error: Parse error on line 2")).toBeTruthy();
    });
    expect(screen.getByText("bad syntax ???")).toBeTruthy();
  });

  it("renders inline and block math with KaTeX while preserving currency and code spans", async () => {
    const { container, rerender } = render(
      <MarkdownContent content={"Transition A $\\to$ B with $$E = mc^2$$."} />
    );

    await waitFor(() => {
      expect(container.querySelectorAll(".katex").length).toBeGreaterThanOrEqual(2);
    });

    rerender(<MarkdownContent content={"Budget is $10 to $20 and `$x^2$` stays code."} />);
    await waitFor(() => {
      expect(screen.getByText(/Budget is \$10 to \$20/)).toBeTruthy();
    });
    expect(container.querySelector(".katex")).toBeNull();
  });
});
