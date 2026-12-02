// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CHUNK_RELOAD_COOLDOWN_MS,
  CHUNK_RELOAD_STORAGE_KEY,
  installChunkPreloadRecovery
} from "../chunkReload.js";

function createMemoryStorage(): Pick<Storage, "getItem" | "setItem"> & {
  data: Map<string, string>;
} {
  const data = new Map<string, string>();
  return {
    data,
    getItem(key) {
      return data.get(key) ?? null;
    },
    setItem(key, value) {
      data.set(key, value);
    }
  };
}

describe("installChunkPreloadRecovery", () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  it("reloads once on first vite:preloadError and records timestamp", () => {
    const storage = createMemoryStorage();
    const reload = vi.fn();

    cleanups.push(
      installChunkPreloadRecovery({
        storage,
        reload,
        now: () => 1_000_000
      })
    );

    const event = new Event("vite:preloadError", { cancelable: true });
    window.dispatchEvent(event);

    expect(reload).toHaveBeenCalledTimes(1);
    expect(storage.getItem(CHUNK_RELOAD_STORAGE_KEY)).toBe("1000000");
    expect(event.defaultPrevented).toBe(false);
  });

  it("does not reload again within the 30s cooldown", () => {
    const storage = createMemoryStorage();
    const reload = vi.fn();
    let currentTime = 1_000_000;

    cleanups.push(
      installChunkPreloadRecovery({
        storage,
        reload,
        now: () => currentTime
      })
    );

    window.dispatchEvent(new Event("vite:preloadError"));
    expect(reload).toHaveBeenCalledTimes(1);

    currentTime += CHUNK_RELOAD_COOLDOWN_MS - 1;
    window.dispatchEvent(new Event("vite:preloadError"));
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("reloads again after the 30s cooldown elapses", () => {
    const storage = createMemoryStorage();
    const reload = vi.fn();
    let currentTime = 1_000_000;

    cleanups.push(
      installChunkPreloadRecovery({
        storage,
        reload,
        now: () => currentTime
      })
    );

    window.dispatchEvent(new Event("vite:preloadError"));
    expect(reload).toHaveBeenCalledTimes(1);

    currentTime += CHUNK_RELOAD_COOLDOWN_MS;
    window.dispatchEvent(new Event("vite:preloadError"));
    expect(reload).toHaveBeenCalledTimes(2);
    expect(storage.getItem(CHUNK_RELOAD_STORAGE_KEY)).toBe(
      String(1_000_000 + CHUNK_RELOAD_COOLDOWN_MS)
    );
  });

  it("skips reload when storage is null or throws", () => {
    const reload = vi.fn();
    cleanups.push(
      installChunkPreloadRecovery({
        storage: null,
        reload,
        now: () => 1_000_000
      })
    );
    window.dispatchEvent(new Event("vite:preloadError"));
    expect(reload).not.toHaveBeenCalled();

    const throwingGetStorage: Pick<Storage, "getItem" | "setItem"> = {
      getItem() {
        throw new Error("SecurityError");
      },
      setItem() {}
    };
    cleanups.push(
      installChunkPreloadRecovery({
        storage: throwingGetStorage,
        reload,
        now: () => 1_000_000
      })
    );
    window.dispatchEvent(new Event("vite:preloadError"));
    expect(reload).not.toHaveBeenCalled();

    const throwingSetStorage: Pick<Storage, "getItem" | "setItem"> = {
      getItem() {
        return null;
      },
      setItem() {
        throw new Error("QuotaExceededError");
      }
    };
    cleanups.push(
      installChunkPreloadRecovery({
        storage: throwingSetStorage,
        reload,
        now: () => 1_000_000
      })
    );
    window.dispatchEvent(new Event("vite:preloadError"));
    expect(reload).not.toHaveBeenCalled();
  });

  it("detaches the listener when the cleanup function is called", () => {
    const storage = createMemoryStorage();
    const reload = vi.fn();

    const cleanup = installChunkPreloadRecovery({
      storage,
      reload,
      now: () => 1_000_000
    });
    cleanup();

    window.dispatchEvent(new Event("vite:preloadError"));
    expect(reload).not.toHaveBeenCalled();
  });
});
