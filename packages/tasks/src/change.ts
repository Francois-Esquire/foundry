import { canonicalizeJson } from "@foundry/lib/json";
import type { MetadataPatch } from "@foundry/lib/patch";
import {
  assertExpectedRevision,
  INITIAL_REVISION,
  nextRevision,
  type Revision,
} from "@foundry/lib/revision";
import { type Timestamp, toIsoString } from "@foundry/lib/time";
import {
  type AvailabilityOptions,
  availabilityIn,
  isSettled,
} from "./availability";
import { taskChanges } from "./changes";
import {
  TaskConflictError,
  TaskError,
  TaskNotFoundError,
  TaskRevisionConflictError,
} from "./errors";
import { allocatePath, assertWithinDepth, freshId } from "./paths";
import {
  edgeKey,
  type Task,
  type TaskDependency,
  type TaskId,
  type TaskSnapshot,
  type TaskStatus,
  type TaskStoreWrite,
  taskId,
} from "./schema";
import {
  type ParsedCreateInput,
  type ParsedDependenciesPatch,
  type ParsedUpdateEntry,
  patchedMetadata,
} from "./validate";

export interface TransitionContext {
  readonly availability?: AvailabilityOptions;
  readonly id?: () => string;
  readonly now: () => Timestamp;
  readonly scope: string;
}

export interface TaskGraph {
  readonly checkedRevisions: ReadonlyMap<TaskId, Revision | null>;
  readonly edges: ReadonlyMap<string, TaskDependency>;
  readonly lastStamp: Timestamp | undefined;
  readonly originalById: ReadonlyMap<TaskId, Task>;
  readonly originalEdges: ReadonlyMap<string, TaskDependency>;
  readonly tasks: ReadonlyMap<TaskId, Task>;
}

export interface TransitionResult<T = Task> {
  readonly graph: TaskGraph;
  readonly value: T;
}

interface TaskFieldPatch {
  readonly description?: string | null;
  readonly metadata?: MetadataPatch;
  readonly tags?: readonly string[];
  readonly title?: string;
}

export interface AppliedCommit<T> {
  readonly value: T;
  readonly write: TaskStoreWrite;
}

export function createTaskGraph(snapshot: TaskSnapshot): TaskGraph {
  const tasks = new Map(snapshot.tasks.map((task) => [task.id, task]));
  const edges = new Map(
    snapshot.dependencies.map((edge) => [edgeKey(edge), edge])
  );
  return {
    checkedRevisions: new Map(),
    edges,
    lastStamp: undefined,
    originalById: new Map(tasks),
    originalEdges: new Map(edges),
    tasks,
  };
}

function checkExpectedRevision(
  graph: TaskGraph,
  id: TaskId,
  expectedRevision: Revision | undefined
): TransitionResult<Task> {
  const current = requireTaskInGraph(graph, id);
  assertExpectedRevision(
    current.revision,
    expectedRevision,
    ({ actual, expected }) =>
      new TaskRevisionConflictError(current.id, expected, actual)
  );
  return {
    graph: withCheckedBaseline(graph, [current.id]),
    value: current,
  };
}

function assertTaskReady(
  graph: TaskGraph,
  ctx: TransitionContext,
  id: TaskId
): TaskGraph {
  const current = requireTaskInGraph(graph, id);
  const working: TaskSnapshot = {
    dependencies: [...graph.edges.values()],
    tasks: [...graph.tasks.values()],
  };
  const found = availabilityIn(working, current.id, ctx.availability ?? {});
  if (found?.kind === "ready") {
    const guarded: TaskId[] = [current.id];
    for (const edge of graph.edges.values()) {
      if (edge.taskId === current.id) {
        guarded.push(edge.dependsOnId);
      }
    }
    if (ctx.availability?.parentGate === true) {
      const seen = new Set<TaskId>([current.id]);
      let { parentId } = current;
      while (parentId !== null && !seen.has(parentId)) {
        seen.add(parentId);
        guarded.push(parentId);
        parentId = graph.tasks.get(parentId)?.parentId ?? null;
      }
    }
    return withCheckedBaseline(graph, guarded);
  }
  const why =
    found?.kind === "blocked"
      ? [
          ...found.blockedBy.map((blockerId) => `depends on open ${blockerId}`),
          ...found.waitingOn.map(
            (parentId) => `waits on open parent ${parentId}`
          ),
        ].join(", ")
      : `it is ${found?.kind ?? "missing"}`;
  throw new TaskError("not_ready", `Task ${current.id} is not ready: ${why}`);
}

