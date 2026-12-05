#[macro_use]
pub mod macros;
pub mod concepts;
pub mod config;
pub mod dependencies;
pub mod discovery;
pub mod evolution;
pub mod hash;
pub mod internals;
pub mod jsonc;
pub mod lenses;
pub mod ordering;
pub mod surface;
pub mod workspace;

pub use config::{ANALYSIS_POLICY_VERSION, AnalysisPolicy, WorkspaceConfig};
pub use dependencies::{DependencyInventory, ResolvedDependencyGraph};
pub use discovery::{FileKind, ModuleRole, ModuleRoleKind, classify_file, classify_module_role};
pub use lenses::rules::CheckOutcome;
