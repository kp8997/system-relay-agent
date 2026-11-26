import fs from "node:fs";
import path from "node:path";
import type { SkillSummary } from "../shared/chat.js";

const MAX_DESCRIPTION_LENGTH = 240;

/**
 * Extracts the YAML frontmatter `name:` field from a `SKILL.md` file, if present.
 */
export function extractSkillName(markdown: string): string | undefined {
  const fmMatch = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!fmMatch || !fmMatch[1]) {
    return undefined;
  }
  const lines = fmMatch[1].split(/\r?\n/);
  for (const line of lines) {
    const match = line.match(/^name\s*:\s*(.*)$/);
    if (!match) {
      continue;
    }
    let raw = (match[1] ?? "").trim();
    if (
      (raw.startsWith('"') && raw.endsWith('"')) ||
      (raw.startsWith("'") && raw.endsWith("'"))
    ) {
      raw = raw.slice(1, -1).trim();
    }
    if (raw.length > 0) {
      return raw;
    }
  }
  return undefined;
}

export function extractSkillDescription(markdown: string): string | undefined {
  const fmMatch = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!fmMatch || !fmMatch[1]) {
    return undefined;
  }
  const frontmatter = fmMatch[1];
  const lines = frontmatter.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const match = line.match(/^description\s*:\s*(.*)$/);
    if (!match) {
      continue;
    }
    let raw = (match[1] ?? "").trim();
    if (raw === ">-" || raw === ">" || raw === "|" || raw === "|-") {
      const folded: string[] = [];
      for (let j = i + 1; j < lines.length; j += 1) {
        const nextLine = lines[j]!;
        if (!/^\s+\S/.test(nextLine)) {
          break;
        }
        folded.push(nextLine.trim());
      }
      raw = folded.join(" ");
    } else if (
      (raw.startsWith('"') && raw.endsWith('"')) ||
      (raw.startsWith("'") && raw.endsWith("'"))
    ) {
      raw = raw.slice(1, -1);
    }
    const clean = raw.replace(/\s+/g, " ").trim();
    if (!clean) {
      return undefined;
    }
    return clean.length > MAX_DESCRIPTION_LENGTH
      ? `${clean.slice(0, MAX_DESCRIPTION_LENGTH - 1)}…`
      : clean;
  }
  return undefined;
}

/**
 * Discovers curated agent skills inside `skillsRoot` (each skill is a non-hidden
 * directory containing a regular `SKILL.md` file whose canonical path stays within `skillsRoot`).
 */
export function discoverSkills(skillsRoot: string | undefined): SkillSummary[] {
  const trimmedRoot = skillsRoot?.trim();
  if (!trimmedRoot || !fs.existsSync(trimmedRoot)) {
    return [];
  }

  let realRoot: string;
  try {
    realRoot = fs.realpathSync(trimmedRoot);
    if (!fs.statSync(realRoot).isDirectory()) {
      return [];
    }
  } catch {
    return [];
  }

  const entries = fs.readdirSync(realRoot, { withFileTypes: true });
  const skills: SkillSummary[] = [];

  for (const entry of entries) {
    if (entry.name.startsWith(".")) {
      continue;
    }
    const skillDirCandidate = path.join(realRoot, entry.name);
    let skillDirReal: string;
    try {
      skillDirReal = fs.realpathSync(skillDirCandidate);
      const rel = path.relative(realRoot, skillDirReal);
      if (!rel || rel === "." || rel.startsWith("..") || path.isAbsolute(rel)) {
        continue;
      }
      if (!fs.statSync(skillDirReal).isDirectory()) {
        continue;
      }
      const skillFilePath = path.join(skillDirReal, "SKILL.md");
      const skillFileReal = fs.realpathSync(skillFilePath);
      const fileRel = path.relative(skillDirReal, skillFileReal);
      if (fileRel.startsWith("..") || path.isAbsolute(fileRel)) {
        continue;
      }
      if (!fs.statSync(skillFileReal).isFile()) {
        continue;
      }
      const content = fs.readFileSync(skillFileReal, "utf8");
      const description = extractSkillDescription(content);
      skills.push(description ? { name: entry.name, description } : { name: entry.name });
    } catch {
      // Skip unreadable entries, missing SKILL.md, or symlink escapes.
    }
  }

  skills.sort((a, b) => a.name.localeCompare(b.name));
  return skills;
}
