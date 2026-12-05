use std::collections::{BTreeSet, VecDeque};

use rustc_hash::FxHashMap;

use crate::config::policy::WorkspaceGraphPolicy;
use crate::surface::gravity::DirectedGraph;
use crate::workspace::edge_id;

use super::types::{
    WorkspaceComponent, WorkspaceCorridor, WorkspaceGraphEvidence, WorkspaceGraphEvidenceKind,
};

pub(super) struct IndexedGraph {
    pub(super) adj: Vec<Vec<usize>>,
    pub(super) rev: Vec<Vec<usize>>,
}

impl IndexedGraph {
    pub(super) fn from_directed(graph: &DirectedGraph) -> Self {
        let n = graph.nodes.len();
        let idx_of: FxHashMap<&str, usize> = graph
            .nodes
            .iter()
            .enumerate()
            .map(|(i, id)| (id.as_str(), i))
            .collect();
        let mut adj = vec![Vec::new(); n];
        let mut rev = vec![Vec::new(); n];
        for (u, node) in graph.nodes.iter().enumerate() {
            if let Some(targets) = graph.out.get(node) {
                for target in targets {
                    if let Some(&v) = idx_of.get(target.as_str()) {
                        adj[u].push(v);
                        rev[v].push(u);
                    }
                }
            }
        }
        for neighbors in &mut adj {
            neighbors.sort_unstable();
            neighbors.dedup();
        }
        for parents in &mut rev {
            parents.sort_unstable();
            parents.dedup();
        }
        Self { adj, rev }
    }
}

pub(super) fn brandes_directed(ig: &IndexedGraph) -> (Vec<f64>, FxHashMap<(usize, usize), f64>) {
    let n = ig.adj.len();
    let mut node_cb = vec![0.0_f64; n];
    let mut edge_cb: FxHashMap<(usize, usize), f64> = FxHashMap::default();

    for s in 0..n {
        let mut stack: Vec<usize> = Vec::new();
        let mut preds: Vec<Vec<usize>> = vec![Vec::new(); n];
        let mut sigma = vec![0.0_f64; n];
        let mut dist = vec![-1_i32; n];
        sigma[s] = 1.0;
        dist[s] = 0;

        let mut queue = VecDeque::from([s]);
        while let Some(v) = queue.pop_front() {
            stack.push(v);
            for &w in &ig.adj[v] {
                if dist[w] < 0 {
                    queue.push_back(w);
                    dist[w] = dist[v] + 1;
                }
                if dist[w] == dist[v] + 1 {
                    sigma[w] += sigma[v];
                    preds[w].push(v);
                }
            }
        }

        let mut delta = vec![0.0_f64; n];
        while let Some(w) = stack.pop() {
            for &v in &preds[w] {
                let contrib = (sigma[v] / sigma[w]) * (1.0 + delta[w]);
                *edge_cb.entry((v, w)).or_insert(0.0) += contrib;
                delta[v] += contrib;
            }
            if w != s {
                node_cb[w] += delta[w];
            }
        }
    }

    if n > 2 {
        let denom = ((n - 1) * (n - 2)) as f64;
        for c in &mut node_cb {
            *c /= denom;
        }
    }
    if n > 1 {
        let denom = (n * (n - 1)) as f64;
        for c in edge_cb.values_mut() {
            *c /= denom;
        }
    }
    (node_cb, edge_cb)
}

pub(super) fn weak_components_list(nodes: &[String], ig: &IndexedGraph) -> Vec<WorkspaceComponent> {
    let n = nodes.len();
    let mut visited = vec![false; n];
    let mut components = Vec::new();
    for start in 0..n {
        if visited[start] {
            continue;
        }
        visited[start] = true;
        let mut queue = VecDeque::from([start]);
        let mut members = Vec::new();
        while let Some(u) = queue.pop_front() {
            members.push(nodes[u].clone());
            for &v in ig.adj[u].iter().chain(ig.rev[u].iter()) {
                if !visited[v] {
                    visited[v] = true;
                    queue.push_back(v);
                }
            }
        }
        members.sort();
        let id = members.first().cloned().unwrap_or_default();
        let size = members.len();
        components.push(WorkspaceComponent {
            id,
            nodes: members,
            size,
        });
    }
    components.sort_by(|a, b| a.id.cmp(&b.id));
    components
}

