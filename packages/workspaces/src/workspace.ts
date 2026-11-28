import { isStoragePath } from "@foundry/core/storage";
import { sha256Hex } from "@foundry/lib/digest";
import { decodeText } from "@foundry/lib/encoding";
import type { Clock, Timestamp } from "@foundry/lib/time";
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
  WorkspaceSourceAdapter,
  WorkspaceSourceStatus,
  WriteOutcome,
} from "./source-adapter";

export interface WorkspaceContext {
  readonly catalog: WorkspaceCatalog;
  readonly clock: Clock;
  readonly close: (workspaceId: WorkspaceId, from?: Workspace) => Promise<void>;
  readonly report: (error: unknown) => void;
  readonly serialize: <T>(
    workspaceId: WorkspaceId,
    task: () => Promise<T>
  ) => Promise<T>;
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
  await context.close(workspaceId, from);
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

  [RECONCILE](): Promise<WorkspaceSourceStatus> {
    return this.#reconcile();
  }

  scan(): Promise<readonly ObservedFacts[]> {
    return this.#adapter.scan();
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

  async refresh(): Promise<WorkspaceView> {
    const source = await this.#reconcile();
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
    return this.#context.close(this.id, this);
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

  async read(fileId: WorkspaceEntryId): Promise<FileContentResult> {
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
    return this.#adapter.readFile(entry);
  }

  save(command: SaveFileCommand): Promise<SaveFileResult> {
    return this.#serialize(async () => {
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
          return this.#adapter.writeFile(file, bytes, command.expectedDigest);
        },
        (snapshot) => this.#recordWrite(workspace, file, snapshot)
      );
    });
  }

  createFile(command: CreateFileCommand): Promise<SaveFileResult> {
    return this.#serialize(async () => {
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
          return this.#adapter.insertFile(command.path, bytes);
        },
        async () =>
          (await this.#observeSource(workspace)).kind === "reconciled"
            ? "current"
            : "refresh-required"
      );
    });
  }

  async #write(
    path: string,
    text: string,
    put: (bytes: Uint8Array) => Promise<WriteOutcome>,
    record: (snapshot: FileTextSnapshot) => Promise<CatalogState>
  ): Promise<SaveFileResult> {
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
      updatedAt,
      workspaceId: this.id,
    });
    return result.kind === "committed" ? "current" : "refresh-required";
  }

  #reconcile(): Promise<WorkspaceSourceStatus> {
    return this.#serialize(async () =>
      this.#observeSource(await this.#require())
    );
  }

  #serialize<T>(task: () => Promise<T>): Promise<T> {
    return this.#context.serialize(this.id, task);
  }

  async #observeSource(
    workspace: WorkspaceRegistration
  ): Promise<WorkspaceSourceStatus> {
    let candidates: readonly ObservedFacts[];
    try {
      candidates = await this.scan();
    } catch (error) {
      if (error instanceof WorkspaceSourceUnavailableError) {
        return { kind: error.issue, reason: error.message };
      }
      throw error;
    }

    const at = nextWorkspaceObservation(
      workspace.lastReconciledAt,
      this.#context.clock()
    );
    const change = diffCatalog({
      at,
      candidates,
      existing: await this.#context.catalog.listEntries(workspace.id),
      newEntryId,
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
