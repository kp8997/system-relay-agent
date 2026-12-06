// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GuideView } from "../GuideView";
import type { GuideDoc } from "../systemGuide";

function doc(partial: Partial<GuideDoc> & Pick<GuideDoc, "path" | "title">, content: string): GuideDoc {
  return {
    section: partial.path.startsWith("ai_plan/") ? "decisions" : "architecture",
    number: /\/(\d+)_/.exec(partial.path)?.[1] ?? "",
    load: vi.fn(() => Promise.resolve(content)),
    ...partial
  };
}

const overview = doc(
  { path: "docs/architecture/01_overview.md", title: "Overview" },
  "# Overview\n\nSee [the turn page](02_turn.md) and [plan 18](../../ai_plan/18_monitor.md)."
);
const turn = doc({ path: "docs/architecture/02_turn.md", title: "Life of a turn" }, "# Life of a turn\n\nSteps.");
const plan = doc(
  { path: "ai_plan/18_monitor.md", title: "Monitor", added: "2026-11-30", area: "operations" },
  "# 18 — Monitor\n\nPlan body."
);
const areas = [{ id: "operations", label: "Operations" }];

function renderGuide() {
  return render(<GuideView architectureDocs={[overview, turn]} decisionDocs={[plan]} decisionAreas={areas} />);
}

describe("GuideView", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    cleanup();
  });

  it("opens the first architecture page and lists both sections", async () => {
    renderGuide();
    const nav = screen.getByRole("navigation", { name: "Guide pages" });
    expect(within(nav).getByText("Architecture")).toBeTruthy();
    expect(within(nav).getByText("Decisions")).toBeTruthy();
    // Plans are reached through the timeline, not listed one by one.
    expect(within(nav).queryByText("Monitor")).toBeNull();
    expect(await screen.findByRole("heading", { name: "Overview" })).toBeTruthy();
  });

  it("switches pages from the list and remembers the choice", async () => {
    const user = userEvent.setup();
    const { unmount } = renderGuide();
    const nav = screen.getByRole("navigation", { name: "Guide pages" });
    await user.click(within(nav).getByRole("button", { name: /Timeline/ }));
    expect(screen.getByRole("heading", { name: "Decisions over time" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: /Plan 18: Monitor, Operations, added Nov 30/ }));
    expect(await screen.findByText("Plan body.")).toBeTruthy();
    expect(within(nav).getByText("Monitor")).toBeTruthy();
    expect(window.localStorage.getItem("relay.guidePage")).toBe("ai_plan/18_monitor.md");

    unmount();
    renderGuide();
    expect(await screen.findByText("Plan body.")).toBeTruthy();
  });

  it("follows links between guide pages inside the tab", async () => {
    const user = userEvent.setup();
    renderGuide();
    await user.click(await screen.findByRole("button", { name: "the turn page" }));
    expect(await screen.findByText("Steps.")).toBeTruthy();
    expect(turn.load).toHaveBeenCalled();
  });

  it("offers a list view of the plans and a way back to the timeline", async () => {
    const user = userEvent.setup();
    window.localStorage.setItem("relay.guidePage", "decisions/timeline");
    renderGuide();
    await user.click(screen.getByRole("tab", { name: "list" }));
    const table = screen.getByRole("table");
    expect(within(table).getByText("Operations")).toBeTruthy();
    await user.click(within(table).getByRole("button", { name: "Monitor" }));
    expect(await screen.findByText("Plan body.")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "← All decisions" }));
    expect(screen.getByRole("heading", { name: "Decisions over time" })).toBeTruthy();
  });

  it("shows an error when a page fails to load", async () => {
    const broken: GuideDoc = { ...plan, load: () => Promise.reject(new Error("chunk failed")) };
    window.localStorage.setItem("relay.guidePage", broken.path);
    render(<GuideView architectureDocs={[overview]} decisionDocs={[broken]} decisionAreas={areas} />);
    expect((await screen.findByRole("alert")).textContent).toContain("chunk failed");
  });
});
