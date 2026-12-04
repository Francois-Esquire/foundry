mod algorithms;
mod level;
mod types;

#[cfg(test)]
mod tests;

use rustc_hash::FxHashMap;

use crate::config::policy::WorkspaceGraphPolicy;
use crate::discovery::ModuleRole;
use crate::surface::gravity::articulation_points;

use super::ingest::{WorkspaceBoundary, WorkspaceDependencyEdge, WorkspaceReport};

use algorithms::{
    brandes_directed, find_corridors, reachable_set, reverse_reachable_without_edge,
    undirected_component_sizes_without_edge,
};
use level::{layers_of, longest_chains, measure_level, pairs_reachable, sinks_of, sources_of};

pub use crate::config::policy::WORKSPACE_INTELLIGENCE_POLICY_VERSION;
pub use types::{
    PackageGraphRole, WorkspaceComponent, WorkspaceCorridor, WorkspaceCycleAnalysis,
    WorkspaceEdgeSeparation, WorkspaceEdgeWeights, WorkspaceGraphAnalysis, WorkspaceGraphCaution,
    WorkspaceGraphCautionKind, WorkspaceGraphCenters, WorkspaceGraphCertainty,
    WorkspaceGraphEvidence, WorkspaceGraphEvidenceKind, WorkspaceGraphPopulation,
    WorkspaceGraphSeam, WorkspaceGraphSummary, WorkspaceLayer, WorkspaceLayerAnalysis,
    WorkspaceModuleGraphAnalysis, WorkspaceNodeDepth, WorkspaceNodeDirect, WorkspaceNodeGraphFacts,
    WorkspaceNodeReach, WorkspaceNodeTransitive, WorkspacePackageGraphAnalysis,
    WorkspacePackageGraphEdge, WorkspacePackageGraphRole, WorkspaceRankedNode,
    WorkspaceReachabilitySummary, WorkspaceStrongComponent, WorkspaceTopology,
};

fn graph_density(nodes: usize, edges: usize) -> Option<f64> {
    if nodes < 2 {
        None
    } else {
        Some(edges as f64 / (nodes * (nodes - 1)) as f64)
    }
}

fn role_of(facts: &WorkspaceNodeGraphFacts) -> PackageGraphRole {
    match (facts.direct.fan_in, facts.direct.fan_out) {
        (0, 0) => PackageGraphRole::Isolated,
        (0, _) => PackageGraphRole::Source,
        (_, 0) => PackageGraphRole::Sink,
        _ => PackageGraphRole::Intermediate,
    }
}

fn ranked(mut entries: Vec<WorkspaceRankedNode>, limit: usize) -> Vec<WorkspaceRankedNode> {
    entries.retain(|e| e.value > 0.0);
    entries.sort_by(|a, b| b.value.total_cmp(&a.value).then_with(|| a.id.cmp(&b.id)));
    entries.truncate(limit);
    entries
}

#[must_use]
pub fn analyze_workspace_graph_from_report(workspace: &WorkspaceReport) -> WorkspaceGraphAnalysis {
    analyze_workspace_graph_from_report_with_policy(workspace, &WorkspaceGraphPolicy::default())
}

