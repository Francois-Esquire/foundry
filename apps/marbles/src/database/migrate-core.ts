import { sql } from "drizzle-orm";
import { BUNDLED_MIGRATIONS } from "~/database/migrations/bundled";
import type { StoreDatabase } from "~/database/types";

export const APPLIED = "__drizzle_migrations";

export interface ShippedMigration {
  readonly hash: string;
  readonly sql: readonly string[];
  readonly tag: string;
  readonly when: number;
}

export type SchemaState =
  | { readonly kind: "empty" }
  | { readonly kind: "current" }
  | { readonly kind: "behind"; readonly missing: readonly ShippedMigration[] };

export class IncompatibleDatabaseError extends Error {
  override readonly name = "IncompatibleDatabaseError";
}

export async function schemaState(
  database: StoreDatabase,
  shipped: readonly ShippedMigration[],
  file: string
): Promise<SchemaState> {
  const applied = (await appliedMigrations(database)) ?? [];
  for (const [index, migration] of applied.entries()) {
    const expected = shipped[index];
    if (expected === undefined) {
      throw new IncompatibleDatabaseError(
        `the Marbles database at ${file} has ${String(applied.length - shipped.length)} migration(s) this Marbles does not ship, the first made ${stamp(migration.when)}; it was migrated by a newer Marbles, so upgrade this one to open it`
      );
    }
    if (migration.hash !== expected.hash || migration.when !== expected.when) {
      throw new IncompatibleDatabaseError(
        `the Marbles database at ${file} differs from this Marbles at migration ${String(index + 1)}: it applied one made ${stamp(migration.when)} (hash ${migration.hash.slice(0, 12)}), where this Marbles ships ${expected.tag}, made ${stamp(expected.when)} (hash ${expected.hash.slice(0, 12)})`
      );
    }
  }
  if (applied.length === shipped.length) {
    return { kind: "current" };
  }
  return applied.length === 0
    ? { kind: "empty" }
    : { kind: "behind", missing: shipped.slice(applied.length) };
}

export interface ApplyMigrationsOptions {
  readonly exportHostFiles?: (tx: StoreDatabase) => Promise<void>;
  readonly file?: string;
  readonly foreignKeys?: (enabled: boolean) => Promise<void>;
  readonly shipped?: readonly ShippedMigration[];
}

export async function applyMigrations(
  database: StoreDatabase,
  options: ApplyMigrationsOptions = {}
): Promise<void> {
  const shipped = options.shipped ?? BUNDLED_MIGRATIONS;
  const file = options.file ?? "this store";
  if ((await schemaState(database, shipped, file)).kind === "current") {
    return;
  }
  const foreignKeys =
    options.foreignKeys ?? ((enabled) => pragmaForeignKeys(database, enabled));
  await foreignKeys(false);
  try {
    await database.transaction(async (tx) => {
      await tx.run(
        sql`CREATE TABLE IF NOT EXISTS ${sql.identifier(APPLIED)} (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at numeric)`
      );
      const state = await schemaState(tx, shipped, file);
      if (state.kind === "current") {
        return;
      }
      for (const migration of state.kind === "empty"
        ? shipped
        : state.missing) {
        if (state.kind === "behind") {
          await exportBeforeDrop(tx, migration, options);
        }
        for (const statement of migration.sql) {
          if (UNIQUE_TASKS_SCOPE_PATH.test(statement)) {
            await repairDuplicateTaskPaths(tx);
          }
          await tx.run(sql.raw(statement));
        }
        await tx.run(
          sql`INSERT INTO ${sql.identifier(APPLIED)} (hash, created_at) VALUES (${migration.hash}, ${migration.when})`
        );
      }
      const violations = await tx.values(sql`PRAGMA foreign_key_check`);
      if (violations.length > 0) {
        throw new Error(
          `migrating the Marbles database left ${String(violations.length)} foreign key violation(s)`
        );
      }
    });
  } finally {
    await foreignKeys(true);
  }
}

