import type { Page } from "@foundry/core/pagination";
import { isStoragePath } from "@foundry/core/storage";
import { sha256Hex } from "@foundry/lib/digest";
import { decodeText } from "@foundry/lib/encoding";
import type { Clock, Timestamp } from "@foundry/lib/time";
import { isAbortError, isSignalAbort } from "./abort";
import type { WorkspaceCatalog } from "./catalog";
import {
  InvalidWorkspaceInputError,
  WorkspaceConflictError,
  WorkspaceFileNotFoundError,
  WorkspaceNotFoundError,
  WorkspacePersistenceError,
  WorkspaceSourceUnavailableError,
  WorkspaceSourceUnsupportedError,
} from "./errors";
import { nextWorkspaceObservation } from "./observation";
import { diffCatalog, isEmptyChange } from "./reconcile";
import type {
  WorkspaceEntry,
  WorkspaceEntryId,
  WorkspaceFile,
  WorkspaceId,
  WorkspaceRegistration,
  WorkspaceSource,
} from "./schema";
import type {
  FileContentResult,
  FileTextSnapshot,
  ObservedFacts,
  SaveFileResult,
  WorkspaceSourceAdapter,
  WorkspaceSourceStatus,
  WriteOutcome,
} from "./source-adapter";
import type { EntryPageQuery } from "./store";

export interface WorkspaceContext {
  readonly catalog: WorkspaceCatalog;
  readonly clock: Clock;
  readonly close: (
    workspaceId: WorkspaceId,
    from?: Workspace,
    scope?: "handle" | "workspace"
  ) => Promise<void>;
  readonly id: () => string;
  readonly report: (error: unknown) => void;
  readonly serialize: <T>(
    workspaceId: WorkspaceId,
    task: () => Promise<T>
  ) => Promise<T>;
}

export interface WorkspaceOperationOptions {
  readonly signal?: AbortSignal;
}

export async function removeWorkspace(
  context: WorkspaceContext,
  workspaceId: WorkspaceId,
  from?: Workspace
): Promise<void> {
  await context.serialize(workspaceId, async () => {
    const result = await context.catalog.remove(workspaceId);
    if (result.kind === "not-found") {
      throw new WorkspaceNotFoundError(workspaceId);
    }
  });
  await context.close(workspaceId, from, "workspace");
}

export interface WorkspaceSummary {
  readonly createdAt: Timestamp;
  readonly fileCount: number;
  readonly id: WorkspaceId;
  readonly lastReconciledAt: Timestamp;
  readonly name: string;
  readonly sourceKind: string;
  readonly updatedAt: Timestamp;
}

export interface WorkspaceView {
  readonly entries: readonly WorkspaceEntry[];
  readonly source: WorkspaceSourceStatus;
  readonly workspace: WorkspaceSummary;
}

export interface SaveFileCommand {
  readonly expectedDigest: string;
  readonly fileId: WorkspaceEntryId;
  readonly text: string;
}

export interface CreateFileCommand {
  readonly path: string;
  readonly text: string;
}

type CatalogState = "current" | "refresh-required";

export const RECONCILE = Symbol("workspace.reconcile");

function latestTimestamp(a: Timestamp, b: Timestamp): Timestamp {
  return a >= b ? a : b;
}

export class Workspace {
  readonly id: WorkspaceId;
  readonly source: WorkspaceSource;
  readonly #context: WorkspaceContext;
  readonly #adapter: WorkspaceSourceAdapter;

  constructor(
    registration: WorkspaceRegistration,
    context: WorkspaceContext,
    adapter: WorkspaceSourceAdapter
  ) {
    this.id = registration.id;
    this.source = registration.source;
    this.#context = context;
    this.#adapter = adapter;
  }

  [RECONCILE](
    options?: WorkspaceOperationOptions
  ): Promise<WorkspaceSourceStatus> {
    return this.#reconcile(options);
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }

