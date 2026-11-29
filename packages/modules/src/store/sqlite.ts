import type { ArtifactId, ContentId } from "@foundry/artifacts";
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
  isNull,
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
  InstallationPrecondition,
  ManifestIdPageQuery,
  ManifestListQuery,
  Module,
  ModuleIdPageQuery,
  ModuleListQuery,
  ModuleStore,
  ModuleStoreDurability,
  ModuleStorePage,
  ModuleStoreWrite,
  StoredInstallation,
  StoredManifest,
} from "./index";
import {
  assertAtomicNonTransactionalCommit,
  assertInstallationMatch,
  type InstallationExpectation,
  installationOf,
  type NormalizedPreconditions,
  normalizePreconditions,
  type Rows,
  rowsOf,
} from "./sqlite-rows";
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
  readonly transactions?: boolean;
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

type SqliteExecutor = ModuleDatabase | ModuleTransaction;

interface Positions {
  next: number;
  readonly start: number;
}

export class SqliteModuleStore implements ModuleStore {
  readonly durability: ModuleStoreDurability;
  readonly openAuthorizationStore?: () => AuthorizationStore;
  readonly transaction?: <T>(
    work: (view: ModuleStore) => Promise<T>
  ) => Promise<T>;
  readonly #database: ModuleDatabase;
  readonly #maintainPositions: boolean;
  readonly #maxParameters: number;
  readonly #scope: string;
  readonly #onCommit: SqliteModuleStoreOptions["onCommit"];
  readonly #transactions: boolean;
  readonly #turns = new Turns(REENTRY);

  constructor(options: SqliteModuleStoreOptions) {
    assertScope(options.scope);
    const joined = is(options.database, SQLiteTransaction);
    if (joined && options.durability === "commit") {
      throw new RangeError(
        'database is a transaction the host owns, which it may roll back: a commit is durable only when the host\'s is, so durability cannot be "commit"'
      );
    }
    const transactions = options.transactions ?? true;
    if (!transactions && joined) {
      throw new RangeError(
        "SqliteModuleStore cannot disable transactions when given a host transaction"
      );
    }
    if (!transactions && options.onCommit !== undefined) {
      throw new RangeError(
        "SqliteModuleStore onCommit requires interactive transactions"
      );
    }
    if (!transactions && options.maintainPositions === true) {
      throw new RangeError(
        "SqliteModuleStore maintainPositions requires interactive transactions"
      );
    }
    this.durability = joined ? "host" : (options.durability ?? "commit");
    this.#database = options.database;
    this.#maintainPositions = options.maintainPositions ?? transactions;
    this.#maxParameters = resolveMaxParameters(options.maxParameters);
    this.#scope = options.scope;
    this.#onCommit = options.onCommit;
    this.#transactions = transactions;

    if (transactions) {
      this.openAuthorizationStore = () =>
        new SqliteAuthorizationStore({
          database: this.#database,
          maxParameters: this.#maxParameters,
          scope: this.#scope,
        });
      this.transaction = <T>(
        work: (view: ModuleStore) => Promise<T>
      ): Promise<T> =>
        this.#turns.run(() =>
          this.#database.transaction((transaction) =>
            work(
              new SqliteModuleStore({
                database: transaction,
                maintainPositions: this.#maintainPositions,
                maxParameters: this.#maxParameters,
                scope: this.#scope,
                transactions: true,
                ...(this.#onCommit === undefined
                  ? {}
                  : { onCommit: this.#onCommit }),
              })
            )
          )
        );
    }
  }

