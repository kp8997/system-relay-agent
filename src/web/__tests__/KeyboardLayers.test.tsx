// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApprovalRecord, QuestionRecord } from "../../shared/chat.js";
import { PermissionCard, QuestionCard } from "../InteractiveCards.js";
import { useEscapeLayer } from "../keyboardLayers.js";
import { MediaLightbox } from "../MediaLightbox.js";

function LayeredHarness({
  drawerOpen,
  lightboxOpen,
  onCloseDrawer,
  onCloseLightbox
}: {
  drawerOpen: boolean;
  lightboxOpen: boolean;
  onCloseDrawer: () => void;
  onCloseLightbox: () => void;
}) {
  useEscapeLayer(drawerOpen, onCloseDrawer, 100);
  useEscapeLayer(lightboxOpen, onCloseLightbox, 300);
  return <div data-testid="layer-harness" />;
}

const SAMPLE_APPROVAL: ApprovalRecord = {
  id: "apr-1",
  sessionId: "sess-1",
  toolName: "run_command",
  tier: 1,
  title: "Run tests",
  detail: { command: "pnpm test" },
  status: "pending",
  decision: null,
  createdAt: "2026-11-27T10:00:00Z",
  resolvedAt: null
};

const SAMPLE_QUESTION: QuestionRecord = {
  id: "q-1",
  sessionId: "sess-1",
  prompt: "Which target should we update?",
  options: [
    { id: "opt-a", label: "Frontend UI" },
    { id: "opt-b", label: "Server API" }
  ],
  allowFreeText: true,
  status: "pending",
  answer: null,
  createdAt: "2026-11-27T10:00:00Z",
  resolvedAt: null
};

