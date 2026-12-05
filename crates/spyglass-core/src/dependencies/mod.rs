pub mod graph;
pub mod inventory;
pub mod jsonc;
pub mod types;
pub mod usage;

#[cfg(test)]
mod tests;

pub use graph::resolve_dependency_graph;
pub use inventory::{
    InventoryPackageManifest, build_dependency_inventory, extract_declared_dependencies,
    parse_inventory_package,
};
pub use jsonc::strip_jsonc;
pub use types::{
    ALL_DECLARED_DEPENDENCY_KINDS, DEPENDENCY_GRAPH_SCHEMA_VERSION,
    DEPENDENCY_INVENTORY_SCHEMA_VERSION, DeclaredDependencies, DeclaredDependencyKind,
    DependencyAnalysisAvailability, DependencyEdge, DependencyEdgeUsage, DependencyInventory,
    DependencyInventoryPackage, DependencyNode, DependencyNodeKind, DependencyPackageRole,
    DependencyResolution, DependencyResolutionSource, DependencyResolutionState,
    DependencyResolutionStatus, DependencyUsageMethod, DependencyUsageSummary,
    ResolvedDependencyGraph, SkipReason, SkippedDirectory,
};
pub use usage::{ExternalImportSite, enrich_dependency_usage, imported_package};
