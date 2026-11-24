import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  listWorkspaceResources,
  normalizeRelativeResourcePath,
  resolveAttachedResource,
  ResourcePathError,
  validateAttachedResources,
  type WorkspaceRoots
} from "../resources.js";

const tempDirs: string[] = [];

function createRoots(): WorkspaceRoots {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "relay-resources-"));
  tempDirs.push(base);
  const reposRoot = path.join(base, "repos");
  const contextRoot = path.join(base, "context");
  const uploadedDocsRoot = path.join(base, "uploaded_documents");
  fs.mkdirSync(reposRoot, { recursive: true });
  fs.mkdirSync(contextRoot, { recursive: true });
  fs.mkdirSync(uploadedDocsRoot, { recursive: true });
  return { reposRoot, contextRoot, uploadedDocsRoot };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Workspace resource browser and attachment validator", () => {
  it("lists nested folders and files sorted directories-first while excluding dotfiles", () => {
    const roots = createRoots();
    fs.mkdirSync(path.join(roots.contextRoot, "legacy-app", "src", "payments"), { recursive: true });
    fs.mkdirSync(path.join(roots.contextRoot, ".hidden-dir"), { recursive: true });
    fs.writeFileSync(path.join(roots.contextRoot, ".env"), "SECRET=1");
    fs.writeFileSync(path.join(roots.contextRoot, "notes.md"), "top level");
    fs.writeFileSync(path.join(roots.contextRoot, "legacy-app", "src", "payments", "calc.ts"), "export {};");
    fs.writeFileSync(path.join(roots.contextRoot, "legacy-app", "src", ".secret.ts"), "bad");

    const top = listWorkspaceResources(roots, "context");
    expect(top.zone).toBe("context");
    expect(top.currentPath).toBe("");
    expect(top.entries).toEqual([
      { zone: "context", name: "legacy-app", path: "legacy-app", kind: "directory" },
      { zone: "context", name: "notes.md", path: "notes.md", kind: "file" }
    ]);

    const inner = listWorkspaceResources(roots, "context", "legacy-app/src/");
    expect(inner.currentPath).toBe("legacy-app/src");
    expect(inner.entries).toEqual([
      {
        zone: "context",
        name: "payments",
        path: "legacy-app/src/payments",
        kind: "directory"
      }
    ]);

    const deep = listWorkspaceResources(roots, "context", "legacy-app/src/payments");
    expect(deep.entries).toEqual([
      {
        zone: "context",
        name: "calc.ts",
        path: "legacy-app/src/payments/calc.ts",
        kind: "file"
      }
    ]);
  });

  it("handles missing zone root gracefully on empty path and rejects missing nested paths", () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "relay-missing-zone-"));
    tempDirs.push(base);
    const roots: WorkspaceRoots = {
      reposRoot: path.join(base, "repos"),
      contextRoot: path.join(base, "missing-context"),
      uploadedDocsRoot: path.join(base, "uploaded_documents")
    };

    expect(listWorkspaceResources(roots, "context")).toEqual({
      zone: "context",
      currentPath: "",
      entries: []
    });

    expect(() => listWorkspaceResources(roots, "context", "does-not-exist")).toThrow(
      ResourcePathError
    );
  });

  it("rejects traversal, hidden segments, invalid zones, and escaping symlinks", () => {
    const roots = createRoots();
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-outside-"));
    tempDirs.push(outsideDir);
    fs.writeFileSync(path.join(outsideDir, "secret.txt"), "top-secret");

    fs.mkdirSync(path.join(roots.contextRoot, "inner"), { recursive: true });
    fs.symlinkSync(outsideDir, path.join(roots.contextRoot, "escape-link"));
    fs.symlinkSync(
      path.join(outsideDir, "secret.txt"),
      path.join(roots.contextRoot, "inner", "file-escape.txt")
    );

    const listed = listWorkspaceResources(roots, "context");
    expect(listed.entries.map((e) => e.name)).toEqual(["inner"]);
    const innerListed = listWorkspaceResources(roots, "context", "inner");
    expect(innerListed.entries).toEqual([]);

    expect(() => listWorkspaceResources(roots, "etc")).toThrow(/Invalid resource zone/);
    expect(() => normalizeRelativeResourcePath("../outside")).toThrow(ResourcePathError);
    expect(() => normalizeRelativeResourcePath("/abs/path")).toThrow(ResourcePathError);
    expect(() => normalizeRelativeResourcePath("a\\b")).toThrow(ResourcePathError);
    expect(() => normalizeRelativeResourcePath("a/.git/config")).toThrow(ResourcePathError);
    expect(() => normalizeRelativeResourcePath("  ")).toThrow(ResourcePathError);

    expect(() =>
      resolveAttachedResource(roots, { zone: "context", path: "escape-link" })
    ).toThrow(/escapes/i);
    expect(() =>
      resolveAttachedResource(roots, { zone: "context", path: "inner/file-escape.txt" })
    ).toThrow(/escapes/i);
    expect(() =>
      resolveAttachedResource(roots, { zone: "repos", path: "" })
    ).toThrow(/Repository attachments must specify/);
  });

  it("resolves valid whole-zone context roots, files, and deduplicates attachments", () => {
    const roots = createRoots();
    const docDir = path.join(roots.uploadedDocsRoot, "specs");
    fs.mkdirSync(docDir, { recursive: true });
    fs.writeFileSync(path.join(docDir, "prd.md"), "# PRD");

    const wholeContext = resolveAttachedResource(roots, { zone: "context", path: "" });
    expect(wholeContext.containerPath).toBe("/workspace/context");
    expect(wholeContext.containerDir).toBe("/workspace/context");
    expect(wholeContext.resource.kind).toBe("directory");

    const validated = validateAttachedResources(roots, [
      { zone: "uploaded_documents", path: "specs/prd.md" },
      { zone: "uploaded_documents", path: "specs/prd.md" }
    ]);
    expect(validated).toHaveLength(1);
    expect(validated[0]?.containerPath).toBe("/workspace/uploaded_documents/specs/prd.md");
    expect(validated[0]?.containerDir).toBe("/workspace/uploaded_documents/specs");
    expect(validated[0]?.resource.kind).toBe("file");
  });
});
