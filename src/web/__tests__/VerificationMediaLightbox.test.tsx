// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VerificationMediaLightbox } from "../VerificationMediaLightbox.js";

afterEach(() => {
  cleanup();
});

describe("VerificationMediaLightbox", () => {
  it("renders a video player with Drive link, download button, and Escape close", () => {
    const onClose = vi.fn();
    const onDownload = vi.fn();
    render(
      <VerificationMediaLightbox
        open
        onClose={onClose}
        title="walkthrough.webm"
        driveUrl="https://drive.google.com/file/d/drive-vid-1/view"
        onDownload={onDownload}
        media={{ kind: "video", src: "/api/verification/media/m-vid", filename: "walkthrough.webm" }}
      />
    );

    const dialog = screen.getByRole("dialog", { name: "Video preview: walkthrough.webm" });
    expect(dialog).toBeInTheDocument();

    const video = dialog.querySelector("video");
    expect(video).not.toBeNull();
    expect(video).toHaveAttribute("src", "/api/verification/media/m-vid");
    expect(video).toHaveAttribute("controls");

    const driveLink = screen.getByRole("link", { name: "Open in Drive" });
    expect(driveLink).toHaveAttribute("href", "https://drive.google.com/file/d/drive-vid-1/view");

    fireEvent.click(screen.getByRole("button", { name: "Download video" }));
    expect(onDownload).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("renders an image preview and closes on Close button click", () => {
    const onClose = vi.fn();
    render(
      <VerificationMediaLightbox
        open
        onClose={onClose}
        title="home.png"
        media={{ kind: "image", src: "/api/verification/media/m-img", alt: "home.png" }}
      />
    );

    const dialog = screen.getByRole("dialog", { name: "Image preview: home.png" });
    const img = dialog.querySelector("img");
    expect(img).toHaveAttribute("src", "/api/verification/media/m-img");

    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
