import { TaskNotFoundError, type Tasks } from "@foundry/tasks";

import type {
  TaskCommand,
  TaskCommandKind,
  TaskCommandResult,
} from "~/model/tasks";

const RUN: {
  readonly [K in TaskCommandKind]: (
    tasks: Tasks,
    command: TaskCommand<K>
  ) => Promise<TaskCommandResult<K>>;
} = {
  create: (tasks, { tasks: inputs }) => tasks.create(inputs),
  dependencies: (tasks, { id }) => tasks.dependencies(id),
  get: async (tasks, { depth, id }) => {
    const task = await tasks.get(id, depth === undefined ? {} : { depth });
    if (task === null) {
      throw new TaskNotFoundError(id);
    }
    return task;
  },
  inspect: async (tasks, { depth, id }) => {
    const task = await tasks.getWithRelations(
      id,
      depth === undefined ? {} : { depth }
    );
    if (task === null) {
      throw new TaskNotFoundError(id);
    }
    return task;
  },
  list: (tasks, { query }) => tasks.list(query),
  ready: (tasks, { query }) => tasks.ready(query),
  remove: async (tasks, { expectedRevision, id }) => {
    await tasks.delete(
      id,
      expectedRevision === undefined ? undefined : { expectedRevision }
    );
    return { id };
  },
  update: (tasks, { updates }) => tasks.update(updates),
};

export function runTaskCommand<K extends TaskCommandKind>(
  tasks: Tasks,
  command: TaskCommand<K>
): Promise<TaskCommandResult<K>> {
  const run: (
    tasks: Tasks,
    command: TaskCommand<K>
  ) => Promise<TaskCommandResult<K>> = RUN[command.kind];
  return run(tasks, command);
}
