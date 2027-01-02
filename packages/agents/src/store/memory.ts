import type { Page } from "@foundry/core/pagination";
import { EVENTS, MemoryEvents } from "@foundry/events/binding";
import { pageAfter } from "@foundry/lib/pagination";
import { ownedEvents } from "@foundry/lib/plain-json";
import { Turns } from "@foundry/lib/turns";
import { SessionRevisionError } from "../errors";
import type { SessionMessage, SessionRecord } from "../schema";
import { validateExpectedRevision } from "./expected-revision";
import type {
  MessagePageQuery,
  SessionStore,
  SessionStoreWrite,
} from "./index";

const REENTRY =
  "MemorySessionStore was called from inside its own transaction; use the view passed to the transaction's work instead";

export class MemorySessionStore implements SessionStore {
  readonly #events = new MemoryEvents("sessions");
  get [EVENTS]() {
    return this.#events.channel;
  }

  readonly #sessions = new Map<string, SessionRecord>();
  readonly #messages = new Map<string, readonly SessionMessage[]>();
  readonly #owners = new Map<string, string>();
  readonly #turns = new Turns(REENTRY);

  commit(write: SessionStoreWrite): Promise<void> {
    let copied: Copied;
    try {
      copied = copyOf(write);
    } catch (error) {
      return Promise.reject(error);
    }
    return this.#turns.run(() => {
      const commit = this.#events.stage(copied.events);
      this.#apply(copied);
      commit();
      return Promise.resolve();
    });
  }

  transaction<T>(work: (view: SessionStore) => Promise<T>): Promise<T> {
    return this.#turns.run(async () => {
      const draft = this.#draft();
      const result = await work(draft);
      this.#adopt(draft);
      draft.#events.apply();
      return result;
    });
  }

  getMessage(id: string): Promise<SessionMessage | null> {
    return this.#turns.run(() => {
      const owner = this.#owners.get(id);
      const message =
        owner === undefined
          ? undefined
          : this.#messages.get(owner)?.find((m) => m.id === id);
      return Promise.resolve(message ? structuredClone(message) : null);
    });
  }

  getMessages(ids: readonly string[]): Promise<SessionMessage[]> {
    return this.#turns.run(() => {
      const found: SessionMessage[] = [];
      const seen = new Set<string>();
      for (const id of ids) {
        if (seen.has(id)) {
          continue;
        }
        seen.add(id);
        const owner = this.#owners.get(id);
        const message =
          owner === undefined
            ? undefined
            : this.#messages.get(owner)?.find((m) => m.id === id);
        if (message !== undefined) {
          found.push(structuredClone(message));
        }
      }
      return Promise.resolve(found);
    });
  }

  getSession(id: string): Promise<SessionRecord | null> {
    return this.#turns.run(() => {
      const session = this.#sessions.get(id);
      return Promise.resolve(session ? structuredClone(session) : null);
    });
  }

  listActiveMessages(sessionId: string): Promise<SessionMessage[]> {
    return this.#turns.run(() => {
      const messages = (this.#messages.get(sessionId) ?? []).filter(
        (m) => m.summarized !== true
      );
      return Promise.resolve(messages.map((m) => structuredClone(m)));
    });
  }

  listMessages(sessionId: string): Promise<SessionMessage[]> {
    return this.#turns.run(() => {
      const messages = this.#messages.get(sessionId) ?? [];
      return Promise.resolve(messages.map((m) => structuredClone(m)));
    });
  }

  listMessagesPage(
    sessionId: string,
    query: MessagePageQuery = {}
  ): Promise<Page<SessionMessage, string>> {
    return this.#turns.run(() => {
      const messages = (this.#messages.get(sessionId) ?? []).filter((message) =>
        matchesMessageQuery(message, query)
      );
      const page = pageAfter(messages, query, (message) => message.id);
      return Promise.resolve({
        ...page,
        items: page.items.map((message) => structuredClone(message)),
      });
    });
  }

  #draft(): MemorySessionStore {
    const draft = new MemorySessionStore();
    draft.#events.inherit(this.#events);
    draft.#adopt(this);
    return draft;
  }

  #adopt(source: MemorySessionStore): void {
    replaceEntries(this.#sessions, source.#sessions);
    replaceEntries(this.#messages, source.#messages);
    replaceEntries(this.#owners, source.#owners);
  }

  #apply({ expectedRevision, messages, sessions }: Copied): void {
    if (expectedRevision !== undefined) {
      this.#checkRevisions(expectedRevision);
    }
    const putSessionIds = this.#putSessions(sessions);
    const touched = this.#putMessages(messages);
    this.#raiseTouched(touched, putSessionIds);
  }

  #checkRevisions(
    expectedRevision: readonly (readonly [string, number | null])[]
  ): void {
    for (const [sessionId, expected] of expectedRevision) {
      const current = this.#sessions.get(sessionId);
      const actual = current === undefined ? null : (current.revision ?? 0);
      if (actual !== expected) {
        throw new SessionRevisionError(sessionId, expected, actual);
      }
    }
  }

  #putSessions(sessions: readonly SessionRecord[]): ReadonlySet<string> {
    const unique = new Map<string, SessionRecord>();
    for (const session of sessions) {
      unique.set(session.id, session);
    }
    for (const [id, session] of unique) {
      const existing = this.#sessions.get(id);
      this.#sessions.set(
        id,
        existing === undefined
          ? session
          : {
              ...session,
              revision: Math.max(
                session.revision ?? 0,
                (existing.revision ?? 0) + 1
              ),
            }
      );
    }
    return new Set(unique.keys());
  }

  #putMessages(messages: readonly SessionMessage[]): ReadonlySet<string> {
    const touched = new Set<string>();
    for (const message of messages) {
      const previousOwner = this.#owners.get(message.id);
      if (previousOwner !== undefined && previousOwner !== message.sessionId) {
        touched.add(previousOwner);
      }
      touched.add(message.sessionId);
      this.#put(message);
    }
    return touched;
  }

  #raiseTouched(
    touched: ReadonlySet<string>,
    putSessionIds: ReadonlySet<string>
  ): void {
    for (const sessionId of touched) {
      if (putSessionIds.has(sessionId)) {
        continue;
      }
      const existing = this.#sessions.get(sessionId);
      if (existing !== undefined) {
        this.#sessions.set(sessionId, {
          ...existing,
          revision: (existing.revision ?? 0) + 1,
        });
      }
    }
  }

  #put(message: SessionMessage): void {
    const owner = this.#owners.get(message.id);
    if (owner !== undefined && owner !== message.sessionId) {
      this.#messages.set(
        owner,
        (this.#messages.get(owner) ?? []).filter((m) => m.id !== message.id)
      );
    }
    const bucket = this.#messages.get(message.sessionId) ?? [];
    const index =
      owner === message.sessionId
        ? bucket.findIndex((m) => m.id === message.id)
        : -1;
    this.#messages.set(
      message.sessionId,
      index === -1
        ? [...bucket, message]
        : bucket.map((m, i) => (i === index ? message : m))
    );
    this.#owners.set(message.id, message.sessionId);
  }
}

