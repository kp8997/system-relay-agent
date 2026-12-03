import { createHash } from "node:crypto";
import type { MemoryAlsoInRef, MemorySearchHit } from "../../shared/memory.js";

/**
 * Plan 32: content normalization, deduplication, authority boosting, and
 * query-time diversity capping / near-duplicate collapse.
 */

export function normalizeForHash(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\s+/g, " ").trim();
}

export function computeContentSha256(text: string): string {
  return createHash("sha256").update(normalizeForHash(text), "utf8").digest("hex");
}

export function authorityBoostForTier(tier: 1 | 2 | 3): number {
  if (tier === 3) return 1.35;
  if (tier === 2) return 1.12;
  return 1.0;
}

function tokenizeWords(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  const tokens = text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_-]+/gu, " ")
    .split(/\s+/)
    .filter((tok) => tok.length >= 2);
  for (const token of tokens) {
    counts.set(token, (counts.get(token) ?? 0) + 1);
  }
  return counts;
}

/** Normalized lexical cosine similarity in [0, 1] used for fast near-duplicate detection. */
export function lexicalCosineSimilarity(a: string, b: string): number {
  const vecA = tokenizeWords(a);
  const vecB = tokenizeWords(b);
  if (vecA.size === 0 || vecB.size === 0) {
    return 0;
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (const [k, v] of vecA) {
    normA += v * v;
    const bv = vecB.get(k);
    if (bv) {
      dot += v * bv;
    }
  }
  for (const v of vecB.values()) {
    normB += v * v;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom > 0 ? dot / denom : 0;
}

export interface DiversityOptions {
  limit: number;
  maxPerSourceGroup?: number;
  nearDupThreshold?: number;
}

/**
 * Ranks hits with authority weighting, caps chunks per `sourceGroupKey`,
 * and collapses near-duplicates (> 0.92 similarity) keeping the highest-authority hit.
 */
export function applyAuthorityAndDiversity(
  candidates: readonly MemorySearchHit[],
  options: DiversityOptions
): MemorySearchHit[] {
  const maxPerGroup = options.maxPerSourceGroup ?? 2;
  const nearDupThreshold = options.nearDupThreshold ?? 0.92;

  const weighted = [...candidates]
    .map((hit) => ({
      ...hit,
      score: Number((hit.score * authorityBoostForTier(hit.authorityTier)).toFixed(6))
    }))
    .sort((a, b) => b.score - a.score || b.authorityTier - a.authorityTier || b.updatedAt.localeCompare(a.updatedAt));

  const groupCounts = new Map<string, number>();
  const kept: MemorySearchHit[] = [];

  for (const hit of weighted) {
    const count = groupCounts.get(hit.sourceGroupKey) ?? 0;
    if (count >= maxPerGroup) {
      continue;
    }
    let collapsedInto: MemorySearchHit | null = null;
    for (const prev of kept) {
      if (lexicalCosineSimilarity(prev.snippet, hit.snippet) >= nearDupThreshold) {
        collapsedInto = prev;
        break;
      }
    }
    if (collapsedInto) {
      const ref: MemoryAlsoInRef = {
        id: hit.id,
        sourceKind: hit.sourceKind,
        title: hit.title,
        filePath: hit.filePath,
        sessionId: hit.sessionId
      };
      const existingRefs = collapsedInto.alsoIn ?? [];
      if (!existingRefs.some((r) => r.id === ref.id)) {
        collapsedInto.alsoIn = [...existingRefs, ref];
      }
      continue;
    }
    groupCounts.set(hit.sourceGroupKey, count + 1);
    kept.push({ ...hit });
    if (kept.length >= options.limit) {
      break;
    }
  }

  return kept;
}