async function exportBeforeDrop(
  tx: StoreDatabase,
  migration: ShippedMigration,
  options: ApplyMigrationsOptions
): Promise<void> {
  if (
    !migration.sql.some((statement) =>
      statement.includes("DROP TABLE `marbles_workspaces`")
    )
  ) {
    return;
  }
  if (!options.exportHostFiles) {
    throw new IncompatibleDatabaseError(
      "Use the Marbles host to export existing state before upgrading this database"
    );
  }
  await options.exportHostFiles(tx);
}

async function pragmaForeignKeys(
  database: StoreDatabase,
  enabled: boolean
): Promise<void> {
  await database.run(
    sql.raw(`PRAGMA foreign_keys = ${enabled ? "ON" : "OFF"}`)
  );
}

interface AppliedMigration {
  readonly hash: string;
  readonly when: number;
}

async function appliedMigrations(
  database: StoreDatabase
): Promise<readonly AppliedMigration[] | undefined> {
  const [table] = await database.values(
    sql`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ${APPLIED}`
  );
  if (table === undefined) {
    return;
  }
  const rows = await database.values<[string, number]>(
    sql`SELECT hash, created_at FROM ${sql.identifier(APPLIED)} ORDER BY rowid`
  );
  return rows.map((row) => ({ hash: String(row[0]), when: Number(row[1]) }));
}

