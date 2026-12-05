use std::collections::BTreeMap;

use indexmap::IndexSet;
use rustc_hash::FxHashMap;

use crate::surface::gravity::{DirectedGraph, condense, longest_path_lengths};

use super::algorithms::{IndexedGraph, reachable_count, reachable_set, weak_components_list};
use super::types::{
    WorkspaceComponent, WorkspaceLayer, WorkspaceNodeDepth, WorkspaceNodeDirect,
    WorkspaceNodeGraphFacts, WorkspaceNodeReach, WorkspaceNodeTransitive, WorkspaceStrongComponent,
};

pub(super) struct Level {
    pub(super) graph: DirectedGraph,
    pub(super) ig: IndexedGraph,
    pub(super) facts: BTreeMap<String, WorkspaceNodeGraphFacts>,
    pub(super) weak: Vec<WorkspaceComponent>,
    pub(super) strong: Vec<WorkspaceStrongComponent>,
    pub(super) cond_dag: DirectedGraph,
    pub(super) cond_upstream: FxHashMap<String, usize>,
    pub(super) reach_down: Vec<Vec<usize>>,
    pub(super) reach_up: Vec<Vec<bool>>,
}

pub(super) fn measure_level(
    nodes_in: Vec<String>,
    edges_in: Vec<(String, String)>,
    retain_reach: bool,
) -> Level {
    let mut nodes = nodes_in;
    nodes.sort();
    nodes.dedup();
    let mut sorted_edges = edges_in;
    sorted_edges.sort();
    sorted_edges.dedup();

    let graph = DirectedGraph::new(
        nodes.iter().map(String::as_str),
        sorted_edges.iter().map(|(a, b)| (a.as_str(), b.as_str())),
    );
    let ig = IndexedGraph::from_directed(&graph);
    let n = graph.nodes.len();
    let weak = weak_components_list(&graph.nodes, &ig);
    let mut weak_of: FxHashMap<&str, &str> = FxHashMap::default();
    for comp in &weak {
        for member in &comp.nodes {
            weak_of.insert(member.as_str(), comp.id.as_str());
        }
    }

    let cond = condense(&graph);
    let cond_upstream = longest_path_lengths(&cond.dag, false);
    let cond_downstream = longest_path_lengths(&cond.dag, true);

    let mut strong: Vec<WorkspaceStrongComponent> = Vec::new();
    let mut strong_of: FxHashMap<String, String> = FxHashMap::default();
    for members in cond.members.values() {
        let mut sorted_m = members.clone();
        sorted_m.sort();
        if sorted_m.len() > 1 {
            let id = sorted_m.first().cloned().unwrap_or_default();
            for m in &sorted_m {
                strong_of.insert(m.clone(), id.clone());
            }
            strong.push(WorkspaceStrongComponent {
                id,
                size: sorted_m.len(),
                nodes: sorted_m,
            });
        }
    }
    strong.sort_by(|a, b| a.id.cmp(&b.id));

    let mut reach_down = if retain_reach {
        Vec::with_capacity(n)
    } else {
        Vec::new()
    };
    let mut reach_up = if retain_reach {
        Vec::with_capacity(n)
    } else {
        Vec::new()
    };
    let mut counts: Vec<(usize, usize)> = Vec::with_capacity(n);

    if retain_reach {
        for i in 0..n {
            let down_mask = reachable_set(&ig.adj, i, None);
            let down_indices: Vec<usize> = down_mask
                .iter()
                .enumerate()
                .filter_map(|(idx, &reached)| reached.then_some(idx))
                .collect();
            let up_mask = reachable_set(&ig.rev, i, None);
            let up_count = up_mask.iter().filter(|&&reached| reached).count();
            counts.push((down_indices.len(), up_count));
            reach_down.push(down_indices);
            reach_up.push(up_mask);
        }
    } else {
        for i in 0..n {
            counts.push((reachable_count(&ig.adj, i), reachable_count(&ig.rev, i)));
        }
    }

    let others = n.saturating_sub(1);
    let mut facts = BTreeMap::new();
    for (idx, node) in graph.nodes.iter().enumerate() {
        let comp = cond
            .component_of
            .get(node)
            .map(String::as_str)
            .unwrap_or(node.as_str());
        let (dependencies, dependents) = counts[idx];
        let upstream = cond_upstream.get(comp).copied().unwrap_or(0);
        let downstream = cond_downstream.get(comp).copied().unwrap_or(0);
        facts.insert(
            node.clone(),
            WorkspaceNodeGraphFacts {
                component: weak_of
                    .get(node.as_str())
                    .copied()
                    .unwrap_or(node.as_str())
                    .to_owned(),
                cycle: strong_of.contains_key(node),
                depth: WorkspaceNodeDepth {
                    upstream,
                    downstream,
                },
                direct: WorkspaceNodeDirect {
                    fan_in: ig.rev[idx].len(),
                    fan_out: ig.adj[idx].len(),
                },
                layer: upstream,
                reach: WorkspaceNodeReach {
                    dependent_share: if others > 0 {
                        dependents as f64 / others as f64
                    } else {
                        0.0
                    },
                    dependency_share: if others > 0 {
                        dependencies as f64 / others as f64
                    } else {
                        0.0
                    },
                },
                strong_component: strong_of.get(node).cloned(),
                transitive: WorkspaceNodeTransitive {
                    dependents,
                    dependencies,
                },
            },
        );
    }

    Level {
        graph,
        ig,
        facts,
        weak,
        strong,
        cond_dag: cond.dag,
        cond_upstream,
        reach_down,
        reach_up,
    }
}

