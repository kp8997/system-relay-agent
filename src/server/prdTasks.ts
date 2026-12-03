import {
  MAX_IMAGES_PER_MESSAGE,
  type TaskAutonomy,
  type TaskFields,
  type TaskVerify
} from "../shared/chat.js";

/**
 * PRD task files: Markdown with a small front-matter block. The parser understands the subset the
 * template uses (`key: value`, inline lists `[a, b]`, `# comments`) and never executes YAML.
 */

export const PRD_TEMPLATE_BODY = `## Goal

## Context

## Requirements
- [ ]

## Acceptance criteria
-

## Out of scope
-
`;

/**
 * Strip `<!-- ... -->` HTML comments outside fenced code blocks (` ``` ` / `~~~`) so template
 * instructions or editor notes never pollute agent prompts or FTS snippets.
 */
export function stripHtmlComments(markdown: string): string {
  const normalized = markdown.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  const chunks: Array<{ fenced: boolean; lines: string[] }> = [];
  let current: { fenced: boolean; lines: string[] } = { fenced: false, lines: [] };
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;

  for (const line of lines) {
    if (!fenceChar) {
      const open = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(line);
      if (open) {
        const marker = open[1]!;
        const ch = marker[0] as "`" | "~";
        const rest = line.slice(open[0].length);
        // Backtick fences cannot contain backticks in the info string (CommonMark).
        if (ch === "~" || !rest.includes("`")) {
          if (current.lines.length > 0) {
            chunks.push(current);
          }
          fenceChar = ch;
          fenceLen = marker.length;
          current = { fenced: true, lines: [line] };
          continue;
        }
      }
      current.lines.push(line);
    } else {
      current.lines.push(line);
      const closeRe = new RegExp(`^[ \\t]{0,3}${fenceChar}{${fenceLen},}[ \\t]*$`);
      if (closeRe.test(line)) {
        chunks.push(current);
        current = { fenced: false, lines: [] };
        fenceChar = null;
        fenceLen = 0;
      }
    }
  }
  if (current.lines.length > 0) {
    chunks.push(current);
  }

  return chunks
    .map((chunk) => {
      if (chunk.fenced) {
        return chunk.lines.join("\n");
      }
      return chunk.lines
        .join("\n")
        .replace(/^[ \t]*<!--[\s\S]*?-->[ \t]*(?:\n|$)/gm, "")
        .replace(/<!--[\s\S]*?-->/g, "")
        .replace(/\n{3,}/g, "\n\n");
    })
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export const DEFAULT_TASK_FIELDS: TaskFields = {
  title: "",
  agent: null,
  model: null,
  repo: null,
  branch: null,
  context: [],
  labels: [],
  verify: "none",
  autonomy: "ask"
};

const FRONT_MATTER = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;
const VERIFY_VALUES: readonly TaskVerify[] = ["none", "screenshots", "video"];
const AUTONOMY_VALUES: readonly TaskAutonomy[] = ["ask", "auto_edits", "full"];

function stripComment(value: string): string {
  // `#` starts a comment only after whitespace, so "#hashtag" values and URLs with # survive.
  const match = /(^|\s)#/.exec(value);
  return (match ? value.slice(0, match.index) : value).trim();
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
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

function optional(value: string | undefined): string | null {
  const clean = value ? unquote(value) : "";
  return clean.length > 0 ? clean : null;
}

/** Pasted images live in tasks/_images/ under content-hash names; nothing else is accepted. */
export const TASK_IMAGE_NAME = /^[a-f0-9]{16}\.(png|jpg|jpeg|webp|gif)$/;
export const MAX_TASK_IMAGES = MAX_IMAGES_PER_MESSAGE;

/** Split a PRD into front-matter fields, the Markdown body, and its pasted images. */
export function parsePrd(
  content: string,
  fallbackTitle = ""
): { fields: TaskFields; body: string; images: string[] } {
  const match = FRONT_MATTER.exec(content);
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
  const list = (key: string) => (listItems[key]?.length ? listItems[key]!.filter(Boolean) : parseList(raw[key] ?? ""));
  const verify = (raw.verify ?? "").toLowerCase() as TaskVerify;
  const autonomy = (raw.autonomy ?? "").toLowerCase().replace("-", "_") as TaskAutonomy;
  const autoBrief = ["true", "1", "yes"].includes((raw.auto_brief ?? "").trim().toLowerCase());
  const body = match ? content.slice(match[0].length).replace(/^\r?\n/, "") : content;
  const headingTitle = /^#\s+(.+)$/m.exec(body)?.[1]?.trim();
  return {
    fields: {
      title: optional(raw.title) ?? headingTitle ?? fallbackTitle,
      agent: optional(raw.agent),
      model: optional(raw.model),
      repo: optional(raw.repo),
      branch: optional(raw.branch),
      context: list("context"),
      labels: list("labels"),
      verify: VERIFY_VALUES.includes(verify) ? verify : "none",
      autonomy: AUTONOMY_VALUES.includes(autonomy) ? autonomy : "ask",
      ...(autoBrief ? { autoBrief: true } : {})
    },
    body,
    images: list("images")
      .map((item) => item.replace(/^_images\//, ""))
      .filter((name) => TASK_IMAGE_NAME.test(name))
      .slice(0, MAX_TASK_IMAGES)
  };
}

function quoteIfNeeded(value: string): string {
  return /[:#[\],"']|^\s|\s$/.test(value) ? JSON.stringify(value) : value;
}

/** Write fields back as canonical front matter followed by the body. */
export function serializePrd(fields: TaskFields, body: string, images: readonly string[] = []): string {
  const scalar = (value: string | null) => (value ? quoteIfNeeded(value) : "");
  const list = (values: readonly string[]) => `[${values.map(quoteIfNeeded).join(", ")}]`;
  const lines = [
    "---",
    `title: ${scalar(fields.title)}`,
    `agent: ${scalar(fields.agent)}`,
    `model: ${scalar(fields.model)}`,
    `repo: ${scalar(fields.repo)}`,
    `branch: ${scalar(fields.branch)}`,
    `context: ${list(fields.context)}`,
    `labels: ${list(fields.labels)}`,
    `verify: ${fields.verify}`,
    `autonomy: ${fields.autonomy}`,
    ...(fields.autoBrief ? ["auto_brief: true"] : []),
    ...(images.length > 0 ? [`images: ${list(images.map((name) => `_images/${name}`))}`] : []),
    "---",
    ""
  ];
  return `${lines.join("\n")}\n${body.replace(/^\n+/, "")}`;
}

/** The downloadable template: default fields plus section headings. */
export function buildPrdTemplate(): string {
  return serializePrd({ ...DEFAULT_TASK_FIELDS, title: "My task" }, PRD_TEMPLATE_BODY);
}

/** File-safe slug from a title: "Landing page for intro-hub" → "landing-page-for-intro-hub". */
export function slugifyTaskTitle(title: string): string {
  const slug = title
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return slug || "task";
}

export { suggestTaskAutonomy } from "../shared/taskAutonomy.js";
