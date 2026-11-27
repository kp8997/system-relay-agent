import {
  CLIENT_MAX_IMAGE_EDGE_PX,
  CLIENT_MAX_IMAGES_PER_MESSAGE,
  CLIENT_MAX_RAW_IMAGE_BYTES,
  CLIENT_MAX_UPLOAD_IMAGE_BYTES,
  CLIENT_PASSTHROUGH_MAX_BYTES,
  formatBytesCompact,
  isDirectAcpImageFile,
  isSupportedImageFile
} from "./imageMeta.js";

export {
  CLIENT_MAX_IMAGE_EDGE_PX,
  CLIENT_MAX_IMAGES_PER_MESSAGE,
  CLIENT_MAX_RAW_IMAGE_BYTES,
  CLIENT_MAX_UPLOAD_IMAGE_BYTES,
  CLIENT_PASSTHROUGH_MAX_BYTES,
  formatBytesCompact,
  isDirectAcpImageFile,
  isSupportedImageFile
};

const WEBP_QUALITY_LADDER: ReadonlyArray<{ maxEdge: number; quality: number }> = [
  { maxEdge: 2560, quality: 0.9 },
  { maxEdge: 2560, quality: 0.85 },
  { maxEdge: 2560, quality: 0.8 },
  { maxEdge: 2560, quality: 0.72 },
  { maxEdge: 2048, quality: 0.8 },
  { maxEdge: 2048, quality: 0.72 }
];

const JPEG_QUALITY_LADDER: ReadonlyArray<{ maxEdge: number; quality: number }> = [
  { maxEdge: 2560, quality: 0.92 },
  { maxEdge: 2560, quality: 0.86 },
  { maxEdge: 2560, quality: 0.8 },
  { maxEdge: 2560, quality: 0.72 },
  { maxEdge: 2048, quality: 0.8 },
  { maxEdge: 2048, quality: 0.72 }
];

let cachedCanvasWebpSupport: boolean | null = null;

export function resetCanvasWebpSupportCache(): void {
  cachedCanvasWebpSupport = null;
}

/**
 * Probes once per page lifecycle whether `HTMLCanvasElement.toBlob("image/webp")`
 * actually emits `image/webp` bytes (false on iPadOS/iOS Safari, which falls back to PNG).
 */
export async function supportsCanvasWebp(): Promise<boolean> {
  if (cachedCanvasWebpSupport !== null) {
    return cachedCanvasWebpSupport;
  }
  if (typeof document === "undefined") {
    cachedCanvasWebpSupport = false;
    return false;
  }
  try {
    const canvas = document.createElement("canvas");
    canvas.width = 1;
    canvas.height = 1;
    const probe = await encodeCanvasToBlob(canvas, "image/webp", 0.8);
    const actualMime = probe ? normalizeBlobMime(probe, "") : "";
    cachedCanvasWebpSupport = actualMime === "image/webp";
    return cachedCanvasWebpSupport;
  } catch {
    cachedCanvasWebpSupport = false;
    return false;
  }
}

export interface OptimizedImageResult {
  file: File;
  originalBytes: number;
  optimizedBytes: number;
  wasOptimized: boolean;
}

export function computeScaledDimensions(
  width: number,
  height: number,
  maxEdge: number
): { width: number; height: number } {
  if (width <= 0 || height <= 0) {
    return { width: 1, height: 1 };
  }
  const longest = Math.max(width, height);
  if (longest <= maxEdge) {
    return { width, height };
  }
  const scale = maxEdge / longest;
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale))
  };
}

function replaceExtension(filename: string, ext: string): string {
  const cleaned = filename.trim() || `image${ext}`;
  const dot = cleaned.lastIndexOf(".");
  const base = dot > 0 ? cleaned.slice(0, dot) : cleaned;
  return `${base}${ext}`;
}

export function mimeToExtension(mimeType: string): string {
  const normalized = mimeType.trim().toLowerCase();
  if (normalized === "image/webp") {
    return ".webp";
  }
  if (normalized === "image/jpeg" || normalized === "image/jpg") {
    return ".jpg";
  }
  return ".png";
}

function encodeCanvasToBlob(
  canvas: HTMLCanvasElement,
  mimeType: string,
  quality: number
): Promise<Blob | null> {
  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), mimeType, quality);
  });
}

