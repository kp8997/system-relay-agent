/**
 * Caret-aware slash-command token detection for the chat composer.
 *
 * A slash token is a `/` at the start of the prompt or right after whitespace, followed by
 * non-space, non-slash characters up to the caret. This lets the suggestion menu open for every
 * `/command` in a prompt (e.g. `/to-tickets and /set|`), while paths (`src/web`) and URLs
 * (`https://…`) never trigger it because their `/` follows a non-space character.
 */
export interface SlashToken {
  /** Index of the leading `/`. */
  start: number;
  /** Exclusive end of the token (extends past the caret through the rest of the word). */
  end: number;
  /** Lower-cased text typed after the `/`, up to the caret. */
  query: string;
}

const SLASH_BEFORE_CARET = /(^|\s)\/([^\s/]*)$/;

export function findSlashTokenAtCaret(text: string, caret: number): SlashToken | null {
  const safeCaret = Math.max(0, Math.min(caret, text.length));
  const before = text.slice(0, safeCaret);
  const match = SLASH_BEFORE_CARET.exec(before);
  if (!match) {
    return null;
  }
  const typed = match[2] ?? "";
  const start = safeCaret - typed.length - 1;

  // The token must still be a single word after the caret (no `/` continuing it into a path).
  let end = safeCaret;
  while (end < text.length && !/\s/.test(text[end]!)) {
    if (text[end] === "/") {
      return null;
    }
    end += 1;
  }

  return { start, end, query: typed.toLowerCase() };
}

export interface SlashCompletion {
  value: string;
  caret: number;
}

/**
 * Replace only the token under the caret with `/<name> `, keeping the surrounding text and
 * avoiding a double space when the token is already followed by whitespace.
 */
export function applySlashCompletion(
  text: string,
  token: Pick<SlashToken, "start" | "end">,
  name: string
): SlashCompletion {
  const before = text.slice(0, token.start);
  const after = text.slice(token.end);
  const insert = `/${name}`;
  const needsSpace = after.length === 0 || !/^\s/.test(after);
  const value = `${before}${insert}${needsSpace ? " " : ""}${after}`;
  const caret = before.length + insert.length + 1;
  return { value, caret };
}
