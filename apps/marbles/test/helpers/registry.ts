import type { HostDatabaseOptions, StoreDatabase } from "~/database/open";
import { initializeDatabase, readDatabase, writeAsHost } from "~/database/open";
import { marblesWorkspaces } from "~/database/tables";
import type { TouchOptions } from "~/database/workspaces";
import { WorkspaceRegistry } from "~/database/workspaces";
import { databasePath, defaultWorkspacesDir } from "~/paths";
import type { Workspace, WorkspaceRecord } from "~/storage/workspace";
import { isInsideDir } from "~/storage/workspace";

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
  record: typeof marblesWorkspaces.$inferInsert
): Promise<void> {
  return asProcess(state, async (database) => {
    await database.insert(marblesWorkspaces).values(record);
  });
}

export function touchWorkspace(
  state: string,
  workspace: Workspace,
  config: string | null,
  options?: TouchOptions
): Promise<void> {
  return asProcess(state, (database) =>
    new WorkspaceRegistry({
      acceptWorkspace: (workspaceId) =>
        isInsideDir(defaultWorkspacesDir(state), workspaceId),
      database,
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
    (database) =>
      new WorkspaceRegistry({
        acceptWorkspace: (workspaceId) =>
          isInsideDir(defaultWorkspacesDir(state), workspaceId),
        database,
      }).touch(workspace, config),
    options
  );
}

export function readWorkspace(
  state: string,
  id: string
): Promise<WorkspaceRecord | undefined> {
  return readDatabase(databasePath(state), (database) =>
    new WorkspaceRegistry({
      acceptWorkspace: (workspaceId) =>
        isInsideDir(defaultWorkspacesDir(state), workspaceId),
      database,
    }).read(id)
  );
}
