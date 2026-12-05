use rustc_hash::FxHashMap;
use serde::{Deserialize, Serialize};
use spyglass_core::discovery::FileKind;
use spyglass_core::lenses::package_sizes::PackageSizeByKind;
use spyglass_core::workspace::projections::WorkspaceProjections;

use super::super::modules::SemanticsModuleIndexV5;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageSizeModulesV1 {
    pub by_kind: PackageSizeByKind,
    pub total: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageSizeEntryV1 {
    pub analyzed: bool,
    pub id: String,
    pub layer: Option<usize>,
    pub modules: PackageSizeModulesV1,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageSizesEnvelope {
    pub packages: Vec<PackageSizeEntryV1>,
}

#[must_use]
pub fn build_package_sizes_envelope(
    projections: &WorkspaceProjections,
    module_index: &SemanticsModuleIndexV5,
) -> PackageSizesEnvelope {
    let mut by_pkg: FxHashMap<&str, PackageSizeByKind> = FxHashMap::default();
    for module in &module_index.modules {
        let entry = by_pkg.entry(module.package.as_str()).or_default();
        match module.file_kind {
            Some(FileKind::Config) => entry.config += 1,
            Some(FileKind::Other) => entry.other += 1,
            Some(FileKind::Source) => entry.source += 1,
            Some(FileKind::Story) => entry.story += 1,
            Some(FileKind::Test) => entry.test += 1,
            None => entry.unknown += 1,
        }
    }

    let mut packages: Vec<PackageSizeEntryV1> = projections
        .dependency_graph
        .nodes
        .iter()
        .map(|node| {
            let by_kind = by_pkg.get(node.id.as_str()).copied().unwrap_or_default();
            PackageSizeEntryV1 {
                analyzed: node.analyzed,
                id: node.id.clone(),
                layer: node.layer,
                modules: PackageSizeModulesV1 {
                    by_kind,
                    total: by_kind.total(),
                },
            }
        })
        .collect();
    packages.sort_by(|a, b| a.id.cmp(&b.id));

    PackageSizesEnvelope { packages }
}
