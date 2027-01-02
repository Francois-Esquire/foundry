import { join } from "node:path";
import type { HostDatabaseOptions, StoreDatabase } from "~/database/open";
import { initializeDatabase, writeAsHost } from "~/database/open";
import { databasePath, defaultWorkspacesDir } from "~/paths";
import { editJson } from "~/storage/state";
import type { Workspace, WorkspaceRecord } from "~/storage/workspace";
import { isInsideDir } from "~/storage/workspace";
import type { TouchOptions } from "~/storage/workspaces";
import { WorkspaceRegistry, workspaces } from "~/storage/workspaces";

async function asProcess<T>(
  state: string,
  work: (database: StoreDatabase) => Promise<T>
): Promise<T> {
  const opened = await initializeDatabase(databasePath(state));
  try {
    return await work(opened.database);
  } finally {
    opened.close();
  }
}

export function seedWorkspace(
  state: string,
  record: Pick<WorkspaceRecord, "id" | "firstSeen" | "lastSeen" | "root"> &
    Partial<Omit<WorkspaceRecord, "cwd">> & { cwd?: string | null }
): Promise<void> {
  return editJson(join(state, "workspaces.json"), workspaces, (rows) => [
    ...rows.filter((row) => row.id !== record.id),
    {
      config: null,
      hosted: false,
      triggers: true,
      ...record,
      cwd: record.cwd ?? record.root,
    },
  ]).then(() => undefined);
}

export function touchWorkspace(
  state: string,
  workspace: Workspace,
  config: string | null,
  options?: TouchOptions
): Promise<void> {
  return asProcess(state, () =>
    new WorkspaceRegistry({
      acceptWorkspace: (workspaceId) =>
        isInsideDir(defaultWorkspacesDir(state), workspaceId),
      directory: state,
    }).touch(workspace, config, options)
  );
}

export function recordWorkspace(
  state: string,
  workspace: Workspace,
  config: string | null,
  options: HostDatabaseOptions = {}
): Promise<void> {
  return writeAsHost(
    state,
    () =>
      new WorkspaceRegistry({
        acceptWorkspace: (workspaceId) =>
          isInsideDir(defaultWorkspacesDir(state), workspaceId),
        directory: state,
      }).touch(workspace, config),
    options
  );
}

export function readWorkspace(
  state: string,
  id: string
): Promise<WorkspaceRecord | undefined> {
  return new WorkspaceRegistry({
    acceptWorkspace: (workspaceId) =>
      isInsideDir(defaultWorkspacesDir(state), workspaceId),
    directory: state,
  }).read(id);
}