function createTask(
  graph: TaskGraph,
  ctx: TransitionContext,
  input: ParsedCreateInput,
  parentId: TaskId | null,
  excludedIds?: ReadonlySet<TaskId>
): TransitionResult<Task> {
  const idGen = ctx.id ?? (() => crypto.randomUUID());
  const id = input.id ?? freshId(graph.tasks, idGen, excludedIds);
  if (graph.tasks.has(id)) {
    throw new TaskConflictError(`Task ${id} already exists`, {
      conflict: "id",
      taskId: id,
    });
  }
  let parent: Task | undefined;
  if (parentId !== null) {
    parent = requireTaskInGraph(graph, parentId);
    if (parent.scope !== ctx.scope) {
      throw new TaskError(
        "invalid_placement",
        `Task ${id} cannot be placed under parent ${parent.id} in another scope`
      );
    }
  }
  const path = allocatePath(graph.tasks, parentId, ctx.scope);
  const depth = assertWithinDepth(id, path);
  const now = ctx.now();
  const created: Task = {
    createdAt: now,
    depth,
    description: input.description,
    id,
    metadata: input.metadata,
    parentId,
    path,
    revision: INITIAL_REVISION,
    scope: ctx.scope,
    settledAt: isSettled(input.status) ? now : null,
    status: input.status,
    tags: input.tags,
    title: input.title,
    updatedAt: now,
  };
  const updatedRecords: Task[] = [created];
  if (parent !== undefined && graph.originalById.has(parent.id)) {
    updatedRecords.push({
      ...parent,
      revision: committedRevision(graph, parent),
      updatedAt: now,
    });
  }
  let next = putTasksInGraph(graph, updatedRecords, now);
  if (parentId !== null) {
    next = withCheckedBaseline(next, [parentId]);
  }
  return { graph: next, value: created };
}

function patchTaskFields(
  graph: TaskGraph,
  ctx: TransitionContext,
  id: TaskId,
  patch: TaskFieldPatch
): TransitionResult<Task> {
  const current = requireTaskInGraph(graph, id);
  const nextTitle = patch.title ?? current.title;
  const nextDescription =
    patch.description === undefined ? current.description : patch.description;
  const nextMetadata =
    patch.metadata === undefined
      ? current.metadata
      : patchedMetadata(current.metadata, patch.metadata);
  const nextTags = patch.tags ?? current.tags;

  const changed =
    nextTitle !== current.title ||
    nextDescription !== current.description ||
    !sameTags(nextTags, current.tags) ||
    canonicalizeJson(nextMetadata) !== canonicalizeJson(current.metadata);
  if (!changed) {
    return { graph: withCheckedBaseline(graph, [current.id]), value: current };
  }
  const now = ctx.now();
  const updated: Task = {
    ...current,
    description: nextDescription,
    metadata: nextMetadata,
    revision: committedRevision(graph, current),
    tags: nextTags,
    title: nextTitle,
    updatedAt: now,
  };
  return {
    graph: putTasksInGraph(graph, [updated], now),
    value: updated,
  };
}

function transitionStatus(
  graph: TaskGraph,
  ctx: TransitionContext,
  id: TaskId,
  status: TaskStatus,
  options: { readonly requireReady?: boolean } = {}
): TransitionResult<Task> {
  let nextGraph = graph;
  const current = requireTaskInGraph(nextGraph, id);
  if (options.requireReady === true) {
    nextGraph = assertTaskReady(nextGraph, ctx, current.id);
  }
  if (current.status === status) {
    return {
      graph: withCheckedBaseline(nextGraph, [current.id]),
      value: current,
    };
  }
  if (isSettled(current.status) && isSettled(status)) {
    throw new TaskError(
      "invalid_status",
      `Task ${current.id} is already ${current.status}; reopen it before marking it ${status}`
    );
  }
  const now = ctx.now();
  const updated: Task = {
    ...current,
    revision: committedRevision(nextGraph, current),
    settledAt: isSettled(status) ? now : null,
    status,
    updatedAt: now,
  };
  return {
    graph: putTasksInGraph(nextGraph, [updated], now),
    value: updated,
  };
}

