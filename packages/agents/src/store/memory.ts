import type { Page } from "@foundry/core/pagination";
import { pageAfter } from "@foundry/lib/pagination";
import { ownedEvents } from "@foundry/lib/plain-json";
import { Turns } from "@foundry/lib/turns";
import { SessionRevisionError } from "../errors";
import type { SessionMessage, SessionRecord } from "../schema";
import type {
  MessagePageQuery,
  SessionStore,
  SessionStoreWrite,
} from "./index";

const REENTRY =
  "MemorySessionStore was called from inside its own transaction; use the view passed to the transaction's work instead";

export class MemorySessionStore implements SessionStore {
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
      this.#apply(copied);
      return Promise.resolve();
    });
  }

  transaction<T>(work: (view: SessionStore) => Promise<T>): Promise<T> {
    return this.#turns.run(async () => {
      const draft = this.#draft();
      const result = await work(draft);
      this.#adopt(draft);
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
      for (const [sessionId, expected] of expectedRevision) {
        const current = this.#sessions.get(sessionId);
        const actual = current === undefined ? null : (current.revision ?? 0);
        if (actual !== expected) {
          throw new SessionRevisionError(sessionId, expected, actual);
        }
      }
    }
    for (const session of sessions) {
      this.#sessions.set(session.id, session);
    }
    for (const message of messages) {
      this.#put(message);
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
  readonly expectedRevision?: readonly (readonly [string, number | null])[];
  readonly messages: readonly SessionMessage[];
  readonly sessions: readonly SessionRecord[];
}

function copyOf(write: SessionStoreWrite): Copied {
  ownedEvents(write.events);
  const expectedRevision = copyExpectedRevision(write.expectedRevision);
  return {
    ...(expectedRevision === undefined ? {} : { expectedRevision }),
    messages: (write.putMessages ?? []).map((m) => structuredClone(m)),
    sessions: (write.putSessions ?? []).map((s) => structuredClone(s)),
  };
}

function copyExpectedRevision(
  expected: SessionStoreWrite["expectedRevision"]
): readonly (readonly [string, number | null])[] | undefined {
  if (expected === undefined) {
    return undefined;
  }
  const entries: [string, number | null][] = [];
  for (const [sessionId, revision] of Object.entries(expected)) {
    if (
      revision !== null &&
      (typeof revision !== "number" ||
        !Number.isSafeInteger(revision) ||
        revision < 0)
    ) {
      throw new RangeError(
        `expectedRevision[${JSON.stringify(sessionId)}] must be null or a non-negative safe integer`
      );
    }
    entries.push([sessionId, revision]);
  }
  return entries;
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
