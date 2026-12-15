import { type CommitEffects, runAfterCommit } from "@foundry/core/storage";
import type { SqliteDatabase } from "@foundry/lib/sqlite";
import { and, asc, eq, gt, lte, or, sql } from "drizzle-orm";
import { inList } from "~/database/lists";
import { marblesResourceChanges } from "~/database/tables";
import type { StoreDatabase } from "~/database/types";
import type { ResourceKind, ResourceRef } from "~/lib/definitions/resources";

export type ResourceChangeTransaction = Pick<
  SqliteDatabase,
  "delete" | "insert" | "select"
>;

export interface ResourceChangeInput {
  readonly id: string;
  readonly kind: ResourceKind;
  readonly removed?: boolean;
  readonly workspaceId: string | null;
}

interface ResourceChange {
  readonly ref: ResourceRef;
  readonly removed: boolean;
  readonly sequence: number;
  readonly workspaceId: string | null;
}

export interface ResourceChangesQuery {
  readonly after?: number;
  readonly kinds?: readonly ResourceKind[];
  readonly limit?: number;
  readonly through?: number;
}

export interface ResourceChangesPage {
  readonly cursor: number;
  readonly hasMore: boolean;
  readonly items: readonly ResourceChange[];
  readonly through: number;
}

export class DuplicateResourceIdError extends Error {
  override readonly name = "DuplicateResourceIdError";
  readonly kind: ResourceKind;
  readonly resourceId: string;
  readonly workspaceId: string | null;

  constructor(kind: ResourceKind, id: string, workspaceId: string | null) {
    super(
      workspaceId === null
        ? `${kind} "${id}" already exists`
        : `${kind} "${id}" already exists in workspace "${workspaceId}"`
    );
    this.kind = kind;
    this.resourceId = id;
    this.workspaceId = workspaceId;
  }
}

const listeners = new Set<(workspaceId: string) => void>();
const txCommitEffects = new WeakMap<object, CommitEffects>();
const wrappedDatabases = new WeakSet<StoreDatabase>();
const databaseWrappers = new WeakMap<StoreDatabase, StoreDatabase>();

function attachCommitEffects<Tx extends object>(
  tx: Tx,
  effects: CommitEffects
): Tx {
  const scoped = Object.create(tx) as Tx & {
    transaction?: <R>(
      work: (nested: Tx) => Promise<R>,
      config?: unknown
    ) => Promise<R>;
  };
  txCommitEffects.set(scoped, effects);
  if (typeof scoped.transaction === "function") {
    const baseTransaction = scoped.transaction.bind(tx);
    scoped.transaction = async <R>(
      work: (nested: Tx) => Promise<R>,
      config?: unknown
    ): Promise<R> => {
      const nestedCallbacks: (() => Promise<void>)[] = [];
      const nestedEffects: CommitEffects = {
        afterCommit(operation) {
          nestedCallbacks.push(operation);
        },
      };
      const result = await baseTransaction(
        (childTx) => work(attachCommitEffects(childTx, nestedEffects)),
        config
      );
      for (const callback of nestedCallbacks) {
        effects.afterCommit(callback);
      }
      return result;
    };
  }
  return scoped;
}

export function withCommitEffects(database: StoreDatabase): StoreDatabase {
  if (wrappedDatabases.has(database) || txCommitEffects.has(database)) {
    return database;
  }
  const existing = databaseWrappers.get(database);
  if (existing !== undefined) {
    return existing;
  }
  const baseTransaction = database.transaction.bind(database);
  const wrapped = Object.create(database) as StoreDatabase;
  wrapped.transaction = (async <T>(
    work: (
      tx: Parameters<Parameters<StoreDatabase["transaction"]>[0]>[0]
    ) => Promise<T>,
    config?: Parameters<StoreDatabase["transaction"]>[1]
  ): Promise<T> => {
    const callbacks: (() => Promise<void>)[] = [];
    const effects: CommitEffects = {
      afterCommit(operation) {
        callbacks.push(operation);
      },
    };
    const result = await baseTransaction(
      (tx) => work(attachCommitEffects(tx, effects)),
      config
    );
    await runAfterCommit(callbacks);
    return result;
  }) as StoreDatabase["transaction"];
  wrappedDatabases.add(wrapped);
  databaseWrappers.set(database, wrapped);
  return wrapped;
}

function emitResourceChanges(ids: ReadonlySet<string>): void {
  if (listeners.size === 0) {
    return;
  }
  for (const id of ids) {
    for (const listener of listeners) {
      listener(id);
    }
  }
}

