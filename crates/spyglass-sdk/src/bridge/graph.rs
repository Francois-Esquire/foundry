use std::collections::{BTreeMap, BTreeSet};

use rustc_hash::{FxHashMap, FxHashSet};

use spyglass_core::evolution::churn::{ModuleDependencyEdge, ROOT_OWNER, WorkspaceModuleGraph};
use spyglass_core::surface::gravity::{DirectedGraph, GravityMetrics, measure_gravity};
use spyglass_ts::types::WorkspaceSnapshot;

use crate::discovery::{DiscoveredPackage, is_excluded_analysis_source, path_within_package};

#[must_use]
pub fn build_workspace_module_graph(
    packages: &[DiscoveredPackage],
    snapshot: &WorkspaceSnapshot,
) -> WorkspaceModuleGraph {
    let mut package_roots: FxHashMap<String, String> = FxHashMap::default();
    let mut owners: FxHashMap<String, String> = FxHashMap::default();

    for pkg in packages {
        if !pkg.path.is_empty() {
            package_roots.insert(pkg.path.clone(), pkg.id.clone());
        }
        for file in &pkg.files {
            owners.insert(file.clone(), pkg.id.clone());
        }
    }

    let mut module_set: BTreeSet<String> = BTreeSet::new();
    for file in &snapshot.source_files {
        if is_excluded_analysis_source(file) {
            continue;
        }
        module_set.insert(file.clone());
    }

    let mut edge_type_only: BTreeMap<(String, String), Option<bool>> = BTreeMap::new();
    if let Some(cruised) = &snapshot.module_edges {
        for m in cruised {
            if is_excluded_analysis_source(&m.source) {
                continue;
            }
            module_set.insert(m.source.clone());
            for dep in &m.dependencies {
                if !dep.could_not_resolve && !dep.core_module && !dep.resolved.is_empty() {
                    if m.source == dep.resolved || is_excluded_analysis_source(&dep.resolved) {
                        continue;
                    }
                    module_set.insert(dep.resolved.clone());
                    let is_type_only = dep.dependency_types.iter().any(|t| t == "type-only");
                    let key = (m.source.clone(), dep.resolved.clone());
                    edge_type_only
                        .entry(key)
                        .and_modify(|existing| {
                            if !is_type_only {
                                *existing = Some(false);
                            }
                        })
                        .or_insert(Some(is_type_only));
                }
            }
        }
    } else {
        for (source, imports) in &snapshot.file_imports {
            if is_excluded_analysis_source(source) {
                continue;
            }
            module_set.insert(source.clone());
            for imp in imports {
                if let Some(target) = &imp.resolved_file {
                    if source == target || is_excluded_analysis_source(target) {
                        continue;
                    }
                    module_set.insert(target.clone());
                    let key = (source.clone(), target.clone());
                    edge_type_only.entry(key).or_insert(None);
                }
            }
        }
    }

    for module in &module_set {
        if !owners.contains_key(module)
            && let Some(owner) = owner_package_of_file(module, packages)
        {
            owners.insert(module.clone(), owner.to_owned());
        }
    }

    let edges = edge_type_only
        .into_iter()
        .map(|((from_file, to_file), type_only)| ModuleDependencyEdge {
            from_file,
            to_file,
            type_only,
        })
        .collect();

    WorkspaceModuleGraph {
        modules: module_set.into_iter().collect(),
        edges,
        owners,
        package_roots,
    }
}

#[must_use]
pub fn compute_package_gravity(
    packages: &[DiscoveredPackage],
    module_graph: &WorkspaceModuleGraph,
) -> BTreeMap<String, GravityMetrics> {
    let nodes: Vec<&str> = packages.iter().map(|p| p.id.as_str()).collect();
    let pkg_edges = module_graph.package_edges();
    let edges: Vec<(&str, &str)> = pkg_edges
        .iter()
        .map(|(from, to)| (from.as_str(), to.as_str()))
        .collect();
    let graph = DirectedGraph::new(nodes, edges);
    measure_gravity(&graph).into_iter().collect()
}

#[must_use]
pub fn compute_module_gravity(
    module_graph: &WorkspaceModuleGraph,
) -> BTreeMap<String, GravityMetrics> {
    let owned_modules: Vec<&str> = module_graph
        .modules
        .iter()
        .filter(|m| module_graph.owner_of(m) != ROOT_OWNER)
        .map(String::as_str)
        .collect();
    let owned_set: FxHashSet<&str> = owned_modules.iter().copied().collect();
    let edges: Vec<(&str, &str)> = module_graph
        .edges
        .iter()
        .filter(|e| {
            owned_set.contains(e.from_file.as_str()) && owned_set.contains(e.to_file.as_str())
        })
        .map(|e| (e.from_file.as_str(), e.to_file.as_str()))
        .collect();
    let graph = DirectedGraph::new(owned_modules, edges);
    measure_gravity(&graph).into_iter().collect()
}

fn non_root_owner_package<'a>(file: &str, packages: &'a [DiscoveredPackage]) -> Option<&'a str> {
    packages
        .iter()
        .filter(|pkg| !pkg.path.is_empty() && path_within_package(file, &pkg.path))
        .max_by_key(|pkg| pkg.path.len())
        .map(|pkg| pkg.id.as_str())
}

pub(crate) fn owner_package_of_file<'a>(
    file: &str,
    packages: &'a [DiscoveredPackage],
) -> Option<&'a str> {
    non_root_owner_package(file, packages).or_else(|| {
        packages
            .iter()
            .find(|pkg| pkg.path.is_empty())
            .map(|pkg| pkg.id.as_str())
    })
}

pub(crate) fn owner_of_file<'a>(
    file: &str,
    all_packages: &'a [DiscoveredPackage],
    module_graph: &'a WorkspaceModuleGraph,
) -> &'a str {
    non_root_owner_package(file, all_packages)
        .or_else(|| module_graph.owners.get(file).map(String::as_str))
        .or_else(|| {
            all_packages
                .iter()
                .find(|p| p.path.is_empty())
                .map(|p| p.id.as_str())
        })
        .unwrap_or(ROOT_OWNER)
}
