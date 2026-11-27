import {
  CLIENT_MAX_IMAGE_EDGE_PX,
  CLIENT_MAX_IMAGES_PER_MESSAGE,
  CLIENT_MAX_RAW_IMAGE_BYTES,
  CLIENT_MAX_UPLOAD_IMAGE_BYTES,
  CLIENT_PASSTHROUGH_MAX_BYTES,
  formatBytesCompact,
  isSupportedImageFile
} from "./imageMeta.js";

export {
  CLIENT_MAX_IMAGE_EDGE_PX,
  CLIENT_MAX_IMAGES_PER_MESSAGE,
  CLIENT_MAX_RAW_IMAGE_BYTES,
  CLIENT_MAX_UPLOAD_IMAGE_BYTES,
  CLIENT_PASSTHROUGH_MAX_BYTES,
  formatBytesCompact,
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

function encodeCanvasToBlob(
  canvas: HTMLCanvasElement,
  mimeType: string,
  quality: number
): Promise<Blob | null> {
  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), mimeType, quality);
  });
}

/**
 * Optimizes a user-selected/pasted/dropped image in the browser using adaptive
 * high-quality WebP compression before uploading:
 * - Accepts raw files up to 15 MB; targets <= 4 MB output
 * - Passes through <= 512 KiB & <= 2560px screenshots untouched
 * - Keeps original bytes if <= 4 MB and savings < 10%
 */
export async function optimizeImageForUpload(file: File): Promise<OptimizedImageResult> {
  if (!isSupportedImageFile(file)) {
    throw new Error(`Unsupported image "${file.name}". Only PNG, JPEG, and WebP are allowed.`);
  }
  if (file.size === 0) {
    throw new Error(`Image "${file.name}" is empty.`);
  }
  if (file.size > CLIENT_MAX_RAW_IMAGE_BYTES) {
    throw new Error(
      `Image "${file.name}" (${formatBytesCompact(file.size)}) exceeds the 15 MB raw input ceiling.`
    );
  }

  if (typeof createImageBitmap !== "function" || typeof document === "undefined") {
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

  const bitmap = await createImageBitmap(file);
  try {
    const longestEdge = Math.max(bitmap.width, bitmap.height);
    if (file.size <= CLIENT_PASSTHROUGH_MAX_BYTES && longestEdge <= CLIENT_MAX_IMAGE_EDGE_PX) {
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

    let bestBlob: Blob | null = null;
    let outMime = "image/webp";

    for (const step of WEBP_QUALITY_LADDER) {
      const dims = computeScaledDimensions(bitmap.width, bitmap.height, step.maxEdge);
      canvas.width = dims.width;
      canvas.height = dims.height;
      ctx.clearRect(0, 0, dims.width, dims.height);
      ctx.drawImage(bitmap, 0, 0, dims.width, dims.height);

      let blob = await encodeCanvasToBlob(canvas, "image/webp", step.quality);
      let candidateMime = "image/webp";
      if (!blob) {
        blob = await encodeCanvasToBlob(canvas, "image/jpeg", step.quality);
        candidateMime = "image/jpeg";
      }
      if (!blob) {
        continue;
      }
      bestBlob = blob;
      outMime = candidateMime;
      if (blob.size <= CLIENT_MAX_UPLOAD_IMAGE_BYTES) {
        break;
      }
    }

    if (!bestBlob) {
      if (file.size <= CLIENT_MAX_UPLOAD_IMAGE_BYTES) {
        return {
          file,
          originalBytes: file.size,
          optimizedBytes: file.size,
          wasOptimized: false
        };
      }
      throw new Error(`Failed to optimize "${file.name}" below 4 MB.`);
    }

    if (file.size <= CLIENT_MAX_UPLOAD_IMAGE_BYTES && bestBlob.size > file.size * 0.9) {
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

    const outExt = outMime === "image/webp" ? ".webp" : ".jpg";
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
    bitmap.close?.();
  }
}
