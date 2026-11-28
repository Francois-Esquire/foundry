import type { Page } from "@foundry/core/pagination";
import { isStoragePath } from "@foundry/core/storage";
import { sha256Hex } from "@foundry/lib/digest";
import { decodeText } from "@foundry/lib/encoding";
import type { WorkspaceCatalog } from "./catalog";
import {
  InvalidWorkspaceInputError,
  WorkspaceFileNotFoundError,
  WorkspaceNotFoundError,
  WorkspacePersistenceError,
  WorkspaceSourceUnavailableError,
  WorkspaceSourceUnsupportedError,
} from "./errors";
import { nextWorkspaceObservation } from "./observation";
import { diffCatalog, isEmptyChange, newEntryId } from "./reconcile";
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
  SourceOperationOptions,
  WorkspaceSourceAdapter,
  WorkspaceSourceStatus,
  WriteOutcome,
} from "./source-adapter";
import type { EntryPageQuery } from "./store";

export interface WorkspaceContext {
  readonly catalog: WorkspaceCatalog;
  readonly clock?: () => Date;
  readonly close: (workspaceId: WorkspaceId, from?: Workspace) => Promise<void>;
  readonly id?: () => string;
  readonly report: (error: unknown) => void;
  readonly serialize: <T>(
    workspaceId: WorkspaceId,
    task: () => Promise<T>
  ) => Promise<T>;
}

export interface WorkspaceOperationOptions {
  readonly signal?: AbortSignal;
}

export interface WorkspaceSummary {
  readonly createdAt: Date;
  readonly fileCount: number;
  readonly id: WorkspaceId;
  readonly lastReconciledAt: Date;
  readonly name: string;
  readonly sourceKind: string;
  readonly updatedAt: Date;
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

function sourceOptionsOf(
  options: WorkspaceOperationOptions | undefined
): SourceOperationOptions | undefined {
  return options?.signal === undefined ? undefined : { signal: options.signal };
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
    const sourceOptions = sourceOptionsOf(options);
    return sourceOptions === undefined
      ? this.#adapter.scan()
      : this.#adapter.scan(sourceOptions);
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
      this.#now()
    );
    if (!renamed) {
      throw new WorkspaceNotFoundError(this.id);
    }
    return renamed;
  }

  close(): Promise<void> {
    return this.#context.close(this.id, this);
  }

  async remove(): Promise<void> {
    await this.#serialize(async () => {
      const result = await this.#context.catalog.remove(this.id);
      if (result.kind === "not-found") {
        throw new WorkspaceNotFoundError(this.id);
      }
    });
    await this.#context.close(this.id, this);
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
    fileId: WorkspaceEntryId,
    options?: WorkspaceOperationOptions
  ): Promise<FileContentResult> {
    options?.signal?.throwIfAborted();
    await this.#require();
    const entry = await this.#catalogEntry(fileId);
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
    const sourceOptions = sourceOptionsOf(options);
    return sourceOptions === undefined
      ? this.#adapter.readFile(entry)
      : this.#adapter.readFile(entry, sourceOptions);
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
      const sourceOptions = sourceOptionsOf(options);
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
          return sourceOptions === undefined
            ? this.#adapter.writeFile(file, bytes, command.expectedDigest)
            : this.#adapter.writeFile(
                file,
                bytes,
                command.expectedDigest,
                sourceOptions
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
      const sourceOptions = sourceOptionsOf(options);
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
          return sourceOptions === undefined
            ? this.#adapter.insertFile(command.path, bytes)
            : this.#adapter.insertFile(command.path, bytes, sourceOptions);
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
      (): CatalogState => "refresh-required"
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
      workspace.lastReconciledAt,
      this.#now()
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
      workspace.lastReconciledAt,
      this.#now()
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
      lastReconciledAt: at,
      ...(isEmptyChange(change) ? {} : { updatedAt: at }),
      workspaceId: workspace.id,
    });
    if (result.kind === "conflict") {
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

  #now(): Date {
    return this.#context.clock === undefined
      ? new Date()
      : this.#context.clock();
  }

  #nextEntryId(): WorkspaceEntryId {
    return this.#context.id === undefined
      ? newEntryId()
      : (this.#context.id() as WorkspaceEntryId);
  }

  async #catalogEntry(entryId: WorkspaceEntryId): Promise<WorkspaceEntry> {
    const entry = await this.#context.catalog.getEntry(this.id, entryId);
    if (!entry) {
      throw new WorkspaceFileNotFoundError(this.id, entryId);
    }
    return entry;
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
