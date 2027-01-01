import type { Page } from "@foundry/core/pagination";
import type { StorageNode } from "@foundry/core/storage";
import { isStoragePath, withParentDirectories } from "@foundry/core/storage";
import { tryAsync } from "@foundry/lib/errors";
import { canonicalizeJson } from "@foundry/lib/json";
import {
  INITIAL_REVISION,
  nextRevision,
  type Revision,
} from "@foundry/lib/revision";
import { type Clock, systemClock, type Timestamp } from "@foundry/lib/time";
import type { BlobEffects } from "./blob-repository";
import {
  BlobRepository,
  readExternalFile,
  removeUnownedBlobPath,
} from "./blob-repository";
import type { BlobFiles, ByteInput, Ownership } from "./blob-staging";
import {
  BlobStaging,
  isExternalFileInput,
  isReferenceInput,
  MAX_FILE_BYTES,
  MAX_TREE_BYTES,
  resolveChunkBytes,
  resolveExternalFileInput,
  validateExternalFileInput,
} from "./blob-staging";
import type { EventInput } from "./change";
import { ArtifactChange } from "./change";
import {
  assertJsonMetadata,
  digestTree,
  isUsableContent,
  mergeMetadata,
  rootPath,
  semanticMetadataChanged,
  successorMetadata,
  validatePointers,
} from "./content";
import {
  ArtifactExistsError,
  ArtifactNotFoundError,
  ContentNotFoundError,
  ContentStateError,
  DuplicateTagError,
  FileTooLargeError,
  InvalidArtifactInputError,
  StaleContentError,
  TransactionRolledBackError,
} from "./errors";
import type { ArtifactId, BlobId, ContentId } from "./ids";
import { artifactIdSchema, contentIdSchema } from "./ids";
import type { ArtifactCursor } from "./listing";
import {
  type ArtifactMetadata,
  artifactMetadataSchema,
  type Blob,
  type ContentMetadata,
  type ContentTree,
  type StoredFile,
} from "./schema";
import type { ArtifactStore } from "./store";
import type {
  Artifact,
  ArtifactOperations,
  ArtifactResolved,
  Content,
  ContentResolved,
  ContentSelector,
  ContentSummary,
  CreateArtifactInput,
  EntryInput,
  EntryInputs,
  ExternalFileReader,
  FileRangeResolved,
  FileResolved,
  FreezeOption,
  ListArtifactsInput,
  ListContentsInput,
  ReviseInput,
  TreeChanges,
  WriteFence,
  WriteInput,
} from "./substrate";

export interface OperationEffects extends BlobEffects {
  readonly changed: Set<ArtifactId>;
}

export function operationEffects(): OperationEffects {
  return {
    changed: new Set(),
    published: new Set(),
    released: new Set(),
    retired: new Set(),
  };
}

export interface TransactionLimits {
  readonly chunkBytes?: number;
  readonly clock?: Clock;
  readonly fileReader?: ExternalFileReader;
  readonly files?: BlobFiles;
  readonly id?: () => string;
  readonly maxFileBytes: number;
  readonly maxReadBytes?: number;
  readonly maxTreeBytes: number;
}

export interface ArtifactTransactionOptions {
  readonly chunkBytes?: number;
  readonly clock?: Clock;
  readonly fileReader?: ExternalFileReader;
  readonly files?: BlobFiles;
  readonly id?: () => string;
  readonly maxFileBytes?: number;
  readonly maxReadBytes?: number;
  readonly maxTreeBytes?: number;
  readonly readOnly?: boolean;
}

export interface ArtifactTransactionResult<T> {
  readonly effects: OperationEffects;
  readonly value: T;
}

async function discardPublished(
  store: ArtifactStore,
  files: BlobFiles | undefined,
  published: ReadonlySet<string>
): Promise<void> {
  if (files === undefined || store.transaction === undefined) {
    return;
  }
  for (const path of published) {
    await tryAsync(async () =>
      store.transaction?.((view) => removeUnownedBlobPath(view, files, path))
    );
  }
}

export function validateMaxReadBytes(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError("maxReadBytes must be a non-negative safe integer");
  }
  return value;
}

export function runArtifactTransaction<T>(
  store: ArtifactStore,
  operation: (artifacts: ArtifactOperations) => Promise<T>,
  options: ArtifactTransactionOptions = {}
): Promise<ArtifactTransactionResult<T>> {
  if (options.chunkBytes !== undefined) {
    resolveChunkBytes(options.chunkBytes);
  }
  if (options.maxReadBytes !== undefined) {
    validateMaxReadBytes(options.maxReadBytes);
  }
  const effects = operationEffects();
  const limits: TransactionLimits = {
    ...(options.chunkBytes === undefined
      ? {}
      : { chunkBytes: options.chunkBytes }),
    ...(options.clock ? { clock: options.clock } : {}),
    ...(options.fileReader ? { fileReader: options.fileReader } : {}),
    ...(options.files ? { files: options.files } : {}),
    ...(options.id ? { id: options.id } : {}),
    maxFileBytes: options.maxFileBytes ?? MAX_FILE_BYTES,
    ...(options.maxReadBytes === undefined
      ? {}
      : { maxReadBytes: options.maxReadBytes }),
    maxTreeBytes: options.maxTreeBytes ?? MAX_TREE_BYTES,
  };
  const changeOptions = {
    ...(options.clock ? { clock: options.clock } : {}),
    ...(options.id ? { id: options.id } : {}),
    ...(options.readOnly === undefined ? {} : { readOnly: options.readOnly }),
  };
  const execute = async (
    target: ArtifactStore
  ): Promise<ArtifactTransactionResult<T>> => {
    const change = ArtifactChange.begin(target, changeOptions);
    const staging = new BlobStaging(limits);
    try {
      const transaction = new ArtifactTransaction(
        change,
        effects,
        limits,
        staging
      );
      const value = await operation(transaction);
      if (change.failure) {
        throw new TransactionRolledBackError({ cause: change.failure.error });
      }
      if (!change.readOnly) {
        await transaction.reclaim();
        const attempted = change.write();
        if (attempted) {
          await target.commit(attempted);
        }
      }
      return { effects, value };
    } finally {
      change.settle();
      await staging.discard();
    }
  };
  const run = async (): Promise<ArtifactTransactionResult<T>> => {
    try {
      return await (store.transaction === undefined
        ? execute(store)
        : store.transaction(execute));
    } catch (error) {
      if (options.files !== undefined && effects.published.size > 0) {
        await discardPublished(store, options.files, effects.published);
      }
      throw error;
    }
  };
  return run();
}

