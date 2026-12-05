import { useCallback, useState } from "react";

/** Marks the session message list whose inline images form one lightbox gallery. */
export const SESSION_IMAGES_ATTR = "data-session-images";
/** Marks an image trigger button; its value is the image URL. */
export const GALLERY_SRC_ATTR = "data-gallery-src";
export const GALLERY_ALT_ATTR = "data-gallery-alt";

export interface GalleryImage {
  src: string;
  alt: string;
}

/**
 * Collect every gallery image in the session (document order) that contains `trigger`.
 * Falls back to an empty list when the trigger is not inside a session message list.
 */
export function collectSessionImages(trigger: Element | null): GalleryImage[] {
  const root = trigger?.closest(`[${SESSION_IMAGES_ATTR}]`);
  if (!root) {
    return [];
  }
  const images: GalleryImage[] = [];
  root.querySelectorAll<HTMLElement>(`[${GALLERY_SRC_ATTR}]`).forEach((el) => {
    const src = el.getAttribute(GALLERY_SRC_ATTR);
    if (src) {
      images.push({ src, alt: el.getAttribute(GALLERY_ALT_ATTR) ?? "" });
    }
  });
  return images;
}

export interface ImageGallery {
  current: GalleryImage | null;
  position: { index: number; total: number } | null;
  open: (target: GalleryImage, trigger?: Element | null) => void;
  close: () => void;
  prev: (() => void) | undefined;
  next: (() => void) | undefined;
}

/** Lightbox state that can step through all images of the surrounding session. */
export function useImageGallery(): ImageGallery {
  const [state, setState] = useState<{ items: GalleryImage[]; index: number } | null>(null);

  const open = useCallback((target: GalleryImage, trigger?: Element | null) => {
    const items = collectSessionImages(trigger ?? null);
    const index = items.findIndex((item) => item.src === target.src);
    setState(index >= 0 ? { items, index } : { items: [target], index: 0 });
  }, []);
  const close = useCallback(() => setState(null), []);

  const total = state?.items.length ?? 0;
  const index = state?.index ?? 0;
  const step = (delta: number) =>
    setState((prev) =>
      prev ? { ...prev, index: Math.min(prev.items.length - 1, Math.max(0, prev.index + delta)) } : prev
    );

  return {
    current: state ? (state.items[index] ?? null) : null,
    position: state && total > 1 ? { index, total } : null,
    open,
    close,
    prev: state && index > 0 ? () => step(-1) : undefined,
    next: state && index < total - 1 ? () => step(1) : undefined
  };
}
