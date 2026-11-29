/**
 * Detect "pick one of these" questions in an assistant reply so the client can render them as a
 * clickable form above the composer.
 *
 * Two sources, same output:
 *  1. An explicit fenced ```relay-question JSON block (the agent is taught this format by the
 *     relay's one-time protocol note). Exact.
 *  2. A plain-text fallback: the reply ends with a question followed by 2–6 numbered, bracketed or
 *     lettered options (`[1] …`, `1. …`, `1) …`, `A) …`, `Option A: …`).
 */

export interface DetectedQuestionOption {
  id: string;
  /** What the user sees and what the answer cites. */
  label: string;
  description?: string;
  /** The marker the agent used ("1", "A"), so answers can echo it back. */
  marker: string;
}

export interface DetectedQuestion {
  source: "block" | "text";
  question: string;
  options: DetectedQuestionOption[];
  multiSelect: boolean;
  allowFreeText: boolean;
}

export const RELAY_QUESTION_LANGUAGE = "relay-question";

const MIN_OPTIONS = 2;
const MAX_OPTIONS = 6;
const MAX_LABEL_CHARS = 160;

const FENCE_RE = /```relay-question[^\n]*\n([\s\S]*?)```/g;

interface RawBlockOption {
  label?: unknown;
  description?: unknown;
}

/** Parse the JSON body of a relay-question block. Returns null for invalid or partial JSON. */
export function parseRelayQuestionJson(raw: string): DetectedQuestion | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.trim());
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const record = parsed as Record<string, unknown>;
  const question = typeof record.question === "string" ? record.question.trim() : "";
  if (!question || !Array.isArray(record.options)) {
    return null;
  }
  const options: DetectedQuestionOption[] = [];
  for (const item of record.options as unknown[]) {
    const option = (typeof item === "string" ? { label: item } : item) as RawBlockOption | null;
    const label = typeof option?.label === "string" ? option.label.trim() : "";
    if (!label) {
      continue;
    }
    const description =
      typeof option?.description === "string" && option.description.trim()
        ? option.description.trim()
        : undefined;
    const marker = String(options.length + 1);
    options.push({ id: `opt-${marker}`, label, description, marker });
  }
  if (options.length < MIN_OPTIONS || options.length > 9) {
    return null;
  }
  return {
    source: "block",
    question,
    options,
    multiSelect: record.multiSelect === true,
    allowFreeText: record.allowFreeText !== false
  };
}

/** The last complete relay-question block in a reply, if any. */
export function extractRelayQuestionBlock(content: string): DetectedQuestion | null {
  let last: DetectedQuestion | null = null;
  for (const match of content.matchAll(FENCE_RE)) {
    last = parseRelayQuestionJson(match[1] ?? "") ?? last;
  }
  return last;
}

const OPTION_LINE_PATTERNS: Array<{ re: RegExp; kind: "number" | "letter" }> = [
  // - [1] Label   /   [A] Label
  { re: /^\s*(?:[-*•]\s+)?\[(\d|[A-Fa-f])\]\s+(.+)$/, kind: "number" },
  // 1. Label   /   1) Label   /   - 1. Label
  { re: /^\s*(?:[-*•]\s+)?(\d)[.)]\s+(.+)$/, kind: "number" },
  // A) Label  /  A. Label  /  Option A: Label  /  - **Option A** — Label
  {
    re: /^\s*(?:[-*•]\s+)?(?:\*\*)?(?:Option\s+)?([A-F])(?:\*\*)?(?:[.):]|\s+[—–-])\s*(?:\*\*)?\s*(.+)$/,
    kind: "letter"
  }
];

function stripInlineMarkdown(text: string): string {
  return text
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/__(.+?)__/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[([^\]]+)\]\((?:[^)]+)\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

function splitLabel(text: string): { label: string; description?: string } {
  const clean = stripInlineMarkdown(text);
  const separator = /\s[—–]\s|:\s/.exec(clean);
  if (separator && separator.index > 0 && separator.index <= 60) {
    const label = clean.slice(0, separator.index).trim();
    const description = clean.slice(separator.index + separator[0].length).trim();
    if (label && description) {
      return { label, description };
    }
  }
  return { label: clean };
}

