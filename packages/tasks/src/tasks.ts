import type { Page } from "@foundry/core/pagination";
import { pageLimit, sliceRanked } from "@foundry/lib/pagination";
import type { TaskAvailability } from "./availability";
import { availabilityIn, isSettled, readyTaskIds } from "./availability";
import {
  addDependency as applyAddDependency,
  applyCreateBatch,
  removeDependency as applyRemoveDependency,
  removeTask as applyRemoveTask,
  applyUpdateBatch,
  buildCommitWrite,
  createTaskGraph,
  type TransitionContext,
} from "./change";
import { TaskError } from "./errors";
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
  TagQuery,
  TaskNode,
  TaskQuery,
  TaskRelations,
} from "./queries";
import type {
  Task,
  TaskDependency,
  TaskId,
  TaskSnapshot,
  TaskStatus,
} from "./schema";
import { depthOfPath, taskId } from "./schema";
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
        const subtree = await this.#loadSubtree(store, normalized);
        return expand(normalized, depth, childrenOf(subtree));
      });
    }
    const { tasks } = await this.#snapshot();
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
    const { tasks } = await this.#snapshot();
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
      this.#loadReadySnapshot(store)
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
        return availabilityIn(await this.#snapshot(store), targetId, {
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
      const snapshot = await this.#loadAvailabilitySnapshot(store, [
        normalized,
      ]);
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
            ? (await this.#snapshot(store)).tasks.filter(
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
        const subtree = await this.#loadSubtree(store, normalized);
        const index = childrenOf(subtree);
        return expandAll(index.get(normalized.id) ?? [], depth, index);
      });
    }
    const { tasks } = await this.#snapshot();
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
        const relations = await this.#relationsFor(store, normalized.id);
        if (depth === 0) {
          return { ...normalized, ...relations };
        }
        const subtree = await this.#loadSubtree(store, normalized);
        const node = expand(normalized, depth, childrenOf(subtree));
        return { ...node, ...relations };
      });
    }
    const snapshot = await this.#snapshot();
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
        return this.#relationsFor(store, task.id);
      });
    }
    const snapshot = await this.#snapshot();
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

  addDependency(id: string, dependsOnId: string): Promise<void> {
    return this.#mutation(async (store) => {
      const snapshot = await this.#snapshot(store);
      this.#lastInstant = Math.max(this.#lastInstant, latestInstant(snapshot));
      const { graph } = applyAddDependency(
        createTaskGraph(snapshot),
        taskId(id),
        taskId(dependsOnId)
      );
      await store.commit(buildCommitWrite(graph, this.#transitionContext()));
    });
  }

  removeDependency(id: string, dependsOnId: string): Promise<void> {
    return this.#mutation(async (store) => {
      const targetId = taskId(id);
      const depId = taskId(dependsOnId);
      const snapshot = await this.#loadSnapshotForRemoveDependency(
        store,
        targetId,
        depId
      );
      this.#lastInstant = Math.max(this.#lastInstant, latestInstant(snapshot));
      const { graph } = applyRemoveDependency(
        createTaskGraph(snapshot),
        targetId,
        depId
      );
      await store.commit(buildCommitWrite(graph, this.#transitionContext()));
    });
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
      if (this.#inUse !== undefined) {
        const checked = await this.#checkRemovable(this.#store, id, token);
        if (await this.#inUse(checked.id)) {
          throw new TaskError(
            "task_in_use",
            `Task ${checked.id} is still in use`
          );
        }
      }
      return this.#transaction((store) =>
        this.#commitRemoval(store, id, token)
      );
    });
  }

  #createBatch(inputs: readonly CreateTaskInput[]): Promise<readonly Task[]> {
    return this.#mutation(async (store) => {
      const snapshot = await this.#loadSnapshotForCreate(store, inputs);
      this.#lastInstant = Math.max(this.#lastInstant, latestInstant(snapshot));
      const applied = applyCreateBatch(
        snapshot,
        inputs,
        this.#transitionContext()
      );
      await store.commit(applied.write);
      return applied.value;
    });
  }

  #updateBatch(updates: readonly TaskUpdateEntry[]): Promise<readonly Task[]> {
    return this.#mutation(async (store) => {
      const snapshot = await this.#loadSnapshotForUpdate(store, updates);
      this.#lastInstant = Math.max(this.#lastInstant, latestInstant(snapshot));
      const applied = applyUpdateBatch(
        snapshot,
        updates,
        this.#transitionContext()
      );
      await store.commit(applied.write);
      return applied.value;
    });
  }

  #setStatus(id: string, status: TaskStatus, token?: TaskToken): Promise<Task> {
    return this.update(id, {
      ...expectation(token),
      status,
    });
  }

  #transitionContext(): TransitionContext {
    return {
      availability: { parentGate: this.#parentGate },
      id: this.#id,
      now: () => this.#now(),
    };
  }

  async #checkRemovable(
    store: TaskStore,
    id: string,
    token: TaskToken | undefined
  ): Promise<Task> {
    if (store.children !== undefined) {
      const found = await store.get(taskId(id));
      if (found === null) {
        throw new TaskError("not_found", `Task ${id} not found`);
      }
      const task = normalizeTask(found);
      assertMatchingToken(task, token);
      const childRows = await store.children(task.id);
      if (childRows.length > 0) {
        throw new TaskError(
          "invalid_operation",
          `Task ${task.id} still has ${childRows.length} children; move or remove them first`
        );
      }
      return task;
    }
    return removable(await this.#snapshot(store), id, token);
  }

  async #commitRemoval(
    store: TaskStore,
    id: string,
    token: TaskToken | undefined
  ): Promise<Task> {
    const targetId = taskId(id);
    const snapshot = await this.#loadSnapshotForRemove(store, targetId);
    this.#lastInstant = Math.max(this.#lastInstant, latestInstant(snapshot));
    const removed = applyRemoveTask(
      createTaskGraph(snapshot),
      targetId,
      token?.expectedUpdatedAt
    );
    await store.commit(
      buildCommitWrite(removed.graph, this.#transitionContext())
    );
    return removed.value;
  }

  #now(): string {
    const instant = Math.max(this.#clock().getTime(), this.#lastInstant + 1);
    this.#lastInstant = instant;
    return new Date(instant).toISOString();
  }

  async #snapshot(store: TaskStore = this.#store): Promise<TaskSnapshot> {
    const snapshot = await store.snapshot();
    return { ...snapshot, tasks: snapshot.tasks.map(normalizeTask) };
  }

  async #loadSubtree(store: TaskStore, root: Task): Promise<readonly Task[]> {
    if (store.list === undefined) {
      return (await this.#snapshot(store)).tasks;
    }
    const rows = (await store.list({ pathPrefix: root.path })).map(
      normalizeTask
    );
    if (!rows.some((row) => row.id === root.id)) {
      return [root, ...rows];
    }
    return rows;
  }

  async #loadReadySnapshot(store: TaskStore): Promise<TaskSnapshot> {
    if (store.list === undefined || store.dependenciesOf === undefined) {
      return this.#snapshot(store);
    }
    const openTasks = (await store.list({ status: "open" })).map(normalizeTask);
    if (openTasks.length === 0) {
      return { dependencies: [], tasks: [] };
    }
    return this.#loadAvailabilitySnapshot(store, openTasks);
  }

  async #loadAvailabilitySnapshot(
    store: TaskStore,
    seedTasks: readonly Task[]
  ): Promise<TaskSnapshot> {
    const byId = new Map<TaskId, Task>(
      seedTasks.map((task) => [task.id, normalizeTask(task)])
    );
    const seedIds = [...byId.keys()];
    const allEdges =
      store.dependenciesOf === undefined
        ? []
        : await store.dependenciesOf(seedIds);
    const seedSet = new Set(seedIds);
    const outgoingEdges = allEdges.filter((edge) => seedSet.has(edge.taskId));
    const missingDepIds = outgoingEdges
      .map((edge) => edge.dependsOnId)
      .filter((depId) => !byId.has(depId));
    for (const fetched of await fetchTasksByIds(store, missingDepIds)) {
      byId.set(fetched.id, normalizeTask(fetched));
    }
    if (this.#parentGate) {
      await loadParentChains(store, byId, seedTasks);
    }
    return {
      dependencies: outgoingEdges,
      tasks: [...byId.values()],
    };
  }

  async #loadSnapshotForCreate(
    store: TaskStore,
    inputs: readonly CreateTaskInput[]
  ): Promise<TaskSnapshot> {
    if (store.list === undefined) {
      return this.#snapshot(store);
    }
    const { siblingParents, targetedIds } = collectCreateTargets(inputs);
    const byId = new Map<TaskId, Task>();
    for (const task of await fetchTasksByIds(store, [...targetedIds])) {
      byId.set(task.id, normalizeTask(task));
    }
    for (const parentId of siblingParents) {
      for (const sibling of await store.list({ parentId })) {
        byId.set(sibling.id, normalizeTask(sibling));
      }
    }
    return { dependencies: [], tasks: [...byId.values()] };
  }

  async #loadSnapshotForUpdate(
    store: TaskStore,
    updates: readonly TaskUpdateEntry[]
  ): Promise<TaskSnapshot> {
    const plan = planUpdateLoad(updates);
    if (requiresFullUpdateSnapshot(plan, store)) {
      return this.#snapshot(store);
    }
    const byId = new Map<TaskId, Task>();
    for (const task of await fetchTasksByIds(store, [...plan.targetedIds])) {
      byId.set(task.id, normalizeTask(task));
    }
    await loadMoveContext(store, byId, plan.moveTargets);
    const edgeByKey = new Map<string, TaskDependency>();
    await this.#loadUpdateReadyContext(store, byId, edgeByKey, plan);
    await loadRemovedDependencyEdges(store, edgeByKey, plan.removeDepTaskIds);
    return {
      dependencies: [...edgeByKey.values()],
      tasks: [...byId.values()],
    };
  }

  async #loadUpdateReadyContext(
    store: TaskStore,
    byId: Map<TaskId, Task>,
    edgeByKey: Map<string, TaskDependency>,
    plan: UpdateLoadPlan
  ): Promise<void> {
    if (plan.readyCheckIds.size === 0) {
      return;
    }
    const readySeeds = [...plan.readyCheckIds]
      .map((id) => byId.get(id))
      .filter((task): task is Task => task !== undefined);
    const { dependencies: readyDeps, tasks: readyTasks } =
      await this.#loadAvailabilitySnapshot(store, readySeeds);
    for (const task of readyTasks) {
      byId.set(task.id, task);
    }
    for (const edge of readyDeps) {
      edgeByKey.set(JSON.stringify([edge.taskId, edge.dependsOnId]), edge);
    }
    if (this.#parentGate && plan.moveTargets.length > 0) {
      const newParents = plan.moveTargets
        .map((move) =>
          move.parentId === null ? undefined : byId.get(move.parentId)
        )
        .filter((task): task is Task => task !== undefined);
      await loadParentChains(store, byId, newParents);
    }
  }

  async #loadSnapshotForRemoveDependency(
    store: TaskStore,
    id: TaskId,
    dependsOnId: TaskId
  ): Promise<TaskSnapshot> {
    if (store.dependenciesOf === undefined) {
      return this.#snapshot(store);
    }
    const fetched = (await fetchTasksByIds(store, [id, dependsOnId])).map(
      normalizeTask
    );
    const edges = await store.dependenciesOf([id]);
    return { dependencies: edges, tasks: fetched };
  }

  async #loadSnapshotForRemove(
    store: TaskStore,
    id: TaskId
  ): Promise<TaskSnapshot> {
    if (store.children === undefined || store.dependenciesOf === undefined) {
      return this.#snapshot(store);
    }
    const task = await store.get(id);
    if (task === null) {
      return { dependencies: [], tasks: [] };
    }
    const normalized = normalizeTask(task);
    const childRows = (await store.children(normalized.id)).map(normalizeTask);
    const dependencies = await store.dependenciesOf([normalized.id]);
    return {
      dependencies,
      tasks: [normalized, ...childRows],
    };
  }

  async #relationsFor(store: TaskStore, id: TaskId): Promise<TaskRelations> {
    const edges = (await store.dependenciesOf?.([id])) ?? [];
    const dependentIds = edges
      .filter((edge) => edge.dependsOnId === id)
      .map((edge) => edge.taskId);
    const dependsOnIds = edges
      .filter((edge) => edge.taskId === id)
      .map((edge) => edge.dependsOnId);
    const uniqueIds = [...new Set([...dependentIds, ...dependsOnIds])];
    const fetched = await fetchTasksByIds(store, uniqueIds);
    const byId = new Map<TaskId, Task>(
      fetched.map((task) => [task.id, normalizeTask(task)])
    );
    const pick = (ids: readonly TaskId[]): readonly Task[] =>
      ordered(ids.flatMap((item) => byId.get(item) ?? []));
    return {
      dependents: pick(dependentIds),
      dependsOn: pick(dependsOnIds),
    };
  }

  #mutation<T>(work: (store: TaskStore) => Promise<T>): Promise<T> {
    return this.#serialized(() => this.#transaction(work));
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