export type LocatedFile =
  | {
      readonly blob: Blob;
      readonly entry: StoredFile & { readonly blob: BlobId };
      readonly kind: "blob";
      readonly path: string;
    }
  | {
      readonly entry: StoredFile & { readonly file: string };
      readonly file: string;
      readonly kind: "file";
      readonly path: string;
    };

const WRITING_OPERATIONS = [
  "archive",
  "clearFailedContent",
  "create",
  "delete",
  "deleteContent",
  "fork",
  "freeze",
  "patchArtifactMetadata",
  "rename",
  "revise",
  "select",
  "setMetadata",
  "sweep",
  "tag",
  "unarchive",
  "write",
] as const satisfies readonly (keyof ArtifactOperations)[];

export class ArtifactTransaction implements ArtifactOperations {
  static {
    for (const name of WRITING_OPERATIONS) {
      const operation: unknown = Reflect.get(
        ArtifactTransaction.prototype,
        name
      );
      if (typeof operation !== "function") {
        throw new Error(`ArtifactTransaction has no operation ${name}`);
      }
      Object.defineProperty(ArtifactTransaction.prototype, name, {
        configurable: true,
        value(this: ArtifactTransaction, ...args: unknown[]) {
          return this.#change.operation((scoped) =>
            Reflect.apply(operation, this.#fork(scoped), args)
          );
        },
        writable: true,
      });
    }
  }

  readonly #change: ArtifactChange;
  readonly #clock: Clock;
  readonly #effects: OperationEffects;
  readonly #id: () => string;
  readonly #blobs: BlobRepository;
  readonly #limits: TransactionLimits;
  readonly #maxTreeBytes: number;
  readonly #staging: BlobStaging;

  constructor(
    change: ArtifactChange,
    effects: OperationEffects,
    limits: TransactionLimits,
    staging: BlobStaging = new BlobStaging(limits)
  ) {
    if (limits.chunkBytes !== undefined) {
      resolveChunkBytes(limits.chunkBytes);
    }
    if (limits.maxReadBytes !== undefined) {
      validateMaxReadBytes(limits.maxReadBytes);
    }
    this.#change = change;
    this.#clock = limits.clock ?? systemClock;
    this.#effects = effects;
    this.#id = limits.id ?? (() => crypto.randomUUID());
    this.#blobs = new BlobRepository(change, effects, { ...limits, staging });
    this.#limits = limits;
    this.#maxTreeBytes = limits.maxTreeBytes;
    this.#staging = staging;
  }

