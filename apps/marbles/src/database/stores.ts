import type { BlobFiles } from "@foundry/artifacts";
import { Artifacts } from "@foundry/artifacts";
import { SqliteArtifactStore } from "@foundry/artifacts/store/sqlite";
import { SqliteAuthorizationStore } from "@foundry/authorization/store/sqlite";
import type { ContainerStore } from "@foundry/sandbox/store";
import { SqliteContainerStore } from "@foundry/sandbox/store/sqlite";
import type { ScheduleStoreService } from "@foundry/scheduling/store";
import { makeSqliteScheduleStore } from "@foundry/scheduling/store/sqlite";
import type { WorkspaceStore } from "@foundry/workspaces/store";
import { SqliteWorkspaceStore } from "@foundry/workspaces/store/sqlite";
import { DatabaseAutomationStore } from "~/database/automations";
import { surfacingBusy } from "~/database/busy";
import { ChangeRecorder } from "~/database/changes";
import { DatabaseRunStore } from "~/database/runs";
import { DatabaseSessionStore } from "~/database/sessions";
import { DatabaseWorkspaceRecords } from "~/database/tasks";
import type { StoreDatabase } from "~/database/types";
export interface WorkspaceStores {
  readonly artifacts: SqliteArtifactStore;
  readonly containers: ContainerStore;
  readonly workspaces: WorkspaceStore;
}

export function workspaceStores(
  database: StoreDatabase,
  scope: string,
  options: {
    readonly changes?: ChangeRecorder;
    readonly location?: string;
  } = {}
): WorkspaceStores {
  const { location } = options;
  const events = (options.changes ?? new ChangeRecorder(scope)).bind(database);
  return {
    artifacts: surfacingBusy(
      new SqliteArtifactStore({ database, events, scope })
    ),
    containers: surfacingBusy(
      new SqliteContainerStore({
        database,
        events,
        scope,
        ...(location === undefined ? {} : { location }),
      })
    ),
    workspaces: surfacingBusy(
      new SqliteWorkspaceStore({ database, events, scope })
    ),
  };
}

export interface SqliteWorkspaceStoresOptions {
  readonly blobs?: BlobFiles;
  readonly changes?: ChangeRecorder;
  readonly location?: string;
}

export interface SqliteWorkspaceStores {
  readonly artifactStore: SqliteArtifactStore;
  readonly artifacts: Artifacts;
  readonly authorization: SqliteAuthorizationStore;
  readonly automations: DatabaseAutomationStore;
  readonly changes: ChangeRecorder;
  readonly containers: ContainerStore;

  readonly records: DatabaseWorkspaceRecords;
  readonly runs: DatabaseRunStore;
  readonly schedules: ScheduleStoreService;
  readonly sessions: DatabaseSessionStore;
  readonly workspaces: WorkspaceStore;
}

export function assembleSqliteWorkspaceStores(
  database: StoreDatabase,
  scope: string,
  options: SqliteWorkspaceStoresOptions = {}
): SqliteWorkspaceStores {
  const { blobs, location } = options;
  const records = new DatabaseWorkspaceRecords({
    database,
    scope,
    ...(options.changes === undefined ? {} : { changes: options.changes }),
  });
  const { changes } = records;
  const stores = workspaceStores(database, scope, {
    changes,
    ...(location === undefined ? {} : { location }),
  });
  return {
    artifactStore: stores.artifacts,
    artifacts: new Artifacts({
      ...(blobs ? { files: blobs } : {}),
      store: stores.artifacts,
    }),
    authorization: surfacingBusy(
      new SqliteAuthorizationStore({ database, scope })
    ),
    automations: new DatabaseAutomationStore({ database, scope }),
    changes,
    containers: stores.containers,

    records,
    runs: new DatabaseRunStore({ changes, database, scope }),
    schedules: makeSqliteScheduleStore({ database, scope }),
    sessions: new DatabaseSessionStore({ changes, database, scope }),
    workspaces: stores.workspaces,
  };
}