pub(super) fn reachable_set(
    adj: &[Vec<usize>],
    start: usize,
    skip_edge: Option<(usize, usize)>,
) -> Vec<bool> {
    let mut visited = vec![false; adj.len()];
    let mut queue = VecDeque::from([start]);
    visited[start] = true;
    while let Some(u) = queue.pop_front() {
        for &v in &adj[u] {
            if skip_edge == Some((u, v)) {
                continue;
            }
            if !visited[v] {
                visited[v] = true;
                queue.push_back(v);
            }
        }
    }
    visited[start] = false;
    visited
}

pub(super) fn reachable_count(adj: &[Vec<usize>], start: usize) -> usize {
    let mut visited = vec![false; adj.len()];
    let mut queue = VecDeque::from([start]);
    visited[start] = true;
    let mut count = 0usize;
    while let Some(u) = queue.pop_front() {
        for &v in &adj[u] {
            if !visited[v] {
                visited[v] = true;
                count += 1;
                queue.push_back(v);
            }
        }
    }
    count
}

pub(super) fn reverse_reachable_without_edge(
    ig: &IndexedGraph,
    target: usize,
    skip_edge: (usize, usize),
) -> Vec<bool> {
    let (skip_u, skip_v) = skip_edge;
    let mut can_reach = vec![false; ig.rev.len()];
    can_reach[target] = true;
    let mut queue = VecDeque::from([target]);
    while let Some(cur) = queue.pop_front() {
        for &prev in &ig.rev[cur] {
            if prev == skip_u && cur == skip_v {
                continue;
            }
            if !can_reach[prev] {
                can_reach[prev] = true;
                queue.push_back(prev);
            }
        }
    }
    can_reach
}

pub(super) fn undirected_component_sizes_without_edge(
    ig: &IndexedGraph,
    u: usize,
    v: usize,
) -> Option<(usize, usize)> {
    let n = ig.adj.len();
    let mut visited = vec![false; n];
    let mut queue = VecDeque::from([u]);
    visited[u] = true;
    let mut u_count = 0usize;
    while let Some(cur) = queue.pop_front() {
        u_count += 1;
        for &nxt in &ig.adj[cur] {
            if cur == u && nxt == v {
                continue;
            }
            if !visited[nxt] {
                visited[nxt] = true;
                queue.push_back(nxt);
            }
        }
        for &nxt in &ig.rev[cur] {
            if nxt == u && cur == v {
                continue;
            }
            if !visited[nxt] {
                visited[nxt] = true;
                queue.push_back(nxt);
            }
        }
    }
    if visited[v] {
        return None;
    }
    let mut v_queue = VecDeque::from([v]);
    visited[v] = true;
    let mut v_count = 0usize;
    while let Some(cur) = v_queue.pop_front() {
        v_count += 1;
        for &nxt in &ig.adj[cur] {
            if cur == u && nxt == v {
                continue;
            }
            if !visited[nxt] {
                visited[nxt] = true;
                v_queue.push_back(nxt);
            }
        }
        for &nxt in &ig.rev[cur] {
            if nxt == u && cur == v {
                continue;
            }
            if !visited[nxt] {
                visited[nxt] = true;
                v_queue.push_back(nxt);
            }
        }
    }
    Some((u_count, v_count))
}

#[derive(Default)]
struct CorridorSupporter {
    pairs: BTreeSet<(usize, usize)>,
    sources: BTreeSet<usize>,
    destinations: BTreeSet<usize>,
}