  #fork(change: ArtifactChange): ArtifactTransaction {
    return new ArtifactTransaction(
      change,
      this.#effects,
      this.#limits,
      this.#staging
    );
  }

  async checkCreate(input: CreateArtifactInput): Promise<void> {
    nonEmpty("name", input.name);
    nonEmpty("type", input.type);
    if (input.id !== undefined && (await this.#change.getArtifact(input.id))) {
      throw new ArtifactExistsError(input.id);
    }
    assertStoragePaths({ put: input.entries ?? {} });
    await this.#checkReferences(input.entries);
  }

  async checkWrite(input: WriteInput): Promise<ArtifactResolved> {
    const artifact = await this.#requireArtifact(input.artifactId);
    fence(artifact, input, this.#change);
    const active = artifact.content;
    if (active && active.state !== "ready") {
      throw new ContentStateError(active.id, active.state, "write");
    }
    assertStoragePaths(input.changes);
    await this.#checkReferences(input.changes.put);
    await this.#checkOwnership(artifact, input.changes.put);
    return artifact;
  }

  async checkRevise(input: ReviseInput): Promise<{
    readonly artifact: ArtifactResolved;
    readonly source: Content;
  }> {
    const artifact = await this.#requireArtifact(input.artifactId);
    const source = await this.#requireOwnContent(artifact, input.contentId);
    fence(
      artifact,
      {
        expectedContentId: input.contentId,
        expectedRevision: input.expectedRevision,
      },
      this.#change
    );
    if (!isUsableContent(source)) {
      throw new ContentStateError(source.id, source.state, "revise");
    }
    assertStoragePaths(input.changes ?? {});
    await this.#checkReferences(input.changes?.put);
    return { artifact, source };
  }

  async #checkOwnership(
    artifact: ArtifactResolved,
    entries: EntryInputs | undefined
  ): Promise<void> {
    const active = artifact.content;
    for (const [path, entry] of Object.entries(entries ?? {})) {
      if (
        isStructural(entry) ||
        isReferenceInput(entry) ||
        isExternalFileInput(entry)
      ) {
        continue;
      }
      const previous =
        active && Object.hasOwn(active.tree, path)
          ? active.tree[path]
          : undefined;
      const now: Ownership | null =
        active && previous?.type === "file" && previous.blob !== undefined
          ? {
              blobId: previous.blob,
              exclusive: !(await this.#change.isBlobReferenced(previous.blob, {
                contentId: active.id,
                path,
              })),
            }
          : null;
      const key = `${artifact.id}\u0000${path}`;
      if (this.#change.readOnly) {
        this.#staging.recordOwnership(key, now);
      } else if (!this.#staging.confirmOwnership(key, now)) {
        throw new StaleContentError(artifact.id, {
          contentId: artifact.contentId,
          revision: active?.revision ?? null,
          updatedAt: active?.updatedAt ?? null,
        });
      }
    }
  }

  async #checkReferences(entries: EntryInputs | undefined): Promise<void> {
    for (const [path, entry] of Object.entries(entries ?? {})) {
      if (isStructural(entry)) {
        continue;
      }
      if (isExternalFileInput(entry)) {
        validateExternalFileInput(
          path,
          entry,
          this.#limits.maxFileBytes,
          this.#limits.fileReader !== undefined
        );
      } else if (isReferenceInput(entry)) {
        await this.#blobs.resolve(path, entry);
      }
    }
  }

  async create(input: CreateArtifactInput): Promise<ArtifactResolved> {
    const id = await this.#file(input);
    this.#change.record({ artifactId: id, type: "artifact.created" });
    if (input.entries !== undefined) {
      await this.write({
        artifactId: id,
        changes: { put: input.entries },
        ...(input.freeze ? { freeze: input.freeze } : {}),
        ...(input.metadata ? { metadata: input.metadata } : {}),
      });
    }
    return this.#requireArtifact(id);
  }

  async get(id: ArtifactId): Promise<ArtifactResolved | null> {
    const artifact = await this.#change.getArtifact(id);
    return artifact && this.#resolveArtifact(artifact);
  }

  async list(
    input: ListArtifactsInput = {}
  ): Promise<Page<ArtifactResolved, ArtifactCursor>> {
    const page = await this.#change.listArtifacts(input);
    return {
      ...page,
      items: await Promise.all(
        page.items.map((row) => this.#resolveArtifact(row))
      ),
    };
  }

  rename(id: ArtifactId, name: string): Promise<Artifact> {
    nonEmpty("name", name);
    return this.#updateArtifact(
      id,
      () => ({ name }),
      () => ({ artifactId: id, name, type: "artifact.renamed" })
    );
  }

  patchArtifactMetadata(
    id: ArtifactId,
    patch: Readonly<Record<string, unknown>>
  ): Promise<Artifact> {
    return this.#updateArtifact(
      id,
      (row) => {
        const merged = mergeMetadata(row.metadata, patch);
        const parsed = artifactMetadataSchema.safeParse(merged);
        if (!parsed.success) {
          throw new InvalidArtifactInputError(
            "metadata",
            parsed.error.issues[0]?.message ?? "Artifact metadata is invalid"
          );
        }
        return { metadata: parsed.data satisfies ArtifactMetadata };
      },
      () => ({ artifactId: id, contentId: null, type: "artifact.updated" })
    );
  }

  archive(id: ArtifactId): Promise<Artifact> {
    return this.#updateArtifact(
      id,
      (row) => ({
        archivedAt: row.archivedAt ?? this.#clock(),
        status: "archived",
      }),
      () => ({ artifactId: id, type: "artifact.archived" })
    );
  }

  unarchive(id: ArtifactId): Promise<Artifact> {
    return this.#updateArtifact(
      id,
      (row) => ({
        archivedAt: null,
        status: row.publishedAt === null ? "draft" : "published",
      }),
      () => ({ artifactId: id, type: "artifact.unarchived" })
    );
  }

  async clearFailedContent(input: {
    readonly artifactId: ArtifactId;
    readonly expectedContentId: ContentId;
  }): Promise<ArtifactResolved> {
    const artifact = await this.#requireArtifact(input.artifactId);
    fence(artifact, input, this.#change);
    const content = await this.#requireContent(input.expectedContentId);
    if (content.state !== "failed") {
      throw new ContentStateError(content.id, content.state, "clear");
    }
    await this.#point(artifact.id, null);
    this.#change.record({
      artifactId: artifact.id,
      contentId: content.id,
      type: "artifact.cleared",
    });
    return this.#requireArtifact(artifact.id);
  }

  async delete(id: ArtifactId): Promise<void> {
    const artifact = await this.#change.getArtifact(id);
    if (!artifact) {
      throw new ArtifactNotFoundError(id);
    }
    await this.#point(id, null);
    for (const content of await this.#change.listContents(id)) {
      this.#releaseTree(content.tree);
    }
    await this.#change.deleteArtifact(id);
    this.#change.record({
      artifactId: id,
      artifactType: artifact.type,
      name: artifact.name,
      type: "artifact.removed",
    });
  }

  async write(input: WriteInput): Promise<ContentResolved> {
    const artifact = await this.checkWrite(input);
    const active = artifact.content;
    const writes = this.#change.operationWrites();
    const tree = await this.#applyChanges(
      active?.tree ?? {},
      input.changes,
      active?.id
    );
    const metadata = mergeMetadata(active?.metadata ?? {}, input.metadata);
    if (
      active &&
      this.#change.operationWrites() === writes &&
      sameJson(active.tree, tree) &&
      sameJson(active.metadata, metadata)
    ) {
      if (input.freeze) {
        await this.freeze(active.id, input.freeze);
      }
      return this.#resolvedContent(active.id);
    }
    let content: Content;
    if (active) {
      validatePointers(metadata, tree);
      content = {
        ...active,
        digest: await digestTree(tree),
        metadata,
        revision: nextRevision(active.revision),
        tree,
        updatedAt: this.#clock(),
      };
      await this.#change.putContent(content);
      this.#releaseTree(active.tree);
    } else {
      content = await this.#insert(artifact.id, tree, metadata);
    }
    await this.#point(artifact.id, content.id);
    this.#change.record({
      artifactId: artifact.id,
      contentId: content.id,
      type: "artifact.written",
    });
    if (input.freeze) {
      await this.freeze(content.id, input.freeze);
    }
    return this.#resolvedContent(content.id);
  }

  async revise(input: ReviseInput): Promise<ContentResolved> {
    const { artifact, source } = await this.checkRevise(input);
    if (source.state === "ready") {
      await this.#markFrozen(source);
    }
    const content = await this.#insert(
      artifact.id,
      await this.#applyChanges(source.tree, input.changes ?? {}),
      mergeMetadata(successorMetadata(source), input.metadata)
    );
    await this.#point(artifact.id, content.id);
    this.#change.record({
      artifactId: artifact.id,
      contentId: content.id,
      sourceContentId: source.id,
      type: "artifact.revised",
    });
    return this.#resolvedContent(content.id);
  }

  async freeze(
    id: ContentId,
    option: FreezeOption & { readonly expectedRevision?: Revision } = {}
  ): Promise<Content> {
    const row = await this.#requireContent(id);
    if (option.expectedRevision !== undefined) {
      if (option.expectedRevision !== row.revision) {
        throw new StaleContentError(row.artifactId, {
          contentId: id,
          revision: row.revision,
          updatedAt: row.updatedAt,
        });
      }
      this.#change.expectContentRevision(id, option.expectedRevision);
    }
    if (!isUsableContent(row)) {
      throw new ContentStateError(id, row.state, "freeze");
    }
    if (option.tag !== undefined) {
      await this.tag(id, option.tag);
    }
    if (option.metadata !== undefined) {
      await this.setMetadata(id, option.metadata);
    }
    const current = await this.#requireContent(id);
    if (current.state !== "ready") {
      return current;
    }
    const frozen = await this.#markFrozen(current);
    await this.#updateArtifact(
      row.artifactId,
      (artifact) => ({
        publishedAt: artifact.publishedAt ?? frozen.updatedAt,
        status: artifact.status === "draft" ? "published" : artifact.status,
      }),
      () => ({
        artifactId: row.artifactId,
        contentId: id,
        type: "artifact.published",
      })
    );
    return frozen;
  }

  async select(input: {
    readonly artifactId: ArtifactId;
    readonly contentId: ContentId;
    readonly expectedContentId?: ContentId | null;
  }): Promise<ArtifactResolved> {
    const artifact = await this.#requireArtifact(input.artifactId);
    fence(artifact, input, this.#change);
    const target = await this.#requireOwnContent(artifact, input.contentId);
    this.#change.expectContentRevision(target.id, target.revision);
    const displacesUsable =
      !isUsableContent(target) && isUsableContent(artifact.content);
    if (displacesUsable) {
      throw new ContentStateError(target.id, target.state, "select");
    }
    if (artifact.contentId !== target.id) {
      await this.#point(artifact.id, target.id);
      this.#change.record({
        artifactId: artifact.id,
        contentId: target.id,
        type: "artifact.selected",
      });
    }
    return this.#requireArtifact(artifact.id);
  }

  async fork(input: {
    readonly id?: ArtifactId;
    readonly contentId: ContentId;
    readonly name?: string;
  }): Promise<ArtifactResolved> {
    let source = await this.#requireContent(input.contentId);
    if (!isUsableContent(source)) {
      throw new ContentStateError(source.id, source.state, "fork");
    }
    if (source.state === "ready") {
      source = await this.#markFrozen(source);
    }
    const original = await this.#requireArtifact(source.artifactId);
    const id = await this.#file({
      id: input.id,
      name: input.name ?? original.name,
      type: original.type,
    });
    const content = await this.#insert(
      id,
      source.tree,
      successorMetadata(source)
    );
    await this.#point(id, content.id);
    this.#change.record({
      artifactId: id,
      contentId: content.id,
      sourceArtifactId: original.id,
      sourceContentId: source.id,
      type: "artifact.forked",
    });
    return this.#requireArtifact(id);
  }

  async tag(id: ContentId, tag: string | null): Promise<Content> {
    const row = await this.#requireContent(id);
    if (tag !== null) {
      await this.#assertTagFree(row, tag);
    }
    if (row.tag === tag) {
      return row;
    }
    const content = {
      ...row,
      revision: nextRevision(row.revision),
      tag,
    };
    await this.#change.putContent(content);
    this.#effects.changed.add(row.artifactId);
    this.#change.record({
      artifactId: row.artifactId,
      contentId: id,
      tag,
      type: "artifact.tagged",
    });
    return content;
  }

  async setMetadata(
    id: ContentId,
    patch: Readonly<Record<string, unknown>>
  ): Promise<Content> {
    const row = await this.#requireContent(id);
    const metadata = mergeMetadata(row.metadata, patch);
    if (
      row.state === "frozen" &&
      semanticMetadataChanged(row.metadata, metadata)
    ) {
      throw new ContentStateError(id, row.state, "setMetadata");
    }
    validatePointers(metadata, row.tree);
    if (sameJson(row.metadata, metadata)) {
      return row;
    }
    const content = {
      ...row,
      metadata,
      revision: nextRevision(row.revision),
      updatedAt: this.#clock(),
    };
    await this.#change.putContent(content);
    this.#effects.changed.add(row.artifactId);
    this.#change.record({
      artifactId: row.artifactId,
      contentId: id,
      type: "artifact.updated",
    });
    return content;
  }

  async getContent(selector: ContentSelector): Promise<ContentResolved | null> {
    let content: Content | null;
    if (typeof selector === "string") {
      content = await this.#change.getContent(selector);
    } else if ("tag" in selector) {
      content = await this.#change.getContentByTag(
        selector.artifactId,
        selector.tag
      );
    } else {
      content = await this.#change.getContentByLookup(selector.artifactId, {
        messageId: selector.messageId,
        sessionId: selector.sessionId,
      });
    }
    if (!content) {
      return null;
    }
    const artifact = await this.#change.getArtifact(content.artifactId);
    if (!artifact) {
      throw new ArtifactNotFoundError(content.artifactId);
    }
    return { ...content, artifact };
  }

  async listContents(
    id: ArtifactId,
    input: ListContentsInput = {}
  ): Promise<readonly ContentSummary[]> {
    return (await this.#change.listContents(id, input)).map(
      ({ tree: _tree, ...content }) => content
    );
  }

  async deleteContent(input: {
    readonly contentId: ContentId;
    readonly replacementContentId?: ContentId;
  }): Promise<void> {
    const row = await this.#requireContent(input.contentId);
    const artifact = await this.#requireArtifact(row.artifactId);
    this.#change.expectArtifactContent(artifact.id, artifact.contentId);
    this.#change.expectContentRevision(row.id, row.revision);
    if (artifact.contentId === row.id) {
      if (
        input.replacementContentId === undefined ||
        input.replacementContentId === row.id
      ) {
        throw new InvalidArtifactInputError(
          "replacementContentId",
          "Active Content needs another Content as replacement"
        );
      }
      const replacement = await this.#requireContent(
        input.replacementContentId
      );
      if (!isUsableContent(replacement)) {
        throw new ContentStateError(
          replacement.id,
          replacement.state,
          "replace deleted Content"
        );
      }
      await this.select({ artifactId: artifact.id, contentId: replacement.id });
    }
    await this.#change.deleteContent(row.id);
    this.#releaseTree(row.tree);
    this.#effects.changed.add(row.artifactId);
    this.#change.record({
      artifactId: row.artifactId,
      contentId: row.id,
      type: "artifact.discarded",
    });
  }

  async readFile(id: ContentId, path: string): Promise<FileResolved | null> {
    return this.#readFrom(await this.#requireContent(id), path);
  }

  async readFileRange(
    id: ContentId,
    path: string,
    range: { readonly start: number; readonly end?: number }
  ): Promise<FileRangeResolved | null> {
    validateFileRange(range);
    const located = await this.locateFile(id, path);
    return (
      located &&
      fileRange(located, range, (target, start, end) =>
        target.kind === "file"
          ? readExternalFile(target.entry, start, end, this.#limits.fileReader)
          : this.#blobs.read(target.blob, start, end)
      )
    );
  }

  async readRoot(id: ContentId): Promise<FileResolved | null> {
    const content = await this.#requireContent(id);
    return this.#readFrom(content, rootPath(content) ?? undefined);
  }

  async readNamedRoot(
    id: ContentId,
    name: string
  ): Promise<FileResolved | null> {
    const content = await this.#requireContent(id);
    return this.#readFrom(content, content.metadata.entries?.[name]);
  }

  async readThumbnail(id: ContentId): Promise<FileResolved | null> {
    const content = await this.#requireContent(id);
    return this.#readFrom(content, content.metadata.thumbnail);
  }

  async resolveFileUrl(
    id: ContentId,
    path: string,
    options?: {
      readonly expiresInSeconds?: number;
      readonly signal?: AbortSignal;
    }
  ): Promise<string | null> {
    const content = await this.#requireContent(id);
    const entry = Object.hasOwn(content.tree, path)
      ? content.tree[path]
      : undefined;
    if (entry?.type !== "file") {
      return null;
    }
    const urlOptions = {
      ...(entry.mime === null ? {} : { contentType: entry.mime }),
      ...(options?.expiresInSeconds === undefined
        ? {}
        : { expiresInSeconds: options.expiresInSeconds }),
      ...(options?.signal === undefined ? {} : { signal: options.signal }),
    };
    if (entry.file !== undefined) {
      return this.#limits.fileReader?.url === undefined
        ? null
        : this.#limits.fileReader.url(entry.file, urlOptions);
    }
    if (this.#limits.files?.url === undefined) {
      return null;
    }
    const located = await this.#locate(content, path);
    if (located?.kind !== "blob" || located.blob.path === undefined) {
      return null;
    }
    return this.#limits.files.url(located.blob.path, urlOptions);
  }

  async sweep(input: {
    readonly cursor?: ContentId;
    readonly limit?: number;
    readonly olderThan: Timestamp;
  }): Promise<{
    readonly blobs: number;
    readonly contents: number;
    readonly nextCursor?: ContentId;
  }> {
    if (!Number.isFinite(input.olderThan)) {
      throw new InvalidArtifactInputError(
        "olderThan",
        "must be a finite timestamp"
      );
    }
    const paged = input.limit !== undefined;
    const { batch, nextCursor } = await this.#loadSweepBatch(input);
    let contents = 0;
    for (const content of batch) {
      if (
        (content.state !== "ready" && content.state !== "failed") ||
        content.updatedAt >= input.olderThan
      ) {
        continue;
      }
      const artifact = await this.#change.getArtifact(content.artifactId);
      if (artifact?.contentId === content.id) {
        continue;
      }
      if (artifact !== null) {
        this.#change.expectArtifactContent(artifact.id, artifact.contentId);
      }
      this.#change.expectContentRevision(content.id, content.revision);
      await this.#change.deleteContent(content.id);
      this.#releaseTree(content.tree);
      contents += 1;
      this.#effects.changed.add(content.artifactId);
      this.#change.record({
        artifactId: content.artifactId,
        contentId: content.id,
        type: "artifact.discarded",
      });
    }
    const blobs = paged
      ? await this.#blobs.reclaim()
      : await this.#blobs.reclaimAll();
    return {
      blobs,
      contents,
      ...(nextCursor === undefined ? {} : { nextCursor }),
    };
  }

  async #loadSweepBatch(input: {
    readonly cursor?: ContentId;
    readonly limit?: number;
  }): Promise<{
    readonly batch: readonly Content[];
    readonly nextCursor?: ContentId;
  }> {
    if (input.limit !== undefined) {
      const page = await this.#change.listContentsPage({
        ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
        limit: input.limit,
        state: ["ready", "failed"],
      });
      return { batch: page.items, nextCursor: page.nextCursor };
    }
    const allCandidates = [
      ...(await this.#change.listContents(undefined, {
        state: ["ready", "failed"],
      })),
    ].sort((a, b) => {
      if (a.id < b.id) {
        return -1;
      }
      return a.id > b.id ? 1 : 0;
    });
    const { cursor } = input;
    return {
      batch:
        cursor === undefined
          ? allCandidates
          : allCandidates.filter((content) => content.id > cursor),
    };
  }

  async locateFile(id: ContentId, path: string): Promise<LocatedFile | null> {
    return this.#locate(await this.#requireContent(id), path);
  }

  async reclaim(): Promise<void> {
    await this.#blobs.reclaim();
  }

  async #readFrom(
    content: Content,
    path: string | undefined
  ): Promise<FileResolved | null> {
    if (path === undefined) {
      return null;
    }
    const entry = Object.hasOwn(content.tree, path)
      ? content.tree[path]
      : undefined;
    if (entry?.type !== "file") {
      return null;
    }
    if (
      this.#limits.maxReadBytes !== undefined &&
      entry.bytes > this.#limits.maxReadBytes
    ) {
      throw new FileTooLargeError(path, entry.bytes, this.#limits.maxReadBytes);
    }
    const located = await this.#locate(content, path);
    if (!located) {
      return null;
    }
    const {
      body,
      range: _range,
      ...file
    } = fileRange(located, { start: 0 }, (target, start, end) =>
      target.kind === "file"
        ? readExternalFile(target.entry, start, end, this.#limits.fileReader)
        : this.#blobs.read(target.blob, start, end)
    );
    return {
      ...file,
      blob: await collect(body, located.entry.bytes, file.path),
    };
  }

  async #locate(content: Content, path: string): Promise<LocatedFile | null> {
    const entry = Object.hasOwn(content.tree, path)
      ? content.tree[path]
      : undefined;
    if (entry?.type !== "file") {
      return null;
    }
    if (entry.file !== undefined) {
      return { entry, file: entry.file, kind: "file", path };
    }
    const blob = await this.#blobs.require(entry.blob);
    if (blob.digest !== entry.digest || blob.byteLength !== entry.bytes) {
      throw new Error(`Blob descriptor mismatch: ${path}`);
    }
    return { blob, entry, kind: "blob", path };
  }

  async #applyChanges(
    base: ContentTree,
    changes: TreeChanges,
    owner?: ContentId
  ): Promise<ContentTree> {
    assertStoragePaths(changes);
    const removed = changes.remove ?? [];
    const puts = Object.entries(changes.put ?? {});
    const tree: Record<string, ContentTree[string]> = Object.create(null);
    if (!changes.replace) {
      for (const [path, node] of Object.entries(base)) {
        if (
          !removed.some((gone) => path === gone || path.startsWith(`${gone}/`))
        ) {
          tree[path] = node;
        }
      }
    }
    const assigned = new Set<BlobId>();
    const bytes: [string, ByteInput][] = [];
    for (const [path, entry] of puts) {
      if (isStructural(entry)) {
        tree[path] = structuralNode(entry);
      } else if (isExternalFileInput(entry)) {
        const resolved =
          this.#staging.takeExternalFile(path, entry) ??
          (await resolveExternalFileInput(
            path,
            entry,
            this.#limits.fileReader,
            this.#limits.maxFileBytes
          ));
        tree[path] = storedExternalFile(
          entry.file,
          resolved.bytes,
          resolved.digest,
          entry.mime
        );
      } else if (isReferenceInput(entry)) {
        const blob = await this.#blobs.resolve(path, entry);
        assigned.add(blob.id);
        tree[path] = storedFile(blob, entry.mime);
      } else {
        bytes.push([path, entry]);
      }
    }
    for (const [path, entry] of bytes) {
      const owned = await this.#ownedObject(base[path], owner, path, assigned);
      const blob = await this.#blobs.write(path, entry, owned);
      assigned.add(blob.id);
      tree[path] = storedFile(blob, entry.mime);
    }
    const complete = withParentDirectories(tree) as ContentTree;
    const total = Object.values(complete).reduce(
      (sum, node) => sum + (node.type === "file" ? node.bytes : 0),
      0
    );
    if (total > this.#maxTreeBytes) {
      throw new FileTooLargeError(null, total, this.#maxTreeBytes);
    }
    return complete;
  }

  async #ownedObject(
    previous: ContentTree[string] | undefined,
    owner: ContentId | undefined,
    path: string,
    assigned: ReadonlySet<BlobId>
  ): Promise<BlobId | undefined> {
    if (
      owner === undefined ||
      previous?.type !== "file" ||
      previous.blob === undefined ||
      assigned.has(previous.blob)
    ) {
      return;
    }
    const shared = await this.#change.isBlobReferenced(previous.blob, {
      contentId: owner,
      path,
    });
    return shared ? undefined : previous.blob;
  }

  async #insert(
    artifactId: ArtifactId,
    tree: ContentTree,
    metadata: ContentMetadata
  ): Promise<Content> {
    validatePointers(metadata, tree);
    const now = this.#clock();
    const content: Content = {
      artifactId,
      createdAt: now,
      digest: await digestTree(tree),
      frozenAt: null,
      id: contentIdSchema.parse(this.#id()),
      metadata,
      revision: INITIAL_REVISION,
      state: "ready",
      tag: null,
      tree,
      updatedAt: now,
    };
    await this.#change.putContent(content);
    return content;
  }

  async #markFrozen(row: Content): Promise<Content> {
    const now = this.#clock();
    const content: Content = {
      ...row,
      frozenAt: now,
      revision: nextRevision(row.revision),
      state: "frozen",
      updatedAt: now,
    };
    await this.#change.putContent(content);
    this.#effects.changed.add(row.artifactId);
    this.#change.record({
      artifactId: row.artifactId,
      contentId: row.id,
      type: "artifact.frozen",
    });
    return content;
  }

  async #file(input: CreateArtifactInput): Promise<ArtifactId> {
    await this.checkCreate(input);
    const id = input.id ?? artifactIdSchema.parse(this.#id());
    if (input.id === undefined && (await this.#change.getArtifact(id))) {
      throw new ArtifactExistsError(id);
    }
    const now = this.#clock();
    await this.#change.putArtifact({
      archivedAt: null,
      contentId: null,
      createdAt: now,
      id,
      metadata: {},
      name: input.name,
      publishedAt: null,
      status: "draft",
      type: input.type,
      updatedAt: now,
    });
    this.#effects.changed.add(id);
    return id;
  }

  async #updateArtifact(
    id: ArtifactId,
    update: (artifact: Artifact) => Partial<Artifact>,
    event: () => EventInput | undefined = () => undefined,
    touches = false
  ): Promise<Artifact> {
    const previous = await this.#change.getArtifact(id);
    if (!previous) {
      throw new ArtifactNotFoundError(id);
    }
    const updated = { ...previous, ...update(previous) };
    assertJsonMetadata(updated.metadata);
    if (!touches && sameArtifact(previous, updated)) {
      return previous;
    }
    const artifact = { ...updated, updatedAt: this.#clock() };
    await this.#change.putArtifact(artifact);
    this.#effects.changed.add(id);
    const made = event();
    if (made !== undefined) {
      this.#change.record(made);
    }
    return artifact;
  }

  async #point(id: ArtifactId, contentId: ContentId | null): Promise<void> {
    await this.#updateArtifact(id, () => ({ contentId }), undefined, true);
  }

  async #assertTagFree(row: Content, tag: string): Promise<void> {
    nonEmpty("tag", tag);
    if (
      (await this.#change.getContentByTag(row.artifactId, tag, row.id)) !== null
    ) {
      throw new DuplicateTagError(row.artifactId, tag);
    }
  }

  #releaseTree(tree: ContentTree): void {
    this.#blobs.release(
      Object.values(tree).flatMap((node) =>
        node.type === "file" && node.blob !== undefined ? [node.blob] : []
      )
    );
  }

  async #resolveArtifact(artifact: Artifact): Promise<ArtifactResolved> {
    return {
      ...artifact,
      content:
        artifact.contentId === null
          ? null
          : await this.#requireContent(artifact.contentId),
    };
  }

  async #requireArtifact(id: ArtifactId): Promise<ArtifactResolved> {
    const artifact = await this.get(id);
    if (!artifact) {
      throw new ArtifactNotFoundError(id);
    }
    return artifact;
  }

  async #requireContent(id: ContentId): Promise<Content> {
    const content = await this.#change.getContent(id);
    if (!content) {
      throw new ContentNotFoundError(id);
    }
    return content;
  }

  async #requireOwnContent(
    artifact: Artifact,
    id: ContentId
  ): Promise<Content> {
    const content = await this.#requireContent(id);
    if (content.artifactId !== artifact.id) {
      throw new InvalidArtifactInputError(
        "contentId",
        "Content belongs to another Artifact"
      );
    }
    return content;
  }

  async #resolvedContent(id: ContentId): Promise<ContentResolved> {
    const content = await this.getContent(id);
    if (!content) {
      throw new ContentNotFoundError(id);
    }
    return content;
  }
}

