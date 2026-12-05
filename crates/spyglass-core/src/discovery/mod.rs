pub mod exclusions;
pub mod file_kind;
pub mod module_role;

pub use exclusions::{
    EXCLUDED_DIRS, FIXTURE_DIR, GENERATED_DIRS, is_excluded_path, normalize_workspace_path,
};
pub use file_kind::{FileKind, classify_file};
pub use module_role::{ModuleRole, ModuleRoleKind, classify_module_role};
