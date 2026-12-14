import type { PageInput } from "@foundry/core/pagination";
import { canonicalizeJson } from "@foundry/lib/json";
import { z } from "zod";
import type { JsonObject, Task, TaskId, TaskStatus } from "./schema";
import {
  depthOfPath,
  taskId,
  taskMetadataSchema,
  taskObjectSchema,
  taskSchema,
  taskStatusSchema,
} from "./schema";

export interface TaskNode extends Task {
  readonly subtasks?: readonly TaskNode[];
}

export interface DepthOptions {
  readonly depth?: number;
}

export interface TagQuery {
  readonly all?: readonly string[];
  readonly any?: readonly string[];
}

export type MetadataQuery = JsonObject;

export interface TaskQuery extends PageInput<number>, DepthOptions {
  readonly metadata?: MetadataQuery;
  readonly parentId?: TaskId | null;
  readonly status?: TaskStatus;
  readonly tags?: TagQuery;
}

export interface ReadyQuery extends PageInput<number> {
  readonly metadata?: MetadataQuery;
  readonly tags?: TagQuery;
}

export interface TaskRelations {
  readonly dependents: readonly Task[];
  readonly dependsOn: readonly Task[];
}

const taskIdInput = z.string().min(1).transform(taskId);
const tagsSchema = z.array(z.string()).readonly();

const tagQuerySchema = z.strictObject({
  all: tagsSchema.optional(),
  any: tagsSchema.optional(),
});

const pageInput = {
  cursor: z.int().min(0).optional(),
  limit: z.int().min(1).optional(),
};

const depth = { depth: z.int().min(0).optional() };

export const depthOptionsSchema = z.strictObject(depth);

export const taskQuerySchema = z.strictObject({
  ...pageInput,
  ...depth,
  metadata: taskMetadataSchema.optional(),
  parentId: taskIdInput.nullable().optional(),
  status: taskStatusSchema.optional(),
  tags: tagQuerySchema.optional(),
});

export const readyQuerySchema = z.strictObject({
  ...pageInput,
  metadata: taskMetadataSchema.optional(),
  tags: tagQuerySchema.optional(),
});

export const taskNodeSchema: z.ZodType<TaskNode> = taskObjectSchema
  .extend({
    get subtasks(): z.ZodOptional<z.ZodArray<z.ZodType<TaskNode>>> {
      return z.array(taskNodeSchema).optional();
    },
  })
  .refine((task) => task.depth === depthOfPath(task.path), {
    message: "depth must match path",
    path: ["depth"],
  });

export const taskPageSchema = z.strictObject({
  items: z.array(taskNodeSchema),
  nextCursor: z.int().min(0).optional(),
  total: z.int().min(0).optional(),
});

export const taskRelationsSchema = z.strictObject({
  dependents: z.array(taskSchema),
  dependsOn: z.array(taskSchema),
});

type ChildrenIndex = ReadonlyMap<TaskId, readonly Task[]>;

const MAX_DEPTH = 64;

function compareCreation(a: Task, b: Task): number {
  return a.createdAt - b.createdAt;
}

export function ordered(tasks: readonly Task[]): Task[] {
  return [...tasks].sort(compareCreation);
}

export function hasTags(task: Task, query: TagQuery | undefined): boolean {
  const all = query?.all ?? [];
  const any = query?.any ?? [];
  return (
    all.every((tag) => task.tags.includes(tag)) &&
    (any.length === 0 || any.some((tag) => task.tags.includes(tag)))
  );
}

export function metadataQueryEntries(
  query: MetadataQuery | undefined
): readonly (readonly [string, string])[] | null {
  if (query === undefined) {
    return [];
  }
  const entries: [string, string][] = [];
  for (const [key, value] of Object.entries(query)) {
    try {
      entries.push([key, canonicalizeJson(value)]);
    } catch {
      return null;
    }
  }
  return entries;
}

export function hasMetadata(
  task: Task,
  query: MetadataQuery | undefined
): boolean {
  const entries = metadataQueryEntries(query);
  if (entries === null) {
    return false;
  }
  for (const [key, expected] of entries) {
    if (!Object.hasOwn(task.metadata, key)) {
      return false;
    }
    try {
      if (canonicalizeJson(task.metadata[key]) !== expected) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

export function requireDepth(value: number | undefined): number {
  if (value === undefined) {
    return 0;
  }
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_DEPTH) {
    throw new RangeError(
      `depth must be a non-negative integer at most ${MAX_DEPTH}`
    );
  }
  return value;
}

export function childrenOf(tasks: readonly Task[]): ChildrenIndex {
  const index = new Map<TaskId, Task[]>();
  for (const task of ordered(tasks)) {
    if (task.parentId === null) {
      continue;
    }
    const siblings = index.get(task.parentId) ?? [];
    siblings.push(task);
    index.set(task.parentId, siblings);
  }
  return index;
}

export function expand(
  task: Task,
  level: number,
  index: ChildrenIndex,
  seen: ReadonlySet<TaskId> = new Set([task.id])
): TaskNode {
  if (level === 0) {
    return task;
  }
  const children = (index.get(task.id) ?? []).filter(
    (child) => !seen.has(child.id)
  );
  return {
    ...task,
    subtasks: children.map((child) => {
      const branch = new Set(seen);
      branch.add(child.id);
      return expand(child, level - 1, index, branch);
    }),
  };
}

export function expandAll(
  tasks: readonly Task[],
  level: number,
  index: ChildrenIndex
): readonly TaskNode[] {
  return tasks.map((task) => expand(task, level, index));
}