export function onResourceChange(
  listener: (workspaceId: string) => void
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export async function recordResourceChanges(
  tx: ResourceChangeTransaction,
  changes: readonly ResourceChangeInput[],
  effects?: CommitEffects
): Promise<void> {
  if (changes.length === 0) {
    return;
  }
  const collapsed = new Map<string, ResourceChangeInput>();
  for (const change of changes) {
    collapsed.set(`${change.kind}\0${change.id}`, change);
  }
  for (const change of collapsed.values()) {
    const removed = change.removed ?? false;
    const [existing] = await tx
      .select({
        removed: marblesResourceChanges.removed,
        workspaceId: marblesResourceChanges.workspaceId,
      })
      .from(marblesResourceChanges)
      .where(
        and(
          eq(marblesResourceChanges.kind, change.kind),
          eq(marblesResourceChanges.id, change.id)
        )
      );
    if (existing !== undefined) {
      if (existing.workspaceId !== change.workspaceId) {
        throw new DuplicateResourceIdError(
          change.kind,
          change.id,
          existing.workspaceId
        );
      }
      await tx
        .delete(marblesResourceChanges)
        .where(
          and(
            eq(marblesResourceChanges.kind, change.kind),
            eq(marblesResourceChanges.id, change.id)
          )
        );
    }
    await tx.insert(marblesResourceChanges).values({
      id: change.id,
      kind: change.kind,
      removed,
      workspaceId: change.workspaceId,
    });
  }
  const ids = new Set(
    [...collapsed.values()]
      .map((change) =>
        change.kind === "workspace" ? change.id : change.workspaceId
      )
      .filter((id): id is string => id !== null)
  );
  if (ids.size === 0) {
    return;
  }
  const commitEffects = effects ?? txCommitEffects.get(tx);
  if (commitEffects !== undefined) {
    commitEffects.afterCommit(() => {
      emitResourceChanges(ids);
      return Promise.resolve();
    });
    return;
  }
  emitResourceChanges(ids);
}

export async function trackedResourceIds(
  tx: Pick<SqliteDatabase, "select">,
  kind: ResourceKind,
  ids: readonly string[]
): Promise<ReadonlySet<string>> {
  if (ids.length === 0) {
    return new Set();
  }
  const rows = await tx
    .select({ id: marblesResourceChanges.id })
    .from(marblesResourceChanges)
    .where(
      and(
        eq(marblesResourceChanges.kind, kind),
        inList(marblesResourceChanges.id, ids)
      )
    );
  return new Set(rows.map((row) => row.id));
}

export async function latestChangeSequence(
  database: Pick<StoreDatabase, "select">
): Promise<number> {
  const [row] = await database
    .select({
      max: sql<number>`coalesce(max(${marblesResourceChanges.sequence}), 0)`,
    })
    .from(marblesResourceChanges);
  return row?.max ?? 0;
}

function requireNonNegativeInt(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative safe integer`);
  }
  return value;
}

export async function readResourceChanges(
  database: Pick<StoreDatabase, "select">,
  query: ResourceChangesQuery,
  workspace?: string
): Promise<ResourceChangesPage> {
  const after = requireNonNegativeInt(query.after ?? 0, "Change checkpoint");
  const latest = await latestChangeSequence(database);
  const through =
    query.through === undefined
      ? latest
      : Math.min(
          requireNonNegativeInt(query.through, "Upper sequence"),
          latest
        );
  if (through <= after) {
    return { cursor: after, hasMore: false, items: [], through: after };
  }
  const { kinds, limit } = query;
  if (kinds !== undefined && kinds.length === 0) {
    return { cursor: through, hasMore: false, items: [], through };
  }
  const conditions = [
    gt(marblesResourceChanges.sequence, after),
    lte(marblesResourceChanges.sequence, through),
  ];
  if (workspace !== undefined) {
    conditions.push(
      or(
        eq(marblesResourceChanges.workspaceId, workspace),
        and(
          eq(marblesResourceChanges.kind, "workspace"),
          eq(marblesResourceChanges.id, workspace)
        )
      ) ?? eq(marblesResourceChanges.workspaceId, workspace)
    );
  }
  if (kinds !== undefined) {
    conditions.push(inList(marblesResourceChanges.kind, kinds));
  }
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) {
    throw new RangeError("Change page limit must be a positive safe integer");
  }
  const base = database
    .select()
    .from(marblesResourceChanges)
    .where(and(...conditions))
    .orderBy(asc(marblesResourceChanges.sequence));
  const rows = limit === undefined ? await base : await base.limit(limit + 1);
  const hasMore = limit !== undefined && rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const items: ResourceChange[] = pageRows.map((row) => ({
    ref: { id: row.id, kind: row.kind },
    removed: row.removed,
    sequence: row.sequence,
    workspaceId: row.workspaceId,
  }));
  const last = items.at(-1);
  const cursor = hasMore && last !== undefined ? last.sequence : through;
  return { cursor, hasMore, items, through };
}
