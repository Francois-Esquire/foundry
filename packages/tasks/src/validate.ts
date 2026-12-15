import {
  cloneMetadataPatch,
  type MetadataInput,
  type MetadataPatch,
  mergeMetadata,
} from "@foundry/lib/patch";
import type { Revision } from "@foundry/lib/revision";
import { TaskError } from "./errors";
import {
  type CreateTaskInput,
  MAX_BATCH_SIZE,
  type TaskToken,
  type TaskUpdateEntry,
} from "./operations";
import {
  type JsonObject,
  TASK_STATUSES,
  type TaskId,
  type TaskStatus,
  taskId,
} from "./schema";

const VALID_STATUSES: ReadonlySet<string> = new Set(TASK_STATUSES);

export interface ParsedCreateInput {
  readonly dependsOn: readonly string[];
  readonly description: string | null;
  readonly id?: TaskId;
  readonly key?: string;
  readonly metadata: JsonObject;
  readonly parentId?: string | null;
  readonly status: TaskStatus;
  readonly tags: readonly string[];
  readonly title: string;
}

export interface ParsedDependenciesPatch {
  readonly add: readonly TaskId[];
  readonly remove: readonly TaskId[];
}

export interface ParsedUpdateEntry {
  readonly dependsOn?: ParsedDependenciesPatch;
  readonly description?: string | null;
  readonly expectedRevision?: Revision;
  readonly id: TaskId;
  readonly metadata?: MetadataPatch;
  readonly parentId?: TaskId | null;
  readonly requireReady?: boolean;
  readonly status?: TaskStatus;
  readonly tags?: readonly string[];
  readonly title?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireTaskId(value: unknown, label = "id"): TaskId {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TaskError(
      "invalid_operation",
      `${label} must be a non-empty string`
    );
  }
  return taskId(value);
}

function requireParentId(value: unknown): TaskId | null {
  if (value === null) {
    return null;
  }
  return requireTaskId(value, "parentId");
}

function requireStatus(value: unknown): TaskStatus {
  if (typeof value !== "string" || !VALID_STATUSES.has(value)) {
    throw new TaskError(
      "invalid_status",
      `Invalid task status: ${String(value)}`
    );
  }
  return value as TaskStatus;
}

function requireTitle(value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TaskError("invalid_operation", "title must not be empty");
  }
  return value.trim();
}

function requireDescription(value: unknown): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== "string") {
    throw new TaskError(
      "invalid_operation",
      "description must be a string or null"
    );
  }
  return value;
}

function requireTags(value: unknown): readonly string[] {
  if (
    !(Array.isArray(value) && value.every((tag) => typeof tag === "string"))
  ) {
    throw new TaskError(
      "invalid_operation",
      "tags must be an array of strings"
    );
  }
  return [...new Set(value)];
}

function requireExpectedRevision(value: unknown): Revision {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new TaskError(
      "invalid_operation",
      "expectedRevision must be a positive integer"
    );
  }
  return value;
}

function requireIdList(value: unknown, label: string): readonly TaskId[] {
  if (!Array.isArray(value)) {
    throw new TaskError("invalid_operation", `${label} must be an array`);
  }
  return value.map((item) => requireTaskId(item, label));
}

function invalidMetadataError(error: unknown): TaskError {
  return new TaskError(
    "invalid_operation",
    `metadata: ${error instanceof Error ? error.message : String(error)}`,
    { cause: error }
  );
}

function parseCreateMetadata(value: unknown): JsonObject {
  if (value === undefined) {
    return {};
  }
  if (!isRecord(value)) {
    throw new TaskError("invalid_operation", "metadata must be a plain object");
  }
  try {
    return mergeMetadata<JsonObject>(value as MetadataInput, undefined, {
      label: "metadata",
    });
  } catch (error) {
    throw invalidMetadataError(error);
  }
}

function parseMetadataPatch(value: unknown): MetadataPatch {
  if (!isRecord(value)) {
    throw new TaskError("invalid_operation", "metadata must be a plain object");
  }
  try {
    return cloneMetadataPatch(value as MetadataPatch, { label: "metadata" });
  } catch (error) {
    throw invalidMetadataError(error);
  }
}

export function patchedMetadata(
  stored: JsonObject,
  patch: MetadataPatch
): JsonObject {
  try {
    return mergeMetadata<JsonObject>(stored, patch, { label: "metadata" });
  } catch (error) {
    throw invalidMetadataError(error);
  }
}

export function parseCreateBatch(
  inputs: readonly CreateTaskInput[]
): readonly ParsedCreateInput[] {
  if (inputs.length === 0) {
    throw new TaskError("invalid_operation", "empty create batch");
  }
  if (inputs.length > MAX_BATCH_SIZE) {
    throw new TaskError(
      "invalid_operation",
      `create batch exceeds maximum of ${MAX_BATCH_SIZE} tasks`
    );
  }
  return inputs.map(parseCreateInput);
}

