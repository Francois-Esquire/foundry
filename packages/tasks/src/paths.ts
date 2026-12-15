import { TaskConflictError, TaskError, TaskNotFoundError } from "./errors";
import {
  depthOfPath,
  MAX_TASK_DEPTH,
  MAX_TASK_PATH_SEGMENT,
  TASK_PATH_SEGMENT_WIDTH,
  type Task,
  type TaskId,
  taskId,
} from "./schema";

const UUID_HEX = /^[0-9a-f]{32}$/i;
const ID_PREFIX = "tk-";
const ID_HEX_LENGTH = 8;
const UUID_DASHES = /-/g;
const TASK_PATH_RADIX = 36;
const TASK_PATH_SEGMENT_PATTERN = /^[0-9a-z]+$/;

export function allocatePath(
  tasks: ReadonlyMap<TaskId, Task>,
  parentId: TaskId | null,
  scope: string
): string {
  let prefix = "";
  if (parentId !== null) {
    const parent = tasks.get(parentId);
    if (parent === undefined) {
      throw new TaskNotFoundError(parentId);
    }
    prefix = parent.path;
  }
  const expectedLength = prefix.length + TASK_PATH_SEGMENT_WIDTH;
  let maxSegment = 0;
  for (const candidate of tasks.values()) {
    if (candidate.scope !== scope || candidate.parentId !== parentId) {
      continue;
    }
    if (
      candidate.path.length === expectedLength &&
      candidate.path.startsWith(prefix)
    ) {
      const rawSegment = candidate.path.slice(prefix.length, expectedLength);
      if (TASK_PATH_SEGMENT_PATTERN.test(rawSegment)) {
        const segment = Number.parseInt(rawSegment, TASK_PATH_RADIX);
        if (Number.isInteger(segment) && segment > maxSegment) {
          maxSegment = segment;
        }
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
  return `${prefix}${next.toString(TASK_PATH_RADIX).padStart(TASK_PATH_SEGMENT_WIDTH, "0")}`;
}

export function assertWithinDepth(id: TaskId, path: string): number {
  const depth = depthOfPath(path);
  if (depth > MAX_TASK_DEPTH) {
    throw new TaskError(
      "invalid_placement",
      `Task ${id} exceeds maximum depth of ${MAX_TASK_DEPTH}`
    );
  }
  return depth;
}

export function freshId(
  tasks: ReadonlyMap<TaskId, Task>,
  generate: () => string,
  excludedIds?: ReadonlySet<TaskId>
): TaskId {
  const maxAttempts = 64;
  let lastId: TaskId | undefined;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const id = formatGeneratedTaskId(generate());
    lastId = id;
    if (!(tasks.has(id) || excludedIds?.has(id))) {
      return id;
    }
  }
  throw new TaskConflictError(`Task ${lastId ?? "unknown"} already exists`, {
    conflict: "id_exhausted",
    ...(lastId === undefined ? {} : { taskId: lastId }),
  });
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
