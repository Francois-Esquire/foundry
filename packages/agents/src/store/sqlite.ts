import type { Page } from "@foundry/core/pagination";
import { EVENTS, type EventRecorder } from "@foundry/events/binding";
import { SqliteEvents } from "@foundry/events/binding/sqlite";
import { pageFromRows, pageLimit } from "@foundry/lib/pagination";
import {
  assertScope,
  replacing,
  resolveMaxParameters,
  rowBatches,
  type SqliteDatabase,
  type SqliteTransaction,
  storableText,
  withCommitEffects,
} from "@foundry/lib/sqlite";
import { Turns } from "@foundry/lib/turns";
import type { SQL } from "drizzle-orm";
import {
  and,
  desc,
  eq,
  getTableColumns,
  gt,
  inArray,
  isNull,
  or,
  sql,
} from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";

import { SessionRevisionError } from "../errors";
import type { SessionMessage, SessionRecord } from "../schema";
import type {
  MessagePageQuery,
  SessionStore,
  SessionStoreWrite,
} from "./index";
import type { SessionRow, UnplacedMessageRow } from "./sqlite/rows";
import { captured, messageOf, owned, sessionOf } from "./sqlite/rows";
import { agentMessages, agentSessions } from "./tables";

export type SessionDatabase = SqliteDatabase;

export interface MessageTally {
  readonly messages: number;
  readonly summarized: boolean;
}

export type SessionTransaction = SqliteTransaction;

export interface SqliteSessionStoreOptions {
  readonly database: SessionDatabase;
  readonly events?: EventRecorder;
  readonly maxParameters?: number;
  readonly onCommit?: (
    transaction: SessionTransaction,
    write: SessionStoreWrite
  ) => Promise<void>;
  readonly scope: string;
  readonly [EVENTS]?: SqliteEvents;
}

export function capturedSessionWrite(
  write: SessionStoreWrite
): SessionStoreWrite {
  return captured(write);
}

function raw(column: SQLiteColumn): SQL<unknown> {
  return sql<unknown>`${column}`;
}

const sessionColumns = {
  createdAt: raw(agentSessions.createdAt),
  id: agentSessions.id,
  parentMessageId: raw(agentSessions.parentMessageId),
  parentSessionId: raw(agentSessions.parentSessionId),
  recursionDepth: raw(agentSessions.recursionDepth),
  revision: raw(agentSessions.revision),
  status: raw(agentSessions.status),
  title: raw(agentSessions.title),
  updatedAt: raw(agentSessions.updatedAt),
};

const messageColumns = {
  createdAt: raw(agentMessages.createdAt),
  id: agentMessages.id,
  metadata: raw(agentMessages.metadata),
  parts: raw(agentMessages.parts),
  role: raw(agentMessages.role),
  sessionId: agentMessages.sessionId,
  status: raw(agentMessages.status),
  summarized: raw(agentMessages.summarized),
  updatedAt: raw(agentMessages.updatedAt),
};

const placementColumns = {
  id: agentMessages.id,
  position: agentMessages.position,
  sessionId: agentMessages.sessionId,
};

const replaceSession = {
  ...replacing(getTableColumns(agentSessions), [
    agentSessions.scope,
    agentSessions.id,
  ]),
  revision: sql<number>`max(coalesce(excluded.revision, 0), coalesce(${agentSessions.revision}, 0) + 1)`,
};
const replaceMessage = replacing(getTableColumns(agentMessages), [
  agentMessages.scope,
  agentMessages.id,
]);

const REENTRY =
  "SqliteSessionStore was called from inside its own transaction or onCommit hook; use the view passed to the transaction's work, or the transaction passed to onCommit, instead";

export class SqliteSessionStore implements SessionStore {
  readonly [EVENTS]: SqliteEvents;
  readonly #database: SessionDatabase;
  readonly #maxParameters: number;
  readonly #scope: string;
  readonly #onCommit: SqliteSessionStoreOptions["onCommit"];
  readonly #turns = new Turns(REENTRY);

  constructor(options: SqliteSessionStoreOptions) {
    assertScope(options.scope);
    this[EVENTS] = options[EVENTS] ?? new SqliteEvents("sessions", options);
    this.#database = withCommitEffects(options.database);
    this.#maxParameters = resolveMaxParameters(options.maxParameters);
    this.#scope = options.scope;
    this.#onCommit = options.onCommit;
  }

