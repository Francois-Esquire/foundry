import type { Page, PageInput } from "@foundry/core/pagination";
import { EVENTS, MemoryEvents } from "@foundry/events/binding";
import { pageLimit, sliceRanked } from "@foundry/lib/pagination";
import { ownedWrite } from "@foundry/lib/plain-json";
import { Turns } from "@foundry/lib/turns";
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
  WorkspaceSave,
  WorkspaceSelector,
  WorkspaceStore,
  WorkspaceStoreWrite,
} from "./index";
import {
  assertWritePreconditions,
  byCodePoint,
  byCodePointPathThenId,
  byPathThenId,
  entryCountQueryOf,
  entryPageQueryOf,
  pageInputOf,
  pageOffset,
} from "./order";

const REENTRY =
  "MemoryWorkspaceStore was called from inside its own transaction; use the view passed to the transaction's work instead";

export class MemoryWorkspaceStore implements WorkspaceStore {
  readonly #events = new MemoryEvents("workspaces");
  get [EVENTS]() {
    return this.#events.channel;
  }

  private storage = new Storage();
  private readonly turns = new Turns(REENTRY);

  commit(write: WorkspaceStoreWrite): Promise<void> {
    return withOwnCopy(write, (copy) =>
      this.inTurn((storage) => {
        const commit = this.#events.stage(copy.events);
        storage.apply(copy);
        commit();
      })
    );
  }

  transaction<T>(work: (view: WorkspaceStore) => Promise<T>): Promise<T> {
    return this.turns.run(async () => {
      const staged = this.storage.copy();
      const pending = this.#events.draft();
      let open = true;
      const onStaged = <R>(answer: (storage: Storage) => R): Promise<R> =>
        new Promise((resolve) => resolve(answer(staged)));
      const view: WorkspaceStore = {
        commit: (write) =>
          withOwnCopy(write, (copy) =>
            onStaged((storage) => {
              if (!open) {
                throw new Error("This transaction has ended");
              }
              const commit = pending.stage(copy.events);
              storage.apply(copy);
              commit();
            })
          ),
        countEntries: (workspaceId, query) => {
          let owned: EntryCountQuery;
          try {
            owned = entryCountQueryOf(query);
          } catch (error) {
            return Promise.reject(error);
          }
          return onStaged((storage) =>
            storage.countEntries(workspaceId, owned)
          );
        },
        getEntry: (workspaceId, entryId) =>
          onStaged((storage) => storage.getEntry(workspaceId, entryId)),
        getWorkspace: (selector) =>
          onStaged((storage) => storage.getWorkspace(selector)),
        listEntries: (workspaceId) =>
          onStaged((storage) => storage.listEntries(workspaceId)),
        listEntriesPage: (workspaceId, input) => {
          let query: EntryPageQuery;
          try {
            query = entryPageQueryOf(input);
          } catch (error) {
            return Promise.reject(error);
          }
          return onStaged((storage) =>
            storage.listEntriesPage(workspaceId, query)
          );
        },
        listWorkspaces: (input) =>
          onStaged((storage) => storage.listWorkspaces(input)),
      };
      try {
        const result = await work(view);
        this.storage = staged;
        pending.apply();
        return result;
      } finally {
        open = false;
      }
    });
  }

  getWorkspace(
    selector: WorkspaceSelector
  ): Promise<WorkspaceRegistration | null> {
    return this.inTurn((storage) => storage.getWorkspace(selector));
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
    return this.inTurn((storage) => storage.listWorkspaces(query));
  }

  getEntry(
    workspaceId: WorkspaceId,
    entryId: WorkspaceEntryId
  ): Promise<WorkspaceEntry | null> {
    return this.inTurn((storage) => storage.getEntry(workspaceId, entryId));
  }

  listEntries(workspaceId: WorkspaceId): Promise<readonly WorkspaceEntry[]> {
    return this.inTurn((storage) => storage.listEntries(workspaceId));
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
    return this.inTurn((storage) =>
      storage.listEntriesPage(workspaceId, query)
    );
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
    return this.inTurn((storage) => storage.countEntries(workspaceId, owned));
  }

  private inTurn<R>(answer: (storage: Storage) => R): Promise<R> {
    return this.turns.run(
      () => new Promise((resolve) => resolve(answer(this.storage)))
    );
  }
}

class Storage {
  private readonly workspaces: Map<WorkspaceId, WorkspaceRegistration>;
  private readonly entries: Map<
    WorkspaceId,
    ReadonlyMap<WorkspaceEntryId, WorkspaceEntry>
  >;

  constructor(
    workspaces = new Map<WorkspaceId, WorkspaceRegistration>(),
    entries = new Map<
      WorkspaceId,
      ReadonlyMap<WorkspaceEntryId, WorkspaceEntry>
    >()
  ) {
    this.workspaces = workspaces;
    this.entries = entries;
  }

  copy(): Storage {
    return new Storage(new Map(this.workspaces), new Map(this.entries));
  }

  apply(write: WorkspaceStoreWrite): void {
    if (write.workspace === undefined) {
      if (write.expectedRevision !== undefined) {
        const current = this.workspaces.get(write.removeWorkspace);
        if (
          current === undefined ||
          current.revision !== write.expectedRevision
        ) {
          throw new WorkspaceConflictError(
            write.removeWorkspace,
            "Workspace changed before removal"
          );
        }
      }
      this.workspaces.delete(write.removeWorkspace);
      this.entries.delete(write.removeWorkspace);
    } else {
      this.save(write);
    }
  }

