// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MarkdownContent } from "../MarkdownContent.js";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("MarkdownContent", () => {
  it("renders GFM headings, tables, lists, inline code, fenced code blocks with copy button, and safe external links", async () => {
    const user = userEvent.setup();
    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);

    const sample = [
      "### 3 Latest Issues",
      "",
      "| # | Title | State |",
      "| --- | --- | --- |",
      "| [#28](https://github.com/kp8997/system-relay-agent/pull/28) | Opt-in `gh` CLI | `OPEN` |",
      "",
      "- **First item** with *emphasis*",
      "",
      "```bash",
      "gh issue list --limit 3",
      "```"
    ].join("\n");

    render(<MarkdownContent content={sample} />);

    expect(screen.getByRole("heading", { level: 3, name: "3 Latest Issues" })).toBeInTheDocument();
    expect(screen.getByRole("table")).toBeInTheDocument();
    expect(screen.getByRole("columnheader", { name: "Title" })).toBeInTheDocument();

    const link = screen.getByRole("link", { name: "#28" });
    expect(link).toHaveAttribute("href", "https://github.com/kp8997/system-relay-agent/pull/28");
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");

    const copyBtn = screen.getByRole("button", { name: "Copy bash code" });
    await user.click(copyBtn);
    expect(writeText).toHaveBeenCalledWith("gh issue list --limit 3");
    expect(await screen.findByText("Copied")).toBeInTheDocument();
  });

  it("neutralizes unsafe javascript links and never executes raw HTML tags", () => {
    const malicious = [
      "[Click me](javascript:alert(1))",
      "",
      "<script>window.__xss = true;</script>"
    ].join("\n");

    const { container } = render(<MarkdownContent content={malicious} />);

    expect(screen.queryByRole("link", { name: "Click me" })).not.toBeInTheDocument();
    expect(screen.getByText("Click me")).toBeInTheDocument();
    expect(container.querySelector("script")).toBeNull();
  });

  it("renders relative /api/verification/media/<id> recording triggers in-app while neutralizing other relative routes", () => {
    const sample = [
      "▶ [Screen recording: walkthrough.webm](/api/verification/media/media-123_abc)",
      "",
      "[Settings](/api/settings/agents)"
    ].join("\n");

    render(<MarkdownContent content={sample} />);

    expect(screen.getByRole("button", { name: "Screen recording: walkthrough.webm" })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Settings" })).not.toBeInTheDocument();
    expect(screen.getByText("Settings")).toBeInTheDocument();
  });

  it("opens Markdown images in dark MediaLightbox with zoom and close icon instead of a raw link", async () => {
    const user = userEvent.setup();
    render(<MarkdownContent content="![1-desktop.png](/api/verification/media/m-1)" />);

    expect(screen.queryByRole("link")).not.toBeInTheDocument();
    const trigger = screen.getByRole("button", { name: "Inspect image 1-desktop.png" });
    await user.click(trigger);

    const dialog = await screen.findByRole("dialog", { name: "Image preview: 1-desktop.png" });
    expect(dialog.className).toContain("bg-zinc-950/85");
    expect(screen.getByText("1-desktop.png (100%)")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Zoom in" }));
    expect(screen.getByText("1-desktop.png (125%)")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Zoom out" }));
    expect(screen.getByText("1-desktop.png (100%)")).toBeInTheDocument();

    fireEvent.doubleClick(screen.getByTestId("media-lightbox-stage"));
    expect(screen.getByText("1-desktop.png (200%)")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("opens verification video links in VerificationMediaLightbox instead of navigating away", async () => {
    const user = userEvent.setup();
    render(
      <MarkdownContent content="▶ [Screen recording: walkthrough.webm](/api/verification/media/m-vid)" />
    );

    expect(screen.queryByRole("link")).not.toBeInTheDocument();
    const trigger = screen.getByRole("button", { name: /Screen recording: walkthrough\.webm/i });
    await user.click(trigger);

    const dialog = await screen.findByRole("dialog", { name: "Video preview: walkthrough.webm" });
    expect(dialog).toHaveAttribute("data-testid", "verification-media-lightbox");
    const video = dialog.querySelector("video");
    expect(video).toHaveAttribute("src", "/api/verification/media/m-vid");

    await user.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
});
