import type { Page, PageInput } from "@foundry/core/pagination";
import { storageTree } from "@foundry/core/storage";
import { pageLimit, sliceRanked } from "@foundry/lib/pagination";
import { nextRevision, type Revision } from "@foundry/lib/revision";
import {
  type Clock,
  systemClock,
  type Timestamp,
  toIsoString,
} from "@foundry/lib/time";
import { assertPositiveLimit } from "./abort";
import { InvalidWorkspaceInputError, WorkspaceConflictError } from "./errors";
import { nextWorkspaceObservation } from "./observation";
import {
  type WorkspaceEntry,
  type WorkspaceEntryId,
  type WorkspaceEvent,
  type WorkspaceId,
  type WorkspaceRegistration,
  workspaceEntrySchema,
} from "./schema";
import type {
  EntryPageQuery,
  WorkspaceSelector,
  WorkspaceStore,
} from "./store";
import { byCodePointPathThenId, pageOffset } from "./store/order";

export const DEFAULT_MAX_ENTRIES_PER_EVENT = 1000;
export const DEFAULT_MAX_EVENT_BYTES = 512 * 1024;

export interface WorkspaceChange {
  readonly action: "add" | "change" | "delete";
  readonly entry: WorkspaceEntry;
}

export interface WorkspaceCatalogChange {
  readonly deleted: readonly WorkspaceEntry[];
  readonly inserted: readonly WorkspaceEntry[];
  readonly updated: readonly WorkspaceEntry[];
}

export type CommitCreateResult =
  | { readonly kind: "committed" }
  | { readonly kind: "workspace-exists"; readonly existingId: WorkspaceId };

export type CommitChangeResult =
  | { readonly kind: "committed" }
  | { readonly kind: "workspace-not-found" }
  | {
      readonly kind: "conflict";
      readonly reason: string;
      readonly stale?: boolean;
    };

export type RemoveWorkspaceResult =
  | { readonly kind: "removed" }
  | { readonly kind: "not-found" };

export interface CatalogChangeInput {
  readonly change: WorkspaceCatalogChange;
  readonly expectedRevision?: Revision;
  readonly lastReconciledAt?: Timestamp;
  readonly updatedAt?: Timestamp;
  readonly workspaceId: WorkspaceId;
}

export interface WorkspaceCatalogOptions {
  readonly clock?: Clock;
  readonly hasListeners?: () => boolean;
  readonly id?: () => string;
  readonly maxEntriesPerEvent?: number;
  readonly maxEventBytes?: number;
}

const EMPTY_CHANGE: WorkspaceCatalogChange = {
  deleted: [],
  inserted: [],
  updated: [],
};

const UTF8_ENCODER = new TextEncoder();

export class WorkspaceCatalog {
  private readonly store: WorkspaceStore;
  private readonly publish: (changes: readonly WorkspaceChange[]) => void;
  private readonly clock: Clock;
  private readonly hasListeners: () => boolean;
  private readonly nextId: () => string;
  private readonly maxEntriesPerEvent: number;
  private readonly maxEventBytes: number;
  private queue: Promise<void> = Promise.resolve();

  constructor(
    store: WorkspaceStore,
    publish: (changes: readonly WorkspaceChange[]) => void,
    optionsOrClock: WorkspaceCatalogOptions | Clock = {}
  ) {
    const options: WorkspaceCatalogOptions =
      typeof optionsOrClock === "function"
        ? { clock: optionsOrClock }
        : optionsOrClock;
    const maxEntriesPerEvent =
      assertPositiveLimit("maxEntriesPerEvent", options.maxEntriesPerEvent) ??
      DEFAULT_MAX_ENTRIES_PER_EVENT;
    const maxEventBytes =
      assertPositiveLimit("maxEventBytes", options.maxEventBytes) ??
      DEFAULT_MAX_EVENT_BYTES;
    this.store = store;
    this.publish = publish;
    this.clock = options.clock ?? systemClock;
    this.hasListeners = options.hasListeners ?? (() => true);
    this.nextId = options.id ?? (() => crypto.randomUUID());
    this.maxEntriesPerEvent = maxEntriesPerEvent;
    this.maxEventBytes = maxEventBytes;
  }

  getWorkspace(
    selector: WorkspaceSelector
  ): Promise<WorkspaceRegistration | null> {
    return this.store.getWorkspace(selector);
  }

  listWorkspaces(
    input?: PageInput<number>
  ): Promise<Page<WorkspaceRegistration, number>> {
    return this.store.listWorkspaces(input);
  }