  commit(write: SessionStoreWrite): Promise<void> {
    let taken: ReturnType<typeof owned>;
    try {
      taken = owned(this.#scope, write);
    } catch (error) {
      return Promise.reject(error);
    }
    return this.#turns.run(() =>
      this.#database.transaction(async (transaction) => {
        if (taken.expectedRevision !== undefined) {
          await this.#checkRevisions(transaction, taken.expectedRevision);
        }
        const putSessionIds = await this.#putSessions(
          transaction,
          taken.sessions
        );
        await this.#putMessages(transaction, taken.messages, putSessionIds);
        await this[EVENTS].record(transaction, taken.write.events);
        await this.#onCommit?.(transaction, taken.write);
      })
    );
  }

  transaction<T>(work: (view: SessionStore) => Promise<T>): Promise<T> {
    return this.#turns.run(() =>
      this.#database.transaction((transaction) =>
        work(
          new SqliteSessionStore({
            [EVENTS]: this[EVENTS],
            database: transaction,
            maxParameters: this.#maxParameters,
            scope: this.#scope,
            ...(this.#onCommit === undefined
              ? {}
              : { onCommit: this.#onCommit }),
          })
        )
      )
    );
  }

  getSession(id: string): Promise<SessionRecord | null> {
    return this.#turns.run(async () => {
      if (!storableText(id)) {
        return null;
      }
      const [row] = await this.#database
        .select(sessionColumns)
        .from(agentSessions)
        .where(
          and(eq(agentSessions.scope, this.#scope), eq(agentSessions.id, id))
        );
      return row ? sessionOf(row, this.#scope) : null;
    });
  }

  getSessions(ids: readonly string[]): Promise<SessionRecord[]> {
    return this.#turns.run(async () => {
      const sessions: SessionRecord[] = [];
      for (const batch of rowBatches(
        [...new Set(ids.filter(storableText))],
        1,
        this.#maxParameters,
        1
      )) {
        const rows = await this.#database
          .select(sessionColumns)
          .from(agentSessions)
          .where(
            and(
              eq(agentSessions.scope, this.#scope),
              inArray(agentSessions.id, batch)
            )
          );
        sessions.push(...rows.map((row) => sessionOf(row, this.#scope)));
      }
      return sessions;
    });
  }

  messageTallies(
    sessionIds: readonly string[]
  ): Promise<Map<string, MessageTally>> {
    return this.#turns.run(async () => {
      const tallies = new Map<string, MessageTally>();
      for (const batch of rowBatches(
        [...new Set(sessionIds.filter(storableText))],
        1,
        this.#maxParameters,
        1
      )) {
        const rows = await this.#database
          .select({
            messages: sql<number>`count(*)`,
            sessionId: agentMessages.sessionId,
            summaries: sql<number>`sum(${agentMessages.role} = 'summary')`,
          })
          .from(agentMessages)
          .where(
            and(
              eq(agentMessages.scope, this.#scope),
              inArray(agentMessages.sessionId, batch)
            )
          )
          .groupBy(agentMessages.sessionId);
        for (const row of rows) {
          tallies.set(row.sessionId, {
            messages: Number(row.messages),
            summarized: Number(row.summaries) > 0,
          });
        }
      }
      return tallies;
    });
  }

  getMessage(id: string): Promise<SessionMessage | null> {
    return this.#turns.run(async () => {
      if (!storableText(id)) {
        return null;
      }
      const [row] = await this.#database
        .select(messageColumns)
        .from(agentMessages)
        .where(
          and(eq(agentMessages.scope, this.#scope), eq(agentMessages.id, id))
        );
      return row ? messageOf(row, this.#scope) : null;
    });
  }

  getMessages(ids: readonly string[]): Promise<SessionMessage[]> {
    return this.#turns.run(async () => {
      const messages: SessionMessage[] = [];
      for (const batch of rowBatches(
        [...new Set(ids.filter(storableText))],
        1,
        this.#maxParameters,
        1
      )) {
        const rows = await this.#database
          .select(messageColumns)
          .from(agentMessages)
          .where(
            and(
              eq(agentMessages.scope, this.#scope),
              inArray(agentMessages.id, batch)
            )
          );
        messages.push(...rows.map((row) => messageOf(row, this.#scope)));
      }
      return messages;
    });
  }

  listActiveMessages(sessionId: string): Promise<SessionMessage[]> {
    return this.#turns.run(async () => {
      if (!storableText(sessionId)) {
        return [];
      }
      const unsummarized = or(
        isNull(agentMessages.summarized),
        eq(agentMessages.summarized, false)
      );
      const rows = await this.#database
        .select(messageColumns)
        .from(agentMessages)
        .where(
          and(
            eq(agentMessages.scope, this.#scope),
            eq(agentMessages.sessionId, sessionId),
            unsummarized
          )
        )
        .orderBy(agentMessages.position);
      return rows.map((row) => messageOf(row, this.#scope));
    });
  }

  listMessages(sessionId: string): Promise<SessionMessage[]> {
    return this.#turns.run(async () => {
      if (!storableText(sessionId)) {
        return [];
      }
      const rows = await this.#database
        .select(messageColumns)
        .from(agentMessages)
        .where(
          and(
            eq(agentMessages.scope, this.#scope),
            eq(agentMessages.sessionId, sessionId)
          )
        )
        .orderBy(agentMessages.position);
      return rows.map((row) => messageOf(row, this.#scope));
    });
  }

  listMessagesPage(
    sessionId: string,
    query: MessagePageQuery = {}
  ): Promise<Page<SessionMessage, string>> {
    return this.#turns.run(async () => {
      const limit = pageLimit(query.limit);
      if (!storableText(sessionId)) {
        if (query.cursor !== undefined) {
          throw new RangeError("Page cursor is invalid");
        }
        return { items: [] };
      }
      const conditions = messagePageConditions(this.#scope, sessionId, query);
      if (query.cursor !== undefined) {
        const position = await this.#cursorPosition(conditions, query.cursor);
        conditions.push(gt(agentMessages.position, position));
      }
      const rows = await this.#database
        .select(messageColumns)
        .from(agentMessages)
        .where(and(...conditions))
        .orderBy(agentMessages.position)
        .limit(limit + 1);
      const items = rows.map((row) => messageOf(row, this.#scope));
      return pageFromRows(items, limit, undefined, (message) => message.id);
    });
  }

  async #cursorPosition(
    conditions: readonly SQL[],
    cursor: string
  ): Promise<number> {
    if (!storableText(cursor)) {
      throw new RangeError("Page cursor is invalid");
    }
    const [anchor] = await this.#database
      .select({ position: agentMessages.position })
      .from(agentMessages)
      .where(and(...conditions, eq(agentMessages.id, cursor)));
    if (anchor === undefined) {
      throw new RangeError("Page cursor is invalid");
    }
    return anchor.position;
  }

  async #checkRevisions(
    transaction: SessionTransaction,
    expectedRevision: Readonly<Record<string, number | null>>
  ): Promise<void> {
    const entries = Object.entries(expectedRevision);
    if (entries.length === 0) {
      return;
    }
    const current = new Map<string, number>();
    for (const batch of rowBatches(
      entries.map(([id]) => id),
      1,
      this.#maxParameters,
      1
    )) {
      const rows = await transaction
        .select({ id: agentSessions.id, revision: agentSessions.revision })
        .from(agentSessions)
        .where(
          and(
            eq(agentSessions.scope, this.#scope),
            inArray(agentSessions.id, batch)
          )
        );
      for (const row of rows) {
        current.set(row.id, row.revision ?? 0);
      }
    }
    for (const [sessionId, expected] of entries) {
      const actual = current.has(sessionId)
        ? (current.get(sessionId) ?? 0)
        : null;
      if (actual !== expected) {
        throw new SessionRevisionError(sessionId, expected, actual);
      }
    }
  }

  async #putSessions(
    transaction: SessionTransaction,
    rows: readonly SessionRow[]
  ): Promise<ReadonlySet<string>> {
    const unique = new Map<string, SessionRow>();
    for (const row of rows) {
      unique.set(row.id, row);
    }
    for (const batch of rowBatches(
      [...unique.values()],
      SESSION_COLUMNS,
      this.#maxParameters
    )) {
      await transaction
        .insert(agentSessions)
        .values(batch)
        .onConflictDoUpdate({
          set: replaceSession,
          target: [agentSessions.scope, agentSessions.id],
        });
    }
    return new Set(unique.keys());
  }

  async #putMessages(
    transaction: SessionTransaction,
    rows: readonly UnplacedMessageRow[],
    putSessionIds: ReadonlySet<string>
  ): Promise<void> {
    if (rows.length === 0) {
      return;
    }
    const placements = await this.#placements(
      transaction,
      rows.map((row) => row.id)
    );
    const touched = new Set<string>();
    const next = new Map<string, number>();
    const placed = new Map<string, typeof agentMessages.$inferSelect>();
    for (const row of rows) {
      const current = placements.get(row.id);
      if (current !== undefined && current.sessionId !== row.sessionId) {
        touched.add(current.sessionId);
      }
      touched.add(row.sessionId);
      const position =
        current?.sessionId === row.sessionId
          ? current.position
          : await this.#nextPosition(transaction, row.sessionId, next);
      placements.set(row.id, { position, sessionId: row.sessionId });
      placed.set(row.id, { ...row, position });
    }
    for (const batch of rowBatches(
      [...placed.values()],
      MESSAGE_COLUMNS,
      this.#maxParameters
    )) {
      await transaction
        .insert(agentMessages)
        .values(batch)
        .onConflictDoUpdate({
          set: replaceMessage,
          target: [agentMessages.scope, agentMessages.id],
        });
    }
    const toRaise = [...touched].filter((id) => !putSessionIds.has(id));
    for (const batch of rowBatches(toRaise, 1, this.#maxParameters, 1)) {
      await transaction
        .update(agentSessions)
        .set({
          revision: sql<number>`coalesce(${agentSessions.revision}, 0) + 1`,
        })
        .where(
          and(
            eq(agentSessions.scope, this.#scope),
            inArray(agentSessions.id, batch)
          )
        );
    }
  }

  async #placements(
    transaction: SessionTransaction,
    ids: readonly string[]
  ): Promise<Map<string, { position: number; sessionId: string }>> {
    const placements = new Map<
      string,
      { position: number; sessionId: string }
    >();
    for (const batch of rowBatches(
      [...new Set(ids)],
      1,
      this.#maxParameters,
      1
    )) {
      const found = await transaction
        .select(placementColumns)
        .from(agentMessages)
        .where(
          and(
            eq(agentMessages.scope, this.#scope),
            inArray(agentMessages.id, batch)
          )
        );
      for (const { id, position, sessionId } of found) {
        placements.set(id, { position, sessionId });
      }
    }
    return placements;
  }

  async #nextPosition(
    transaction: SessionTransaction,
    sessionId: string,
    next: Map<string, number>
  ): Promise<number> {
    let position = next.get(sessionId);
    if (position === undefined) {
      const [last] = await transaction
        .select({ position: agentMessages.position })
        .from(agentMessages)
        .where(
          and(
            eq(agentMessages.scope, this.#scope),
            eq(agentMessages.sessionId, sessionId)
          )
        )
        .orderBy(desc(agentMessages.position))
        .limit(1);
      position = (last?.position ?? 0) + 1;
    }
    next.set(sessionId, position + 1);
    return position;
  }
}

const SESSION_COLUMNS = Object.keys(getTableColumns(agentSessions)).length;
const MESSAGE_COLUMNS = Object.keys(getTableColumns(agentMessages)).length;

function messagePageConditions(
  scope: string,
  sessionId: string,
  query: MessagePageQuery
): SQL[] {
  const conditions: SQL[] = [
    eq(agentMessages.scope, scope),
    eq(agentMessages.sessionId, sessionId),
  ];
  if (query.role !== undefined) {
    conditions.push(eq(agentMessages.role, query.role));
  }
  if (query.summarized === true) {
    conditions.push(eq(agentMessages.summarized, true));
  } else if (query.summarized === false) {
    const unsummarized = or(
      eq(agentMessages.summarized, false),
      isNull(agentMessages.summarized)
    );
    if (unsummarized !== undefined) {
      conditions.push(unsummarized);
    }
  }
  return conditions;
}
