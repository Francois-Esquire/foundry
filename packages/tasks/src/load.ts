import type { CreateTaskInput, TaskUpdateEntry } from "./operations";
import { ordered, type TaskRelations } from "./queries";
import type { Task, TaskDependency, TaskId, TaskSnapshot } from "./schema";
import { depthOfPath, edgeKey, taskId } from "./schema";
import type { TaskStore } from "./store/index";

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

export async function loadSnapshot(store: TaskStore): Promise<TaskSnapshot> {
  const snapshot = await store.snapshot();
  return { ...snapshot, tasks: snapshot.tasks.map(normalizeTask) };
}

export async function loadSubtree(
  store: TaskStore,
  root: Task
): Promise<readonly Task[]> {
  if (store.list === undefined) {
    return (await loadSnapshot(store)).tasks;
  }
  const rows = (await store.list({ pathPrefix: root.path })).map(normalizeTask);
  if (!rows.some((row) => row.id === root.id)) {
    return [root, ...rows];
  }
  return rows;
}

export async function loadReadySnapshot(
  store: TaskStore,
  parentGate: boolean
): Promise<TaskSnapshot> {
  if (store.list === undefined || store.dependenciesOf === undefined) {
    return loadSnapshot(store);
  }
  const openTasks = (await store.list({ status: "open" })).map(normalizeTask);
  if (openTasks.length === 0) {
    return { dependencies: [], tasks: [] };
  }
  return loadAvailabilitySnapshot(store, openTasks, parentGate);
}

export async function loadAvailabilitySnapshot(
  store: TaskStore,
  seedTasks: readonly Task[],
  parentGate: boolean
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
  if (parentGate) {
    await loadParentChains(store, byId, seedTasks);
  }
  return {
    dependencies: outgoingEdges,
    tasks: [...byId.values()],
  };
}

export async function loadSnapshotForCreate(
  store: TaskStore,
  inputs: readonly CreateTaskInput[]
): Promise<TaskSnapshot> {
  if (store.list === undefined) {
    return loadSnapshot(store);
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

export async function loadSnapshotForUpdate(
  store: TaskStore,
  updates: readonly TaskUpdateEntry[],
  parentGate: boolean
): Promise<TaskSnapshot> {
  const plan = planUpdateLoad(updates);
  if (requiresFullUpdateSnapshot(plan, store)) {
    return loadSnapshot(store);
  }
  const byId = new Map<TaskId, Task>();
  for (const task of await fetchTasksByIds(store, [...plan.targetedIds])) {
    byId.set(task.id, normalizeTask(task));
  }
  await loadMoveContext(store, byId, plan.moveTargets);
  const edgeByKey = new Map<string, TaskDependency>();
  await loadUpdateReadyContext(store, byId, edgeByKey, plan, parentGate);
  await loadRemovedDependencyEdges(store, edgeByKey, plan.removeDepTaskIds);
  return {
    dependencies: [...edgeByKey.values()],
    tasks: [...byId.values()],
  };
}

export async function loadSnapshotForRemove(
  store: TaskStore,
  id: TaskId
): Promise<TaskSnapshot> {
  if (store.children === undefined || store.dependenciesOf === undefined) {
    return loadSnapshot(store);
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

export async function loadRelationsFor(
  store: TaskStore,
  id: TaskId
): Promise<TaskRelations> {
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

export function normalizeTask(task: Task): Task {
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

export function latestInstant(snapshot: TaskSnapshot): number {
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

async function loadUpdateReadyContext(
  store: TaskStore,
  byId: Map<TaskId, Task>,
  edgeByKey: Map<string, TaskDependency>,
  plan: UpdateLoadPlan,
  parentGate: boolean
): Promise<void> {
  if (plan.readyCheckIds.size === 0) {
    return;
  }
  const readySeeds = [...plan.readyCheckIds]
    .map((id) => byId.get(id))
    .filter((task): task is Task => task !== undefined);
  const { dependencies: readyDeps, tasks: readyTasks } =
    await loadAvailabilitySnapshot(store, readySeeds, parentGate);
  for (const task of readyTasks) {
    byId.set(task.id, task);
  }
  for (const edge of readyDeps) {
    edgeByKey.set(edgeKey(edge), edge);
  }
  if (parentGate && plan.moveTargets.length > 0) {
    const newParents = plan.moveTargets
      .map((move) =>
        move.parentId === null ? undefined : byId.get(move.parentId)
      )
      .filter((task): task is Task => task !== undefined);
    await loadParentChains(store, byId, newParents);
  }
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
    edgeByKey.set(edgeKey(edge), edge);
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
