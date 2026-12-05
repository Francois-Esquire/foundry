// biome-ignore lint/performance/noBarrelFile: Public package entry point for @foundry.sh/spyglass.
export {
  DatasetNotFoundError,
  DatasetReplacedError,
} from "../web/data/dataset-reader";
export type {
  DatasetManifest,
  PackageInternals,
  PackageReport,
  SpyglassConfig,
  WorkspaceReport,
} from "../web/data/wire-types";
export { DATASET_SCHEMA_VERSION } from "../web/data/wire-types";
export type { ExportOptions, StaticViewer } from "./export";
export { exportViewer } from "./export";
export type {
  Scan,
  ScanOptions,
  ScanProgressEvent,
  WorkspaceScan,
} from "./scan";
export { scan } from "./scan";
export type { ServeOptions, SpyglassServer } from "./serve";
export { serve } from "./serve";
