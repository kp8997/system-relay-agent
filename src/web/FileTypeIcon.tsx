import { FileTextIcon } from "./icons.js";

interface FileTypeBadgeStyle {
  label: string;
  colorClass: string;
}

const EXACT_NAME_STYLES: Record<string, FileTypeBadgeStyle> = {
  gemfile: { label: "RB", colorClass: "text-rose-400" },
  rakefile: { label: "RB", colorClass: "text-rose-400" },
  "config.ru": { label: "RB", colorClass: "text-rose-400" },
  dockerfile: { label: "DK", colorClass: "text-cyan-400" },
  ".gitignore": { label: "GT", colorClass: "text-orange-400" }
};

const EXT_STYLES: Record<string, FileTypeBadgeStyle> = {
  ".rb": { label: "RB", colorClass: "text-rose-400" },
  ".rake": { label: "RB", colorClass: "text-rose-400" },
  ".gemspec": { label: "RB", colorClass: "text-rose-400" },
  ".ts": { label: "TS", colorClass: "text-sky-400" },
  ".mts": { label: "TS", colorClass: "text-sky-400" },
  ".cts": { label: "TS", colorClass: "text-sky-400" },
  ".tsx": { label: "TX", colorClass: "text-cyan-300" },
  ".js": { label: "JS", colorClass: "text-amber-300" },
  ".mjs": { label: "JS", colorClass: "text-amber-300" },
  ".cjs": { label: "JS", colorClass: "text-amber-300" },
  ".jsx": { label: "JX", colorClass: "text-amber-300" },
  ".json": { label: "{}", colorClass: "text-yellow-300" },
  ".jsonc": { label: "{}", colorClass: "text-yellow-300" },
  ".yml": { label: "YM", colorClass: "text-violet-300" },
  ".yaml": { label: "YM", colorClass: "text-violet-300" },
  ".md": { label: "MD", colorClass: "text-cyan-300" },
  ".mdx": { label: "MD", colorClass: "text-cyan-300" },
  ".sql": { label: "SQ", colorClass: "text-emerald-400" },
  ".py": { label: "PY", colorClass: "text-blue-400" },
  ".sh": { label: "SH", colorClass: "text-green-400" },
  ".bash": { label: "SH", colorClass: "text-green-400" },
  ".zsh": { label: "SH", colorClass: "text-green-400" },
  ".css": { label: "CS", colorClass: "text-pink-400" },
  ".scss": { label: "SC", colorClass: "text-pink-400" },
  ".html": { label: "HT", colorClass: "text-orange-400" },
  ".htm": { label: "HT", colorClass: "text-orange-400" },
  ".svg": { label: "SV", colorClass: "text-amber-300" },
  ".go": { label: "GO", colorClass: "text-cyan-400" },
  ".rs": { label: "RS", colorClass: "text-orange-300" },
  ".toml": { label: "TM", colorClass: "text-zinc-300" },
  ".diff": { label: "DF", colorClass: "text-emerald-300" },
  ".patch": { label: "DF", colorClass: "text-emerald-300" }
};

function resolveBadgeStyle(filename: string): FileTypeBadgeStyle | null {
  const lower = filename.trim().toLowerCase();
  if (EXACT_NAME_STYLES[lower]) {
    return EXACT_NAME_STYLES[lower]!;
  }
  const dotIdx = lower.lastIndexOf(".");
  if (dotIdx > 0) {
    const ext = lower.slice(dotIdx);
    if (EXT_STYLES[ext]) {
      return EXT_STYLES[ext]!;
    }
  }
  return null;
}

/**
 * Compact VS Code / Seti-inspired color-coded file icon badge for Explorer rows.
 */
export function FileTypeIcon({ filename }: { filename: string }) {
  const badge = resolveBadgeStyle(filename);
  if (!badge) {
    return <FileTextIcon className="h-3.5 w-3.5 shrink-0 text-zinc-400" />;
  }
  return (
    <span
      aria-hidden="true"
      className={`inline-flex h-4 w-4 shrink-0 items-center justify-center font-mono text-[9px] font-bold tracking-tighter ${badge.colorClass}`}
    >
      {badge.label}
    </span>
  );
}