type ChildrenIndex = ReadonlyMap<TaskId, readonly Task[]>;

interface MoveTarget {
  readonly id: TaskId;
  readonly parentId: TaskId | null;
}

interface UpdateLoadPlan {
  readonly moveTargets: readonly MoveTarget[];
  readonly needsAddDep: boolean;
  readonly readyCheckIds: ReadonlySet<TaskId>;
  readonly removeDepTaskIds: ReadonlySet<TaskId>;
  readonly targetedIds: ReadonlySet<TaskId>;
}

function collectCreateTargets(inputs: readonly CreateTaskInput[]): {
  readonly siblingParents: ReadonlySet<TaskId | null>;
  readonly targetedIds: ReadonlySet<TaskId>;
} {
  const batchKeys = new Set<string>();
  for (const input of inputs) {
    if (input.key !== undefined) {
      batchKeys.add(input.key);
    }
  }
  const targetedIds = new Set<TaskId>();
  const siblingParents = new Set<TaskId | null>();
  for (const input of inputs) {
    if (input.id !== undefined) {
      targetedIds.add(taskId(input.id));
    }
    if (input.parentId === undefined || input.parentId === null) {
      siblingParents.add(null);
    } else if (!batchKeys.has(input.parentId)) {
      const pid = taskId(input.parentId);
      targetedIds.add(pid);
      siblingParents.add(pid);
    }
    for (const depRef of input.dependsOn ?? []) {
      if (!batchKeys.has(depRef)) {
        targetedIds.add(taskId(depRef));
      }
    }
  }
  return { siblingParents, targetedIds };
}

