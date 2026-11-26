# Phase 7 Spec: Organized Skill Packs UI (Sidebar, Provider Inspector & Slash Picker)

## 1. Problem Statement

Once a user installs full skill collections such as `mattpocock/skills` (39 skills) or adds another pack such as `pbakaus/impeccable`:

1. **Flat sidebar pill wall:** `ChatWorkspace.tsx` renders all `activeProviderSkills` in one flat wrapping pill cloud (`Skills (39)`). Adding a second pack creates a scrolling wall of dozens of indistinguishable pills above the session list, pushing conversations off-screen on both mobile and desktop.
2. **No source discrimination:** Skills from `mattpocock/skills`, `impeccable`, and `local` external imports look identical in the sidebar and in the `/` slash menu. Users cannot quickly expand just one pack (`mattpocock/skills` -> inspect/click a skill) without wading through every installed skill.
3. **Uncollapsed `ProviderInspector` cards:** Inside `ProviderInspector -> Skills`, every installed pack immediately renders all full skill cards expanded, making management noisy when enabling/disabling/syncing multiple packs.

---

## 2. Design Goals & Constraints

- **Zero backend API changes required:** `SkillRecord` in `src/shared/chat.ts` already provides `sourceType` (`"github" | "local"`), `sourceRepo` (`owner/repo`), `commitSha`, `enabled`, `providers`, and `description` from `GET /api/skills`.
- **Smart auto-collapse (`AUTO_COLLAPSE_SKILL_THRESHOLD = 6`):**
  - When only **1** pack is installed and it contains `<= 6` skills, keep that pack **expanded by default** so lightweight setups remain one-click accessible.
  - When **2 or more** packs exist OR total skills exceed `6` (e.g., 39 skills from `mattpocock/skills`), packs start **collapsed** as crisp accordion buttons (`mattpocock/skills`, `impeccable`, `Local Skills`) with count badges.
  - Clicking a pack header expands only that pack's skills; typing in the filter input automatically expands packs with matching skills.

```mermaid
flowchart LR
  Skills["GET /api/skills (SkillRecord[])"] --> Helper["src/web/skillGroups.ts (groupSkillsByPack, filterSkillPacks)"]
  Helper --> Sidebar["SidebarSkillsSection.tsx (Collapsible pack accordions + filter + Use /skill)"]
  Helper --> Inspector["ProviderInspector.tsx (Pack accordions, search, Expand/Collapse All, Disable/Enable All)"]
  Helper --> Slash["ChatWorkspace.tsx (Merged '/' picker with pack badge & /pack filter)"]
```

---

## 3. Phased Slices

### Phase 7.1 — Shared Skill Pack Grouping & Collapsible Sidebar Packs
- **`src/web/skillGroups.ts`**:
  - `AUTO_COLLAPSE_SKILL_THRESHOLD = 6`
  - `getSkillPackInfo(skill)` producing deterministic `id`, `label` (`mattpocock/skills`, `pbakaus/impeccable`, `Local Skills`), and concise `shortLabel` (uses owner segment when repo name is generic like `skills`, `agent-skills`, `claude-skills`, or `dotfiles`; otherwise uses repo segment like `impeccable`, `local`).
  - `groupSkillsByPack(skills)` sorting skills alphabetically inside each pack, GitHub packs alphabetically, and `Local Skills` last.
  - `filterSkillPacks(groups, query)` matching against skill name, description, or pack label/shortLabel.
  - `shouldAutoExpandPacks(groups)` returning `groups.length === 1 && groups[0].skills.length <= 6`.
- **`src/web/SidebarSkillsSection.tsx` + `src/web/ChatWorkspace.tsx`**:
  - Replace the flat pill list in the left sidebar (`Skills (N)`) with `SidebarSkillsSection`:
    - Displays `Skills (N)` header, pack count chip when `>= 2` packs exist, and `Manage Skills` trigger.
    - Compact search input (`Filter skills`) shown when `skills.length > 6 || groups.length > 1`.
    - Collapsible pack buttons (`aria-expanded`) listing pack label + count badge; clicking expands that pack's skill pills in a bounded scrollable container (`max-h-52`).
    - Clicking a skill shows its description card plus a **`Use /<name>`** button (when a session is active) to insert `/<name> ` directly into the composer.

### Phase 7.2 — Collapsible Pack Accordions, Search & Bulk Pack Actions in `ProviderInspector`
- **`src/web/ProviderInspector.tsx`**:
  - Replace inline `groupedSkills` logic with `groupSkillsByPack` & `filterSkillPacks`.
  - Add installed-skills filter input (`Filter installed skills`) and **`Expand All` / `Collapse All`** toggle.
  - Make each pack card header a clean accordion toggle (`aria-expanded`) showing enabled count (`enabledCount/total enabled`), with **`Disable All` / `Enable All`** pack bulk toggle + **`Sync`** button positioned cleanly outside the toggle button.

### Phase 7.3 — Pack-Aware Merged `/` Slash Command Picker
- **`src/web/ChatWorkspace.tsx`**:
  - Enrich skill entries in `mergedSlashItems` with `packLabel` and `sourceRepo`.
  - Allow typing `/<pack>` (e.g., `/mattpocock` or `/impeccable`) in the composer to filter the slash menu down to skills from that pack.
  - Show the pack short badge (`mattpocock`, `impeccable`, `local`) on each skill row instead of a generic `skill` tag.