  getEntry(
    workspaceId: WorkspaceId,
    entryId: WorkspaceEntryId
  ): Promise<WorkspaceEntry | null> {
    return this.store.getEntry(workspaceId, entryId);
  }

  listEntries(workspaceId: WorkspaceId): Promise<readonly WorkspaceEntry[]> {
    return this.store.listEntries(workspaceId);
  }

  async listEntriesPage(
    workspaceId: WorkspaceId,
    input: EntryPageQuery = {}
  ): Promise<Page<WorkspaceEntry, number>> {
    if (this.store.listEntriesPage !== undefined) {
      return this.store.listEntriesPage(workspaceId, input);
    }
    const limit = pageLimit(input.limit);
    const offset = pageOffset(input.cursor);
    const entries = (await this.store.listEntries(workspaceId))
      .filter((entry) => input.type === undefined || entry.type === input.type)
      .sort(byCodePointPathThenId);
    return sliceRanked(entries, limit, offset);
  }

  async countFiles(workspaceId: WorkspaceId): Promise<number> {
    if (this.store.countEntries !== undefined) {
      return this.store.countEntries(workspaceId, { type: "file" });
    }
    if (this.store.listEntriesPage !== undefined) {
      const first = await this.store.listEntriesPage(workspaceId, {
        limit: 1,
        type: "file",
      });
      if (first.total !== undefined) {
        return first.total;
      }
      let total = first.items.length;
      let cursor = first.nextCursor;
      while (cursor !== undefined) {
        const page = await this.store.listEntriesPage(workspaceId, {
          cursor,
          type: "file",
        });
        total += page.items.length;
        cursor = page.nextCursor;
      }
      return total;
    }
    const entries = await this.store.listEntries(workspaceId);
    return entries.filter((entry) => entry.type === "file").length;
  }

  create(input: {
    readonly workspace: WorkspaceRegistration;
    readonly entries: readonly WorkspaceEntry[];
  }): Promise<CommitCreateResult> {
    const eventId = this.nextId();
    return this.mutation<CommitCreateResult>(async (store) => {
      const { workspace, entries } = input;
      const incumbent =
        (await claimant(store, workspace)) ??
        (await store.getWorkspace(workspace.id));
      if (incumbent) {
        return {
          result: { existingId: incumbent.id, kind: "workspace-exists" },
        };
      }
      const foreign = entries.find(
        (entry) => entry.workspaceId !== workspace.id
      );
      if (foreign) {
        throw new Error(
          `Entry ${foreign.id} does not belong to ${workspace.id}`
        );
      }
      storageTree(entries);
      try {
        await store.commit({
          createOnly: true,
          events: [
            {
              at: toIsoString(workspace.createdAt),
              id: eventId,
              type: "workspace.created",
              workspaceId: workspace.id,
            },
          ],
          putEntries: entries,
          workspace,
        });
      } catch (error) {
        if (error instanceof WorkspaceConflictError) {
          const winner =
            (await claimant(store, workspace)) ??
            (await store.getWorkspace(workspace.id));
          if (winner) {
            return {
              result: { existingId: winner.id, kind: "workspace-exists" },
            };
          }
        }
        throw error;
      }
      return {
        changes: entries.map((entry) => ({ action: "add", entry })),
        result: { kind: "committed" },
      };
    });
  }

  applyChange(input: CatalogChangeInput): Promise<CommitChangeResult> {
    return this.mutation<CommitChangeResult>(async (store) => {
      const workspace = await store.getWorkspace(input.workspaceId);
      if (!workspace) {
        return { result: { kind: "workspace-not-found" } };
      }
      if (
        input.expectedRevision !== undefined &&
        workspace.revision !== input.expectedRevision
      ) {
        return {
          result: {
            kind: "conflict",
            reason: "Workspace changed before commit",
            stale: true,
          },
        };
      }

      const effect = await computeEffect(store, workspace.id, input.change);
      if (typeof effect === "string") {
        return { result: { kind: "conflict", reason: effect } };
      }

      const touched = hasEntries(effect);
      const saved = nextRegistration(workspace, input, touched, this.clock);
      const events = touched
        ? entriesChangedEvents(
            this.nextId,
            workspace.id,
            saved.updatedAt,
            effect,
            this.maxEntriesPerEvent,
            this.maxEventBytes
          )
        : [];
      const conflict = await commitChange(
        store,
        workspace,
        saved,
        input.expectedRevision ?? workspace.revision,
        effect,
        events
      );
      if (conflict !== undefined) {
        return { result: conflict };
      }
      return {
        changes: publishedChangesOf(effect),
        result: { kind: "committed" },
      };
    });
  }

