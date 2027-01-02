import { join } from "node:path";
import { z } from "zod";
import { emitResourceChange } from "~/database/resource-changes";
import { nearestEnclosingWorkspace } from "~/lib/events/paths";
import { editJson, readStateJson } from "~/storage/state";
import type { Workspace, WorkspaceRecord } from "~/storage/workspace";

export interface TouchOptions {
  readonly cwd?: string;
  readonly hosted?: boolean;
  readonly triggers?: boolean;
}

export interface WorkspaceRegistryOptions {
  readonly acceptWorkspace?: (id: string) => boolean;
  readonly directory: string;
}

export const workspaces = z
  .array(
    z.object({
      config: z.string().nullable(),
      cwd: z.string(),
      firstSeen: z.string(),
      hosted: z.boolean(),
      id: z.string(),
      lastSeen: z.string(),
      root: z.string(),
      triggers: z.boolean(),
    })
  )
  .default([]);

export class WorkspaceRegistry {
  readonly #file: string;
  readonly #accepts: (id: string) => boolean;
  constructor({ directory, acceptWorkspace }: WorkspaceRegistryOptions) {
    this.#file = join(directory, "workspaces.json");
    this.#accepts = acceptWorkspace ?? (() => true);
  }
  async touch(
    { id, root }: Workspace | Pick<Workspace, "id" | "root">,
    config: string | null,
    options: TouchOptions = {}
  ): Promise<void> {
    let changed = false;
    await editJson(this.#file, workspaces, (rows) => {
      const old = rows.find((row) => row.id === id);
      if (old && old.root !== root) {
        throw new Error(
          `Workspace ID "${id}" is already registered to a different root`
        );
      }
      const now = new Date().toISOString();
      const cwd = options.cwd ?? old?.cwd ?? root;
      const hosted = options.hosted ?? old?.hosted ?? false;
      const triggers = options.triggers ?? old?.triggers ?? true;
      changed =
        !old ||
        old.config !== config ||
        old.cwd !== cwd ||
        old.hosted !== hosted ||
        old.triggers !== triggers;
      return [
        ...rows.filter((row) => row.id !== id),
        {
          config,
          cwd,
          firstSeen: old?.firstSeen ?? now,
          hosted,
          id,
          lastSeen: now,
          root,
          triggers,
        },
      ];
    });
    if (changed) {
      emitResourceChange(id);
    }
  }
  async unhost(id: string): Promise<boolean> {
    let changed = false;
    await editJson(this.#file, workspaces, (rows) => {
      if (!rows.some((row) => row.id === id && row.hosted)) {
        return rows;
      }
      changed = true;
      return rows.map((row) =>
        row.id === id ? { ...row, hosted: false, triggers: true } : row
      );
    });
    if (changed) {
      emitResourceChange(id);
    }
    return changed;
  }
  async read(id: string): Promise<WorkspaceRecord | undefined> {
    if (!this.#accepts(id)) {
      return;
    }
    return (await readStateJson(this.#file, workspaces)).find(
      (row) => row.id === id
    );
  }
  async list(): Promise<readonly WorkspaceRecord[]> {
    return (await readStateJson(this.#file, workspaces))
      .filter((row) => this.#accepts(row.id))
      .sort((a, b) => (a.id < b.id ? -1 : Number(a.id > b.id)));
  }
  async parentScope(
    root: string,
    workspaceId: string,
    canonicalize: (path: string) => string = (path) => path
  ) {
    return nearestEnclosingWorkspace(
      canonicalize(root),
      (await this.list()).map((row) => ({
        id: row.id,
        root: canonicalize(row.root),
      })),
      workspaceId
    );
  }
}