export function validateFileRange(range: {
  readonly start: number;
  readonly end?: number;
}): void {
  if (!Number.isSafeInteger(range.start) || range.start < 0) {
    throw new InvalidArtifactInputError(
      "range.start",
      "must be a non-negative safe integer"
    );
  }
  if (
    range.end !== undefined &&
    (!Number.isSafeInteger(range.end) || range.end < 0)
  ) {
    throw new InvalidArtifactInputError(
      "range.end",
      "must be a non-negative safe integer"
    );
  }
  if (range.end !== undefined && range.end < range.start) {
    throw new InvalidArtifactInputError(
      "range",
      "range.end must be greater than or equal to range.start"
    );
  }
}

export function fileRange(
  located: LocatedFile,
  range: { readonly start: number; readonly end?: number },
  read: (
    target: LocatedFile,
    start: number,
    end: number
  ) => AsyncIterable<Uint8Array>
): FileRangeResolved {
  validateFileRange(range);
  const { blob: _blob, file: _file, ...file } = located.entry;
  const end = Math.min(range.end ?? file.bytes, file.bytes);
  const start = Math.min(range.start, end);
  return {
    ...file,
    body: read(located, start, end),
    path: located.path,
    range: { end, start },
  };
}

async function collect(
  body: AsyncIterable<Uint8Array>,
  length: number,
  path: string
): Promise<Uint8Array> {
  const bytes = new Uint8Array(length);
  let offset = 0;
  for await (const part of body) {
    bytes.set(part, offset);
    offset += part.byteLength;
  }
  if (offset !== length) {
    throw new Error(`Truncated file: ${path}`);
  }
  return bytes;
}

