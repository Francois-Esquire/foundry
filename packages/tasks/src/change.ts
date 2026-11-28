import { z } from "zod";
import {
  type AvailabilityOptions,
  availabilityIn,
  isSettled,
} from "./availability";
import { TaskError } from "./errors";
import {
  type CreateTaskInput,
  MAX_BATCH_SIZE,
  type TaskUpdateEntry,
  type TaskUpdatePatch,
} from "./operations";
import {
  depthOfPath,
  edgeKey,
  type JsonObject,
  MAX_TASK_PATH_SEGMENT,
  TASK_PATH_SEGMENT_WIDTH,
  type Task,
  type TaskDelta,
  type TaskDependency,
  type TaskEvent,
  type TaskId,
  type TaskSnapshot,
  type TaskStatus,
  type TaskStoreWrite,
  taskId,
  taskMetadataSchema,
} from "./schema";

const UUID_HEX = /^[0-9a-f]{32}$/i;
const ID_PREFIX = "tk-";
const ID_HEX_LENGTH = 8;
const UUID_DASHES = /-/g;

export interface TransitionContext {
  readonly availability?: AvailabilityOptions;
  readonly id?: () => string;
  readonly now: () => string;
}

export interface TaskGraph {
  readonly checkedUpdatedAt: ReadonlyMap<TaskId, string | null>;
  readonly deleted: ReadonlySet<TaskId>;
  readonly deletedEdges: ReadonlyMap<string, TaskDependency>;
  readonly edges: ReadonlyMap<string, TaskDependency>;
  readonly lastStamp: string | undefined;
  readonly original: TaskSnapshot;
  readonly originalById: ReadonlyMap<TaskId, Task>;
  readonly originalEdges: ReadonlySet<string>;
  readonly putEdges: ReadonlyMap<string, TaskDependency>;
  readonly tasks: ReadonlyMap<TaskId, Task>;
  readonly touched: ReadonlySet<TaskId>;
}

export interface TransitionResult<T = Task> {
  readonly graph: TaskGraph;
  readonly value: T;
}

export interface TaskFieldPatch {
  readonly description?: string | null;
  readonly metadata?: JsonObject;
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
    checkedUpdatedAt: new Map(),
    deleted: new Set(),
    deletedEdges: new Map(),
    edges,
    lastStamp: undefined,
    original: snapshot,
    originalById: new Map(tasks),
    originalEdges: new Set(edges.keys()),
    putEdges: new Map(),
    tasks,
    touched: new Set(),
  };
}

export function allocatePath(
  tasks: ReadonlyMap<TaskId, Task>,
  parentId: TaskId | null
): string {
  let prefix = "";
  if (parentId !== null) {
    const parent = tasks.get(parentId);
    if (parent === undefined) {
      throw new TaskError("not_found", `Task ${parentId} not found`);
    }
    prefix = parent.path;
  }
  const expectedLength = prefix.length + TASK_PATH_SEGMENT_WIDTH;
  let maxSegment = 0;
  for (const candidate of tasks.values()) {
    if (candidate.parentId !== parentId) {
      continue;
    }
    if (
      typeof candidate.path === "string" &&
      candidate.path.length === expectedLength &&
      candidate.path.startsWith(prefix)
    ) {
      const segment = Number(
        candidate.path.slice(prefix.length, expectedLength)
      );
      if (Number.isInteger(segment) && segment > maxSegment) {
        maxSegment = segment;
      }
    }
  }
  const next = maxSegment + 1;
  if (next > MAX_TASK_PATH_SEGMENT) {
    throw new TaskError(
      "invalid_operation",
      `Cannot allocate path under ${parentId ?? "root"}: maximum of ${MAX_TASK_PATH_SEGMENT} siblings reached`
    );
  }
  return `${prefix}${String(next).padStart(TASK_PATH_SEGMENT_WIDTH, "0")}`;
}

