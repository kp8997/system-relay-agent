import { useEffect, useId, useRef, useState } from "react";

interface EscapeLayerEntry {
  id: string;
  priority: number;
  order: number;
  onClose: () => void;
}

const activeLayers = new Map<string, EscapeLayerEntry>();
const overlaySubscribers = new Set<() => void>();
let registrationCounter = 0;
let listenerAttached = false;

function notifyOverlaySubscribers(): void {
  for (const listener of overlaySubscribers) {
    listener();
  }
}

function getTopLayer(): EscapeLayerEntry | null {
  let top: EscapeLayerEntry | null = null;
  for (const entry of activeLayers.values()) {
    if (
      !top ||
      entry.priority > top.priority ||
      (entry.priority === top.priority && entry.order > top.order)
    ) {
      top = entry;
    }
  }
  return top;
}

function handleGlobalEscapeKeyDown(event: KeyboardEvent): void {
  if (event.key !== "Escape" || activeLayers.size === 0) {
    return;
  }
  const top = getTopLayer();
  if (!top) {
    return;
  }
  event.preventDefault();
  event.stopImmediatePropagation();
  top.onClose();
}

function ensureGlobalEscapeListener(): void {
  if (listenerAttached || typeof window === "undefined") {
    return;
  }
  window.addEventListener("keydown", handleGlobalEscapeKeyDown, true);
  listenerAttached = true;
}

function maybeTeardownGlobalEscapeListener(): void {
  if (!listenerAttached || activeLayers.size > 0 || typeof window === "undefined") {
    return;
  }
  window.removeEventListener("keydown", handleGlobalEscapeKeyDown, true);
  listenerAttached = false;
}

/**
 * Returns true if the event target is an editable field where single-key
 * shortcuts (`1`-`4`, `Enter`, `+`/`-`) must not intercept typing.
 */
export function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof HTMLElement === "undefined") {
    return false;
  }
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
    return true;
  }
  if (target.isContentEditable || target.closest?.('[contenteditable="true"]')) {
    return true;
  }
  return false;
}

/**
 * Registers a dismissible UI surface on a shared LIFO Escape stack.
 * Pressing Escape closes ONLY the highest-priority (and most recently
 * activated on tie) layer instead of firing competing window listeners.
 */
export function useEscapeLayer(active: boolean, onClose: () => void, priority = 100): void {
  const layerId = useId();
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!active) {
      if (activeLayers.delete(layerId)) {
        maybeTeardownGlobalEscapeListener();
        notifyOverlaySubscribers();
      }
      return;
    }

    ensureGlobalEscapeListener();
    registrationCounter += 1;
    activeLayers.set(layerId, {
      id: layerId,
      priority,
      order: registrationCounter,
      onClose: () => onCloseRef.current()
    });
    notifyOverlaySubscribers();

    return () => {
      activeLayers.delete(layerId);
      maybeTeardownGlobalEscapeListener();
      notifyOverlaySubscribers();
    };
  }, [active, layerId, priority]);
}

function computeHasBlockingOverlay(minPriority: number): boolean {
  for (const entry of activeLayers.values()) {
    if (entry.priority >= minPriority) {
      return true;
    }
  }
  return false;
}

/**
 * Reactively reports whether any overlay layer at or above `minPriority`
 * (default `100`: Drawers, Modals, Lightboxes) is currently open so background
 * action cards suppress single-key hotkeys underneath an open overlay.
 */
export function useHasBlockingOverlay(minPriority = 100): boolean {
  const [hasOverlay, setHasOverlay] = useState(() => computeHasBlockingOverlay(minPriority));

  useEffect(() => {
    const sync = () => {
      setHasOverlay(computeHasBlockingOverlay(minPriority));
    };
    sync();
    overlaySubscribers.add(sync);
    return () => {
      overlaySubscribers.delete(sync);
    };
  }, [minPriority]);

  return hasOverlay;
}
