// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ArtifactRecord } from "../../shared/chat.js";
import { ArtifactsDrawer } from "../ArtifactsDrawer.js";

describe("ArtifactsDrawer", () => {
  const sampleArtifacts: ArtifactRecord[] = [
    {
      id: "art-plan",
      sessionId: "sess-1",
      sessionTitle: "Auth refactor",
      messageId: "msg-1",
      repoName: "demo-repo",
      kind: "plan",
      title: "Phase 6 Plan",
      filePath: null,
      content: "# Phase 6 Plan\n\nImplement Artifacts drawer and Explorer.",
      sourceHash: "hash-plan",
      createdAt: "2026-11-26T10:00:00.000Z"
    },
    {
      id: "art-doc",
      sessionId: "sess-1",
      sessionTitle: "Auth refactor",
      messageId: "msg-1",
      repoName: "demo-repo",
      kind: "file",
      title: "Architecture Spec",
      filePath: "ai_plan/08_spec.md",
      content: "# Architecture Spec\n\nDetailed workspace spec.",
      sourceHash: "hash-doc",
      createdAt: "2026-11-26T10:01:00.000Z"
    },
    {
      id: "art-global",
      sessionId: "sess-2",
      sessionTitle: "DB tuning",
      messageId: "msg-9",
      repoName: "other-repo",
      kind: "mermaid",
      title: "Query Flow",
      filePath: null,
      content: "```mermaid\nflowchart LR\n  A --> B\n```",
      sourceHash: "hash-mermaid",
      createdAt: "2026-11-26T09:00:00.000Z"
    }
  ];

  let fetchSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (init?.method === "DELETE" && url.startsWith("/api/artifacts/")) {
        return new Response(
          JSON.stringify({ deleted: true, id: url.split("/").pop() }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      const parsed = new URL(url, "http://127.0.0.1");
      const sessionId = parsed.searchParams.get("sessionId");
      const kind = parsed.searchParams.get("kind");
      const query = parsed.searchParams.get("query")?.toLowerCase() ?? "";
      const filtered = sampleArtifacts.filter((item) => {
        if (sessionId && item.sessionId !== sessionId) {
          return false;
        }
        if (kind && item.kind !== kind) {
          return false;
        }
        if (
          query &&
          !item.title.toLowerCase().includes(query) &&
          !item.content.toLowerCase().includes(query)
        ) {
          return false;
        }
        return true;
      });
      return new Response(JSON.stringify({ artifacts: filtered }), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    });
    vi.stubGlobal("fetch", fetchSpy);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("loads current conversation artifacts, filters by kind/scope, jumps, opens Explorer, and deletes", async () => {
    const onClose = vi.fn();
    const onJumpToMessage = vi.fn();
    const onOpenRepoFile = vi.fn();
    const onArtifactDeleted = vi.fn();

    render(
      <ArtifactsDrawer
        open
        sessionId="sess-1"
        onClose={onClose}
        onJumpToMessage={onJumpToMessage}
        onOpenRepoFile={onOpenRepoFile}
        onArtifactDeleted={onArtifactDeleted}
      />
    );

    await waitFor(() => {
      expect(screen.getAllByText("Phase 6 Plan").length).toBeGreaterThan(0);
      expect(screen.queryByText("Query Flow")).toBeNull();
    });

    fireEvent.click(screen.getByRole("button", { name: "All History" }));
    await waitFor(() => {
      expect(screen.getByText("Query Flow")).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: "Diagrams" }));
    await waitFor(() => {
      expect(screen.getAllByText("Query Flow").length).toBeGreaterThan(0);
      expect(screen.queryByText("Architecture Spec")).toBeNull();
    });

    fireEvent.click(screen.getByRole("button", { name: "All" }));
    fireEvent.click(screen.getByRole("button", { name: "This Conversation" }));
    await waitFor(() => {
      expect(screen.getByText("Architecture Spec")).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: /Architecture Spec/ }));
    expect(screen.getByRole("button", { name: "Open in Explorer" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Open in Explorer" }));
    expect(onOpenRepoFile).toHaveBeenCalledWith("ai_plan/08_spec.md");

    fireEvent.click(screen.getByRole("button", { name: "Jump to Conversation" }));
    expect(onJumpToMessage).toHaveBeenCalledWith("sess-1", "msg-1");

    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() => {
      expect(onArtifactDeleted).toHaveBeenCalledWith(
        expect.objectContaining({ id: "art-doc" })
      );
    });
  });
});
