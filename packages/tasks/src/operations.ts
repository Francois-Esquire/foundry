import { z } from "zod";
import {
  type JsonObject,
  type TaskStatus,
  taskMetadataSchema,
  taskStatusSchema,
} from "./schema";

export interface CreateTaskInput {
  readonly dependsOn?: readonly string[];
  readonly description?: string | null;
  readonly id?: string;
  readonly key?: string;
  readonly metadata?: JsonObject;
  readonly parentId?: string | null;
  readonly status?: TaskStatus;
  readonly tags?: readonly string[];
  readonly title: string;
}

export interface TaskDependenciesPatch {
  readonly add?: readonly string[];
  readonly remove?: readonly string[];
}

export interface TaskUpdatePatch {
  readonly dependsOn?: TaskDependenciesPatch;
  readonly description?: string | null;
  readonly expectedUpdatedAt?: string;
  readonly metadata?: JsonObject;
  readonly parentId?: string | null;
  readonly requireReady?: boolean;
  readonly status?: TaskStatus;
  readonly tags?: readonly string[];
  readonly title?: string;
}

export interface TaskUpdateEntry extends TaskUpdatePatch {
  readonly id: string;
}

export interface TaskToken {
  readonly expectedUpdatedAt?: string;
}

export interface StartOptions extends TaskToken {
  readonly requireReady?: boolean;
}

export const MAX_BATCH_SIZE = 100;

const nonEmpty = z.string().min(1);
const tagsSchema = z.array(z.string()).readonly();
const idListSchema = z.array(nonEmpty).readonly();

export const createTaskInputSchema: z.ZodType<
  CreateTaskInput,
  CreateTaskInput
> = z.strictObject({
  dependsOn: idListSchema.optional(),
  description: z.string().nullable().optional(),
  id: nonEmpty.optional(),
  key: nonEmpty.optional(),
  metadata: taskMetadataSchema.optional(),
  parentId: nonEmpty.nullable().optional(),
  status: taskStatusSchema.optional(),
  tags: tagsSchema.optional(),
  title: nonEmpty,
});

export const createTasksInputSchema: z.ZodType<
  readonly CreateTaskInput[],
  readonly CreateTaskInput[]
> = z.array(createTaskInputSchema).min(1).max(MAX_BATCH_SIZE);

export const taskDependenciesPatchSchema: z.ZodType<
  TaskDependenciesPatch,
  TaskDependenciesPatch
> = z.strictObject({
  add: idListSchema.optional(),
  remove: idListSchema.optional(),
});

const taskUpdatePatchShape = {
  dependsOn: taskDependenciesPatchSchema.optional(),
  description: z.string().nullable().optional(),
  expectedUpdatedAt: z.iso.datetime().optional(),
  metadata: taskMetadataSchema.optional(),
  parentId: nonEmpty.nullable().optional(),
  requireReady: z.boolean().optional(),
  status: taskStatusSchema.optional(),
  tags: tagsSchema.optional(),
  title: nonEmpty.optional(),
};

export const taskUpdatePatchSchema: z.ZodType<
  TaskUpdatePatch,
  TaskUpdatePatch
> = z.strictObject(taskUpdatePatchShape);

export const taskUpdateEntrySchema: z.ZodType<
  TaskUpdateEntry,
  TaskUpdateEntry
> = z.strictObject({
  id: nonEmpty,
  ...taskUpdatePatchShape,
});

export const taskUpdateBatchSchema: z.ZodType<
  readonly TaskUpdateEntry[],
  readonly TaskUpdateEntry[]
> = z.array(taskUpdateEntrySchema).min(1).max(MAX_BATCH_SIZE);