pub(super) fn find_corridors(
    nodes: &[String],
    ig: &IndexedGraph,
    policy: &WorkspaceGraphPolicy,
) -> (Vec<WorkspaceCorridor>, Vec<String>) {
    let n = nodes.len();
    let mut supporters: FxHashMap<Vec<usize>, CorridorSupporter> = FxHashMap::default();
    let mut capped: Vec<String> = Vec::new();

    for s in 0..n {
        let mut dist: Vec<Option<usize>> = vec![None; n];
        let mut sigma: Vec<usize> = vec![0; n];
        let mut preds: Vec<Vec<usize>> = vec![Vec::new(); n];
        dist[s] = Some(0);
        sigma[s] = 1;
        let mut queue = VecDeque::from([s]);

        while let Some(v) = queue.pop_front() {
            let dv = dist[v].unwrap_or(0);
            for &w in &ig.adj[v] {
                if dist[w].is_none() {
                    dist[w] = Some(dv + 1);
                    queue.push_back(w);
                }
                if dist[w] == Some(dv + 1) {
                    sigma[w] = sigma[w].saturating_add(sigma[v]);
                    preds[w].push(v);
                }
            }
        }

        for d in 0..n {
            let Some(length) = dist[d] else {
                continue;
            };
            if length < policy.corridor_min_length {
                continue;
            }
            if sigma[d] > policy.corridor_max_paths_per_pair {
                capped.push(edge_id(&nodes[s], &nodes[d]));
                continue;
            }

            let mut paths: Vec<Vec<usize>> = Vec::new();
            let mut stack: Vec<Vec<usize>> = vec![vec![d]];
            while let Some(mut rev_path) = stack.pop() {
                let Some(&head) = rev_path.last() else {
                    continue;
                };
                if head == s {
                    rev_path.reverse();
                    paths.push(rev_path);
                    continue;
                }
                let head_preds = &preds[head];
                if head_preds.len() == 1 {
                    rev_path.push(head_preds[0]);
                    stack.push(rev_path);
                } else {
                    for &prev in head_preds {
                        let mut next = rev_path.clone();
                        next.push(prev);
                        stack.push(next);
                    }
                }
            }

            for path in &paths {
                for start in 0..path.len() {
                    for end in (start + policy.corridor_min_length)..path.len() {
                        let sub = &path[start..=end];
                        if let Some(entry) = supporters.get_mut(sub) {
                            entry.pairs.insert((s, d));
                            entry.sources.insert(s);
                            entry.destinations.insert(d);
                        } else {
                            let mut entry = CorridorSupporter::default();
                            entry.pairs.insert((s, d));
                            entry.sources.insert(s);
                            entry.destinations.insert(d);
                            supporters.insert(sub.to_vec(), entry);
                        }
                    }
                }
            }
        }
    }

    let qualifying: Vec<(Vec<usize>, CorridorSupporter)> = supporters
        .into_iter()
        .filter(|(_, entry)| entry.pairs.len() >= policy.corridor_min_support)
        .collect();

    let is_strict_subpath = |outer: &[usize], inner: &[usize]| -> bool {
        if inner.len() >= outer.len() {
            return false;
        }
        outer.windows(inner.len()).any(|win| win == inner)
    };

    let mut corridors: Vec<WorkspaceCorridor> = qualifying
        .iter()
        .filter(|(indices, _)| {
            !qualifying
                .iter()
                .any(|(other_indices, _)| is_strict_subpath(other_indices, indices))
        })
        .map(|(indices, entry)| {
            let packages: Vec<String> = indices.iter().map(|&idx| nodes[idx].clone()).collect();
            let id = packages.join("→");
            let length = packages.len().saturating_sub(1);
            let mut pairs: Vec<String> = entry
                .pairs
                .iter()
                .map(|&(s, d)| edge_id(&nodes[s], &nodes[d]))
                .collect();
            pairs.sort();
            let evidence: Vec<WorkspaceGraphEvidence> = pairs
                .iter()
                .map(|pair| WorkspaceGraphEvidence {
                    entities: pair.split('→').map(str::to_owned).collect(),
                    kind: WorkspaceGraphEvidenceKind::ShortestPath,
                    value: Some(serde_json::json!(length)),
                })
                .collect();
            WorkspaceCorridor {
                destination_packages: entry
                    .destinations
                    .iter()
                    .map(|&idx| nodes[idx].clone())
                    .collect(),
                evidence,
                id,
                length,
                packages,
                source_packages: entry
                    .sources
                    .iter()
                    .map(|&idx| nodes[idx].clone())
                    .collect(),
                support: pairs.len(),
            }
        })
        .collect();

    corridors.sort_by(|a, b| {
        b.support
            .cmp(&a.support)
            .then_with(|| b.length.cmp(&a.length))
            .then_with(|| a.id.cmp(&b.id))
    });
    capped.sort();
    (corridors, capped)
}
