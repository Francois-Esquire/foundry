import type { Page } from "@foundry/core/pagination";
import { pageLimit, sliceRanked } from "@foundry/lib/pagination";
import type { CreateTaskInput, TaskUpdateEntry } from "./operations";
import {
  childrenOf,
  expandAll,
  hasMetadata,
  hasTags,
  type MetadataQuery,
  ordered,
  requireDepth,
  type TaskNode,
  type TaskQuery,
  type TaskRelations,
} from "./queries";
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

export async function loadTaskPage(
  query: TaskQuery,
  list: (
    filter: Pick<TaskQuery, "metadata" | "parentId" | "status">
  ) => Promise<readonly Task[]>
): Promise<Page<TaskNode, number>> {
  const depth = requireDepth(query.depth);
  const filter =
    depth === 0
      ? {
          ...(query.metadata === undefined ? {} : { metadata: query.metadata }),
          ...(query.parentId === undefined ? {} : { parentId: query.parentId }),
          ...(query.status === undefined ? {} : { status: query.status }),
        }
      : {};
  const tasks = (await list(filter)).map(normalizeTask);
  const matching = ordered(tasks).filter(
    (task) =>
      (query.status === undefined || task.status === query.status) &&
      (query.parentId === undefined || task.parentId === query.parentId) &&
      hasTags(task, query.tags) &&
      hasMetadata(task, query.metadata)
  );
  const page = sliceRanked(matching, pageLimit(query.limit), query.cursor ?? 0);
  return depth === 0
    ? page
    : { ...page, items: expandAll(page.items, depth, childrenOf(tasks)) };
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
  parentGate: boolean,
  metadata?: MetadataQuery
): Promise<TaskSnapshot> {
  const openTasks = (
    await store.list({
      ...(metadata === undefined ? {} : { metadata }),
      status: "open",
    })
  ).map(normalizeTask);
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
    const targeted = (await fetchTasksByIds(store, [...plan.targetedIds])).map(
      normalizeTask
    );
    const scopes = new Set(targeted.map((task) => task.scope));
    if (scopes.size !== 1) {
      const edgeByKey = new Map<string, TaskDependency>();
      await loadRemovedDependencyEdges(store, edgeByKey, plan.removeDepTaskIds);
      return { dependencies: [...edgeByKey.values()], tasks: targeted };
    }
    const [scope] = scopes;
    const tasks = (await store.list({ scope })).map(normalizeTask);
    const dependencies = await store.listDependencies(scope);
    return { dependencies, tasks };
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
  const byId = new Map<TaskId, Task>([[normalized.id, normalized]]);
  for (const child of childRows) {
    byId.set(child.id, child);
  }
  const relatedIds: TaskId[] = [];
  if (normalized.parentId !== null && !byId.has(normalized.parentId)) {
    relatedIds.push(normalized.parentId);
  }
  for (const edge of dependencies) {
    if (edge.dependsOnId === normalized.id && !byId.has(edge.taskId)) {
      relatedIds.push(edge.taskId);
    }
  }
  for (const related of await fetchTasksByIds(store, relatedIds)) {
    byId.set(related.id, normalizeTask(related));
  }
  return {
    dependencies,
    tasks: [...byId.values()],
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

function addIds(target: Set<TaskId>, ids: readonly string[] | undefined) {
  for (const id of ids ?? []) {
    target.add(taskId(id));
  }
  return (ids?.length ?? 0) > 0;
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
    if (addIds(targetedIds, entry.dependsOn?.add)) {
      needsAddDep = true;
    }
    if (entry.requireReady === true) {
      readyCheckIds.add(id);
    }
    if (addIds(targetedIds, entry.dependsOn?.remove)) {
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

function planMoveContext(
  byId: ReadonlyMap<TaskId, Task>,
  moveTargets: readonly MoveTarget[]
): {
  readonly missingOldParents: readonly TaskId[];
  readonly movedSubtreePaths: ReadonlySet<string>;
  readonly scope: string;
  readonly siblingParents: ReadonlySet<TaskId | null>;
} | null {
  let scope: string | undefined;
  const siblingParents = new Set<TaskId | null>();
  const movedSubtreePaths = new Set<string>();
  const missingOldParents = new Set<TaskId>();
  for (const move of moveTargets) {
    const current = byId.get(move.id);
    if (current === undefined) {
      continue;
    }
    if (scope !== undefined && current.scope !== scope) {
      return null;
    }
    scope ??= current.scope;
    if (moveTargets.length === 1 && current.parentId === move.parentId) {
      continue;
    }
    if (current.parentId !== null && !byId.has(current.parentId)) {
      missingOldParents.add(current.parentId);
    }
    siblingParents.add(move.parentId);
    movedSubtreePaths.add(current.path);
  }
  if (scope === undefined) {
    return null;
  }
  return {
    missingOldParents: [...missingOldParents],
    movedSubtreePaths,
    scope,
    siblingParents,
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
  const planned = planMoveContext(byId, moveTargets);
  if (planned === null) {
    return;
  }
  for (const parent of await fetchTasksByIds(
    store,
    planned.missingOldParents
  )) {
    byId.set(parent.id, normalizeTask(parent));
  }
  for (const parentId of planned.siblingParents) {
    for (const sibling of await store.list({
      parentId,
      scope: planned.scope,
    })) {
      byId.set(sibling.id, normalizeTask(sibling));
    }
  }
  for (const prefix of planned.movedSubtreePaths) {
    for (const descendant of await store.list({
      pathPrefix: prefix,
      scope: planned.scope,
    })) {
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
