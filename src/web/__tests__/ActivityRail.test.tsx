// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ActivityRail } from "../ActivityRail.js";

afterEach(() => {
  cleanup();
});

describe("ActivityRail (#47)", () => {
  it("renders all 6 Antigravity rail tabs, disables session-scoped tabs without a session, and shows dirty badge", () => {
    const onSelectTab = vi.fn();
    const { rerender } = render(
      <ActivityRail
        activeTab="sessions"
        onSelectTab={onSelectTab}
        dirtyFileCount={0}
        hasActiveSession={false}
      />
    );

    const sessionsBtn = screen.getByRole("button", { name: "Sessions" });
    const brainBtn = screen.getByRole("button", { name: "Brain" });
    const filesBtn = screen.getByRole("button", { name: "Files" }) as HTMLButtonElement;
    const scBtn = screen.getByRole("button", { name: "Source Control" }) as HTMLButtonElement;
    const skillsBtn = screen.getByRole("button", { name: "Skills" });
    const docsBtn = screen.getByRole("button", { name: "Documents" });
    const providerBtn = screen.getByRole("button", { name: "Provider" });

    expect(sessionsBtn.getAttribute("aria-pressed")).toBe("true");
    expect(filesBtn.disabled).toBe(true);
    expect(scBtn.disabled).toBe(true);

    fireEvent.click(brainBtn);
    expect(onSelectTab).toHaveBeenCalledWith("brain");

    fireEvent.click(skillsBtn);
    expect(onSelectTab).toHaveBeenCalledWith("skills");
    fireEvent.click(docsBtn);
    expect(onSelectTab).toHaveBeenCalledWith("documents");
    fireEvent.click(providerBtn);
    expect(onSelectTab).toHaveBeenCalledWith("provider");

    rerender(
      <ActivityRail
        activeTab="files"
        onSelectTab={onSelectTab}
        dirtyFileCount={4}
        hasActiveSession
      />
    );

    expect((screen.getByRole("button", { name: "Files" }) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.getByLabelText("4 changed files").textContent).toBe("4");
    fireEvent.click(screen.getByRole("button", { name: "Source Control" }));
    expect(onSelectTab).toHaveBeenCalledWith("source-control");
  });
});
