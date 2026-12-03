// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { QuestionDock } from "../QuestionDock.js";
import type { DetectedQuestion } from "../questionDetection.js";

const singleQuestion: DetectedQuestion = {
  source: "text",
  question: "Which identity should I use for the commit?",
  options: [
    { id: "opt-1", marker: "1", label: "Khang Phan + noreply" },
    { id: "opt-2", marker: "2", label: "Khang Phan + gmail" },
    { id: "opt-3", marker: "3", label: "Same as the earlier commit", description: "Relay System" }
  ],
  multiSelect: false,
  allowFreeText: true
};

describe("QuestionDock", () => {
  afterEach(() => cleanup());

  it("answers a single-select question on click", () => {
    const onSubmit = vi.fn();
    render(<QuestionDock question={singleQuestion} onSubmit={onSubmit} onDismiss={vi.fn()} />);
    expect(screen.getByText("Detected options")).toBeTruthy();
    fireEvent.click(screen.getByRole("option", { name: /Same as the earlier commit/ }));
    expect(onSubmit).toHaveBeenCalledWith("Option 3: Same as the earlier commit");
  });

  it("answers with number keys, but not while typing in a field", () => {
    const onSubmit = vi.fn();
    render(
      <>
        <textarea aria-label="Prompt" />
        <QuestionDock question={singleQuestion} onSubmit={onSubmit} onDismiss={vi.fn()} />
      </>
    );
    fireEvent.keyDown(screen.getByLabelText("Prompt"), { key: "2" });
    expect(onSubmit).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: "2" });
    expect(onSubmit).toHaveBeenCalledWith("Option 2: Khang Phan + gmail");
  });

  it("sends a free-text answer from Other…", () => {
    const onSubmit = vi.fn();
    render(<QuestionDock question={singleQuestion} onSubmit={onSubmit} onDismiss={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: /Other…/ }));
    const input = screen.getByLabelText("Your answer");
    fireEvent.change(input, { target: { value: "Use my work email" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSubmit).toHaveBeenCalledWith("Use my work email");
  });

  it("supports multi-select with Send answer", () => {
    const onSubmit = vi.fn();
    render(
      <QuestionDock
        question={{ ...singleQuestion, source: "block", multiSelect: true }}
        onSubmit={onSubmit}
        onDismiss={vi.fn()}
      />
    );
    expect(screen.queryByText("Detected options")).toBeNull();
    fireEvent.click(screen.getByRole("checkbox", { name: /noreply/ }));
    fireEvent.click(screen.getByRole("checkbox", { name: /gmail/ }));
    fireEvent.click(screen.getByRole("button", { name: "Send answer" }));
    expect(onSubmit).toHaveBeenCalledWith("Options 1, 2: Khang Phan + noreply; Khang Phan + gmail");
  });

  it("dismisses with Escape and ignores clicks while busy", () => {
    const onSubmit = vi.fn();
    const onDismiss = vi.fn();
    const { rerender } = render(
      <QuestionDock question={singleQuestion} onSubmit={onSubmit} onDismiss={onDismiss} />
    );
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onDismiss).toHaveBeenCalledTimes(1);

    rerender(
      <QuestionDock question={singleQuestion} busy onSubmit={onSubmit} onDismiss={onDismiss} />
    );
    fireEvent.click(screen.getByRole("option", { name: /noreply/ }));
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("collapses to a compact bar, suppresses 1-9 hotkeys while collapsed, and expands again", () => {
    const onSubmit = vi.fn();
    render(<QuestionDock question={singleQuestion} onSubmit={onSubmit} onDismiss={vi.fn()} />);

    const collapseBtn = screen.getByRole("button", { name: /Collapse/i });
    expect(collapseBtn.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(collapseBtn);

    expect(screen.queryByRole("listbox")).toBeNull();
    const expandBtn = screen.getByRole("button", { name: /Expand/i });
    expect(expandBtn.getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByText("3 options")).toBeTruthy();

    fireEvent.keyDown(window, { key: "1" });
    expect(onSubmit).not.toHaveBeenCalled();

    fireEvent.click(expandBtn);
    expect(screen.getByRole("listbox")).toBeTruthy();
    fireEvent.keyDown(window, { key: "1" });
    expect(onSubmit).toHaveBeenCalledWith("Option 1: Khang Phan + noreply");
  });

  it("preserves multi-select and Other… draft across collapse/expand and resets for a new question", () => {
    const onSubmit = vi.fn();
    const multiQuestion: DetectedQuestion = {
      ...singleQuestion,
      source: "block",
      multiSelect: true
    };
    const { rerender } = render(
      <QuestionDock question={multiQuestion} onSubmit={onSubmit} onDismiss={vi.fn()} />
    );

    fireEvent.click(screen.getByRole("checkbox", { name: /noreply/ }));
    fireEvent.click(screen.getByRole("button", { name: /Other…/ }));
    fireEvent.change(screen.getByLabelText("Your answer"), { target: { value: "Custom note" } });

    fireEvent.click(screen.getByRole("button", { name: /Collapse/i }));
    expect(screen.getByText("1 selected")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Expand/i }));
    expect(screen.getByRole("checkbox", { name: /noreply/ }).getAttribute("aria-checked")).toBe("true");
    expect((screen.getByLabelText("Your answer") as HTMLTextAreaElement).value).toBe("Custom note");

    rerender(
      <QuestionDock
        question={{ ...multiQuestion, question: "Next question?" }}
        onSubmit={onSubmit}
        onDismiss={vi.fn()}
      />
    );
    expect(screen.getByText("Next question?")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Collapse/i })).toBeTruthy();
  });
});
