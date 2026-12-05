use std::collections::BTreeMap;

use crate::vfs::encode_package_file;

use super::manifest::DatasetManifestLensEntryV5;

pub const DOMAINS_SCHEMA_VERSION: u32 = 1;
pub const FILE_ROLES_SCHEMA_VERSION: u32 = 1;
pub const FREQUENT_CHANGE_SCHEMA_VERSION: u32 = 1;
pub const IMPORT_TRAFFIC_SCHEMA_VERSION: u32 = 1;
pub const NESTING_SCHEMA_VERSION: u32 = 1;
pub const PACKAGE_SIZES_SCHEMA_VERSION: u32 = 1;
pub const PLACEMENT_SCHEMA_VERSION: u32 = 1;
pub const PROXIMITY_SCHEMA_VERSION: u32 = 1;
pub const RESPONSIBILITY_GROUPS_SCHEMA_VERSION: u32 = 2;
pub const RULES_SCHEMA_VERSION: u32 = 1;

pub const MODULE_INDEX_COVERAGE_NOTE: &str = "Module record dependencies list cross-package module edges only. Every directed edge, intra-package and cross-package, is in the edge shard of the package owning its source module.";

pub const DEPENDENCY_INVENTORY_FILE: &str = "dependencies/inventory.json";

pub const DEFAULT_EPOCH_TIMESTAMP: &str = "1970-01-01T00:00:00.000Z";

#[must_use]
pub fn package_report_file(id: &str) -> String {
    format!("packages/{}.json", encode_package_file(id))
}

#[must_use]
pub fn package_projection_file(id: &str) -> String {
    format!("packages/{}.projection.json", encode_package_file(id))
}

#[must_use]
pub fn module_shard_file(id: &str) -> String {
    format!("modules/{}.json", encode_package_file(id))
}

#[must_use]
pub fn module_edge_shard_file(id: &str) -> String {
    format!("modules/edges/{}.json", encode_package_file(id))
}

#[must_use]
pub fn internals_file(id: &str) -> String {
    format!("internals/{}.json", encode_package_file(id))
}

#[must_use]
pub fn lens_file(id: &str) -> String {
    format!("lenses/{id}.json")
}

#[must_use]
pub fn canonical_lens_manifest_entries() -> BTreeMap<String, DatasetManifestLensEntryV5> {
    const LENS_SPECS: [(&str, u32); 10] = [
        ("domains", DOMAINS_SCHEMA_VERSION),
        ("file-roles", FILE_ROLES_SCHEMA_VERSION),
        ("frequent-change", FREQUENT_CHANGE_SCHEMA_VERSION),
        ("import-traffic", IMPORT_TRAFFIC_SCHEMA_VERSION),
        ("nesting", NESTING_SCHEMA_VERSION),
        ("package-sizes", PACKAGE_SIZES_SCHEMA_VERSION),
        ("placement", PLACEMENT_SCHEMA_VERSION),
        ("proximity", PROXIMITY_SCHEMA_VERSION),
        (
            "responsibility-groups",
            RESPONSIBILITY_GROUPS_SCHEMA_VERSION,
        ),
        ("rules", RULES_SCHEMA_VERSION),
    ];
    LENS_SPECS
        .into_iter()
        .map(|(id, schema_version)| {
            (
                id.to_owned(),
                DatasetManifestLensEntryV5 {
                    file: lens_file(id),
                    schema_version,
                },
            )
        })
        .collect()
}
