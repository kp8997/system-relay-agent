// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CLIENT_MAX_RAW_IMAGE_BYTES,
  CLIENT_MAX_UPLOAD_IMAGE_BYTES,
  computeScaledDimensions,
  optimizeImageForUpload,
  resetCanvasWebpSupportCache,
  supportsCanvasWebp
} from "../imageOptimizer.js";

describe("imageOptimizer", () => {
  afterEach(() => {
    resetCanvasWebpSupportCache();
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

  it("handles Safari Canvas PNG fallback without producing a .webp filename for PNG bytes, and transcodes HEIC via JPEG fallback", async () => {
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn().mockResolvedValue({ width: 2732, height: 2048, close: vi.fn() })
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
          toBlob: (cb: (b: Blob | null) => void, mime?: string) => {
            // Safari ignores "image/webp" and returns "image/png" instead, while supporting "image/jpeg".
            if (mime === "image/jpeg") {
              cb(new Blob([new Uint8Array(180 * 1024)], { type: "image/jpeg" }));
              return;
            }
            cb(new Blob([new Uint8Array(700 * 1024)], { type: "image/png" }));
          }
        } as unknown as HTMLCanvasElement;
      }
      return origCreateElement(tag);
    });

    // 1. Native <= 4 MB PNG screenshot on Safari passes original PNG straight to server sharp (no .webp lie).
    expect(await supportsCanvasWebp()).toBe(false);
    const ipadPng = new File([new Uint8Array(64)], "IMG_1622.png", { type: "image/png" });
    Object.defineProperty(ipadPng, "size", { value: 900 * 1024 });
    const nativeRes = await optimizeImageForUpload(ipadPng);
    expect(nativeRes.wasOptimized).toBe(false);
    expect(nativeRes.file).toBe(ipadPng);
    expect(nativeRes.file.name).toBe("IMG_1622.png");
    expect(nativeRes.file.type).toBe("image/png");

    // 2. Oversized > 4 MB PNG or HEIC on Safari transcodes cleanly via JPEG with matching .jpg extension.
    const heicFile = new File([new Uint8Array(128)], "IMG_1623.HEIC", { type: "image/heic" });
    const heicRes = await optimizeImageForUpload(heicFile);
    expect(heicRes.wasOptimized).toBe(true);
    expect(heicRes.file.type).toBe("image/jpeg");
    expect(heicRes.file.name).toBe("IMG_1623.jpg");

    vi.unstubAllGlobals();
  });
});