function planUpdateLoad(updates: readonly TaskUpdateEntry[]): UpdateLoadPlan {
  const targetedIds = new Set<TaskId>();
  const readyCheckIds = new Set<TaskId>();
  const removeDepTaskIds = new Set<TaskId>();
  const moveTargets: MoveTarget[] = [];
  let needsAddDep = false;

  for (const entry of updates) {
    const id = taskId(entry.id);
    targetedIds.add(id);
    if ((entry.dependsOn?.add?.length ?? 0) > 0) {
      needsAddDep = true;
    }
    if (entry.requireReady === true) {
      readyCheckIds.add(id);
    }
    const removals = entry.dependsOn?.remove ?? [];
    if (removals.length > 0) {
      removeDepTaskIds.add(id);
      for (const depId of removals) {
        targetedIds.add(taskId(depId));
      }
    }
    if (entry.parentId !== undefined) {
      const nextParentId =
        entry.parentId === null ? null : taskId(entry.parentId);
      moveTargets.push({ id, parentId: nextParentId });
      if (nextParentId !== null) {
        targetedIds.add(nextParentId);
      }
    }
  }

  return {
    moveTargets,
    needsAddDep,
    readyCheckIds,
    removeDepTaskIds,
    targetedIds,
  };
}

function requiresFullUpdateSnapshot(
  plan: UpdateLoadPlan,
  store: TaskStore
): boolean {
  if (plan.needsAddDep) {
    return true;
  }
  if (
    (plan.removeDepTaskIds.size > 0 || plan.readyCheckIds.size > 0) &&
    store.dependenciesOf === undefined
  ) {
    return true;
  }
  return plan.moveTargets.length > 0 && store.list === undefined;
}

