/**
 * Plan 48 D4: split a memory item's text into overlapping windows, one embedding each, so the
 * middle and end of a long document or answer are searchable (the model reads ~512 tokens).
 */

export const CHUNK_TARGET_CHARS = 1200;
export const CHUNK_OVERLAP_CHARS = 200;
export const MAX_CHUNKS_PER_ITEM = 12;

/** Best cut point in `text` at or before `end`: paragraph, then line, sentence, word. */
function findCut(text: string, start: number, end: number): number {
  if (end >= text.length) return text.length;
  const minCut = start + Math.floor((end - start) * 0.5);
  const window = text.slice(minCut, end);
  for (const sep of ["\n\n", "\n", ". ", "? ", "! ", " "]) {
    const idx = window.lastIndexOf(sep);
    if (idx >= 0) return minCut + idx + sep.length;
  }
  return end;
}

export function chunkForEmbedding(
  text: string,
  options: { target?: number; overlap?: number; max?: number } = {}
): string[] {
  const target = options.target ?? CHUNK_TARGET_CHARS;
  const overlap = Math.min(options.overlap ?? CHUNK_OVERLAP_CHARS, Math.floor(target / 2));
  const max = options.max ?? MAX_CHUNKS_PER_ITEM;
  const clean = text.trim();
  if (clean.length <= target) return [clean];

  const chunks: string[] = [];
  let start = 0;
  while (start < clean.length && chunks.length < max) {
    const cut = findCut(clean, start, start + target);
    const piece = clean.slice(start, cut).trim();
    if (piece) chunks.push(piece);
    if (cut >= clean.length) break;
    // Step back by the overlap, then forward to a word boundary so chunks don't start mid-word.
    let next = Math.max(cut - overlap, start + 1);
    const space = clean.indexOf(" ", next);
    if (space > 0 && space < cut) next = space + 1;
    start = next;
  }
  return chunks;
}
