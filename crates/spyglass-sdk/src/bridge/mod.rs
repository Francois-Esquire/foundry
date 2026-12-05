mod evolution;
mod facts;
mod graph;
mod surface;

pub use evolution::{build_git_history_with_reason, build_git_history_with_shallow};
pub(crate) use facts::parse_module_role_kind;
pub use facts::to_package_local_report;
pub(crate) use graph::owner_of_file;
pub use graph::{build_workspace_module_graph, compute_module_gravity, compute_package_gravity};
pub use surface::{
    SurfaceBuildContext, build_surface_report_for_package, to_ingest_surface_report,
};
pub(crate) use surface::{compute_public_symbol_ids, usage_namespace_of};