function normalizeBlobMime(blob: Blob, requestedMime: string): string {
  const raw = blob.type.trim().toLowerCase();
  if (!raw) {
    return requestedMime;
  }
  return raw === "image/jpg" ? "image/jpeg" : raw;
}

interface DecodedImageSource {
  width: number;
  height: number;
  source: CanvasImageSource;
  close: () => void;
}

async function decodeImageSource(file: File): Promise<DecodedImageSource> {
  if (typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(file);
      return {
        width: bitmap.width,
        height: bitmap.height,
        source: bitmap,
        close: () => bitmap.close?.()
      };
    } catch (err) {
      if (typeof Image === "undefined" || typeof URL.createObjectURL !== "function") {
        throw err;
      }
    }
  }

  if (typeof Image === "undefined" || typeof URL.createObjectURL !== "function") {
    throw new Error(`Browser cannot decode image "${file.name}".`);
  }

  const objectUrl = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = objectUrl;
    if (typeof img.decode === "function") {
      await img.decode();
    } else {
      await new Promise<void>((resolve, reject) => {
        img.onload = () => resolve();
        img.onerror = () => reject(new Error(`Failed to decode image "${file.name}".`));
      });
    }
    return {
      width: img.naturalWidth || img.width,
      height: img.naturalHeight || img.height,
      source: img,
      close: () => URL.revokeObjectURL(objectUrl)
    };
  } catch (err) {
    URL.revokeObjectURL(objectUrl);
    throw err;
  }
}

/**
 * Optimizes a user-selected/pasted/dropped image in the browser before uploading:
 * - Accepts PNG, JPEG, WebP, HEIC/HEIF, AVIF, and GIF up to 15 MB raw
 * - Passes through <= 512 KiB & <= 2560px direct-ACP screenshots (PNG/JPEG/WebP) untouched
 * - Inspects actual `blob.type` returned by `canvas.toBlob()` so browsers without Canvas
 *   WebP encoding (iPadOS/iOS Safari, which silently fall back to `image/png`) never label
 *   PNG bytes as `.webp`: native `<= 4 MB` images pass straight to server `sharp` (`libwebp`),
 *   while `> 4 MB` or non-ACP formats (`HEIC/HEIF/AVIF/GIF`) transcode cleanly to JPEG/PNG.
 */
