import type { CreateTaskInput, TaskUpdateEntry } from "./operations";
import { ordered, type TaskRelations } from "./queries";
import type { Task, TaskDependency, TaskId, TaskSnapshot } from "./schema";
import { DEFAULT_TASK_SCOPE, depthOfPath, edgeKey, taskId } from "./schema";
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

async function loadScopedSnapshots(
  store: TaskStore,
  scopes: ReadonlySet<string>
): Promise<TaskSnapshot> {
  const byId = new Map<TaskId, Task>();
  const edgeByKey = new Map<string, TaskDependency>();
  for (const scope of scopes) {
    const [tasks, dependencies] = await Promise.all([
      store.list({ scope }),
      store.listDependencies(scope),
    ]);
    for (const task of tasks) {
      byId.set(task.id, normalizeTask(task));
    }
    for (const edge of dependencies) {
      edgeByKey.set(edgeKey(edge), edge);
    }
  }
  return {
    dependencies: [...edgeByKey.values()],
    tasks: [...byId.values()],
  };
}

export async function loadSubtree(
  store: TaskStore,
  root: Task
): Promise<readonly Task[]> {
  const rows = (
    await store.list({ pathPrefix: root.path, scope: root.scope })
  ).map(normalizeTask);
  if (!rows.some((row) => row.id === root.id)) {
    return [root, ...rows];
  }
  return rows;
}

export async function loadReadySnapshot(
  store: TaskStore,
  parentGate: boolean
): Promise<TaskSnapshot> {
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
  const allEdges = await store.dependenciesOf(seedIds);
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
  if (plan.needsAddDep) {
    const targeted = await fetchTasksByIds(store, [...plan.targetedIds]);
    const scopes = new Set(targeted.map((task) => normalizeTask(task).scope));
    return scopes.size === 0
      ? { dependencies: [], tasks: [] }
      : loadScopedSnapshots(store, scopes);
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
  const edges = await store.dependenciesOf([id]);
  const dependentIds = edges
    .filter((edge) => edge.dependsOnId === id)
    .map((edge) => edge.taskId);
  const dependsOnIds = edges
    .filter((edge) => edge.taskId === id)
    .map((edge) => edge.dependsOnId);
  const uniqueIds = [...new Set([...dependentIds, ...dependsOnIds])];
  const fetched = (await fetchTasksByIds(store, uniqueIds)).map(normalizeTask);
  const pick = (ids: readonly TaskId[]): readonly Task[] => {
    const wanted = new Set(ids);
    return ordered(fetched.filter((task) => wanted.has(task.id)));
  };
  return {
    dependents: pick(dependentIds),
    dependsOn: pick(dependsOnIds),
  };
}

export function normalizeTask(task: Task): Task {
  const tagsPresent = Array.isArray(task.tags);
  const depthPresent = typeof task.depth === "number";
  const scopePresent = typeof task.scope === "string" && task.scope.length > 0;
  if (tagsPresent && depthPresent && scopePresent) {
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
    ...(scopePresent ? {} : { scope: DEFAULT_TASK_SCOPE }),
    ...(tagsPresent ? {} : { tags: [] }),
  };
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

function addTargetedIds(
  targetedIds: Set<TaskId>,
  ids: readonly string[] | undefined
): boolean {
  if (ids === undefined || ids.length === 0) {
    return false;
  }
  for (const id of ids) {
    targetedIds.add(taskId(id));
  }
  return true;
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
    if (addTargetedIds(targetedIds, entry.dependsOn?.add)) {
      needsAddDep = true;
    }
    if (entry.requireReady === true) {
      readyCheckIds.add(id);
    }
    if (addTargetedIds(targetedIds, entry.dependsOn?.remove)) {
      removeDepTaskIds.add(id);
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

async function loadMoveContext(
  store: TaskStore,
  byId: Map<TaskId, Task>,
  moveTargets: readonly MoveTarget[]
): Promise<void> {
  if (moveTargets.length === 0) {
    return;
  }
  const siblingParents = new Map<
    string,
    { readonly parentId: TaskId | null; readonly scope: string }
  >();
  const movedSubtreePaths = new Map<
    string,
    { readonly path: string; readonly scope: string }
  >();
  for (const move of moveTargets) {
    const current = byId.get(move.id);
    if (current === undefined) {
      continue;
    }
    if (moveTargets.length === 1 && current.parentId === move.parentId) {
      continue;
    }
    siblingParents.set(JSON.stringify([current.scope, move.parentId]), {
      parentId: move.parentId,
      scope: current.scope,
    });
    movedSubtreePaths.set(JSON.stringify([current.scope, current.path]), {
      path: current.path,
      scope: current.scope,
    });
  }
  for (const { parentId, scope } of siblingParents.values()) {
    for (const sibling of await store.list({ parentId, scope })) {
      byId.set(sibling.id, normalizeTask(sibling));
    }
  }
  for (const { path, scope } of movedSubtreePaths.values()) {
    for (const descendant of await store.list({ pathPrefix: path, scope })) {
      byId.set(descendant.id, normalizeTask(descendant));
    }
  }
}

async function loadRemovedDependencyEdges(
  store: TaskStore,
  edgeByKey: Map<string, TaskDependency>,
  removeDepTaskIds: ReadonlySet<TaskId>
): Promise<void> {
  if (removeDepTaskIds.size === 0) {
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
  return await store.list({ ids: unique });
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
