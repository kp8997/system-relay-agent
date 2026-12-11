// @vitest-environment jsdom

import { cleanup, createEvent, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ExpandedPromptEditor } from "../ExpandedPromptEditor.js";

function setup(overrides: Partial<Parameters<typeof ExpandedPromptEditor>[0]> = {}) {
  const props = {
    value: "hello",
    placeholder: "Ask…",
    sendLabel: "Send",
    canSend: true,
    onChange: vi.fn(),
    onSend: vi.fn(),
    onClose: vi.fn(),
    ...overrides
  };
  render(<ExpandedPromptEditor {...props} />);
  return props;
}

describe("ExpandedPromptEditor", () => {
  afterEach(cleanup);

  it("focuses the textarea and reports edits", () => {
    const props = setup();
    const textarea = screen.getByLabelText("Prompt (full screen)");
    expect(document.activeElement).toBe(textarea);
    fireEvent.change(textarea, { target: { value: "hello world" } });
    expect(props.onChange).toHaveBeenCalledWith("hello world");
  });

  it("sends via the button and Ctrl+Enter, closes via Done", () => {
    const props = setup();
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    fireEvent.keyDown(screen.getByLabelText("Prompt (full screen)"), { key: "Enter", ctrlKey: true });
    expect(props.onSend).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(props.onClose).toHaveBeenCalled();
  });

  it("disables Send when nothing can be sent", () => {
    const props = setup({ canSend: false });
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
    fireEvent.keyDown(screen.getByLabelText("Prompt (full screen)"), { key: "Enter", ctrlKey: true });
    expect(props.onSend).not.toHaveBeenCalled();
  });

  it("pins the panel to the visible area when the iOS keyboard scrolls the page", async () => {
    const vv = Object.assign(new EventTarget(), { offsetTop: 0, height: 844 });
    const original = Object.getOwnPropertyDescriptor(window, "visualViewport");
    Object.defineProperty(window, "visualViewport", { configurable: true, value: vv });
    try {
      setup();
      const dialog = screen.getByRole("dialog", { name: "Edit prompt" });
      expect(dialog.style.transform).toBe("translate3d(0, 0px, 0)");
      expect(dialog.style.height).toBe("844px");
      // Keyboard opens: Safari shrinks the visible area and scrolls the layout viewport under it.
      vv.offsetTop = 310;
      vv.height = 470;
      vv.dispatchEvent(new Event("scroll"));
      await waitFor(() => expect(dialog.style.transform).toBe("translate3d(0, 310px, 0)"));
      expect(dialog.style.height).toBe("470px");
    } finally {
      if (original) Object.defineProperty(window, "visualViewport", original);
      else delete (window as { visualViewport?: unknown }).visualViewport;
    }
  });

  it("locks the page behind while open and restores it on close", () => {
    const root = document.createElement("div");
    root.id = "root";
    const composer = document.createElement("textarea");
    root.appendChild(composer);
    document.body.appendChild(root);
    try {
      let inertWhenClosing: boolean | null = null;
      const { unmount } = render(
        <ExpandedPromptEditor
          value=""
          placeholder=""
          sendLabel="Send"
          canSend
          onChange={vi.fn()}
          onSend={vi.fn()}
          onClose={() => {
            inertWhenClosing = root.hasAttribute("inert");
          }}
        />
      );
      expect(document.documentElement.style.overflow).toBe("hidden");
      expect(document.body.style.overflow).toBe("hidden");
      // iOS Safari ignores overflow:hidden for touch scrolling, so the body is frozen too.
      expect(document.body.style.position).toBe("fixed");
      expect(root.hasAttribute("inert")).toBe(true);

      // Dragging anywhere outside a scrollable textarea must not pan the page.
      const header = screen.getByRole("button", { name: "Done" });
      fireEvent.touchStart(header, { touches: [{ clientY: 100 }] });
      const move = createEvent.touchMove(header, { touches: [{ clientY: 160 }], cancelable: true });
      fireEvent(header, move);
      expect(move.defaultPrevented).toBe(true);

      // Done lifts inert before the parent moves focus back to the composer.
      fireEvent.click(header);
      expect(inertWhenClosing).toBe(false);

      unmount();
      expect(document.documentElement.style.overflow).toBe("");
      expect(document.body.style.overflow).toBe("");
      expect(document.body.style.position).toBe("");
      expect(root.hasAttribute("inert")).toBe(false);
    } finally {
      root.remove();
    }
  });

  it("focuses without letting Safari scroll the page", () => {
    const focus = vi.spyOn(HTMLTextAreaElement.prototype, "focus");
    try {
      setup();
      expect(focus).toHaveBeenCalledWith({ preventScroll: true });
    } finally {
      focus.mockRestore();
    }
  });

  it("keeps a scrollable textarea a pixel off its ends so iOS can't chain the drag to the page", () => {
    setup();
    const textarea = screen.getByLabelText("Prompt (full screen)") as HTMLTextAreaElement;
    Object.defineProperty(textarea, "scrollHeight", { configurable: true, value: 1000 });
    Object.defineProperty(textarea, "clientHeight", { configurable: true, value: 400 });
    textarea.scrollTop = 0;
    fireEvent.touchStart(textarea, { touches: [{ clientY: 200 }] });
    expect(textarea.scrollTop).toBe(1);
    textarea.scrollTop = 600;
    fireEvent.touchStart(textarea, { touches: [{ clientY: 200 }] });
    expect(textarea.scrollTop).toBe(599);
  });

  it("never cancels text-editing drags: selection handles and long press", () => {
    setup({ value: "short text that fits without scrolling" });
    const textarea = screen.getByLabelText("Prompt (full screen)") as HTMLTextAreaElement;
    const dragOnText = (startTime: number, moveTime: number) => {
      const start = createEvent.touchStart(textarea, { touches: [{ clientY: 100 }] });
      Object.defineProperty(start, "timeStamp", { value: startTime });
      fireEvent(textarea, start);
      const move = createEvent.touchMove(textarea, { touches: [{ clientY: 140 }], cancelable: true });
      Object.defineProperty(move, "timeStamp", { value: moveTime });
      fireEvent(textarea, move);
      return move.defaultPrevented;
    };

    // Plain quick drag on text that can't scroll: blocked, so the page behind can't move.
    textarea.setSelectionRange(3, 3);
    expect(dragOnText(1000, 1050)).toBe(true);
    // Dragging a selection handle (a selection exists): allowed.
    textarea.setSelectionRange(0, 5);
    expect(dragOnText(2000, 2050)).toBe(false);
    // Long press then drag (select / move caret) with no selection yet: allowed.
    textarea.setSelectionRange(3, 3);
    expect(dragOnText(3000, 3500)).toBe(false);
  });

  it("extracts pasted images and forwards them via onPasteImages without inserting garbage", () => {
    const onPasteImages = vi.fn();
    setup({ onPasteImages });
    const textarea = screen.getByLabelText("Prompt (full screen)");
    const png = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "", { type: "image/png" });
    const pasteEvent = createEvent.paste(textarea, {
      clipboardData: {
        items: [{ kind: "file", getAsFile: () => png }],
        files: []
      }
    });
    fireEvent(textarea, pasteEvent);
    expect(pasteEvent.defaultPrevented).toBe(true);
    expect(onPasteImages).toHaveBeenCalledTimes(1);
    const forwarded = onPasteImages.mock.calls[0]?.[0] as File[];
    expect(forwarded).toHaveLength(1);
    expect(forwarded[0]?.name).toBe("pasted-image-1.png");
  });
});
