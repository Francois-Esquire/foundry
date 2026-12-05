use std::collections::VecDeque;

use indexmap::{IndexMap, IndexSet};
use rustc_hash::{FxHashMap, FxHashSet};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Default)]
pub struct DirectedGraph {
    pub nodes: Vec<String>,
    pub out: IndexMap<String, IndexSet<String>>,
    pub into: IndexMap<String, IndexSet<String>>,
}

impl DirectedGraph {
    #[must_use]
    pub fn new<'a>(
        nodes: impl IntoIterator<Item = &'a str>,
        edges: impl IntoIterator<Item = (&'a str, &'a str)>,
    ) -> Self {
        let mut out: IndexMap<String, IndexSet<String>> = IndexMap::new();
        let mut into: IndexMap<String, IndexSet<String>> = IndexMap::new();
        for node in nodes {
            out.entry(node.to_owned()).or_default();
            into.entry(node.to_owned()).or_default();
        }
        for (from, to) in edges {
            if from == to || !out.contains_key(from) || !out.contains_key(to) {
                continue;
            }
            if let Some(neighbors) = out.get_mut(from) {
                neighbors.insert(to.to_owned());
            }
            if let Some(parents) = into.get_mut(to) {
                parents.insert(from.to_owned());
            }
        }
        let nodes = out.keys().cloned().collect();
        Self { nodes, out, into }
    }

    #[must_use]
    pub fn fan_in(&self, node: &str) -> usize {
        self.into.get(node).map_or(0, IndexSet::len)
    }

    #[must_use]
    pub fn fan_out(&self, node: &str) -> usize {
        self.out.get(node).map_or(0, IndexSet::len)
    }

    #[must_use]
    pub fn reachable_count(&self, start: &str, reverse: bool) -> usize {
        let adj = if reverse { &self.into } else { &self.out };
        let mut visited: FxHashSet<&str> = FxHashSet::default();
        let mut queue = VecDeque::new();
        visited.insert(start);
        queue.push_back(start);
        while let Some(current) = queue.pop_front() {
            if let Some(neighbors) = adj.get(current) {
                for next in neighbors {
                    if visited.insert(next.as_str()) {
                        queue.push_back(next.as_str());
                    }
                }
            }
        }
        visited.len().saturating_sub(1)
    }
}

#[derive(Debug, Clone)]
pub struct Condensation {
    pub component_of: FxHashMap<String, String>,

    pub members: IndexMap<String, Vec<String>>,

    pub dag: DirectedGraph,
}

#[must_use]
pub fn condense(graph: &DirectedGraph) -> Condensation {
    let mut visited: FxHashSet<&str> = FxHashSet::default();
    let mut finish_order: Vec<&str> = Vec::with_capacity(graph.nodes.len());

    for start in &graph.nodes {
        if !visited.insert(start.as_str()) {
            continue;
        }
        let mut stack: Vec<(&str, usize)> = vec![(start.as_str(), 0)];
        while let Some((node, next_idx)) = stack.pop() {
            let neighbors = graph.out.get(node);
            let mut pushed = false;
            if let Some(set) = neighbors {
                for idx in next_idx..set.len() {
                    if let Some(neighbor) = set.get_index(idx)
                        && visited.insert(neighbor.as_str())
                    {
                        stack.push((node, idx + 1));
                        stack.push((neighbor.as_str(), 0));
                        pushed = true;
                        break;
                    }
                }
            }
            if !pushed {
                finish_order.push(node);
            }
        }
    }

    let mut assigned: FxHashSet<&str> = FxHashSet::default();
    let mut component_of: FxHashMap<String, String> = FxHashMap::default();
    let mut members: IndexMap<String, Vec<String>> = IndexMap::new();

    for &seed in finish_order.iter().rev() {
        if !assigned.insert(seed) {
            continue;
        }
        let mut queue = VecDeque::new();
        let mut scc = Vec::new();
        queue.push_back(seed);
        while let Some(node) = queue.pop_front() {
            scc.push(node.to_owned());
            component_of.insert(node.to_owned(), seed.to_owned());
            if let Some(parents) = graph.into.get(node) {
                for parent in parents {
                    if assigned.insert(parent.as_str()) {
                        queue.push_back(parent.as_str());
                    }
                }
            }
        }
        members.insert(seed.to_owned(), scc);
    }

    let dag_nodes: Vec<&str> = members.keys().map(String::as_str).collect();
    let mut dag_edges: Vec<(&str, &str)> = Vec::new();
    for (from, targets) in &graph.out {
        let Some(from_comp) = component_of.get(from) else {
            continue;
        };
        for to in targets {
            let Some(to_comp) = component_of.get(to) else {
                continue;
            };
            if from_comp != to_comp {
                dag_edges.push((from_comp.as_str(), to_comp.as_str()));
            }
        }
    }
    let dag = DirectedGraph::new(dag_nodes, dag_edges);

    Condensation {
        component_of,
        members,
        dag,
    }
}

