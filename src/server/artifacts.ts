import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ArtifactKind, SessionMode } from "../shared/chat.js";
import { resolveSafeRepoFilePath } from "./gitInspector.js";

const MAX_CAPTURED_FILE_BYTES = 256 * 1024;
const MIN_PLAN_CAPTURE_CHARS = 80;

export interface ExtractedArtifactCandidate {
  kind: ArtifactKind;
  title: string;
  filePath: string | null;
  content: string;
  sourceHash: string;
}

export interface ExtractTurnArtifactsInput {
  sessionMode: SessionMode;
  repoName: string | null;
  repoPath: string | null;
  fullText: string;
  writtenPaths: readonly string[];
}

function sha256Short(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex").slice(0, 24);
}

function extractFirstHeading(markdown: string): string | null {
  const match = /^\s{0,3}#{1,3}\s+([^\r\n#]+)$/m.exec(markdown);
  const title = match?.[1]?.trim();
  return title && title.length > 0 ? title.slice(0, 140) : null;
}

function humanizeFilename(relPath: string): string {
  const base = path.posix.basename(relPath, path.posix.extname(relPath));
  const cleaned = base.replace(/[_-]+/g, " ").trim();
  if (!cleaned) {
    return path.posix.basename(relPath);
  }
  return cleaned.replace(/\b[a-z]/g, (ch) => ch.toUpperCase());
}

function findHeadingBeforeOffset(markdown: string, offset: number): string | null {
  const before = markdown.slice(0, Math.max(0, offset));
  const lines = before.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i] ?? "";
    const match = /^\s{0,3}#{1,4}\s+([^\r\n#]+)$/.exec(line);
    if (match?.[1]) {
      return match[1].trim().slice(0, 140);
    }
    if (line.trim().length > 0) {
      break;
    }
  }
  return null;
}

function normalizeCandidateRepoPath(rawPath: string, repoName: string | null, repoPath: string): string {
  const trimmed = rawPath.trim().replaceAll("\\", "/");
  if (repoName) {
    const containerPrefix = `/workspace/repos/${repoName}/`;
    if (trimmed.startsWith(containerPrefix)) {
      return trimmed.slice(containerPrefix.length);
    }
  }
  const normalizedRoot = path.resolve(repoPath).replaceAll("\\", "/");
  if (trimmed.startsWith(`${normalizedRoot}/`)) {
    return trimmed.slice(normalizedRoot.length + 1);
  }
  return trimmed;
}

/**
 * Collects candidate Markdown file paths referenced as writes or edits from tool text.
 */
export function extractMarkdownPathsFromToolText(text: string): string[] {
  const found: string[] = [];
  const regex = /([^\s"'`()[\]<>]+\.(?:md|mdx))/gi;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    if (match[1]) {
      found.push(match[1]);
    }
  }
  return found;
}

/**
 * Automatically extracts artifacts produced during a completed turn:
 * 1) created/edited `.md` files in the active repo,
 * 2) fenced `mermaid` diagrams in the assistant reply,
 * 3) plan-mode structured responses.
 */
export function extractTurnArtifacts(
  input: ExtractTurnArtifactsInput
): ExtractedArtifactCandidate[] {
  const artifacts: ExtractedArtifactCandidate[] = [];
  const seenHashes = new Set<string>();
  const capturedFileContents = new Set<string>();

  if (input.repoPath && input.writtenPaths.length > 0) {
    const seenFiles = new Set<string>();
    for (const rawCandidate of input.writtenPaths) {
      const candidate = normalizeCandidateRepoPath(rawCandidate, input.repoName, input.repoPath);
      if (!/\.(md|mdx)$/i.test(candidate)) {
        continue;
      }
      try {
        const resolved = resolveSafeRepoFilePath(input.repoPath, candidate);
        if (seenFiles.has(resolved.relPath)) {
          continue;
        }
        seenFiles.add(resolved.relPath);
        if (!fs.existsSync(resolved.hostPath)) {
          continue;
        }
        const stat = fs.statSync(resolved.hostPath);
        if (!stat.isFile() || stat.size === 0) {
          continue;
        }
        const fd = fs.openSync(resolved.hostPath, "r");
        let content = "";
        try {
          const readLen = Math.min(stat.size, MAX_CAPTURED_FILE_BYTES);
          const buf = Buffer.alloc(readLen);
          fs.readSync(fd, buf, 0, readLen, 0);
          content = buf.toString("utf8");
        } finally {
          fs.closeSync(fd);
        }
        if (content.trim().length === 0) {
          continue;
        }
        const sourceHash = sha256Short(`file:${resolved.relPath}:${content}`);
        if (seenHashes.has(sourceHash)) {
          continue;
        }
        seenHashes.add(sourceHash);
        capturedFileContents.add(content.trim());
        artifacts.push({
          kind: "file",
          title: extractFirstHeading(content) ?? humanizeFilename(resolved.relPath),
          filePath: resolved.relPath,
          content,
          sourceHash
        });
      } catch {
        // Ignore paths outside repo root or transient unreadable files.
      }
    }
  }

  const mermaidRegex = /```mermaid[ \t]*\r?\n([\s\S]*?)```/gi;
  let diagramIndex = 0;
  let mermaidMatch: RegExpExecArray | null;
  while ((mermaidMatch = mermaidRegex.exec(input.fullText)) !== null) {
    const body = mermaidMatch[1]?.trim() ?? "";
    if (!body) {
      continue;
    }
    diagramIndex += 1;
    const sourceHash = sha256Short(`mermaid:${body}`);
    if (seenHashes.has(sourceHash)) {
      continue;
    }
    seenHashes.add(sourceHash);
    const heading = findHeadingBeforeOffset(input.fullText, mermaidMatch.index);
    const title =
      heading ?? (diagramIndex === 1 ? "Architecture Diagram" : `Diagram ${diagramIndex}`);
    artifacts.push({
      kind: "mermaid",
      title,
      filePath: null,
      content: `\`\`\`mermaid\n${body}\n\`\`\``,
      sourceHash
    });
  }

  const trimmedReply = input.fullText.trim();
  if (
    input.sessionMode === "plan" &&
    trimmedReply.length >= MIN_PLAN_CAPTURE_CHARS &&
    !capturedFileContents.has(trimmedReply)
  ) {
    const sourceHash = sha256Short(`plan:${trimmedReply}`);
    if (!seenHashes.has(sourceHash)) {
      seenHashes.add(sourceHash);
      artifacts.push({
        kind: "plan",
        title: extractFirstHeading(trimmedReply) ?? "Implementation Plan",
        filePath: null,
        content: trimmedReply,
        sourceHash
      });
    }
  }

  return artifacts;
}
