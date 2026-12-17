export type {
  CatalogChangeInput,
  CommitChangeResult,
  CommitCreateResult,
  RemoveWorkspaceResult,
  WorkspaceCatalogChange,
  WorkspaceCatalogOptions,
  WorkspaceChange,
} from "./catalog";
// biome-ignore lint/performance/noBarrelFile: This is a declared package entry point; preserve its public exports.
export {
  DEFAULT_MAX_ENTRIES_PER_EVENT,
  DEFAULT_MAX_EVENT_BYTES,
  WorkspaceCatalog,
} from "./catalog";
export type {
  DirectoryCapabilities,
  DirectoryOptions,
  DirectoryRef,
} from "./directory";
export { DIRECTORY_SOURCE, directory, directorySource } from "./directory";
export {
  InvalidWorkspaceInputError,
  WORKSPACE_ERROR_CODES,
  WorkspaceConflictError,
  WorkspaceError,
  type WorkspaceErrorCode,
  WorkspaceFileNotFoundError,
  WorkspaceNotFoundError,
  WorkspacePersistenceError,
  WorkspaceSourceUnavailableError,
  WorkspaceSourceUnsupportedError,
} from "./errors";
export type {
  AnyWorkspaceExtension,
  CapabilitiesOf,
  RefOf,
  SourceCapabilitiesFor,
  WorkspaceAttachContext,
  WorkspaceAttachment,
  WorkspaceExtension,
  WorkspaceIdentity,
  WorkspaceLifecycle,
} from "./extension";
export type {
  ResolvedSource,
  WorkspaceFileSystem,
  WorkspaceFileSystemCapabilities,
} from "./file-system";
export type {
  OpenWorktreeOptions,
  WorkspaceGit,
  WorkspaceWorktree,
  WorktreeOptions,
  WorktreeRemoveOptions,
} from "./git";
export type { ObserveOptions } from "./observation";
export { polling } from "./observation";
export type { ScanLimits, ScanOptions } from "./scanner";
export { scanDirectory } from "./scanner";
export type {
  WorkspaceEntry,
  WorkspaceEntryId,
  WorkspaceEvent,
  WorkspaceFile,
  WorkspaceId,
  WorkspaceRegistration,
  WorkspaceSource,
} from "./schema";
export type {
  FileContentResult,
  FileTextSnapshot,
  GitPathStatus,
  GitSnapshot,
  ObservedFacts,
  SaveFileResult,
  SourceOperationOptions,
  WorkspaceSourceAdapter,
  WorkspaceSourceIssue,
  WorkspaceSourceStatus,
  WriteOutcome,
} from "./source-adapter";
export type {
  EntryCountQuery,
  EntryPageQuery,
  WorkspaceRemoval,
  WorkspaceSave,
  WorkspaceSelector,
  WorkspaceStore,
  WorkspaceStoreWrite,
} from "./store";
export type { WalkOptions } from "./traverse";
export type {
  CreateFileCommand,
  SaveFileCommand,
  WorkspaceContext,
  WorkspaceOperationOptions,
  WorkspaceSummary,
  WorkspaceView,
} from "./workspace";
export { Workspace } from "./workspace";
export type {
  DrainOptions,
  LoadWorkspaceOptions,
  OpenWorkspaceOptions,
  WorkspacesOptions,
} from "./workspaces";
export { Workspaces } from "./workspaces";
