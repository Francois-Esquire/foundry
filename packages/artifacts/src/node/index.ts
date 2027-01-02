// biome-ignore lint/performance/noBarrelFile: Public Node entry point keeps filesystem code out of portable imports.
export {
  type ArtifactFileMutation,
  type ArtifactFileStamp,
  type ArtifactFileSystem,
  type ArtifactFileSystemOptions,
  type ArtifactRef,
  artifactFileSystem,
} from "./artifact-file-system";
export { blobFiles } from "./blobs";
export {
  ARTIFACT_CONFLICTS_DIRECTORY,
  type ArtifactDiskConflict,
} from "./conflicts";
export { nodeFileReader } from "./file-reader";
export {
  type ArtifactFileChange,
  type ArtifactFileWatcher,
  type ArtifactFileWatcherOptions,
  artifactFileWatcher,
  type TrackedArtifactFile,
  trackedArtifactFiles,
} from "./file-watcher";
export { JsonArtifactStore, type JsonArtifactStoreOptions } from "./json-store";
export {
  type ContentProjection,
  projectionMatches,
  stageProjection,
} from "./projection";