  private save(write: WorkspaceSave): void {
    const { workspace } = write;
    if (write.createOnly === true) {
      if (this.hasConflictingWorkspace(workspace)) {
        throw new WorkspaceConflictError(
          workspace.id,
          "Workspace already exists"
        );
      }
    } else if (write.expectedRevision !== undefined) {
      const current = this.workspaces.get(workspace.id);
      if (
        current === undefined ||
        current.revision !== write.expectedRevision
      ) {
        throw new WorkspaceConflictError(
          workspace.id,
          "Workspace changed before commit"
        );
      }
    }
    const puts = write.putEntries ?? [];
    const changed = new Map<
      WorkspaceId,
      Map<WorkspaceEntryId, WorkspaceEntry>
    >();
    const entriesOf = (id: WorkspaceId) => {
      const found = changed.get(id) ?? new Map(this.entries.get(id));
      changed.set(id, found);
      return found;
    };
    const owned = entriesOf(workspace.id);
    for (const id of write.deleteEntries ?? []) {
      owned.delete(id);
    }
    for (const entry of puts) {
      entriesOf(entry.workspaceId).set(entry.id, entry);
    }
    this.workspaces.set(workspace.id, workspace);
    for (const [id, entries] of changed) {
      if (entries.size > 0) {
        this.entries.set(id, entries);
      } else {
        this.entries.delete(id);
      }
    }
  }

  getWorkspace(selector: WorkspaceSelector): WorkspaceRegistration | null {
    if (typeof selector === "string") {
      const workspace = this.workspaces.get(selector);
      return workspace ? structuredClone(workspace) : null;
    }
    if ("path" in selector) {
      return this.oldest(
        (workspace) => workspace.source.path === selector.path
      );
    }
    return this.oldest(
      (workspace) => workspace.source.sourceId === selector.sourceId
    );
  }

  listWorkspaces(
    input: PageInput<number> = {}
  ): Page<WorkspaceRegistration, number> {
    const page = sliceRanked(
      this.ordered(),
      pageLimit(input.limit),
      pageOffset(input.cursor)
    );
    return {
      ...page,
      items: page.items.map((workspace) => structuredClone(workspace)),
    };
  }

  getEntry(
    workspaceId: WorkspaceId,
    entryId: WorkspaceEntryId
  ): WorkspaceEntry | null {
    const entry = this.entries.get(workspaceId)?.get(entryId);
    return entry ? structuredClone(entry) : null;
  }

  listEntries(workspaceId: WorkspaceId): readonly WorkspaceEntry[] {
    return [...(this.entries.get(workspaceId)?.values() ?? [])]
      .sort(byPathThenId)
      .map((entry) => structuredClone(entry));
  }

  listEntriesPage(
    workspaceId: WorkspaceId,
    input: EntryPageQuery = {}
  ): Page<WorkspaceEntry, number> {
    const limit = pageLimit(input.limit);
    const offset = pageOffset(input.cursor);
    const ranked = [...(this.entries.get(workspaceId)?.values() ?? [])]
      .filter((entry) => input.type === undefined || entry.type === input.type)
      .sort(byCodePointPathThenId);
    const page = sliceRanked(ranked, limit, offset);
    return {
      ...page,
      items: page.items.map((entry) => structuredClone(entry)),
    };
  }

  countEntries(workspaceId: WorkspaceId, query: EntryCountQuery = {}): number {
    const bucket = this.entries.get(workspaceId);
    if (bucket === undefined) {
      return 0;
    }
    if (query.type === undefined) {
      return bucket.size;
    }
    let total = 0;
    for (const entry of bucket.values()) {
      if (entry.type === query.type) {
        total += 1;
      }
    }
    return total;
  }

  private hasConflictingWorkspace(workspace: WorkspaceRegistration): boolean {
    if (this.workspaces.has(workspace.id)) {
      return true;
    }
    for (const existing of this.workspaces.values()) {
      if (existing.source.path === workspace.source.path) {
        return true;
      }
      if (
        workspace.source.sourceId !== null &&
        existing.source.sourceId === workspace.source.sourceId
      ) {
        return true;
      }
    }
    return false;
  }

  private oldest(
    matches: (workspace: WorkspaceRegistration) => boolean
  ): WorkspaceRegistration | null {
    const found = this.ordered().find(matches);
    return found ? structuredClone(found) : null;
  }

  private ordered(): WorkspaceRegistration[] {
    return [...this.workspaces.values()].sort(byCreatedAtThenId);
  }
}

function withOwnCopy(
  write: WorkspaceStoreWrite,
  take: (copy: WorkspaceStoreWrite) => Promise<void>
): Promise<void> {
  let copy: WorkspaceStoreWrite;
  try {
    copy = ownedWrite(write);
    assertWritePreconditions(copy);
  } catch (error) {
    return Promise.reject(error);
  }
  return take(copy);
}

function byCreatedAtThenId(
  a: WorkspaceRegistration,
  b: WorkspaceRegistration
): number {
  const byTime = a.createdAt - b.createdAt;
  return byTime === 0 ? byCodePoint(a.id, b.id) : byTime;
}