interface Copied {
  readonly events: SessionStoreWrite["events"];
  readonly expectedRevision?: readonly (readonly [string, number | null])[];
  readonly messages: readonly SessionMessage[];
  readonly sessions: readonly SessionRecord[];
}

function copyOf(write: SessionStoreWrite): Copied {
  const events = ownedEvents<import("../schema").SessionChangeEvent>(
    write.events
  );
  const expectedRevision =
    write.expectedRevision === undefined
      ? undefined
      : Object.entries(validateExpectedRevision(write.expectedRevision));
  return {
    ...(expectedRevision === undefined ? {} : { expectedRevision }),
    events,
    messages: (write.putMessages ?? []).map((m) => structuredClone(m)),
    sessions: (write.putSessions ?? []).map((s) => structuredClone(s)),
  };
}

function matchesMessageQuery(
  message: SessionMessage,
  query: MessagePageQuery
): boolean {
  if (query.role !== undefined && message.role !== query.role) {
    return false;
  }
  if (
    query.summarized !== undefined &&
    Boolean(message.summarized) !== query.summarized
  ) {
    return false;
  }
  return true;
}

function replaceEntries<K, V>(target: Map<K, V>, source: ReadonlyMap<K, V>) {
  const entries = [...source];
  target.clear();
  for (const [key, value] of entries) {
    target.set(key, value);
  }
}
