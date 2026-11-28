import type { ContentId } from "@foundry/artifacts";
import type { AuthorizationStore } from "@foundry/authorization/store";
import { SqliteAuthorizationStore } from "@foundry/authorization/store/sqlite";
import type { Page } from "@foundry/core/pagination";
import { pageFromRows } from "@foundry/lib/pagination";
import {
  assertScope,
  replacing,
  resolveMaxParameters,
  rowBatches,
  type SqliteDatabase,
  type SqliteTransaction,
  storableText,
} from "@foundry/lib/sqlite";
import { Turns } from "@foundry/lib/turns";
import type { SQL } from "drizzle-orm";
import {
  and,
  asc,
  count,
  eq,
  getTableColumns,
  gt,
  inArray,
  is,
  max,
} from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";
import { SQLiteTransaction } from "drizzle-orm/sqlite-core";

import type { InstallationId, ModuleId } from "../domain";
import { ModuleStoreConflictError } from "../errors";
import {
  capturedQuery,
  capturedWrite,
  ownedIdPageQuery,
  ownedQuery,
} from "./captured";
import type {
  InstallationIdPageQuery,
  InstallationListQuery,
  ManifestIdPageQuery,
  ManifestListQuery,
  Module,
  ModuleIdPageQuery,
  ModuleListQuery,
  ModuleStore,
  ModuleStoreDurability,
  ModuleStorePage,
  ModuleStorePreconditions,
  ModuleStoreWrite,
  StoredInstallation,
  StoredManifest,
} from "./index";
import { installationOf, type Rows, rowsOf } from "./sqlite-rows";
import {
  moduleInstallations,
  moduleManifests,
  modulePositions,
  modules,
} from "./tables";

export type ModuleDatabase = SqliteDatabase;

export type ModuleTransaction = SqliteTransaction;

export interface SqliteModuleStoreOptions {
  readonly database: ModuleDatabase;
  readonly durability?: ModuleStoreDurability;
  readonly maintainPositions?: boolean;
  readonly maxParameters?: number;
  readonly onCommit?: (
    transaction: ModuleTransaction,
    write: ModuleStoreWrite
  ) => Promise<void>;
  readonly scope: string;
}

const REENTRY =
  "SqliteModuleStore was called from inside its own transaction or onCommit hook; use the view passed to the transaction's work, or the transaction passed to onCommit, instead";

function recordColumns<T extends Record<string, SQLiteColumn>>(
  columns: T
): Omit<T, "position" | "scope"> {
  const { position: _position, scope: _scope, ...rest } = columns;
  return rest;
}

const moduleColumns = recordColumns(getTableColumns(modules));
const manifestColumns = recordColumns(getTableColumns(moduleManifests));
const installationColumns = recordColumns(getTableColumns(moduleInstallations));

type StoreTable =
  | typeof moduleInstallations
  | typeof moduleManifests
  | typeof modules;

export class SqliteModuleStore implements ModuleStore {
  readonly durability: ModuleStoreDurability;
  readonly #database: ModuleDatabase;
  readonly #maintainPositions: boolean;
  readonly #maxParameters: number;
  readonly #scope: string;
  readonly #onCommit: SqliteModuleStoreOptions["onCommit"];
  readonly #turns = new Turns(REENTRY);

  constructor(options: SqliteModuleStoreOptions) {
    assertScope(options.scope);
    const joined = is(options.database, SQLiteTransaction);
    if (joined && options.durability === "commit") {
      throw new RangeError(
        'database is a transaction the host owns, which it may roll back: a commit is durable only when the host\'s is, so durability cannot be "commit"'
      );
    }
    this.durability = joined ? "host" : (options.durability ?? "commit");
    this.#database = options.database;
    this.#maintainPositions = options.maintainPositions ?? true;
    this.#maxParameters = resolveMaxParameters(options.maxParameters);
    this.#scope = options.scope;
    this.#onCommit = options.onCommit;
  }

