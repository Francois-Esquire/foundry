import type { Revision } from "@foundry/lib/revision";
import type { Timestamp } from "@foundry/lib/time";
import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import type { JsonObject, TaskId } from "../schema";
import { TASK_STATUSES } from "../schema";

export const tasks = sqliteTable(
  "tasks",
  {
    createdAt: integer("created_at").$type<Timestamp>().notNull(),
    description: text("description"),
    id: text("id").$type<TaskId>().notNull(),
    metadata: text("metadata", { mode: "json" }).$type<JsonObject>().notNull(),
    parentId: text("parent_id").$type<TaskId>(),
    path: text("path").notNull(),
    position: integer("position").notNull(),
    revision: integer("revision").$type<Revision>().notNull(),
    scope: text("scope").notNull(),
    settledAt: integer("settled_at").$type<Timestamp>(),
    status: text("status", { enum: TASK_STATUSES }).notNull(),
    tags: text("tags", { mode: "json" }).$type<readonly string[]>().notNull(),
    title: text("title").notNull(),
    updatedAt: integer("updated_at").$type<Timestamp>().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.id] }),
    index("tasks_scope_position").on(table.scope, table.position),
    index("tasks_scope_parent").on(table.scope, table.parentId),
    uniqueIndex("tasks_scope_path").on(table.scope, table.path),
    index("tasks_scope_status").on(table.scope, table.status),
    index("tasks_parent").on(table.parentId),
  ]
);

export const taskDependencies = sqliteTable(
  "task_dependencies",
  {
    dependsOnId: text("depends_on_id").$type<TaskId>().notNull(),
    position: integer("position").notNull(),
    scope: text("scope").notNull(),
    taskId: text("task_id").$type<TaskId>().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.scope, table.taskId, table.dependsOnId] }),
    index("task_dependencies_scope_position").on(table.scope, table.position),
    index("task_dependencies_scope_depends_on").on(
      table.scope,
      table.dependsOnId
    ),
    index("task_dependencies_task").on(table.taskId),
    index("task_dependencies_depends_on").on(table.dependsOnId),
  ]
);

export const taskMetadata = sqliteTable(
  "task_metadata",
  {
    key: text("key").notNull(),
    scope: text("scope").notNull(),
    taskId: text("task_id").$type<TaskId>().notNull(),
    value: text("value").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.taskId, table.key] }),
    index("task_metadata_scope_key_value").on(
      table.scope,
      table.key,
      table.value,
      table.taskId
    ),
    index("task_metadata_key_value").on(table.key, table.value, table.taskId),
  ]
);

export const taskTables = [tasks, taskDependencies, taskMetadata] as const;