function assertStoragePaths(changes: TreeChanges): void {
  for (const path of [
    ...(changes.remove ?? []),
    ...Object.keys(changes.put ?? {}),
  ]) {
    if (!isStoragePath(path)) {
      throw new InvalidArtifactInputError(
        "path",
        `Invalid storage path: ${path}`
      );
    }
  }
}

function fence(
  artifact: ArtifactResolved,
  expected: WriteFence,
  change?: ArtifactChange
): void {
  if (
    (expected.expectedContentId !== undefined &&
      expected.expectedContentId !== artifact.contentId) ||
    (expected.expectedRevision !== undefined &&
      expected.expectedRevision !== artifact.content?.revision)
  ) {
    throw new StaleContentError(artifact.id, {
      contentId: artifact.contentId,
      revision: artifact.content?.revision ?? null,
      updatedAt: artifact.content?.updatedAt ?? null,
    });
  }
  if (expected.expectedContentId !== undefined) {
    change?.expectArtifactContent(artifact.id, expected.expectedContentId);
  }
  if (expected.expectedRevision !== undefined && artifact.content !== null) {
    change?.expectArtifactContent(artifact.id, artifact.contentId);
    change?.expectContentRevision(
      artifact.content.id,
      expected.expectedRevision
    );
  }
}