function moveTask(
  graph: TaskGraph,
  ctx: TransitionContext,
  id: TaskId,
  parentId: TaskId | null
): TransitionResult<Task> {
  const current = requireTaskInGraph(graph, id);
  if (parentId !== null) {
    const parent = requireTaskInGraph(graph, parentId);
    if (parent.scope !== current.scope) {
      throw new TaskError(
        "invalid_placement",
        `Task ${current.id} cannot be placed under parent ${parent.id} in another scope`
      );
    }
    if (parent.id === current.id || parent.path.startsWith(current.path)) {
      throw new TaskError(
        "invalid_placement",
        `Task ${current.id} cannot be placed under itself or a descendant`
      );
    }
  }
  if (parentId === current.parentId) {
    const checked = parentId === null ? [current.id] : [current.id, parentId];
    return { graph: withCheckedBaseline(graph, checked), value: current };
  }
  const newPath = allocatePath(graph.tasks, parentId, current.scope);
  const movedDepth = assertWithinDepth(current.id, newPath);
  const oldPath = current.path;
  const now = ctx.now();
  const moved: Task = {
    ...current,
    depth: movedDepth,
    parentId,
    path: newPath,
    revision: committedRevision(graph, current),
    updatedAt: now,
  };
  const updatedTasks: Task[] = [
    moved,
    ...repathDescendants(graph, current, oldPath, newPath, now),
    ...bumpExistingTasks(graph, [current.parentId, parentId], now),
  ];
  let next = putTasksInGraph(graph, updatedTasks, now);
  if (parentId !== null) {
    next = withCheckedBaseline(next, [parentId]);
  }
  return { graph: next, value: moved };
}

function repathDescendants(
  graph: TaskGraph,
  movedRoot: Task,
  oldPath: string,
  newPath: string,
  now: Timestamp
): Task[] {
  const updated: Task[] = [];
  for (const candidate of graph.tasks.values()) {
    if (
      candidate.id === movedRoot.id ||
      candidate.scope !== movedRoot.scope ||
      !candidate.path.startsWith(oldPath)
    ) {
      continue;
    }
    const nextPath = `${newPath}${candidate.path.slice(oldPath.length)}`;
    updated.push({
      ...candidate,
      depth: assertWithinDepth(candidate.id, nextPath),
      path: nextPath,
      revision: committedRevision(graph, candidate),
      updatedAt: now,
    });
  }
  return updated;
}

function touchDependencyOwner(
  graph: TaskGraph,
  ctx: TransitionContext,
  task: Task,
  guardedIds: readonly TaskId[]
): TaskGraph {
  if (!graph.originalById.has(task.id)) {
    return withCheckedBaseline(graph, [task.id, ...guardedIds]);
  }
  const now = ctx.now();
  const updated: Task = {
    ...task,
    revision: committedRevision(graph, task),
    updatedAt: now,
  };
  return withCheckedBaseline(
    putTasksInGraph(graph, [updated], now),
    guardedIds
  );
}

function addDependency(
  graph: TaskGraph,
  ctx: TransitionContext,
  id: TaskId,
  dependsOnId: TaskId
): TransitionResult<TaskDependency> {
  const task = requireTaskInGraph(graph, id);
  const dependsOn = requireTaskInGraph(graph, dependsOnId);
  if (task.scope !== dependsOn.scope) {
    throw new TaskError(
      "invalid_operation",
      `Task ${task.id} cannot depend on ${dependsOn.id} in another scope`
    );
  }
  if (task.id === dependsOn.id) {
    throw new TaskError("cycle", `Task ${task.id} cannot depend on itself`);
  }
  const edge: TaskDependency = { dependsOnId: dependsOn.id, taskId: task.id };
  const key = edgeKey(edge);
  if (graph.edges.has(key)) {
    throw new TaskConflictError(
      `Task ${task.id} already depends on ${dependsOn.id}`,
      { conflict: "dependency", taskId: task.id }
    );
  }
  const traversal = reaches(graph.edges, dependsOn.id, task.id);
  if (traversal.reachable) {
    throw new TaskError(
      "cycle",
      `dependency ${task.id} -> ${dependsOn.id} would close a cycle`
    );
  }
  const edges = new Map(graph.edges);
  edges.set(key, edge);
  const next = touchDependencyOwner({ ...graph, edges }, ctx, task, [
    ...traversal.visited,
  ]);
  return { graph: next, value: edge };
}

