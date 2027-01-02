import type { Page, PageInput } from "@foundry/core/pagination";
import { EVENTS, type EventRecorder } from "@foundry/events/binding";
import { SqliteEvents } from "@foundry/events/binding/sqlite";
import { FILE_KINDS, type FileKind } from "@foundry/lib/file-classification";
import { buildPage, pageLimit } from "@foundry/lib/pagination";
import { ownedWrite } from "@foundry/lib/plain-json";
import type { Revision } from "@foundry/lib/revision";
import {
  assertScope,
  replacing,
  resolveMaxParameters,
  rowBatches,
  type SqliteDatabase,
  type SqliteTransaction,
  storableText,
  whyUnstorable,
  withCommitEffects,
} from "@foundry/lib/sqlite";
import { Turns } from "@foundry/lib/turns";
import {
  and,
  asc,
  count,
  eq,
  getTableColumns,
  inArray,
  ne,
  or,
} from "drizzle-orm";
import { WorkspaceConflictError } from "../errors";
import type {
  WorkspaceEntry,
  WorkspaceEntryId,
  WorkspaceId,
  WorkspaceRegistration,
} from "../schema";
import type {
  EntryCountQuery,
  EntryPageQuery,
  WorkspaceRemoval,
  WorkspaceSave,
  WorkspaceSelector,
  WorkspaceStore,
  WorkspaceStoreWrite,
} from "./index";
import {
  assertWritePreconditions,
  byPathThenId,
  entryCountQueryOf,
  entryPageQueryOf,
  pageInputOf,
  pageOffset,
} from "./order";
import { workspaceEntries, workspaces } from "./tables";

export type WorkspaceDatabase = SqliteDatabase;

export type WorkspaceTransaction = SqliteTransaction;

export interface SqliteWorkspaceStoreOptions {
  readonly database: WorkspaceDatabase;
  readonly events?: EventRecorder;
  readonly exactTotal?: boolean;
  readonly maxParameters?: number;
  readonly onCommit?: (
    transaction: WorkspaceTransaction,
    write: WorkspaceStoreWrite
  ) => Promise<void>;
  readonly scope: string;
  readonly [EVENTS]?: SqliteEvents;
}

type WorkspaceRow = typeof workspaces.$inferSelect;
type EntryRow = typeof workspaceEntries.$inferSelect;

const { scope: _workspaceScope, ...workspaceColumns } =
  getTableColumns(workspaces);

const { scope: _entryScope, ...entryColumns } =
  getTableColumns(workspaceEntries);

const replaceWorkspace = replacing(workspaceColumns, [workspaces.id]);
const replaceEntry = replacing(entryColumns, [
  workspaceEntries.id,
  workspaceEntries.workspaceId,
]);

const REENTRY =
  "SqliteWorkspaceStore was called from inside its own transaction or onCommit hook; use the view passed to the transaction's work, or the transaction passed to onCommit, instead";

export class SqliteWorkspaceStore implements WorkspaceStore {
  readonly [EVENTS]: SqliteEvents;
  readonly #database: WorkspaceDatabase;
  readonly #exactTotal: boolean;
  readonly #maxParameters: number;
  readonly #scope: string;
  readonly #onCommit: SqliteWorkspaceStoreOptions["onCommit"];
  readonly #turns = new Turns(REENTRY);

  constructor(options: SqliteWorkspaceStoreOptions) {
    assertScope(options.scope);
    this[EVENTS] = options[EVENTS] ?? new SqliteEvents("workspaces", options);
    this.#database = withCommitEffects(options.database);
    this.#exactTotal = options.exactTotal ?? true;
    this.#maxParameters = resolveMaxParameters(options.maxParameters);
    this.#scope = options.scope;
    this.#onCommit = options.onCommit;
  }

