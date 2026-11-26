// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SkillRecord } from "../../shared/chat.js";
import { SidebarSkillsSection } from "../SidebarSkillsSection.js";

function makeSkill(name: string, sourceRepo: string, description = "Skill desc"): SkillRecord {
  return {
    name,
    description,
    enabled: true,
    providers: ["*"],
    sourceType: "github",
    sourceRepo
  };
}

describe("SidebarSkillsSection (#42)", () => {
  afterEach(() => {
    cleanup();
  });

  it("collapses multiple packs by default, expands individual packs on click, filters, and inserts skill command", () => {
    const onManageSkills = vi.fn();
    const onInsertSkill = vi.fn();
    const skills: SkillRecord[] = [
      makeSkill("tdd", "mattpocock/skills", "Test-driven loop"),
      makeSkill("grill-me", "mattpocock/skills", "Stress test a plan"),
      makeSkill("polish", "pbakaus/impeccable", "Frontend design audit")
    ];

    render(
      <SidebarSkillsSection
        skills={skills}
        hasActiveSession
        onManageSkills={onManageSkills}
        onInsertSkill={onInsertSkill}
      />
    );

    expect(screen.getByText("Skills (3)")).toBeTruthy();
    expect(screen.getByText("2 packs")).toBeTruthy();

    // Collapsed by default because 2 packs are present
    const mattHeader = screen.getByRole("button", { name: /mattpocock\/skills/ });
    const impeccableHeader = screen.getByRole("button", { name: /pbakaus\/impeccable/ });
    expect(mattHeader.getAttribute("aria-expanded")).toBe("false");
    expect(impeccableHeader.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("button", { name: "tdd" })).toBeNull();

    // Expanding mattpocock/skills reveals only its skills
    fireEvent.click(mattHeader);
    expect(mattHeader.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("button", { name: "tdd" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "polish" })).toBeNull();

    // Selecting a skill shows description & Use /tdd insert CTA
    fireEvent.click(screen.getByRole("button", { name: "tdd" }));
    expect(screen.getByText("Test-driven loop")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Use /tdd" }));
    expect(onInsertSkill).toHaveBeenCalledWith("tdd");

    // Search auto-expands matching pack
    fireEvent.change(screen.getByLabelText("Filter skills"), { target: { value: "polish" } });
    expect(screen.getByRole("button", { name: "polish" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "tdd" })).toBeNull();
  });

  it("auto-expands a single small pack with 6 or fewer skills", () => {
    render(
      <SidebarSkillsSection
        skills={[makeSkill("tdd", "mattpocock/skills"), makeSkill("research", "mattpocock/skills")]}
        hasActiveSession={false}
        onManageSkills={() => {}}
      />
    );

    expect(screen.getByRole("button", { name: "tdd" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "research" })).toBeTruthy();
  });
});
