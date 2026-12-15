import { storableText } from "@foundry/lib/sqlite";
import { TaskConflictError } from "../errors";
import type { Task, TaskStoreWrite } from "../schema";
import { depthOfPath } from "../schema";
import type { TaskStoreListQuery } from "./index";

const MAX_INLINE_METADATA_ENTRIES = 16;

export function hydrateTask<T extends Omit<Task, "depth">>(row: T): Task {
  return {
    ...row,
    depth: depthOfPath(row.path),
  };
}

export function unstorableField(
  write: TaskStoreWrite,
  taskTextFields: readonly string[],
  dependencyTextFields: readonly string[]
): string | undefined {
  const puts = [
    ["putTasks", write.putTasks ?? [], taskTextFields],
    ["putDependencies", write.putDependencies ?? [], dependencyTextFields],
  ] as const;
  for (const [list, records, fields] of puts) {
    for (const [index, record] of records.entries()) {
      const values: Readonly<Record<string, unknown>> = record;
      const field = fields.find((name) => {
        const value = values[name];
        return typeof value === "string" && !storableText(value);
      });
      if (field !== undefined) {
        return `${list}[${index}].${field}`;
      }
    }
  }
  return undefined;
}

export function sqliteConflictError(
  error: unknown
): TaskConflictError | undefined {
  const codes = new Set<string>();
  const messages: string[] = [];
  const seen = new Set<unknown>();
  for (
    let current: unknown = error;
    current instanceof Error && !seen.has(current);
    current = current.cause
  ) {
    seen.add(current);
    if ("code" in current && typeof current.code === "string") {
      codes.add(current.code);
    }
    if (current.message.length > 0) {
      messages.push(current.message);
    }
  }
  const combined = messages.join("\n");
  const isUnique =
    codes.has("SQLITE_CONSTRAINT_UNIQUE") ||
    codes.has("SQLITE_CONSTRAINT_PRIMARYKEY") ||
    combined.includes("UNIQUE constraint failed") ||
    combined.includes("PRIMARY KEY constraint failed");
  if (!isUnique) {
    return undefined;
  }
  const isPath =
    combined.includes("tasks.scope, tasks.path") ||
    combined.includes("tasks_scope_path");
  return new TaskConflictError(
    isPath
      ? "Task path conflict in scope"
      : "Task uniqueness constraint conflict",
    {
      cause: error,
      conflict: isPath ? "path" : "id",
    }
  );
}

export function maxInlineMetadataEntries(
  scope: string | undefined,
  query: TaskStoreListQuery,
  pathParamCount: number,
  maxParameters: number
): number {
  const baseParams =
    (scope === undefined ? 0 : 1) +
    (query.status === undefined ? 0 : 1) +
    (query.parentId !== undefined && query.parentId !== null ? 1 : 0) +
    pathParamCount;
  const paramsPerEntry = scope === undefined ? 2 : 3;
  return Math.min(
    MAX_INLINE_METADATA_ENTRIES,
    Math.floor((maxParameters - baseParams) / paramsPerEntry)
  );
}

export function isStorableListQuery(query: TaskStoreListQuery): boolean {
  if (query.scope !== undefined && !storableText(query.scope)) {
    return false;
  }
  if (query.status !== undefined && !storableText(query.status)) {
    return false;
  }
  if (
    query.parentId !== undefined &&
    query.parentId !== null &&
    !storableText(query.parentId)
  ) {
    return false;
  }
  if (query.pathPrefix !== undefined && !storableText(query.pathPrefix)) {
    return false;
  }
  return true;
}

export function nextPathPrefix(prefix: string): string | undefined {
  const last = prefix.charCodeAt(prefix.length - 1);
  if (last >= 0xff_ff) {
    return undefined;
  }
  return `${prefix.slice(0, -1)}${String.fromCharCode(last + 1)}`;
}