export async function optimizeImageForUpload(file: File): Promise<OptimizedImageResult> {
  if (!isSupportedImageFile(file)) {
    throw new Error(
      `Unsupported image "${file.name}". Only PNG, JPEG, WebP, HEIC, AVIF, and GIF are allowed.`
    );
  }
  if (file.size === 0) {
    throw new Error(`Image "${file.name}" is empty.`);
  }
  if (file.size > CLIENT_MAX_RAW_IMAGE_BYTES) {
    throw new Error(
      `Image "${file.name}" (${formatBytesCompact(file.size)}) exceeds the 15 MB raw input ceiling.`
    );
  }

  const directAcp = isDirectAcpImageFile(file);

  if (
    (typeof createImageBitmap !== "function" && typeof Image === "undefined") ||
    typeof document === "undefined"
  ) {
    if (file.size > CLIENT_MAX_UPLOAD_IMAGE_BYTES) {
      throw new Error(`Image "${file.name}" exceeds the 4 MB limit.`);
    }
    return {
      file,
      originalBytes: file.size,
      optimizedBytes: file.size,
      wasOptimized: false
    };
  }

  let decoded: DecodedImageSource;
  try {
    decoded = await decodeImageSource(file);
  } catch (err) {
    // Some browsers cannot decode AVIF/GIF via createImageBitmap in tests; let server sharp handle <= 4 MB.
    if (file.size <= CLIENT_MAX_UPLOAD_IMAGE_BYTES) {
      return {
        file,
        originalBytes: file.size,
        optimizedBytes: file.size,
        wasOptimized: false
      };
    }
    throw err instanceof Error ? err : new Error(`Failed to decode image "${file.name}".`);
  }

  try {
    const longestEdge = Math.max(decoded.width, decoded.height);
    if (
      directAcp &&
      file.size <= CLIENT_PASSTHROUGH_MAX_BYTES &&
      longestEdge <= CLIENT_MAX_IMAGE_EDGE_PX
    ) {
      return {
        file,
        originalBytes: file.size,
        optimizedBytes: file.size,
        wasOptimized: false
      };
    }

    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      if (file.size > CLIENT_MAX_UPLOAD_IMAGE_BYTES) {
        throw new Error(`Image "${file.name}" exceeds the 4 MB limit.`);
      }
      return {
        file,
        originalBytes: file.size,
        optimizedBytes: file.size,
        wasOptimized: false
      };
    }

    const renderStep = (maxEdge: number) => {
      const dims = computeScaledDimensions(decoded.width, decoded.height, maxEdge);
      canvas.width = dims.width;
      canvas.height = dims.height;
      ctx.clearRect(0, 0, dims.width, dims.height);
      ctx.drawImage(decoded.source, 0, 0, dims.width, dims.height);
    };

    let bestBlob: Blob | null = null;
    let outMime = "image/webp";

    const webpCapable = await supportsCanvasWebp();
    const firstStep = WEBP_QUALITY_LADDER[0]!;
    let probeWebp: Blob | null = null;
    let probeMime: string | null = null;
    if (webpCapable) {
      renderStep(firstStep.maxEdge);
      probeWebp = await encodeCanvasToBlob(canvas, "image/webp", firstStep.quality);
      probeMime = probeWebp ? normalizeBlobMime(probeWebp, "image/webp") : null;
    }

    if (webpCapable && probeWebp && probeMime === "image/webp") {
      bestBlob = probeWebp;
      outMime = "image/webp";
      if (probeWebp.size > CLIENT_MAX_UPLOAD_IMAGE_BYTES) {
        for (const step of WEBP_QUALITY_LADDER.slice(1)) {
          renderStep(step.maxEdge);
          const candidate = await encodeCanvasToBlob(canvas, "image/webp", step.quality);
          if (!candidate) {
            continue;
          }
          const candidateMime = normalizeBlobMime(candidate, "image/webp");
          bestBlob = candidate;
          outMime = candidateMime;
          if (candidate.size <= CLIENT_MAX_UPLOAD_IMAGE_BYTES) {
            break;
          }
        }
      }
    } else {
      // Canvas cannot encode WebP (e.g. Safari/WebKit on iPadOS, which silently returns image/png).
      // For <= 4 MB direct-ACP images (PNG/JPEG/WebP), pass original bytes to server sharp (libwebp).
      if (directAcp && file.size <= CLIENT_MAX_UPLOAD_IMAGE_BYTES) {
        return {
          file,
          originalBytes: file.size,
          optimizedBytes: file.size,
          wasOptimized: false
        };
      }

      for (const step of JPEG_QUALITY_LADDER) {
        renderStep(step.maxEdge);
        let candidate = await encodeCanvasToBlob(canvas, "image/jpeg", step.quality);
        let candidateMime = candidate ? normalizeBlobMime(candidate, "image/jpeg") : "image/jpeg";
        if (!candidate && probeWebp) {
          candidate = probeWebp;
          candidateMime = probeMime ?? "image/png";
        }
        if (!candidate) {
          continue;
        }
        bestBlob = candidate;
        outMime = candidateMime;
        if (candidate.size <= CLIENT_MAX_UPLOAD_IMAGE_BYTES) {
          break;
        }
      }
    }

    if (!bestBlob) {
      if (directAcp && file.size <= CLIENT_MAX_UPLOAD_IMAGE_BYTES) {
        return {
          file,
          originalBytes: file.size,
          optimizedBytes: file.size,
          wasOptimized: false
        };
      }
      throw new Error(`Failed to optimize "${file.name}" below 4 MB.`);
    }

    if (directAcp && file.size <= CLIENT_MAX_UPLOAD_IMAGE_BYTES && bestBlob.size > file.size * 0.9) {
      return {
        file,
        originalBytes: file.size,
        optimizedBytes: file.size,
        wasOptimized: false
      };
    }

    if (bestBlob.size > CLIENT_MAX_UPLOAD_IMAGE_BYTES) {
      throw new Error(`Image "${file.name}" exceeds the 4 MB limit even after optimization.`);
    }

    const outExt = mimeToExtension(outMime);
    const optimizedFile = new File([bestBlob], replaceExtension(file.name, outExt), {
      type: outMime
    });
    return {
      file: optimizedFile,
      originalBytes: file.size,
      optimizedBytes: optimizedFile.size,
      wasOptimized: true
    };
  } finally {
    decoded.close();
  }
}
