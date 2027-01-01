import { and, asc, eq } from "drizzle-orm";
import {
  recordResourceChanges,
  withCommitEffects,
} from "~/database/resource-changes";
import { marblesWorkspaces } from "~/database/tables";
import type { StoreDatabase } from "~/database/types";
import { nearestEnclosingWorkspace } from "~/lib/events/paths";
import type { Workspace, WorkspaceRecord } from "~/storage/workspace";

export interface TouchOptions {
  readonly cwd?: string;
  readonly hosted?: boolean;
  readonly triggers?: boolean;
}

export interface WorkspaceRegistryOptions {
  readonly acceptWorkspace?: (id: string) => boolean;
  readonly database: StoreDatabase;
}

export class WorkspaceRegistry {
  readonly #accepts: (id: string) => boolean;
  readonly #database: StoreDatabase;

  constructor(options: WorkspaceRegistryOptions) {
    this.#database = withCommitEffects(options.database);
    this.#accepts = options.acceptWorkspace ?? (() => true);
  }

  async touch(
    workspace: Workspace,
    config: string | null,
    options: TouchOptions = {}
  ): Promise<void> {
    const now = new Date().toISOString();
    const { hosted, triggers } = options;
    const cwd =
      options.cwd === undefined || options.cwd === workspace.root
        ? null
        : options.cwd;
    const registersCwd = options.cwd === undefined ? {} : { cwd };
    await this.#database.transaction(async (tx) => {
      const [existing] = await tx
        .select()
        .from(marblesWorkspaces)
        .where(eq(marblesWorkspaces.id, workspace.id));
      if (existing !== undefined && existing.root !== workspace.root) {
        throw new Error(
          `Workspace ID "${workspace.id}" is already registered to a different root`
        );
      }
      const nextHosted = hosted ?? existing?.hosted ?? false;
      const nextTriggers = triggers ?? existing?.triggers ?? true;
      const nextCwd = options.cwd === undefined ? (existing?.cwd ?? null) : cwd;
      const [record] = await tx
        .insert(marblesWorkspaces)
        .values({
          config,
          cwd,
          firstSeen: now,
          hosted: hosted ?? false,
          id: workspace.id,
          lastSeen: now,
          root: workspace.root,
          triggers: triggers ?? true,
        })
        .onConflictDoUpdate({
          set: {
            config,
            lastSeen: now,
            ...registersCwd,
            ...(hosted === undefined ? {} : { hosted }),
            ...(triggers === undefined ? {} : { triggers }),
          },
          setWhere: eq(marblesWorkspaces.root, workspace.root),
          target: marblesWorkspaces.id,
        })
        .returning({ id: marblesWorkspaces.id });
      if (record === undefined) {
        throw new Error(
          `Workspace ID "${workspace.id}" is already registered to a different root`
        );
      }
      const meaningful =
        existing === undefined ||
        existing.config !== config ||
        existing.cwd !== nextCwd ||
        existing.hosted !== nextHosted ||
        existing.triggers !== nextTriggers;
      if (meaningful) {
        await recordResourceChanges(tx, [
          {
            id: workspace.id,
            kind: "workspace",
            removed: false,
            workspaceId: null,
          },
        ]);
      }
    });
  }

  async unhost(id: string): Promise<boolean> {
    return this.#database.transaction(async (tx) => {
      const cleared = await tx
        .update(marblesWorkspaces)
        .set({ hosted: false, triggers: true })
        .where(
          and(eq(marblesWorkspaces.id, id), eq(marblesWorkspaces.hosted, true))
        )
        .returning({ id: marblesWorkspaces.id });
      if (cleared.length > 0) {
        await recordResourceChanges(tx, [
          { id, kind: "workspace", removed: false, workspaceId: null },
        ]);
      }
      return cleared.length > 0;
    });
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

export function parentScopeInDatabase(
  database: StoreDatabase,
  root: string,
  workspaceId: string,
  options: {
    readonly acceptWorkspace?: (id: string) => boolean;
    readonly canonicalize?: (path: string) => string;
  } = {}
): () => Promise<string | undefined> {
  const registry = new WorkspaceRegistry({ ...options, database });
  const canon = options.canonicalize ?? ((path: string) => path);
  return async () =>
    nearestEnclosingWorkspace(
      canon(root),
      (await registry.list()).map((w) => ({ id: w.id, root: canon(w.root) })),
      workspaceId
    );
}
