import type { SkillRecord, SkillSourceType } from "../shared/chat.js";

export const AUTO_COLLAPSE_SKILL_THRESHOLD = 6;

const GENERIC_PACK_REPO_NAMES = new Set([
  "skills",
  "agent-skills",
  "claude-skills",
  "dotfiles"
]);

export interface SkillPackInfo {
  id: string;
  label: string;
  shortLabel: string;
  sourceType: SkillSourceType;
  repo?: string;
}

export interface SkillPackGroup extends SkillPackInfo {
  commitSha?: string;
  skills: SkillRecord[];
  enabledCount: number;
}

/**
 * Derives a stable pack identifier, full display label, and compact badge label
 * from a workspace `SkillRecord`.
 */
export function getSkillPackInfo(skill: SkillRecord): SkillPackInfo {
  const repo = skill.sourceRepo?.trim();
  if (skill.sourceType === "github" && repo) {
    const parts = repo.split("/").filter(Boolean);
    const owner = parts[0] ?? repo;
    const repoName = parts[1] ?? repo;
    const shortLabel = GENERIC_PACK_REPO_NAMES.has(repoName.toLowerCase()) ? owner : repoName;
    return {
      id: `github:${repo.toLowerCase()}`,
      label: repo,
      shortLabel,
      sourceType: "github",
      repo
    };
  }

  return {
    id: "local",
    label: "Local Skills",
    shortLabel: "local",
    sourceType: "local"
  };
}

/**
 * Groups installed skills into source packs sorted alphabetically, placing
 * GitHub packs before locally imported skills.
 */
export function groupSkillsByPack(skills: readonly SkillRecord[]): SkillPackGroup[] {
  const buckets = new Map<string, SkillPackGroup>();

  for (const skill of skills) {
    const info = getSkillPackInfo(skill);
    const existing = buckets.get(info.id);
    const isEnabled = skill.enabled !== false;
    if (existing) {
      existing.skills.push(skill);
      if (isEnabled) {
        existing.enabledCount += 1;
      }
      if (!existing.commitSha && skill.commitSha) {
        existing.commitSha = skill.commitSha;
      }
    } else {
      buckets.set(info.id, {
        ...info,
        ...(skill.commitSha ? { commitSha: skill.commitSha } : {}),
        skills: [skill],
        enabledCount: isEnabled ? 1 : 0
      });
    }
  }

  const groups = Array.from(buckets.values());
  for (const group of groups) {
    group.skills.sort((a, b) => a.name.localeCompare(b.name));
  }

  groups.sort((a, b) => {
    if (a.sourceType !== b.sourceType) {
      return a.sourceType === "github" ? -1 : 1;
    }
    return a.label.localeCompare(b.label);
  });

  return groups;
}

/**
 * Filters grouped skill packs by skill name, description, or pack label/shortLabel.
 * Matching a pack name retains all skills inside that pack.
 */
export function filterSkillPacks(
  groups: readonly SkillPackGroup[],
  rawQuery: string
): SkillPackGroup[] {
  const query = rawQuery.trim().toLowerCase();
  if (!query) {
    return [...groups];
  }

  const filtered: SkillPackGroup[] = [];
  for (const group of groups) {
    const packMatches =
      group.label.toLowerCase().includes(query) || group.shortLabel.toLowerCase().includes(query);
    if (packMatches) {
      filtered.push(group);
      continue;
    }

    const matchingSkills = group.skills.filter(
      (skill) =>
        skill.name.toLowerCase().includes(query) ||
        (skill.description?.toLowerCase().includes(query) ?? false)
    );
    if (matchingSkills.length > 0) {
      filtered.push({
        ...group,
        skills: matchingSkills,
        enabledCount: matchingSkills.filter((skill) => skill.enabled !== false).length
      });
    }
  }

  return filtered;
}

/**
 * Expands automatically only when a single lightweight pack is installed.
 */
export function shouldAutoExpandPacks(groups: readonly SkillPackGroup[]): boolean {
  return groups.length === 1 && (groups[0]?.skills.length ?? 0) <= AUTO_COLLAPSE_SKILL_THRESHOLD;
}
