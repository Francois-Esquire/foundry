import { canonicalizeJson } from "@foundry/lib/json";
import {
  type Task,
  type TaskDelta,
  type TaskEvent,
  type TaskField,
  type TaskId,
  taskFields,
} from "./schema";

interface Transition {
  after: Task | null;
  before: Task | null;
  id: TaskId;
}
type Changes = Pick<TaskEvent, "tasks" | "dependencies">;
export function taskChanges(
  transitions: readonly Transition[],
  dependencies: Changes["dependencies"]
): readonly TaskDelta[] {
  const parents = new Set<TaskId>();
  const edges = new Set(
    [...dependencies.added, ...dependencies.removed].map((edge) => edge.taskId)
  );
  for (const { before, after } of transitions) {
    if (before?.parentId !== after?.parentId) {
      if (before?.parentId) {
        parents.add(before.parentId);
      }
      if (after?.parentId) {
        parents.add(after.parentId);
      }
    }
  }
  return transitions.map(({ id, before, after }): TaskDelta => {
    if (!after) {
      return { id, kind: "deleted" };
    }
    const added = after.tags.filter((tag) => !before?.tags.includes(tag));
    const base = {
      id,
      revision: after.revision,
      ...(added.length ? { tagsAdded: added } : {}),
    };
    if (!before) {
      return { ...base, kind: "created", status: after.status };
    }
    const removed = before.tags.filter((tag) => !after.tags.includes(tag));
    const changed: TaskField[] = taskFields.filter((field) => {
      if (field === "children") {
        return parents.has(id);
      }
      if (field === "dependencies") {
        return edges.has(id);
      }
      if (field === "metadata" || field === "tags") {
        return (
          canonicalizeJson(after[field]) !== canonicalizeJson(before[field])
        );
      }
      return before[field] !== after[field];
    });
    return {
      ...base,
      changed,
      kind: "updated",
      ...(before.status === after.status ? {} : { status: after.status }),
      ...(removed.length ? { tagsRemoved: removed } : {}),
    };
  });
}

export interface TaskFilter {
  readonly tags?: readonly string[];
}
export function taskFilter({ tags }: TaskFilter) {
  if (
    tags !== undefined &&
    (!(Array.isArray(tags) && tags.length) ||
      tags.some((tag) => typeof tag !== "string"))
  ) {
    throw new TypeError("tags must be a nonempty list of strings");
  }
  const selected = tags ? new Set(tags) : undefined;
  return (data: Changes): Changes | undefined => {
    const tasks = legacy(data.tasks)
      ? taskChanges(data.tasks, data.dependencies)
      : data.tasks;
    const matching = selected
      ? tasks.filter(
          (delta) =>
            delta.kind !== "deleted" &&
            delta.tagsAdded?.some((tag) => selected.has(tag))
        )
      : tasks;
    return selected && !matching.length
      ? undefined
      : { ...data, tasks: matching };
  };
}

function legacy(
  tasks: readonly (TaskDelta | Transition)[]
): tasks is readonly Transition[] {
  return (
    tasks.length > 0 &&
    tasks.every((item) => "before" in item && "after" in item)
  );
}