  commit(write: WorkspaceStoreWrite): Promise<void> {
    let owned: WorkspaceStoreWrite;
    let unstorable: RangeError | undefined;
    try {
      owned = ownedWrite(write);
      assertWritePreconditions(owned);
      unstorable = refuseUnstorable(owned);
    } catch (error) {
      return Promise.reject(error);
    }
    if (unstorable !== undefined) {
      return Promise.reject(unstorable);
    }
    return this.#turns.run(() =>
      this.#database.transaction(async (transaction) => {
        if (owned.workspace === undefined) {
          await this.#remove(transaction, owned);
        } else {
          await this.#save(transaction, owned);
        }
        await this[EVENTS].record(transaction, owned.events);
        await this.#onCommit?.(transaction, owned);
      })
    );
  }

  transaction<T>(work: (view: WorkspaceStore) => Promise<T>): Promise<T> {
    return this.#turns.run(() =>
      this.#database.transaction((transaction) =>
        work(
          new SqliteWorkspaceStore({
            [EVENTS]: this[EVENTS],
            database: transaction,
            exactTotal: this.#exactTotal,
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

  getWorkspace(
    selector: WorkspaceSelector
  ): Promise<WorkspaceRegistration | null> {
    if (typeof selector === "string") {
      return this.#getById(selector);
    }
    return "path" in selector
      ? this.#oldest(selector.path, workspaces.sourcePath)
      : this.#oldest(selector.sourceId, workspaces.sourceId);
  }

  #getById(workspaceId: WorkspaceId): Promise<WorkspaceRegistration | null> {
    return this.#turns.run(async () => {
      if (!storableText(workspaceId)) {
        return null;
      }
      const [row] = await this.#database
        .select(workspaceColumns)
        .from(workspaces)
        .where(
          and(eq(workspaces.scope, this.#scope), eq(workspaces.id, workspaceId))
        );
      return row ? registrationOf(row) : null;
    });
  }

  listWorkspaces(
    input?: PageInput<number>
  ): Promise<Page<WorkspaceRegistration, number>> {
    let query: PageInput<number>;
    try {
      query = pageInputOf(input);
    } catch (error) {
      return Promise.reject(error);
    }
    return this.#turns.run(() => {
      const limit = pageLimit(query.limit);
      const offset = pageOffset(query.cursor);
      const inScope = eq(workspaces.scope, this.#scope);
      return this.#database.transaction(async (transaction) => {
        const total = this.#exactTotal
          ? ((
              await transaction
                .select({ total: count() })
                .from(workspaces)
                .where(inScope)
            )[0]?.total ?? 0)
          : undefined;
        const rows = await transaction
          .select(workspaceColumns)
          .from(workspaces)
          .where(inScope)
          .orderBy(asc(workspaces.createdAt), asc(workspaces.id))
          .limit(limit + 1)
          .offset(offset);
        return buildPage(rows, limit, offset, total, registrationOf);
      });
    });
  }

  getEntry(
    workspaceId: WorkspaceId,
    entryId: WorkspaceEntryId
  ): Promise<WorkspaceEntry | null> {
    return this.#turns.run(async () => {
      if (!(storableText(workspaceId) && storableText(entryId))) {
        return null;
      }
      const [row] = await this.#database
        .select(entryColumns)
        .from(workspaceEntries)
        .where(
          and(
            eq(workspaceEntries.scope, this.#scope),
            eq(workspaceEntries.workspaceId, workspaceId),
            eq(workspaceEntries.id, entryId)
          )
        );
      return row ? entryOf(this.#scope, row) : null;
    });
  }

  listEntries(workspaceId: WorkspaceId): Promise<readonly WorkspaceEntry[]> {
    return this.#turns.run(async () => {
      if (!storableText(workspaceId)) {
        return [];
      }
      const rows = await this.#database
        .select(entryColumns)
        .from(workspaceEntries)
        .where(
          and(
            eq(workspaceEntries.scope, this.#scope),
            eq(workspaceEntries.workspaceId, workspaceId)
          )
        );
      return rows.map((row) => entryOf(this.#scope, row)).sort(byPathThenId);
    });
  }

  listEntriesPage(
    workspaceId: WorkspaceId,
    input?: EntryPageQuery
  ): Promise<Page<WorkspaceEntry, number>> {
    let query: EntryPageQuery;
    try {
      query = entryPageQueryOf(input);
    } catch (error) {
      return Promise.reject(error);
    }
    return this.#turns.run(() => {
      const limit = pageLimit(query.limit);
      const offset = pageOffset(query.cursor);
      if (
        !storableText(workspaceId) ||
        (query.type !== undefined && !storableText(query.type))
      ) {
        return Promise.resolve({ items: [], total: 0 });
      }
      const where = and(
        eq(workspaceEntries.scope, this.#scope),
        eq(workspaceEntries.workspaceId, workspaceId),
        query.type === undefined
          ? undefined
          : eq(workspaceEntries.type, query.type)
      );
      return this.#database.transaction(async (transaction) => {
        const total = this.#exactTotal
          ? ((
              await transaction
                .select({ total: count() })
                .from(workspaceEntries)
                .where(where)
            )[0]?.total ?? 0)
          : undefined;
        const rows = await transaction
          .select(entryColumns)
          .from(workspaceEntries)
          .where(where)
          .orderBy(asc(workspaceEntries.path), asc(workspaceEntries.id))
          .limit(limit + 1)
          .offset(offset);
        return buildPage(rows, limit, offset, total, (row) =>
          entryOf(this.#scope, row)
        );
      });
    });
  }

  countEntries(
    workspaceId: WorkspaceId,
    query?: EntryCountQuery
  ): Promise<number> {
    let owned: EntryCountQuery;
    try {
      owned = entryCountQueryOf(query);
    } catch (error) {
      return Promise.reject(error);
    }
    return this.#turns.run(async () => {
      if (
        !storableText(workspaceId) ||
        (owned.type !== undefined && !storableText(owned.type))
      ) {
        return 0;
      }
      const [counted] = await this.#database
        .select({ total: count() })
        .from(workspaceEntries)
        .where(
          and(
            eq(workspaceEntries.scope, this.#scope),
            eq(workspaceEntries.workspaceId, workspaceId),
            owned.type === undefined
              ? undefined
              : eq(workspaceEntries.type, owned.type)
          )
        );
      return counted?.total ?? 0;
    });
  }

  #oldest(
    value: string,
    column: typeof workspaces.sourcePath | typeof workspaces.sourceId
  ): Promise<WorkspaceRegistration | null> {
    return this.#turns.run(async () => {
      if (!storableText(value)) {
        return null;
      }
      const [row] = await this.#database
        .select(workspaceColumns)
        .from(workspaces)
        .where(and(eq(workspaces.scope, this.#scope), eq(column, value)))
        .orderBy(asc(workspaces.createdAt), asc(workspaces.id))
        .limit(1);
      return row ? registrationOf(row) : null;
    });
  }

  async #save(
    transaction: WorkspaceTransaction,
    write: WorkspaceSave
  ): Promise<void> {
    if (write.createOnly === true) {
      await this.#createWorkspace(transaction, write.workspace);
    } else if (write.expectedRevision === undefined) {
      await this.#putWorkspace(transaction, write.workspace);
    } else {
      await this.#updateWorkspaceIfRevision(
        transaction,
        write.workspace,
        write.expectedRevision
      );
    }
    await this.#deleteEntries(
      transaction,
      write.workspace.id,
      (write.deleteEntries ?? []).filter(storableText)
    );
    await this.#putEntries(transaction, write.putEntries ?? []);
  }

  async #remove(
    transaction: WorkspaceTransaction,
    write: WorkspaceRemoval
  ): Promise<void> {
    const workspaceId = write.removeWorkspace;
    if (write.expectedRevision !== undefined) {
      if (!storableText(workspaceId)) {
        throw new WorkspaceConflictError(
          workspaceId,
          "Workspace changed before removal"
        );
      }
      const removed = await transaction
        .delete(workspaces)
        .where(
          and(
            eq(workspaces.scope, this.#scope),
            eq(workspaces.id, workspaceId),
            eq(workspaces.revision, write.expectedRevision)
          )
        )
        .returning({ id: workspaces.id });
      if (removed.length === 0) {
        throw new WorkspaceConflictError(
          workspaceId,
          "Workspace changed before removal"
        );
      }
      await transaction
        .delete(workspaceEntries)
        .where(
          and(
            eq(workspaceEntries.scope, this.#scope),
            eq(workspaceEntries.workspaceId, workspaceId)
          )
        );
      return;
    }
    if (!storableText(workspaceId)) {
      return;
    }
    await transaction
      .delete(workspaceEntries)
      .where(
        and(
          eq(workspaceEntries.scope, this.#scope),
          eq(workspaceEntries.workspaceId, workspaceId)
        )
      );
    await transaction
      .delete(workspaces)
      .where(
        and(eq(workspaces.scope, this.#scope), eq(workspaces.id, workspaceId))
      );
  }

  async #createWorkspace(
    transaction: WorkspaceTransaction,
    workspace: WorkspaceRegistration
  ): Promise<void> {
    const inserted = await transaction
      .insert(workspaces)
      .values(rowOfWorkspace(this.#scope, workspace))
      .onConflictDoNothing({ target: [workspaces.scope, workspaces.id] })
      .returning({ id: workspaces.id });
    if (inserted.length === 0) {
      throw new WorkspaceConflictError(
        workspace.id,
        "Workspace already exists"
      );
    }
    const duplicateClaim =
      workspace.source.sourceId === null
        ? eq(workspaces.sourcePath, workspace.source.path)
        : or(
            eq(workspaces.sourcePath, workspace.source.path),
            eq(workspaces.sourceId, workspace.source.sourceId)
          );
    const [incumbent] = await transaction
      .select({ id: workspaces.id })
      .from(workspaces)
      .where(
        and(
          eq(workspaces.scope, this.#scope),
          ne(workspaces.id, workspace.id),
          duplicateClaim
        )
      )
      .limit(1);
    if (incumbent !== undefined) {
      throw new WorkspaceConflictError(
        workspace.id,
        "Workspace already exists"
      );
    }
  }

  async #updateWorkspaceIfRevision(
    transaction: WorkspaceTransaction,
    workspace: WorkspaceRegistration,
    expectedRevision: Revision
  ): Promise<void> {
    const updated = await transaction
      .update(workspaces)
      .set({
        createdAt: workspace.createdAt,
        lastReconciledAt: workspace.lastReconciledAt,
        name: workspace.name,
        revision: workspace.revision,
        sourceId: workspace.source.sourceId,
        sourceKind: workspace.source.kind,
        sourcePath: workspace.source.path,
        updatedAt: workspace.updatedAt,
      })
      .where(
        and(
          eq(workspaces.scope, this.#scope),
          eq(workspaces.id, workspace.id),
          eq(workspaces.revision, expectedRevision)
        )
      )
      .returning({ id: workspaces.id });
    if (updated.length === 0) {
      throw new WorkspaceConflictError(
        workspace.id,
        "Workspace changed before commit"
      );
    }
  }

  async #deleteEntries(
    transaction: WorkspaceTransaction,
    workspaceId: WorkspaceId,
    ids: readonly WorkspaceEntryId[]
  ): Promise<void> {
    for (const batch of rowBatches(ids, 1, this.#maxParameters, 2)) {
      await transaction
        .delete(workspaceEntries)
        .where(
          and(
            eq(workspaceEntries.scope, this.#scope),
            eq(workspaceEntries.workspaceId, workspaceId),
            inArray(workspaceEntries.id, batch)
          )
        );
    }
  }

  async #putEntries(
    transaction: WorkspaceTransaction,
    entries: readonly WorkspaceEntry[]
  ): Promise<void> {
    const rows = entries.map((entry) => rowOfEntry(this.#scope, entry));
    for (const batch of rowBatches(rows, ENTRY_COLUMNS, this.#maxParameters)) {
      await transaction
        .insert(workspaceEntries)
        .values(batch)
        .onConflictDoUpdate({
          set: replaceEntry,
          target: [
            workspaceEntries.scope,
            workspaceEntries.workspaceId,
            workspaceEntries.id,
          ],
        });
    }
  }

  async #putWorkspace(
    transaction: WorkspaceTransaction,
    workspace: WorkspaceRegistration
  ): Promise<void> {
    await transaction
      .insert(workspaces)
      .values(rowOfWorkspace(this.#scope, workspace))
      .onConflictDoUpdate({
        set: replaceWorkspace,
        target: [workspaces.scope, workspaces.id],
      });
  }
}

function registrationOf(
  row: Omit<WorkspaceRow, "scope">
): WorkspaceRegistration {
  return {
    createdAt: row.createdAt,
    id: row.id,
    lastReconciledAt: row.lastReconciledAt,
    name: row.name,
    revision: row.revision,
    source: {
      kind: row.sourceKind,
      path: row.sourcePath,
      sourceId: row.sourceId,
    },
    updatedAt: row.updatedAt,
  };
}

function rowOfWorkspace(
  scope: string,
  workspace: WorkspaceRegistration
): WorkspaceRow {
  return {
    createdAt: workspace.createdAt,
    id: workspace.id,
    lastReconciledAt: workspace.lastReconciledAt,
    name: workspace.name,
    revision: workspace.revision,
    scope,
    sourceId: workspace.source.sourceId,
    sourceKind: workspace.source.kind,
    sourcePath: workspace.source.path,
    updatedAt: workspace.updatedAt,
  };
}

const ENTRY_VARIANTS: Readonly<
  Record<
    WorkspaceEntry["type"],
    {
      readonly columns: readonly VariantColumn[];
      readonly required: readonly VariantColumn[];
    }
  >
> = {
  device: { columns: [], required: [] },
  directory: { columns: [], required: [] },
  file: {
    columns: ["bytes", "digest", "extension", "kind", "mime"],
    required: ["bytes", "digest", "kind"],
  },
  pipe: { columns: [], required: [] },
  socket: { columns: [], required: [] },
  symlink: { columns: ["target"], required: ["target"] },
};

type VariantColumn =
  | "bytes"
  | "digest"
  | "extension"
  | "kind"
  | "mime"
  | "target";

const VARIANT_COLUMNS: readonly VariantColumn[] = [
  "bytes",
  "digest",
  "extension",
  "kind",
  "mime",
  "target",
];

function entryOf(scope: string, row: Omit<EntryRow, "scope">): WorkspaceEntry {
  const variant = Object.hasOwn(ENTRY_VARIANTS, row.type)
    ? ENTRY_VARIANTS[row.type]
    : undefined;
  const fault =
    variant === undefined
      ? `column type holds ${JSON.stringify(row.type)}, which is no entry type`
      : variantFault(row, variant);
  if (fault !== undefined) {
    throw new Error(
      `SqliteWorkspaceStore cannot read entry ${JSON.stringify(row.id)} of Workspace ${JSON.stringify(row.workspaceId)} in scope ${JSON.stringify(scope)}: ${fault}`
    );
  }
  const common = {
    createdAt: row.createdAt,
    id: row.id,
    name: row.name,
    path: row.path,
    updatedAt: row.updatedAt,
    workspaceId: row.workspaceId,
  };
  switch (row.type) {
    case "file":
      return {
        ...common,
        bytes: row.bytes as number,
        digest: row.digest as string,
        extension: row.extension,
        kind: row.kind as FileKind,
        mime: row.mime,
        type: row.type,
      };
    case "symlink":
      return { ...common, target: row.target as string, type: row.type };
    default:
      return { ...common, type: row.type };
  }
}

function variantFault(
  row: Omit<EntryRow, "scope">,
  variant: (typeof ENTRY_VARIANTS)[WorkspaceEntry["type"]]
): string | undefined {
  const missing = variant.required.find((column) => row[column] === null);
  if (missing !== undefined) {
    return `column ${missing} is null on a ${row.type} row`;
  }
  const foreign = VARIANT_COLUMNS.find(
    (column) => !variant.columns.includes(column) && row[column] !== null
  );
  if (foreign !== undefined) {
    return `column ${foreign} holds a value on a ${row.type} row, which has none`;
  }
  if (row.kind !== null && !FILE_KINDS.includes(row.kind)) {
    return `column kind holds ${JSON.stringify(row.kind)}, which is no file kind`;
  }
}

function rowOfEntry(scope: string, entry: WorkspaceEntry): EntryRow {
  return {
    bytes: entry.type === "file" ? entry.bytes : null,
    createdAt: entry.createdAt,
    digest: entry.type === "file" ? entry.digest : null,
    extension: entry.type === "file" ? entry.extension : null,
    id: entry.id,
    kind: entry.type === "file" ? entry.kind : null,
    mime: entry.type === "file" ? entry.mime : null,
    name: entry.name,
    path: entry.path,
    scope,
    target: entry.type === "symlink" ? entry.target : null,
    type: entry.type,
    updatedAt: entry.updatedAt,
    workspaceId: entry.workspaceId,
  };
}

type Put = readonly [
  field: string,
  value: unknown,
  kind: "integer" | "text" | "time",
];

function refuseUnstorable(write: WorkspaceStoreWrite): RangeError | undefined {
  const field = unstorableField(write);
  return field === undefined
    ? undefined
    : new RangeError(
        `SqliteWorkspaceStore cannot store ${field.name}: ${field.reason}`
      );
}

function unstorableField(
  write: WorkspaceStoreWrite
): { readonly name: string; readonly reason: string } | undefined {
  const puts: Put[] = [
    ...(write.expectedRevision === undefined
      ? []
      : ([["expectedRevision", write.expectedRevision, "integer"]] as Put[])),
    ...(write.workspace === undefined
      ? []
      : registrationPuts("workspace", write.workspace)),
    ...(write.putEntries ?? []).flatMap((entry, index) =>
      entryPuts(`putEntries[${index}]`, entry)
    ),
  ];
  for (const [name, value, kind] of puts) {
    const reason = whyUnstorable(value, kind);
    if (reason !== undefined) {
      return { name, reason };
    }
  }
}

function registrationPuts(at: string, workspace: WorkspaceRegistration): Put[] {
  return [
    [`${at}.id`, workspace.id, "text"],
    [`${at}.name`, workspace.name, "text"],
    [`${at}.source.kind`, workspace.source.kind, "text"],
    [`${at}.source.path`, workspace.source.path, "text"],
    [`${at}.source.sourceId`, workspace.source.sourceId, "text"],
    [`${at}.createdAt`, workspace.createdAt, "integer"],
    [`${at}.revision`, workspace.revision, "integer"],
    [`${at}.updatedAt`, workspace.updatedAt, "integer"],
    [`${at}.lastReconciledAt`, workspace.lastReconciledAt, "integer"],
  ];
}

function entryPuts(at: string, entry: WorkspaceEntry): Put[] {
  const common: Put[] = [
    [`${at}.id`, entry.id, "text"],
    [`${at}.workspaceId`, entry.workspaceId, "text"],
    [`${at}.type`, entry.type, "text"],
    [`${at}.name`, entry.name, "text"],
    [`${at}.path`, entry.path, "text"],
    [`${at}.createdAt`, entry.createdAt, "integer"],
    [`${at}.updatedAt`, entry.updatedAt, "integer"],
  ];
  switch (entry.type) {
    case "file":
      return [
        ...common,
        [`${at}.bytes`, entry.bytes, "integer"],
        [`${at}.digest`, entry.digest, "text"],
        [`${at}.extension`, entry.extension, "text"],
        [`${at}.kind`, entry.kind, "text"],
        [`${at}.mime`, entry.mime, "text"],
      ];
    case "symlink":
      return [...common, [`${at}.target`, entry.target, "text"]];
    default:
      return common;
  }
}

const ENTRY_COLUMNS = Object.keys(getTableColumns(workspaceEntries)).length;