function parseOptionLine(line: string): { marker: string; text: string } | null {
  for (const { re } of OPTION_LINE_PATTERNS) {
    const match = re.exec(line);
    if (match) {
      return { marker: match[1]!.toUpperCase(), text: match[2]! };
    }
  }
  return null;
}

function isSequential(markers: string[]): boolean {
  const first = markers[0]!;
  const isDigit = /^\d$/.test(first);
  const start = isDigit ? Number(first) : first.charCodeAt(0);
  if (isDigit ? start > 1 : first !== "A") {
    return false;
  }
  return markers.every((marker, idx) =>
    isDigit ? Number(marker) === start + idx : marker.charCodeAt(0) === start + idx
  );
}

/**
 * Plain-text fallback: the reply must end with a question line (ending in "?") followed by a
 * sequential 2–6 item option list. Up to two short closing lines may follow the list.
 */
export function detectTextQuestion(content: string): DetectedQuestion | null {
  // Ignore code blocks entirely: lists inside code are not questions.
  const withoutCode = content.replace(/```[\s\S]*?```/g, "\n");
  const lines = withoutCode.split(/\r?\n/).map((line) => line.replace(/\s+$/, ""));
  while (lines.length > 0 && lines.at(-1)!.trim() === "") {
    lines.pop();
  }

  // Allow up to two short trailing lines after the list ("Let me know which one.").
  let end = lines.length;
  for (let skipped = 0; skipped < 2 && end > 0; skipped += 1) {
    const candidate = lines[end - 1]!;
    if (parseOptionLine(candidate) || candidate.trim() === "") {
      break;
    }
    if (candidate.trim().length > 140) {
      return null;
    }
    end -= 1;
  }
  while (end > 0 && lines[end - 1]!.trim() === "") {
    end -= 1;
  }

  const collected: Array<{ marker: string; text: string }> = [];
  let cursor = end - 1;
  while (cursor >= 0) {
    const line = lines[cursor]!;
    if (line.trim() === "") {
      // Tolerate blank lines between list items.
      if (collected.length > 0 && cursor > 0 && parseOptionLine(lines[cursor - 1]!)) {
        cursor -= 1;
        continue;
      }
      break;
    }
    const parsed = parseOptionLine(line);
    if (!parsed) {
      break;
    }
    collected.unshift(parsed);
    cursor -= 1;
  }

  if (collected.length < MIN_OPTIONS || collected.length > MAX_OPTIONS) {
    return null;
  }
  if (!isSequential(collected.map((item) => item.marker))) {
    return null;
  }

  // The question: nearest non-empty line above the list, within two lines, ending with "?"
  // (a trailing colon after the question mark is tolerated: "Which one?:").
  let questionLine: string | null = null;
  for (let lookback = cursor; lookback >= 0 && lookback >= cursor - 2; lookback -= 1) {
    const text = lines[lookback]!.trim();
    if (text === "") {
      continue;
    }
    questionLine = text;
    break;
  }
  if (!questionLine || !/\?\s*:?\s*(\*\*)?$/.test(questionLine)) {
    return null;
  }
  const question = stripInlineMarkdown(questionLine.replace(/^#+\s*/, "")).replace(/:\s*$/, "");

  const options: DetectedQuestionOption[] = [];
  for (const item of collected) {
    const { label, description } = splitLabel(item.text);
    if (!label || label.length > MAX_LABEL_CHARS) {
      return null;
    }
    options.push({ id: `opt-${item.marker}`, label, description, marker: item.marker });
  }

  return { source: "text", question, options, multiSelect: false, allowFreeText: true };
}

/** Block first (exact), then the text heuristic. */
export function detectAssistantQuestion(content: string): DetectedQuestion | null {
  return extractRelayQuestionBlock(content) ?? detectTextQuestion(content);
}

/** The user message sent when an option form is answered. */
export function formatQuestionAnswer(
  question: DetectedQuestion,
  selectedIds: readonly string[],
  freeText: string
): string {
  const trimmed = freeText.trim();
  const chosen = question.options.filter((option) => selectedIds.includes(option.id));
  if (chosen.length === 0) {
    return trimmed;
  }
  const noun = chosen.length === 1 ? "Option" : "Options";
  const markers = chosen.map((option) => option.marker).join(", ");
  const labels = chosen.map((option) => option.label).join("; ");
  const base = `${noun} ${markers}: ${labels}`;
  return trimmed ? `${base}\n\n${trimmed}` : base;
}
