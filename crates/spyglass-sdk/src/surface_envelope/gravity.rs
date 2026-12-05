use indexmap::IndexMap;
use rustc_hash::{FxHashMap, FxHashSet};
use serde::{Deserialize, Serialize};
use spyglass_core::discovery::{FileKind, ModuleRole, classify_file};
use spyglass_core::evolution::churn::{ModuleDependencyEdge, ROOT_OWNER};
use spyglass_core::ordering::{js_locale_compare, share};
use spyglass_core::surface::gravity::{DirectedGraph, GravityMetrics, measure_gravity};
use spyglass_ts::types::PackageLocalFacts;

use crate::bridge::parse_module_role_kind;
use crate::discovery::path_within_package;

use super::types::SurfaceCoreInputV35;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum GravityNodeKindV35 {
    Package,
    Module,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GravityNodeV35 {
    pub id: String,
    pub kind: GravityNodeKindV35,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GravityCycleV35 {
    pub member: bool,
    pub size: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GravityDepthV35 {
    pub downstream: usize,
    pub upstream: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GravityDirectV35 {
    pub fan_in: usize,
    pub fan_out: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GravityReachV35 {
    pub dependencies: f64,
    pub dependents: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GravityTransitiveV35 {
    pub dependencies: usize,
    pub dependents: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DependencyGravityV35 {
    pub cycle: GravityCycleV35,
    pub depth: GravityDepthV35,
    pub direct: GravityDirectV35,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_kind: Option<FileKind>,
    pub node: GravityNodeV35,
    pub reach: GravityReachV35,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<ModuleRole>,
    pub transitive: GravityTransitiveV35,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModuleEdgeConcentrationV35 {
    pub edges: usize,
    pub module: String,
    pub share: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GravityPopulationV35 {
    pub modules: usize,
    pub packages: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DependencyGravityReportV35 {
    pub incoming_concentration: Vec<ModuleEdgeConcentrationV35>,
    pub internal_edges: Vec<ModuleDependencyEdge>,
    pub modules: Vec<DependencyGravityV35>,
    pub outgoing_concentration: Vec<ModuleEdgeConcentrationV35>,
    pub population: GravityPopulationV35,
    pub target: DependencyGravityV35,
}

fn gravity_entry_from_metrics(
    id: &str,
    kind: GravityNodeKindV35,
    metrics: Option<&GravityMetrics>,
    file_kind: Option<FileKind>,
    role: Option<ModuleRole>,
) -> DependencyGravityV35 {
    DependencyGravityV35 {
        cycle: GravityCycleV35 {
            member: metrics.is_some_and(|m| m.cycle_member),
            size: metrics.map_or(0, |m| m.cycle_size),
        },
        depth: GravityDepthV35 {
            downstream: metrics.map_or(0, |m| m.downstream_depth),
            upstream: metrics.map_or(0, |m| m.upstream_depth),
        },
        direct: GravityDirectV35 {
            fan_in: metrics.map_or(0, |m| m.fan_in),
            fan_out: metrics.map_or(0, |m| m.fan_out),
        },
        file_kind,
        node: GravityNodeV35 {
            id: id.to_owned(),
            kind,
        },
        reach: GravityReachV35 {
            dependencies: metrics.map_or(0.0, |m| m.dependency_reach),
            dependents: metrics.map_or(0.0, |m| m.dependent_reach),
        },
        role,
        transitive: GravityTransitiveV35 {
            dependencies: metrics.map_or(0, |m| m.transitive_dependencies),
            dependents: metrics.map_or(0, |m| m.transitive_dependents),
        },
    }
}

fn compute_concentration<'a, F>(
    edges: &[&'a ModuleDependencyEdge],
    module_of: F,
) -> Vec<ModuleEdgeConcentrationV35>
where
    F: Fn(&'a ModuleDependencyEdge) -> &'a str,
{
    let total = edges.len();
    let mut counts: FxHashMap<&str, usize> = FxHashMap::default();
    for edge in edges {
        *counts.entry(module_of(edge)).or_insert(0) += 1;
    }
    let mut result: Vec<ModuleEdgeConcentrationV35> = counts
        .into_iter()
        .map(|(module, count)| ModuleEdgeConcentrationV35 {
            edges: count,
            module: module.to_owned(),
            share: share(count, total),
        })
        .collect();
    result.sort_by(|a, b| {
        b.edges
            .cmp(&a.edges)
            .then_with(|| js_locale_compare(&a.module, &b.module))
    });
    result
}

pub(super) fn build_module_roles_map(
    local_facts: Option<&PackageLocalFacts>,
) -> FxHashMap<String, ModuleRole> {
    let mut roles = FxHashMap::default();
    if let Some(lf) = local_facts {
        for (path, role) in &lf.module_roles {
            let kind = parse_module_role_kind(&role.kind);
            roles.insert(
                path.clone(),
                ModuleRole {
                    entrypoint: role.entrypoint,
                    kind,
                    own_declarations: role.own_declarations,
                    re_exports: role.re_exports,
                },
            );
        }
    }
    roles
}

pub(super) fn build_dependency_gravity_v35(
    input: &SurfaceCoreInputV35<'_>,
) -> DependencyGravityReportV35 {
    let target_id = input.pkg.name.as_deref().unwrap_or(input.pkg.path.as_str());
    let in_boundary = |file: &str| path_within_package(file, &input.pkg.path);

    let mut sorted_graph_modules: Vec<&str> = input
        .module_graph
        .modules
        .iter()
        .map(String::as_str)
        .collect();
    sorted_graph_modules.sort_by(|a, b| js_locale_compare(a, b));

    let mut package_of: IndexMap<&str, &str> = IndexMap::new();
    for &module in &sorted_graph_modules {
        if in_boundary(module) {
            package_of.insert(module, target_id);
            continue;
        }
        let owner = input.module_graph.owner_of(module);
        if owner != ROOT_OWNER {
            package_of.insert(module, owner);
        }
    }

    let mut module_edges: Vec<&ModuleDependencyEdge> = input
        .module_graph
        .edges
        .iter()
        .filter(|e| {
            package_of.contains_key(e.from_file.as_str())
                && package_of.contains_key(e.to_file.as_str())
        })
        .collect();
    module_edges.sort_by(|a, b| {
        js_locale_compare(&a.from_file, &b.from_file)
            .then_with(|| js_locale_compare(&a.to_file, &b.to_file))
    });

    let module_nodes: Vec<&str> = package_of.keys().copied().collect();
    let mod_edge_pairs: Vec<(&str, &str)> = module_edges
        .iter()
        .map(|e| (e.from_file.as_str(), e.to_file.as_str()))
        .collect();
    let mod_graph = DirectedGraph::new(module_nodes.iter().copied(), mod_edge_pairs);
    let mod_metrics = measure_gravity(&mod_graph);

    let mut pkg_node_set: FxHashSet<&str> = package_of.values().copied().collect();
    pkg_node_set.insert(target_id);
    let mut pkg_nodes: Vec<&str> = pkg_node_set.into_iter().collect();
    pkg_nodes.sort_by(|a, b| js_locale_compare(a, b));

    let pkg_edge_pairs: Vec<(&str, &str)> = module_edges
        .iter()
        .filter_map(|e| {
            let from = *package_of.get(e.from_file.as_str())?;
            let to = *package_of.get(e.to_file.as_str())?;
            (from != to).then_some((from, to))
        })
        .collect();
    let pkg_graph = DirectedGraph::new(pkg_nodes.iter().copied(), pkg_edge_pairs);
    let pkg_metrics = measure_gravity(&pkg_graph);

    let roles = build_module_roles_map(input.local_facts);

    let target_modules: Vec<&str> = sorted_graph_modules
        .iter()
        .copied()
        .filter(|m| in_boundary(m))
        .collect();

    let modules: Vec<DependencyGravityV35> = target_modules
        .into_iter()
        .map(|module| {
            let metrics = mod_metrics
                .get(module)
                .or_else(|| input.module_gravity.get(module));
            gravity_entry_from_metrics(
                module,
                GravityNodeKindV35::Module,
                metrics,
                Some(classify_file(module)),
                roles.get(module).copied(),
            )
        })
        .collect();

    let incoming_edges: Vec<&ModuleDependencyEdge> = module_edges
        .iter()
        .copied()
        .filter(|e| in_boundary(&e.to_file) && !in_boundary(&e.from_file))
        .collect();
    let outgoing_edges: Vec<&ModuleDependencyEdge> = module_edges
        .iter()
        .copied()
        .filter(|e| in_boundary(&e.from_file) && !in_boundary(&e.to_file))
        .collect();
    let internal_edges: Vec<ModuleDependencyEdge> = module_edges
        .iter()
        .copied()
        .filter(|e| in_boundary(&e.from_file) && in_boundary(&e.to_file))
        .cloned()
        .collect();

    let target_metrics = pkg_metrics
        .get(target_id)
        .or_else(|| input.package_gravity.get(target_id));

    DependencyGravityReportV35 {
        incoming_concentration: compute_concentration(&incoming_edges, |e| e.to_file.as_str()),
        internal_edges,
        modules,
        outgoing_concentration: compute_concentration(&outgoing_edges, |e| e.from_file.as_str()),
        population: GravityPopulationV35 {
            modules: package_of.len(),
            packages: pkg_nodes.len(),
        },
        target: gravity_entry_from_metrics(
            target_id,
            GravityNodeKindV35::Package,
            target_metrics,
            None,
            None,
        ),
    }
}
