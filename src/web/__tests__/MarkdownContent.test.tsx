// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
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
});
