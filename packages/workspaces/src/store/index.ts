import type { Page, PageInput } from "@foundry/core/pagination";
import type { Timestamp } from "@foundry/lib/time";
import type {
  WorkspaceEntry,
  WorkspaceEntryId,
  WorkspaceEvent,
  WorkspaceId,
  WorkspaceRegistration,
} from "../schema";

export interface EntryCountQuery {
  readonly type?: WorkspaceEntry["type"];
}

export interface EntryPageQuery extends PageInput<number> {
  readonly type?: WorkspaceEntry["type"];
}

export type WorkspaceSelector =
  | WorkspaceId
  | { readonly path: string }
  | { readonly sourceId: string };

export interface WorkspaceStore {
  commit: (write: WorkspaceStoreWrite) => Promise<void>;
  countEntries?: (
    workspaceId: WorkspaceId,
    query?: EntryCountQuery
  ) => Promise<number>;
  getEntry: (
    workspaceId: WorkspaceId,
    entryId: WorkspaceEntryId
  ) => Promise<WorkspaceEntry | null>;
  getWorkspace: (
    selector: WorkspaceSelector
  ) => Promise<WorkspaceRegistration | null>;
  listEntries: (workspaceId: WorkspaceId) => Promise<readonly WorkspaceEntry[]>;
  listEntriesPage?: (
    workspaceId: WorkspaceId,
    input?: EntryPageQuery
  ) => Promise<Page<WorkspaceEntry, number>>;
  listWorkspaces: (
    input?: PageInput<number>
  ) => Promise<Page<WorkspaceRegistration, number>>;
  transaction?: <T>(work: (view: WorkspaceStore) => Promise<T>) => Promise<T>;
}

export type WorkspaceStoreWrite = WorkspaceRemoval | WorkspaceSave;

export interface WorkspaceSave {
  readonly createOnly?: boolean;
  readonly deleteEntries?: readonly WorkspaceEntryId[];
  readonly events?: readonly WorkspaceEvent[];
  readonly expectedUpdatedAt?: Timestamp;
  readonly putEntries?: readonly WorkspaceEntry[];
  readonly removeWorkspace?: never;
  readonly workspace: WorkspaceRegistration;
}

export interface WorkspaceRemoval {
  readonly createOnly?: never;
  readonly deleteEntries?: never;
  readonly events?: readonly WorkspaceEvent[];
  readonly expectedUpdatedAt?: Timestamp;
  readonly putEntries?: never;
  readonly removeWorkspace: WorkspaceId;
  readonly workspace?: never;
}