function checkExpectedUpdatedAt(
  graph: TaskGraph,
  id: TaskId,
  expectedUpdatedAt: string | undefined
): TransitionResult<Task> {
  const current = requireTaskInGraph(graph, id);
  if (
    expectedUpdatedAt !== undefined &&
    expectedUpdatedAt !== current.updatedAt
  ) {
    throw new TaskError(
      "conflict",
      `Task ${current.id} changed at ${current.updatedAt}, expected ${expectedUpdatedAt}`
    );
  }
  return {
    graph: withCheckedBaseline(graph, [current.id]),
    value: current,
  };
}

function assertTaskReady(
  graph: TaskGraph,
  ctx: TransitionContext,
  id: TaskId
): void {
  const current = requireTaskInGraph(graph, id);
  const working: TaskSnapshot = {
    dependencies: [...graph.edges.values()],
    tasks: [...graph.tasks.values()],
  };
  const found = availabilityIn(working, current.id, ctx.availability ?? {});
  if (found?.kind === "ready") {
    return;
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

export function createTask(
  graph: TaskGraph,
  ctx: TransitionContext,
  input: CreateTaskInput,
  parentId: TaskId | null
): TransitionResult<Task> {
  const idGen = ctx.id ?? (() => crypto.randomUUID());
  const id =
    input.id === undefined ? freshId(graph.tasks, idGen) : taskId(input.id);
  if (graph.tasks.has(id)) {
    throw new TaskError("conflict", `Task ${id} already exists`);
  }
  if (parentId !== null) {
    requireTaskInGraph(graph, parentId);
  }
  const path = allocatePath(graph.tasks, parentId);
  const status = input.status ?? "open";
  const title = requireTitle(input.title);
  const metadata = checkedMetadata(input.metadata ?? {});
  const tags = uniqueTags(input.tags ?? []);
  const now = ctx.now();
  const created: Task = {
    createdAt: now,
    depth: depthOfPath(path),
    description: input.description ?? null,
    id,
    metadata,
    parentId,
    path,
    settledAt: isSettled(status) ? now : null,
    status,
    tags,
    title,
    updatedAt: now,
  };
  let next = putTasksInGraph(graph, [created], now);
  if (parentId !== null) {
    next = withCheckedBaseline(next, [parentId]);
  }
  return { graph: next, value: created };
}

export function patchTaskFields(
  graph: TaskGraph,
  ctx: TransitionContext,
  id: TaskId,
  patch: TaskFieldPatch
): TransitionResult<Task> {
  const current = requireTaskInGraph(graph, id);
  const nextTitle =
    patch.title === undefined ? current.title : requireTitle(patch.title);
  const nextDescription =
    patch.description === undefined ? current.description : patch.description;
  const nextMetadata =
    patch.metadata === undefined
      ? current.metadata
      : mergedMetadata(current.metadata, checkedMetadata(patch.metadata));
  const nextTags =
    patch.tags === undefined ? current.tags : uniqueTags(patch.tags);

  const changed =
    nextTitle !== current.title ||
    nextDescription !== current.description ||
    !sameTags(nextTags, current.tags) ||
    !sameJson(nextMetadata, current.metadata);
  if (!changed) {
    return { graph: withCheckedBaseline(graph, [current.id]), value: current };
  }
  const now = ctx.now();
  const updated: Task = {
    ...current,
    description: nextDescription,
    metadata: nextMetadata,
    tags: nextTags,
    title: nextTitle,
    updatedAt: now,
  };
  return {
    graph: putTasksInGraph(graph, [updated], now),
    value: updated,
  };
}

export function transitionStatus(
  graph: TaskGraph,
  ctx: TransitionContext,
  id: TaskId,
  status: TaskStatus,
  options: { readonly requireReady?: boolean } = {}
): TransitionResult<Task> {
  const current = requireTaskInGraph(graph, id);
  if (options.requireReady === true) {
    assertTaskReady(graph, ctx, current.id);
  }
  if (current.status === status) {
    return { graph: withCheckedBaseline(graph, [current.id]), value: current };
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
    settledAt: isSettled(status) ? now : null,
    status,
    updatedAt: now,
  };
  return {
    graph: putTasksInGraph(graph, [updated], now),
    value: updated,
  };
}

export function moveTask(
  graph: TaskGraph,
  ctx: TransitionContext,
  id: TaskId,
  parentId: TaskId | null
): TransitionResult<Task> {
  const current = requireTaskInGraph(graph, id);
  if (parentId !== null) {
    const parent = requireTaskInGraph(graph, parentId);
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
  const newPath = allocatePath(graph.tasks, parentId);
  const oldPath = current.path;
  const now = ctx.now();
  const moved: Task = {
    ...current,
    depth: depthOfPath(newPath),
    parentId,
    path: newPath,
    updatedAt: now,
  };
  const updatedTasks: Task[] = [moved];
  for (const candidate of graph.tasks.values()) {
    if (candidate.id === current.id) {
      continue;
    }
    if (candidate.path.startsWith(oldPath)) {
      const nextPath = `${newPath}${candidate.path.slice(oldPath.length)}`;
      updatedTasks.push({
        ...candidate,
        depth: depthOfPath(nextPath),
        path: nextPath,
        updatedAt: now,
      });
    }
  }
  let next = putTasksInGraph(graph, updatedTasks, now);
  if (parentId !== null) {
    next = withCheckedBaseline(next, [parentId]);
  }
  return { graph: next, value: moved };
}

export function addDependency(
  graph: TaskGraph,
  id: TaskId,
  dependsOnId: TaskId
): TransitionResult<TaskDependency> {
  const task = requireTaskInGraph(graph, id);
  const dependsOn = requireTaskInGraph(graph, dependsOnId);
  if (task.id === dependsOn.id) {
    throw new TaskError("cycle", `Task ${task.id} cannot depend on itself`);
  }
  const edge: TaskDependency = { dependsOnId: dependsOn.id, taskId: task.id };
  const key = edgeKey(edge);
  if (graph.edges.has(key)) {
    throw new TaskError(
      "conflict",
      `Task ${task.id} already depends on ${dependsOn.id}`
    );
  }
  if (reaches(graph.edges, dependsOn.id, task.id)) {
    throw new TaskError(
      "cycle",
      `dependency ${task.id} -> ${dependsOn.id} would close a cycle`
    );
  }
  const edges = new Map(graph.edges);
  edges.set(key, edge);
  const putEdges = new Map(graph.putEdges);
  putEdges.set(key, edge);
  const deletedEdges = new Map(graph.deletedEdges);
  deletedEdges.delete(key);
  const next = withCheckedBaseline(
    { ...graph, deletedEdges, edges, putEdges },
    [task.id, dependsOn.id]
  );
  return { graph: next, value: edge };
}

export function removeDependency(
  graph: TaskGraph,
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
  const putEdges = new Map(graph.putEdges);
  putEdges.delete(key);
  const deletedEdges = new Map(graph.deletedEdges);
  deletedEdges.set(key, edge);
  const next = withCheckedBaseline(
    { ...graph, deletedEdges, edges, putEdges },
    [task.id, dependsOn.id]
  );
  return { graph: next, value: edge };
}

export function removeTask(
  graph: TaskGraph,
  id: TaskId,
  expectedUpdatedAt?: string
): TransitionResult<Task> {
  const checked = checkExpectedUpdatedAt(graph, id, expectedUpdatedAt);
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
  const tasks = new Map(checked.graph.tasks);
  tasks.delete(target.id);
  const deleted = new Set(checked.graph.deleted);
  deleted.add(target.id);
  const touched = new Set(checked.graph.touched);
  touched.delete(target.id);
  const edges = new Map(checked.graph.edges);
  const putEdges = new Map(checked.graph.putEdges);
  const deletedEdges = new Map(checked.graph.deletedEdges);
  for (const [key, edge] of checked.graph.edges) {
    if (edge.taskId === target.id || edge.dependsOnId === target.id) {
      edges.delete(key);
      putEdges.delete(key);
      deletedEdges.set(key, edge);
    }
  }
  return {
    graph: {
      ...checked.graph,
      deleted,
      deletedEdges,
      edges,
      putEdges,
      tasks,
      touched,
    },
    value: target,
  };
}

function extractFieldPatch(patch: TaskUpdatePatch): TaskFieldPatch | undefined {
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
  id: TaskId,
  patch: TaskUpdatePatch["dependsOn"]
): TaskGraph {
  let current = graph;
  for (const depId of patch?.remove ?? []) {
    ({ graph: current } = removeDependency(current, id, taskId(depId)));
  }
  for (const depId of patch?.add ?? []) {
    ({ graph: current } = addDependency(current, id, taskId(depId)));
  }
  return current;
}

export function applyTaskUpdate(
  graph: TaskGraph,
  ctx: TransitionContext,
  id: TaskId,
  patch: TaskUpdatePatch
): TransitionResult<Task> {
  let { graph: current } = checkExpectedUpdatedAt(
    graph,
    id,
    patch.expectedUpdatedAt
  );
  const entryCtx = withSharedEntryClock(ctx);
  const fieldPatch = extractFieldPatch(patch);
  if (fieldPatch !== undefined) {
    ({ graph: current } = patchTaskFields(current, entryCtx, id, fieldPatch));
  }
  current = applyDependencyPatch(current, id, patch.dependsOn);
  if (patch.parentId !== undefined) {
    const nextParentId =
      patch.parentId === null ? null : taskId(patch.parentId);
    ({ graph: current } = moveTask(current, entryCtx, id, nextParentId));
  }
  if (patch.status !== undefined) {
    ({ graph: current } = transitionStatus(
      current,
      entryCtx,
      id,
      patch.status,
      patch.requireReady === undefined
        ? {}
        : { requireReady: patch.requireReady }
    ));
  } else if (patch.requireReady === true) {
    assertTaskReady(current, entryCtx, id);
  }
  return {
    graph: current,
    value: requireTaskInGraph(current, id),
  };
}

function collectDeclaredKeys(inputs: readonly CreateTaskInput[]): Set<string> {
  const declaredKeys = new Set<string>();
  for (const input of inputs) {
    if (input.key === undefined) {
      continue;
    }
    if (input.key.length === 0) {
      throw new TaskError("invalid_operation", "batch key must not be empty");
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
  input: CreateTaskInput,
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
  inputs: readonly CreateTaskInput[],
  createdIds: readonly TaskId[],
  keys: ReadonlyMap<string, TaskId>
): TaskGraph {
  let current = graph;
  for (const [index, input] of inputs.entries()) {
    const id = createdIds[index];
    if (id === undefined) {
      continue;
    }
    for (const depRef of input.dependsOn ?? []) {
      const resolvedDepId = keys.get(depRef) ?? taskId(depRef);
      ({ graph: current } = addDependency(current, id, resolvedDepId));
    }
  }
  return current;
}

export function applyCreateBatch(
  snapshot: TaskSnapshot,
  inputs: readonly CreateTaskInput[],
  ctx: TransitionContext
): AppliedCommit<readonly Task[]> {
  if (inputs.length === 0) {
    throw new TaskError("invalid_operation", "empty create batch");
  }
  if (inputs.length > MAX_BATCH_SIZE) {
    throw new TaskError(
      "invalid_operation",
      `create batch exceeds maximum of ${MAX_BATCH_SIZE} tasks`
    );
  }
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
      resolvedParentId
    );
    graph = nextGraph;
    createdIds.push(created.id);
    if (input.key !== undefined) {
      keys.set(input.key, created.id);
    }
  }

  graph = applyCreateDependencies(graph, inputs, createdIds, keys);
  const write = buildCommitWrite(graph, ctx);
  return {
    value: createdIds.map((id) => requireTaskInGraph(graph, id)),
    write,
  };
}

export function applyUpdateBatch(
  snapshot: TaskSnapshot,
  updates: readonly TaskUpdateEntry[],
  ctx: TransitionContext
): AppliedCommit<readonly Task[]> {
  if (updates.length === 0) {
    throw new TaskError("invalid_operation", "empty update batch");
  }
  if (updates.length > MAX_BATCH_SIZE) {
    throw new TaskError(
      "invalid_operation",
      `update batch exceeds maximum of ${MAX_BATCH_SIZE} updates`
    );
  }
  let graph = createTaskGraph(snapshot);
  const resultIds: TaskId[] = [];
  for (const entry of updates) {
    const { id, ...patch } = entry;
    const targetId = taskId(id);
    ({ graph } = applyTaskUpdate(graph, ctx, targetId, patch));
    resultIds.push(targetId);
  }
  const write = buildCommitWrite(graph, ctx);
  return {
    value: resultIds.map((id) => requireTaskInGraph(graph, id)),
    write,
  };
}

export function buildCommitWrite(
  graph: TaskGraph,
  ctx: TransitionContext
): TaskStoreWrite {
  const putTasks = [...graph.touched]
    .filter((id) => !graph.deleted.has(id))
    .map((id) => requireTaskInGraph(graph, id));
  const deleteTasks = [...graph.deleted];
  const putDependencies = [...graph.putEdges.values()].filter(
    (edge) => !graph.originalEdges.has(edgeKey(edge))
  );
  const deleteDependencies = [...graph.deletedEdges.values()].filter((edge) =>
    graph.originalEdges.has(edgeKey(edge))
  );

  const taskDeltas: TaskDelta[] = [
    ...putTasks.map(
      (task): TaskDelta => ({
        after: task,
        before: graph.originalById.get(task.id) ?? null,
        id: task.id,
      })
    ),
    ...deleteTasks.map(
      (id): TaskDelta => ({
        after: null,
        before: graph.originalById.get(id) ?? null,
        id,
      })
    ),
  ];

  const event = changeEvent(
    taskDeltas,
    putDependencies,
    deleteDependencies,
    graph.lastStamp ?? ctx.now(),
    ctx.id
  );

  const expectedUpdatedAt: Record<string, string | null> = {};
  for (const [id, expected] of graph.checkedUpdatedAt) {
    expectedUpdatedAt[id] = expected;
  }
  for (const task of putTasks) {
    if (!Object.hasOwn(expectedUpdatedAt, task.id)) {
      expectedUpdatedAt[task.id] =
        graph.originalById.get(task.id)?.updatedAt ?? null;
    }
  }
  for (const id of deleteTasks) {
    if (!Object.hasOwn(expectedUpdatedAt, id)) {
      expectedUpdatedAt[id] = graph.originalById.get(id)?.updatedAt ?? null;
    }
  }

  return {
    ...(putTasks.length > 0 ? { putTasks } : {}),
    ...(deleteTasks.length > 0 ? { deleteTasks } : {}),
    ...(Object.keys(expectedUpdatedAt).length > 0 ? { expectedUpdatedAt } : {}),
    ...(putDependencies.length > 0 ? { putDependencies } : {}),
    ...(deleteDependencies.length > 0 ? { deleteDependencies } : {}),
    ...(event === undefined ? {} : { events: [event] }),
  };
}

function changeEvent(
  tasks: readonly TaskDelta[],
  added: readonly TaskDependency[],
  removed: readonly TaskDependency[],
  at: string,
  id: () => string = () => crypto.randomUUID()
): TaskEvent | undefined {
  if (tasks.length === 0 && added.length === 0 && removed.length === 0) {
    return;
  }
  return {
    at,
    dependencies: { added, removed },
    id: id(),
    tasks,
    type: "tasks.changed",
  };
}

function withSharedEntryClock(ctx: TransitionContext): TransitionContext {
  let stamped: string | undefined;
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
    throw new TaskError("not_found", `Task ${id} not found`);
  }
  return task;
}

function putTasksInGraph(
  graph: TaskGraph,
  records: readonly Task[],
  stamp: string
): TaskGraph {
  const tasks = new Map(graph.tasks);
  const touched = new Set(graph.touched);
  const checkedUpdatedAt = new Map(graph.checkedUpdatedAt);
  for (const task of records) {
    tasks.set(task.id, task);
    touched.add(task.id);
    if (!checkedUpdatedAt.has(task.id)) {
      checkedUpdatedAt.set(
        task.id,
        graph.originalById.get(task.id)?.updatedAt ?? null
      );
    }
  }
  return {
    ...graph,
    checkedUpdatedAt,
    lastStamp: stamp,
    tasks,
    touched,
  };
}

function withCheckedBaseline(
  graph: TaskGraph,
  ids: readonly TaskId[]
): TaskGraph {
  let next: Map<TaskId, string | null> | undefined;
  for (const id of ids) {
    if (graph.checkedUpdatedAt.has(id)) {
      continue;
    }
    const prior = graph.originalById.get(id);
    if (prior === undefined) {
      continue;
    }
    next ??= new Map(graph.checkedUpdatedAt);
    next.set(id, prior.updatedAt);
  }
  return next === undefined ? graph : { ...graph, checkedUpdatedAt: next };
}

function freshId(
  tasks: ReadonlyMap<TaskId, Task>,
  generate: () => string
): TaskId {
  const maxAttempts = 64;
  let lastId: TaskId | undefined;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const id = formatGeneratedTaskId(generate());
    lastId = id;
    if (!tasks.has(id)) {
      return id;
    }
  }
  throw new TaskError("conflict", `Task ${lastId ?? "unknown"} already exists`);
}

function formatGeneratedTaskId(raw: string): TaskId {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new TaskError(
      "invalid_operation",
      "ID generator returned an empty task ID"
    );
  }
  const hex = trimmed.replace(UUID_DASHES, "");
  const isUuidV4 = UUID_HEX.test(hex) && hex[12] === "4";
  if (trimmed.startsWith(ID_PREFIX)) {
    return taskId(trimmed);
  }
  if (isUuidV4) {
    return taskId(`${ID_PREFIX}${hex.slice(0, ID_HEX_LENGTH)}`);
  }
  return taskId(`${ID_PREFIX}${trimmed}`);
}

