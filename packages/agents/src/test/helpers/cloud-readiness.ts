import type { TurnLease } from "../../harness/turn-gate";
import type { SessionStore } from "../../store";
import type { MemorySessionStore } from "../../store/memory";

export function spyStore(inner: MemorySessionStore) {
  const calls = {
    listActiveMessages: 0,
    listMessages: 0,
    listMessagesPage: 0,
  };
  const store: SessionStore = {
    commit: (write) => inner.commit(write),
    getMessage: (id) => inner.getMessage(id),
    getMessages: (ids) => inner.getMessages(ids),
    getSession: (id) => inner.getSession(id),
    listActiveMessages: (sessionId) => {
      calls.listActiveMessages += 1;
      return inner.listActiveMessages(sessionId);
    },
    listMessages: (sessionId) => {
      calls.listMessages += 1;
      return inner.listMessages(sessionId);
    },
    listMessagesPage: (sessionId, query) => {
      calls.listMessagesPage += 1;
      return inner.listMessagesPage(sessionId, query);
    },
    transaction: (work) => inner.transaction(work),
  };
  return { calls, store };
}

export function nonTransactionalStore(inner: MemorySessionStore): SessionStore {
  return {
    commit: (write) => inner.commit(write),
    getMessage: (id) => inner.getMessage(id),
    getMessages: (ids) => inner.getMessages(ids),
    getSession: (id) => inner.getSession(id),
    listActiveMessages: (sessionId) => inner.listActiveMessages(sessionId),
    listMessages: (sessionId) => inner.listMessages(sessionId),
    listMessagesPage: (sessionId, query) =>
      inner.listMessagesPage(sessionId, query),
  };
}

export function createMemoryTurnLease(): TurnLease & {
  readonly activeSessions: Set<string>;
  readonly acquires: string[];
  readonly releases: string[];
} {
  const activeSessions = new Set<string>();
  const acquires: string[] = [];
  const releases: string[] = [];
  return {
    acquire({ sessionId }) {
      if (activeSessions.has(sessionId)) {
        return Promise.reject(
          new Error(`Turn lease already held for session "${sessionId}"`)
        );
      }
      activeSessions.add(sessionId);
      acquires.push(sessionId);
      let released = false;
      return Promise.resolve({
        release() {
          if (!released) {
            released = true;
            activeSessions.delete(sessionId);
            releases.push(sessionId);
          }
          return Promise.resolve();
        },
      });
    },
    acquires,
    activeSessions,
    releases,
  };
}
