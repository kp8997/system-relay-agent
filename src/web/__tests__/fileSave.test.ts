// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dismissFileSave, getFileSaveState, saveFile, shareReadyFile } from "../fileSave.js";

type NavStub = Navigator & { standalone?: boolean };

function setStandalone(value: boolean | undefined) {
  Object.defineProperty(navigator, "standalone", { value, configurable: true });
}

async function flush() {
  for (let i = 0; i < 5; i += 1) {
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

describe("saveFile", () => {
  let clicks: Array<{ href: string; download: string }>;

  beforeEach(() => {
    clicks = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      clicks.push({ href: this.getAttribute("href") ?? "", download: this.download });
    });
    URL.createObjectURL = vi.fn(() => "blob:fake");
    URL.revokeObjectURL = vi.fn();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    setStandalone(undefined);
    delete (navigator as Partial<NavStub>).share;
    delete (navigator as Partial<NavStub>).canShare;
    dismissFileSave();
  });

  it("uses a plain download link in a normal browser", () => {
    saveFile({ url: "/api/artifacts/a1/download" }, "cv.pdf");
    expect(clicks).toEqual([{ href: "/api/artifacts/a1/download", download: "cv.pdf" }]);
    expect(getFileSaveState().status).toBe("idle");
  });

  it("hands the file to the share sheet in an iOS home-screen app instead of navigating", async () => {
    setStandalone(true);
    const share = vi.fn(async () => undefined);
    Object.assign(navigator, { share, canShare: () => true });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(new Blob(["%PDF"], { type: "application/pdf" })))
    );

    saveFile({ url: "/api/artifacts/a1/download" }, "cv.pdf");
    expect(getFileSaveState()).toEqual({ status: "preparing", filename: "cv.pdf" });
    await flush();

    expect(clicks).toEqual([]);
    expect(share).toHaveBeenCalledTimes(1);
    const shared = (share.mock.calls[0] as unknown as [{ files: File[] }])[0].files[0];
    expect(shared?.name).toBe("cv.pdf");
    expect(getFileSaveState().status).toBe("idle");
  });

  it("asks for a second tap when iOS rejects the share for lack of a fresh gesture", async () => {
    setStandalone(true);
    const share = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error("no gesture"), { name: "NotAllowedError" }))
      .mockResolvedValueOnce(undefined);
    Object.assign(navigator, { share, canShare: () => true });

    saveFile({ blob: new Blob(["graph"], { type: "image/svg+xml" }) }, "diagram.svg");
    await flush();
    expect(getFileSaveState().status).toBe("ready");

    await shareReadyFile();
    expect(share).toHaveBeenCalledTimes(2);
    expect(getFileSaveState().status).toBe("idle");
  });

  it("shows an error when the file can't be fetched", async () => {
    setStandalone(true);
    Object.assign(navigator, { share: vi.fn(), canShare: () => true });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("nope", { status: 404 })));

    saveFile({ url: "/api/artifacts/missing/download" }, "gone.pdf");
    await flush();
    expect(getFileSaveState()).toMatchObject({ status: "error", filename: "gone.pdf" });
  });
});

describe("FileSaveSheet", () => {
  afterEach(() => {
    setStandalone(undefined);
    delete (navigator as Partial<NavStub>).share;
    delete (navigator as Partial<NavStub>).canShare;
    dismissFileSave();
  });

  it("offers Save after iOS needs a fresh tap, and Close dismisses it", async () => {
    const { render, screen, fireEvent, act } = await import("@testing-library/react");
    const { createElement } = await import("react");
    const { FileSaveSheet } = await import("../FileSaveSheet.js");
    setStandalone(true);
    const share = vi.fn().mockRejectedValue(Object.assign(new Error("x"), { name: "NotAllowedError" }));
    Object.assign(navigator, { share, canShare: () => true });

    render(createElement(FileSaveSheet));
    expect(screen.queryByRole("dialog")).toBeNull();
    await act(async () => {
      saveFile({ blob: new Blob(["a"]) }, "notes.md");
      await flush();
    });
    expect(screen.getByRole("dialog", { name: "Save notes.md" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Save" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