async function loadMoveContext(
  store: TaskStore,
  byId: Map<TaskId, Task>,
  moveTargets: readonly MoveTarget[]
): Promise<void> {
  if (moveTargets.length === 0 || store.list === undefined) {
    return;
  }
  const siblingParents = new Set<TaskId | null>();
  const movedSubtreePaths = new Set<string>();
  for (const move of moveTargets) {
    const current = byId.get(move.id);
    if (current === undefined) {
      continue;
    }
    if (moveTargets.length === 1 && current.parentId === move.parentId) {
      continue;
    }
    siblingParents.add(move.parentId);
    movedSubtreePaths.add(current.path);
  }
  for (const parentId of siblingParents) {
    for (const sibling of await store.list({ parentId })) {
      byId.set(sibling.id, normalizeTask(sibling));
    }
  }
  for (const prefix of movedSubtreePaths) {
    for (const descendant of await store.list({ pathPrefix: prefix })) {
      byId.set(descendant.id, normalizeTask(descendant));
    }
  }
}

async function loadRemovedDependencyEdges(
  store: TaskStore,
  edgeByKey: Map<string, TaskDependency>,
  removeDepTaskIds: ReadonlySet<TaskId>
): Promise<void> {
  if (removeDepTaskIds.size === 0 || store.dependenciesOf === undefined) {
    return;
  }
  for (const edge of await store.dependenciesOf([...removeDepTaskIds])) {
    edgeByKey.set(JSON.stringify([edge.taskId, edge.dependsOnId]), edge);
  }
}