function requireBatchKey(value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TaskError("invalid_operation", "batch key must not be empty");
  }
  return value;
}

function parseCreateInput(input: unknown): ParsedCreateInput {
  if (!isRecord(input)) {
    throw new TaskError("invalid_operation", "create input must be an object");
  }
  const id = input.id === undefined ? undefined : requireTaskId(input.id, "id");
  const key = input.key === undefined ? undefined : requireBatchKey(input.key);
  let parentId: string | null | undefined;
  if (input.parentId === null) {
    parentId = null;
  } else if (input.parentId !== undefined) {
    parentId = requireTaskId(input.parentId, "parentId");
  }
  const status =
    input.status === undefined ? "open" : requireStatus(input.status);
  const title = requireTitle(input.title);
  const description = requireDescription(input.description);
  const metadata = parseCreateMetadata(input.metadata);
  const tags = input.tags === undefined ? [] : requireTags(input.tags);
  const dependsOn =
    input.dependsOn === undefined
      ? []
      : requireIdList(input.dependsOn, "dependsOn");
  return {
    dependsOn,
    description,
    ...(id === undefined ? {} : { id }),
    ...(key === undefined ? {} : { key }),
    metadata,
    ...(parentId === undefined ? {} : { parentId }),
    status,
    tags,
    title,
  };
}

export function parseUpdateBatch(
  updates: readonly TaskUpdateEntry[]
): readonly ParsedUpdateEntry[] {
  if (updates.length === 0) {
    throw new TaskError("invalid_operation", "empty update batch");
  }
  if (updates.length > MAX_BATCH_SIZE) {
    throw new TaskError(
      "invalid_operation",
      `update batch exceeds maximum of ${MAX_BATCH_SIZE} updates`
    );
  }
  return updates.map(parseUpdateEntry);
}

export function parseSingleUpdate(
  id: unknown,
  patch: unknown
): ParsedUpdateEntry {
  if (!isRecord(patch)) {
    throw new TaskError("invalid_operation", "update patch must be an object");
  }
  return parseUpdateEntry({ ...patch, id });
}

export function parseDeleteArgs(
  id: unknown,
  token?: TaskToken
): { readonly expectedRevision?: Revision; readonly id: TaskId } {
  const targetId = requireTaskId(id, "id");
  if (token === undefined) {
    return { id: targetId };
  }
  if (!isRecord(token)) {
    throw new TaskError("invalid_operation", "delete token must be an object");
  }
  if (token.expectedRevision === undefined) {
    return { id: targetId };
  }
  return {
    expectedRevision: requireExpectedRevision(token.expectedRevision),
    id: targetId,
  };
}

function parseUpdateEntry(entry: unknown): ParsedUpdateEntry {
  if (!isRecord(entry)) {
    throw new TaskError("invalid_operation", "update entry must be an object");
  }
  const id = requireTaskId(entry.id, "id");
  const parsed: {
    dependsOn?: ParsedDependenciesPatch;
    description?: string | null;
    expectedRevision?: Revision;
    id: TaskId;
    metadata?: MetadataPatch;
    parentId?: TaskId | null;
    requireReady?: boolean;
    status?: TaskStatus;
    tags?: readonly string[];
    title?: string;
  } = { id };
  if (entry.expectedRevision !== undefined) {
    parsed.expectedRevision = requireExpectedRevision(entry.expectedRevision);
  }
  if (entry.parentId !== undefined) {
    parsed.parentId = requireParentId(entry.parentId);
  }
  if (entry.status !== undefined) {
    parsed.status = requireStatus(entry.status);
  }
  if (entry.title !== undefined) {
    parsed.title = requireTitle(entry.title);
  }
  if (entry.description !== undefined) {
    parsed.description = requireDescription(entry.description);
  }
  if (entry.metadata !== undefined) {
    parsed.metadata = parseMetadataPatch(entry.metadata);
  }
  if (entry.tags !== undefined) {
    parsed.tags = requireTags(entry.tags);
  }
  if (entry.requireReady !== undefined) {
    if (typeof entry.requireReady !== "boolean") {
      throw new TaskError(
        "invalid_operation",
        "requireReady must be a boolean"
      );
    }
    parsed.requireReady = entry.requireReady;
  }
  if (entry.dependsOn !== undefined) {
    parsed.dependsOn = parseDependenciesPatch(entry.dependsOn);
  }
  return parsed;
}

function parseDependenciesPatch(value: unknown): ParsedDependenciesPatch {
  if (!isRecord(value)) {
    throw new TaskError("invalid_operation", "dependsOn must be an object");
  }
  return {
    add:
      value.add === undefined ? [] : requireIdList(value.add, "dependsOn.add"),
    remove:
      value.remove === undefined
        ? []
        : requireIdList(value.remove, "dependsOn.remove"),
  };
}
