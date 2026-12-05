use std::collections::BTreeMap;

use serde_json::Value;

use crate::ordering::js_locale_compare;

use super::types::{
    DEPENDENCY_INVENTORY_SCHEMA_VERSION, DeclaredDependencies, DependencyAnalysisAvailability,
    DependencyInventory, DependencyInventoryPackage, DependencyPackageRole, SkipReason,
    SkippedDirectory,
};

pub struct InventoryPackageManifest {
    pub path: String,
    pub role: DependencyPackageRole,
    pub analysis: DependencyAnalysisAvailability,
    pub manifest_json: String,
}

#[must_use]
pub fn extract_declared_dependencies(manifest: &Value) -> DeclaredDependencies {
    let read_map = |key: &str| -> Option<BTreeMap<String, String>> {
        let obj = manifest.get(key)?.as_object()?;
        let mut out = BTreeMap::new();
        for (dep, range) in obj {
            if let Some(range_str) = range.as_str() {
                out.insert(dep.clone(), range_str.to_owned());
            }
        }
        Some(out)
    };
    DeclaredDependencies {
        dependencies: read_map("dependencies"),
        dev_dependencies: read_map("devDependencies"),
        peer_dependencies: read_map("peerDependencies"),
        optional_dependencies: read_map("optionalDependencies"),
    }
}

pub(crate) fn parse_inventory_package(
    root_basename: &str,
    entry: &InventoryPackageManifest,
) -> Result<DependencyInventoryPackage, (String, String)> {
    let manifest_path = || {
        if entry.path.is_empty() {
            "package.json".to_owned()
        } else {
            format!("{}/package.json", entry.path)
        }
    };
    let manifest: Value = serde_json::from_str(&entry.manifest_json)
        .map_err(|err| (manifest_path(), format!("Invalid JSON: {err}")))?;
    if !manifest.is_object() {
        return Err((manifest_path(), "Expected JSON object".to_owned()));
    }
    let name = manifest
        .get("name")
        .and_then(Value::as_str)
        .map_or_else(|| root_basename.to_owned(), str::to_owned);
    let mut optional_peers: Vec<String> = manifest
        .get("peerDependenciesMeta")
        .and_then(Value::as_object)
        .map(|meta| {
            meta.iter()
                .filter(|(_, val)| {
                    val.as_object()
                        .and_then(|obj| obj.get("optional"))
                        .and_then(Value::as_bool)
                        == Some(true)
                })
                .map(|(peer, _)| peer.clone())
                .collect()
        })
        .unwrap_or_default();
    optional_peers.sort();
    let id = match entry.role {
        DependencyPackageRole::Root => "workspace-root:".to_owned(),
        DependencyPackageRole::Workspace => name.clone(),
    };
    let version = manifest
        .get("version")
        .and_then(Value::as_str)
        .map(str::to_owned);
    Ok(DependencyInventoryPackage {
        analysis: entry.analysis,
        declared_dependencies: extract_declared_dependencies(&manifest),
        id,
        name,
        optional_peers: (!optional_peers.is_empty()).then_some(optional_peers),
        path: entry.path.clone(),
        role: entry.role,
        version,
    })
}

pub fn build_dependency_inventory(
    root_basename: &str,
    manifests: &[InventoryPackageManifest],
    skipped: &[SkippedDirectory],
) -> Result<DependencyInventory, (String, String)> {
    let mut packages: Vec<DependencyInventoryPackage> = manifests
        .iter()
        .map(|entry| parse_inventory_package(root_basename, entry))
        .collect::<Result<Vec<_>, _>>()?;
    packages.sort_by(|a, b| js_locale_compare(&a.id, &b.id));
    let filtered_skipped = skipped
        .iter()
        .filter(|entry| entry.reason != SkipReason::AnalysisUnsupported)
        .cloned()
        .collect();
    Ok(DependencyInventory {
        graph: None,
        packages,
        schema_version: DEPENDENCY_INVENTORY_SCHEMA_VERSION,
        skipped: filtered_skipped,
        usage: None,
    })
}