type StructuralInput = Exclude<EntryInput, { readonly type?: "file" }>;

function isStructural(entry: EntryInput): entry is StructuralInput {
  return entry.type !== undefined && entry.type !== "file";
}

function structuralNode(
  entry: StructuralInput
): Exclude<StorageNode, { readonly type: "file" }> {
  return entry.type === "symlink"
    ? { target: entry.target, type: "symlink" }
    : { type: entry.type };
}

function storedFile(blob: Blob, mime: string | null | undefined): StoredFile {
  return {
    blob: blob.id,
    bytes: blob.byteLength,
    digest: blob.digest,
    mime: mime ?? null,
    type: "file",
  };
}

function storedExternalFile(
  file: string,
  bytes: number,
  digest: string,
  mime: string | null | undefined
): StoredFile {
  return {
    bytes,
    digest,
    file,
    mime: mime ?? null,
    type: "file",
  };
}

function sameArtifact(left: Artifact, right: Artifact): boolean {
  return (
    left.name === right.name &&
    left.type === right.type &&
    left.status === right.status &&
    left.contentId === right.contentId &&
    left.createdAt === right.createdAt &&
    left.archivedAt === right.archivedAt &&
    left.publishedAt === right.publishedAt &&
    sameJson(left.metadata, right.metadata)
  );
}

function sameJson(left: Readonly<object>, right: Readonly<object>): boolean {
  return canonicalizeJson(left) === canonicalizeJson(right);
}

function nonEmpty(field: string, value: string): void {
  if (!value.trim()) {
    throw new InvalidArtifactInputError(field, "must not be empty");
  }
}
