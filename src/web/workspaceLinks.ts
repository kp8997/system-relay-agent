import type { ResourceZone } from "../shared/chat.js";

export interface ExplorerFileTarget {
  zone: ResourceZone;
  repoName?: string;
  path: string;
  lineStart?: number;
  lineEnd?: number;
  mode?: "code" | "diff";
}

const KNOWN_EXTENSIONS = new Set([
  "ts",
  "tsx",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "json",
  "jsonc",
  "md",
  "mdx",
  "py",
  "css",
  "scss",
  "html",
  "htm",
  "yml",
  "yaml",
  "sh",
  "bash",
  "zsh",
  "sql",
  "toml",
  "txt",
  "go",
  "rs",
  "java",
  "rb",
  "env",
  "lock"
]);

const KNOWN_ROOT_FILENAMES = new Set([
  "package.json",
  "tsconfig.json",
  "README.md",
  "AGENTS.md",
  "GLOSSARY.md",
  "Dockerfile",
  "Makefile"
]);

function parseLineAnchor(fragment: string): { lineStart?: number; lineEnd?: number } {
  const match = /^L(\d+)(?:-L?(\d+))?$/i.exec(fragment.trim());
  if (!match?.[1]) {
    return {};
  }
  const start = Number.parseInt(match[1], 10);
  if (!Number.isFinite(start) || start < 1) {
    return {};
  }
  const end = match[2] ? Number.parseInt(match[2], 10) : undefined;
  return {
    lineStart: start,
    ...(end && Number.isFinite(end) && end >= start ? { lineEnd: end } : {})
  };
}

function hasUnsafePathTraversal(relPath: string): boolean {
  const normalized = relPath.replaceAll("\\", "/");
  if (normalized.includes("\0")) {
    return true;
  }
  return normalized.split("/").some((segment) => segment === ".." || segment === ".");
}

function parseZonePath(rawCleanPath: string, activeRepoName: string | null): ExplorerFileTarget | null {
  const normalized = rawCleanPath.replaceAll("\\", "/").replace(/\/+$/g, "");
  if (!normalized || hasUnsafePathTraversal(normalized)) {
    return null;
  }

  if (normalized.startsWith("/workspace/repos/")) {
    const rest = normalized.slice("/workspace/repos/".length);
    const slashIdx = rest.indexOf("/");
    if (slashIdx === -1) {
      return null;
    }
    const repoName = rest.slice(0, slashIdx);
    const filePath = rest.slice(slashIdx + 1);
    if (!repoName || !filePath) {
      return null;
    }
    return { zone: "repos", repoName, path: filePath };
  }

  if (normalized.startsWith("/workspace/context/")) {
    const filePath = normalized.slice("/workspace/context/".length);
    return filePath ? { zone: "context", path: filePath } : null;
  }

  if (normalized.startsWith("/workspace/uploaded_documents/")) {
    const filePath = normalized.slice("/workspace/uploaded_documents/".length);
    return filePath ? { zone: "uploaded_documents", path: filePath } : null;
  }

  // Host file:///Users/.../<activeRepoName>/<relPath> fallback
  if (normalized.startsWith("/") && activeRepoName) {
    const marker = `/${activeRepoName}/`;
    const idx = normalized.lastIndexOf(marker);
    if (idx !== -1) {
      const filePath = normalized.slice(idx + marker.length);
      if (filePath) {
        return { zone: "repos", repoName: activeRepoName, path: filePath };
      }
    }
    return null;
  }

  // Host path pointing to .../context/... or .../uploaded_documents/...
  if (normalized.startsWith("/")) {
    for (const marker of ["/context/", "/uploaded_documents/"] as const) {
      const idx = normalized.lastIndexOf(marker);
      if (idx !== -1) {
        const filePath = normalized.slice(idx + marker.length);
        if (filePath) {
          return {
            zone: marker === "/context/" ? "context" : "uploaded_documents",
            path: filePath
          };
        }
      }
    }
    return null;
  }

  // Relative workspace file path
  const cleanRel = normalized.replace(/^\.\//, "");
  if (!cleanRel || cleanRel.startsWith("/")) {
    return null;
  }
  return activeRepoName
    ? { zone: "repos", repoName: activeRepoName, path: cleanRel }
    : { zone: "context", path: cleanRel };
}

/**
 * Parses Markdown `<a href>` values targeting workspace repos, attached zones, or relative files.
 */
export function parseWorkspaceFileHref(
  rawHref: string,
  activeRepoName: string | null
): ExplorerFileTarget | null {
  const trimmed = rawHref.trim();
  if (!trimmed || trimmed.startsWith("#")) {
    return null;
  }
  if (/^(https?:|mailto:|tel:|javascript:|data:)/i.test(trimmed)) {
    return null;
  }

  const hashIdx = trimmed.indexOf("#");
  const withoutHash = hashIdx === -1 ? trimmed : trimmed.slice(0, hashIdx);
  const fragment = hashIdx === -1 ? "" : trimmed.slice(hashIdx + 1);
  const lineRange = fragment ? parseLineAnchor(fragment) : {};

  let rawPath = withoutHash;
  if (/^file:\/\//i.test(withoutHash)) {
    try {
      const url = new URL(withoutHash);
      rawPath = decodeURIComponent(url.pathname);
    } catch {
      return null;
    }
  } else if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(withoutHash)) {
    return null;
  }

  const target = parseZonePath(rawPath, activeRepoName);
  if (!target) {
    return null;
  }
  return {
    ...target,
    ...lineRange
  };
}

