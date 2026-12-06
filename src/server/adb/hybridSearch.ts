/**
 * Hybrid search for the ADB chunks index: vector similarity from `memory_chunks` plus Oracle Text
 * keyword matches from `memory_items_txt`, fused into one score.
 *
 * Vectors find related wording; keywords find exact terms (error codes, file names, tool names)
 * that an embedding can rank poorly. Vector-only hits below a floor are dropped so a nonsense
 * query returns nothing instead of the least-bad items.
 */

/** Vector-only hits below this cosine similarity are noise (gibberish scores ~0.2–0.27 on prod data). */
export const MIN_VECTOR_ONLY_SCORE = 0.3;

/** How far a top keyword match lifts an item toward 1.0. */
export const KEYWORD_WEIGHT = 0.5;

const MAX_QUERY_TERMS = 12;
const MAX_TERM_LENGTH = 64;

/**
 * Oracle Text query for free text: each word escaped in braces (so `-`, `%`, `&`, `NEAR`, … are
 * literal) and joined with ACCUM, so items matching more of the words score higher. Null when no
 * word is searchable.
 */
export function buildOracleTextQuery(raw: string): string | null {
  const terms: string[] = [];
  const seen = new Set<string>();
  for (const word of raw.split(/\s+/)) {
    const term = word.replace(/[{}\\]/g, "").slice(0, MAX_TERM_LENGTH);
    const key = term.toLowerCase();
    if (!/[\p{L}\p{N}]/u.test(term) || seen.has(key)) {
      continue;
    }
    seen.add(key);
    terms.push(`{${term}}`);
    if (terms.length >= MAX_QUERY_TERMS) {
      break;
    }
  }
  return terms.length > 0 ? terms.join(" ACCUM ") : null;
}

/**
 * Fuse per-item vector similarity (0–1) and Oracle Text scores (0–100, relative) into one score.
 * Keyword scores are normalised to the best match in this result set, then lift the vector score:
 * `vector + KEYWORD_WEIGHT * keyword * (1 - vector)`. Items with no keyword match need
 * `MIN_VECTOR_ONLY_SCORE`. Sorted best first.
 */
export function fuseHybridScores(
  vectorScores: ReadonlyMap<string, number>,
  keywordScores: ReadonlyMap<string, number>
): Array<{ id: string; score: number }> {
  let maxKeyword = 0;
  for (const value of keywordScores.values()) {
    maxKeyword = Math.max(maxKeyword, value);
  }
  const ids = new Set([...vectorScores.keys(), ...keywordScores.keys()]);
  const fused: Array<{ id: string; score: number }> = [];
  for (const id of ids) {
    const vector = clamp01(vectorScores.get(id) ?? 0);
    const rawKeyword = keywordScores.get(id) ?? 0;
    const keyword = maxKeyword > 0 ? clamp01(rawKeyword / maxKeyword) : 0;
    if (keyword === 0 && vector < MIN_VECTOR_ONLY_SCORE) {
      continue;
    }
    fused.push({ id, score: Number((vector + KEYWORD_WEIGHT * keyword * (1 - vector)).toFixed(6)) });
  }
  return fused.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
}

function clamp01(value: number): number {
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
}