  scan(options?: WorkspaceOperationOptions): Promise<readonly ObservedFacts[]> {
    if (options?.signal?.aborted === true) {
      return Promise.reject(options.signal.reason);
    }
    return this.#adapter.scan(options);
  }

  registration(): Promise<WorkspaceRegistration> {
    return this.#require();
  }

  async summary(): Promise<WorkspaceSummary> {
    return summarize(
      await this.#require(),
      await this.#context.catalog.countFiles(this.id)
    );
  }

  async refresh(options?: WorkspaceOperationOptions): Promise<WorkspaceView> {
    options?.signal?.throwIfAborted();
    const source = await this.#reconcile(options);
    options?.signal?.throwIfAborted();
    const current = await this.#require();
    const entries = await this.#context.catalog.listEntries(this.id);
    return {
      entries,
      source,
      workspace: summarize(
        current,
        entries.filter((entry) => entry.type === "file").length
      ),
    };
  }

  async rename(name: string): Promise<WorkspaceRegistration> {
    const renamed = await this.#context.catalog.rename(
      this.id,
      normalizeWorkspaceName(name),
      this.#context.clock()
    );
    if (!renamed) {
      throw new WorkspaceNotFoundError(this.id);
    }
    return renamed;
  }

  close(): Promise<void> {
    return this.#context.close(this.id, this, "handle");
  }

  delete(): Promise<void> {
    return this.remove();
  }

  remove(): Promise<void> {
    return removeWorkspace(this.#context, this.id, this);
  }

  async files(): Promise<readonly WorkspaceFile[]> {
    const entries = await this.entries();
    return entries.filter(
      (entry): entry is WorkspaceFile => entry.type === "file"
    );
  }

  async entries(): Promise<readonly WorkspaceEntry[]> {
    await this.#require();
    return this.#context.catalog.listEntries(this.id);
  }

  async entriesPage(
    input?: EntryPageQuery
  ): Promise<Page<WorkspaceEntry, number>> {
    await this.#require();
    return this.#context.catalog.listEntriesPage(this.id, input);
  }

  async read(
    fileIdOrPath: WorkspaceEntryId | string,
    options?: WorkspaceOperationOptions
  ): Promise<FileContentResult> {
    options?.signal?.throwIfAborted();
    await this.#require();
    const entry = await this.#catalogEntryOrPath(fileIdOrPath);
    if (entry.type !== "file") {
      return notRegular(entry);
    }
    if (!this.#adapter.readFile) {
      throw new WorkspaceSourceUnsupportedError(
        this.source.kind,
        "reading files"
      );
    }
    options?.signal?.throwIfAborted();
    return this.#adapter.readFile(entry, options);
  }

  async readBytes(
    path: string,
    options?: WorkspaceOperationOptions
  ): Promise<Uint8Array | null> {
    options?.signal?.throwIfAborted();
    await this.#require();
    if (!isStoragePath(path)) {
      throw new InvalidWorkspaceInputError(
        `Invalid relative workspace path: ${path}`
      );
    }
    if (this.#adapter.readBytes) {
      return this.#adapter.readBytes(path, options);
    }
    const entry = (await this.files()).find((file) => file.path === path);
    if (!entry) {
      return null;
    }
    const content = await this.read(entry.id, options);
    if (content.kind === "text") {
      return new TextEncoder().encode(content.text);
    }
    if (content.kind === "stale") {
      return null;
    }
    if (content.kind === "binary") {
      throw new WorkspaceSourceUnsupportedError(
        this.source.kind,
        "reading binary bytes"
      );
    }
    throw new WorkspaceSourceUnavailableError(content.reason, {
      issue: content.kind,
    });
  }

  async readText(
    path: string,
    options?: WorkspaceOperationOptions
  ): Promise<string | null> {
    options?.signal?.throwIfAborted();
    await this.#require();
    if (!isStoragePath(path)) {
      throw new InvalidWorkspaceInputError(
        `Invalid relative workspace path: ${path}`
      );
    }
    if (this.#adapter.readBytes) {
      const bytes = await this.#adapter.readBytes(path, options);
      if (bytes === null) {
        return null;
      }
      const text = decodeText(bytes);
      if (text === null) {
        throw new InvalidWorkspaceInputError(`${path} is not valid UTF-8 text`);
      }
      return text;
    }
    const entry = (await this.files()).find((file) => file.path === path);
    if (!entry) {
      return null;
    }
    const content = await this.read(entry.id, options);
    if (content.kind === "text") {
      return content.text;
    }
    if (content.kind === "stale") {
      return null;
    }
    if (content.kind === "binary") {
      throw new InvalidWorkspaceInputError(`${path} is not valid UTF-8 text`);
    }
    throw new WorkspaceSourceUnavailableError(content.reason, {
      issue: content.kind,
    });
  }

  write(
    path: string,
    data: string | Uint8Array,
    options?: WorkspaceOperationOptions
  ): Promise<void> {
    if (options?.signal?.aborted === true) {
      return Promise.reject(options.signal.reason);
    }
    return this.#serialize(async () => {
      options?.signal?.throwIfAborted();
      const workspace = await this.#require();
      if (!isStoragePath(path)) {
        throw new InvalidWorkspaceInputError(
          `Invalid relative workspace path: ${path}`
        );
      }
      const bytes =
        typeof data === "string" ? new TextEncoder().encode(data) : data;
      if (this.#adapter.writeBytes) {
        await this.#adapter.writeBytes(path, bytes, options);
      } else {
        await this.#writeBytesFallback(path, bytes, options);
      }
      await this.#observeSource(workspace, options).catch((error: unknown) => {
        if (isSignalAbort(error, options?.signal) || isAbortError(error)) {
          throw error;
        }
      });
    });
  }

  async #writeBytesFallback(
    path: string,
    bytes: Uint8Array,
    options?: WorkspaceOperationOptions
  ): Promise<void> {
    if (!(this.#adapter.writeFile || this.#adapter.insertFile)) {
      throw new WorkspaceSourceUnsupportedError(
        this.source.kind,
        "writing files"
      );
    }
    const existing = (await this.files()).find((file) => file.path === path);
    if (existing && this.#adapter.writeFile) {
      let outcome = await this.#adapter.writeFile(
        existing,
        bytes,
        existing.digest,
        options
      );
      if (outcome.kind === "conflict") {
        outcome = await this.#adapter.writeFile(
          existing,
          bytes,
          outcome.current.digest,
          options
        );
      }
      if (outcome.kind !== "written") {
        throw new InvalidWorkspaceInputError(
          outcome.kind === "conflict"
            ? `Conflict writing ${path}`
            : outcome.reason
        );
      }
      return;
    }
    if (!this.#adapter.insertFile) {
      throw new WorkspaceSourceUnsupportedError(
        this.source.kind,
        "creating files"
      );
    }
    const outcome = await this.#adapter.insertFile(path, bytes, options);
    if (outcome.kind !== "written") {
      throw new InvalidWorkspaceInputError(
        outcome.kind === "conflict"
          ? `Conflict writing ${path}`
          : outcome.reason
      );
    }
  }

  save(
    command: SaveFileCommand,
    options?: WorkspaceOperationOptions
  ): Promise<SaveFileResult> {
    if (options?.signal?.aborted === true) {
      return Promise.reject(options.signal.reason);
    }
    return this.#serialize(async () => {
      options?.signal?.throwIfAborted();
      const workspace = await this.#require();
      const file = await this.#catalogEntry(command.fileId);
      if (file.type !== "file") {
        return notRegular(file);
      }
      if (!this.#adapter.writeFile) {
        throw new WorkspaceSourceUnsupportedError(
          this.source.kind,
          "writing files"
        );
      }
      return this.#write(
        file.path,
        command.text,
        (bytes) => {
          if (!this.#adapter.writeFile) {
            throw new WorkspaceSourceUnsupportedError(
              this.source.kind,
              "writing files"
            );
          }
          return this.#adapter.writeFile(
            file,
            bytes,
            command.expectedDigest,
            options
          );
        },
        (snapshot) => this.#recordWrite(workspace, file, snapshot),
        options?.signal
      );
    });
  }

  createFile(
    command: CreateFileCommand,
    options?: WorkspaceOperationOptions
  ): Promise<SaveFileResult> {
    if (options?.signal?.aborted === true) {
      return Promise.reject(options.signal.reason);
    }
    return this.#serialize(async () => {
      options?.signal?.throwIfAborted();
      const workspace = await this.#require();
      if (!isStoragePath(command.path)) {
        return { kind: "failed", reason: "Invalid relative storage path" };
      }
      if (!this.#adapter.insertFile) {
        throw new WorkspaceSourceUnsupportedError(
          this.source.kind,
          "creating files"
        );
      }
      return this.#write(
        command.path,
        command.text,
        (bytes) => {
          if (!this.#adapter.insertFile) {
            throw new WorkspaceSourceUnsupportedError(
              this.source.kind,
              "creating files"
            );
          }
          return this.#adapter.insertFile(command.path, bytes, options);
        },
        async () =>
          (await this.#observeSource(workspace, options)).kind === "reconciled"
            ? "current"
            : "refresh-required",
        options?.signal
      );
    });
  }

  async #write(
    path: string,
    text: string,
    put: (bytes: Uint8Array) => Promise<WriteOutcome>,
    record: (snapshot: FileTextSnapshot) => Promise<CatalogState>,
    signal?: AbortSignal
  ): Promise<SaveFileResult> {
    signal?.throwIfAborted();
    const bytes = new TextEncoder().encode(text);
    const written = decodeText(bytes);
    if (written === null) {
      return {
        kind: "failed",
        reason: `The draft for ${path} cannot be saved as UTF-8 text`,
      };
    }

    const outcome = await put(bytes);
    if (outcome.kind !== "written") {
      return outcome;
    }

    const snapshot: FileTextSnapshot = {
      bytes: bytes.byteLength,
      digest: await sha256Hex(bytes),
      text: written,
    };
    if (outcome.application === "pending") {
      return {
        application: "pending",
        catalog: "refresh-required",
        kind: "saved",
        snapshot,
      };
    }
    const catalog = await record(snapshot).catch(
      (error: unknown): CatalogState => {
        if (isSignalAbort(error, signal) || isAbortError(error)) {
          throw error;
        }
        return "refresh-required";
      }
    );
    return { catalog, kind: "saved", snapshot };
  }

  async #recordWrite(
    workspace: WorkspaceRegistration,
    file: WorkspaceFile,
    snapshot: FileTextSnapshot
  ): Promise<CatalogState> {
    if (file.digest === snapshot.digest && file.bytes === snapshot.bytes) {
      return "current";
    }
    const updatedAt = nextWorkspaceObservation(
      latestTimestamp(workspace.updatedAt, workspace.lastReconciledAt),
      this.#context.clock()
    );
    const result = await this.#context.catalog.applyChange({
      change: {
        deleted: [],
        inserted: [],
        updated: [
          {
            ...file,
            bytes: snapshot.bytes,
            digest: snapshot.digest,
            updatedAt,
          },
        ],
      },
      expectedRevision: workspace.revision,
      updatedAt,
      workspaceId: this.id,
    });
    return result.kind === "committed" ? "current" : "refresh-required";
  }

  #reconcile(
    options?: WorkspaceOperationOptions
  ): Promise<WorkspaceSourceStatus> {
    if (options?.signal?.aborted === true) {
      return Promise.reject(options.signal.reason);
    }
    return this.#serialize(async () => {
      options?.signal?.throwIfAborted();
      return this.#observeSource(await this.#require(), options);
    });
  }

  #serialize<T>(task: () => Promise<T>): Promise<T> {
    return this.#context.serialize(this.id, task);
  }

  async #observeSource(
    workspace: WorkspaceRegistration,
    options?: WorkspaceOperationOptions
  ): Promise<WorkspaceSourceStatus> {
    options?.signal?.throwIfAborted();
    let candidates: readonly ObservedFacts[];
    try {
      candidates = await this.scan(options);
    } catch (error) {
      if (error instanceof WorkspaceSourceUnavailableError) {
        return { kind: error.issue, reason: error.message };
      }
      throw error;
    }

    options?.signal?.throwIfAborted();
    const at = nextWorkspaceObservation(
      latestTimestamp(workspace.updatedAt, workspace.lastReconciledAt),
      this.#context.clock()
    );
    const change = diffCatalog({
      at,
      candidates,
      existing: await this.#context.catalog.listEntries(workspace.id),
      newEntryId: () => this.#nextEntryId(),
      workspaceId: workspace.id,
    });
    const result = await this.#context.catalog.applyChange({
      change,
      expectedRevision: workspace.revision,
      lastReconciledAt: at,
      ...(isEmptyChange(change) ? {} : { updatedAt: at }),
      workspaceId: workspace.id,
    });
    if (result.kind === "conflict") {
      if (result.stale === true) {
        throw new WorkspaceConflictError(workspace.id, result.reason);
      }
      throw new WorkspacePersistenceError(
        `Could not reconcile Workspace ${workspace.id}`,
        { cause: result.reason }
      );
    }
    if (result.kind === "workspace-not-found") {
      throw new WorkspaceNotFoundError(workspace.id);
    }
    return { kind: "reconciled" };
  }

  #nextEntryId(): WorkspaceEntryId {
    return this.#context.id() as WorkspaceEntryId;
  }

  async #catalogEntry(entryId: WorkspaceEntryId): Promise<WorkspaceEntry> {
    const entry = await this.#context.catalog.getEntry(this.id, entryId);
    if (!entry) {
      throw new WorkspaceFileNotFoundError(this.id, entryId);
    }
    return entry;
  }

  async #catalogEntryOrPath(
    entryIdOrPath: WorkspaceEntryId | string
  ): Promise<WorkspaceEntry> {
    const byId = await this.#context.catalog.getEntry(
      this.id,
      entryIdOrPath as WorkspaceEntryId
    );
    if (byId) {
      return byId;
    }
    const entries = await this.#context.catalog.listEntries(this.id);
    const byPath = entries.find((entry) => entry.path === entryIdOrPath);
    if (byPath) {
      return byPath;
    }
    throw new WorkspaceFileNotFoundError(
      this.id,
      entryIdOrPath as WorkspaceEntryId
    );
  }

  async #require(): Promise<WorkspaceRegistration> {
    const registration = await this.#context.catalog.getWorkspace(this.id);
    if (!registration) {
      throw new WorkspaceNotFoundError(this.id);
    }
    return registration;
  }
}

function notRegular(entry: WorkspaceEntry): {
  readonly kind: "stale";
  readonly reason: string;
} {
  return {
    kind: "stale",
    reason: `${entry.path} is a ${entry.type}, not a regular file`,
  };
}

function summarize(
  workspace: WorkspaceRegistration,
  fileCount: number
): WorkspaceSummary {
  return {
    createdAt: workspace.createdAt,
    fileCount,
    id: workspace.id,
    lastReconciledAt: workspace.lastReconciledAt,
    name: workspace.name,
    sourceKind: workspace.source.kind,
    updatedAt: workspace.updatedAt,
  };
}

function normalizeWorkspaceName(value: string): string {
  const name = value.trim();
  if (name.length === 0) {
    throw new InvalidWorkspaceInputError("Workspace name cannot be empty");
  }
  return name;
}