#[must_use]
pub fn longest_path_lengths(dag: &DirectedGraph, reverse: bool) -> FxHashMap<String, usize> {
    let adj = if reverse { &dag.into } else { &dag.out };
    let mut memo: FxHashMap<String, usize> = FxHashMap::default();
    let mut visiting: FxHashSet<&str> = FxHashSet::default();

    for start in &dag.nodes {
        if memo.contains_key(start) {
            continue;
        }
        let mut stack: Vec<(&str, bool)> = vec![(start.as_str(), false)];
        while let Some((node, expanded)) = stack.pop() {
            if expanded {
                visiting.remove(node);
                if memo.contains_key(node) {
                    continue;
                }
                let best = adj
                    .get(node)
                    .into_iter()
                    .flat_map(IndexSet::iter)
                    .filter_map(|next| memo.get(next.as_str()).map(|d| d + 1))
                    .max()
                    .unwrap_or(0);
                memo.insert(node.to_owned(), best);
            } else {
                if memo.contains_key(node) || !visiting.insert(node) {
                    continue;
                }
                stack.push((node, true));
                if let Some(neighbors) = adj.get(node) {
                    for next in neighbors {
                        if !memo.contains_key(next.as_str()) && !visiting.contains(next.as_str()) {
                            stack.push((next.as_str(), false));
                        }
                    }
                }
            }
        }
    }
    memo
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GravityMetrics {
    pub fan_in: usize,
    pub fan_out: usize,
    pub transitive_dependents: usize,
    pub transitive_dependencies: usize,
    pub dependent_reach: f64,
    pub dependency_reach: f64,
    pub upstream_depth: usize,
    pub downstream_depth: usize,
    pub cycle_member: bool,
    pub cycle_size: usize,
}

#[must_use]
pub fn measure_gravity(graph: &DirectedGraph) -> IndexMap<String, GravityMetrics> {
    let condensation = condense(graph);
    let upstream = longest_path_lengths(&condensation.dag, false);
    let downstream = longest_path_lengths(&condensation.dag, true);
    let others = graph.nodes.len().saturating_sub(1);

    let mut results = IndexMap::with_capacity(graph.nodes.len());
    for node in &graph.nodes {
        let comp = condensation
            .component_of
            .get(node)
            .map(String::as_str)
            .unwrap_or(node.as_str());
        let comp_size = condensation.members.get(comp).map_or(1, Vec::len);
        let dependents = graph.reachable_count(node, true);
        let dependencies = graph.reachable_count(node, false);
        results.insert(
            node.clone(),
            GravityMetrics {
                fan_in: graph.fan_in(node),
                fan_out: graph.fan_out(node),
                transitive_dependents: dependents,
                transitive_dependencies: dependencies,
                dependent_reach: if others > 0 {
                    dependents as f64 / others as f64
                } else {
                    0.0
                },
                dependency_reach: if others > 0 {
                    dependencies as f64 / others as f64
                } else {
                    0.0
                },
                upstream_depth: upstream.get(comp).copied().unwrap_or(0),
                downstream_depth: downstream.get(comp).copied().unwrap_or(0),
                cycle_member: comp_size > 1,
                cycle_size: if comp_size > 1 { comp_size } else { 0 },
            },
        );
    }
    results
}

#[derive(Debug, Clone, Default)]
pub struct TarjanArticulation {
    pub bridges: FxHashSet<String>,
    pub weak_components: usize,
    pub undirected_degree: FxHashMap<String, usize>,
}

#[must_use]
pub fn articulation_points(graph: &DirectedGraph) -> TarjanArticulation {
    let mut undirected: IndexMap<&str, Vec<&str>> = IndexMap::new();
    for node in &graph.nodes {
        undirected.insert(node.as_str(), Vec::new());
    }
    for (from, targets) in &graph.out {
        for to in targets {
            if let Some(list) = undirected.get_mut(from.as_str()) {
                list.push(to.as_str());
            }
            if let Some(list) = undirected.get_mut(to.as_str()) {
                list.push(from.as_str());
            }
        }
    }
    for list in undirected.values_mut() {
        list.sort_unstable();
        list.dedup();
    }

    let undirected_degree: FxHashMap<String, usize> = undirected
        .iter()
        .map(|(&k, v)| (k.to_owned(), v.len()))
        .collect();

    let mut discovered: FxHashMap<&str, usize> = FxHashMap::default();
    let mut low: FxHashMap<&str, usize> = FxHashMap::default();
    let mut parent: FxHashMap<&str, Option<&str>> = FxHashMap::default();
    let mut root_children: FxHashMap<&str, usize> = FxHashMap::default();
    let mut bridges: FxHashSet<String> = FxHashSet::default();
    let mut weak_components = 0usize;
    let mut timer = 0usize;

    for start in &graph.nodes {
        let root = start.as_str();
        if discovered.contains_key(root) {
            continue;
        }
        weak_components += 1;
        timer += 1;
        discovered.insert(root, timer);
        low.insert(root, timer);
        parent.insert(root, None);
        root_children.insert(root, 0);

        let mut stack: Vec<(&str, usize)> = vec![(root, 0)];
        while let Some((node, idx)) = stack.pop() {
            let neighbors = undirected.get(node).map(Vec::as_slice).unwrap_or(&[]);
            if idx < neighbors.len() {
                stack.push((node, idx + 1));
                let next = neighbors[idx];
                if !discovered.contains_key(next) {
                    parent.insert(next, Some(node));
                    if parent.get(node).copied().flatten().is_none() {
                        *root_children.entry(node).or_insert(0) += 1;
                    }
                    timer += 1;
                    discovered.insert(next, timer);
                    low.insert(next, timer);
                    stack.push((next, 0));
                } else if parent.get(node).copied().flatten() != Some(next) {
                    let next_disc = discovered[next];
                    if let Some(node_low) = low.get_mut(node) {
                        *node_low = (*node_low).min(next_disc);
                    }
                }
            } else if let Some(Some(p)) = parent.get(node).copied() {
                let node_low = low[node];
                let p_disc = discovered[p];
                if let Some(p_low) = low.get_mut(p) {
                    *p_low = (*p_low).min(node_low);
                }
                if parent.get(p).copied().flatten().is_some() && node_low >= p_disc {
                    bridges.insert(p.to_owned());
                }
            } else if root_children.get(node).copied().unwrap_or(0) > 1 {
                bridges.insert(node.to_owned());
            }
        }
    }

    TarjanArticulation {
        bridges,
        weak_components,
        undirected_degree,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn measures_scc_cycles_depths_and_bridges() {
        let g = DirectedGraph::new(
            ["a", "b", "c", "d"],
            [("a", "b"), ("b", "a"), ("b", "c"), ("c", "d")],
        );
        let metrics = measure_gravity(&g);
        assert!(metrics["a"].cycle_member);
        assert_eq!(metrics["a"].cycle_size, 2);
        assert!(!metrics["c"].cycle_member);
        assert_eq!(metrics["d"].upstream_depth, 0);
        assert_eq!(metrics["c"].upstream_depth, 1);
        assert_eq!(metrics["a"].upstream_depth, 2);
        assert_eq!(metrics["d"].downstream_depth, 2);

        let art = articulation_points(&g);
        assert_eq!(art.weak_components, 1);
        assert!(art.bridges.contains("b"));
        assert!(art.bridges.contains("c"));
        assert!(!art.bridges.contains("a"));
        assert!(!art.bridges.contains("d"));
    }

    #[test]
    fn longest_path_lengths_terminates_on_cyclic_graph() {
        let g = DirectedGraph::new(["a", "b", "c"], [("a", "b"), ("b", "c"), ("c", "a")]);
        let fwd = longest_path_lengths(&g, false);
        let rev = longest_path_lengths(&g, true);
        assert_eq!(fwd.len(), 3);
        assert_eq!(rev.len(), 3);
    }
}
