import { and, asc, eq, sql } from "drizzle-orm";
import { marblesWorkspaces } from "~/database/tables";
import type { StoreDatabase } from "~/database/types";
import { ancestorRootsOf } from "~/lib/events/orbit";
import type { Workspace, WorkspaceRecord } from "~/state/workspace";

export interface TouchOptions {
  readonly cwd?: string;
  readonly hosted?: boolean;
}

export interface WorkspaceRegistryOptions {
  readonly acceptWorkspace?: (id: string) => boolean;
  readonly database: StoreDatabase;
}

export class WorkspaceRegistry {
  readonly #accepts: (id: string) => boolean;
  readonly #database: StoreDatabase;

  constructor(options: WorkspaceRegistryOptions) {
    this.#database = options.database;
    this.#accepts = options.acceptWorkspace ?? (() => true);
  }

  async touch(
    workspace: Workspace,
    config: string | null,
    options: TouchOptions = {}
  ): Promise<void> {
    const now = new Date().toISOString();
    const { hosted } = options;
    const cwd =
      options.cwd === undefined || options.cwd === workspace.root
        ? null
        : options.cwd;
    const registersCwd = options.cwd === undefined ? {} : { cwd };
    await this.#database
      .insert(marblesWorkspaces)
      .values({
        config,
        cwd,
        firstSeen: now,
        hosted: hosted ?? false,
        id: workspace.id,
        lastSeen: now,
        root: workspace.root,
      })
      .onConflictDoUpdate({
        set: {
          config,
          lastSeen: now,
          ...registersCwd,
          root: workspace.root,
          ...(hosted === undefined ? {} : { hosted }),
        },
        target: marblesWorkspaces.id,
      });
  }

  async unhost(id: string): Promise<boolean> {
    const cleared = await this.#database
      .update(marblesWorkspaces)
      .set({ hosted: false })
      .where(
        and(eq(marblesWorkspaces.id, id), eq(marblesWorkspaces.hosted, true))
      )
      .returning({ id: marblesWorkspaces.id });
    return cleared.length > 0;
  }

  async read(id: string): Promise<WorkspaceRecord | undefined> {
    const [record] = await this.#database
      .select()
      .from(marblesWorkspaces)
      .where(eq(marblesWorkspaces.id, id));
    return record !== undefined && this.#counts(record)
      ? registered(record)
      : undefined;
  }

  async ancestorsOf(
    root: string
  ): Promise<readonly Pick<WorkspaceRecord, "id" | "root">[]> {
    const ancestors = ancestorRootsOf(root);
    if (ancestors === undefined || ancestors.roots.length === 0) {
      return [];
    }
    const normalizedRoot =
      ancestors.kind === "posix"
        ? sql`case when rtrim(${marblesWorkspaces.root}, '/') = '' and substr(${marblesWorkspaces.root}, 1, 1) = '/' then '/' else rtrim(${marblesWorkspaces.root}, '/') end`
        : sql`rtrim(lower(replace(${marblesWorkspaces.root}, '\\', '/')), '/')`;
    const condition = sql`${normalizedRoot} in (select value from json_each(${JSON.stringify(ancestors.roots)}))`;
    const records = await this.#database
      .select({ id: marblesWorkspaces.id, root: marblesWorkspaces.root })
      .from(marblesWorkspaces)
      .where(condition)
      .orderBy(asc(marblesWorkspaces.id));
    return records.filter((record) => this.#counts(record));
  }

  async list(): Promise<readonly WorkspaceRecord[]> {
    const records = await this.#database
      .select()
      .from(marblesWorkspaces)
      .orderBy(asc(marblesWorkspaces.id));
    return records
      .filter((record) => this.#counts(record))
      .map((record) => registered(record));
  }

  #counts(record: Pick<WorkspaceRecord, "id">): boolean {
    return this.#accepts(record.id);
  }
}

function registered(
  row: typeof marblesWorkspaces.$inferSelect
): WorkspaceRecord {
  return { ...row, cwd: row.cwd ?? row.root };
}
