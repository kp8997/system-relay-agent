// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IconButton } from "../IconButton.js";
import { PanelLeftIcon, RefreshCwIcon, XIcon } from "../icons.js";

afterEach(() => {
  cleanup();
});

describe("IconButton and SVG icons (#45)", () => {
  it("renders accessible aria-label, title tooltip, active state, and handles click", () => {
    const onClick = vi.fn();
    render(
      <IconButton label="Toggle sidebar" tooltip="Hide sidebar" active onClick={onClick}>
        <PanelLeftIcon />
      </IconButton>
    );

    const btn = screen.getByRole("button", { name: "Toggle sidebar" });
    expect(btn.getAttribute("title")).toBe("Hide sidebar");
    expect(btn.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
    fireEvent.click(btn);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("respects disabled state and falls back title to label", () => {
    const onClick = vi.fn();
    render(
      <div className="flex gap-2">
        <IconButton label="Refresh" disabled onClick={onClick}>
          <RefreshCwIcon />
        </IconButton>
        <IconButton label="Close" size="sm" onClick={onClick}>
          <XIcon />
        </IconButton>
      </div>
    );

    const refreshBtn = screen.getByRole("button", { name: "Refresh" }) as HTMLButtonElement;
    expect(refreshBtn.disabled).toBe(true);
    expect(refreshBtn.getAttribute("title")).toBe("Refresh");
    fireEvent.click(refreshBtn);
    expect(onClick).not.toHaveBeenCalled();

    const closeBtn = screen.getByRole("button", { name: "Close" });
    expect(closeBtn.getAttribute("title")).toBe("Close");
    fireEvent.click(closeBtn);
    expect(onClick).toHaveBeenCalledTimes(1);
  });
});
