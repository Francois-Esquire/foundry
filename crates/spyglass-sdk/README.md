# `spyglass-sdk`

Portable, virtual-filesystem orchestration SDK for Spyglass.

`spyglass-sdk` is an internal workspace crate (`publish = false`) depending on [`spyglass-core`](../spyglass-core/README.md) and [`spyglass-ts`](../spyglass-ts/README.md). It performs no direct OS filesystem or subprocess I/O: callers supply a `WorkspaceSource` (such as `MemoryFs` or `NativeFs` from [`spyglass-fs`](../spyglass-fs/README.md)) and optionally write outputs through a `DatasetSink`, keeping the SDK portable across native and WebAssembly hosts.

## Public modules and key exports ([`src/lib.rs`](./src/lib.rs))

| Module | Key exports | Responsibility |
| --- | --- | --- |
| `model` | `SpyglassSdk`, `AnalyzeOptions`, `WorkspaceModel` | One-shot workspace analysis pipeline: package discovery, TypeScript extraction via `spyglass-ts`, surface/internals/workspace intelligence, lenses, projections, and virtual dataset export. |
| `workspace` | `Workspace`, `WorkspaceSnapshotInput` | Stateful workspace wrapper over `MemoryFs` with revision tracking, lazy analysis caching, and incremental file/config/git/options mutation. |
| `registry` | `Workspaces`, `WorkspaceDescriptor` | Manages multiple isolated `Workspace` instances keyed by workspace id. |
| `bindings` | `SdkSession`, `SessionRequest`, `SessionResponse`, `WorkspaceSummary` | Tagged JSON request/response ABI (`dispatch_json`) supporting workspace lifecycle (`createWorkspace`, `removeWorkspace`, `listWorkspaces`, `loadSnapshot`), mutations (`putFiles`, `removeFiles`, `setConfig`, `setGitHistory`, `setOptions`), execution (`analyze`, `check`), and queries (`queryManifest`, `queryModulesIndex`, `querySurface`, `queryInternals`, `queryLens`, `queryWorkspace`, `queryProjection`, `exportVirtualFiles`). |
| `vfs` | `WorkspaceSource`, `DatasetSink`, `MemoryFs`, `MemoryDatasetSink`, `GitHistoryInput`, `DEFAULT_CONFIG_PATH`, `normalize_rel_path`, `normalize_root_path`, `encode_package_file` | Virtual filesystem and dataset sink abstractions (default config path `.foundry/spyglass/config.json`). |
| `discovery` | `discover_workspace`, `WorkspaceDiscovery`, `DiscoveredPackage`, `matches_workspace_patterns`, `path_within_package` | Workspace manifest and package discovery. |
| `bridge` | `SurfaceBuildContext`, `build_surface_report_for_package`, `build_workspace_module_graph`, `compute_package_gravity`, `build_git_history_with_reason`, `build_git_history_with_shallow`, `to_ingest_surface_report`, `to_package_local_report` | Adapts `spyglass-ts` facts and Git inputs into `spyglass-core` models. |
| `envelopes` | `DatasetManifestV5`, `DatasetEnvelopesV5`, `LensEnvelopes`, `RulesEnvelope`, `SemanticsModuleIndexV5`, `build_dataset_envelopes_v5`, `build_dataset_manifest_v5`, `build_lens_envelopes` | Dataset v5 manifest, lens, projection, and module shard envelopes (`manifest.json`, `workspace.json`, `concepts/index.json`, `packages/*.json`, `internals/*.json`, `projections/*.json`, `lenses/*.json`, `modules/*.json`). |
| `surface_envelope` | `SurfaceReportV35`, `SurfaceCoreFieldsV35`, `SurfaceCoreInputV35`, `build_surface_core_v35` | Schema v35 per-package surface report serialization. |

Errors across the crate use the typed `SdkError` enum (`Io`, `InvalidPath`, `InvalidConfig`, `SemanticEngine`, `UnknownLens`, `UnknownProjection`, `UnknownPackage`, `UnknownWorkspace`, `InvalidWorkspaceId`, `WorkspaceAlreadyExists`, `Serialization`).

## Commands

```sh
cargo test -p spyglass-sdk --locked
bun run rust:check
```
