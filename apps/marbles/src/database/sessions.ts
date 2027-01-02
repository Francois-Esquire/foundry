import type { SessionMessage, SessionRecord } from "@foundry/agents/session";
import type {
  MessagePageQuery,
  SessionStore,
  SessionStoreWrite,
} from "@foundry/agents/store";
import type { MessageTally } from "@foundry/agents/store/sqlite";
import { SqliteSessionStore } from "@foundry/agents/store/sqlite";
import { agentSessions } from "@foundry/agents/store/tables";
import type { Page } from "@foundry/core/pagination";
import { asc, eq } from "drizzle-orm";
import { busyError } from "~/database/busy";
import { ChangeRecorder } from "~/database/changes";

import type { StoreDatabase } from "~/database/types";
import type { ListedSessionStore, SessionStamp } from "~/lib/usage/evidence";

export interface DatabaseSessionStoreOptions {
  readonly changes?: ChangeRecorder;
  readonly database: StoreDatabase;
  readonly scope: string;
}

export class DatabaseSessionStore implements ListedSessionStore {
  readonly #database: StoreDatabase;
  readonly #scope: string;
  readonly #store: SqliteSessionStore;

  constructor(options: DatabaseSessionStoreOptions) {
    const { database, scope } = options;
    const changes = options.changes ?? new ChangeRecorder(scope);
    this.#database = database;
    this.#scope = scope;
    this.#store = new SqliteSessionStore({
      database,
      events: changes.bind(database),
      scope,
    });
  }

  commit(write: SessionStoreWrite): Promise<void> {
    return asMarbles(() => this.#store.commit(write));
  }

  getMessage(id: string): Promise<SessionMessage | null> {
    return asMarbles(() => this.#store.getMessage(id));
  }

  getMessages(ids: readonly string[]): Promise<SessionMessage[]> {
    return asMarbles(() => this.#store.getMessages(ids));
  }

  getSession(id: string): Promise<SessionRecord | null> {
    return asMarbles(() => this.#store.getSession(id));
  }

  listActiveMessages(sessionId: string): Promise<SessionMessage[]> {
    return asMarbles(() => this.#store.listActiveMessages(sessionId));
  }

  listMessages(sessionId: string): Promise<SessionMessage[]> {
    return asMarbles(() => this.#store.listMessages(sessionId));
  }

  listMessagesPage(
    sessionId: string,
    query?: MessagePageQuery
  ): Promise<Page<SessionMessage, string>> {
    return asMarbles(() => this.#store.listMessagesPage(sessionId, query));
  }

  getSessions(ids: readonly string[]): Promise<SessionRecord[]> {
    return asMarbles(() => this.#store.getSessions(ids));
  }

  messageTallies(
    sessionIds: readonly string[]
  ): Promise<Map<string, MessageTally>> {
    return asMarbles(() => this.#store.messageTallies(sessionIds));
  }

  stamps(): Promise<readonly SessionStamp[]> {
    return asMarbles(async () => {
      const rows = await this.#database
        .select({
          id: agentSessions.id,
          revision: agentSessions.revision,
        })
        .from(agentSessions)
        .where(eq(agentSessions.scope, this.#scope))
        .orderBy(asc(agentSessions.id));
      return rows.map((row) => ({
        id: row.id,
        stamp: String(row.revision ?? 0),
      }));
    });
  }

  transaction<T>(work: (view: SessionStore) => Promise<T>): Promise<T> {
    return asMarbles(() => this.#store.transaction(work));
  }
}

async function asMarbles<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    throw busyError(error) ?? error;
  }
}