function removeDependency(
  graph: TaskGraph,
  ctx: TransitionContext,
  id: TaskId,
  dependsOnId: TaskId
): TransitionResult<TaskDependency> {
  const task = requireTaskInGraph(graph, id);
  const dependsOn = requireTaskInGraph(graph, dependsOnId);
  const edge: TaskDependency = { dependsOnId: dependsOn.id, taskId: task.id };
  const key = edgeKey(edge);
  if (!graph.edges.has(key)) {
    throw new TaskError(
      "not_found",
      `Task ${task.id} does not depend on ${dependsOn.id}`
    );
  }
  const edges = new Map(graph.edges);
  edges.delete(key);
  const next = touchDependencyOwner({ ...graph, edges }, ctx, task, [
    dependsOn.id,
  ]);
  return { graph: next, value: edge };
}

export function assertRemovable(
  graph: TaskGraph,
  id: TaskId,
  expectedRevision?: Revision
): TransitionResult<Task> {
  const checked = checkExpectedRevision(graph, id, expectedRevision);
  const target = checked.value;
  let childCount = 0;
  for (const candidate of checked.graph.tasks.values()) {
    if (candidate.parentId === target.id) {
      childCount += 1;
    }
  }
  if (childCount > 0) {
    throw new TaskError(
      "invalid_operation",
      `Task ${target.id} still has ${childCount} children; move or remove them first`
    );
  }
  return checked;
}

export function removeTask(
  graph: TaskGraph,
  ctx: TransitionContext,
  id: TaskId,
  expectedRevision?: Revision
): TransitionResult<Task> {
  const checked = assertRemovable(graph, id, expectedRevision);
  const target = checked.value;
  const tasks = new Map(checked.graph.tasks);
  tasks.delete(target.id);
  const edges = new Map(checked.graph.edges);
  const affectedIds = new Set<TaskId>();
  if (target.parentId !== null && tasks.has(target.parentId)) {
    affectedIds.add(target.parentId);
  }
  for (const [key, edge] of checked.graph.edges) {
    if (edge.taskId === target.id || edge.dependsOnId === target.id) {
      edges.delete(key);
      if (edge.dependsOnId === target.id && tasks.has(edge.taskId)) {
        affectedIds.add(edge.taskId);
      }
    }
  }
  let next: TaskGraph = {
    ...checked.graph,
    edges,
    tasks,
  };
  if (affectedIds.size > 0) {
    const now = ctx.now();
    const bumped = bumpExistingTasks(next, affectedIds, now);
    if (bumped.length > 0) {
      next = putTasksInGraph(next, bumped, now);
    }
  }
  return { graph: next, value: target };
}

function extractFieldPatch(
  patch: ParsedUpdateEntry
): TaskFieldPatch | undefined {
  if (
    patch.title === undefined &&
    patch.description === undefined &&
    patch.tags === undefined &&
    patch.metadata === undefined
  ) {
    return undefined;
  }
  return {
    ...(patch.title === undefined ? {} : { title: patch.title }),
    ...(patch.description === undefined
      ? {}
      : { description: patch.description }),
    ...(patch.tags === undefined ? {} : { tags: patch.tags }),
    ...(patch.metadata === undefined ? {} : { metadata: patch.metadata }),
  };
}

function applyDependencyPatch(
  graph: TaskGraph,
  ctx: TransitionContext,
  id: TaskId,
  patch: ParsedDependenciesPatch | undefined
): TaskGraph {
  let current = graph;
  for (const depId of patch?.remove ?? []) {
    ({ graph: current } = removeDependency(current, ctx, id, depId));
  }
  for (const depId of patch?.add ?? []) {
    ({ graph: current } = addDependency(current, ctx, id, depId));
  }
  return current;
}

