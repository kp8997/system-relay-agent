// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WorkspaceEditorView } from "../WorkspaceEditorView.js";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

beforeEach(() => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("/api/repos/alpha/file?path=src%2Fapp.ts")) {
      return new Response(
        JSON.stringify({
          zone: "repos",
          repoName: "alpha",
          path: "src/app.ts",
          language: "typescript",
          sizeBytes: 24,
          truncated: false,
          isBinary: false,
          readOnly: false,
          content: "export const x = 2;\n"
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    if (url.includes("/api/repos/alpha/git/diff?path=src%2Fapp.ts")) {
      return new Response(
        JSON.stringify({
          repoName: "alpha",
          path: "src/app.ts",
          kind: "modified",
          isBinary: false,
          truncated: false,
          unifiedDiff: "--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n-export const x = 1;\n+export const x = 2;",
          hunks: [
            {
              header: "@@ -1 +1 @@",
              oldStart: 1,
              oldLines: 1,
              newStart: 1,
              newLines: 1,
              lines: [
                { type: "del", oldLineNumber: 1, newLineNumber: null, content: "export const x = 1;" },
                { type: "add", oldLineNumber: null, newLineNumber: 1, content: "export const x = 2;" }
              ]
            }
          ]
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    return new Response("Not found", { status: 404 });
  });
});

describe("WorkspaceEditorView (#48)", () => {
  it("opens file in Diff mode, toggles to Code mode + Edit, and switches back to Chat", async () => {
    const onBackToChat = vi.fn();

    render(
      <WorkspaceEditorView
        repoName="alpha"
        target={{ zone: "repos", repoName: "alpha", path: "src/app.ts", mode: "diff", requestId: 1 }}
        terminalOpen={false}
        onToggleTerminal={vi.fn()}
        onBackToChat={onBackToChat}
      />
    );

    expect(await screen.findByText("export const x = 1;")).toBeTruthy();
    expect(screen.getByText("export const x = 2;")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Code" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Edit" })).toBeTruthy();
    });
    const viewer = await screen.findByTestId("codemirror-viewer");
    expect(viewer.getAttribute("data-language")).toBe("typescript");

    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    expect(screen.getByRole("button", { name: "Save" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Discard" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Back to chat" }));
    expect(onBackToChat).toHaveBeenCalledTimes(1);
  });

  it("loads CodeMirror language extensions for Ruby, YAML, and Dockerfile", async () => {
    const { loadLanguageExtension } = await import("../CodeMirrorViewer.js");
    const [rubyExt, yamlExt, dockerExt] = await Promise.all([
      loadLanguageExtension("ruby"),
      loadLanguageExtension("yaml"),
      loadLanguageExtension("dockerfile")
    ]);
    expect(Array.isArray(rubyExt) ? rubyExt.length : 1).toBeGreaterThan(0);
    expect(Array.isArray(yamlExt) ? yamlExt.length : 1).toBeGreaterThan(0);
    expect(Array.isArray(dockerExt) ? dockerExt.length : 1).toBeGreaterThan(0);
  });

  it("double-clicking a read-only editable file switches into Edit mode", async () => {
    render(
      <WorkspaceEditorView
        repoName="alpha"
        target={{
          zone: "repos",
          repoName: "alpha",
          path: "src/app.ts",
          mode: "code",
          requestId: 2
        }}
        terminalOpen={false}
        onToggleTerminal={vi.fn()}
        onBackToChat={vi.fn()}
      />
    );

    const viewer = await screen.findByTestId("codemirror-viewer");
    expect(viewer.getAttribute("data-editable")).toBe("false");
    expect(screen.getByRole("button", { name: "Edit" })).toBeTruthy();

    fireEvent.doubleClick(viewer);

    expect(await screen.findByRole("button", { name: "Save" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Discard" })).toBeTruthy();
    expect(viewer.getAttribute("data-editable")).toBe("true");
  });
});