pub(super) fn layers_of(level: &Level) -> Vec<WorkspaceLayer> {
    let mut by_layer: BTreeMap<usize, Vec<String>> = BTreeMap::new();
    for node in &level.graph.nodes {
        let layer = level.facts.get(node).map_or(0, |f| f.layer);
        by_layer.entry(layer).or_default().push(node.clone());
    }
    by_layer
        .into_iter()
        .map(|(index, nodes)| WorkspaceLayer { index, nodes })
        .collect()
}

fn condensation_label(level: &Level, comp: &str) -> String {
    match level.strong.iter().find(|c| c.id == comp) {
        Some(strong) => format!("[{}]", strong.nodes.join("|")),
        None => comp.to_owned(),
    }
}

pub(super) fn longest_chains(level: &Level, limit: usize) -> Vec<Vec<String>> {
    let depth_of = |c: &str| level.cond_upstream.get(c).copied().unwrap_or(0);
    let mut starts: Vec<&str> = level
        .cond_dag
        .nodes
        .iter()
        .map(String::as_str)
        .filter(|&c| level.cond_dag.into.get(c).map_or(0, IndexSet::len) == 0 && depth_of(c) > 0)
        .collect();
    starts.sort_by(|&a, &b| depth_of(b).cmp(&depth_of(a)).then_with(|| a.cmp(b)));

    let mut chains: Vec<Vec<String>> = Vec::new();
    fn walk(level: &Level, path: &mut Vec<String>, limit: usize, chains: &mut Vec<Vec<String>>) {
        if chains.len() >= limit {
            return;
        }
        let Some(current) = path.last().cloned() else {
            return;
        };
        let remaining = level.cond_upstream.get(&current).copied().unwrap_or(0);
        if remaining == 0 {
            chains.push(path.iter().map(|c| condensation_label(level, c)).collect());
            return;
        }
        let mut next: Vec<&str> = level
            .cond_dag
            .out
            .get(&current)
            .into_iter()
            .flat_map(IndexSet::iter)
            .map(String::as_str)
            .filter(|&c| level.cond_upstream.get(c).copied().unwrap_or(0) == remaining - 1)
            .collect();
        next.sort_unstable();
        for comp in next {
            path.push(comp.to_owned());
            walk(level, path, limit, chains);
            path.pop();
            if chains.len() >= limit {
                return;
            }
        }
    }

    for start in starts {
        let mut path = vec![start.to_owned()];
        walk(level, &mut path, limit, &mut chains);
        if chains.len() >= limit {
            break;
        }
    }
    chains
}

pub(super) fn pairs_reachable(level: &Level) -> usize {
    level
        .facts
        .values()
        .map(|f| f.transitive.dependencies)
        .sum()
}

pub(super) fn sources_of(level: &Level) -> Vec<String> {
    level
        .graph
        .nodes
        .iter()
        .filter(|node| {
            level
                .facts
                .get(node.as_str())
                .is_some_and(|f| f.direct.fan_in == 0 && f.direct.fan_out > 0)
        })
        .cloned()
        .collect()
}

pub(super) fn sinks_of(level: &Level) -> Vec<String> {
    level
        .graph
        .nodes
        .iter()
        .filter(|node| {
            level
                .facts
                .get(node.as_str())
                .is_some_and(|f| f.direct.fan_out == 0 && f.direct.fan_in > 0)
        })
        .cloned()
        .collect()
}