  rename(
    workspaceId: WorkspaceId,
    name: string,
    updatedAt: Timestamp
  ): Promise<WorkspaceRegistration | null> {
    const eventId = this.nextId();
    return this.mutation<WorkspaceRegistration | null>(async (store) => {
      const workspace = await store.getWorkspace(workspaceId);
      if (!workspace || workspace.name === name) {
        return { result: workspace };
      }
      const nextUpdatedAt = nextWorkspaceObservation(
        workspace.updatedAt,
        updatedAt
      );
      const renamed = {
        ...workspace,
        name,
        revision: nextRevision(workspace.revision),
        updatedAt: nextUpdatedAt,
      };
      try {
        await store.commit({
          events: [
            {
              at: toIsoString(nextUpdatedAt),
              id: eventId,
              type: "workspace.updated",
              workspaceId,
            },
          ],
          expectedRevision: workspace.revision,
          workspace: renamed,
        });
      } catch (error) {
        if (
          error instanceof WorkspaceConflictError &&
          (await store.getWorkspace(workspaceId)) === null
        ) {
          return { result: null };
        }
        throw error;
      }
      return { result: renamed };
    });
  }

  remove(workspaceId: WorkspaceId): Promise<RemoveWorkspaceResult> {
    const eventId = this.nextId();
    return this.mutation<RemoveWorkspaceResult>(async (store) => {
      const workspace = await store.getWorkspace(workspaceId);
      if (!workspace) {
        return { result: { kind: "not-found" } };
      }
      const entries = this.hasListeners()
        ? await store.listEntries(workspaceId)
        : [];
      try {
        await store.commit({
          events: [
            {
              at: toIsoString(this.clock()),
              id: eventId,
              type: "workspace.removed",
              workspaceId,
            },
          ],
          expectedRevision: workspace.revision,
          removeWorkspace: workspaceId,
        });
      } catch (error) {
        if (
          error instanceof WorkspaceConflictError &&
          (await store.getWorkspace(workspaceId)) === null
        ) {
          return { result: { kind: "not-found" } };
        }
        throw error;
      }
      return {
        ...(entries.length === 0
          ? {}
          : {
              changes: entries.map((entry) => ({
                action: "delete" as const,
                entry,
              })),
            }),
        result: { kind: "removed" },
      };
    });
  }

  private mutation<T>(
    work: (store: WorkspaceStore) => Promise<Mutation<T>>
  ): Promise<T> {
    return this.serialized(async () => {
      const { changes, result } = await this.transaction(work);
      if (changes) {
        this.publish(changes);
      }
      return result;
    });
  }

  private transaction<T>(
    work: (store: WorkspaceStore) => Promise<T>
  ): Promise<T> {
    const { store } = this;
    return store.transaction === undefined
      ? work(store)
      : store.transaction(work);
  }

  private serialized<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task);
    this.queue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }
}

function hasEntries(change: WorkspaceCatalogChange): boolean {
  return (
    change.deleted.length + change.updated.length + change.inserted.length > 0
  );
}

function nextRegistration(
  workspace: WorkspaceRegistration,
  input: CatalogChangeInput,
  touched: boolean,
  clock: Clock
): WorkspaceRegistration {
  const changed = touched || input.lastReconciledAt !== undefined;
  return {
    ...workspace,
    ...(changed ? { revision: nextRevision(workspace.revision) } : {}),
    ...(touched
      ? {
          updatedAt: nextWorkspaceObservation(
            workspace.updatedAt,
            input.updatedAt ?? clock()
          ),
        }
      : {}),
    ...(input.lastReconciledAt === undefined
      ? {}
      : {
          lastReconciledAt: nextWorkspaceObservation(
            workspace.lastReconciledAt,
            input.lastReconciledAt
          ),
        }),
  };
}

async function commitChange(
  store: WorkspaceStore,
  workspace: WorkspaceRegistration,
  saved: WorkspaceRegistration,
  expectedRevision: Revision,
  effect: WorkspaceCatalogChange,
  events: readonly WorkspaceEvent[]
): Promise<CommitChangeResult | undefined> {
  try {
    await store.commit({
      deleteEntries: effect.deleted.map((entry) => entry.id),
      ...(events.length === 0 ? {} : { events }),
      expectedRevision,
      putEntries: [...effect.updated, ...effect.inserted],
      workspace: saved,
    });
    return undefined;
  } catch (error) {
    if (error instanceof WorkspaceConflictError) {
      const stillPresent = await store.getWorkspace(workspace.id);
      return stillPresent === null
        ? { kind: "workspace-not-found" }
        : { kind: "conflict", reason: error.message, stale: true };
    }
    throw error;
  }
}

