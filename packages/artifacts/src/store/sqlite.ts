import type { Page } from "@foundry/core/pagination";
import { EVENTS, type EventRecorder } from "@foundry/events/binding";
import { SqliteEvents } from "@foundry/events/binding/sqlite";
import { pageFromRows } from "@foundry/lib/pagination";
import { checkExpectedRevisions, type Revision } from "@foundry/lib/revision";
import {
  assertScope,
  batches,
  maxBatchRows,
  replacing,
  resolveMaxParameters,
  rowBatches,
  type SqliteDatabase,
  type SqliteTransaction,
  storableText,
  whyUnstorable,
  withCommitEffects,
} from "@foundry/lib/sqlite";
import type { Clock, Timestamp } from "@foundry/lib/time";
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
  isNotNull,
  isNull,
  ne,
  or,
  sql,
} from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";
import { SQLiteTransaction } from "drizzle-orm/sqlite-core";
import {
  type ReclaimOrphanBlobFilesResult,
  reclaimOrphanBlobFiles,
} from "../blob-gc";
import type { BlobFiles } from "../blob-staging";
import { StaleContentError } from "../errors";
import type { ArtifactId, BlobId, ContentId } from "../ids";
import type {
  ArtifactCursor,
  NormalizedBlobPageQuery,
  NormalizedContentPageQuery,
} from "../listing";
import {
  compareCreated,
  ownedBlobPageQuery,
  ownedContentPageQuery,
  ownedListQuery,
} from "../listing";
import type { Artifact, Blob, Content } from "../schema";
import type {
  ArtifactListing,
  ArtifactListQuery,
  ArtifactStore,
  ArtifactStoreDurability,
  ArtifactStoreWrite,
  BlobListing,
  BlobPageQuery,
  BlobReferences,
  ContentLookup,
  ContentPageQuery,
} from "./index";
import { normalizeStoredContent, ownedWrite } from "./owned";
import {
  artifactBlobChunks,
  artifactBlobs,
  artifactContentBlobs,
  artifactContents,
  artifacts,
} from "./tables";

export type ArtifactDatabase = SqliteDatabase;

export type ArtifactDatabaseTransaction = SqliteTransaction;

export interface PruneOrphanBlobFilesOptions {
  readonly clock?: Clock;
  readonly database: ArtifactDatabase;
  readonly files: BlobFiles;
  readonly orphanGraceMs?: number;
  readonly signal?: AbortSignal;
}

export type PruneOrphanBlobFilesResult = ReclaimOrphanBlobFilesResult;

