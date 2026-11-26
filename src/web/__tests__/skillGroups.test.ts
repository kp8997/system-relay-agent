import { describe, expect, it } from "vitest";
import type { SkillRecord } from "../../shared/chat.js";
import {
  AUTO_COLLAPSE_SKILL_THRESHOLD,
  filterSkillPacks,
  getSkillPackInfo,
  groupSkillsByPack,
  shouldAutoExpandPacks
} from "../skillGroups.js";

function makeSkill(
  name: string,
  overrides: Partial<SkillRecord> = {}
): SkillRecord {
  return {
    name,
    enabled: true,
    providers: ["*"],
    sourceType: "github",
    sourceRepo: "mattpocock/skills",
    ...overrides
  };
}

describe("skillGroups helper (#42)", () => {
  it("derives clean pack ids and shortLabels for generic and named GitHub repos and local skills", () => {
    expect(getSkillPackInfo(makeSkill("tdd", { sourceRepo: "mattpocock/skills" }))).toEqual({
      id: "github:mattpocock/skills",
      label: "mattpocock/skills",
      shortLabel: "mattpocock",
      sourceType: "github",
      repo: "mattpocock/skills"
    });

    expect(getSkillPackInfo(makeSkill("polish", { sourceRepo: "pbakaus/impeccable" }))).toEqual({
      id: "github:pbakaus/impeccable",
      label: "pbakaus/impeccable",
      shortLabel: "impeccable",
      sourceType: "github",
      repo: "pbakaus/impeccable"
    });

    expect(
      getSkillPackInfo(makeSkill("custom-local", { sourceType: "local", sourceRepo: undefined }))
    ).toEqual({
      id: "local",
      label: "Local Skills",
      shortLabel: "local",
      sourceType: "local"
    });
  });

  it("groups skills alphabetically within packs and orders GitHub packs before Local Skills", () => {
    const groups = groupSkillsByPack([
      makeSkill("my-local", { sourceType: "local", sourceRepo: undefined }),
      makeSkill("tdd", { sourceRepo: "mattpocock/skills" }),
      makeSkill("grill-me", { sourceRepo: "mattpocock/skills", enabled: false }),
      makeSkill("polish", { sourceRepo: "pbakaus/impeccable" })
    ]);

    expect(groups.map((g) => g.label)).toEqual([
      "mattpocock/skills",
      "pbakaus/impeccable",
      "Local Skills"
    ]);
    expect(groups[0]?.skills.map((s) => s.name)).toEqual(["grill-me", "tdd"]);
    expect(groups[0]?.enabledCount).toBe(1);
    expect(groups[2]?.shortLabel).toBe("local");
  });

  it("filters by pack label/shortLabel, skill name, and description", () => {
    const groups = groupSkillsByPack([
      makeSkill("tdd", { sourceRepo: "mattpocock/skills", description: "Red green refactor" }),
      makeSkill("grill-me", { sourceRepo: "mattpocock/skills", description: "Plan stress test" }),
      makeSkill("polish", { sourceRepo: "pbakaus/impeccable", description: "UI spacing pass" })
    ]);

    const byPack = filterSkillPacks(groups, "impeccable");
    expect(byPack).toHaveLength(1);
    expect(byPack[0]?.skills.map((s) => s.name)).toEqual(["polish"]);

    const byDesc = filterSkillPacks(groups, "refactor");
    expect(byDesc).toHaveLength(1);
    expect(byDesc[0]?.skills.map((s) => s.name)).toEqual(["tdd"]);
  });

  it("auto-expands only a single lightweight pack at or below threshold", () => {
    const small = groupSkillsByPack(
      Array.from({ length: AUTO_COLLAPSE_SKILL_THRESHOLD }, (_, i) => makeSkill(`s-${i}`))
    );
    expect(shouldAutoExpandPacks(small)).toBe(true);

    const large = groupSkillsByPack(
      Array.from({ length: AUTO_COLLAPSE_SKILL_THRESHOLD + 1 }, (_, i) => makeSkill(`s-${i}`))
    );
    expect(shouldAutoExpandPacks(large)).toBe(false);

    const multi = groupSkillsByPack([
      makeSkill("a", { sourceRepo: "mattpocock/skills" }),
      makeSkill("b", { sourceRepo: "pbakaus/impeccable" })
    ]);
    expect(shouldAutoExpandPacks(multi)).toBe(false);
  });
});
