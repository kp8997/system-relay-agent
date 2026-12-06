import { randomUUID } from "node:crypto";
import {
  BRAIN_NOTE_KINDS,
  type BrainNoteFrontmatter,
  type BrainNoteKind,
  type BrainNoteStatus,
  type MemoryEdgeType
} from "../shared/memory.js";
import { stripHtmlComments } from "./prdTasks.js";

/**
 * Plan 32: Git-tracked Second Brain notes (`uploaded_documents/notes/brain/*.md`).
 *
 * Uses the same zero-dependency safe YAML frontmatter subset as `prdTasks.ts`
 * (line-oriented `key: value` + inline `[a, b]` or `- item` lists; never executes YAML).
 */

export const BRAIN_NOTES_PREFIX = "notes/brain/";

const FRONT_MATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;
const VALID_KINDS: ReadonlySet<string> = new Set(BRAIN_NOTE_KINDS);

export function isBrainNotePath(relativePath: string): boolean {
  const normalized = relativePath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!normalized || normalized.includes("\0") || normalized.split("/").includes("..")) {
    return false;
  }
  return normalized.startsWith(BRAIN_NOTES_PREFIX) && normalized.toLowerCase().endsWith(".md");
}

export function generateBrainNoteId(): string {
  return `brain_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

export function slugifyBrainTitle(title: string): string {
  const slug = title
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return slug || "note";
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function stripComment(value: string): string {
  const match = /(^|\s)#/.exec(value);
  return (match ? value.slice(0, match.index) : value).trim();
}

function parseList(raw: string): string[] {
  const value = raw.trim();
  if (!value) {
    return [];
  }
  const inner = value.startsWith("[") && value.endsWith("]") ? value.slice(1, -1) : value;
  return inner
    .split(",")
    .map((item) => unquote(item))
    .filter((item) => item.length > 0);
}

function optionalScalar(value: string | undefined): string {
  return value ? unquote(value) : "";
}

function quoteIfNeeded(value: string): string {
  return /[:#[\],"']|^\s|\s$/.test(value) ? JSON.stringify(value) : value;
}

/** Extracts `[[target]]` or `[[target|label]]` wikilinks outside fenced code blocks. */
export function extractWikilinks(markdown: string): string[] {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const found: string[] = [];
  const seen = new Set<string>();
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;

  for (const line of lines) {
    if (!fenceChar) {
      const open = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(line);
      if (open) {
        const marker = open[1]!;
        const ch = marker[0] as "`" | "~";
        const rest = line.slice(open[0].length);
        if (ch === "~" || !rest.includes("`")) {
          fenceChar = ch;
          fenceLen = marker.length;
          continue;
        }
      }
      const re = /\[\[([^\]|\r\n]+)(?:\|[^\]\r\n]+)?\]\]/g;
      let match: RegExpExecArray | null;
      while ((match = re.exec(line)) !== null) {
        const target = (match[1] ?? "").trim();
        if (target && !seen.has(target)) {
          seen.add(target);
          found.push(target);
        }
      }
    } else {
      const closeRe = new RegExp(`^[ \\t]{0,3}${fenceChar}{${fenceLen},}[ \\t]*$`);
      if (closeRe.test(line)) {
        fenceChar = null;
        fenceLen = 0;
      }
    }
  }
  return found;
}

export interface ParsedBrainNote {
  frontmatter: BrainNoteFrontmatter;
  body: string;
  cleanBody: string;
  wikilinks: string[];
}

export function parseBrainNote(
  content: string,
  options: { fallbackTitle?: string; fallbackId?: string; nowIso?: string } = {}
): ParsedBrainNote {
  const match = FRONT_MATTER_RE.exec(content);
  const raw: Record<string, string> = {};
  const listItems: Record<string, string[]> = {};
  if (match) {
    let currentListKey: string | null = null;
    for (const line of (match[1] ?? "").split(/\r?\n/)) {
      const item = /^\s+-\s+(.*)$/.exec(line);
      if (item && currentListKey) {
        (listItems[currentListKey] ??= []).push(unquote(stripComment(item[1] ?? "")));
        continue;
      }
      const pair = /^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*)$/.exec(line);
      if (!pair) {
        continue;
      }
      const key = pair[1]!.toLowerCase();
      raw[key] = stripComment(pair[2] ?? "");
      currentListKey = raw[key] === "" ? key : null;
    }
  }

  const list = (key: string) =>
    Array.from(
      new Set(
        (listItems[key]?.length ? listItems[key]! : parseList(raw[key] ?? "")).filter(Boolean)
      )
    );

  const body = match ? content.slice(match[0].length).replace(/^\r?\n/, "") : content;
  const cleanBody = stripHtmlComments(body);
  const headingTitle = /^#\s+(.+)$/m.exec(cleanBody)?.[1]?.trim() ?? "";
  const rawKind = optionalScalar(raw.kind).toLowerCase();
  const kind: BrainNoteKind = VALID_KINDS.has(rawKind) ? (rawKind as BrainNoteKind) : "til";
  const rawStatus = optionalScalar(raw.status).toLowerCase();
  const status: BrainNoteStatus = rawStatus === "superseded" ? "superseded" : "active";
  const nowIso = options.nowIso ?? new Date().toISOString();

  const frontmatter: BrainNoteFrontmatter = {
    id: optionalScalar(raw.id) || options.fallbackId || generateBrainNoteId(),
    title:
      optionalScalar(raw.title) ||
      headingTitle ||
      options.fallbackTitle?.replace(/\.md$/i, "") ||
      "Untitled Note",
    kind,
    status,
    repos: list("repos"),
    tags: list("tags"),
    derivedFrom: list("derived_from"),
    supersedes: list("supersedes"),
    links: list("links"),
    createdAt: optionalScalar(raw.created_at) || nowIso,
    updatedAt: optionalScalar(raw.updated_at) || nowIso
  };

  return {
    frontmatter,
    body,
    cleanBody,
    wikilinks: extractWikilinks(cleanBody)
  };
}

