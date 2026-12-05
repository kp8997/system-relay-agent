// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExplorerPanel } from "../ExplorerPanel.js";
import { MarkdownContent } from "../MarkdownContent.js";
import { parseInlineFileToken, parseWorkspaceFileHref } from "../workspaceLinks.js";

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

describe("workspaceLinks parser and Markdown link clicks (#40)", () => {
  afterEach(() => {
    cleanup();
  });

  it("parses workspace file:// URIs, relative paths, and inline code file tokens while rejecting non-files", () => {
    expect(
      parseWorkspaceFileHref(
        "file:///workspace/repos/demo-repo/src/web/App.tsx#L12-L24",
        "demo-repo"
      )
    ).toEqual({
      zone: "repos",
      repoName: "demo-repo",
      path: "src/web/App.tsx",
      lineStart: 12,
      lineEnd: 24
    });

    expect(
      parseWorkspaceFileHref("file:///workspace/context/notes/spec.md#L5", null)
    ).toEqual({
      zone: "context",
      path: "notes/spec.md",
      lineStart: 5
    });

    expect(parseWorkspaceFileHref("https://example.com/docs", "demo-repo")).toBeNull();
    expect(parseWorkspaceFileHref("../secret.env", "demo-repo")).toBeNull();

    expect(parseInlineFileToken("src/web/chatClient.ts:50-72", "demo-repo")).toEqual({
      zone: "repos",
      repoName: "demo-repo",
      path: "src/web/chatClient.ts",
      lineStart: 50,
      lineEnd: 72
    });

    expect(parseInlineFileToken("localhost:8080", "demo-repo")).toBeNull();
    expect(parseInlineFileToken("12:30:00", "demo-repo")).toBeNull();
    expect(parseInlineFileToken("https://example.com/a.ts", "demo-repo")).toBeNull();
  });

  it("opens Explorer navigation callback when clicking workspace links and inline file tokens", () => {
    const onOpenExplorerFile = vi.fn();

    render(
      <MarkdownContent
        content={
          "Inspect [App.tsx](file:///workspace/repos/demo-repo/src/web/App.tsx#L10-L15) and `src/server/app.ts:42`."
        }
        activeRepoName="demo-repo"
        onOpenExplorerFile={onOpenExplorerFile}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: "App.tsx" }));
    expect(onOpenExplorerFile).toHaveBeenCalledWith({
      zone: "repos",
      repoName: "demo-repo",
      path: "src/web/App.tsx",
      lineStart: 10,
      lineEnd: 15
    });

    fireEvent.click(screen.getByRole("button", { name: "src/server/app.ts:42" }));
    expect(onOpenExplorerFile).toHaveBeenCalledWith({
      zone: "repos",
      repoName: "demo-repo",
      path: "src/server/app.ts",
      lineStart: 42
    });
  });
});

describe("ExplorerPanel explicit Edit toggle & Save flow (#40)", () => {
  let putCalls: Array<{ path: string; content: string }>;

  beforeEach(() => {
    putCalls = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        const parsed = new URL(url, "http://127.0.0.1");

        if (parsed.pathname === "/api/repos/demo-repo/tree") {
          return new Response(
            JSON.stringify({
              repoName: "demo-repo",
              path: "",
              entries: [{ name: "app.ts", path: "app.ts", kind: "file", sizeBytes: 22 }],
              truncated: false
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }

        if (parsed.pathname === "/api/repos/demo-repo/file" && init?.method === "PUT") {
          const body = JSON.parse(String(init.body ?? "{}")) as {
            path: string;
            content: string;
          };
          putCalls.push(body);
          return new Response(
            JSON.stringify({
              repoName: "demo-repo",
              path: body.path,
              sizeBytes: body.content.length
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }

        if (parsed.pathname === "/api/repos/demo-repo/file") {
          return new Response(
            JSON.stringify({
              zone: "repos",
              repoName: "demo-repo",
              path: "app.ts",
              content: "export const ok = true;\n",
              language: "typescript",
              sizeBytes: 24,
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
              content: "# Context Brief\n",
              language: "markdown",
              sizeBytes: 16,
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

  it("opens primary repo files read-only by default, toggles Edit/Editing state, and disables Edit during active turns", async () => {
    const onFileSaved = vi.fn();
    const { rerender } = render(
      <ExplorerPanel
        open
        repoName="demo-repo"
        attachedResources={[]}
        isTurnActive={false}
        onClose={() => {}}
        onFileSaved={onFileSaved}
      />
    );

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /app\.ts/ })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: /app\.ts/ }));

    await waitFor(() => {
      expect(screen.getByText("Read-only")).toBeTruthy();
      expect(screen.getByRole("button", { name: "Edit" })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    await waitFor(() => {
      expect(screen.getByText("Editing")).toBeTruthy();
      expect(screen.getByTestId("codemirror-viewer").getAttribute("data-editable")).toBe("true");
    });

    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    await waitFor(() => {
      expect(screen.getByText("Read-only")).toBeTruthy();
    });

    rerender(
      <ExplorerPanel
        open
        repoName="demo-repo"
        attachedResources={[]}
        isTurnActive
        onClose={() => {}}
        onFileSaved={onFileSaved}
      />
    );

    const disabledEditBtn = screen.getByRole("button", { name: "Edit" }) as HTMLButtonElement;
    expect(disabledEditBtn.disabled).toBe(true);
    expect(putCalls).toHaveLength(0);
  });

  it("hides Edit toggle completely for context-only sessions", async () => {
    render(
      <ExplorerPanel
        open
        repoName={null}
        attachedResources={[{ zone: "context", path: "notes", kind: "directory" }]}
        isTurnActive={false}
        onClose={() => {}}
      />
    );

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /brief\.md/ })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: /brief\.md/ }));
    await waitFor(() => {
      expect(screen.getByText("Read-only")).toBeTruthy();
    });

    expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
  });
});

import { attachedResourceFallbacks as __fallbacks } from "../workspaceLinks.js";
import { describe as __d, expect as __e, it as __i } from "vitest";

__d("attachedResourceFallbacks", () => {
  __i("maps a relative path into attached context directories only", () => {
    __e(
      __fallbacks(
        [
          { zone: "context", path: "employment hero/employment-hero", kind: "directory" },
          { zone: "repos", path: "x" },
          { zone: "context", path: "one.md", kind: "file" }
        ],
        "app/models/concerns/approvable.rb"
      )
    ).toEqual([
      { zone: "context", path: "employment hero/employment-hero/app/models/concerns/approvable.rb" }
    ]);
  });
});
