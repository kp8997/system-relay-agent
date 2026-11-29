import fs from "node:fs";
import path from "node:path";
import type {
  AttachedResource,
  ListResourcesResponse,
  ResourceEntry,
  ResourceZone
} from "../shared/chat.js";

export interface WorkspaceRoots {
  reposRoot: string;
  contextRoot: string;
  uploadedDocsRoot: string;
}

export interface ResolvedAttachedResource {
  resource: AttachedResource;
  hostPath: string;
  containerPath: string;
  containerDir: string;
}

export const RESOURCE_ZONES: readonly ResourceZone[] = [
  "repos",
  "context",
  "uploaded_documents"
];

export class ResourcePathError extends Error {
  readonly notFound: boolean;

  constructor(message: string, options: { notFound?: boolean } = {}) {
    super(message);
    this.name = "ResourcePathError";
    this.notFound = options.notFound ?? false;
  }
}

export function isValidResourceZone(value: unknown): value is ResourceZone {
  return typeof value === "string" && RESOURCE_ZONES.includes(value as ResourceZone);
}

export function getZoneHostRoot(roots: WorkspaceRoots, zone: ResourceZone): string {
  const mapping: Record<ResourceZone, string> = {
    repos: roots.reposRoot,
    context: roots.contextRoot,
    uploaded_documents: roots.uploadedDocsRoot
  };
  return mapping[zone];
}

function hasHiddenSegment(segments: readonly string[]): boolean {
  return segments.some((segment) => segment.startsWith("."));
}

/**
 * Validates and normalizes a workspace-zone-relative resource path.
 * Returns "" for zone root, otherwise normalized posix-separated segments.
 */
export function normalizeRelativeResourcePath(rawPath: string | undefined): string {
  if (rawPath === undefined || rawPath === "") {
    return "";
  }
  if (typeof rawPath !== "string") {
    throw new ResourcePathError("Resource path must be a string");
  }
  if (rawPath.includes("\0") || rawPath.includes("\n") || rawPath.includes("\r")) {
    throw new ResourcePathError("Resource path contains illegal control characters");
  }
  if (rawPath.includes("\\")) {
    throw new ResourcePathError("Resource path must use forward slashes");
  }
  if (rawPath.startsWith("/")) {
    throw new ResourcePathError("Resource path must be relative to the workspace zone");
  }

  const withoutTrailingSlash =
    rawPath.length > 1 && rawPath.endsWith("/") ? rawPath.slice(0, -1) : rawPath;
  const segments = withoutTrailingSlash.split("/");

  for (const segment of segments) {
    if (!segment || segment.trim() !== segment || segment === "." || segment === "..") {
      throw new ResourcePathError(`Invalid resource path segment in "${rawPath}"`);
    }
    if (segment.startsWith(".")) {
      throw new ResourcePathError(`Hidden files and directories cannot be accessed: "${rawPath}"`);
    }
  }

  return segments.join("/");
}

function resolveZoneRootRealPath(roots: WorkspaceRoots, zone: ResourceZone): string {
  const configuredRoot = getZoneHostRoot(roots, zone);
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(configuredRoot);
  } catch {
    throw new ResourcePathError(`Workspace zone "${zone}" is unavailable`, { notFound: true });
  }
  if (!fs.statSync(realRoot).isDirectory()) {
    throw new ResourcePathError(`Workspace zone "${zone}" is not a directory`);
  }
  return realRoot;
}

function assertWithinRoot(rootReal: string, targetReal: string, label: string): string {
  const relative = path.relative(rootReal, targetReal);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new ResourcePathError(`Resource path escapes workspace boundary: "${label}"`);
  }
  if (relative.length > 0 && hasHiddenSegment(relative.split(path.sep))) {
    throw new ResourcePathError(`Hidden resource targets are not allowed: "${label}"`);
  }
  return relative;
}

export function buildContainerResourcePath(zone: ResourceZone, normalizedPath: string): string {
  return normalizedPath ? `/workspace/${zone}/${normalizedPath}` : `/workspace/${zone}`;
}

/**
 * Backward compatibility for the originals/ → tasks/ rename: an `originals/...` path that no longer
 * exists resolves to the same relative path under tasks/, then notes/ (where the migration moved it).
 */
export function resolveLegacyOriginalsPath(
  zoneRootReal: string,
  zone: ResourceZone,
  normalizedPath: string
): string {
  if (zone !== "uploaded_documents") {
    return normalizedPath;
  }
  if (normalizedPath !== "originals" && !normalizedPath.startsWith("originals/")) {
    return normalizedPath;
  }
  if (fs.existsSync(path.join(zoneRootReal, normalizedPath))) {
    return normalizedPath;
  }
  const rest = normalizedPath.slice("originals".length);
  for (const zoneDir of ["tasks", "notes"]) {
    const candidate = `${zoneDir}${rest}`;
    if (fs.existsSync(path.join(zoneRootReal, candidate))) {
      return candidate;
    }
  }
  return normalizedPath;
}

