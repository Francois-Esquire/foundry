import { TaskConflictError, TaskError } from "../errors";
import type { TaskId, TaskStoreWrite } from "../schema";

const MULTI_SCOPE_WRITE = "a write cannot touch tasks in multiple scopes";

function nonPutTaskIds(write: TaskStoreWrite): TaskId[] {
  return [
    ...(write.deleteTasks ?? []),
    ...(write.putDependencies ?? []).flatMap((e) => [e.taskId, e.dependsOnId]),
    ...(write.deleteDependencies ?? []).flatMap((e) => [
      e.taskId,
      e.dependsOnId,
    ]),
  ];
}

export function referencedTaskIds(write: TaskStoreWrite): TaskId[] {
  return [
    ...new Set([
      ...(write.putTasks ?? []).map((task) => task.id),
      ...nonPutTaskIds(write),
    ]),
  ];
}

export function edgeBelongsToScope(
  edgeScope: string,
  taskScope: string | undefined,
  depScope: string | undefined,
  defaultScope: string
): boolean {
  if (taskScope === undefined && depScope === undefined) {
    return edgeScope === defaultScope;
  }
  return (
    (taskScope === undefined || taskScope === edgeScope) &&
    (depScope === undefined || depScope === edgeScope)
  );
}

export function resolveWriteScope(
  write: TaskStoreWrite,
  existingScope: (id: TaskId) => string | undefined,
  defaultScope: string
): string {
  let scope: string | undefined;
  const claim = (next: string | undefined): void => {
    if (next === undefined) {
      return;
    }
    if (scope !== undefined && scope !== next) {
      throw new TaskError("invalid_operation", MULTI_SCOPE_WRITE);
    }
    scope = next;
  };
  const deleted = new Set(write.deleteTasks ?? []);
  for (const task of write.putTasks ?? []) {
    if (typeof task.scope !== "string" || task.scope.length === 0) {
      throw new RangeError("scope must not be empty");
    }
    const existing = existingScope(task.id);
    if (
      existing !== undefined &&
      !deleted.has(task.id) &&
      existing !== task.scope
    ) {
      throw new TaskConflictError(`Task ${task.id} already exists`, {
        conflict: "id",
        taskId: task.id,
      });
    }
    claim(task.scope);
  }
  for (const id of nonPutTaskIds(write)) {
    claim(existingScope(id));
  }
  return scope ?? defaultScope;
}
