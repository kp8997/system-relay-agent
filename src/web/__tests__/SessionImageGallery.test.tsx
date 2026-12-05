// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MediaLightbox } from "../MediaLightbox";
import { MarkdownContent } from "../MarkdownContent";

describe("session image gallery", () => {
  afterEach(cleanup);

  it("MediaLightbox shows arrows, wires arrow keys, and disables missing directions", () => {
    const onPrev = vi.fn();
    const onNext = vi.fn();
    render(
      <MediaLightbox
        open
        onClose={() => {}}
        title="b.png"
        media={{ kind: "image", src: "b", alt: "b" }}
        onPrev={onPrev}
        onNext={onNext}
        position={{ index: 1, total: 3 }}
      />
    );
    fireEvent.keyDown(window, { key: "ArrowLeft" });
    fireEvent.keyDown(window, { key: "ArrowRight" });
    fireEvent.click(screen.getByRole("button", { name: "Next image" }));
    expect(onPrev).toHaveBeenCalledTimes(1);
    expect(onNext).toHaveBeenCalledTimes(2);
    expect(screen.getByText(/2\/3/)).toBeTruthy();
  });

  it("steps through every image in the session container", async () => {
    render(
      <div data-session-images>
        <MarkdownContent content="![one](/a.png)" />
        <MarkdownContent content="![two](/b.png)" />
      </div>
    );
    fireEvent.click(screen.getByRole("button", { name: "Inspect image one" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.querySelector("img")?.getAttribute("alt")).toBe("one");
    expect((screen.getByRole("button", { name: "Previous image" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Next image" }));
    expect(screen.getByRole("dialog").querySelector("img")?.getAttribute("alt")).toBe("two");
    expect((screen.getByRole("button", { name: "Next image" }) as HTMLButtonElement).disabled).toBe(true);
  });
});