function applyTaskUpdate(
  graph: TaskGraph,
  ctx: TransitionContext,
  entry: ParsedUpdateEntry
): TransitionResult<Task> {
  const { id } = entry;
  let { graph: current } = checkExpectedRevision(
    graph,
    id,
    entry.expectedRevision
  );
  const entryCtx = withSharedEntryClock(ctx);
  const fieldPatch = extractFieldPatch(entry);
  if (fieldPatch !== undefined) {
    ({ graph: current } = patchTaskFields(current, entryCtx, id, fieldPatch));
  }
  current = applyDependencyPatch(current, entryCtx, id, entry.dependsOn);
  if (entry.parentId !== undefined) {
    ({ graph: current } = moveTask(current, entryCtx, id, entry.parentId));
  }
  if (entry.status !== undefined) {
    ({ graph: current } = transitionStatus(
      current,
      entryCtx,
      id,
      entry.status,
      entry.requireReady === undefined
        ? {}
        : { requireReady: entry.requireReady }
    ));
  } else if (entry.requireReady === true) {
    current = assertTaskReady(current, entryCtx, id);
  }
  return {
    graph: current,
    value: requireTaskInGraph(current, id),
  };
}

function collectDeclaredKeys(
  inputs: readonly ParsedCreateInput[]
): Set<string> {
  const declaredKeys = new Set<string>();
  for (const input of inputs) {
    if (input.key === undefined) {
      continue;
    }
    if (declaredKeys.has(input.key)) {
      throw new TaskError(
        "invalid_operation",
        `duplicate batch key "${input.key}"`
      );
    }
    declaredKeys.add(input.key);
  }
  return declaredKeys;
}

function resolveCreateParentId(
  input: ParsedCreateInput,
  keys: ReadonlyMap<string, TaskId>,
  declaredKeys: ReadonlySet<string>
): TaskId | null {
  if (input.parentId === undefined || input.parentId === null) {
    return null;
  }
  const mapped = keys.get(input.parentId);
  if (mapped !== undefined) {
    return mapped;
  }
  if (input.key !== undefined && input.parentId === input.key) {
    throw new TaskError(
      "invalid_placement",
      `Task key "${input.key}" cannot be its own parent`
    );
  }
  if (declaredKeys.has(input.parentId)) {
    throw new TaskError(
      "invalid_operation",
      `parent key "${input.parentId}" must be created before its child`
    );
  }
  return taskId(input.parentId);
}

function applyCreateDependencies(
  graph: TaskGraph,
  ctx: TransitionContext,
  inputs: readonly ParsedCreateInput[],
  createdIds: readonly TaskId[],
  keys: ReadonlyMap<string, TaskId>
): TaskGraph {
  let current = graph;
  for (const [index, input] of inputs.entries()) {
    const id = createdIds[index];
    if (id === undefined) {
      continue;
    }
    for (const depRef of input.dependsOn) {
      const resolvedDepId = keys.get(depRef) ?? taskId(depRef);
      ({ graph: current } = addDependency(current, ctx, id, resolvedDepId));
    }
  }
  return current;
}

export function applyCreateBatch(
  snapshot: TaskSnapshot,
  inputs: readonly ParsedCreateInput[],
  ctx: TransitionContext,
  excludedIds?: ReadonlySet<TaskId>
): AppliedCommit<readonly Task[]> {
  const declaredKeys = collectDeclaredKeys(inputs);
  let graph = createTaskGraph(snapshot);
  const keys = new Map<string, TaskId>();
  const createdIds: TaskId[] = [];

  for (const input of inputs) {
    const resolvedParentId = resolveCreateParentId(input, keys, declaredKeys);
    const { graph: nextGraph, value: created } = createTask(
      graph,
      ctx,
      input,
      resolvedParentId,
      excludedIds
    );
    graph = nextGraph;
    createdIds.push(created.id);
    if (input.key !== undefined) {
      keys.set(input.key, created.id);
    }
  }

  graph = applyCreateDependencies(graph, ctx, inputs, createdIds, keys);
  const write = buildCommitWrite(graph, ctx);
  return {
    value: createdIds.map((id) => requireTaskInGraph(graph, id)),
    write,
  };
}