const UNIQUE_TASKS_SCOPE_PATH =
  /create\s+unique\s+index\s+(?:if\s+not\s+exists\s+)?(?:[`"[\w]+[`"\]]?\s+)?on\s+[`"[]?tasks[`"\]]?\s*\(\s*[`"[]?scope[`"\]]?\s*,\s*[`"[]?path[`"\]]?\s*\)/i;
const PATH_SEGMENT_WIDTH = 6;
const MAX_PATH_SEGMENT = 36 ** PATH_SEGMENT_WIDTH - 1;
const PATH_SEGMENT_RE = /^[0-9a-z]{6}$/;

interface TaskPathRow {
  readonly id: string;
  readonly parentId: string | null;
  readonly path: string;
}

function parseSegment(segment: string): number {
  if (!PATH_SEGMENT_RE.test(segment)) {
    return 0;
  }
  const value = Number.parseInt(segment, 36);
  return Number.isSafeInteger(value) && value >= 1 && value <= MAX_PATH_SEGMENT
    ? value
    : 0;
}

function formatSegment(value: number): string {
  return value.toString(36).padStart(PATH_SEGMENT_WIDTH, "0");
}

function allocateNextPath(
  prefix: string,
  allocated: ReadonlySet<string>,
  reserved: ReadonlySet<string>,
  hint: number
): { readonly nextHint: number; readonly path: string } {
  const start = hint >= 1 && hint <= MAX_PATH_SEGMENT ? hint : 1;
  for (let candidate = start; candidate <= MAX_PATH_SEGMENT; candidate += 1) {
    const path = `${prefix}${formatSegment(candidate)}`;
    if (!(allocated.has(path) || reserved.has(path))) {
      return { nextHint: candidate + 1, path };
    }
  }
  for (let candidate = 1; candidate < start; candidate += 1) {
    const path = `${prefix}${formatSegment(candidate)}`;
    if (!(allocated.has(path) || reserved.has(path))) {
      return { nextHint: candidate + 1, path };
    }
  }
  throw new Error(
    `cannot repair duplicate task paths under prefix "${prefix}": segment space exhausted`
  );
}

function desiredPathFor(
  row: TaskPathRow,
  parentOldPath: string | undefined,
  parentNewPath: string
): string {
  if (parentNewPath === "") {
    return row.path;
  }
  if (
    parentOldPath !== undefined &&
    row.path.startsWith(parentOldPath) &&
    row.path.length > parentOldPath.length
  ) {
    return `${parentNewPath}${row.path.slice(parentOldPath.length)}`;
  }
  const suffix =
    row.path.length >= PATH_SEGMENT_WIDTH
      ? row.path.slice(-PATH_SEGMENT_WIDTH)
      : formatSegment(1);
  return `${parentNewPath}${suffix}`;
}

function repairScopeTaskPaths(
  rows: readonly TaskPathRow[]
): readonly { readonly id: string; readonly path: string }[] {
  const byId = new Map(rows.map((row) => [row.id, row] as const));
  const childrenByParent = new Map<string | null, TaskPathRow[]>();
  for (const row of rows) {
    const key =
      row.parentId !== null && byId.has(row.parentId) ? row.parentId : null;
    const list = childrenByParent.get(key) ?? [];
    list.push(row);
    childrenByParent.set(key, list);
  }
  const reserved = new Set(rows.map((row) => row.path));
  const allocated = new Set<string>();
  const finalPaths = new Map<string, string>();
  const updates: { readonly id: string; readonly path: string }[] = [];
  const nextHintByPrefix = new Map<string, number>();

  const maxSegmentForPrefix = (
    siblings: readonly TaskPathRow[],
    prefix: string,
    parentOldPath: string | undefined
  ): number => {
    const cached = nextHintByPrefix.get(prefix);
    if (cached !== undefined) {
      return cached;
    }
    let max = 0;
    for (const sibling of siblings) {
      const candidate = desiredPathFor(sibling, parentOldPath, prefix);
      if (
        candidate.startsWith(prefix) &&
        candidate.length === prefix.length + PATH_SEGMENT_WIDTH
      ) {
        max = Math.max(max, parseSegment(candidate.slice(prefix.length)));
      }
    }
    return max + 1;
  };

  const assignGroup = (
    siblings: readonly TaskPathRow[],
    parentOldPath: string | undefined,
    parentNewPath: string
  ): void => {
    for (const row of siblings) {
      const desired = desiredPathFor(row, parentOldPath, parentNewPath);
      let nextPath: string;
      if (
        desired.length > 0 &&
        !allocated.has(desired) &&
        (desired === row.path || !reserved.has(desired))
      ) {
        nextPath = desired;
      } else {
        const hint = maxSegmentForPrefix(
          siblings,
          parentNewPath,
          parentOldPath
        );
        const picked = allocateNextPath(
          parentNewPath,
          allocated,
          reserved,
          hint
        );
        nextHintByPrefix.set(parentNewPath, picked.nextHint);
        nextPath = picked.path;
      }
      allocated.add(nextPath);
      reserved.add(nextPath);
      finalPaths.set(row.id, nextPath);
      if (nextPath !== row.path) {
        updates.push({ id: row.id, path: nextPath });
      }
    }
  };

  const queue: (string | null)[] = [null];
  for (const parentId of queue) {
    const siblings = childrenByParent.get(parentId);
    if (siblings === undefined || siblings.length === 0) {
      continue;
    }
    const parentOldPath =
      parentId === null ? undefined : byId.get(parentId)?.path;
    const parentNewPath =
      parentId === null ? "" : (finalPaths.get(parentId) ?? "");
    assignGroup(siblings, parentOldPath, parentNewPath);
    for (const child of siblings) {
      queue.push(child.id);
    }
  }

  const unvisited = rows.filter((row) => !finalPaths.has(row.id));
  if (unvisited.length > 0) {
    assignGroup(unvisited, undefined, "");
  }

  return updates;
}

async function repairDuplicateTaskPaths(
  database: StoreDatabase
): Promise<void> {
  const [table] = await database.values(
    sql`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'tasks'`
  );
  if (table === undefined) {
    return;
  }
  const duplicateScopes = await database.values<[string]>(
    sql`SELECT DISTINCT scope FROM tasks GROUP BY scope, path HAVING count(*) > 1 ORDER BY scope`
  );
  if (duplicateScopes.length === 0) {
    return;
  }
  for (const scopeRow of duplicateScopes) {
    const scope = String(scopeRow[0]);
    const rawRows = await database.values<[string, string | null, string]>(
      sql`SELECT id, parent_id, path FROM tasks WHERE scope = ${scope} ORDER BY position ASC, created_at ASC, id ASC`
    );
    const rows: TaskPathRow[] = rawRows.map((row) => ({
      id: String(row[0]),
      parentId: row[1] === null ? null : String(row[1]),
      path: String(row[2]),
    }));
    for (const update of repairScopeTaskPaths(rows)) {
      await database.run(
        sql`UPDATE tasks SET path = ${update.path} WHERE id = ${update.id}`
      );
    }
  }
}

function stamp(when: number): string {
  return new Date(when).toISOString();
}
