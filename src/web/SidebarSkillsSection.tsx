import { useMemo, useState } from "react";
import type { SkillRecord } from "../shared/chat.js";
import {
  AUTO_COLLAPSE_SKILL_THRESHOLD,
  filterSkillPacks,
  groupSkillsByPack,
  shouldAutoExpandPacks
} from "./skillGroups.js";

export interface SidebarSkillsSectionProps {
  skills: SkillRecord[];
  hasActiveSession: boolean;
  onManageSkills: () => void;
  onInsertSkill?: (skillName: string) => void;
}

/**
 * Displays active read-only skills in the workspace sidebar grouped into collapsible
 * source packs (e.g. `mattpocock/skills`, `impeccable`, `Local Skills`) with compact search.
 */
export function SidebarSkillsSection({
  skills,
  hasActiveSession,
  onManageSkills,
  onInsertSkill
}: SidebarSkillsSectionProps) {
  const [filterQuery, setFilterQuery] = useState<string>("");
  const [expandedPackIds, setExpandedPackIds] = useState<Record<string, boolean>>({});
  const [selectedSkillName, setSelectedSkillName] = useState<string | null>(null);

  const groups = useMemo(() => groupSkillsByPack(skills), [skills]);
  const filteredGroups = useMemo(() => filterSkillPacks(groups, filterQuery), [groups, filterQuery]);
  const autoExpandDefault = useMemo(() => shouldAutoExpandPacks(groups), [groups]);
  const isFiltering = filterQuery.trim().length > 0;
  const showSearch = skills.length > AUTO_COLLAPSE_SKILL_THRESHOLD || groups.length > 1;

  const selectedSkill = useMemo(
    () => (selectedSkillName ? skills.find((s) => s.name === selectedSkillName) ?? null : null),
    [skills, selectedSkillName]
  );

  const togglePack = (packId: string) => {
    setExpandedPackIds((prev) => {
      const currentlyExpanded = prev[packId] ?? autoExpandDefault;
      return {
        ...prev,
        [packId]: !currentlyExpanded
      };
    });
  };

  return (
    <div className="flex flex-col gap-2 pt-1">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <span className="text-[11px] font-medium text-zinc-400">
            Skills ({skills.length})
          </span>
          {groups.length > 1 && (
            <span className="rounded-full border border-zinc-800 bg-zinc-900 px-1.5 py-0.5 text-[10px] text-zinc-400">
              {groups.length} packs
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={onManageSkills}
          className="min-h-7 cursor-pointer rounded-md border border-zinc-800 bg-zinc-900 px-2 py-0.5 text-[11px] font-medium text-zinc-300 transition hover:border-zinc-600 hover:text-zinc-100 focus-visible:ring-2 focus-visible:ring-zinc-400"
        >
          Manage Skills
        </button>
      </div>

      {showSearch && (
        <input
          type="search"
          aria-label="Filter skills"
          value={filterQuery}
          onChange={(event) => setFilterQuery(event.target.value)}
          placeholder="Filter skills or packs…"
          className="min-h-8 w-full rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1 text-xs text-zinc-100 placeholder:text-zinc-500 focus:border-sky-500 focus:outline-none"
        />
      )}

      {skills.length > 0 && (
        <div
          aria-label="Mounted read-only skills"
          className="flex flex-col gap-1.5 text-[11px] text-zinc-400"
        >
          {filteredGroups.length === 0 ? (
            <p className="rounded-lg border border-zinc-800/80 bg-zinc-900/50 px-2.5 py-2 text-[11px] text-zinc-500">
              No skills match &ldquo;{filterQuery.trim()}&rdquo;.
            </p>
          ) : (
            filteredGroups.map((group) => {
              const totalCount =
                groups.find((raw) => raw.id === group.id)?.skills.length ?? group.skills.length;
              const isExpanded = isFiltering || (expandedPackIds[group.id] ?? autoExpandDefault);
              const selectedInGroup = selectedSkill
                ? group.skills.find((item) => item.name === selectedSkill.name) ?? null
                : null;

              return (
                <div
                  key={group.id}
                  className="overflow-hidden rounded-lg border border-zinc-800/90 bg-zinc-900/50"
                >
                  <button
                    type="button"
                    aria-expanded={isExpanded}
                    onClick={() => togglePack(group.id)}
                    className="flex min-h-8 w-full cursor-pointer items-center justify-between gap-2 px-2.5 py-1.5 text-left transition hover:bg-zinc-900 focus-visible:ring-2 focus-visible:ring-zinc-400"
                  >
                    <span className="flex min-w-0 items-center gap-1.5">
                      <span className="font-mono text-[10px] text-zinc-500">
                        {isExpanded ? "▾" : "▸"}
                      </span>
                      <span className="truncate font-mono text-[11px] font-medium text-zinc-200">
                        {group.label}
                      </span>
                    </span>
                    <span className="shrink-0 rounded-full border border-zinc-800 bg-zinc-950 px-1.5 py-0.5 font-mono text-[10px] text-zinc-400 tabular-nums">
                      {isFiltering && group.skills.length !== totalCount
                        ? `${group.skills.length}/${totalCount}`
                        : totalCount}
                    </span>
                  </button>

                  {isExpanded && (
                    <div className="border-t border-zinc-800/80 bg-zinc-950/60 p-2">
                      <div className="flex max-h-52 flex-wrap items-center gap-1 overflow-y-auto pr-0.5">
                        {group.skills.map((skill) => {
                          const selected = selectedSkillName === skill.name;
                          return (
                            <button
                              key={skill.name}
                              type="button"
                              aria-pressed={selected}
                              onClick={() =>
                                setSelectedSkillName((cur) =>
                                  cur === skill.name ? null : skill.name
                                )
                              }
                              className={`min-h-7 cursor-pointer rounded-md border px-2 py-0.5 font-mono text-[10px] transition focus-visible:ring-2 focus-visible:ring-zinc-400 ${
                                selected
                                  ? "border-sky-500/50 bg-sky-500/15 text-sky-100"
                                  : "border-zinc-800 bg-zinc-900 text-zinc-300 hover:border-zinc-700"
                              }`}
                            >
                              {skill.name}
                            </button>
                          );
                        })}
                      </div>

                      {selectedInGroup && (
                        <div className="mt-2 flex flex-col gap-1.5 rounded-md border border-zinc-800 bg-[#111113] px-2.5 py-2 text-[11px] text-zinc-300">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="font-mono font-medium text-zinc-100">
                              /{selectedInGroup.name}
                            </span>
                            {hasActiveSession && onInsertSkill && (
                              <button
                                type="button"
                                onClick={() => onInsertSkill(selectedInGroup.name)}
                                className="cursor-pointer rounded border border-sky-500/40 bg-sky-500/15 px-2 py-0.5 font-mono text-[10px] font-medium text-sky-200 transition hover:bg-sky-500/25"
                              >
                                Use /{selectedInGroup.name}
                              </button>
                            )}
                          </div>
                          <p className="text-[11px] leading-relaxed text-zinc-400">
                            {selectedInGroup.description || "Read-only workspace skill"}
                          </p>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      )}
    </div>
  );
}

export default SidebarSkillsSection;
