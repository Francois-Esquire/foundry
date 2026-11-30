import type { FileKind } from "@foundry/lib/file-classification";
import type { Revision } from "@foundry/lib/revision";
import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
} from "drizzle-orm/sqlite-core";
import type { WorkspaceEntry, WorkspaceEntryId, WorkspaceId } from "../schema";

export const workspaces = sqliteTable(
  "workspaces",
  {
    createdAt: integer("created_at").notNull(),
    id: text("id").$type<WorkspaceId>().notNull(),
    lastReconciledAt: integer("last_reconciled_at").notNull(),
    name: text("name").notNull(),
    revision: integer("revision").$type<Revision>().notNull(),
    scope: text("scope").notNull(),
    sourceId: text("source_id"),
    sourceKind: text("source_kind").notNull(),
    sourcePath: text("source_path").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.scope, table.id] }),
    index("workspaces_scope_created").on(
      table.scope,
      table.createdAt,
      table.id
    ),
    index("workspaces_scope_source_path").on(
      table.scope,
      table.sourcePath,
      table.createdAt,
      table.id
    ),
    index("workspaces_scope_source_id").on(
      table.scope,
      table.sourceId,
      table.createdAt,
      table.id
    ),
  ]
);

export const workspaceEntries = sqliteTable(
  "workspace_entries",
  {
    bytes: integer("bytes"),
    createdAt: integer("created_at").notNull(),
    digest: text("digest"),
    extension: text("extension"),
    id: text("id").$type<WorkspaceEntryId>().notNull(),
    kind: text("kind").$type<FileKind>(),
    mime: text("mime"),
    name: text("name").notNull(),
    path: text("path").notNull(),
    scope: text("scope").notNull(),
    target: text("target"),
    type: text("type").$type<WorkspaceEntry["type"]>().notNull(),
    updatedAt: integer("updated_at").notNull(),
    workspaceId: text("workspace_id").$type<WorkspaceId>().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.scope, table.workspaceId, table.id] }),
    index("workspace_entries_scope_workspace_path").on(
      table.scope,
      table.workspaceId,
      table.path,
      table.id
    ),
    index("workspace_entries_scope_workspace_type_path").on(
      table.scope,
      table.workspaceId,
      table.type,
      table.path,
      table.id
    ),
  ]
);
