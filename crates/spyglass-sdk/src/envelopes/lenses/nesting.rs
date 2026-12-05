use std::collections::BTreeMap;

use rustc_hash::FxHashMap;
use serde::{Deserialize, Serialize};
use spyglass_core::internals::pipeline::PackageInternals;
use spyglass_core::lenses::{WORKSPACE_ROOT, folder_of, root_relative_folder};

use crate::discovery::DiscoveredPackage;
use crate::surface_envelope::SurfaceReportV35;

use super::super::modules::SemanticsModuleIndexV5;
use super::super::places::missing_internals_packages;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NestingFolderCountsV1 {
    pub descendant: usize,
    pub direct: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NestingFolderV1 {
    pub file_counts: NestingFolderCountsV1,
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub package: Option<String>,
    pub package_root: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path_region: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NestingPathRegionV1 {
    pub files: usize,
    pub id: String,
    pub package: String,
    pub primary_files: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NestingSeamV1 {
    pub from: String,
    pub import_sites: usize,
    pub module_edges: usize,
    pub package: String,
    pub symbol_flow: usize,
    pub to: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NestingEnvelope {
    pub folders: Vec<NestingFolderV1>,
    pub missing: Vec<String>,
    pub path_regions: Vec<NestingPathRegionV1>,
    pub seams: Vec<NestingSeamV1>,
}

fn nesting_root_folder(path: &str) -> &str {
    if path.is_empty() {
        WORKSPACE_ROOT
    } else {
        path
    }
}

fn nesting_chain(folder: &str, root_is_package: bool) -> Vec<String> {
    let mut folders = Vec::new();
    let mut current = folder;
    while current != WORKSPACE_ROOT {
        folders.push(current.to_owned());
        current = folder_of(current);
    }
    if root_is_package {
        folders.push(WORKSPACE_ROOT.to_owned());
    }
    folders
}

#[must_use]
pub fn build_nesting_envelope(
    packages: &[DiscoveredPackage],
    surfaces: &BTreeMap<String, SurfaceReportV35>,
    internals: &BTreeMap<String, PackageInternals>,
    module_index: &SemanticsModuleIndexV5,
) -> NestingEnvelope {
    let missing = missing_internals_packages(packages, surfaces, internals);

    let roots: FxHashMap<&str, &str> = packages
        .iter()
        .filter(|pkg| surfaces.contains_key(&pkg.id))
        .map(|pkg| (nesting_root_folder(&pkg.path), pkg.id.as_str()))
        .collect();
    let root_is_package = roots.contains_key(WORKSPACE_ROOT);

    let mut folders: BTreeMap<String, NestingFolderV1> = BTreeMap::new();
    let ensure_chain = |start: &str, folders: &mut BTreeMap<String, NestingFolderV1>| {
        let chain = nesting_chain(start, root_is_package);
        for id in &chain {
            if !folders.contains_key(id) {
                let above = nesting_chain(id, root_is_package);
                let parent = above.get(1).cloned();
                let package = above
                    .iter()
                    .find_map(|f| roots.get(f.as_str()).map(|&p| p.to_owned()));
                folders.insert(
                    id.clone(),
                    NestingFolderV1 {
                        file_counts: NestingFolderCountsV1::default(),
                        id: id.clone(),
                        package,
                        package_root: roots.contains_key(id.as_str()),
                        parent,
                        path_region: None,
                    },
                );
            }
        }
        chain
    };

    for module in &module_index.modules {
        let chain = ensure_chain(folder_of(&module.id), &mut folders);
        if let Some((own, above)) = chain.split_first() {
            if let Some(entry) = folders.get_mut(own) {
                entry.file_counts.direct += 1;
                entry.file_counts.descendant += 1;
            }
            for anc in above {
                if let Some(entry) = folders.get_mut(anc) {
                    entry.file_counts.descendant += 1;
                }
            }
        }
    }
    for &root in roots.keys() {
        let _ = ensure_chain(root, &mut folders);
    }

    let mut regions_by_pkg: FxHashMap<&str, FxHashMap<String, String>> = FxHashMap::default();
    let mut path_regions = Vec::new();
    let mut seams = Vec::new();

    for pkg in packages {
        let Some(int) = internals.get(&pkg.id) else {
            continue;
        };
        let pkg_root = &int.topology.package.root;
        let dir_map: FxHashMap<String, String> = int
            .topology
            .directories
            .iter()
            .map(|d| (root_relative_folder(pkg_root, &d.id), d.region.clone()))
            .collect();
        regions_by_pkg.insert(pkg.id.as_str(), dir_map);

        for region in &int.topology.regions {
            path_regions.push(NestingPathRegionV1 {
                files: region.modules,
                id: region.id.clone(),
                package: pkg.id.clone(),
                primary_files: region.primary_modules,
            });
        }
        for seam in &int.topology.seams {
            seams.push(NestingSeamV1 {
                from: seam.from.clone(),
                import_sites: seam.import_sites,
                module_edges: seam.module_edges,
                package: pkg.id.clone(),
                symbol_flow: seam.symbol_flow,
                to: seam.to.clone(),
            });
        }
    }

    let mut out_folders: Vec<NestingFolderV1> = folders
        .into_values()
        .map(|mut folder| {
            folder.path_region = folder.package.as_deref().and_then(|pkg_id| {
                regions_by_pkg
                    .get(pkg_id)
                    .and_then(|m| m.get(&folder.id).cloned())
            });
            folder
        })
        .collect();
    out_folders.sort_by(|a, b| a.id.cmp(&b.id));
    path_regions.sort_by(|a, b| a.package.cmp(&b.package).then_with(|| a.id.cmp(&b.id)));
    seams.sort_by(|a, b| {
        a.package
            .cmp(&b.package)
            .then_with(|| a.from.cmp(&b.from))
            .then_with(|| a.to.cmp(&b.to))
    });

    NestingEnvelope {
        folders: out_folders,
        missing,
        path_regions,
        seams,
    }
}