export function resolveAttachedResource(
  roots: WorkspaceRoots,
  resource: AttachedResource
): ResolvedAttachedResource {
  if (!resource || typeof resource !== "object" || !isValidResourceZone(resource.zone)) {
    throw new ResourcePathError("Invalid resource zone");
  }

  let normalizedPath = normalizeRelativeResourcePath(resource.path);
  if (resource.zone === "repos" && !normalizedPath) {
    throw new ResourcePathError("Repository attachments must specify a repository or subpath");
  }

  const rootReal = resolveZoneRootRealPath(roots, resource.zone);
  normalizedPath = resolveLegacyOriginalsPath(rootReal, resource.zone, normalizedPath);
  const candidateHost = normalizedPath ? path.join(rootReal, normalizedPath) : rootReal;

  let targetReal: string;
  try {
    targetReal = fs.realpathSync(candidateHost);
  } catch {
    throw new ResourcePathError(
      `Attached resource not found: "${resource.zone}/${normalizedPath}"`,
      { notFound: true }
    );
  }

  assertWithinRoot(rootReal, targetReal, `${resource.zone}/${normalizedPath}`);

  const stat = fs.statSync(targetReal);
  if (!stat.isDirectory() && !stat.isFile()) {
    throw new ResourcePathError(`Unsupported resource type: "${resource.zone}/${normalizedPath}"`);
  }

  const kind: "directory" | "file" = stat.isDirectory() ? "directory" : "file";
  const containerPath = buildContainerResourcePath(resource.zone, normalizedPath);
  const containerDir = kind === "directory" ? containerPath : path.posix.dirname(containerPath);

  return {
    resource: {
      zone: resource.zone,
      path: normalizedPath,
      kind
    },
    hostPath: targetReal,
    containerPath,
    containerDir
  };
}

export function validateAttachedResources(
  roots: WorkspaceRoots,
  resources: readonly AttachedResource[] | undefined
): ResolvedAttachedResource[] {
  if (!resources || resources.length === 0) {
    return [];
  }

  const seen = new Set<string>();
  const resolvedList: ResolvedAttachedResource[] = [];

  for (const item of resources) {
    const resolved = resolveAttachedResource(roots, item);
    const key = `${resolved.resource.zone}:${resolved.resource.path}`;
    if (!seen.has(key)) {
      seen.add(key);
      resolvedList.push(resolved);
    }
  }

  return resolvedList;
}

export function listWorkspaceResources(
  roots: WorkspaceRoots,
  rawZone: unknown,
  rawSubpath?: string
): ListResourcesResponse {
  if (!isValidResourceZone(rawZone)) {
    throw new ResourcePathError("Invalid resource zone");
  }
  const zone: ResourceZone = rawZone;
  const currentPath = normalizeRelativeResourcePath(rawSubpath);
  const configuredRoot = getZoneHostRoot(roots, zone);

  if (!fs.existsSync(configuredRoot) && currentPath === "") {
    return { zone, currentPath: "", entries: [] };
  }

  const rootReal = resolveZoneRootRealPath(roots, zone);
  const candidateDir = currentPath ? path.join(rootReal, currentPath) : rootReal;

  let dirReal: string;
  try {
    dirReal = fs.realpathSync(candidateDir);
  } catch {
    throw new ResourcePathError(`Resource directory not found: "${zone}/${currentPath}"`, {
      notFound: true
    });
  }

  assertWithinRoot(rootReal, dirReal, `${zone}/${currentPath}`);
  if (!fs.statSync(dirReal).isDirectory()) {
    throw new ResourcePathError(`Resource path is not a directory: "${zone}/${currentPath}"`);
  }

  const dirEntries = fs.readdirSync(dirReal, { withFileTypes: true });
  const entries: ResourceEntry[] = [];

  for (const entry of dirEntries) {
    if (entry.name.startsWith(".")) {
      continue;
    }

    const entryHost = path.join(dirReal, entry.name);
    let entryReal: string;
    let stat: fs.Stats;
    try {
      entryReal = fs.realpathSync(entryHost);
      assertWithinRoot(rootReal, entryReal, entry.name);
      stat = fs.statSync(entryReal);
    } catch {
      continue;
    }

    if (!stat.isDirectory() && !stat.isFile()) {
      continue;
    }

    const kind: "directory" | "file" = stat.isDirectory() ? "directory" : "file";
    const entryRelPath = currentPath ? `${currentPath}/${entry.name}` : entry.name;
    entries.push({
      zone,
      name: entry.name,
      path: entryRelPath,
      kind
    });
  }

  entries.sort((a, b) => {
    if (a.kind !== b.kind) {
      return a.kind === "directory" ? -1 : 1;
    }
    return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
  });

  return {
    zone,
    currentPath,
    entries
  };
}