function publishedChangesOf(
  effect: WorkspaceCatalogChange
): readonly WorkspaceChange[] {
  return [
    ...effect.deleted.map((entry) => ({ action: "delete" as const, entry })),
    ...effect.updated.map((entry) => ({ action: "change" as const, entry })),
    ...effect.inserted.map((entry) => ({ action: "add" as const, entry })),
  ];
}

async function computeEffect(
  store: WorkspaceStore,
  workspaceId: WorkspaceId,
  change: WorkspaceCatalogChange
): Promise<WorkspaceCatalogChange | string> {
  if (!hasEntries(change)) {
    return EMPTY_CHANGE;
  }

  const incremental = await tryIncrementalEffect(store, workspaceId, change);
  if (incremental !== undefined) {
    return incremental;
  }

  const current = await store.listEntries(workspaceId);
  const next = nextCatalog(workspaceId, current, change);
  if (typeof next === "string") {
    return next;
  }
  try {
    storageTree(next.values());
  } catch (error) {
    return String(error);
  }
  return effectOf(current, next, change);
}

function tryIncrementalEffect(
  store: WorkspaceStore,
  workspaceId: WorkspaceId,
  change: WorkspaceCatalogChange
): Promise<WorkspaceCatalogChange | string | undefined> {
  if (change.inserted.length > 0) {
    return Promise.resolve(undefined);
  }
  if (change.deleted.length === 0 && change.updated.length === 1) {
    const [candidate] = change.updated;
    return candidate === undefined
      ? Promise.resolve(EMPTY_CHANGE)
      : trySingleUpdate(store, workspaceId, candidate);
  }
  if (change.deleted.length === 1 && change.updated.length === 0) {
    const [target] = change.deleted;
    return target === undefined
      ? Promise.resolve(EMPTY_CHANGE)
      : trySingleDelete(store, workspaceId, target);
  }
  return Promise.resolve(undefined);
}

async function trySingleUpdate(
  store: WorkspaceStore,
  workspaceId: WorkspaceId,
  candidate: WorkspaceEntry
): Promise<WorkspaceCatalogChange | string | undefined> {
  if (candidate.workspaceId !== workspaceId) {
    return `Entry ${candidate.id} is not in Workspace ${workspaceId}`;
  }
  const existing = await store.getEntry(workspaceId, candidate.id);
  if (existing === null) {
    return `Entry ${candidate.id} is not in Workspace ${workspaceId}`;
  }
  if (existing.path !== candidate.path || existing.type !== candidate.type) {
    return undefined;
  }
  const validated = workspaceEntrySchema.safeParse(candidate);
  if (!validated.success) {
    return validated.error.message;
  }
  return sameEntry(existing, candidate)
    ? EMPTY_CHANGE
    : { deleted: [], inserted: [], updated: [candidate] };
}

async function trySingleDelete(
  store: WorkspaceStore,
  workspaceId: WorkspaceId,
  target: WorkspaceEntry
): Promise<WorkspaceCatalogChange | string | undefined> {
  const existing = await store.getEntry(workspaceId, target.id);
  if (existing === null) {
    return `Entry ${target.id} is not in Workspace ${workspaceId}`;
  }
  return existing.type === "directory"
    ? undefined
    : { deleted: [existing], inserted: [], updated: [] };
}

function effectOf(
  current: readonly WorkspaceEntry[],
  next: ReadonlyMap<WorkspaceEntryId, WorkspaceEntry>,
  change: WorkspaceCatalogChange
): WorkspaceCatalogChange {
  const stored = new Map(current.map((entry) => [entry.id, entry]));
  const deleted = new Map<WorkspaceEntryId, WorkspaceEntry>();
  for (const { id } of change.deleted) {
    const entry = stored.get(id);
    if (entry !== undefined && !next.has(id)) {
      deleted.set(id, entry);
    }
  }
  const updated = new Map<WorkspaceEntryId, WorkspaceEntry>();
  const inserted = new Map<WorkspaceEntryId, WorkspaceEntry>();
  for (const { id } of [...change.updated, ...change.inserted]) {
    const entry = next.get(id);
    const before = stored.get(id);
    if (entry === undefined || updated.has(id) || inserted.has(id)) {
      continue;
    }
    if (before === undefined) {
      inserted.set(id, entry);
    } else if (!sameEntry(before, entry)) {
      updated.set(id, entry);
    }
  }
  return {
    deleted: [...deleted.values()],
    inserted: [...inserted.values()],
    updated: [...updated.values()],
  };
}

