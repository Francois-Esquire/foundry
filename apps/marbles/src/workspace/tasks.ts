import type { Tasks } from "@foundry/tasks";
import {
  createTasksInputSchema,
  depthOptionsSchema,
  readyQuerySchema,
  TaskError,
  TaskNotFoundError,
  taskQuerySchema,
  taskUpdateBatchSchema,
} from "@foundry/tasks";
import { z } from "zod";

import type {
  TaskCommand,
  TaskCommandKind,
  TaskCommandResult,
  TaskOutcome,
  TaskRefusal,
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

export function taskRefusal(error: TaskError): TaskRefusal {
  return { code: error.code, message: error.message };
}

export async function taskOutcome<K extends TaskCommandKind>(
  work: Promise<TaskCommandResult<K>>
): Promise<TaskOutcome<K>> {
  try {
    return { result: await work };
  } catch (error) {
    if (error instanceof TaskError) {
      return { refusal: taskRefusal(error) };
    }
    throw error;
  }
}

export const taskCommandSchema: z.ZodType<TaskCommand> = z.discriminatedUnion(
  "kind",
  [
    z.strictObject({
      kind: z.literal("create"),
      tasks: createTasksInputSchema,
    }),
    z.strictObject({
      id: z.string().min(1),
      kind: z.literal("dependencies"),
    }),
    depthOptionsSchema.extend({
      id: z.string().min(1),
      kind: z.literal("get"),
    }),
    depthOptionsSchema.extend({
      id: z.string().min(1),
      kind: z.literal("inspect"),
    }),
    z.strictObject({ kind: z.literal("list"), query: taskQuerySchema }),
    z.strictObject({ kind: z.literal("ready"), query: readyQuerySchema }),
    z.strictObject({
      expectedRevision: z.int().min(1).optional(),
      id: z.string().min(1),
      kind: z.literal("remove"),
    }),
    z.strictObject({
      kind: z.literal("update"),
      updates: taskUpdateBatchSchema,
    }),
  ]
);