  commit(write: ModuleStoreWrite): Promise<void> {
    let owned: ModuleStoreWrite;
    let rows: Rows;
    try {
      owned = structuredClone(capturedWrite(write));
      rows = rowsOf(owned);
    } catch (error) {
      return Promise.reject(error);
    }
    return this.#turns.run(() =>
      this.#database.transaction(async (transaction) => {
        await this.#assertPreconditions(transaction, owned.preconditions);
        const positions = this.#maintainPositions
          ? await this.#positions(transaction, owned)
          : { next: 0, start: 0 };
        await this.#delete(
          transaction,
          moduleInstallations,
          moduleInstallations.id,
          owned.deleteInstallations ?? []
        );
        await this.#delete(
          transaction,
          moduleManifests,
          moduleManifests.contentId,
          owned.deleteManifests ?? []
        );
        await this.#delete(
          transaction,
          modules,
          modules.id,
          owned.deleteModules ?? []
        );
        await this.#put(
          transaction,
          modules,
          modules.id,
          rows.modules,
          (row) => row.id,
          positions
        );
        await this.#put(
          transaction,
          moduleManifests,
          moduleManifests.contentId,
          rows.manifests,
          (row) => row.contentId,
          positions
        );
        await this.#put(
          transaction,
          moduleInstallations,
          moduleInstallations.id,
          rows.installations,
          (row) => row.id,
          positions
        );
        if (this.#maintainPositions) {
          await this.#savePositions(transaction, positions);
        }
        await this.#onCommit?.(transaction, owned);
      })
    );
  }

  openAuthorizationStore(): AuthorizationStore {
    return new SqliteAuthorizationStore({
      database: this.#database,
      maxParameters: this.#maxParameters,
      scope: this.#scope,
    });
  }

  transaction<T>(work: (view: ModuleStore) => Promise<T>): Promise<T> {
    return this.#turns.run(() =>
      this.#database.transaction((transaction) =>
        work(
          new SqliteModuleStore({
            database: transaction,
            maintainPositions: this.#maintainPositions,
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

  getModule(id: ModuleId): Promise<Module | null> {
    return this.#turns.run(async () => {
      if (!storableText(id)) {
        return null;
      }
      const [row] = await this.#database
        .select(moduleColumns)
        .from(modules)
        .where(and(eq(modules.scope, this.#scope), eq(modules.id, id)));
      return row ?? null;
    });
  }

  getManifest(contentId: ContentId): Promise<StoredManifest | null> {
    return this.#turns.run(async () => {
      if (!storableText(contentId)) {
        return null;
      }
      const [row] = await this.#database
        .select(manifestColumns)
        .from(moduleManifests)
        .where(
          and(
            eq(moduleManifests.scope, this.#scope),
            eq(moduleManifests.contentId, contentId)
          )
        );
      return row ?? null;
    });
  }

  getInstallation(id: InstallationId): Promise<StoredInstallation | null> {
    return this.#turns.run(async () => {
      if (!storableText(id)) {
        return null;
      }
      const [row] = await this.#database
        .select(installationColumns)
        .from(moduleInstallations)
        .where(
          and(
            eq(moduleInstallations.scope, this.#scope),
            eq(moduleInstallations.id, id)
          )
        );
      return row === undefined ? null : installationOf(row);
    });
  }

  listModules(query: ModuleListQuery): Promise<ModuleStorePage<Module>> {
    return this.#page(query, (owned) => {
      if (owned.artifactId !== undefined && !storableText(owned.artifactId)) {
        return null;
      }
      return {
        filter:
          owned.artifactId === undefined
            ? undefined
            : eq(modules.artifactId, owned.artifactId),
        read: (where, limit) =>
          this.#database
            .select({ ...moduleColumns, position: modules.position })
            .from(modules)
            .where(where)
            .orderBy(asc(modules.position))
            .limit(limit),
        table: modules,
      };
    });
  }

  listModulesPage(
    query: ModuleIdPageQuery = {}
  ): Promise<Page<Module, string>> {
    let owned: ModuleIdPageQuery & { readonly limit: number };
    try {
      owned = ownedIdPageQuery(capturedQuery(query));
    } catch (error) {
      return Promise.reject(error);
    }
    return this.#turns.run(() => {
      if (owned.artifactId !== undefined && !storableText(owned.artifactId)) {
        if (owned.cursor !== undefined) {
          return Promise.reject(new RangeError("Page cursor is invalid"));
        }
        return Promise.resolve({ items: [], total: 0 });
      }
      if (owned.cursor !== undefined && !storableText(owned.cursor)) {
        return Promise.reject(new RangeError("Page cursor is invalid"));
      }
      const filter = and(
        eq(modules.scope, this.#scope),
        owned.artifactId === undefined
          ? undefined
          : eq(modules.artifactId, owned.artifactId)
      );
      return this.#database.transaction(async (transaction) => {
        if (owned.cursor !== undefined) {
          const [anchor] = await transaction
            .select({ id: modules.id })
            .from(modules)
            .where(and(filter, eq(modules.id, owned.cursor as ModuleId)))
            .limit(1);
          if (anchor === undefined) {
            throw new RangeError("Page cursor is invalid");
          }
        }
        const [counted] = await transaction
          .select({ total: count() })
          .from(modules)
          .where(filter);
        const rows = await transaction
          .select(moduleColumns)
          .from(modules)
          .where(
            and(
              filter,
              owned.cursor === undefined
                ? undefined
                : gt(modules.id, owned.cursor as ModuleId)
            )
          )
          .orderBy(asc(modules.id))
          .limit(owned.limit + 1);
        return pageFromRows(
          rows,
          owned.limit,
          counted?.total ?? 0,
          (row) => row.id
        );
      });
    });
  }

  listInstallations(
    query: InstallationListQuery
  ): Promise<ModuleStorePage<StoredInstallation>> {
    return this.#page(query, (owned) => {
      if (owned.moduleId !== undefined && !storableText(owned.moduleId)) {
        return null;
      }
      return {
        filter:
          owned.moduleId === undefined
            ? undefined
            : eq(moduleInstallations.moduleId, owned.moduleId),
        read: async (where, limit) =>
          (
            await this.#database
              .select({
                ...installationColumns,
                position: moduleInstallations.position,
              })
              .from(moduleInstallations)
              .where(where)
              .orderBy(asc(moduleInstallations.position))
              .limit(limit)
          ).map((row) => ({ ...installationOf(row), position: row.position })),
        table: moduleInstallations,
      };
    });
  }

  listInstallationsPage(
    query: InstallationIdPageQuery = {}
  ): Promise<Page<StoredInstallation, string>> {
    let owned: InstallationIdPageQuery & { readonly limit: number };
    try {
      owned = ownedIdPageQuery(capturedQuery(query));
    } catch (error) {
      return Promise.reject(error);
    }
    return this.#turns.run(() => {
      if (owned.moduleId !== undefined && !storableText(owned.moduleId)) {
        if (owned.cursor !== undefined) {
          return Promise.reject(new RangeError("Page cursor is invalid"));
        }
        return Promise.resolve({ items: [], total: 0 });
      }
      if (owned.cursor !== undefined && !storableText(owned.cursor)) {
        return Promise.reject(new RangeError("Page cursor is invalid"));
      }
      const filter = and(
        eq(moduleInstallations.scope, this.#scope),
        owned.moduleId === undefined
          ? undefined
          : eq(moduleInstallations.moduleId, owned.moduleId)
      );
      return this.#database.transaction(async (transaction) => {
        if (owned.cursor !== undefined) {
          const [anchor] = await transaction
            .select({ id: moduleInstallations.id })
            .from(moduleInstallations)
            .where(
              and(
                filter,
                eq(moduleInstallations.id, owned.cursor as InstallationId)
              )
            )
            .limit(1);
          if (anchor === undefined) {
            throw new RangeError("Page cursor is invalid");
          }
        }
        const [counted] = await transaction
          .select({ total: count() })
          .from(moduleInstallations)
          .where(filter);
        const rows = await transaction
          .select(installationColumns)
          .from(moduleInstallations)
          .where(
            and(
              filter,
              owned.cursor === undefined
                ? undefined
                : gt(moduleInstallations.id, owned.cursor as InstallationId)
            )
          )
          .orderBy(asc(moduleInstallations.id))
          .limit(owned.limit + 1);
        return pageFromRows(
          rows.map(installationOf),
          owned.limit,
          counted?.total ?? 0,
          (stored) => stored.installation.id
        );
      });
    });
  }

  listManifests(
    query: ManifestListQuery = {}
  ): Promise<readonly StoredManifest[]> {
    let owned: ManifestListQuery;
    try {
      owned = capturedQuery(query);
    } catch (error) {
      return Promise.reject(error);
    }
    return this.#turns.run(async () => {
      if (owned.moduleId !== undefined && !storableText(owned.moduleId)) {
        return [];
      }
      return await this.#database
        .select(manifestColumns)
        .from(moduleManifests)
        .where(
          and(
            eq(moduleManifests.scope, this.#scope),
            owned.moduleId === undefined
              ? undefined
              : eq(moduleManifests.moduleId, owned.moduleId)
          )
        )
        .orderBy(asc(moduleManifests.position));
    });
  }

  listManifestsPage(
    query: ManifestIdPageQuery = {}
  ): Promise<Page<StoredManifest, string>> {
    let owned: ManifestIdPageQuery & { readonly limit: number };
    try {
      owned = ownedIdPageQuery(capturedQuery(query));
    } catch (error) {
      return Promise.reject(error);
    }
    return this.#turns.run(() => {
      if (owned.moduleId !== undefined && !storableText(owned.moduleId)) {
        if (owned.cursor !== undefined) {
          return Promise.reject(new RangeError("Page cursor is invalid"));
        }
        return Promise.resolve({ items: [], total: 0 });
      }
      if (owned.cursor !== undefined && !storableText(owned.cursor)) {
        return Promise.reject(new RangeError("Page cursor is invalid"));
      }
      const filter = and(
        eq(moduleManifests.scope, this.#scope),
        owned.moduleId === undefined
          ? undefined
          : eq(moduleManifests.moduleId, owned.moduleId)
      );
      return this.#database.transaction(async (transaction) => {
        if (owned.cursor !== undefined) {
          const [anchor] = await transaction
            .select({ contentId: moduleManifests.contentId })
            .from(moduleManifests)
            .where(
              and(
                filter,
                eq(moduleManifests.contentId, owned.cursor as ContentId)
              )
            )
            .limit(1);
          if (anchor === undefined) {
            throw new RangeError("Page cursor is invalid");
          }
        }
        const [counted] = await transaction
          .select({ total: count() })
          .from(moduleManifests)
          .where(filter);
        const rows = await transaction
          .select(manifestColumns)
          .from(moduleManifests)
          .where(
            and(
              filter,
              owned.cursor === undefined
                ? undefined
                : gt(moduleManifests.contentId, owned.cursor as ContentId)
            )
          )
          .orderBy(asc(moduleManifests.contentId))
          .limit(owned.limit + 1);
        return pageFromRows(
          rows,
          owned.limit,
          counted?.total ?? 0,
          (stored) => stored.contentId
        );
      });
    });
  }

  #page<Q extends ModuleListQuery | InstallationListQuery, T>(
    query: Q,
    plan: (owned: Q) => {
      readonly filter: SQL | undefined;
      readonly read: (
        where: SQL | undefined,
        limit: number
      ) => PromiseLike<readonly (T & { readonly position: number })[]>;
      readonly table: StoreTable;
    } | null
  ): Promise<ModuleStorePage<T>> {
    let owned: Q;
    try {
      owned = ownedQuery(capturedQuery(query));
    } catch (error) {
      return Promise.reject(error);
    }
    return this.#turns.run(async () => {
      const planned = plan(owned);
      if (planned === null) {
        return { items: [] };
      }
      const { table } = planned;
      const rows = await planned.read(
        and(
          eq(table.scope, this.#scope),
          owned.after === undefined
            ? undefined
            : gt(table.position, owned.after),
          planned.filter
        ),
        owned.limit + 1
      );
      const items = rows.slice(0, owned.limit);
      const last = items.at(-1);
      return {
        items: items.map(({ position: _position, ...record }) => record as T),
        ...(rows.length > owned.limit && last !== undefined
          ? { next: last.position }
          : {}),
      };
    });
  }

  async #assertPreconditions(
    transaction: ModuleTransaction,
    preconditions: ModuleStorePreconditions | undefined
  ): Promise<void> {
    if (preconditions === undefined) {
      return;
    }
    for (const [id, expected] of Object.entries(
      preconditions.installationGenerations ?? {}
    )) {
      const actual = storableText(id)
        ? ((
            await transaction
              .select({ generation: moduleInstallations.generation })
              .from(moduleInstallations)
              .where(
                and(
                  eq(moduleInstallations.scope, this.#scope),
                  eq(moduleInstallations.id, id as InstallationId)
                )
              )
              .limit(1)
          )[0]?.generation ?? null)
        : null;
      if (actual !== expected) {
        throw new ModuleStoreConflictError(
          `Installation ${id} generation is ${String(actual)}, not ${String(expected)}`
        );
      }
    }
    for (const [id, expected] of Object.entries(
      preconditions.moduleArtifactIds ?? {}
    )) {
      const actual = storableText(id)
        ? ((
            await transaction
              .select({ artifactId: modules.artifactId })
              .from(modules)
              .where(
                and(
                  eq(modules.scope, this.#scope),
                  eq(modules.id, id as ModuleId)
                )
              )
              .limit(1)
          )[0]?.artifactId ?? null)
        : null;
      if (actual !== expected) {
        throw new ModuleStoreConflictError(
          `Module ${id} artifact is ${String(actual)}, not ${String(expected)}`
        );
      }
    }
  }

  async #delete(
    transaction: ModuleTransaction,
    table: StoreTable,
    key: SQLiteColumn,
    keys: readonly string[]
  ): Promise<void> {
    for (const batch of rowBatches(
      keys.filter(storableText),
      1,
      this.#maxParameters,
      1
    )) {
      await transaction
        .delete(table)
        .where(and(eq(table.scope, this.#scope), inArray(key, batch)));
    }
  }

  async #existingKeys(
    transaction: ModuleTransaction,
    table: StoreTable,
    keyColumn: SQLiteColumn,
    keys: readonly string[]
  ): Promise<Set<string>> {
    const existing = new Set<string>();
    const unique = [...new Set(keys.filter(storableText))];
    for (const batch of rowBatches(unique, 1, this.#maxParameters, 1)) {
      const found = await transaction
        .select({ key: keyColumn })
        .from(table)
        .where(and(eq(table.scope, this.#scope), inArray(keyColumn, batch)));
      for (const row of found) {
        if (typeof row.key === "string") {
          existing.add(row.key);
        }
      }
    }
    return existing;
  }

  async #put<TRecord extends object>(
    transaction: ModuleTransaction,
    table: StoreTable,
    keyColumn: SQLiteColumn,
    records: readonly TRecord[],
    keyOf: (record: TRecord) => string,
    positions: Positions
  ): Promise<void> {
    if (records.length === 0) {
      return;
    }
    const existingKeys = this.#maintainPositions
      ? await this.#existingKeys(
          transaction,
          table,
          keyColumn,
          records.map(keyOf)
        )
      : undefined;
    const columns: Record<string, SQLiteColumn> = getTableColumns(table);
    const rows = records.map((record) => {
      const key = keyOf(record);
      let position = 0;
      if (this.#maintainPositions && existingKeys !== undefined) {
        if (existingKeys.has(key)) {
          position = 0;
        } else {
          position = positions.next;
          positions.next += 1;
          existingKeys.add(key);
        }
      }
      return { ...record, position, scope: this.#scope };
    });
    const replace = replacing(recordColumns(columns));
    for (const batch of rowBatches(
      rows,
      Object.keys(columns).length,
      this.#maxParameters
    )) {
      await transaction
        .insert(table)
        .values(batch as never[])
        .onConflictDoUpdate({
          set: replace,
          target: [table.scope, keyColumn],
        });
    }
  }

  async #positions(
    transaction: ModuleTransaction,
    write: ModuleStoreWrite
  ): Promise<Positions> {
    const changes =
      (write.deleteInstallations?.length ?? 0) +
      (write.deleteManifests?.length ?? 0) +
      (write.deleteModules?.length ?? 0) +
      (write.putInstallations?.length ?? 0) +
      (write.putManifests?.length ?? 0) +
      (write.putModules?.length ?? 0);
    if (changes === 0) {
      return { next: 0, start: 0 };
    }
    const [counter] = await transaction
      .select({ next: modulePositions.next })
      .from(modulePositions)
      .where(eq(modulePositions.scope, this.#scope));
    if (counter !== undefined) {
      return { next: counter.next, start: counter.next };
    }
    let highest = 0;
    for (const table of [modules, moduleManifests, moduleInstallations]) {
      const [last] = await transaction
        .select({ position: max(table.position) })
        .from(table)
        .where(eq(table.scope, this.#scope));
      highest = Math.max(highest, Number(last?.position ?? 0));
    }
    return { next: highest + 1, start: Number.NaN };
  }

  async #savePositions(
    transaction: ModuleTransaction,
    positions: Positions
  ): Promise<void> {
    if (positions.next === positions.start) {
      return;
    }
    await transaction
      .insert(modulePositions)
      .values({ next: positions.next, scope: this.#scope })
      .onConflictDoUpdate({
        set: { next: positions.next },
        target: [modulePositions.scope],
      });
  }
}

interface Positions {
  next: number;
  readonly start: number;
}
