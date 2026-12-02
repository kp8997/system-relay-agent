export const CHUNK_RELOAD_STORAGE_KEY = "relay:chunk-reload-at";
export const CHUNK_RELOAD_COOLDOWN_MS = 30_000;

export interface ChunkPreloadRecoveryOptions {
  target?: EventTarget;
  reload?: () => void;
  storage?: Pick<Storage, "getItem" | "setItem"> | null;
  now?: () => number;
}

function getSessionStorageSafe(): Storage | null {
  try {
    return typeof window !== "undefined" ? window.sessionStorage : null;
  } catch {
    return null;
  }
}

/**
 * Reloads the page once when Vite fails to fetch a stale hashed chunk after a deploy,
 * guarded by a sessionStorage timestamp so missing chunks never cause a reload loop.
 */
export function installChunkPreloadRecovery(
  options?: ChunkPreloadRecoveryOptions
): () => void {
  const target = options?.target ?? (typeof window !== "undefined" ? window : null);
  if (!target) {
    return () => {};
  }

  const reload = options?.reload ?? (() => window.location.reload());
  const storage = options?.storage !== undefined ? options.storage : getSessionStorageSafe();
  const now = options?.now ?? (() => Date.now());

  const onPreloadError = () => {
    if (!storage) {
      return;
    }
    const currentNow = now();
    try {
      const raw = storage.getItem(CHUNK_RELOAD_STORAGE_KEY);
      const lastAt = raw === null ? Number.NaN : Number(raw);
      if (Number.isFinite(lastAt) && lastAt > 0 && currentNow - lastAt < CHUNK_RELOAD_COOLDOWN_MS) {
        return;
      }
      storage.setItem(CHUNK_RELOAD_STORAGE_KEY, String(currentNow));
    } catch {
      return;
    }
    reload();
  };

  target.addEventListener("vite:preloadError", onPreloadError);
  return () => target.removeEventListener("vite:preloadError", onPreloadError);
}
