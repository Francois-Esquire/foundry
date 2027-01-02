import type { JsonValue } from "@foundry/lib/json";
import {
  cloneMetadataPatch,
  type MetadataInput,
  type MetadataPatch,
} from "@foundry/lib/patch";
import { plainJson } from "@foundry/lib/plain-json";
import type { Revision } from "@foundry/lib/revision";
import type { Timestamp } from "@foundry/lib/time";
import { z } from "zod";

export type TaskId = string & { readonly __brand: "TaskId" };

const taskIdSchema = z.string().min(1) as unknown as z.ZodType<TaskId, string>;

export const TASK_PATH_SEGMENT_WIDTH = 6;
export const MAX_TASK_PATH_SEGMENT = 36 ** TASK_PATH_SEGMENT_WIDTH - 1;
export const MAX_TASK_DEPTH = 64;

const TASK_PATH_PATTERN =
  /^(?:00000[1-9a-z]|0000[1-9a-z][0-9a-z]|000[1-9a-z][0-9a-z]{2}|00[1-9a-z][0-9a-z]{3}|0[1-9a-z][0-9a-z]{4}|[1-9a-z][0-9a-z]{5})+$/;

export const taskPathSchema = z.string().regex(TASK_PATH_PATTERN);

export function depthOfPath(path: string): number {
  return path.length / TASK_PATH_SEGMENT_WIDTH - 1;
}

export const TASK_STATUSES = [
  "open",
  "active",
  "completed",
  "cancelled",
] as const;
export const taskStatusSchema = z.enum(TASK_STATUSES);
export type TaskStatus = z.infer<typeof taskStatusSchema>;

export interface JsonObject {
  readonly [key: string]: JsonValue;
}

const STRICT_JSON_OPTIONS = {
  forbidAccessors: true,
  forbidProto: true,
} as const;

const METADATA_INPUT_JSON_OPTIONS = {
  forbidAccessors: true,
  forbidProto: true,
  omitUndefined: true,
} as const;

export const taskMetadataSchema = z.preprocess(
  (value, context) => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      return value;
    }
    try {
      return plainJson("metadata", value, STRICT_JSON_OPTIONS);
    } catch (error) {
      context.addIssue({
        code: "custom",
        message: error instanceof Error ? error.message : String(error),
      });
      return {};
    }
  },
  z.record(z.string(), z.json())
) as z.ZodType<JsonObject, JsonObject>;

export const taskMetadataInputSchema = z.preprocess(
  (value, context) => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      return value;
    }
    try {
      return plainJson("metadata", value, METADATA_INPUT_JSON_OPTIONS);
    } catch (error) {
      context.addIssue({
        code: "custom",
        message: error instanceof Error ? error.message : String(error),
      });
      return {};
    }
  },
  z.record(z.string(), z.json())
) as unknown as z.ZodType<JsonObject, MetadataInput>;

export const taskMetadataPatchSchema = z.preprocess(
  (value, context) => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      return value;
    }
    try {
      return cloneMetadataPatch(value, { label: "metadata" });
    } catch (error) {
      context.addIssue({
        code: "custom",
        message: error instanceof Error ? error.message : String(error),
      });
      return {};
    }
  },
  z.record(z.string(), z.json())
) as unknown as z.ZodType<MetadataPatch, MetadataPatch>;

export const DEFAULT_TASK_SCOPE = "default";

const timestampSchema = z.int().min(0) as z.ZodType<Timestamp, Timestamp>;
const revisionSchema = z.int().min(1) as z.ZodType<Revision, Revision>;

export const taskObjectSchema = z.strictObject({
  createdAt: timestampSchema,
  depth: z.int().min(0),
  description: z.string().nullable(),
  id: taskIdSchema,
  metadata: taskMetadataSchema,
  parentId: taskIdSchema.nullable(),
  path: taskPathSchema,
  revision: revisionSchema,
  scope: z.string().min(1),
  settledAt: timestampSchema.nullable(),
  status: taskStatusSchema,
  tags: z.array(z.string()).readonly(),
  title: z.string().min(1),
  updatedAt: timestampSchema,
});

export const taskSchema = taskObjectSchema.refine(
  (task) => task.depth === depthOfPath(task.path),
  {
    message: "depth must match path",
    path: ["depth"],
  }
);
export type Task = Readonly<z.infer<typeof taskSchema>>;

const storedTask = taskSchema.readonly();

const taskDependencySchema = z
  .strictObject({ dependsOnId: taskIdSchema, taskId: taskIdSchema })
  .readonly();
export type TaskDependency = z.infer<typeof taskDependencySchema>;

const dependencies = z.array(taskDependencySchema).readonly();

export const taskFields = [
  "title",
  "description",
  "metadata",
  "tags",
  "status",
  "settledAt",
  "parentId",
  "path",
  "depth",
  "scope",
  "children",
  "dependencies",
] as const;
export type TaskField = (typeof taskFields)[number];
const gained = { tagsAdded: z.array(z.string()).readonly().exactOptional() };
const identity = { id: taskIdSchema, revision: revisionSchema };
const taskDeltaSchema = z
  .discriminatedUnion("kind", [
    z.strictObject({
      ...identity,
      ...gained,
      kind: z.literal("created"),
      status: taskStatusSchema,
    }),
    z.strictObject({
      ...identity,
      ...gained,
      changed: z.array(z.enum(taskFields)).readonly(),
      kind: z.literal("updated"),
      status: taskStatusSchema.exactOptional(),
      tagsRemoved: z.array(z.string()).readonly().exactOptional(),
    }),
    z.strictObject({ id: taskIdSchema, kind: z.literal("deleted") }),
  ])
  .readonly();
export type TaskDelta = z.infer<typeof taskDeltaSchema>;

const taskEventSchema = z
  .strictObject({
    at: z.iso.datetime(),
    dependencies: z
      .strictObject({ added: dependencies, removed: dependencies })
      .readonly(),
    id: z.string().min(1),
    tasks: z.array(taskDeltaSchema).readonly(),
    type: z.literal("tasks.changed"),
  })
  .readonly();
export type TaskEvent = z.infer<typeof taskEventSchema>;

const taskSnapshotSchema = z
  .strictObject({ dependencies, tasks: z.array(storedTask).readonly() })
  .readonly();
export type TaskSnapshot = z.infer<typeof taskSnapshotSchema>;

const taskStoreWriteSchema = z
  .strictObject({
    deleteDependencies: dependencies.exactOptional(),
    deleteTasks: z.array(taskIdSchema).readonly().exactOptional(),
    events: z.array(taskEventSchema).readonly().exactOptional(),
    expectedRevisions: z
      .record(z.string(), revisionSchema.nullable())
      .readonly()
      .exactOptional(),
    putDependencies: dependencies.exactOptional(),
    putTasks: z.array(storedTask).readonly().exactOptional(),
  })
  .readonly();
export type TaskStoreWrite = Omit<
  z.infer<typeof taskStoreWriteSchema>,
  "expectedRevisions"
> & {
  readonly expectedRevisions?: Readonly<Record<TaskId, Revision | null>>;
};

export function taskId(value: string): TaskId {
  return value as TaskId;
}

export function edgeKey(edge: TaskDependency): string {
  return JSON.stringify([edge.taskId, edge.dependsOnId]);
}
