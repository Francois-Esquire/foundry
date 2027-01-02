import type { Page } from "@foundry/core/pagination";
import {
  EVENTS,
  type EventSource,
  eventChannel,
} from "@foundry/events/binding";
import { pageLimit, sliceRanked } from "@foundry/lib/pagination";
import { type Clock, systemClock } from "@foundry/lib/time";
import type { TaskAvailability } from "./availability";
import { availabilityIn, isSettled, readyTaskIds } from "./availability";
import {
  type AppliedCommit,
  applyCreateBatch,
  removeTask as applyRemoveTask,
  applyUpdateBatch,
  assertRemovable,
  buildCommitWrite,
  createTaskGraph,
  type TransitionContext,
} from "./change";
import { type TaskFilter, taskFilter } from "./changes";
import { TaskConflictError, TaskError, TaskNotFoundError } from "./errors";
import {
  loadAvailabilitySnapshot,
  loadReadySnapshot,
  loadRelationsFor,
  loadSnapshotForCreate,
  loadSnapshotForRemove,
  loadSnapshotForUpdate,
  loadSubtree,
  loadTaskPage,
  normalizeTask,
} from "./load";
import type {
  CreateTaskInput,
  StartOptions,
  TaskToken,
  TaskUpdateEntry,
  TaskUpdatePatch,
} from "./operations";
import type {
  DepthOptions,
  ReadyQuery,
  TaskNode,
  TaskQuery,
  TaskRelations,
} from "./queries";
import {
  childrenOf,
  expand,
  expandAll,
  hasMetadata,
  hasTags,
  ordered,
  requireDepth,
} from "./queries";
import type { Task, TaskId, TaskSnapshot, TaskStatus } from "./schema";
import { DEFAULT_TASK_SCOPE, taskId } from "./schema";
import type { TaskStore } from "./store/index";
import { MemoryTaskStore } from "./store/memory";
import {
  type ParsedUpdateEntry,
  parseCreateBatch,
  parseDeleteArgs,
  parseSingleUpdate,
  parseUpdateBatch,
} from "./validate";

export interface TasksOptions {
  readonly clock?: Clock;
  readonly id?: () => string;
  readonly inUse?: (id: TaskId) => Promise<boolean>;
  readonly parentGate?: boolean;
  readonly store?: TaskStore;
}

export class Tasks {
  readonly #store: TaskStore;
  readonly #inUse: ((id: TaskId) => Promise<boolean>) | undefined;
  readonly #parentGate: boolean;
  readonly #clock: Clock;
  readonly #id: () => string;
  #tail: Promise<unknown> = Promise.resolve();

  get [EVENTS](): EventSource<
    import("./schema").TaskEvent,
    TaskFilter
  >[typeof EVENTS] {
    return { channel: eventChannel(this.#store), filter: taskFilter };
  }
  constructor(options: TasksOptions = {}) {
    this.#store = options.store ?? new MemoryTaskStore();
    this.#inUse = options.inUse;
    this.#parentGate = options.parentGate ?? false;
    this.#clock = options.clock ?? systemClock;
    this.#id = options.id ?? (() => crypto.randomUUID());
  }

  async get(id: string, options: DepthOptions = {}): Promise<TaskNode | null> {
    const depth = requireDepth(options.depth);
    if (depth === 0) {
      const task = await this.#store.get(taskId(id));
      return task === null ? null : normalizeTask(task);
    }
    return this.#transaction(async (store) => {
      const task = await store.get(taskId(id));
      if (task === null) {
        return null;
      }
      const normalized = normalizeTask(task);
      const subtree = await loadSubtree(store, normalized);
      return expand(normalized, depth, childrenOf(subtree));
    });
  }

