// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExplorerPanel } from "../ExplorerPanel.js";

if (typeof Range !== "undefined" && !Range.prototype.getClientRects) {
  Range.prototype.getClientRects = () =>
    ({
      length: 0,
      item: () => null,
      [Symbol.iterator]: function* () {}
    }) as DOMRectList;
}
if (typeof Range !== "undefined" && !Range.prototype.getBoundingClientRect) {
  Range.prototype.getBoundingClientRect = () =>
    ({
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: 0,
      bottom: 0,
      width: 0,
      height: 0,
      toJSON: () => ({})
    }) as DOMRect;
}

describe("ExplorerPanel (#38)", () => {
  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        const parsed = new URL(url, "http://127.0.0.1");

        if (parsed.pathname === "/api/repos/demo-repo/tree") {
          const dir = parsed.searchParams.get("path") ?? "";
          if (dir === "src") {
            return new Response(
              JSON.stringify({
                repoName: "demo-repo",
                path: "src",
                entries: [{ name: "index.ts", path: "src/index.ts", kind: "file", sizeBytes: 24 }],
                truncated: false
              }),
              { status: 200, headers: { "Content-Type": "application/json" } }
            );
          }
          return new Response(
            JSON.stringify({
              repoName: "demo-repo",
              path: "",
              entries: [
                { name: "src", path: "src", kind: "directory" },
                { name: "README.md", path: "README.md", kind: "file", sizeBytes: 18 }
              ],
              truncated: false
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }

        if (parsed.pathname === "/api/repos/demo-repo/file") {
          const filePath = parsed.searchParams.get("path") ?? "";
          if (filePath === "README.md") {
            return new Response(
              JSON.stringify({
                zone: "repos",
                repoName: "demo-repo",
                path: "README.md",
                content: "# Hello Explorer\n\nRead-only markdown.",
                language: "markdown",
                sizeBytes: 36,
                truncated: false,
                isBinary: false
              }),
              { status: 200, headers: { "Content-Type": "application/json" } }
            );
          }
          return new Response(
            JSON.stringify({
              zone: "repos",
              repoName: "demo-repo",
              path: "src/index.ts",
              content: "export const value = 42;\n",
              language: "typescript",
              sizeBytes: 25,
              truncated: false,
              isBinary: false
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }

        if (parsed.pathname === "/api/resources") {
          return new Response(
            JSON.stringify({
              zone: "context",
              currentPath: "notes",
              entries: [{ zone: "context", name: "brief.md", path: "notes/brief.md", kind: "file" }]
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }

        if (parsed.pathname === "/api/resources/file") {
          return new Response(
            JSON.stringify({
              zone: "context",
              path: "notes/brief.md",
              content: "# Context Brief\nRead-only file.",
              language: "markdown",
              sizeBytes: 32,
              truncated: false,
              isBinary: false
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }

        return new Response("Not Found", { status: 404 });
      })
    );
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("expands repo folders lazily, opens read-only tabs, and supports Markdown Preview toggle", async () => {
    render(
      <ExplorerPanel
        open
        repoName="demo-repo"
        attachedResources={[]}
        onClose={() => {}}
      />
    );

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /README\.md/ })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: /src/ }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /index\.ts/ })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: /README\.md/ }));
    await waitFor(() => {
      expect(screen.getByText("Read-only")).toBeTruthy();
      expect(screen.getByTestId("codemirror-viewer").getAttribute("data-editable")).toBe("false");
    });

    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    await waitFor(() => {
      expect(screen.getByText("Hello Explorer")).toBeTruthy();
    });
  });

  it("browses attached resources strictly read-only in context-only sessions", async () => {
    render(
      <ExplorerPanel
        open
        repoName={null}
        attachedResources={[{ zone: "context", path: "notes", kind: "directory" }]}
        onClose={() => {}}
      />
    );

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /brief\.md/ })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: /brief\.md/ }));
    await waitFor(() => {
      expect(screen.getByText("notes/brief.md")).toBeTruthy();
      expect(screen.getByTestId("codemirror-viewer").getAttribute("data-editable")).toBe("false");
    });
  });
});
