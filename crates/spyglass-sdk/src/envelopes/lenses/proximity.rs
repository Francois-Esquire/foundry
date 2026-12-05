use std::collections::BTreeMap;

use rustc_hash::{FxHashMap, FxHashSet};
use serde::{Deserialize, Serialize};
use spyglass_core::evolution::coupling::{CouplingContext, CouplingScope, StaticPathRelation};
use spyglass_core::internals::pipeline::PackageInternals;
use spyglass_core::lenses::{directory_distance, folder_of, root_relative, root_relative_folder};
use spyglass_core::workspace::ingest::WorkspaceReport;

use crate::discovery::DiscoveredPackage;
use crate::surface_envelope::SurfaceReportV35;

use super::super::places::missing_internals_packages;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProximityGroupV1 {
    pub apart: Vec<String>,
    pub files: Vec<String>,
    pub responsibilities: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProximityFolderV1 {
    pub folder: String,
    pub groups: Vec<ProximityGroupV1>,
    pub package: String,
    pub unresolved: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProximityFileV1 {
    pub distance: usize,
    pub file: String,
    pub folder: String,
    pub package: String,
    pub responsibility: String,
    pub responsibility_folder: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProximityCoChangeV1 {
    pub co_change_commits: usize,
    pub distance: usize,
    pub id: String,
    pub jaccard: f64,
    pub left: String,
    pub right: String,
    pub scope: CouplingScope,
    pub static_path: StaticPathRelation,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProximityApartV1 {
    pub co_changes: Vec<ProximityCoChangeV1>,
    pub files: Vec<ProximityFileV1>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProximityPackageV1 {
    pub id: String,
    pub unresolved: usize,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProximityEnvelope {
    pub apart: ProximityApartV1,
    pub close: Vec<ProximityFolderV1>,
    pub missing: Vec<String>,
    pub packages: Vec<ProximityPackageV1>,
}

fn unordered_pair_key(a: &str, b: &str) -> (String, String) {
    if a <= b {
        (a.to_owned(), b.to_owned())
    } else {
        (b.to_owned(), a.to_owned())
    }
}

fn responsibility_components(
    nodes: &[String],
    related: &FxHashSet<(String, String)>,
) -> Vec<Vec<String>> {
    let mut parent: Vec<usize> = (0..nodes.len()).collect();
    let find = |mut idx: usize, parent: &[usize]| -> usize {
        while parent[idx] != idx {
            idx = parent[idx];
        }
        idx
    };
    for i in 0..nodes.len() {
        for j in (i + 1)..nodes.len() {
            if related.contains(&unordered_pair_key(&nodes[i], &nodes[j])) {
                let ra = find(i, &parent);
                let rb = find(j, &parent);
                parent[ra] = rb;
            }
        }
    }
    let mut groups: FxHashMap<usize, Vec<String>> = FxHashMap::default();
    for (idx, node) in nodes.iter().enumerate() {
        let root = find(idx, &parent);
        groups.entry(root).or_default().push(node.clone());
    }
    let mut out: Vec<Vec<String>> = groups
        .into_values()
        .map(|mut g| {
            g.sort();
            g
        })
        .collect();
    out.sort_by(|a, b| {
        a.first()
            .map_or("", String::as_str)
            .cmp(b.first().map_or("", String::as_str))
    });
    out
}

#[must_use]
pub fn build_proximity_envelope(
    packages: &[DiscoveredPackage],
    surfaces: &BTreeMap<String, SurfaceReportV35>,
    internals: &BTreeMap<String, PackageInternals>,
    workspace: &WorkspaceReport,
) -> ProximityEnvelope {
    let missing = missing_internals_packages(packages, surfaces, internals);

    let source_pairs: Vec<&_> = workspace
        .evolution
        .couplings
        .iter()
        .filter(|pair| pair.context == CouplingContext::SourceSource)
        .collect();

    let mut apart_files: Vec<ProximityFileV1> = Vec::new();
    let mut pkg_summaries: Vec<ProximityPackageV1> = Vec::new();

    for pkg in packages {
        let Some(int) = internals.get(&pkg.id) else {
            continue;
        };
        let root = &int.topology.package.root;
        let dominant: FxHashMap<&str, String> = int
            .responsibilities
            .regions
            .iter()
            .map(|r| {
                (
                    r.id.as_str(),
                    root_relative_folder(root, &r.path.dominant_directory.id),
                )
            })
            .collect();

        let mut unresolved = 0usize;
        for m in &int.responsibilities.modules {
            let Some(region) = m.region.as_deref() else {
                unresolved += 1;
                continue;
            };
            if m.path_agrees_with_region != Some(false) {
                continue;
            }
            let Some(resp_folder) = dominant.get(region) else {
                continue;
            };
            let folder = root_relative_folder(root, &m.directory);
            apart_files.push(ProximityFileV1 {
                distance: directory_distance(&folder, resp_folder),
                file: root_relative(root, &m.module),
                folder,
                package: pkg.id.clone(),
                responsibility: region.to_owned(),
                responsibility_folder: resp_folder.clone(),
            });
        }
        pkg_summaries.push(ProximityPackageV1 {
            id: pkg.id.clone(),
            unresolved,
        });
    }
    apart_files.sort_by(|a, b| a.file.cmp(&b.file));
    pkg_summaries.sort_by(|a, b| a.id.cmp(&b.id));

    let apart_set: FxHashSet<&str> = apart_files.iter().map(|f| f.file.as_str()).collect();

    let mut close_folders: Vec<ProximityFolderV1> = Vec::new();
    for pkg in packages {
        let Some(int) = internals.get(&pkg.id) else {
            continue;
        };
        let root = &int.topology.package.root;
        let mut related: FxHashSet<(String, String)> = int
            .responsibilities
            .relationships
            .iter()
            .map(|r| unordered_pair_key(&r.from, &r.to))
            .collect();

        let mut region_of: FxHashMap<String, &str> = FxHashMap::default();
        for region in &int.responsibilities.regions {
            for module in &region.modules {
                region_of.insert(root_relative(root, module), region.id.as_str());
            }
        }
        for pair in &source_pairs {
            if let (Some(&left), Some(&right)) =
                (region_of.get(&pair.left), region_of.get(&pair.right))
                && left != right
            {
                related.insert(unordered_pair_key(left, right));
            }
        }

        type FolderBucket = (BTreeMap<String, Vec<String>>, usize);
        let mut by_folder: BTreeMap<String, FolderBucket> = BTreeMap::new();
        for m in &int.responsibilities.modules {
            let folder = root_relative_folder(root, &m.directory);
            let entry = by_folder.entry(folder).or_default();
            match m.region.as_deref() {
                None => entry.1 += 1,
                Some(region) => {
                    entry
                        .0
                        .entry(region.to_owned())
                        .or_default()
                        .push(root_relative(root, &m.module));
                }
            }
        }

        for (folder, (files_by_region, unresolved)) in by_folder {
            let region_keys: Vec<String> = files_by_region.keys().cloned().collect();
            let groups = responsibility_components(&region_keys, &related);
            if groups.len() < 2 {
                continue;
            }
            let out_groups = groups
                .into_iter()
                .map(|responsibilities| {
                    let mut members: Vec<String> = responsibilities
                        .iter()
                        .flat_map(|r| files_by_region.get(r).into_iter().flatten().cloned())
                        .collect();
                    members.sort();
                    let apart = members
                        .iter()
                        .filter(|f| apart_set.contains(f.as_str()))
                        .cloned()
                        .collect();
                    ProximityGroupV1 {
                        apart,
                        files: members,
                        responsibilities,
                    }
                })
                .collect();
            close_folders.push(ProximityFolderV1 {
                folder,
                groups: out_groups,
                package: pkg.id.clone(),
                unresolved,
            });
        }
    }
    close_folders.sort_by(|a, b| {
        a.folder
            .cmp(&b.folder)
            .then_with(|| a.package.cmp(&b.package))
    });

    let mut apart_co_changes: Vec<ProximityCoChangeV1> = source_pairs
        .into_iter()
        .filter_map(|pair| {
            let distance = directory_distance(folder_of(&pair.left), folder_of(&pair.right));
            (distance > 0).then(|| ProximityCoChangeV1 {
                co_change_commits: pair.co_change_commits,
                distance,
                id: pair.id.clone(),
                jaccard: pair.jaccard,
                left: pair.left.clone(),
                right: pair.right.clone(),
                scope: pair.scope,
                static_path: pair.static_path,
            })
        })
        .collect();
    apart_co_changes.sort_by(|a, b| a.id.cmp(&b.id));

    ProximityEnvelope {
        apart: ProximityApartV1 {
            co_changes: apart_co_changes,
            files: apart_files,
        },
        close: close_folders,
        missing,
        packages: pkg_summaries,
    }
}