function sameEntry(a: WorkspaceEntry, b: WorkspaceEntry): boolean {
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) {
    return false;
  }
  return keys.every((key) => {
    const left: unknown = Reflect.get(a, key);
    const right: unknown = Reflect.get(b, key);
    return Object.hasOwn(b, key) && Object.is(left, right);
  });
}

function utf8ByteLength(value: string): number {
  return UTF8_ENCODER.encode(value).byteLength;
}

function entriesChangedEvents(
  nextId: () => string,
  workspaceId: WorkspaceId,
  at: Timestamp,
  change: WorkspaceCatalogChange,
  maxEntriesPerEvent: number,
  maxEventBytes: number
): readonly WorkspaceEvent[] {
  const items: {
    readonly id: WorkspaceEntryId;
    readonly kind: "added" | "changed" | "removed";
  }[] = [
    ...change.inserted.map((entry) => ({
      id: entry.id,
      kind: "added" as const,
    })),
    ...change.updated.map((entry) => ({
      id: entry.id,
      kind: "changed" as const,
    })),
    ...change.deleted.map((entry) => ({
      id: entry.id,
      kind: "removed" as const,
    })),
  ];
  if (items.length === 0) {
    return [];
  }
  const iso = toIsoString(at);
  const events: WorkspaceEvent[] = [];

  const startChunk = () => {
    const added: WorkspaceEntryId[] = [];
    const changed: WorkspaceEntryId[] = [];
    const removed: WorkspaceEntryId[] = [];
    const event: WorkspaceEvent = {
      added,
      at: iso,
      changed,
      id: nextId(),
      removed,
      type: "workspace.entries.changed",
      workspaceId,
    };
    return {
      added,
      bytes: utf8ByteLength(JSON.stringify(event)),
      changed,
      count: 0,
      event,
      removed,
    };
  };

  let chunk = startChunk();
  for (const item of items) {
    const itemBytes = utf8ByteLength(JSON.stringify(item.id));
    const bucketFor = (current: typeof chunk): WorkspaceEntryId[] => {
      if (item.kind === "added") {
        return current.added;
      }
      return item.kind === "changed" ? current.changed : current.removed;
    };

    let bucket = bucketFor(chunk);
    let additionBytes = bucket.length === 0 ? itemBytes : itemBytes + 1;
    if (
      chunk.count > 0 &&
      (chunk.count >= maxEntriesPerEvent ||
        chunk.bytes + additionBytes > maxEventBytes)
    ) {
      events.push(chunk.event);
      chunk = startChunk();
      bucket = bucketFor(chunk);
      additionBytes = itemBytes;
    }
    if (chunk.bytes + additionBytes > maxEventBytes) {
      throw new InvalidWorkspaceInputError(
        `Single workspace.entries.changed entry exceeds maxEventBytes (${maxEventBytes})`
      );
    }
    bucket.push(item.id);
    chunk.bytes += additionBytes;
    chunk.count += 1;
  }
  if (chunk.count > 0) {
    events.push(chunk.event);
  }
  return events;
}

interface Mutation<T> {
  readonly changes?: readonly WorkspaceChange[];
  readonly result: T;
}

async function claimant(
  store: WorkspaceStore,
  workspace: WorkspaceRegistration
): Promise<WorkspaceRegistration | null> {
  const byPath = await store.getWorkspace({ path: workspace.source.path });
  if (byPath || workspace.source.sourceId === null) {
    return byPath;
  }
  return store.getWorkspace({ sourceId: workspace.source.sourceId });
}

function nextCatalog(
  workspaceId: WorkspaceId,
  current: readonly WorkspaceEntry[],
  change: WorkspaceCatalogChange
): Map<WorkspaceEntryId, WorkspaceEntry> | string {
  const next = new Map(current.map((entry) => [entry.id, entry]));
  for (const entry of change.deleted) {
    if (!next.delete(entry.id)) {
      return `Entry ${entry.id} is not in Workspace ${workspaceId}`;
    }
  }
  for (const entry of change.updated) {
    if (entry.workspaceId !== workspaceId || !next.has(entry.id)) {
      return `Entry ${entry.id} is not in Workspace ${workspaceId}`;
    }
    next.set(entry.id, entry);
  }
  for (const entry of change.inserted) {
    if (entry.workspaceId !== workspaceId || next.has(entry.id)) {
      return `Entry ${entry.id} cannot join Workspace ${workspaceId}`;
    }
    next.set(entry.id, entry);
  }
  return next;
}
