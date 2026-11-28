import type { Page } from "@foundry/core/pagination";
import { pageLimit, sliceRanked } from "@foundry/lib/pagination";
import type { TaskAvailability } from "./availability";
import { availabilityIn, isSettled, readyTaskIds } from "./availability";
import {
  type AppliedCommit,
  applyCreateBatch,
  removeTask as applyRemoveTask,
  applyUpdateBatch,
  buildCommitWrite,
  createTaskGraph,
  type TransitionContext,
} from "./change";
import { TaskError } from "./errors";
import {
  latestInstant,
  loadAvailabilitySnapshot,
  loadReadySnapshot,
  loadRelationsFor,
  loadSnapshot,
  loadSnapshotForCreate,
  loadSnapshotForRemove,
  loadSnapshotForUpdate,
  loadSubtree,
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
  hasTags,
  ordered,
  relationsOf,
  requireDepth,
  requireTask,
} from "./queries";
import type { Task, TaskId, TaskSnapshot, TaskStatus } from "./schema";
import { taskId } from "./schema";
import type { TaskStore } from "./store/index";
import { MemoryTaskStore } from "./store/memory";

export interface TasksOptions {
  readonly clock?: () => Date;
  readonly id?: () => string;
  readonly inUse?: (id: TaskId) => Promise<boolean>;
  readonly parentGate?: boolean;
  readonly store?: TaskStore;
}

export class Tasks {
  readonly #store: TaskStore;
  readonly #inUse: ((id: TaskId) => Promise<boolean>) | undefined;
  readonly #parentGate: boolean;
  readonly #clock: () => Date;
  readonly #id: () => string;
  #lastInstant = 0;
  #tail: Promise<unknown> = Promise.resolve();

  constructor(options: TasksOptions = {}) {
    this.#store = options.store ?? new MemoryTaskStore();
    this.#inUse = options.inUse;
    this.#parentGate = options.parentGate ?? false;
    this.#clock = options.clock ?? (() => new Date());
    this.#id = options.id ?? (() => crypto.randomUUID());
  }

  async get(id: string, options: DepthOptions = {}): Promise<TaskNode | null> {
    const depth = requireDepth(options.depth);
    if (depth === 0) {
      const task = await this.#store.get(taskId(id));
      return task === null ? null : normalizeTask(task);
    }
    if (this.#store.list !== undefined) {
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
    const { tasks } = await loadSnapshot(this.#store);
    const task = tasks.find((item) => item.id === id);
    return task === undefined ? null : expand(task, depth, childrenOf(tasks));
  }

  async list(query: TaskQuery = {}): Promise<Page<TaskNode, number>> {
    const depth = requireDepth(query.depth);
    if (depth === 0 && this.#store.list !== undefined) {
      const listed = (
        await this.#store.list({
          ...(query.parentId === undefined ? {} : { parentId: query.parentId }),
          ...(query.status === undefined ? {} : { status: query.status }),
        })
      ).map(normalizeTask);
      const matching = ordered(listed).filter((task) =>
        hasTags(task, query.tags)
      );
      return sliceRanked(matching, pageLimit(query.limit), query.cursor ?? 0);
    }
    const { tasks } = await loadSnapshot(this.#store);
    const matching = ordered(tasks).filter(
      (task) =>
        (query.status === undefined || task.status === query.status) &&
        (query.parentId === undefined || task.parentId === query.parentId) &&
        hasTags(task, query.tags)
    );
    const page = sliceRanked(
      matching,
      pageLimit(query.limit),
      query.cursor ?? 0
    );
    if (depth === 0) {
      return page;
    }
    return { ...page, items: expandAll(page.items, depth, childrenOf(tasks)) };
  }

  async ready(query: ReadyQuery = {}): Promise<Page<Task, number>> {
    const snapshot = await this.#transaction((store) =>
      loadReadySnapshot(store, this.#parentGate)
    );
    const readyIds = readyTaskIds(snapshot, { parentGate: this.#parentGate });
    const ready = ordered(snapshot.tasks).filter(
      (task) => readyIds.has(task.id) && hasTags(task, query.tags)
    );
    return sliceRanked(ready, pageLimit(query.limit), query.cursor ?? 0);
  }

  async availability(id: string): Promise<TaskAvailability | null> {
    return await this.#transaction(async (store) => {
      const targetId = taskId(id);
      if (store.dependenciesOf === undefined) {
        return availabilityIn(await loadSnapshot(store), targetId, {
          parentGate: this.#parentGate,
        });
      }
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
    if (depth === 0 && this.#store.children !== undefined) {
      return this.#transaction(async (store) => {
        const parent = await store.get(taskId(id));
        if (parent === null) {
          throw new TaskError("not_found", `Task ${id} not found`);
        }
        const rows =
          store.children === undefined
            ? (await loadSnapshot(store)).tasks.filter(
                (item) => item.parentId === parent.id
              )
            : await store.children(parent.id);
        return ordered(rows.map(normalizeTask));
      });
    }
    if (depth > 0 && this.#store.list !== undefined) {
      return this.#transaction(async (store) => {
        const parent = await store.get(taskId(id));
        if (parent === null) {
          throw new TaskError("not_found", `Task ${id} not found`);
        }
        const normalized = normalizeTask(parent);
        const subtree = await loadSubtree(store, normalized);
        const index = childrenOf(subtree);
        return expandAll(index.get(normalized.id) ?? [], depth, index);
      });
    }
    const { tasks } = await loadSnapshot(this.#store);
    const parent = requireTask(tasks, id);
    const index = childrenOf(tasks);
    return expandAll(index.get(parent.id) ?? [], depth, index);
  }