function expectation(token: TaskToken | undefined): TaskToken {
  return token?.expectedUpdatedAt === undefined
    ? {}
    : { expectedUpdatedAt: token.expectedUpdatedAt };
}

function compareCreation(a: Task, b: Task): number {
  if (a.createdAt !== b.createdAt) {
    return a.createdAt < b.createdAt ? -1 : 1;
  }
  if (a.id === b.id) {
    return 0;
  }
  return a.id < b.id ? -1 : 1;
}

function ordered(tasks: readonly Task[]): Task[] {
  return [...tasks].sort(compareCreation);
}

function assertMatchingToken(task: Task, token: TaskToken | undefined): void {
  if (
    token?.expectedUpdatedAt !== undefined &&
    token.expectedUpdatedAt !== task.updatedAt
  ) {
    throw new TaskError(
      "conflict",
      `Task ${task.id} changed at ${task.updatedAt}, expected ${token.expectedUpdatedAt}`
    );
  }
}

async function fetchTasksByIds(
  store: TaskStore,
  ids: readonly TaskId[]
): Promise<readonly Task[]> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) {
    return [];
  }
  if (store.list !== undefined) {
    return await store.list({ ids: unique });
  }
  const fetched = await Promise.all(unique.map((id) => store.get(id)));
  return fetched.filter((task): task is Task => task !== null);
}

async function loadParentChains(
  store: TaskStore,
  byId: Map<TaskId, Task>,
  seeds: readonly Task[]
): Promise<void> {
  const traversed = new Set<TaskId>();
  let frontier: TaskId[] = [];
  for (const task of seeds) {
    traversed.add(task.id);
    if (task.parentId !== null && !traversed.has(task.parentId)) {
      frontier.push(task.parentId);
    }
  }
  while (frontier.length > 0) {
    const batch = [...new Set(frontier)].filter((id) => !traversed.has(id));
    if (batch.length === 0) {
      break;
    }
    const missing: TaskId[] = [];
    const nextFrontier: TaskId[] = [];
    const enqueueParent = (task: Task): void => {
      if (task.parentId !== null && !traversed.has(task.parentId)) {
        nextFrontier.push(task.parentId);
      }
    };
    for (const id of batch) {
      traversed.add(id);
      const cached = byId.get(id);
      if (cached === undefined) {
        missing.push(id);
      } else {
        enqueueParent(cached);
      }
    }
    if (missing.length > 0) {
      for (const parent of await fetchTasksByIds(store, missing)) {
        const normalized = normalizeTask(parent);
        byId.set(normalized.id, normalized);
        enqueueParent(normalized);
      }
    }
    frontier = nextFrontier;
  }
}