export function applyUpdateBatch(
  snapshot: TaskSnapshot,
  updates: readonly ParsedUpdateEntry[],
  ctx: TransitionContext
): AppliedCommit<readonly Task[]> {
  let graph = createTaskGraph(snapshot);
  const resultIds: TaskId[] = [];
  let batchScope: string | undefined;
  for (const entry of updates) {
    const target = requireTaskInGraph(graph, entry.id);
    if (batchScope !== undefined && target.scope !== batchScope) {
      throw new TaskError(
        "invalid_operation",
        "a write cannot touch tasks in multiple scopes"
      );
    }
    batchScope = target.scope;
  }
  for (const entry of updates) {
    ({ graph } = applyTaskUpdate(graph, ctx, entry));
    resultIds.push(entry.id);
  }
  const write = buildCommitWrite(graph, ctx);
  const committedById = new Map(
    (write.putTasks ?? []).map((task) => [task.id, task])
  );
  return {
    value: resultIds.map(
      (id) =>
        committedById.get(id) ??
        graph.originalById.get(id) ??
        requireTaskInGraph(graph, id)
    ),
    write,
  };
}

function collectMembershipChangedIds(
  graph: TaskGraph,
  deleteTasks: readonly TaskId[],
  putDependencies: readonly TaskDependency[],
  deleteDependencies: readonly TaskDependency[]
): ReadonlySet<TaskId> {
  const changed = new Set<TaskId>([
    ...putDependencies.map((edge) => edge.taskId),
    ...deleteDependencies.map((edge) => edge.taskId),
  ]);
  const addParent = (parentId: TaskId | null | undefined) => {
    if (parentId !== undefined && parentId !== null) {
      changed.add(parentId);
    }
  };
  for (const id of deleteTasks) {
    addParent(graph.originalById.get(id)?.parentId);
  }
  for (const [id, task] of graph.tasks) {
    const before = graph.originalById.get(id);
    if (before === undefined) {
      addParent(task.parentId);
    } else if (before.parentId !== task.parentId) {
      addParent(before.parentId);
      addParent(task.parentId);
    }
  }
  return changed;
}

function diffGraph(graph: TaskGraph): {
  readonly deleteDependencies: readonly TaskDependency[];
  readonly deleteTasks: readonly TaskId[];
  readonly putDependencies: readonly TaskDependency[];
  readonly putTasks: readonly Task[];
} {
  const putDependencies = [...graph.edges.entries()]
    .filter(([key]) => !graph.originalEdges.has(key))
    .map(([, edge]) => edge);
  const deleteDependencies = [...graph.originalEdges.entries()]
    .filter(([key]) => !graph.edges.has(key))
    .map(([, edge]) => edge);
  const deleteTasks = [...graph.originalById.keys()].filter(
    (id) => !graph.tasks.has(id)
  );
  const membershipChangedIds = collectMembershipChangedIds(
    graph,
    deleteTasks,
    putDependencies,
    deleteDependencies
  );
  const putTasks: Task[] = [];
  for (const [id, task] of graph.tasks) {
    const before = graph.originalById.get(id);
    if (
      before === undefined ||
      !sameTaskDomain(before, task) ||
      membershipChangedIds.has(id)
    ) {
      putTasks.push(task);
    }
  }
  return { deleteDependencies, deleteTasks, putDependencies, putTasks };
}

export function buildCommitWrite(
  graph: TaskGraph,
  ctx: TransitionContext
): TaskStoreWrite {
  const { deleteDependencies, deleteTasks, putDependencies, putTasks } =
    diffGraph(graph);

  const taskDeltas = taskChanges(
    [
      ...putTasks.map((task) => ({
        after: task,
        before: graph.originalById.get(task.id) ?? null,
        id: task.id,
      })),
      ...deleteTasks.map((id) => ({
        after: null,
        before: graph.originalById.get(id) ?? null,
        id,
      })),
    ],
    { added: putDependencies, removed: deleteDependencies }
  );

  const event =
    taskDeltas.length === 0 &&
    putDependencies.length === 0 &&
    deleteDependencies.length === 0
      ? undefined
      : {
          at: toIsoString(graph.lastStamp ?? ctx.now()),
          dependencies: {
            added: putDependencies,
            removed: deleteDependencies,
          },
          id: (ctx.id ?? (() => crypto.randomUUID()))(),
          tasks: taskDeltas,
          type: "tasks.changed" as const,
        };

  const expectedRevisions = Object.fromEntries(
    graph.checkedRevisions
  ) as Readonly<Record<TaskId, Revision | null>>;

  return {
    ...(putTasks.length > 0 ? { putTasks } : {}),
    ...(deleteTasks.length > 0 ? { deleteTasks } : {}),
    ...(graph.checkedRevisions.size > 0 ? { expectedRevisions } : {}),
    ...(putDependencies.length > 0 ? { putDependencies } : {}),
    ...(deleteDependencies.length > 0 ? { deleteDependencies } : {}),
    ...(event === undefined ? {} : { events: [event] }),
  };
}

