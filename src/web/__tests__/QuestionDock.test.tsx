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
});
