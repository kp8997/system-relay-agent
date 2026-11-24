const DEFAULT_DB_NAME = "system-relay-agent";
const DB_VERSION = 1;
const META_STORE = "meta";
const CURSORS_STORE = "cursors";
const ACTIVE_SESSION_KEY = "activeSessionId";

export interface CursorStore {
  getActiveSessionId(): Promise<string | null>;
  setActiveSessionId(sessionId: string | null): Promise<void>;
  getLastEventId(sessionId: string): Promise<number>;
  setLastEventId(sessionId: string, eventId: number): Promise<void>;
}

interface MetaRecord {
  key: string;
  value: string | null;
}

interface CursorRecord {
  sessionId: string;
  lastEventId: number;
}

interface ManagedCursorStore extends CursorStore {
  close(): void;
}

function idbRequestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed"));
  });
}

function openCursorDatabase(dbName: string): Promise<IDBDatabase> {
  const factory = globalThis.indexedDB;
  if (!factory) {
    return Promise.reject(new Error("IndexedDB is unavailable"));
  }
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = factory.open(dbName, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(META_STORE)) {
        db.createObjectStore(META_STORE, { keyPath: "key" });
      }
      if (!db.objectStoreNames.contains(CURSORS_STORE)) {
        db.createObjectStore(CURSORS_STORE, { keyPath: "sessionId" });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Failed to open IndexedDB"));
    request.onblocked = () => reject(new Error("IndexedDB open blocked"));
  });
}

function createManagedCursorStore(dbName = DEFAULT_DB_NAME): ManagedCursorStore {
  let memoryActiveSessionId: string | null = null;
  const memoryCursors = new Map<string, number>();
  let dbPromise: Promise<IDBDatabase> | null = null;
  let openDb: IDBDatabase | null = null;
  let idbDisabled = typeof globalThis.indexedDB === "undefined";

  const getDatabase = async (): Promise<IDBDatabase | null> => {
    if (idbDisabled || typeof globalThis.indexedDB === "undefined") {
      return null;
    }
    if (openDb) {
      return openDb;
    }
    if (!dbPromise) {
      dbPromise = openCursorDatabase(dbName)
        .then((db) => {
          openDb = db;
          db.onclose = () => {
            if (openDb === db) {
              openDb = null;
              dbPromise = null;
            }
          };
          return db;
        })
        .catch(() => {
          idbDisabled = true;
          dbPromise = null;
          return null as unknown as IDBDatabase;
        });
    }
    const db = await dbPromise;
    return db ?? null;
  };

  return {
    async getActiveSessionId(): Promise<string | null> {
      const db = await getDatabase();
      if (!db) {
        return memoryActiveSessionId;
      }
      try {
        const tx = db.transaction(META_STORE, "readonly");
        const store = tx.objectStore(META_STORE);
        const record = (await idbRequestToPromise(
          store.get(ACTIVE_SESSION_KEY)
        )) as MetaRecord | undefined;
        const value = typeof record?.value === "string" ? record.value : null;
        memoryActiveSessionId = value;
        return value;
      } catch {
        return memoryActiveSessionId;
      }
    },

    async setActiveSessionId(sessionId: string | null): Promise<void> {
      memoryActiveSessionId = sessionId;
      const db = await getDatabase();
      if (!db) {
        return;
      }
      try {
        const tx = db.transaction(META_STORE, "readwrite");
        const store = tx.objectStore(META_STORE);
        if (sessionId === null) {
          await idbRequestToPromise(store.delete(ACTIVE_SESSION_KEY));
        } else {
          await idbRequestToPromise(store.put({ key: ACTIVE_SESSION_KEY, value: sessionId }));
        }
      } catch {
        // Memory fallback already updated.
      }
    },

    async getLastEventId(sessionId: string): Promise<number> {
      const memValue = memoryCursors.get(sessionId) ?? 0;
      const db = await getDatabase();
      if (!db) {
        return memValue;
      }
      try {
        const tx = db.transaction(CURSORS_STORE, "readonly");
        const store = tx.objectStore(CURSORS_STORE);
        const record = (await idbRequestToPromise(
          store.get(sessionId)
        )) as CursorRecord | undefined;
        const stored =
          record && Number.isSafeInteger(record.lastEventId) && record.lastEventId >= 0
            ? record.lastEventId
            : 0;
        const merged = Math.max(memValue, stored);
        if (merged > 0) {
          memoryCursors.set(sessionId, merged);
        }
        return merged;
      } catch {
        return memValue;
      }
    },

    async setLastEventId(sessionId: string, eventId: number): Promise<void> {
      if (!Number.isFinite(eventId) || eventId < 0) {
        return;
      }
      const normalized = Math.floor(eventId);
      const currentMem = memoryCursors.get(sessionId) ?? 0;
      let nextValue = Math.max(currentMem, normalized);
      if (nextValue > 0) {
        memoryCursors.set(sessionId, nextValue);
      }

      const db = await getDatabase();
      if (!db) {
        return;
      }
      try {
        const tx = db.transaction(CURSORS_STORE, "readwrite");
        const store = tx.objectStore(CURSORS_STORE);
        const existing = (await idbRequestToPromise(
          store.get(sessionId)
        )) as CursorRecord | undefined;
        const stored =
          existing && Number.isSafeInteger(existing.lastEventId) && existing.lastEventId >= 0
            ? existing.lastEventId
            : 0;
        nextValue = Math.max(nextValue, stored);
        memoryCursors.set(sessionId, nextValue);
        if (nextValue > stored) {
          await idbRequestToPromise(store.put({ sessionId, lastEventId: nextValue }));
        }
      } catch {
        // Memory fallback already updated.
      }
    },

    close(): void {
      if (openDb) {
        try {
          openDb.close();
        } catch {
          // Ignore close errors.
        }
        openDb = null;
      }
      dbPromise = null;
    }
  };
}

export function createIndexedDbCursorStore(dbName = DEFAULT_DB_NAME): CursorStore {
  return createManagedCursorStore(dbName);
}

let singletonStore: ManagedCursorStore | null = null;

export function getCursorStore(): CursorStore {
  if (!singletonStore) {
    singletonStore = createManagedCursorStore();
  }
  return singletonStore;
}

export function resetCursorStoreForTests(): void {
  if (singletonStore) {
    singletonStore.close();
    singletonStore = null;
  }
}
