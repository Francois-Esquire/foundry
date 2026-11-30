import { INITIAL_REVISION, type Revision } from "@foundry/lib/revision";
import type { Timestamp } from "@foundry/lib/time";
import type {
  WorkspaceEntry,
  WorkspaceEntryId,
  WorkspaceFile,
  WorkspaceId,
  WorkspaceRegistration,
  WorkspaceStore,
} from "@foundry/workspaces";

const FOUR_BYTE_DIGEST =
  "0bf474896363505e5ea5e5d6ace8ebfb13a760a409b1fb467d428fc716f9f284";

export function newRoot(label: string): string {
  return `/src/${crypto.randomUUID()}/${label}`;
}

export function newWorkspaceId(): WorkspaceId {
  return crypto.randomUUID() as WorkspaceId;
}

export function newEntryId(): WorkspaceEntryId {
  return crypto.randomUUID() as WorkspaceEntryId;
}

export interface WorkspaceOverrides {
  readonly createdAt?: Timestamp;
  readonly id?: WorkspaceId;
  readonly kind?: string;
  readonly lastReconciledAt?: Timestamp;
  readonly name?: string;
  readonly path: string;
  readonly revision?: Revision;
  readonly sourceId?: string | null;
  readonly updatedAt?: Timestamp;
}

export function registration(
  overrides: WorkspaceOverrides
): WorkspaceRegistration {
  const createdAt = overrides.createdAt ?? 1000;
  return {
    createdAt,
    id: overrides.id ?? newWorkspaceId(),
    lastReconciledAt: overrides.lastReconciledAt ?? createdAt,
    name: overrides.name ?? "alpha",
    revision: overrides.revision ?? INITIAL_REVISION,
    source: {
      kind: overrides.kind ?? "host",
      path: overrides.path,
      sourceId: overrides.sourceId ?? null,
    },
    updatedAt: overrides.updatedAt ?? createdAt,
  };
}

export function otherSourceWorkspace(
  artifactId: string,
  path: string
): WorkspaceRegistration {
  return registration({ kind: "artifact", path, sourceId: artifactId });
}

export function directoryEntry(
  workspaceId: WorkspaceId,
  path: string
): WorkspaceEntry {
  return {
    createdAt: 1000,
    id: newEntryId(),
    name: path.slice(path.lastIndexOf("/") + 1),
    path,
    type: "directory",
    updatedAt: 1000,
    workspaceId,
  };
}

export function fileEntry(
  workspaceId: WorkspaceId,
  overrides: Partial<WorkspaceFile> & { readonly path: string }
): WorkspaceFile {
  const createdAt = overrides.createdAt ?? 1000;
  return {
    bytes: 4,
    createdAt,
    digest: FOUR_BYTE_DIGEST,
    extension: "md",
    id: newEntryId(),
    kind: "document",
    mime: "text/markdown",
    name: overrides.path.split("/").at(-1) ?? overrides.path,
    type: "file",
    updatedAt: overrides.updatedAt ?? createdAt,
    workspaceId,
    ...overrides,
  };
}

export function seed(
  store: WorkspaceStore,
  workspace: WorkspaceRegistration,
  entries: readonly WorkspaceEntry[] = []
): Promise<void> {
  return store.commit({ putEntries: entries, workspace });
}
