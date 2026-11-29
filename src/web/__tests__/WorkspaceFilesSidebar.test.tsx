// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AttachedResource,
  ExplorerTreeEntry,
  ResourceEntry,
  ResourceZone
} from "../../shared/chat.js";
import { WorkspaceFilesSidebar } from "../WorkspaceFilesSidebar.js";

const mockFetchRepoTree = vi.fn<
  (
    repoName: string,
    dirPath: string,
    signal?: AbortSignal
  ) => Promise<{ repoName: string; path: string; entries: ExplorerTreeEntry[] }>
>();

const mockFetchResources = vi.fn<
  (
    zone: ResourceZone,
    dirPath: string,
    signal?: AbortSignal
  ) => Promise<{ zone: ResourceZone; path: string; entries: ResourceEntry[] }>
>();

vi.mock("../chatClient.js", () => ({
  fetchRepoTree: (repoName: string, dirPath: string, signal?: AbortSignal) =>
    mockFetchRepoTree(repoName, dirPath, signal),
  fetchResources: (zone: ResourceZone, dirPath: string, signal?: AbortSignal) =>
    mockFetchResources(zone, dirPath, signal)
}));

const REPO_TREE_FIXTURES: Record<string, ExplorerTreeEntry[]> = {
  "": [
    { name: "app", path: "app", kind: "directory" },
    { name: "Gemfile", path: "Gemfile", kind: "file", sizeBytes: 120 },
    { name: "index.ts", path: "index.ts", kind: "file", sizeBytes: 64 }
  ],
  app: [{ name: "services", path: "app/services", kind: "directory" }],
  "app/services": [{ name: "tasks", path: "app/services/tasks", kind: "directory" }],
  "app/services/tasks": [
    {
      name: "generate_onboarding_tasks.rb",
      path: "app/services/tasks/generate_onboarding_tasks.rb",
      kind: "file",
      sizeBytes: 3072
    }
  ]
};

beforeEach(() => {
  mockFetchRepoTree.mockImplementation(async (repoName, dirPath) => ({
    repoName,
    path: dirPath,
    entries: REPO_TREE_FIXTURES[dirPath] ?? []
  }));
  mockFetchResources.mockImplementation(async (zone, dirPath) => {
    if (zone === "context" && dirPath === "employment-hero") {
      return {
        zone,
        path: dirPath,
        entries: [{ zone: "context", name: "task.rb", path: "employment-hero/task.rb", kind: "file" }]
      };
    }
    return { zone, path: dirPath, entries: [] };
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("WorkspaceFilesSidebar", () => {
  it("renders color-coded FileTypeIcon badges and directory treeitems at root", async () => {
    render(
      <WorkspaceFilesSidebar
        repoName="alpha"
        attachedResources={[]}
        onSelectFile={vi.fn()}
      />
    );

    expect(await screen.findByText("Gemfile")).toBeTruthy();
    expect(screen.getByText("index.ts")).toBeTruthy();
    expect(screen.getByText("RB")).toBeTruthy();
    expect(screen.getByText("TS")).toBeTruthy();

    const appDir = screen.getByRole("treeitem", { name: "app" });
    expect(appDir.getAttribute("aria-expanded")).toBe("false");
  });

  it("leaves dotfiles and dot-folders out of the tree (the viewer can't open them)", async () => {
    mockFetchRepoTree.mockImplementation(async (repoName, dirPath) => ({
      repoName,
      path: dirPath,
      entries:
        dirPath === ""
          ? [
              { name: ".claude", path: ".claude", kind: "directory" },
              { name: ".gitignore", path: ".gitignore", kind: "file", sizeBytes: 10 },
              { name: "throttle.js", path: "throttle.js", kind: "file", sizeBytes: 300 }
            ]
          : []
    }));
    render(<WorkspaceFilesSidebar repoName="alpha" attachedResources={[]} onSelectFile={vi.fn()} />);

    expect(await screen.findByText("throttle.js")).toBeTruthy();
    expect(screen.queryByText(".claude")).toBeNull();
    expect(screen.queryByText(".gitignore")).toBeNull();
  });

  it("auto-expands ancestors when activeFileKey changes and supports collapse & reveal", async () => {
    const onSelectFile = vi.fn();
    const { rerender } = render(
      <WorkspaceFilesSidebar
        repoName="alpha"
        attachedResources={[]}
        activeFileKey={null}
        onSelectFile={onSelectFile}
      />
    );

    expect(await screen.findByText("Gemfile")).toBeTruthy();

    const targetKey = "repos:alpha:app/services/tasks/generate_onboarding_tasks.rb";
    rerender(
      <WorkspaceFilesSidebar
        repoName="alpha"
        attachedResources={[]}
        activeFileKey={targetKey}
        onSelectFile={onSelectFile}
      />
    );

    const activeRow = await screen.findByRole("treeitem", {
      name: /generate_onboarding_tasks\.rb/
    });
    expect(activeRow.getAttribute("data-active-file")).toBe("true");
    expect(activeRow.getAttribute("aria-selected")).toBe("true");

    expect(mockFetchRepoTree).toHaveBeenCalledWith("alpha", "app", expect.any(AbortSignal));
    expect(mockFetchRepoTree).toHaveBeenCalledWith(
      "alpha",
      "app/services",
      expect.any(AbortSignal)
    );
    expect(mockFetchRepoTree).toHaveBeenCalledWith(
      "alpha",
      "app/services/tasks",
      expect.any(AbortSignal)
    );

    fireEvent.click(activeRow);
    expect(onSelectFile).toHaveBeenCalledWith({
      zone: "repos",
      repoName: "alpha",
      path: "app/services/tasks/generate_onboarding_tasks.rb"
    });

    // Collapse all collapses nested folders, hiding the active file until Reveal is clicked.
    fireEvent.click(screen.getByRole("button", { name: "Collapse all folders" }));
    await waitFor(() => {
      expect(screen.queryByRole("treeitem", { name: /generate_onboarding_tasks\.rb/ })).toBeNull();
    });

    fireEvent.click(screen.getByRole("button", { name: "Reveal active file" }));
    const revealed = await screen.findByRole("treeitem", {
      name: /generate_onboarding_tasks\.rb/
    });
    expect(revealed.getAttribute("data-active-file")).toBe("true");
  });

  it("reveals and highlights an attached context file when activeFileKey targets a resource", async () => {
    const attachedResources: AttachedResource[] = [
      { zone: "context", path: "employment-hero", kind: "directory" }
    ];

    render(
      <WorkspaceFilesSidebar
        repoName={null}
        attachedResources={attachedResources}
        activeFileKey="context::employment-hero/task.rb"
        onSelectFile={vi.fn()}
      />
    );

    const taskRow = await screen.findByRole("treeitem", { name: /task\.rb/ });
    expect(taskRow.getAttribute("data-active-file")).toBe("true");
    expect(taskRow.getAttribute("aria-selected")).toBe("true");
  });
});