export function serializeBrainNote(frontmatter: BrainNoteFrontmatter, body: string): string {
  const list = (values: readonly string[]) => `[${values.map(quoteIfNeeded).join(", ")}]`;
  const lines = [
    "---",
    `id: ${quoteIfNeeded(frontmatter.id)}`,
    `title: ${quoteIfNeeded(frontmatter.title)}`,
    `kind: ${frontmatter.kind}`,
    `status: ${frontmatter.status}`,
    `repos: ${list(frontmatter.repos)}`,
    `tags: ${list(frontmatter.tags)}`,
    `derived_from: ${list(frontmatter.derivedFrom)}`,
    `supersedes: ${list(frontmatter.supersedes)}`,
    `links: ${list(frontmatter.links)}`,
    `created_at: ${frontmatter.createdAt}`,
    `updated_at: ${frontmatter.updatedAt}`,
    "---",
    ""
  ];
  return `${lines.join("\n")}\n${body.replace(/^\r?\n+/, "")}`;
}

export interface BrainEdgeCandidate {
  dstId: string;
  relType: MemoryEdgeType;
}

/** Splits a `session:<sessionId>[#<messageId>]` derived_from ref. */
export function parseSessionRef(ref: string): { sessionId: string; messageId: string | null } | null {
  const match = /^session:([^#]+)(?:#(.+))?$/.exec(ref.trim());
  return match ? { sessionId: match[1]!, messageId: match[2] ?? null } : null;
}

/**
 * Extracts normalized relationship edges from Brain frontmatter and inline `[[wikilinks]]`.
 * Note IDs are resolved by the caller/MemoryIndex when targets match file paths or slugs.
 */
export function extractBrainEdges(
  frontmatter: BrainNoteFrontmatter,
  wikilinks: readonly string[],
  resolveNoteRef?: (ref: string) => string | null
): BrainEdgeCandidate[] {
  const edges: BrainEdgeCandidate[] = [];
  const seen = new Set<string>();
  const push = (dstId: string | null, relType: MemoryEdgeType) => {
    if (!dstId) return;
    const key = `${relType}\0${dstId}`;
    if (seen.has(key)) return;
    seen.add(key);
    edges.push({ dstId, relType });
  };

  for (const ref of frontmatter.derivedFrom) {
    if (ref.startsWith("session:")) {
      // Sessions are indexed per message (`msg:<id>`); a bare `session:<id>` has no item.
      const messageId = parseSessionRef(ref)?.messageId;
      push(messageId ? `msg:${messageId}` : ref, "DERIVED_FROM");
    } else if (ref.startsWith("document:")) {
      push(`doc:${ref.slice("document:".length)}`, "DERIVED_FROM");
    } else if (ref.startsWith("artifact:")) {
      push(`art:${ref.slice("artifact:".length)}`, "DERIVED_FROM");
    } else if (ref.startsWith("verification:")) {
      push(`ver:${ref.slice("verification:".length)}`, "DERIVED_FROM");
    } else {
      push(resolveNoteRef ? resolveNoteRef(ref) : ref, "DERIVED_FROM");
    }
  }

  for (const oldId of frontmatter.supersedes) {
    const resolvedOld = resolveNoteRef ? resolveNoteRef(oldId) : null;
    push(resolvedOld ?? (oldId.startsWith("brain:") ? oldId : `brain:${oldId}`), "SUPERSEDES");
  }

  for (const link of [...frontmatter.links, ...wikilinks]) {
    const resolved = resolveNoteRef ? resolveNoteRef(link) : null;
    if (resolved) {
      push(resolved, "LINKS_TO");
    }
  }

  return edges;
}
