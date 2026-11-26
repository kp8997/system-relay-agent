import { useCallback, useEffect, useRef, useState } from "react";

const UNPIN_THRESHOLD_PX = 48;
const REPIN_THRESHOLD_PX = 32;

function scheduleFrame(callback: () => void): () => void {
  if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
    const id = window.requestAnimationFrame(callback);
    return () => {
      window.cancelAnimationFrame(id);
    };
  }
  const timer = setTimeout(callback, 0);
  return () => {
    clearTimeout(timer);
  };
}

/**
 * Keeps a scrollable chat timeline pinned to the bottom whenever rendered content
 * resizes (streaming deltas, tool rows, expanded panels, docked decision cards),
 * while respecting intentional user scroll-up gestures.
 */
export function useAutoFollowScroll(resetKey: string | null) {
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const isFollowingRef = useRef<boolean>(true);
  const isProgrammaticScrollRef = useRef<boolean>(false);
  const cancelFramesRef = useRef<(() => void) | null>(null);
  const [showJumpToLatest, setShowJumpToLatest] = useState<boolean>(false);

  const clearScheduledFrames = useCallback(() => {
    if (cancelFramesRef.current) {
      cancelFramesRef.current();
      cancelFramesRef.current = null;
    }
  }, []);

  const scrollToBottomImmediate = useCallback(() => {
    const container = scrollContainerRef.current;
    if (!container) {
      return;
    }
    clearScheduledFrames();
    isProgrammaticScrollRef.current = true;
    container.scrollTop = container.scrollHeight;

    let innerCancel: (() => void) | null = null;
    const outerCancel = scheduleFrame(() => {
      const current = scrollContainerRef.current;
      if (current && isFollowingRef.current) {
        current.scrollTop = current.scrollHeight;
      }
      innerCancel = scheduleFrame(() => {
        isProgrammaticScrollRef.current = false;
      });
    });

    cancelFramesRef.current = () => {
      outerCancel();
      innerCancel?.();
      isProgrammaticScrollRef.current = false;
    };
  }, [clearScheduledFrames]);

  const pinToBottom = useCallback(() => {
    isFollowingRef.current = true;
    setShowJumpToLatest(false);
    scrollToBottomImmediate();
  }, [scrollToBottomImmediate]);

  const jumpToLatest = useCallback(() => {
    pinToBottom();
  }, [pinToBottom]);

  const handleScroll = useCallback(() => {
    if (isProgrammaticScrollRef.current) {
      return;
    }
    const container = scrollContainerRef.current;
    if (!container) {
      return;
    }
    const distanceFromBottom =
      container.scrollHeight - container.scrollTop - container.clientHeight;
    if (distanceFromBottom > UNPIN_THRESHOLD_PX) {
      if (isFollowingRef.current) {
        isFollowingRef.current = false;
      }
      setShowJumpToLatest(true);
    } else if (distanceFromBottom <= REPIN_THRESHOLD_PX) {
      if (!isFollowingRef.current) {
        isFollowingRef.current = true;
      }
      setShowJumpToLatest(false);
    }
  }, []);

  useEffect(() => {
    isFollowingRef.current = true;
    setShowJumpToLatest(false);
    scrollToBottomImmediate();
  }, [resetKey, scrollToBottomImmediate]);

  useEffect(() => {
    const contentEl = contentRef.current;
    if (!contentEl || typeof ResizeObserver === "undefined") {
      return () => {
        clearScheduledFrames();
      };
    }

    const observer = new ResizeObserver(() => {
      if (isFollowingRef.current) {
        scrollToBottomImmediate();
      }
    });
    observer.observe(contentEl);

    return () => {
      observer.disconnect();
      clearScheduledFrames();
    };
  }, [clearScheduledFrames, resetKey, scrollToBottomImmediate]);

  return {
    scrollContainerRef,
    contentRef,
    showJumpToLatest,
    handleScroll,
    jumpToLatest,
    pinToBottom
  };
}