function bumpExistingTasks(
  graph: TaskGraph,
  ids: Iterable<TaskId | null>,
  now: Timestamp
): Task[] {
  const seen = new Set<TaskId>();
  const bumped: Task[] = [];
  for (const id of ids) {
    if (id === null || seen.has(id) || !graph.originalById.has(id)) {
      continue;
    }
    seen.add(id);
    const task = graph.tasks.get(id);
    if (task !== undefined) {
      bumped.push({
        ...task,
        revision: committedRevision(graph, task),
        updatedAt: now,
      });
    }
  }
  return bumped;
}

function committedRevision(graph: TaskGraph, task: Task): Revision {
  const original = graph.originalById.get(task.id);
  return original === undefined
    ? INITIAL_REVISION
    : nextRevision(original.revision);
}

function sameTags(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

function sameTaskDomain(before: Task, after: Task): boolean {
  if (before === after) {
    return true;
  }
  return (
    before.scope === after.scope &&
    before.title === after.title &&
    before.description === after.description &&
    before.status === after.status &&
    before.settledAt === after.settledAt &&
    before.parentId === after.parentId &&
    before.path === after.path &&
    before.depth === after.depth &&
    before.createdAt === after.createdAt &&
    sameTags(before.tags, after.tags) &&
    canonicalizeJson(before.metadata) === canonicalizeJson(after.metadata)
  );
}

function withSharedEntryClock(ctx: TransitionContext): TransitionContext {
  let stamped: Timestamp | undefined;
  return {
    ...ctx,
    now: () => {
      stamped ??= ctx.now();
      return stamped;
    },
  };
}

function requireTaskInGraph(graph: TaskGraph, id: TaskId): Task {
  const task = graph.tasks.get(id);
  if (task === undefined) {
    throw new TaskNotFoundError(id);
  }
  return task;
}

function putTasksInGraph(
  graph: TaskGraph,
  records: readonly Task[],
  stamp: Timestamp
): TaskGraph {
  const tasks = new Map(graph.tasks);
  const checkedRevisions = new Map(graph.checkedRevisions);
  for (const task of records) {
    tasks.set(task.id, task);
    if (!checkedRevisions.has(task.id)) {
      checkedRevisions.set(
        task.id,
        graph.originalById.get(task.id)?.revision ?? null
      );
    }
  }
  return {
    ...graph,
    checkedRevisions,
    lastStamp: stamp,
    tasks,
  };
}

function withCheckedBaseline(
  graph: TaskGraph,
  ids: readonly TaskId[]
): TaskGraph {
  let next: Map<TaskId, Revision | null> | undefined;
  for (const id of ids) {
    if (graph.checkedRevisions.has(id)) {
      continue;
    }
    const prior = graph.originalById.get(id);
    if (prior === undefined) {
      continue;
    }
    next ??= new Map(graph.checkedRevisions);
    next.set(id, prior.revision);
  }
  return next === undefined ? graph : { ...graph, checkedRevisions: next };
}

function reaches(
  edges: ReadonlyMap<string, TaskDependency>,
  from: TaskId,
  to: TaskId
): { readonly reachable: boolean; readonly visited: ReadonlySet<TaskId> } {
  const next = new Map<TaskId, TaskId[]>();
  for (const edge of edges.values()) {
    const targets = next.get(edge.taskId) ?? [];
    targets.push(edge.dependsOnId);
    next.set(edge.taskId, targets);
  }
  const queue = [from];
  const seen = new Set<TaskId>(queue);
  while (queue.length > 0) {
    const current = queue.pop();
    if (current === undefined) {
      break;
    }
    if (current === to) {
      return { reachable: true, visited: seen };
    }
    for (const target of next.get(current) ?? []) {
      if (!seen.has(target)) {
        seen.add(target);
        queue.push(target);
      }
    }
  }
  return { reachable: false, visited: seen };
}