  async getWithRelations(
    id: string,
    options: DepthOptions = {}
  ): Promise<(TaskNode & TaskRelations) | null> {
    const depth = requireDepth(options.depth);
    if (
      this.#store.dependenciesOf !== undefined &&
      (depth === 0 || this.#store.list !== undefined)
    ) {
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
    const snapshot = await loadSnapshot(this.#store);
    const task = snapshot.tasks.find((item) => item.id === id);
    if (task === undefined) {
      return null;
    }
    const node =
      depth === 0
        ? normalizeTask(task)
        : expand(task, depth, childrenOf(snapshot.tasks));
    return { ...node, ...relationsOf(snapshot, task.id) };
  }

  async dependencies(id: string): Promise<TaskRelations> {
    if (this.#store.dependenciesOf !== undefined) {
      return this.#transaction(async (store) => {
        const task = await store.get(taskId(id));
        if (task === null) {
          throw new TaskError("not_found", `Task ${id} not found`);
        }
        return loadRelationsFor(store, task.id);
      });
    }
    const snapshot = await loadSnapshot(this.#store);
    const task = requireTask(snapshot.tasks, id);
    return relationsOf(snapshot, task.id);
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
      return this.#updateBatch(idOrUpdates);
    }
    const [updated] = await this.#updateBatch([
      { ...(patch ?? {}), id: idOrUpdates as string },
    ]);
    if (updated === undefined) {
      throw new TaskError("not_found", `Task ${String(idOrUpdates)} not found`);
    }
    return updated;
  }

  move(id: string, parentId: string | null, token?: TaskToken): Promise<Task> {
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

  remove(id: string, token?: TaskToken): Promise<Task> {
    return this.#serialized(async () => {
      const targetId = taskId(id);
      if (this.#inUse !== undefined) {
        const snapshot = await loadSnapshotForRemove(this.#store, targetId);
        const { value: checked } = applyRemoveTask(
          createTaskGraph(snapshot),
          targetId,
          token?.expectedUpdatedAt
        );
        if (await this.#inUse(checked.id)) {
          throw new TaskError(
            "task_in_use",
            `Task ${checked.id} is still in use`
          );
        }
      }
      return this.#commitInTransaction(
        (store) => loadSnapshotForRemove(store, targetId),
        (snapshot, ctx) => {
          const removed = applyRemoveTask(
            createTaskGraph(snapshot),
            targetId,
            token?.expectedUpdatedAt
          );
          return {
            value: removed.value,
            write: buildCommitWrite(removed.graph, ctx),
          };
        }
      );
    });
  }

  #createBatch(inputs: readonly CreateTaskInput[]): Promise<readonly Task[]> {
    return this.#commit(
      (store) => loadSnapshotForCreate(store, inputs),
      (snapshot, ctx) => applyCreateBatch(snapshot, inputs, ctx)
    );
  }

  #updateBatch(updates: readonly TaskUpdateEntry[]): Promise<readonly Task[]> {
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
      this.#lastInstant = Math.max(this.#lastInstant, latestInstant(snapshot));
      const applied = run(snapshot, this.#transitionContext());
      await store.commit(applied.write);
      return applied.value;
    });
  }

  #transitionContext(): TransitionContext {
    return {
      availability: { parentGate: this.#parentGate },
      id: this.#id,
      now: () => this.#now(),
    };
  }

  #now(): string {
    const instant = Math.max(this.#clock().getTime(), this.#lastInstant + 1);
    this.#lastInstant = instant;
    return new Date(instant).toISOString();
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

function expectation(token: TaskToken | undefined): TaskToken {
  return token?.expectedUpdatedAt === undefined
    ? {}
    : { expectedUpdatedAt: token.expectedUpdatedAt };
}