  list(query: TaskQuery = {}): Promise<Page<TaskNode, number>> {
    return loadTaskPage(query, (filter) => this.#store.list(filter));
  }

  async ready(query: ReadyQuery = {}): Promise<Page<Task, number>> {
    const snapshot = await this.#transaction((store) =>
      loadReadySnapshot(store, this.#parentGate, query.metadata)
    );
    const readyIds = readyTaskIds(snapshot, { parentGate: this.#parentGate });
    const ready = ordered(snapshot.tasks).filter(
      (task) =>
        readyIds.has(task.id) &&
        hasTags(task, query.tags) &&
        hasMetadata(task, query.metadata)
    );
    return sliceRanked(ready, pageLimit(query.limit), query.cursor ?? 0);
  }

  async availability(id: string): Promise<TaskAvailability | null> {
    return await this.#transaction(async (store) => {
      const targetId = taskId(id);
      const task = await store.get(targetId);
      if (task === null) {
        return null;
      }
      const normalized = normalizeTask(task);
      if (isSettled(normalized.status)) {
        return { kind: "settled", status: normalized.status };
      }
      if (normalized.status === "active") {
        return { kind: "active" };
      }
      const snapshot = await loadAvailabilitySnapshot(
        store,
        [normalized],
        this.#parentGate
      );
      return availabilityIn(snapshot, targetId, {
        parentGate: this.#parentGate,
      });
    });
  }

  async children(
    id: string,
    options: DepthOptions = {}
  ): Promise<readonly TaskNode[]> {
    const depth = requireDepth(options.depth);
    if (depth === 0) {
      return this.#transaction(async (store) => {
        const parent = await store.get(taskId(id));
        if (parent === null) {
          throw new TaskNotFoundError(id);
        }
        const rows = await store.children(parent.id);
        return ordered(rows.map(normalizeTask));
      });
    }
    return this.#transaction(async (store) => {
      const parent = await store.get(taskId(id));
      if (parent === null) {
        throw new TaskNotFoundError(id);
      }
      const normalized = normalizeTask(parent);
      const subtree = await loadSubtree(store, normalized);
      const index = childrenOf(subtree);
      return expandAll(index.get(normalized.id) ?? [], depth, index);
    });
  }

  async getWithRelations(
    id: string,
    options: DepthOptions = {}
  ): Promise<(TaskNode & TaskRelations) | null> {
    const depth = requireDepth(options.depth);
    return this.#transaction(async (store) => {
      const task = await store.get(taskId(id));
      if (task === null) {
        return null;
      }
      const normalized = normalizeTask(task);
      const relations = await loadRelationsFor(store, normalized.id);
      if (depth === 0) {
        return { ...normalized, ...relations };
      }
      const subtree = await loadSubtree(store, normalized);
      const node = expand(normalized, depth, childrenOf(subtree));
      return { ...node, ...relations };
    });
  }

  dependencies(id: string): Promise<TaskRelations> {
    return this.#transaction(async (store) => {
      const task = await store.get(taskId(id));
      if (task === null) {
        throw new TaskNotFoundError(id);
      }
      return loadRelationsFor(store, task.id);
    });
  }

  create(input: CreateTaskInput): Promise<Task>;
  create(inputs: readonly CreateTaskInput[]): Promise<readonly Task[]>;
  async create(
    inputOrInputs: CreateTaskInput | readonly CreateTaskInput[]
  ): Promise<Task | readonly Task[]> {
    if (Array.isArray(inputOrInputs)) {
      return this.#createBatch(inputOrInputs);
    }
    const [created] = await this.#createBatch([
      inputOrInputs as CreateTaskInput,
    ]);
    if (created === undefined) {
      throw new TaskError("invalid_operation", "create produced no task");
    }
    return created;
  }

  update(id: string, patch: TaskUpdatePatch): Promise<Task>;
  update(updates: readonly TaskUpdateEntry[]): Promise<readonly Task[]>;
  async update(
    idOrUpdates: string | readonly TaskUpdateEntry[],
    patch?: TaskUpdatePatch
  ): Promise<Task | readonly Task[]> {
    if (Array.isArray(idOrUpdates)) {
      return this.#updateBatch(parseUpdateBatch(idOrUpdates));
    }
    const [updated] = await this.#updateBatch([
      parseSingleUpdate(idOrUpdates, patch),
    ]);
    if (updated === undefined) {
      throw new TaskNotFoundError(String(idOrUpdates));
    }
    return updated;
  }

  move(id: string, parentId: string | null, token?: TaskToken): Promise<Task> {
    if (parentId === undefined) {
      return Promise.reject(
        new TaskError(
          "invalid_operation",
          "parentId must be a non-empty string or null"
        )
      );
    }
    return this.update(id, {
      ...expectation(token),
      parentId,
    });
  }

  async addDependency(id: string, dependsOnId: string): Promise<void> {
    await this.update(id, { dependsOn: { add: [dependsOnId] } });
  }

  async removeDependency(id: string, dependsOnId: string): Promise<void> {
    await this.update(id, { dependsOn: { remove: [dependsOnId] } });
  }

  start(id: string, options?: StartOptions): Promise<Task> {
    return this.update(id, {
      ...expectation(options),
      ...(options?.requireReady === undefined
        ? {}
        : { requireReady: options.requireReady }),
      status: "active",
    });
  }

  complete(id: string, token?: TaskToken): Promise<Task> {
    return this.#setStatus(id, "completed", token);
  }

  cancel(id: string, token?: TaskToken): Promise<Task> {
    return this.#setStatus(id, "cancelled", token);
  }

  reopen(id: string, token?: TaskToken): Promise<Task> {
    return this.#setStatus(id, "open", token);
  }

  async delete(id: string, token?: TaskToken): Promise<void> {
    const { expectedRevision, id: targetId } = parseDeleteArgs(id, token);
    await this.#serialized(async () => {
      if (this.#inUse !== undefined) {
        const snapshot = await loadSnapshotForRemove(this.#store, targetId);
        const { value: checked } = assertRemovable(
          createTaskGraph(snapshot),
          targetId,
          expectedRevision
        );
        if (await this.#inUse(checked.id)) {
          throw new TaskError(
            "task_in_use",
            `Task ${checked.id} is still in use`
          );
        }
      }
      await this.#commitInTransaction(
        (store) => loadSnapshotForRemove(store, targetId),
        (snapshot, ctx) => {
          const removed = applyRemoveTask(
            createTaskGraph(snapshot),
            ctx,
            targetId,
            expectedRevision
          );
          return {
            value: undefined,
            write: buildCommitWrite(removed.graph, ctx),
          };
        }
      );
    });
  }

  async #createBatch(
    inputs: readonly CreateTaskInput[]
  ): Promise<readonly Task[]> {
    const parsed = parseCreateBatch(inputs);
    const explicitIds = new Set<TaskId>();
    for (const input of parsed) {
      if (input.id !== undefined) {
        explicitIds.add(input.id);
      }
    }
    const canRetryPath = this.#store.transaction === undefined;
    return this.#serialized(async () => {
      const excludedIds = new Set<TaskId>(explicitIds);
      for (let attempt = 1; ; attempt += 1) {
        try {
          return await this.#commitInTransaction(
            (store) => loadSnapshotForCreate(store, parsed),
            (snapshot, ctx) =>
              applyCreateBatch(snapshot, parsed, ctx, excludedIds)
          );
        } catch (error) {
          const retry =
            attempt < MAX_CREATE_CONFLICT_RETRIES
              ? classifyCreateRetry(error, explicitIds, canRetryPath)
              : null;
          if (retry === null) {
            throw error;
          }
          if (retry.excludeId !== undefined) {
            excludedIds.add(retry.excludeId);
          }
        }
      }
    });
  }

  #updateBatch(
    updates: readonly ParsedUpdateEntry[]
  ): Promise<readonly Task[]> {
    return this.#commit(
      (store) => loadSnapshotForUpdate(store, updates, this.#parentGate),
      (snapshot, ctx) => applyUpdateBatch(snapshot, updates, ctx)
    );
  }

  #setStatus(id: string, status: TaskStatus, token?: TaskToken): Promise<Task> {
    return this.update(id, {
      ...expectation(token),
      status,
    });
  }

  #commit<T>(
    load: (store: TaskStore) => Promise<TaskSnapshot>,
    run: (snapshot: TaskSnapshot, ctx: TransitionContext) => AppliedCommit<T>
  ): Promise<T> {
    return this.#serialized(() => this.#commitInTransaction(load, run));
  }

  #commitInTransaction<T>(
    load: (store: TaskStore) => Promise<TaskSnapshot>,
    run: (snapshot: TaskSnapshot, ctx: TransitionContext) => AppliedCommit<T>
  ): Promise<T> {
    return this.#transaction(async (store) => {
      const snapshot = await load(store);
      const applied = run(snapshot, this.#transitionContext());
      await store.commit(applied.write);
      return applied.value;
    });
  }

  #transitionContext(): TransitionContext {
    return {
      availability: { parentGate: this.#parentGate },
      id: this.#id,
      now: this.#clock,
      scope: this.#store.scope ?? DEFAULT_TASK_SCOPE,
    };
  }

  #transaction<T>(work: (store: TaskStore) => Promise<T>): Promise<T> {
    const store = this.#store;
    return store.transaction === undefined
      ? work(store)
      : store.transaction(work);
  }

  #serialized<T>(work: () => Promise<T>): Promise<T> {
    const run = this.#tail.then(work, work);
    this.#tail = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }
}

const MAX_CREATE_CONFLICT_RETRIES = 8;

function classifyCreateRetry(
  error: unknown,
  explicitIds: ReadonlySet<TaskId>,
  canRetryPath: boolean
): { readonly excludeId?: TaskId } | null {
  if (!(error instanceof TaskConflictError)) {
    return null;
  }
  if (error.conflict === "path" && canRetryPath) {
    return {};
  }
  if (error.conflict === "id" && error.taskId !== undefined) {
    const collidedId = taskId(error.taskId);
    if (!explicitIds.has(collidedId)) {
      return { excludeId: collidedId };
    }
  }
  return null;
}

function expectation(token: TaskToken | undefined): TaskToken {
  return token?.expectedRevision === undefined
    ? {}
    : { expectedRevision: token.expectedRevision };
}