#[must_use]
pub fn analyze_workspace_graph_from_report_with_policy(
    workspace: &WorkspaceReport,
    policy: &WorkspaceGraphPolicy,
) -> WorkspaceGraphAnalysis {
    let graph = &workspace.graph;

    let package_nodes: Vec<String> = graph.packages.iter().map(|p| p.package.clone()).collect();
    let mut usage_only_edges: Vec<String> = graph
        .dependency_edges
        .iter()
        .filter(|e| e.module_edges == 0)
        .map(|e| e.id.clone())
        .collect();
    usage_only_edges.sort();
    usage_only_edges.dedup();

    let mut import_edges: Vec<&WorkspaceDependencyEdge> = graph
        .dependency_edges
        .iter()
        .filter(|e| e.module_edges > 0)
        .collect();
    import_edges.sort_by(|a, b| a.id.cmp(&b.id));

    let pkg_edge_pairs: Vec<(String, String)> = import_edges
        .iter()
        .map(|e| (e.from.clone(), e.to.clone()))
        .collect();
    let packages = measure_level(package_nodes, pkg_edge_pairs, true);

    let module_nodes: Vec<String> = graph.modules.iter().map(|m| m.id.clone()).collect();
    let module_edge_pairs: Vec<(String, String)> = graph
        .module_edges
        .iter()
        .map(|e| (e.from.clone(), e.to.clone()))
        .collect();
    let modules = measure_level(module_nodes, module_edge_pairs, false);

    let (node_cb, edge_cb_map) = brandes_directed(&packages.ig);
    let articulations = articulation_points(&packages.graph);
    let mut articulation_sorted: Vec<String> = articulations.bridges.iter().cloned().collect();
    articulation_sorted.sort();

    let anchored_map: FxHashMap<&str, bool> = graph
        .packages
        .iter()
        .map(|p| (p.package.as_str(), p.anchored))
        .collect();
    let analyzed_map: FxHashMap<&str, bool> = graph
        .packages
        .iter()
        .map(|p| (p.package.as_str(), p.analyzed))
        .collect();
    let idx_of: FxHashMap<&str, usize> = packages
        .graph
        .nodes
        .iter()
        .enumerate()
        .map(|(i, id)| (id.as_str(), i))
        .collect();

    let package_analyses: Vec<WorkspacePackageGraphAnalysis> = packages
        .graph
        .nodes
        .iter()
        .enumerate()
        .map(|(idx, id)| {
            let facts = &packages.facts[id];
            WorkspacePackageGraphAnalysis {
                analyzed: analyzed_map.get(id.as_str()).copied().unwrap_or(false),
                anchored: anchored_map.get(id.as_str()).copied().unwrap_or(false),
                articulation: articulations.bridges.contains(id),
                betweenness: node_cb[idx],
                component: facts.component.clone(),
                cycle: facts.cycle,
                depth: facts.depth,
                direct: facts.direct,
                layer: facts.layer,
                package: id.clone(),
                reach: facts.reach,
                role: role_of(facts),
                strong_component: facts.strong_component.clone(),
                transitive: facts.transitive,
            }
        })
        .collect();

    let boundaries_by_id: FxHashMap<&str, &WorkspaceBoundary> = workspace
        .boundaries
        .boundaries
        .iter()
        .map(|b| (b.id.as_str(), b))
        .collect();

    let edges: Vec<WorkspacePackageGraphEdge> = import_edges
        .iter()
        .map(|edge| {
            let boundary = boundaries_by_id.get(edge.id.as_str()).copied();
            let (betweenness, severed_pairs, alternative_routes, weak_bridge, separates) =
                match (idx_of.get(edge.from.as_str()), idx_of.get(edge.to.as_str())) {
                    (Some(&u), Some(&v)) => {
                        let cb = edge_cb_map.get(&(u, v)).copied().unwrap_or(0.0);
                        let mut lost = 0usize;
                        let mut direct = false;
                        for (src, targets) in packages.reach_down.iter().enumerate() {
                            if src != u && !packages.reach_up[u][src] {
                                continue;
                            }
                            let after = reachable_set(&packages.ig.adj, src, Some((u, v)));
                            if src == u {
                                direct = after[v];
                            }
                            for &dst in targets {
                                if !after[dst] {
                                    lost += 1;
                                }
                            }
                        }
                        let severed = lost.saturating_sub(usize::from(!direct));
                        let can_reach_v = reverse_reachable_without_edge(&packages.ig, v, (u, v));
                        let alt_routes = packages.ig.adj[u]
                            .iter()
                            .filter(|&&hop| hop != v && can_reach_v[hop])
                            .count();
                        let split = undirected_component_sizes_without_edge(&packages.ig, u, v);
                        let (wb, sep) = match split {
                            Some((from_sz, to_sz)) => (
                                true,
                                Some(WorkspaceEdgeSeparation {
                                    from: from_sz,
                                    to: to_sz,
                                }),
                            ),
                            None => (false, None),
                        };
                        (cb, severed, alt_routes, wb, sep)
                    }
                    _ => (0.0, 0, 0, false, None),
                };

            WorkspacePackageGraphEdge {
                alternative_routes,
                betweenness,
                from: edge.from.clone(),
                id: edge.id.clone(),
                separates,
                severed_pairs,
                to: edge.to.clone(),
                verified: edge.verified,
                weak_bridge,
                weights: WorkspaceEdgeWeights {
                    distinct_symbols: boundary.map(|b| b.symbols.distinct),
                    import_sites: boundary.map(|b| b.import_sites),
                    module_edges: edge.module_edges,
                    references: boundary.and_then(|b| b.symbols.references),
                },
            }
        })
        .collect();

    let mut seams: Vec<WorkspaceGraphSeam> = edges
        .iter()
        .filter(|edge| {
            edge.severed_pairs >= policy.seam_min_severed_pairs
                || (edge.weak_bridge
                    && edge
                        .separates
                        .is_some_and(|s| s.from.min(s.to) >= policy.seam_min_region_size))
        })
        .map(|edge| {
            let mut anchored_ends = Vec::new();
            if anchored_map
                .get(edge.from.as_str())
                .copied()
                .unwrap_or(false)
            {
                anchored_ends.push(edge.from.clone());
            }
            if anchored_map.get(edge.to.as_str()).copied().unwrap_or(false) {
                anchored_ends.push(edge.to.clone());
            }
            let mut evidence = vec![
                WorkspaceGraphEvidence {
                    entities: vec![edge.id.clone()],
                    kind: WorkspaceGraphEvidenceKind::DependencyEdge,
                    value: Some(serde_json::json!(edge.weights.module_edges)),
                },
                WorkspaceGraphEvidence {
                    entities: vec![edge.id.clone()],
                    kind: WorkspaceGraphEvidenceKind::Reachability,
                    value: Some(serde_json::json!(edge.severed_pairs)),
                },
                WorkspaceGraphEvidence {
                    entities: vec![edge.id.clone()],
                    kind: WorkspaceGraphEvidenceKind::ShortestPath,
                    value: Some(serde_json::json!(edge.betweenness)),
                },
            ];
            if edge.weak_bridge {
                evidence.push(WorkspaceGraphEvidence {
                    entities: vec![edge.id.clone()],
                    kind: WorkspaceGraphEvidenceKind::Component,
                    value: Some(serde_json::json!(true)),
                });
            }
            for id in &anchored_ends {
                evidence.push(WorkspaceGraphEvidence {
                    entities: vec![id.clone()],
                    kind: WorkspaceGraphEvidenceKind::Anchor,
                    value: None,
                });
            }
            WorkspaceGraphSeam {
                alternative_paths: Some(edge.alternative_routes),
                anchored: anchored_ends,
                boundary: edge.id.clone(),
                bridge_strength: Some(edge.betweenness),
                downstream_packages: packages
                    .facts
                    .get(&edge.to)
                    .map_or(0, |f| f.transitive.dependencies)
                    + 1,
                evidence,
                from: edge.from.clone(),
                id: edge.id.clone(),
                severed_pairs: edge.severed_pairs,
                to: edge.to.clone(),
                upstream_packages: packages
                    .facts
                    .get(&edge.from)
                    .map_or(0, |f| f.transitive.dependents)
                    + 1,
                weak_bridge: edge.weak_bridge,
            }
        })
        .collect();
    seams.sort_by(|a, b| {
        b.severed_pairs
            .cmp(&a.severed_pairs)
            .then_with(|| {
                b.bridge_strength
                    .unwrap_or(0.0)
                    .total_cmp(&a.bridge_strength.unwrap_or(0.0))
            })
            .then_with(|| a.id.cmp(&b.id))
    });

    let (corridors, capped) = find_corridors(&packages.graph.nodes, &packages.ig, policy);

    let module_role_map: FxHashMap<&str, ModuleRole> = graph
        .modules
        .iter()
        .filter_map(|m| m.role.map(|r| (m.id.as_str(), r)))
        .collect();
    let module_pkg_map: FxHashMap<&str, &str> = graph
        .modules
        .iter()
        .filter_map(|m| m.package.as_deref().map(|p| (m.id.as_str(), p)))
        .collect();

    let module_analyses: Vec<WorkspaceModuleGraphAnalysis> = modules
        .graph
        .nodes
        .iter()
        .map(|id| {
            let facts = &modules.facts[id];
            WorkspaceModuleGraphAnalysis {
                component: facts.component.clone(),
                cycle: facts.cycle,
                depth: facts.depth,
                direct: facts.direct,
                layer: facts.layer,
                module: id.clone(),
                package: module_pkg_map.get(id.as_str()).map(|&p| p.to_owned()),
                reach: facts.reach,
                role: module_role_map.get(id.as_str()).copied(),
                strong_component: facts.strong_component.clone(),
                transitive: facts.transitive,
            }
        })
        .collect();

    let centers = WorkspaceGraphCenters {
        bridge_packages: ranked(
            package_analyses
                .iter()
                .map(|p| WorkspaceRankedNode {
                    id: p.package.clone(),
                    role: None,
                    value: p.betweenness,
                })
                .collect(),
            policy.top_packages,
        ),
        high_dependency_reach_packages: ranked(
            package_analyses
                .iter()
                .map(|p| WorkspaceRankedNode {
                    id: p.package.clone(),
                    role: None,
                    value: p.transitive.dependencies as f64,
                })
                .collect(),
            policy.top_packages,
        ),
        high_dependent_reach_packages: ranked(
            package_analyses
                .iter()
                .map(|p| WorkspaceRankedNode {
                    id: p.package.clone(),
                    role: None,
                    value: p.transitive.dependents as f64,
                })
                .collect(),
            policy.top_packages,
        ),
        high_fan_in_modules: ranked(
            module_analyses
                .iter()
                .map(|m| WorkspaceRankedNode {
                    id: m.module.clone(),
                    role: m.role,
                    value: m.direct.fan_in as f64,
                })
                .collect(),
            policy.top_modules,
        ),
        high_fan_in_packages: ranked(
            package_analyses
                .iter()
                .map(|p| WorkspaceRankedNode {
                    id: p.package.clone(),
                    role: None,
                    value: p.direct.fan_in as f64,
                })
                .collect(),
            policy.top_packages,
        ),
        high_fan_out_packages: ranked(
            package_analyses
                .iter()
                .map(|p| WorkspaceRankedNode {
                    id: p.package.clone(),
                    role: None,
                    value: p.direct.fan_out as f64,
                })
                .collect(),
            policy.top_packages,
        ),
    };

    let package_layers = layers_of(&packages);
    let module_layers = layers_of(&modules);
    let layers = WorkspaceLayerAnalysis {
        max_module_depth: module_layers.len().saturating_sub(1),
        max_package_depth: package_layers.len().saturating_sub(1),
        module_layers,
        package_layers,
    };

    let coverage = &workspace.ingestion.coverage;
    let mut cautions = Vec::new();
    if !coverage.complete {
        cautions.push(WorkspaceGraphCaution {
            detail: format!(
                "{} of {} packages analyzed; edges touching unanalyzed packages are known only from the analyzed side, so fan-in, fan-out, reach, seams, and corridors are lower bounds",
                coverage.packages_analyzed,
                coverage.population.unwrap_or(coverage.packages_known)
            ),
            entities: coverage.missing_packages.clone(),
            kind: WorkspaceGraphCautionKind::PartialCoverage,
        });
    }
    let cross_package_only = !graph.module_edges.is_empty()
        && graph
            .module_edges
            .iter()
            .all(|e| e.from_package != e.to_package);
    if cross_package_only {
        cautions.push(WorkspaceGraphCaution {
            detail: "canonical module edges all cross package boundaries; module fan-in, reach, depth, and layers describe boundary-crossing topology, not internal package structure".to_owned(),
            entities: Vec::new(),
            kind: WorkspaceGraphCautionKind::ModuleGraphCrossPackageOnly,
        });
    }
    if !usage_only_edges.is_empty() {
        cautions.push(WorkspaceGraphCaution {
            detail: "dependency edges observed through re-exported symbols only, with no import module edges; excluded from the package graph".to_owned(),
            entities: usage_only_edges.clone(),
            kind: WorkspaceGraphCautionKind::UsageOnlyEdges,
        });
    }
    if !capped.is_empty() {
        cautions.push(WorkspaceGraphCaution {
            detail: format!(
                "pairs with more than {} shortest routes were skipped",
                policy.corridor_max_paths_per_pair
            ),
            entities: capped,
            kind: WorkspaceGraphCautionKind::CorridorEnumerationCapped,
        });
    }

    let package_sources = sources_of(&packages);
    let package_sinks = sinks_of(&packages);
    let package_pairs_reachable = pairs_reachable(&packages);
    let module_pairs_reachable = pairs_reachable(&modules);
    let n = packages.graph.nodes.len();
    let m = modules.graph.nodes.len();
    let total_pkg_pairs = n.saturating_mul(n.saturating_sub(1));
    let total_mod_pairs = m.saturating_mul(m.saturating_sub(1));

    let longest_package_chains = longest_chains(&packages, policy.top_chains);
    let longest_module_chains = longest_chains(&modules, policy.top_chains);

    let package_isolated: Vec<String> = package_analyses
        .iter()
        .filter(|p| p.role == PackageGraphRole::Isolated)
        .map(|p| p.package.clone())
        .collect();

    let largest_module_cycle = modules.strong.iter().map(|c| c.size).max().unwrap_or(0);
    let summary = WorkspaceGraphSummary {
        components: packages.weak.len(),
        corridors: corridors.len(),
        cycles: packages.strong.len(),
        max_module_depth: layers.max_module_depth,
        max_package_depth: layers.max_package_depth,
        package_edges: edges.len(),
        packages: n,
        seams: seams.len(),
        sinks: package_sinks.len(),
        sources: package_sources.len(),
    };

    let module_sinks = sinks_of(&modules);
    let module_sources = sources_of(&modules);

    WorkspaceGraphAnalysis {
        cautions,
        centers,
        certainty: if coverage.complete {
            WorkspaceGraphCertainty::Complete
        } else {
            WorkspaceGraphCertainty::Partial
        },
        corridors,
        cycles: WorkspaceCycleAnalysis {
            largest_module_cycle,
            module_cycles: modules.strong.len(),
            module_strong_components: modules.strong,
            package_cycles: packages.strong.len(),
            package_strong_components: packages.strong,
        },
        edges,
        layers,
        modules: module_analyses,
        packages: package_analyses,
        population: WorkspaceGraphPopulation {
            modules: m,
            packages: n,
        },
        reachability: WorkspaceReachabilitySummary {
            longest_module_chains,
            longest_package_chains,
            module_pairs_reachable,
            module_pairs_unreachable: total_mod_pairs.saturating_sub(module_pairs_reachable),
            package_pairs_reachable,
            package_pairs_unreachable: total_pkg_pairs.saturating_sub(package_pairs_reachable),
        },
        seams,
        summary,
        topology: WorkspaceTopology {
            articulation_packages: articulation_sorted,
            connected_components: packages.weak.len(),
            module_connected_components: modules.weak.len(),
            module_density: graph_density(m, graph.module_edges.len()),
            module_edges: graph.module_edges.len(),
            module_nodes: m,
            module_sinks,
            module_sources,
            package_components: packages.weak,
            package_density: graph_density(n, summary.package_edges),
            package_edges: summary.package_edges,
            package_isolated,
            package_nodes: n,
            package_sinks,
            package_sources,
            usage_only_edges,
        },
    }
}