function reaches(
  edges: ReadonlyMap<string, TaskDependency>,
  from: TaskId,
  to: TaskId
): boolean {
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
      return true;
    }
    for (const target of next.get(current) ?? []) {
      if (!seen.has(target)) {
        seen.add(target);
        queue.push(target);
      }
    }
  }
  return false;
}

function mergedMetadata(stored: JsonObject, patch: JsonObject): JsonObject {
  return Object.fromEntries(
    Object.entries({ ...stored, ...patch }).filter(
      ([key, value]) => value !== null || !Object.hasOwn(patch, key)
    )
  );
}

function checkedMetadata(metadata: JsonObject): JsonObject {
  const checked = taskMetadataSchema.safeParse(metadata);
  if (!checked.success) {
    throw new TaskError(
      "invalid_operation",
      `metadata: ${z.prettifyError(checked.error)}`
    );
  }
  return checked.data;
}

function uniqueTags(tags: readonly string[]): readonly string[] {
  return [...new Set(tags)];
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

function sameJson(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) {
    return true;
  }
  if (
    typeof a !== "object" ||
    a === null ||
    typeof b !== "object" ||
    b === null
  ) {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!(Array.isArray(a) && Array.isArray(b)) || a.length !== b.length) {
      return false;
    }
    for (let i = 0; i < a.length; i += 1) {
      if (!sameJson(a[i], b[i])) {
        return false;
      }
    }
    return true;
  }
  const aRecord = a as Record<string, unknown>;
  const bRecord = b as Record<string, unknown>;
  const aKeys = Object.keys(aRecord);
  const bKeys = Object.keys(bRecord);
  if (aKeys.length !== bKeys.length) {
    return false;
  }
  for (const key of aKeys) {
    if (
      !(Object.hasOwn(bRecord, key) && sameJson(aRecord[key], bRecord[key]))
    ) {
      return false;
    }
  }
  return true;
}

function requireTitle(title: string): string {
  const trimmed = title.trim();
  if (trimmed.length === 0) {
    throw new TaskError("invalid_operation", "title must not be blank");
  }
  return trimmed;
}