function removable(
  snapshot: TaskSnapshot,
  id: string,
  token: TaskToken | undefined
): Task {
  const task = requireTask(snapshot.tasks, id);
  assertMatchingToken(task, token);
  const children = snapshot.tasks.filter((item) => item.parentId === task.id);
  if (children.length > 0) {
    throw new TaskError(
      "invalid_operation",
      `Task ${task.id} still has ${children.length} children; move or remove them first`
    );
  }
  return task;
}

function requireTask(tasks: readonly Task[], id: string): Task {
  const task = tasks.find((item) => item.id === id);
  if (task === undefined) {
    throw new TaskError("not_found", `Task ${id} not found`);
  }
  return task;
}

function normalizeTask(task: Task): Task {
  const tagsPresent = Array.isArray(task.tags);
  const depthPresent = typeof task.depth === "number";
  if (tagsPresent && depthPresent) {
    return task;
  }
  return {
    ...task,
    ...(depthPresent
      ? {}
      : {
          depth:
            typeof task.path === "string" && task.path.length > 0
              ? depthOfPath(task.path)
              : 0,
        }),
    ...(tagsPresent ? {} : { tags: [] }),
  };
}

function hasTags(task: Task, query: TagQuery | undefined): boolean {
  const all = query?.all ?? [];
  const any = query?.any ?? [];
  return (
    all.every((tag) => task.tags.includes(tag)) &&
    (any.length === 0 || any.some((tag) => task.tags.includes(tag)))
  );
}

const MAX_DEPTH = 64;

function requireDepth(depth: number | undefined): number {
  if (depth === undefined) {
    return 0;
  }
  if (!Number.isSafeInteger(depth) || depth < 0 || depth > MAX_DEPTH) {
    throw new RangeError(
      `depth must be a non-negative integer at most ${MAX_DEPTH}`
    );
  }
  return depth;
}

function childrenOf(tasks: readonly Task[]): ChildrenIndex {
  const index = new Map<TaskId, Task[]>();
  for (const task of ordered(tasks)) {
    if (task.parentId === null) {
      continue;
    }
    const siblings = index.get(task.parentId) ?? [];
    siblings.push(task);
    index.set(task.parentId, siblings);
  }
  return index;
}

function expand(
  task: Task,
  depth: number,
  index: ChildrenIndex,
  seen: ReadonlySet<TaskId> = new Set([task.id])
): TaskNode {
  if (depth === 0) {
    return task;
  }
  const children = (index.get(task.id) ?? []).filter(
    (child) => !seen.has(child.id)
  );
  return {
    ...task,
    subtasks: children.map((child) => {
      const branch = new Set(seen);
      branch.add(child.id);
      return expand(child, depth - 1, index, branch);
    }),
  };
}

function expandAll(
  tasks: readonly Task[],
  depth: number,
  index: ChildrenIndex
): readonly TaskNode[] {
  return tasks.map((task) => expand(task, depth, index));
}

function relationsOf(snapshot: TaskSnapshot, id: TaskId): TaskRelations {
  const byId = new Map(snapshot.tasks.map((item) => [item.id, item]));
  const pick = (ids: readonly TaskId[]): readonly Task[] =>
    ordered(ids.flatMap((item) => byId.get(item) ?? []));
  return {
    dependents: pick(
      snapshot.dependencies
        .filter((edge) => edge.dependsOnId === id)
        .map((edge) => edge.taskId)
    ),
    dependsOn: pick(
      snapshot.dependencies
        .filter((edge) => edge.taskId === id)
        .map((edge) => edge.dependsOnId)
    ),
  };
}

function latestInstant(snapshot: TaskSnapshot): number {
  let latest = 0;
  for (const task of snapshot.tasks) {
    for (const value of [task.createdAt, task.updatedAt]) {
      const parsed = Date.parse(value);
      if (Number.isFinite(parsed)) {
        latest = Math.max(latest, parsed);
      }
    }
  }
  return latest;
}
