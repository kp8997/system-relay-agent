import type { MemorySearchHit, MemorySearchResponse } from "../shared/memory.js";
import type { MemorySearchQuery } from "./adb/memoryIndex.js";
import { viewerForSession } from "./memoryVisibility.js";

/**
 * Plan 48 D3: the memory brief put in front of the agent's prompt (never saved in your message).
 *
 * - Ask Brain sessions (`memoryAccess: "all"`): every turn, plus a Recent sessions block.
 * - Other `autoBrief` sessions: first turn only.
 * Hits come from every kind the session may see, minus its own messages.
 */

export const BRIEF_MAX_HITS = 6;
export const BRIEF_SNIPPET_CHARS = 280;
export const BRIEF_RECENT_SESSIONS = 6;
export const BRIEF_TIMEOUT_MS = 2500;

export interface BriefSession {
  id: string;
  repoName: string | null;
  autoBrief?: boolean;
  memoryAccess?: "repo" | "all";
}

export interface BriefRecentSession {
  id: string;
  title: string;
  repoName: string | null;
  updatedAt: string;
}

export interface BuildMemoryBriefInput {
  session: BriefSession;
  prompt: string;
  isFirstTurn: boolean;
  search: (query: MemorySearchQuery) => Promise<MemorySearchResponse>;
  listRecentSessions?: () => readonly BriefRecentSession[];
  timeoutMs?: number;
  now?: () => number;
}

export function shouldBrief(session: BriefSession, isFirstTurn: boolean): boolean {
  if (session.memoryAccess === "all") return true;
  return Boolean(session.autoBrief) && isFirstTurn;
}

const KIND_LABEL: Record<MemorySearchHit["sourceKind"], string> = {
  brain_note: "Brain",
  document: "Doc",
  task: "Task",
  session_message: "Session",
  artifact: "Artifact",
  verification: "Verification"
};

function ageLabel(iso: string, nowMs: number): string {
  const ms = nowMs - Date.parse(iso);
  if (!Number.isFinite(ms) || ms < 0) return "just now";
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${Math.max(1, minutes)}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

function hitLine(hit: MemorySearchHit): string {
  const label =
    hit.sourceKind === "document" && hit.authorityTier === 3 ? "Brain doc" : KIND_LABEL[hit.sourceKind];
  const snippet = hit.snippet.replace(/\s+/g, " ").trim().slice(0, BRIEF_SNIPPET_CHARS);
  const where = hit.filePath ? ` (${hit.filePath})` : "";
  return `- [${hit.id}] ${label}: ${hit.title}${where} — ${snippet}`;
}

/** Returns the brief text, or null when there is nothing to add (or no time to find it). */
export async function buildMemoryBrief(input: BuildMemoryBriefInput): Promise<string | null> {
  if (!shouldBrief(input.session, input.isFirstTurn)) return null;
  const query = input.prompt.trim().slice(0, 600);
  const timeoutMs = input.timeoutMs ?? BRIEF_TIMEOUT_MS;
  const nowMs = (input.now ?? Date.now)();

  const searchPromise = query
    ? input
        .search({
          query,
          scope: "all",
          viewer: viewerForSession(input.session),
          excludeSessionId: input.session.id,
          includeSuperseded: false,
          includeArchived: false,
          limit: BRIEF_MAX_HITS
        })
        .catch(() => null)
    : Promise.resolve(null);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const res = await Promise.race([
    searchPromise,
    new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), timeoutMs);
    })
  ]);
  if (timer) clearTimeout(timer);

  const sections: string[] = [];
  const hits = res?.hits.slice(0, BRIEF_MAX_HITS) ?? [];
  if (hits.length > 0) {
    sections.push(
      [
        "[Relevant memory — `relay-ctl memory get <id>` reads the full item. If these don't answer it, run `relay-ctl memory search \"<other words>\"` before saying you don't know]",
        ...hits.map(hitLine)
      ].join("\n")
    );
  }

  if (input.session.memoryAccess === "all" && input.listRecentSessions) {
    const recent = input.listRecentSessions()
      .filter((s) => s.id !== input.session.id)
      .slice(0, BRIEF_RECENT_SESSIONS);
    if (recent.length > 0) {
      sections.push(
        [
          "[Recent sessions, newest first — `relay-ctl session <id>` reads one]",
          ...recent.map(
            (s) => `- ${s.id} · ${s.title} · ${s.repoName ?? "no repo"} · ${ageLabel(s.updatedAt, nowMs)}`
          )
        ].join("\n")
      );
    }
  }

  return sections.length > 0 ? sections.join("\n\n") : null;
}
