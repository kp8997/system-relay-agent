// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CLIENT_MAX_RAW_IMAGE_BYTES,
  CLIENT_MAX_UPLOAD_IMAGE_BYTES,
  computeScaledDimensions,
  optimizeImageForUpload
} from "../imageOptimizer.js";

describe("imageOptimizer", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("computes aspect-preserving scaled dimensions without enlargement", () => {
    expect(computeScaledDimensions(1920, 1080, 2560)).toEqual({ width: 1920, height: 1080 });
    expect(computeScaledDimensions(4000, 2000, 2560)).toEqual({ width: 2560, height: 1280 });
    expect(computeScaledDimensions(1500, 3000, 2560)).toEqual({ width: 1280, height: 2560 });
  });

  it("rejects unsupported file types and raw files above 15 MB, while passing through small <= 512 KiB files", async () => {
    const txtFile = new File(["hello"], "notes.txt", { type: "text/plain" });
    await expect(optimizeImageForUpload(txtFile)).rejects.toThrow(/Unsupported image/);

    const hugeFile = new File([new Uint8Array(10)], "huge.png", { type: "image/png" });
    Object.defineProperty(hugeFile, "size", { value: CLIENT_MAX_RAW_IMAGE_BYTES + 1 });
    await expect(optimizeImageForUpload(hugeFile)).rejects.toThrow(/15 MB/);

    const smallFile = new File([new Uint8Array(128)], "small.png", { type: "image/png" });
    const smallRes = await optimizeImageForUpload(smallFile);
    expect(smallRes.wasOptimized).toBe(false);
    expect(smallRes.file).toBe(smallFile);
  });

  it("uses Canvas adaptive WebP optimization to shrink large inputs below 4 MB", async () => {
    const mockClose = vi.fn();
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn().mockResolvedValue({ width: 3840, height: 2160, close: mockClose })
    );

    const drawImage = vi.fn();
    const clearRect = vi.fn();
    const origCreateElement = document.createElement.bind(document);
    vi.spyOn(document, "createElement").mockImplementation((tag: string) => {
      if (tag === "canvas") {
        return {
          width: 0,
          height: 0,
          getContext: () => ({ drawImage, clearRect }),
          toBlob: (cb: (b: Blob | null) => void) => {
            cb(new Blob([new Uint8Array(256 * 1024)], { type: "image/webp" }));
          }
        } as unknown as HTMLCanvasElement;
      }
      return origCreateElement(tag);
    });

    const largeRaw = new File([new Uint8Array(64)], "retina-shot.png", { type: "image/png" });
    Object.defineProperty(largeRaw, "size", { value: 6 * 1024 * 1024 });

    const optimized = await optimizeImageForUpload(largeRaw);
    expect(optimized.wasOptimized).toBe(true);
    expect(optimized.file.type).toBe("image/webp");
    expect(optimized.file.name).toBe("retina-shot.webp");
    expect(optimized.optimizedBytes).toBeLessThanOrEqual(CLIENT_MAX_UPLOAD_IMAGE_BYTES);
    expect(mockClose).toHaveBeenCalledTimes(1);

    vi.unstubAllGlobals();
  });
});