  commit(write: ModuleStoreWrite): Promise<void> {
    let owned: ModuleStoreWrite;
    let rows: Rows;
    let preconditions: NormalizedPreconditions;
    try {
      owned = structuredClone(capturedWrite(write));
      rows = rowsOf(owned);
      preconditions = normalizePreconditions(owned.preconditions);
    } catch (error) {
      return Promise.reject(error);
    }
    return this.#turns.run(() => {
      if (this.#transactions) {
        return this.#database.transaction(async (transaction) => {
          await this.#applyCommit(transaction, owned, rows, preconditions);
          await this.#onCommit?.(transaction, owned);
        });
      }
      assertAtomicNonTransactionalCommit(owned, rows, preconditions);
      return this.#applyCommit(this.#database, owned, rows, preconditions);
    });
  }

  getModule(id: ModuleId): Promise<Module | null> {
    return this.#get(id, () =>
      this.#database
        .select(moduleColumns)
        .from(modules)
        .where(and(eq(modules.scope, this.#scope), eq(modules.id, id)))
    );
  }

  getManifest(contentId: ContentId): Promise<StoredManifest | null> {
    return this.#get(contentId, () =>
      this.#database
        .select(manifestColumns)
        .from(moduleManifests)
        .where(
          and(
            eq(moduleManifests.scope, this.#scope),
            eq(moduleManifests.contentId, contentId)
          )
        )
    );
  }

  async getInstallation(
    id: InstallationId
  ): Promise<StoredInstallation | null> {
    const row = await this.#get(id, () =>
      this.#database
        .select(installationColumns)
        .from(moduleInstallations)
        .where(
          and(
            eq(moduleInstallations.scope, this.#scope),
            eq(moduleInstallations.id, id)
          )
        )
    );
    return row === null ? null : installationOf(row);
  }

  #get<T>(
    id: string,
    read: () => PromiseLike<readonly T[]>
  ): Promise<T | null> {
    return this.#turns.run(async () =>
      storableText(id) ? ((await read())[0] ?? null) : null
    );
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
        read: (where, limit, offset) =>
          this.#database
            .select({ ...moduleColumns, position: modules.position })
            .from(modules)
            .where(where)
            .orderBy(
              this.#maintainPositions ? asc(modules.position) : asc(modules.id)
            )
            .limit(limit)
            .offset(offset),
        table: modules,
      };
    });
  }

  listModulesPage(
    query: ModuleIdPageQuery = {}
  ): Promise<Page<Module, string>> {
    return this.#keysetPage({
      filterColumn: modules.artifactId,
      filterValue: query.artifactId,
      keyColumn: modules.id,
      keyOf: (row) => row.id,
      map: (row: Module) => row,
      query,
      select: (executor, where, limit) =>
        executor
          .select(moduleColumns)
          .from(modules)
          .where(where)
          .orderBy(asc(modules.id))
          .limit(limit),
      table: modules,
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
        read: async (where, limit, offset) =>
          (
            await this.#database
              .select({
                ...installationColumns,
                position: moduleInstallations.position,
              })
              .from(moduleInstallations)
              .where(where)
              .orderBy(
                this.#maintainPositions
                  ? asc(moduleInstallations.position)
                  : asc(moduleInstallations.id)
              )
              .limit(limit)
              .offset(offset)
          ).map((row) => ({ ...installationOf(row), position: row.position })),
        table: moduleInstallations,
      };
    });
  }

  listInstallationsPage(
    query: InstallationIdPageQuery = {}
  ): Promise<Page<StoredInstallation, string>> {
    return this.#keysetPage({
      filterColumn: moduleInstallations.moduleId,
      filterValue: query.moduleId,
      keyColumn: moduleInstallations.id,
      keyOf: (stored) => stored.installation.id,
      map: installationOf,
      query,
      select: (executor, where, limit) =>
        executor
          .select(installationColumns)
          .from(moduleInstallations)
          .where(where)
          .orderBy(asc(moduleInstallations.id))
          .limit(limit),
      table: moduleInstallations,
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
        .orderBy(
          this.#maintainPositions
            ? asc(moduleManifests.position)
            : asc(moduleManifests.contentId)
        );
    });
  }

  listManifestsPage(
    query: ManifestIdPageQuery = {}
  ): Promise<Page<StoredManifest, string>> {
    return this.#keysetPage({
      filterColumn: moduleManifests.moduleId,
      filterValue: query.moduleId,
      keyColumn: moduleManifests.contentId,
      keyOf: (stored) => stored.contentId,
      map: (row: StoredManifest) => row,
      query,
      select: (executor, where, limit) =>
        executor
          .select(manifestColumns)
          .from(moduleManifests)
          .where(where)
          .orderBy(asc(moduleManifests.contentId))
          .limit(limit),
      table: moduleManifests,
    });
  }

  async #applyCommit(
    executor: SqliteExecutor,
    owned: ModuleStoreWrite,
    rows: Rows,
    preconditions: NormalizedPreconditions
  ): Promise<void> {
    const deleteInstallations = owned.deleteInstallations ?? [];
    const deleteModules = owned.deleteModules ?? [];
    await this.#assertUnconsumed(
      executor,
      preconditions,
      new Set<string>([
        ...deleteInstallations,
        ...rows.installations.map((row) => row.id),
      ]),
      new Set<string>([...deleteModules, ...rows.modules.map((row) => row.id)])
    );

    const positions = this.#maintainPositions
      ? await this.#positions(executor, owned)
      : { next: 0, start: 0 };

    const consumedInstallations = await this.#deleteConditional({
      checkNull: (id) => this.#checkInstallation(executor, id, null),
      executor,
      keyColumn: moduleInstallations.id,
      keys: deleteInstallations,
      label: "Installation",
      preconditions: preconditions.installations,
      table: moduleInstallations,
      where: (id, expected) => installationWhere(this.#scope, id, expected),
    });
    await this.#delete(
      executor,
      moduleManifests,
      moduleManifests.contentId,
      owned.deleteManifests ?? []
    );
    const consumedModules = await this.#deleteConditional({
      checkNull: (id) => this.#checkModule(executor, id, null),
      executor,
      keyColumn: modules.id,
      keys: deleteModules,
      label: "Module",
      preconditions: preconditions.modules,
      table: modules,
      where: (id, expected) => moduleWhere(this.#scope, id, expected),
    });
    await this.#putConditional({
      consumed: consumedModules,
      executor,
      keyColumn: modules.id,
      keyOf: (row) => row.id,
      label: "Module",
      positions,
      preconditions: preconditions.modules,
      records: rows.modules,
      table: modules,
      where: (id, expected) => moduleWhere(this.#scope, id, expected),
    });
    await this.#put(
      executor,
      moduleManifests,
      moduleManifests.contentId,
      rows.manifests,
      (row) => row.contentId,
      positions
    );
    await this.#putConditional({
      consumed: consumedInstallations,
      executor,
      keyColumn: moduleInstallations.id,
      keyOf: (row) => row.id,
      label: "Installation",
      positions,
      preconditions: preconditions.installations,
      records: rows.installations,
      table: moduleInstallations,
      where: (id, expected) => installationWhere(this.#scope, id, expected),
    });
    if (this.#maintainPositions) {
      await this.#savePositions(executor, positions);
    }
  }

  async #assertUnconsumed(
    executor: SqliteExecutor,
    preconditions: NormalizedPreconditions,
    touchedInstallations: ReadonlySet<string>,
    touchedModules: ReadonlySet<string>
  ): Promise<void> {
    for (const [id, expected] of preconditions.installations) {
      if (!touchedInstallations.has(id)) {
        await this.#checkInstallation(executor, id, expected);
      }
    }
    for (const [id, expected] of preconditions.modules) {
      if (!touchedModules.has(id)) {
        await this.#checkModule(executor, id, expected);
      }
    }
  }

  async #checkInstallation(
    executor: SqliteExecutor,
    id: InstallationId,
    expected: InstallationExpectation
  ): Promise<void> {
    if (!storableText(id)) {
      assertInstallationMatch(id, undefined, expected);
      return;
    }
    const [row] = await executor
      .select({
        generation: moduleInstallations.generation,
        holder: moduleInstallations.holder,
        leaseExpiresAt: moduleInstallations.leaseExpiresAt,
      })
      .from(moduleInstallations)
      .where(
        and(
          eq(moduleInstallations.scope, this.#scope),
          eq(moduleInstallations.id, id)
        )
      )
      .limit(1);
    assertInstallationMatch(id, row, expected);
  }

  async #checkModule(
    executor: SqliteExecutor,
    id: ModuleId,
    expected: ArtifactId | null
  ): Promise<void> {
    const row = storableText(id)
      ? (
          await executor
            .select({ artifactId: modules.artifactId })
            .from(modules)
            .where(and(eq(modules.scope, this.#scope), eq(modules.id, id)))
            .limit(1)
        )[0]
      : undefined;
    const actual = row?.artifactId ?? null;
    if (actual !== expected) {
      throw new ModuleStoreConflictError(
        `Module ${id} artifact is ${String(actual)}, not ${String(expected)}`
      );
    }
  }

  async #deleteConditional<K extends string, E>(input: {
    readonly checkNull: (id: K) => Promise<void>;
    readonly executor: SqliteExecutor;
    readonly keyColumn: SQLiteColumn;
    readonly keys: readonly K[];
    readonly label: string;
    readonly preconditions: ReadonlyMap<K, E | null>;
    readonly table: StoreTable;
    readonly where: (id: K, expected: E) => SQL | undefined;
  }): Promise<Set<K>> {
    const consumed = new Set<K>();
    const remaining: K[] = [];
    for (const id of input.keys) {
      if (!input.preconditions.has(id) || consumed.has(id)) {
        remaining.push(id);
        continue;
      }
      consumed.add(id);
      const expected = input.preconditions.get(id) ?? null;
      if (expected === null) {
        await input.checkNull(id);
        continue;
      }
      const deleted = await input.executor
        .delete(input.table)
        .where(input.where(id, expected))
        .returning({ id: input.keyColumn });
      if (deleted.length !== 1) {
        throw new ModuleStoreConflictError(
          `${input.label} ${id} precondition failed`
        );
      }
    }
    await this.#delete(input.executor, input.table, input.keyColumn, remaining);
    return consumed;
  }

  async #putConditional<
    TRecord extends Record<string, unknown>,
    K extends string,
    E,
  >(input: {
    readonly consumed: Set<K>;
    readonly executor: SqliteExecutor;
    readonly keyColumn: SQLiteColumn;
    readonly keyOf: (record: TRecord) => K;
    readonly label: string;
    readonly positions: Positions;
    readonly preconditions: ReadonlyMap<K, E | null>;
    readonly records: readonly TRecord[];
    readonly table: StoreTable;
    readonly where: (id: K, expected: E) => SQL | undefined;
  }): Promise<void> {
    const plain: TRecord[] = [];
    for (const row of input.records) {
      const key = input.keyOf(row);
      if (!input.preconditions.has(key) || input.consumed.has(key)) {
        plain.push(row);
        continue;
      }
      input.consumed.add(key);
      const expected = input.preconditions.get(key) ?? null;
      await this.#writeConditional(
        input.executor,
        input.table,
        input.keyColumn,
        row,
        expected === null ? null : input.where(key, expected),
        input.positions,
        `${input.label} ${key}`
      );
    }
    await this.#put(
      input.executor,
      input.table,
      input.keyColumn,
      plain,
      input.keyOf,
      input.positions
    );
  }

  async #writeConditional(
    executor: SqliteExecutor,
    table: StoreTable,
    keyColumn: SQLiteColumn,
    row: Record<string, unknown>,
    where: SQL | undefined | null,
    positions: Positions,
    label: string
  ): Promise<void> {
    if (where === null) {
      const position = this.#maintainPositions ? positions.next : 0;
      const inserted = await executor
        .insert(table)
        .values({ ...row, position, scope: this.#scope } as never)
        .onConflictDoNothing({ target: [table.scope, keyColumn] })
        .returning({ id: keyColumn });
      if (inserted.length !== 1) {
        throw new ModuleStoreConflictError(`${label} already exists`);
      }
      if (this.#maintainPositions) {
        positions.next += 1;
      }
      return;
    }
    const updated = await executor
      .update(table)
      .set(row as never)
      .where(where)
      .returning({ id: keyColumn });
    if (updated.length !== 1) {
      throw new ModuleStoreConflictError(`${label} precondition failed`);
    }
  }

  #runRead<T>(work: (executor: SqliteExecutor) => Promise<T>): Promise<T> {
    return this.#transactions
      ? this.#database.transaction((transaction) => work(transaction))
      : work(this.#database);
  }

  #keysetPage<
    TRow,
    TItem,
    Q extends { readonly cursor?: string; readonly limit?: number },
  >(input: {
    readonly filterColumn: SQLiteColumn;
    readonly filterValue: string | undefined;
    readonly keyColumn: SQLiteColumn;
    readonly keyOf: (item: TItem) => string;
    readonly map: (row: TRow) => TItem;
    readonly query: Q;
    readonly select: (
      executor: SqliteExecutor,
      where: SQL | undefined,
      limit: number
    ) => PromiseLike<readonly TRow[]>;
    readonly table: StoreTable;
  }): Promise<Page<TItem, string>> {
    let owned: Q & { readonly limit: number };
    try {
      owned = ownedIdPageQuery(capturedQuery(input.query));
    } catch (error) {
      return Promise.reject(error);
    }
    return this.#turns.run(() => {
      if (input.filterValue !== undefined && !storableText(input.filterValue)) {
        if (owned.cursor !== undefined) {
          return Promise.reject(new RangeError("Page cursor is invalid"));
        }
        return Promise.resolve({ items: [], total: 0 });
      }
      if (owned.cursor !== undefined && !storableText(owned.cursor)) {
        return Promise.reject(new RangeError("Page cursor is invalid"));
      }
      const filter = and(
        eq(input.table.scope, this.#scope),
        input.filterValue === undefined
          ? undefined
          : eq(input.filterColumn, input.filterValue)
      );
      return this.#runRead(async (executor) => {
        if (owned.cursor !== undefined) {
          const [anchor] = await executor
            .select({ key: input.keyColumn })
            .from(input.table)
            .where(and(filter, eq(input.keyColumn, owned.cursor)))
            .limit(1);
          if (anchor === undefined) {
            throw new RangeError("Page cursor is invalid");
          }
        }
        const [counted] = await executor
          .select({ total: count() })
          .from(input.table)
          .where(filter);
        const rows = await input.select(
          executor,
          and(
            filter,
            owned.cursor === undefined
              ? undefined
              : gt(input.keyColumn, owned.cursor)
          ),
          owned.limit + 1
        );
        return pageFromRows(
          rows.map(input.map),
          owned.limit,
          counted?.total ?? 0,
          input.keyOf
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
        limit: number,
        offset: number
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
      const offset = this.#maintainPositions
        ? 0
        : Math.max(0, owned.after ?? 0);
      const rows = await planned.read(
        and(
          eq(table.scope, this.#scope),
          this.#maintainPositions && owned.after !== undefined
            ? gt(table.position, owned.after)
            : undefined,
          planned.filter
        ),
        owned.limit + 1,
        offset
      );
      const items = rows.slice(0, owned.limit);
      const last = items.at(-1);
      const next = this.#maintainPositions
        ? last?.position
        : offset + items.length;
      return {
        items: items.map(({ position: _position, ...record }) => record as T),
        ...(rows.length > owned.limit && next !== undefined ? { next } : {}),
      };
    });
  }

  async #delete(
    executor: SqliteExecutor,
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
      await executor
        .delete(table)
        .where(and(eq(table.scope, this.#scope), inArray(key, batch)));
    }
  }

  async #existingKeys(
    executor: SqliteExecutor,
    table: StoreTable,
    keyColumn: SQLiteColumn,
    keys: readonly string[]
  ): Promise<Set<string>> {
    const existing = new Set<string>();
    const unique = [...new Set(keys.filter(storableText))];
    for (const batch of rowBatches(unique, 1, this.#maxParameters, 1)) {
      const found = await executor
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
    executor: SqliteExecutor,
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
      ? await this.#existingKeys(executor, table, keyColumn, records.map(keyOf))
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
      await executor
        .insert(table)
        .values(batch as never[])
        .onConflictDoUpdate({
          set: replace,
          target: [table.scope, keyColumn],
        });
    }
  }

  async #positions(
    executor: SqliteExecutor,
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
    const [counter] = await executor
      .select({ next: modulePositions.next })
      .from(modulePositions)
      .where(eq(modulePositions.scope, this.#scope));
    if (counter !== undefined) {
      return { next: counter.next, start: counter.next };
    }
    let highest = 0;
    for (const table of [modules, moduleManifests, moduleInstallations]) {
      const [last] = await executor
        .select({ position: max(table.position) })
        .from(table)
        .where(eq(table.scope, this.#scope));
      highest = Math.max(highest, Number(last?.position ?? 0));
    }
    return { next: highest + 1, start: Number.NaN };
  }

  async #savePositions(
    executor: SqliteExecutor,
    positions: Positions
  ): Promise<void> {
    if (positions.next === positions.start) {
      return;
    }
    await executor
      .insert(modulePositions)
      .values({ next: positions.next, scope: this.#scope })
      .onConflictDoUpdate({
        set: { next: positions.next },
        target: [modulePositions.scope],
      });
  }
}

function moduleWhere(
  scope: string,
  id: ModuleId,
  expected: ArtifactId
): SQL | undefined {
  if (!(storableText(id) && storableText(expected))) {
    throw new ModuleStoreConflictError(`Module ${id} precondition failed`);
  }
  return and(
    eq(modules.scope, scope),
    eq(modules.id, id),
    eq(modules.artifactId, expected)
  );
}

function installationWhere(
  scope: string,
  id: InstallationId,
  expected: InstallationPrecondition
): SQL | undefined {
  if (!storableText(id)) {
    throw new ModuleStoreConflictError(`Installation ${id} does not exist`);
  }
  const conditions: (SQL | undefined)[] = [
    eq(moduleInstallations.scope, scope),
    eq(moduleInstallations.id, id),
    eq(moduleInstallations.generation, expected.generation),
  ];
  if (expected.holder !== undefined) {
    if (expected.holder === null) {
      conditions.push(isNull(moduleInstallations.holder));
    } else if (storableText(expected.holder)) {
      conditions.push(eq(moduleInstallations.holder, expected.holder));
    } else {
      throw new ModuleStoreConflictError(
        `Installation ${id} holder precondition cannot match`
      );
    }
  }
  if (expected.leaseExpiresAt !== undefined) {
    conditions.push(
      expected.leaseExpiresAt === null
        ? isNull(moduleInstallations.leaseExpiresAt)
        : eq(moduleInstallations.leaseExpiresAt, expected.leaseExpiresAt)
    );
  }
  return and(...conditions);
}
