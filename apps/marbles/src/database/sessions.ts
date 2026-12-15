import type { SessionMessage, SessionRecord } from "@foundry/agents/session";
import type {
  MessagePageQuery,
  SessionStore,
  SessionStoreWrite,
} from "@foundry/agents/store";
import type {
  MessageTally,
  SessionTransaction,
} from "@foundry/agents/store/sqlite";
import {
  capturedSessionWrite,
  SqliteSessionStore,
} from "@foundry/agents/store/sqlite";
import { agentSessions } from "@foundry/agents/store/tables";
import type { Page } from "@foundry/core/pagination";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { busyError } from "~/database/busy";
import { ChangeRecorder } from "~/database/changes";
import { batches, inList } from "~/database/lists";
import {
  recordResourceChanges,
  withCommitEffects,
} from "~/database/resource-changes";
import { marblesSessionRevisions } from "~/database/tables";
import type { StoreDatabase } from "~/database/types";
import { SESSIONS, sourceKey } from "~/lib/events/source";
import type { ListedSessionStore, SessionStamp } from "~/lib/usage/evidence";

export interface DatabaseSessionStoreOptions {
  readonly changes?: ChangeRecorder;
  readonly database: StoreDatabase;
  readonly scope: string;
}

const SESSIONS_KEY = sourceKey(SESSIONS) ?? "sessions";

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
      database: withCommitEffects(database),
      onCommit: async (transaction, write) => {
        const sessionIds = new Set<string>(
          (write.putSessions ?? []).map((session) => session.id)
        );
        const messageOnly = new Set<string>(
          (write.putMessages ?? [])
            .map((message) => message.sessionId)
            .filter((id) => !sessionIds.has(id))
        );
        if (messageOnly.size > 0) {
          const existing = await transaction
            .select({ id: agentSessions.id })
            .from(agentSessions)
            .where(
              and(
                eq(agentSessions.scope, scope),
                inList(agentSessions.id, [...messageOnly])
              )
            );
          for (const row of existing) {
            sessionIds.add(row.id);
          }
        }
        await recordResourceChanges(
          transaction,
          [...sessionIds].map((id) => ({
            id,
            kind: "session" as const,
            removed: false,
            workspaceId: scope,
          }))
        );
        await raiseRevisions(transaction, scope, write);
        await changes.record(transaction, SESSIONS_KEY, write.events);
      },
      scope,
    });
  }

  commit(write: SessionStoreWrite): Promise<void> {
    return asMarbles(() =>
      committing(
        write,
        (owned) =>
          this.#store.transaction((view) => withLeftSessions(view, owned)),
        (plain) => this.#store.commit(plain)
      )
    );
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
          id: marblesSessionRevisions.sessionId,
          revision: marblesSessionRevisions.revision,
        })
        .from(marblesSessionRevisions)
        .where(eq(marblesSessionRevisions.scope, this.#scope))
        .orderBy(asc(marblesSessionRevisions.sessionId));
      return rows.map((row) => ({ id: row.id, stamp: String(row.revision) }));
    });
  }

  transaction<T>(work: (view: SessionStore) => Promise<T>): Promise<T> {
    return asMarbles(() =>
      this.#store.transaction((view) => work(raisingLeft(view)))
    );
  }
}

function committing(
  write: SessionStoreWrite,
  commit: (owned: SessionStoreWrite) => Promise<void>,
  plain: (owned: SessionStoreWrite) => Promise<void>
): Promise<void> {
  let owned: SessionStoreWrite;
  try {
    owned = capturedSessionWrite(write);
  } catch (error) {
    return Promise.reject(error);
  }
  return (owned.putMessages ?? []).length === 0 ? plain(owned) : commit(owned);
}

function raisingLeft(view: SessionStore): SessionStore {
  const store: SessionStore = {
    commit: (write) =>
      committing(
        write,
        (owned) =>
          view.transaction === undefined
            ? withLeftSessions(view, owned)
            : view.transaction((inner) => withLeftSessions(inner, owned)),
        (plain) => view.commit(plain)
      ),
    getMessage: (id) => view.getMessage(id),
    getSession: (id) => view.getSession(id),
    listMessages: (sessionId) => view.listMessages(sessionId),
    transaction: (work) =>
      view.transaction === undefined
        ? work(raisingLeft(view))
        : view.transaction((inner) => work(raisingLeft(inner))),
  };
  const { getMessages, listActiveMessages, listMessagesPage } = view;
  if (getMessages !== undefined) {
    store.getMessages = (ids) => getMessages.call(view, ids);
  }
  if (listActiveMessages !== undefined) {
    store.listActiveMessages = (sessionId) =>
      listActiveMessages.call(view, sessionId);
  }
  if (listMessagesPage !== undefined) {
    store.listMessagesPage = (sessionId, query) =>
      listMessagesPage.call(view, sessionId, query);
  }
  return store;
}

async function withLeftSessions(
  view: SessionStore,
  write: SessionStoreWrite
): Promise<void> {
  const put = new Set((write.putSessions ?? []).map((session) => session.id));
  const messages = write.putMessages ?? [];
  const existing = await existingMessagesById(
    view,
    messages.map((message) => message.id)
  );
  const left = new Set<string>();
  for (const message of messages) {
    const filed = existing.get(message.id);
    if (
      filed !== undefined &&
      filed.sessionId !== message.sessionId &&
      !put.has(filed.sessionId)
    ) {
      left.add(filed.sessionId);
    }
  }
  const again: SessionRecord[] = [];
  for (const id of left) {
    const record = await view.getSession(id);
    if (record !== null) {
      again.push(record);
    }
  }
  await view.commit(
    again.length === 0
      ? write
      : { ...write, putSessions: [...(write.putSessions ?? []), ...again] }
  );
}

async function existingMessagesById(
  view: SessionStore,
  ids: readonly string[]
): Promise<Map<string, SessionMessage>> {
  const byId = new Map<string, SessionMessage>();
  if (ids.length === 0) {
    return byId;
  }
  if (view.getMessages !== undefined) {
    for (const message of await view.getMessages(ids)) {
      byId.set(message.id, message);
    }
    return byId;
  }
  for (const id of new Set(ids)) {
    const filed = await view.getMessage(id);
    if (filed !== null) {
      byId.set(filed.id, filed);
    }
  }
  return byId;
}

async function raiseRevisions(
  transaction: SessionTransaction,
  scope: string,
  write: SessionStoreWrite
): Promise<void> {
  const put = new Set((write.putSessions ?? []).map((session) => session.id));
  const rows = [...put].map((sessionId) => ({ revision: 1, scope, sessionId }));
  for (const batch of batches(rows)) {
    await transaction
      .insert(marblesSessionRevisions)
      .values(batch)
      .onConflictDoUpdate({
        set: { revision: raised },
        target: [
          marblesSessionRevisions.scope,
          marblesSessionRevisions.sessionId,
        ],
      });
  }
  const touched = new Set(
    (write.putMessages ?? [])
      .map((message) => message.sessionId)
      .filter((sessionId) => !put.has(sessionId))
  );
  for (const batch of batches([...touched])) {
    await transaction
      .update(marblesSessionRevisions)
      .set({ revision: raised })
      .where(
        and(
          eq(marblesSessionRevisions.scope, scope),
          inArray(marblesSessionRevisions.sessionId, batch)
        )
      );
  }
}

const raised = sql`${marblesSessionRevisions.revision} + 1`;

async function asMarbles<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    throw busyError(error) ?? error;
  }
}
