// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { ArtifactRecord } from "../../shared/chat.js";
import { OutputFileChips } from "../OutputFileChips.js";

function output(id: string, filePath: string, mimeType: string): ArtifactRecord {
  return {
    id,
    sessionId: "sess-1",
    sessionTitle: "Guide",
    messageId: "msg-1",
    repoName: null,
    kind: "output",
    title: filePath,
    filePath,
    content: "",
    sourceHash: `hash-${id}`,
    createdAt: "2026-12-06T08:00:00.000Z",
    mimeType,
    sizeBytes: 42_800,
    location: "outputs"
  } as ArtifactRecord;
}

const files = [
  output("img-1", "guide-1-overview-ipad.png", "image/png"),
  output("pdf-1", "cv.pdf", "application/pdf"),
  output("img-2", "guide-4-timeline-iphone.png", "image/png")
];

afterEach(() => cleanup());

describe("OutputFileChips images", () => {
  it("opens an image chip in the in-app lightbox, not a new tab, and steps through this reply's images", async () => {
    render(<OutputFileChips files={files} />);

    expect(screen.queryByRole("link", { name: "guide-1-overview-ipad.png" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "guide-4-timeline-iphone.png" }));

    const lightbox = await screen.findByRole("dialog", { name: "Image preview: guide-4-timeline-iphone.png" });
    expect(lightbox.querySelector("img")?.getAttribute("src")).toContain("img-2");
    expect(lightbox).toHaveTextContent("2/2");

    fireEvent.click(within(lightbox).getByRole("button", { name: /previous/i }));
    expect(await screen.findByRole("dialog", { name: "Image preview: guide-1-overview-ipad.png" })).toBeTruthy();

    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: /close/i }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("keeps PDFs as a new-tab preview link and every file downloadable", () => {
    render(<OutputFileChips files={files} />);
    expect(screen.getByRole("link", { name: "cv.pdf" }).getAttribute("target")).toBe("_blank");
    expect(screen.getAllByRole("link", { name: /^Download / })).toHaveLength(3);
  });
});
