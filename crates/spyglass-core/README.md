# `spyglass-core`

Pure-Rust domain models and deterministic architectural analysis algorithms for Spyglass.

`spyglass-core` is an internal workspace crate (`publish = false`) with zero OS filesystem or subprocess I/O (its dependencies are `indexmap`, `rustc-hash`, `serde`, `serde_json`, `thiserror`, and `unicode-ident`). It sits at the base of the Spyglass Rust stack and is consumed by [`spyglass-ts`](../spyglass-ts/README.md), [`spyglass-sdk`](../spyglass-sdk/README.md), [`spyglass-fs`](../spyglass-fs/README.md), and [`spyglass-wasm`](../spyglass-wasm/README.md).

## Public modules and re-exports ([`src/lib.rs`](./src/lib.rs))

Top-level re-exports: `ANALYSIS_POLICY_VERSION`, `AnalysisPolicy`, `WorkspaceConfig`, `DependencyInventory`, `ResolvedDependencyGraph`, `FileKind`, `ModuleRole`, `ModuleRoleKind`, `classify_file`, `classify_module_role`, and `CheckOutcome`.

| Module | Responsibility |
| --- | --- |
| `config` | Workspace configuration (`WorkspaceConfig`, `HistoryConfig`, `HistoryStrategy`), domain declarations (`domains`), facet matching (`facets`), versioned analysis policies (`policy`), and architecture rule validation/evaluation (`rules`). |
| `dependencies` | Declared and resolved third-party dependency inventory (`inventory`: `build_dependency_inventory`, `extract_declared_dependencies`, `InventoryPackageManifest`), `bun.lock` dependency graph resolution (`graph`: `resolve_dependency_graph`, `ResolvedDependencyGraph`), static external import usage enrichment (`usage`: `enrich_dependency_usage`, `ExternalImportSite`), and wire schema types (`types`: `DependencyInventory`, `DEPENDENCY_INVENTORY_SCHEMA_VERSION`, `DEPENDENCY_GRAPH_SCHEMA_VERSION`). |
| `discovery` | Excluded and generated directory lists (`EXCLUDED_DIRS`, `GENERATED_DIRS`, `FIXTURE_DIR`), path normalization, `FileKind` classification, and `ModuleRoleKind` classification. |
| `evolution` | Git log parsing (`git_log`), churn and hotspots (`churn`, `hotspots`), co-change coupling (`coupling`), commit change radius (`radius`), and evolutionary pressure signals (`pressure`). |
| `surface` | Package public surface reports (`SURFACE_REPORT_SCHEMA_VERSION`), boundary interactions, dependency/consumer shape, Tarjan condensation/articulation gravity metrics (`gravity`), structural pressure, opportunities, and profile signals. |
| `internals` | Internal package topology, composition roles, symbol locality, primitive conventions, responsibility regions, internal rewiring scenarios, architecture review, and the staged internals pipeline (`package_internals`, `analyze_internals_through`). |
| `concepts` | Concept inventory, distribution, behavioral locality, structural overlap, ownership analysis, and recentering candidates/scenarios/impact/review. |
| `workspace` | Multi-package report ingestion (`ingest`), workspace graph roles and corridors (`graph`), cross-package concepts and `ConceptsIndex` (`concepts`), architectural patterns (`patterns`), combined intelligence (`intelligence`), and query projections (`projections`). |
| `lenses` | Workspace lenses (`domains`, `file_roles`, `import_traffic`, `package_sizes`, `placement`, `responsibility_groups`, `rules`) and directory-distance helpers. |
| `jsonc` | Comment and trailing-comma stripping (`strip_jsonc`, `JsoncError`) for JSONC inputs such as `bun.lock`. |
| `hash`, `ordering`, `macros` | Deterministic SHA-256 hashing (`sha256_hex`, `sha256_prefix12`), ordering helpers, and internal macros. |

## Commands

```sh
cargo test -p spyglass-core --locked
bun run rust:check
```
