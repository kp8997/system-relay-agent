import type { GitDiffHunk, GitDiffLine, GitFileDiffResponse, GitFileStatusKind } from "../shared/chat.js";

export type DiffLayoutMode = "unified" | "split";

export interface SplitDiffRow {
  left: GitDiffLine | null;
  right: GitDiffLine | null;
}

export const KIND_BADGE_STYLE: Record<GitFileStatusKind, string> = {
  modified: "border-amber-500/40 bg-amber-500/15 text-amber-200",
  added: "border-emerald-500/40 bg-emerald-500/15 text-emerald-200",
  deleted: "border-rose-500/40 bg-rose-500/15 text-rose-200",
  renamed: "border-sky-500/40 bg-sky-500/15 text-sky-200",
  copied: "border-sky-500/40 bg-sky-500/15 text-sky-200",
  untracked: "border-purple-500/40 bg-purple-500/15 text-purple-200",
  conflicted: "border-rose-500/60 bg-rose-500/25 text-rose-100"
};

export function buildSplitRows(hunk: GitDiffHunk): SplitDiffRow[] {
  const rows: SplitDiffRow[] = [];
  const lines = hunk.lines;

  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (line.type === "context" || line.type === "meta") {
      rows.push({ left: line, right: line });
      i += 1;
      continue;
    }

    if (line.type === "del") {
      const deletions: GitDiffLine[] = [];
      const additions: GitDiffLine[] = [];
      while (i < lines.length && lines[i]!.type === "del") {
        deletions.push(lines[i]!);
        i += 1;
      }
      while (i < lines.length && lines[i]!.type === "add") {
        additions.push(lines[i]!);
        i += 1;
      }
      const pairCount = Math.max(deletions.length, additions.length);
      for (let j = 0; j < pairCount; j += 1) {
        rows.push({
          left: deletions[j] ?? null,
          right: additions[j] ?? null
        });
      }
      continue;
    }

    rows.push({ left: null, right: line });
    i += 1;
  }

  return rows;
}

export function lineToneClass(line: GitDiffLine | null): string {
  if (!line) {
    return "bg-zinc-950/60 text-zinc-400";
  }
  switch (line.type) {
    case "add":
      return "bg-emerald-950/50 text-emerald-200";
    case "del":
      return "bg-rose-950/50 text-rose-200";
    case "meta":
      return "bg-zinc-900/70 text-zinc-400 italic";
    default:
      return "text-zinc-300";
  }
}

export interface GitDiffBodyProps {
  diff: GitFileDiffResponse;
  layoutMode: DiffLayoutMode;
}

/**
 * Shared Unified / Split Git diff hunk renderer reused across DiffViewer and WorkspaceEditorView.
 */
export function GitDiffBody({ diff, layoutMode }: GitDiffBodyProps) {
  if (diff.isBinary) {
    return (
      <p className="py-4 text-zinc-400">
        Binary file change ({diff.unifiedDiff || "no preview"}).
      </p>
    );
  }
  if (diff.hunks.length === 0) {
    return <p className="py-4 text-zinc-400">No textual hunks to display.</p>;
  }

  return (
    <div className="flex flex-col gap-3">
      {diff.truncated && (
        <div className="rounded border border-amber-500/40 bg-amber-950/30 px-2.5 py-1 text-[11px] text-amber-200">
          Diff output truncated cleanly for preview.
        </div>
      )}
      {diff.hunks.map((hunk, hunkIdx) => (
        <div
          key={`${hunk.header}-${hunkIdx}`}
          className="overflow-hidden rounded-lg border border-zinc-800"
        >
          <div className="bg-zinc-900 px-2.5 py-1 text-[11px] text-sky-300">{hunk.header}</div>

          {layoutMode === "unified" ? (
            <div className="divide-y divide-zinc-900/60 overflow-x-auto">
              {hunk.lines.map((line, lineIdx) => {
                const prefix =
                  line.type === "add"
                    ? "+"
                    : line.type === "del"
                      ? "-"
                      : line.type === "meta"
                        ? "\\"
                        : " ";
                return (
                  <div
                    key={lineIdx}
                    className={`grid min-w-max grid-cols-[2.25rem_1rem_1fr] items-baseline px-1.5 py-0.5 sm:grid-cols-[2.75rem_2.75rem_1rem_1fr] ${lineToneClass(line)}`}
                  >
                    <span className="hidden select-none pr-1.5 text-right text-[11px] text-zinc-400 tabular-nums sm:block">
                      {line.oldLineNumber ?? ""}
                    </span>
                    <span className="select-none pr-1.5 text-right text-[11px] text-zinc-400 tabular-nums">
                      {line.newLineNumber ?? line.oldLineNumber ?? ""}
                    </span>
                    <span className="select-none">{prefix}</span>
                    <span className="whitespace-pre pr-3">{line.content}</span>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="divide-y divide-zinc-900/60 overflow-x-auto" data-testid="split-diff-view">
              {buildSplitRows(hunk).map((row, rowIdx) => (
                <div
                  key={rowIdx}
                  className="grid min-w-[600px] grid-cols-2 divide-x divide-zinc-800"
                >
                  <div className={`grid grid-cols-[2.5rem_1fr] px-1.5 py-0.5 ${lineToneClass(row.left)}`}>
                    <span className="select-none pr-1.5 text-right text-[11px] text-zinc-400 tabular-nums">
                      {row.left?.oldLineNumber ?? ""}
                    </span>
                    <span className="whitespace-pre pr-2">{row.left?.content ?? ""}</span>
                  </div>
                  <div className={`grid grid-cols-[2.5rem_1fr] px-1.5 py-0.5 ${lineToneClass(row.right)}`}>
                    <span className="select-none pr-1.5 text-right text-[11px] text-zinc-400 tabular-nums">
                      {row.right?.newLineNumber ?? ""}
                    </span>
                    <span className="whitespace-pre pr-2">{row.right?.content ?? ""}</span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}
