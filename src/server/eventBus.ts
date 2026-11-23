import type { SessionEvent } from "../shared/chat.js";

export type SessionEventListener = (event: SessionEvent) => void;

export interface SessionEventBus {
  subscribe(sessionId: string, listener: SessionEventListener): () => void;
  publish(sessionId: string, event: SessionEvent): void;
  listenerCount(sessionId: string): number;
}

export function createSessionEventBus(): SessionEventBus {
  const listenersBySession = new Map<string, Set<SessionEventListener>>();

  return {
    subscribe(sessionId: string, listener: SessionEventListener): () => void {
      let listeners = listenersBySession.get(sessionId);
      if (!listeners) {
        listeners = new Set();
        listenersBySession.set(sessionId, listeners);
      }
      listeners.add(listener);

      return () => {
        const current = listenersBySession.get(sessionId);
        if (!current) {
          return;
        }
        current.delete(listener);
        if (current.size === 0) {
          listenersBySession.delete(sessionId);
        }
      };
    },
    publish(sessionId: string, event: SessionEvent): void {
      const listeners = listenersBySession.get(sessionId);
      if (!listeners) {
        return;
      }
      for (const listener of [...listeners]) {
        listener(event);
      }
    },
    listenerCount(sessionId: string): number {
      return listenersBySession.get(sessionId)?.size ?? 0;
    }
  };
}