/**
 * Recognizes inline backticked file paths with known extensions (`src/web/App.tsx:42`,
 * `src/web/chatClient.ts:50-72`, `package.json`), excluding URLs, ports, and timestamps.
 */
export function parseInlineFileToken(
  rawToken: string,
  activeRepoName: string | null
): ExplorerFileTarget | null {
  const trimmed = rawToken.trim();
  if (
    !trimmed ||
    trimmed.length > 260 ||
    /\s/.test(trimmed) ||
    trimmed.includes("://") ||
    trimmed.startsWith("#")
  ) {
    return null;
  }

  let filePart = trimmed;
  let lineStart: number | undefined;
  let lineEnd: number | undefined;

  const lineMatch = /^(.+?):(\d+)(?:-(\d+))?$/.exec(trimmed);
  if (lineMatch?.[1] && lineMatch[2]) {
    const start = Number.parseInt(lineMatch[2], 10);
    const end = lineMatch[3] ? Number.parseInt(lineMatch[3], 10) : undefined;
    // Reject HH:MM:SS timestamps cleanly
    if (lineMatch[1].includes(":")) {
      return null;
    }
    if (!Number.isFinite(start) || start < 1) {
      return null;
    }
    filePart = lineMatch[1];
    lineStart = start;
    lineEnd = end && Number.isFinite(end) && end >= start ? end : undefined;
  }

  if (hasUnsafePathTraversal(filePart)) {
    return null;
  }

  const cleanRel = filePart.replaceAll("\\", "/").replace(/^\.\//, "");
  const base = cleanRel.split("/").pop() ?? "";
  const dotIdx = base.lastIndexOf(".");
  const ext = dotIdx > 0 ? base.slice(dotIdx + 1).toLowerCase() : "";

  const isKnownRoot = !cleanRel.includes("/") && KNOWN_ROOT_FILENAMES.has(base);
  const isPathWithExt = cleanRel.includes("/") && KNOWN_EXTENSIONS.has(ext);
  const isWorkspaceUriPath =
    cleanRel.startsWith("/workspace/repos/") ||
    cleanRel.startsWith("/workspace/context/") ||
    cleanRel.startsWith("/workspace/uploaded_documents/");

  if (!isKnownRoot && !isPathWithExt && !isWorkspaceUriPath) {
    return null;
  }

  const target = parseZonePath(cleanRel, activeRepoName);
  if (!target) {
    return null;
  }

  return {
    ...target,
    ...(lineStart !== undefined ? { lineStart } : {}),
    ...(lineEnd !== undefined ? { lineEnd } : {})
  };
}

/**
 * Chat links often use repo-relative paths (`app/models/foo.rb`) that belong to an attached
 * read-only directory rather than the active repo. Returns candidate fetches to try, in order.
 */
export function attachedResourceFallbacks(
  resources: readonly { zone: ResourceZone; path: string; kind?: string }[],
  relPath: string
): { zone: ResourceZone; path: string }[] {
  const rel = relPath.replace(/^\/+/, "");
  if (!rel) {
    return [];
  }
  const out: { zone: ResourceZone; path: string }[] = [];
  for (const res of resources) {
    if (res.zone === "repos" || res.kind === "file") {
      continue;
    }
    const base = res.path.replace(/\/+$/g, "");
    const path = base ? `${base}/${rel}` : rel;
    if (!out.some((c) => c.zone === res.zone && c.path === path)) {
      out.push({ zone: res.zone, path });
    }
  }
  return out;
}
