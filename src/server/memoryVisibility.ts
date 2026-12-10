import type { MemorySourceKind } from "../shared/memory.js";

/**
 * Plan 48 D1: who is reading memory, and the one rule for what they may see.
 *
 * - `all`: the PWA, Ask Brain sessions, and `--all` callers holding `admin_read`.
 * - `repo`: a session on a repository. Sees that repo, Brain notes that list it, its own session,
 *   and unscoped knowledge (global Brain notes, library documents and tasks with no repo).
 * - `personal`: a session with no repository. Sees every item with no repo, plus its own session.
 */
export type MemoryViewer =
  | { kind: "all" }
  | { kind: "repo"; repoName: string; sessionId: string | null }
  | { kind: "personal"; sessionId: string | null };

export interface VisibilityItem {
  sourceKind: MemorySourceKind;
  repoName: string | null;
  sessionId: string | null;
  metadata?: Record<string, unknown> | null;
}

export function viewerForSession(session: {
  id: string;
  repoName: string | null;
  memoryAccess?: "repo" | "all" | null;
}): MemoryViewer {
  if (session.memoryAccess === "all") return { kind: "all" };
  if (session.repoName) return { kind: "repo", repoName: session.repoName, sessionId: session.id };
  return { kind: "personal", sessionId: session.id };
}

export function metadataRepos(metadata: Record<string, unknown> | null | undefined): string[] {
  const raw = metadata?.repos;
  return Array.isArray(raw) ? raw.filter((v): v is string => typeof v === "string") : [];
}

/** Knowledge that belongs to no repository: global Brain notes, library documents and tasks. */
export function isUnscopedKnowledge(item: VisibilityItem): boolean {
  if (item.repoName) return false;
  if (item.sourceKind === "brain_note") return metadataRepos(item.metadata).length === 0;
  return item.sourceKind === "document" || item.sourceKind === "task";
}

export function canViewMemoryItem(viewer: MemoryViewer, item: VisibilityItem): boolean {
  if (viewer.kind === "all") return true;
  if (viewer.sessionId && item.sessionId === viewer.sessionId) return true;
  if (viewer.kind === "repo") {
    if (item.repoName === viewer.repoName) return true;
    if (metadataRepos(item.metadata).includes(viewer.repoName)) return true;
    return isUnscopedKnowledge(item);
  }
  // personal: anything not tied to a repository, including repo-less sessions' items.
  if (item.repoName || item.sourceKind === "brain_note") return isUnscopedKnowledge(item);
  return true;
}

/**
 * SQL superset of `canViewMemoryItem` for `memory_items` aliased as `alias`, so ranking only
 * considers rows the viewer could see. Callers still run `canViewMemoryItem` on the results.
 */
export function viewerSqlFilter(
  viewer: MemoryViewer,
  alias: string
): { clause: string; binds: Record<string, unknown> } {
  if (viewer.kind === "all") return { clause: "", binds: {} };
  const sid = viewer.sessionId ?? "";
  if (viewer.kind === "repo") {
    return {
      // Unscoped knowledge never belongs to a session, so repo-less chat messages stay out.
      clause: ` AND ((${alias}.repo_name IS NULL AND ${alias}.session_id IS NULL) OR ${alias}.repo_name = :vRepo OR ${alias}.session_id = :vSid)`,
      binds: { vRepo: viewer.repoName, vSid: sid }
    };
  }
  return {
    clause: ` AND (${alias}.repo_name IS NULL OR ${alias}.session_id = :vSid)`,
    binds: { vSid: sid }
  };
}