describe("keyboardLayers & WAC hotkeys", () => {
  afterEach(() => {
    cleanup();
  });

  it("closes only the topmost Escape layer across stacked surfaces", () => {
    const onCloseDrawer = vi.fn();
    const onCloseLightbox = vi.fn();

    const { rerender } = render(
      <LayeredHarness
        drawerOpen
        lightboxOpen
        onCloseDrawer={onCloseDrawer}
        onCloseLightbox={onCloseLightbox}
      />
    );

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onCloseLightbox).toHaveBeenCalledTimes(1);
    expect(onCloseDrawer).not.toHaveBeenCalled();

    rerender(
      <LayeredHarness
        drawerOpen
        lightboxOpen={false}
        onCloseDrawer={onCloseDrawer}
        onCloseLightbox={onCloseLightbox}
      />
    );

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onCloseDrawer).toHaveBeenCalledTimes(1);
  });

  it("supports PermissionCard hotkeys (Enter/1/2/3/4), inline Option 4, and blocking overlays", () => {
    vi.useFakeTimers();
    const onResolve = vi.fn();
    const onDenyAndInstruct = vi.fn();

    const { rerender } = render(
      <div>
        <input aria-label="Chat draft" />
        <PermissionCard
          approval={SAMPLE_APPROVAL}
          onResolve={onResolve}
          onDenyAndInstruct={onDenyAndInstruct}
        />
        <MediaLightbox
          open={false}
          onClose={() => {}}
          title="preview"
          media={{ kind: "image", src: "blob:x", alt: "x" }}
        />
      </div>
    );

    // Keys typed inside an editable input must NOT trigger PermissionCard hotkeys.
    const chatInput = screen.getByLabelText("Chat draft");
    chatInput.focus();
    fireEvent.keyDown(chatInput, { key: "1" });
    expect(onResolve).not.toHaveBeenCalled();

    // Outside inputs: 1, Enter, 2, 3 trigger actions cleanly.
    fireEvent.keyDown(window, { key: "Enter" });
    expect(onResolve).toHaveBeenLastCalledWith("apr-1", "approve");

    fireEvent.keyDown(window, { key: "2" });
    expect(onResolve).toHaveBeenLastCalledWith("apr-1", "approve_session");

    fireEvent.keyDown(window, { key: "3" });
    expect(onResolve).toHaveBeenLastCalledWith("apr-1", "deny");

    // Blocking overlay (Lightbox open) suppresses background PermissionCard hotkeys.
    rerender(
      <div>
        <input aria-label="Chat draft" />
        <PermissionCard
          approval={SAMPLE_APPROVAL}
          onResolve={onResolve}
          onDenyAndInstruct={onDenyAndInstruct}
        />
        <MediaLightbox
          open
          onClose={() => {}}
          title="preview"
          media={{ kind: "image", src: "blob:x", alt: "x" }}
        />
      </div>
    );

    onResolve.mockClear();
    fireEvent.keyDown(window, { key: "1" });
    expect(onResolve).not.toHaveBeenCalled();

    // Also test MediaLightbox + / - / 0 hotkeys while open.
    fireEvent.keyDown(window, { key: "+" });
    expect(screen.getByText("preview (125%)")).toBeTruthy();
    fireEvent.keyDown(window, { key: "-" });
    expect(screen.getByText("preview (100%)")).toBeTruthy();
    fireEvent.keyDown(window, { key: "+" });
    fireEvent.keyDown(window, { key: "0" });
    expect(screen.getByText("preview (100%)")).toBeTruthy();

    // Close lightbox and test Option 4 inline quick-input + Escape + Enter submit.
    rerender(
      <div>
        <PermissionCard
          approval={SAMPLE_APPROVAL}
          onResolve={onResolve}
          onDenyAndInstruct={onDenyAndInstruct}
        />
      </div>
    );

    fireEvent.keyDown(window, { key: "4" });
    act(() => {
      vi.runAllTimers();
    });
    const instructInput = screen.getByPlaceholderText("Tell the agent what to do instead…");
    expect(instructInput).toBeTruthy();

    // Escape closes ONLY the inline Option 4 input without touching approval.
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByPlaceholderText("Tell the agent what to do instead…")).toBeNull();
    expect(onResolve).not.toHaveBeenCalled();

    // Reopen Option 4, type follow-up instruction, press Enter -> triggers onDenyAndInstruct.
    fireEvent.keyDown(window, { key: "4" });
    const reopenedInput = screen.getByPlaceholderText("Tell the agent what to do instead…");
    fireEvent.change(reopenedInput, { target: { value: "Run eslint instead" } });
    fireEvent.keyDown(reopenedInput, { key: "Enter" });
    expect(onDenyAndInstruct).toHaveBeenCalledWith("apr-1", "Run eslint instead");
    vi.useRealTimers();
  });

  it("supports QuestionCard 1-9 toggles and Enter submission", () => {
    const onSubmit = vi.fn();
    render(<QuestionCard question={SAMPLE_QUESTION} onSubmit={onSubmit} />);

    fireEvent.keyDown(window, { key: "2" });
    expect(screen.getByRole("button", { name: /Server API/ }).getAttribute("aria-pressed")).toBe("true");

    fireEvent.keyDown(window, { key: "Enter" });
    expect(onSubmit).toHaveBeenCalledWith("q-1", { selectedOptionIds: ["opt-b"] });
  });

  it("collapses QuestionCard, suppresses shortcuts while collapsed, and preserves selections on expand", () => {
    const onSubmit = vi.fn();
    render(<QuestionCard question={SAMPLE_QUESTION} onSubmit={onSubmit} />);

    fireEvent.keyDown(window, { key: "2" });
    expect(screen.getByRole("button", { name: /Server API/ }).getAttribute("aria-pressed")).toBe("true");

    fireEvent.click(screen.getByRole("button", { name: /Collapse/i }));
    expect(screen.queryByRole("button", { name: /Server API/ })).toBeNull();
    expect(screen.getByText("1 selected")).toBeTruthy();

    fireEvent.keyDown(window, { key: "Enter" });
    expect(onSubmit).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: /Expand/i }));
    expect(screen.getByRole("button", { name: /Server API/ }).getAttribute("aria-pressed")).toBe("true");

    fireEvent.keyDown(window, { key: "Enter" });
    expect(onSubmit).toHaveBeenCalledWith("q-1", { selectedOptionIds: ["opt-b"] });
  });
});
