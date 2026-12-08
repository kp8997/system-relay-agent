// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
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

  it("follows the visible area when the iOS keyboard scrolls the page", () => {
    const vv = Object.assign(new EventTarget(), { offsetTop: 0, height: 844 });
    const original = Object.getOwnPropertyDescriptor(window, "visualViewport");
    Object.defineProperty(window, "visualViewport", { configurable: true, value: vv });
    try {
      setup();
      const dialog = screen.getByRole("dialog", { name: "Edit prompt" });
      expect(dialog.style.top).toBe("0px");
      expect(dialog.style.height).toBe("844px");
      // Keyboard opens: Safari shrinks the visible area and scrolls the layout viewport under it.
      act(() => {
        vv.offsetTop = 310;
        vv.height = 470;
        vv.dispatchEvent(new Event("scroll"));
      });
      expect(dialog.style.top).toBe("310px");
      expect(dialog.style.height).toBe("470px");
    } finally {
      if (original) Object.defineProperty(window, "visualViewport", original);
      else delete (window as { visualViewport?: unknown }).visualViewport;
    }
  });
});