export function pruneOrphanBlobFiles(
  options: PruneOrphanBlobFilesOptions
): Promise<PruneOrphanBlobFilesResult> {
  if (is(options.database, SQLiteTransaction)) {
    return Promise.reject(
      new Error(
        "Cannot prune orphan blob files over a host transaction: files its records stop naming may be named again. Run pruneOrphanBlobFiles over the durable database outside the host transaction."
      )
    );
  }
  const { database } = options;
  return reclaimOrphanBlobFiles({
    ...(options.clock === undefined ? {} : { clock: options.clock }),
    files: options.files,
    isRetained: async (path) => {
      if (!storableText(path)) {
        return false;
      }
      return await database.transaction(async (tx) => {
        const [row] = await tx
          .select({ id: artifactBlobs.id })
          .from(artifactBlobs)
          .where(eq(artifactBlobs.path, path))
          .limit(1);
        return row !== undefined;
      });
    },
    listRetainedPaths: async () =>
      await database.transaction(async (tx) => {
        const rows = await tx
          .select({ path: artifactBlobs.path })
          .from(artifactBlobs)
          .where(isNotNull(artifactBlobs.path));
        return new Set(
          rows.flatMap((row) => (row.path === null ? [] : [row.path]))
        );
      }),
    ...(options.orphanGraceMs === undefined
      ? {}
      : { orphanGraceMs: options.orphanGraceMs }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
}

export interface SqliteArtifactStoreOptions {
  readonly database: ArtifactDatabase;
  readonly durability?: ArtifactStoreDurability;
  readonly events?: EventRecorder;
  readonly exactTotal?: boolean;
  readonly maxParameters?: number;
  readonly onCommit?: (
    transaction: ArtifactDatabaseTransaction,
    write: ArtifactStoreWrite
  ) => Promise<void>;
  readonly scope: string;
  readonly [EVENTS]?: SqliteEvents;
}

type ContentRow = typeof artifactContents.$inferSelect;
type BlobRow = typeof artifactBlobs.$inferSelect;

const {
  idLower: _idLower,
  idOrder: _idOrder,
  nameLower: _nameLower,
  scope: _artifactScope,
  textUnits: _textUnits,
  typeLower: _typeLower,
  ...artifactColumns
} = getTableColumns(artifacts);

const { scope: _contentScope, ...contentColumns } =
  getTableColumns(artifactContents);

const { scope: _blobScope, ...blobColumns } = getTableColumns(artifactBlobs);

const replaceArtifact = replacing(getTableColumns(artifacts), [
  artifacts.scope,
  artifacts.id,
]);
const replaceContent = replacing(getTableColumns(artifactContents), [
  artifactContents.scope,
  artifactContents.id,
]);
const replaceBlob = replacing(getTableColumns(artifactBlobs), [
  artifactBlobs.scope,
  artifactBlobs.id,
]);

const REENTRY =
  "SqliteArtifactStore was called from inside its own transaction or onCommit hook; use the view passed to the transaction's work, or the transaction passed to onCommit, instead";

const SETTLED = "Artifact store transaction has settled";

export class SqliteArtifactStore implements ArtifactStore {
  readonly durability: ArtifactStoreDurability;
  readonly [EVENTS]: SqliteEvents;
  readonly #database: ArtifactDatabase;
  readonly #exactTotal: boolean;
  readonly #maxParameters: number;
  readonly #scope: string;
  readonly #onCommit: SqliteArtifactStoreOptions["onCommit"];
  readonly #turns = new Turns(REENTRY);
  // biome-ignore lint/style/useReadonlyClassProperties: `transaction` sets it on the view it makes.
  #open: { value: boolean } | undefined;

  constructor(options: SqliteArtifactStoreOptions) {
    assertScope(options.scope);
    const joined = is(options.database, SQLiteTransaction);
    if (joined && options.durability === "commit") {
      throw new RangeError(
        'database is a transaction the host owns, which it may roll back: a commit is durable only when the host\'s is, so durability cannot be "commit"'
      );
    }
    this.durability = joined ? "host" : (options.durability ?? "commit");
    this[EVENTS] = options[EVENTS] ?? new SqliteEvents("artifacts", options);
    this.#database = withCommitEffects(options.database);
    this.#exactTotal = options.exactTotal ?? true;
    this.#maxParameters = resolveMaxParameters(options.maxParameters);
    this.#scope = options.scope;
    this.#onCommit = options.onCommit;
  }

  commit(write: ArtifactStoreWrite): Promise<void> {
    let owned: ArtifactStoreWrite;
    try {
      owned = ownedWrite(write);
    } catch (error) {
      return Promise.reject(error);
    }
    return this.#run(() => {
      let rows: WriteRows;
      try {
        rows = writeRows(this.#scope, owned);
      } catch (error) {
        return Promise.reject(error);
      }
      return this.#database.transaction(async (transaction) => {
        await this.#checkPreconditions(transaction, owned.preconditions);
        await this.#apply(transaction, rows);
        await this[EVENTS].record(transaction, owned.events);
        await this.#onCommit?.(transaction, owned);
      });
    });
  }

  transaction<T>(work: (view: ArtifactStore) => Promise<T>): Promise<T> {
    return this.#run(() =>
      this.#database.transaction(async (transaction) => {
        const view = new SqliteArtifactStore({
          [EVENTS]: this[EVENTS],
          database: transaction,
          exactTotal: this.#exactTotal,
          maxParameters: this.#maxParameters,
          scope: this.#scope,
          ...(this.#onCommit === undefined ? {} : { onCommit: this.#onCommit }),
        });
        const open = { value: true };
        view.#open = open;
        try {
          return await work(view);
        } finally {
          open.value = false;
          await view.#turns.run(() => Promise.resolve());
        }
      })
    );
  }

  getArtifact(id: ArtifactId): Promise<Artifact | null> {
    return this.#run(async () => {
      if (!storableText(id)) {
        return null;
      }
      const [row] = await this.#database
        .select(artifactColumns)
        .from(artifacts)
        .where(and(eq(artifacts.scope, this.#scope), eq(artifacts.id, id)));
      return row ?? null;
    });
  }

  getContent(id: ContentId): Promise<Content | null> {
    return this.#run(async () => {
      if (!storableText(id)) {
        return null;
      }
      const [row] = await this.#database
        .select(contentColumns)
        .from(artifactContents)
        .where(
          and(
            eq(artifactContents.scope, this.#scope),
            eq(artifactContents.id, id)
          )
        );
      return row ? normalizeStoredContent(row) : null;
    });
  }

  getBlob(id: BlobId): Promise<Blob | null> {
    return this.#run(async () => {
      if (!storableText(id)) {
        return null;
      }
      const [row] = await this.#database
        .select(blobColumns)
        .from(artifactBlobs)
        .where(
          and(eq(artifactBlobs.scope, this.#scope), eq(artifactBlobs.id, id))
        );
      return row ? blobOf(this.#scope, row) : null;
    });
  }

  getBlobByPath(path: string): Promise<Blob | null> {
    return this.#run(async () => {
      if (!storableText(path)) {
        return null;
      }
      const [row] = await this.#database
        .select(blobColumns)
        .from(artifactBlobs)
        .where(
          and(
            eq(artifactBlobs.scope, this.#scope),
            eq(artifactBlobs.path, path)
          )
        )
        .limit(1);
      return row ? blobOf(this.#scope, row) : null;
    });
  }

  findBlobs(digest: string): Promise<readonly Blob[]> {
    return this.#run(async () => {
      if (!storableText(digest)) {
        return [];
      }
      const rows = await this.#database
        .select(blobColumns)
        .from(artifactBlobs)
        .where(
          and(
            eq(artifactBlobs.scope, this.#scope),
            eq(artifactBlobs.digest, digest)
          )
        );
      return rows.map((row) => blobOf(this.#scope, row));
    });
  }

  getContentByLookup(
    artifactId: ArtifactId,
    by: ContentLookup
  ): Promise<Content | null> {
    const { messageId, sessionId } = by;
    return this.#run(async () => {
      if (
        !storableText(artifactId) ||
        typeof sessionId !== "string" ||
        typeof messageId !== "string"
      ) {
        return null;
      }
      if (!(storableText(sessionId) && storableText(messageId))) {
        const rows = await this.#database
          .select(contentColumns)
          .from(artifactContents)
          .where(
            and(
              eq(artifactContents.scope, this.#scope),
              eq(artifactContents.artifactId, artifactId)
            )
          );
        const match = rows
          .filter(
            (row) =>
              row.metadata.sessionId === sessionId &&
              row.metadata.messageId === messageId
          )
          .sort(compareCreated)
          .at(-1);
        return match ? normalizeStoredContent(match) : null;
      }
      const rows = await this.#database
        .select(contentColumns)
        .from(artifactContents)
        .where(
          and(
            eq(artifactContents.scope, this.#scope),
            eq(artifactContents.artifactId, artifactId),
            sql`json_type(${artifactContents.metadata}, '$.sessionId') = 'text'`,
            sql`json_extract(${artifactContents.metadata}, '$.sessionId') = ${sessionId}`,
            sql`json_type(${artifactContents.metadata}, '$.messageId') = 'text'`,
            sql`json_extract(${artifactContents.metadata}, '$.messageId') = ${messageId}`
          )
        );
      const match = rows.sort(compareCreated).at(-1);
      return match ? normalizeStoredContent(match) : null;
    });
  }

  getContentByTag(
    artifactId: ArtifactId,
    tag: string
  ): Promise<Content | null> {
    return this.#run(async () => {
      if (!(storableText(artifactId) && storableText(tag))) {
        return null;
      }
      const [row] = await this.#database
        .select(contentColumns)
        .from(artifactContents)
        .where(
          and(
            eq(artifactContents.scope, this.#scope),
            eq(artifactContents.artifactId, artifactId),
            eq(artifactContents.tag, tag)
          )
        )
        .limit(1);
      return row ? normalizeStoredContent(row) : null;
    });
  }

  findReferences(id: BlobId): Promise<BlobReferences> {
    return this.#run(() => {
      if (!storableText(id)) {
        return Promise.resolve({ blobIds: [], contentIds: [] });
      }
      return this.#database.transaction(async (transaction) => {
        const contents = await transaction
          .select({ id: artifactContentBlobs.contentId })
          .from(artifactContentBlobs)
          .where(
            and(
              eq(artifactContentBlobs.scope, this.#scope),
              eq(artifactContentBlobs.blobId, id)
            )
          );
        const chunked = await transaction
          .select({ id: artifactBlobChunks.blobId })
          .from(artifactBlobChunks)
          .where(
            and(
              eq(artifactBlobChunks.scope, this.#scope),
              eq(artifactBlobChunks.chunkId, id)
            )
          );
        return {
          blobIds: chunked.map((row) => row.id),
          contentIds: contents.map((row) => row.id),
        };
      });
    });
  }

  listArtifacts(query: ArtifactListQuery): Promise<ArtifactListing> {
    let owned: ArtifactListQuery;
    try {
      owned = ownedListQuery(query);
    } catch (error) {
      return Promise.reject(error);
    }
    return this.#listArtifacts(owned);
  }

  #listArtifacts(query: ArtifactListQuery): Promise<ArtifactListing> {
    return this.#run(() => {
      const needle = query.text?.toLowerCase();
      if (
        (query.type !== undefined && !storableText(query.type)) ||
        needle?.includes("\u0000")
      ) {
        return Promise.resolve({ artifacts: [], total: 0 });
      }
      let statusPredicate: SQL | undefined;
      if (query.status !== undefined) {
        statusPredicate = eq(artifacts.status, query.status);
      } else if (query.includeArchived !== true) {
        statusPredicate = ne(artifacts.status, "archived");
      }
      const matches = and(
        eq(artifacts.scope, this.#scope),
        statusPredicate,
        query.type === undefined ? undefined : eq(artifacts.type, query.type),
        needle === undefined ? undefined : textMatch(needle)
      );
      if (!this.#exactTotal) {
        return this.#database
          .select(artifactColumns)
          .from(artifacts)
          .where(
            and(
              matches,
              query.after === undefined ? undefined : afterCursor(query.after)
            )
          )
          .orderBy(asc(artifacts.createdAt), asc(artifacts.idOrder))
          .limit(query.limit)
          .then((page) => ({ artifacts: page }));
      }
      return this.#database.transaction(async (transaction) => {
        const [counted] = await transaction
          .select({ total: count() })
          .from(artifacts)
          .where(matches);
        const page = await transaction
          .select(artifactColumns)
          .from(artifacts)
          .where(
            and(
              matches,
              query.after === undefined ? undefined : afterCursor(query.after)
            )
          )
          .orderBy(asc(artifacts.createdAt), asc(artifacts.idOrder))
          .limit(query.limit);
        return { artifacts: page, total: counted?.total ?? 0 };
      });
    });
  }

  listBlobs(): Promise<readonly BlobListing[]> {
    return this.#run(async () => {
      const rows = await this.#database
        .select({ id: artifactBlobs.id, path: artifactBlobs.path })
        .from(artifactBlobs)
        .where(eq(artifactBlobs.scope, this.#scope));
      return rows.map((row) =>
        row.path === null ? { id: row.id } : { id: row.id, path: row.path }
      );
    });
  }

  listBlobsPage(query?: BlobPageQuery): Promise<Page<BlobListing, BlobId>> {
    let owned: NormalizedBlobPageQuery;
    try {
      owned = ownedBlobPageQuery(query);
    } catch (error) {
      return Promise.reject(error);
    }
    return this.#run(async () => {
      if (owned.cursor !== undefined && !storableText(owned.cursor)) {
        return { items: [] };
      }
      const rows = await this.#database
        .select({ id: artifactBlobs.id, path: artifactBlobs.path })
        .from(artifactBlobs)
        .where(
          and(
            eq(artifactBlobs.scope, this.#scope),
            owned.cursor === undefined
              ? undefined
              : gt(artifactBlobs.id, owned.cursor)
          )
        )
        .orderBy(asc(artifactBlobs.id))
        .limit(owned.limit + 1);
      return pageFromRows(
        rows.map((row) =>
          row.path === null ? { id: row.id } : { id: row.id, path: row.path }
        ),
        owned.limit,
        undefined,
        (blob) => blob.id
      );
    });
  }

  listContents(artifactId?: ArtifactId): Promise<readonly Content[]> {
    return this.#run(async () => {
      if (artifactId !== undefined && !storableText(artifactId)) {
        return [];
      }
      const rows = await this.#database
        .select(contentColumns)
        .from(artifactContents)
        .where(
          and(
            eq(artifactContents.scope, this.#scope),
            artifactId === undefined
              ? undefined
              : eq(artifactContents.artifactId, artifactId)
          )
        );
      return rows.map(normalizeStoredContent);
    });
  }

  listContentsPage(
    query?: ContentPageQuery
  ): Promise<Page<Content, ContentId>> {
    let owned: NormalizedContentPageQuery;
    try {
      owned = ownedContentPageQuery(query);
    } catch (error) {
      return Promise.reject(error);
    }
    return this.#run(async () => {
      if (
        (owned.artifactId !== undefined && !storableText(owned.artifactId)) ||
        (owned.cursor !== undefined && !storableText(owned.cursor))
      ) {
        return { items: [] };
      }
      const states = owned.states?.filter(storableText);
      if (owned.states !== undefined && (states?.length ?? 0) === 0) {
        return { items: [] };
      }
      const rows = await this.#database
        .select(contentColumns)
        .from(artifactContents)
        .where(
          and(
            eq(artifactContents.scope, this.#scope),
            owned.artifactId === undefined
              ? undefined
              : eq(artifactContents.artifactId, owned.artifactId),
            states === undefined
              ? undefined
              : inArray(artifactContents.state, states),
            owned.tagged === true ? isNotNull(artifactContents.tag) : undefined,
            owned.tagged === false ? isNull(artifactContents.tag) : undefined,
            owned.cursor === undefined
              ? undefined
              : gt(artifactContents.id, owned.cursor)
          )
        )
        .orderBy(asc(artifactContents.id))
        .limit(owned.limit + 1);
      return pageFromRows(
        rows.map(normalizeStoredContent),
        owned.limit,
        undefined,
        (row) => row.id
      );
    });
  }

  #run<T>(operation: () => T | PromiseLike<T>): Promise<T> {
    return this.#turns.run(() =>
      this.#open?.value === false
        ? Promise.reject(new Error(SETTLED))
        : operation()
    );
  }

  async #checkPreconditions(
    transaction: ArtifactDatabaseTransaction,
    preconditions: ArtifactStoreWrite["preconditions"]
  ): Promise<void> {
    if (preconditions === undefined) {
      return;
    }
    const { artifactContentIds, contentRevisions } = preconditions;
    if (artifactContentIds !== undefined) {
      await this.#checkArtifactContentIds(transaction, artifactContentIds);
    }
    if (contentRevisions !== undefined) {
      await this.#checkContentRevisions(transaction, contentRevisions);
    }
  }

  async #checkArtifactContentIds(
    transaction: ArtifactDatabaseTransaction,
    artifactContentIds: NonNullable<
      NonNullable<ArtifactStoreWrite["preconditions"]>["artifactContentIds"]
    >
  ): Promise<void> {
    for (const [id, expectedContentId] of Object.entries(artifactContentIds)) {
      const [row] = await transaction
        .select({ contentId: artifacts.contentId })
        .from(artifacts)
        .where(
          and(
            eq(artifacts.scope, this.#scope),
            eq(artifacts.id, id as ArtifactId)
          )
        );
      if (row === undefined || row.contentId !== expectedContentId) {
        const contentRow =
          row !== undefined && row.contentId !== null
            ? (
                await transaction
                  .select({
                    revision: artifactContents.revision,
                    updatedAt: artifactContents.updatedAt,
                  })
                  .from(artifactContents)
                  .where(
                    and(
                      eq(artifactContents.scope, this.#scope),
                      eq(artifactContents.id, row.contentId)
                    )
                  )
              )[0]
            : undefined;
        throw new StaleContentError(id as ArtifactId, {
          contentId: row?.contentId ?? null,
          revision: contentRow?.revision ?? null,
          updatedAt: contentRow?.updatedAt ?? null,
        });
      }
    }
  }

  async #checkContentRevisions(
    transaction: ArtifactDatabaseTransaction,
    contentRevisions: NonNullable<
      NonNullable<ArtifactStoreWrite["preconditions"]>["contentRevisions"]
    >
  ): Promise<void> {
    const ids = (Object.keys(contentRevisions) as ContentId[]).filter(
      storableText
    );
    const byId = new Map<
      ContentId,
      {
        readonly artifactId: ArtifactId;
        readonly id: ContentId;
        readonly revision: Revision;
        readonly updatedAt: Timestamp;
      }
    >();
    for (const batch of rowBatches(ids, 1, this.#maxParameters, 1)) {
      const rows = await transaction
        .select({
          artifactId: artifactContents.artifactId,
          id: artifactContents.id,
          revision: artifactContents.revision,
          updatedAt: artifactContents.updatedAt,
        })
        .from(artifactContents)
        .where(
          and(
            eq(artifactContents.scope, this.#scope),
            inArray(artifactContents.id, batch)
          )
        );
      for (const row of rows) {
        byId.set(row.id, row);
      }
    }
    checkExpectedRevisions(
      contentRevisions,
      (id) => byId.get(id)?.revision,
      ({ id }) => {
        const current = byId.get(id);
        return new StaleContentError(
          current?.artifactId ?? null,
          {
            contentId: current?.id ?? null,
            revision: current?.revision ?? null,
            updatedAt: current?.updatedAt ?? null,
          },
          id
        );
      }
    );
  }

  async #apply(
    transaction: ArtifactDatabaseTransaction,
    rows: WriteRows
  ): Promise<void> {
    const scope = this.#scope;
    const maxParameters = this.#maxParameters;
    await deleteIn(
      transaction,
      artifacts,
      scope,
      artifacts.id,
      rows.deleteArtifacts,
      maxParameters
    );
    await deleteIn(
      transaction,
      artifactContentBlobs,
      scope,
      artifactContentBlobs.contentId,
      [...rows.deleteContents, ...rows.contents.map((row) => row.id)],
      maxParameters
    );
    await deleteIn(
      transaction,
      artifactContents,
      scope,
      artifactContents.id,
      rows.deleteContents,
      maxParameters
    );
    await deleteIn(
      transaction,
      artifactBlobChunks,
      scope,
      artifactBlobChunks.blobId,
      [...rows.deleteBlobs, ...rows.blobs.map((row) => row.id)],
      maxParameters
    );
    await deleteIn(
      transaction,
      artifactBlobs,
      scope,
      artifactBlobs.id,
      rows.deleteBlobs,
      maxParameters
    );

    for (const batch of batches(
      rows.artifacts,
      perStatement(artifacts, maxParameters)
    )) {
      await transaction
        .insert(artifacts)
        .values(batch)
        .onConflictDoUpdate({
          set: replaceArtifact,
          target: [artifacts.scope, artifacts.id],
        });
    }
    for (const batch of batches(
      rows.contents,
      perStatement(artifactContents, maxParameters)
    )) {
      await transaction
        .insert(artifactContents)
        .values(batch)
        .onConflictDoUpdate({
          set: replaceContent,
          target: [artifactContents.scope, artifactContents.id],
        });
    }
    for (const batch of batches(
      rows.blobs,
      perStatement(artifactBlobs, maxParameters)
    )) {
      await transaction
        .insert(artifactBlobs)
        .values(batch)
        .onConflictDoUpdate({
          set: replaceBlob,
          target: [artifactBlobs.scope, artifactBlobs.id],
        });
    }
    for (const batch of batches(
      rows.contentBlobs,
      perStatement(artifactContentBlobs, maxParameters)
    )) {
      await transaction
        .insert(artifactContentBlobs)
        .values(batch)
        .onConflictDoNothing();
    }
    for (const batch of batches(
      rows.blobChunks,
      perStatement(artifactBlobChunks, maxParameters)
    )) {
      await transaction
        .insert(artifactBlobChunks)
        .values(batch)
        .onConflictDoNothing();
    }
  }
}

interface WriteRows {
  readonly artifacts: (typeof artifacts.$inferInsert)[];
  readonly blobChunks: (typeof artifactBlobChunks.$inferInsert)[];
  readonly blobs: BlobRow[];
  readonly contentBlobs: (typeof artifactContentBlobs.$inferInsert)[];
  readonly contents: ContentRow[];
  readonly deleteArtifacts: readonly string[];
  readonly deleteBlobs: readonly string[];
  readonly deleteContents: readonly string[];
}

function writeRows(scope: string, write: ArtifactStoreWrite): WriteRows {
  const fault = unstorableField(write);
  if (fault !== undefined) {
    throw new RangeError(
      `SqliteArtifactStore cannot store ${fault.name}: ${fault.reason}`
    );
  }
  const putArtifacts = lastById(write.putArtifacts ?? []);
  const putContents = lastById(write.putContents ?? []);
  const putBlobs = lastById(write.putBlobs ?? []);
  return {
    artifacts: putArtifacts.map((artifact) => ({
      archivedAt: artifact.archivedAt,
      contentId: artifact.contentId,
      createdAt: artifact.createdAt,
      id: artifact.id,
      idLower: artifact.id.toLowerCase(),
      idOrder: codeUnitOrder(artifact.id),
      metadata: artifact.metadata,
      name: artifact.name,
      nameLower: artifact.name.toLowerCase(),
      publishedAt: artifact.publishedAt,
      scope,
      status: artifact.status,
      textUnits: [artifact.name, artifact.type, artifact.id]
        .map((field) => codeUnitText(field.toLowerCase()))
        .join("|"),
      type: artifact.type,
      typeLower: artifact.type.toLowerCase(),
      updatedAt: artifact.updatedAt,
    })),
    blobChunks: putBlobs.flatMap((blob) =>
      [...new Set(blob.chunks ?? [])].map((chunkId) => ({
        blobId: blob.id,
        chunkId,
        scope,
      }))
    ),
    blobs: putBlobs.map((blob) => ({
      byteLength: blob.byteLength,
      bytes: blob.bytes === undefined ? null : new Uint8Array(blob.bytes),
      chunks: blob.chunks ?? null,
      createdAt: blob.createdAt,
      digest: blob.digest,
      id: blob.id,
      path: blob.path ?? null,
      scope,
    })),
    contentBlobs: putContents.flatMap((content) =>
      [...new Set(treeBlobIds(content))].map((blobId) => ({
        blobId,
        contentId: content.id,
        scope,
      }))
    ),
    contents: putContents.map((content) => ({
      artifactId: content.artifactId,
      createdAt: content.createdAt,
      digest: content.digest,
      frozenAt: content.frozenAt,
      id: content.id,
      metadata: content.metadata,
      revision: content.revision,
      scope,
      state: content.state,
      tag: content.tag,
      tree: content.tree,
      updatedAt: content.updatedAt,
    })),
    deleteArtifacts: (write.deleteArtifacts ?? []).filter(storableText),
    deleteBlobs: (write.deleteBlobs ?? []).filter(storableText),
    deleteContents: (write.deleteContents ?? []).filter(storableText),
  };
}

function treeBlobIds(content: Content): BlobId[] {
  return Object.values(content.tree).flatMap((node) =>
    node.type === "file" && node.blob !== undefined ? [node.blob] : []
  );
}

function lastById<T extends { readonly id: string }>(
  records: readonly T[]
): T[] {
  return [...new Map(records.map((record) => [record.id, record])).values()];
}

function blobOf(scope: string, row: Omit<BlobRow, "scope">): Blob {
  const fault = blobRowFault(row);
  if (fault !== undefined) {
    throw new Error(
      `SqliteArtifactStore cannot read blob ${JSON.stringify(row.id)} in scope ${JSON.stringify(scope)}: ${fault}`
    );
  }
  const common = {
    byteLength: row.byteLength,
    createdAt: row.createdAt,
    digest: row.digest,
    id: row.id,
  };
  if (row.bytes !== null) {
    return { ...common, bytes: new Uint8Array(row.bytes) };
  }
  return row.path === null
    ? { ...common, chunks: row.chunks as readonly BlobId[] }
    : { ...common, path: row.path };
}

function blobRowFault(row: Omit<BlobRow, "scope">): string | undefined {
  const filled = (["bytes", "path", "chunks"] as const).filter(
    (column) => row[column] !== null
  );
  if (filled.length === 0) {
    return "none of bytes, path and chunks holds a value";
  }
  if (filled.length > 1) {
    return `${filled.join(" and ")} each hold a value, and a blob has one source`;
  }
  if (row.chunks !== null && !Array.isArray(row.chunks)) {
    return "chunks holds no list";
  }
}

function textMatch(needle: string): SQL | undefined {
  if (!needle.isWellFormed()) {
    return sql`instr(${artifacts.textUnits}, ${codeUnitText(needle)}) > 0`;
  }
  return or(
    sql`instr(${artifacts.nameLower}, ${needle}) > 0`,
    sql`instr(${artifacts.typeLower}, ${needle}) > 0`,
    sql`instr(${artifacts.idLower}, ${needle}) > 0`
  );
}

function afterCursor(cursor: ArtifactCursor): SQL {
  const time = cursor.createdAt;
  const order = codeUnitOrder(cursor.id);
  return Number.isFinite(time)
    ? sql`(${artifacts.createdAt}, ${artifacts.idOrder}) > (${time}, ${order})`
    : sql`${artifacts.idOrder} > ${order}`;
}

function codeUnitText(text: string): string {
  let units = "";
  for (let index = 0; index < text.length; index += 1) {
    units += `${text.charCodeAt(index).toString(16).padStart(4, "0")},`;
  }
  return units;
}

function codeUnitOrder(id: string): Uint8Array {
  const bytes = new Uint8Array(id.length * 2);
  const view = new DataView(bytes.buffer);
  for (let index = 0; index < id.length; index += 1) {
    view.setUint16(index * 2, id.charCodeAt(index), false);
  }
  return bytes;
}

interface Fault {
  readonly name: string;
  readonly reason: string;
}

type Put = readonly [
  field: string,
  value: unknown,
  kind: "integer" | "json" | "text" | "time",
];

function unstorableField(write: ArtifactStoreWrite): Fault | undefined {
  const puts: Put[] = [
    ...(write.putArtifacts ?? []).flatMap((artifact, index) =>
      artifactPuts(`putArtifacts[${index}]`, artifact)
    ),
    ...(write.putContents ?? []).flatMap((content, index) =>
      contentPuts(`putContents[${index}]`, content)
    ),
  ];
  for (const [index, blob] of (write.putBlobs ?? []).entries()) {
    const at = `putBlobs[${index}]`;
    const source = sourceFault(blob);
    if (source !== undefined) {
      return { name: at, reason: source };
    }
    puts.push(...blobPuts(at, blob));
  }
  for (const [name, value, kind] of puts) {
    const fault =
      kind === "json" ? jsonFault(value, name) : whyUnstorable(value, kind);
    if (fault !== undefined) {
      return typeof fault === "string" ? { name, reason: fault } : fault;
    }
  }
}

function sourceFault(blob: Blob): string | undefined {
  const keys = (["bytes", "path", "chunks"] as const).filter((key) =>
    Object.hasOwn(blob, key)
  );
  const empty = keys.find((key) => blob[key] === undefined);
  if (empty !== undefined) {
    return `its ${empty} key holds undefined; a row keeps only the source a blob has, so the key would read back absent`;
  }
  if (keys.length !== 1) {
    return "a blob row holds exactly one of bytes, path and chunks";
  }
  if (blob.bytes !== undefined && !(blob.bytes instanceof Uint8Array)) {
    return "inline bytes must be a Uint8Array";
  }
}

function artifactPuts(at: string, artifact: Artifact): Put[] {
  return [
    [`${at}.id`, artifact.id, "text"],
    [`${at}.name`, artifact.name, "text"],
    [`${at}.type`, artifact.type, "text"],
    [`${at}.status`, artifact.status, "text"],
    [`${at}.contentId`, artifact.contentId, "text"],
    [`${at}.createdAt`, artifact.createdAt, "integer"],
    [`${at}.updatedAt`, artifact.updatedAt, "integer"],
    [`${at}.archivedAt`, artifact.archivedAt, "integer"],
    [`${at}.publishedAt`, artifact.publishedAt, "integer"],
    [`${at}.metadata`, artifact.metadata, "json"],
  ];
}

function contentPuts(at: string, content: Content): Put[] {
  return [
    [`${at}.id`, content.id, "text"],
    [`${at}.artifactId`, content.artifactId, "text"],
    [`${at}.digest`, content.digest, "text"],
    [`${at}.state`, content.state, "text"],
    [`${at}.tag`, content.tag, "text"],
    [`${at}.revision`, content.revision, "integer"],
    [`${at}.createdAt`, content.createdAt, "integer"],
    [`${at}.updatedAt`, content.updatedAt, "integer"],
    [`${at}.frozenAt`, content.frozenAt, "integer"],
    [`${at}.metadata`, content.metadata, "json"],
    [`${at}.tree`, content.tree, "json"],
    ...Object.entries(content.tree).flatMap(([path, node]): Put[] => {
      if (node.type !== "file") {
        return [];
      }
      if (node.blob !== undefined) {
        return [
          [`${at}.tree[${JSON.stringify(path)}].blob`, node.blob, "text"],
        ];
      }
      return [[`${at}.tree[${JSON.stringify(path)}].file`, node.file, "text"]];
    }),
  ];
}

function blobPuts(at: string, blob: Blob): Put[] {
  return [
    [`${at}.id`, blob.id, "text"],
    [`${at}.digest`, blob.digest, "text"],
    [`${at}.path`, blob.path, "text"],
    [`${at}.byteLength`, blob.byteLength, "integer"],
    [`${at}.createdAt`, blob.createdAt, "integer"],
    [`${at}.chunks`, blob.chunks, "json"],
    ...(blob.chunks ?? []).map(
      (id, index): Put => [`${at}.chunks[${index}]`, id, "text"]
    ),
  ];
}

function jsonFault(
  value: unknown,
  at: string,
  ancestors: Set<object> = new Set()
): Fault | undefined {
  if (value === undefined && ancestors.size === 0) {
    return;
  }
  switch (typeof value) {
    case "string":
    case "boolean":
      return;
    case "number":
      if (Object.is(value, -0)) {
        return jsonValueFault(at, "-0");
      }
      return Number.isFinite(value)
        ? undefined
        : jsonValueFault(at, String(value));
    case "object":
      return value === null ? undefined : jsonObjectFault(value, at, ancestors);
    default:
      return jsonValueFault(at, `a value of type ${typeof value}`);
  }
}

function jsonObjectFault(
  value: object,
  at: string,
  ancestors: Set<object>
): Fault | undefined {
  if (ancestors.has(value)) {
    return jsonValueFault(at, "a circular reference");
  }
  let entries: [string, unknown][];
  if (Array.isArray(value)) {
    const items: readonly unknown[] = value;
    if (Object.keys(items).length !== items.length) {
      return jsonValueFault(at, "an array with holes or named keys");
    }
    entries = items.map((item, index) => [`${at}[${index}]`, item]);
  } else {
    const prototype: unknown = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      return jsonValueFault(at, "an object that is not plain");
    }
    entries = Object.entries(value).map(([key, entry]) => [
      `${at}${member(key)}`,
      entry,
    ]);
  }
  ancestors.add(value);
  try {
    for (const [path, entry] of entries) {
      const inner = jsonFault(entry, path, ancestors);
      if (inner !== undefined) {
        return inner;
      }
    }
  } finally {
    ancestors.delete(value);
  }
}

function jsonValueFault(at: string, what: string): Fault {
  return {
    name: at,
    reason: `${what}, which JSON does not give back as written`,
  };
}

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

function member(key: string): string {
  return IDENTIFIER.test(key) ? `.${key}` : `[${JSON.stringify(key)}]`;
}

function perStatement(
  table:
    | typeof artifacts
    | typeof artifactContents
    | typeof artifactBlobs
    | typeof artifactContentBlobs
    | typeof artifactBlobChunks,
  maxParameters: number
): number {
  return maxBatchRows(
    Object.keys(getTableColumns(table)).length,
    maxParameters
  );
}

async function deleteIn(
  transaction: ArtifactDatabaseTransaction,
  table:
    | typeof artifacts
    | typeof artifactContents
    | typeof artifactBlobs
    | typeof artifactContentBlobs
    | typeof artifactBlobChunks,
  scope: string,
  key: SQLiteColumn,
  ids: readonly string[],
  maxParameters: number
): Promise<void> {
  for (const batch of rowBatches(ids, 1, maxParameters, 1)) {
    await transaction
      .delete(table)
      .where(and(eq(table.scope, scope), inArray(key, batch)));
  }
}
