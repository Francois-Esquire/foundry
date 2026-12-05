use std::cell::RefCell;
use std::collections::{BTreeSet, VecDeque};

use rustc_hash::{FxHashMap, FxHashSet};

use crate::ordering::sorted_unique;
use crate::workspace::edge_id;
use crate::workspace::graph::{
    WorkspaceGraphAnalysis, WorkspaceGraphCertainty, WorkspacePackageGraphAnalysis,
    WorkspacePackageGraphEdge,
};

use super::types::{
    ConceptEdgeRole, WorkspaceConceptEdge, WorkspaceConceptFlow, WorkspaceConceptPackageLayer,
    WorkspaceConceptPath, WorkspaceConceptPathRelation, WorkspaceConceptPresence,
    WorkspaceConceptPropagation, WorkspaceConceptRelationship, WorkspaceConceptShape,
    WorkspaceConceptSpan, WorkspaceConceptTopology, WorkspaceConceptsPolicy,
};

pub(super) struct GraphIndex<'a> {
    adj: FxHashMap<&'a str, Vec<&'a str>>,
    pub(super) chains: &'a [Vec<String>],
    distance: RefCell<FxHashMap<&'a str, FxHashMap<&'a str, usize>>>,
    pub(super) edges: FxHashMap<(&'a str, &'a str), &'a WorkspacePackageGraphEdge>,
    pub(super) nodes: FxHashMap<&'a str, &'a WorkspacePackageGraphAnalysis>,
    pub(super) seams: FxHashSet<&'a str>,
    pub(super) usage_only: FxHashSet<(&'a str, &'a str)>,
}

impl<'a> GraphIndex<'a> {
    pub(super) fn build(graph: &'a WorkspaceGraphAnalysis) -> Self {
        let mut adj: FxHashMap<&'a str, Vec<&'a str>> = FxHashMap::default();
        for node in &graph.packages {
            adj.entry(node.package.as_str()).or_default();
        }
        for edge in &graph.edges {
            if let Some(list) = adj.get_mut(edge.from.as_str()) {
                list.push(edge.to.as_str());
            }
        }
        Self {
            adj,
            chains: &graph.reachability.longest_package_chains,
            distance: RefCell::new(FxHashMap::default()),
            edges: graph
                .edges
                .iter()
                .map(|e| ((e.from.as_str(), e.to.as_str()), e))
                .collect(),
            nodes: graph
                .packages
                .iter()
                .map(|p| (p.package.as_str(), p))
                .collect(),
            seams: graph.seams.iter().map(|s| s.id.as_str()).collect(),
            usage_only: graph
                .topology
                .usage_only_edges
                .iter()
                .filter_map(|s| s.split_once('→'))
                .collect(),
        }
    }

    pub(super) fn hops(&self, from: &str, to: &str) -> Option<usize> {
        let (&start, _) = self.adj.get_key_value(from)?;
        if let Some(m) = self.distance.borrow().get(start) {
            return m.get(to).copied();
        }
        let mut seen: FxHashMap<&'a str, usize> = FxHashMap::default();
        seen.insert(start, 0);
        let mut queue = VecDeque::from([start]);
        while let Some(node) = queue.pop_front() {
            let d = seen[node];
            if let Some(neighbors) = self.adj.get(node) {
                for &next in neighbors {
                    if seen.contains_key(next) {
                        continue;
                    }
                    seen.insert(next, d + 1);
                    queue.push_back(next);
                }
            }
        }
        seen.remove(start);
        let result = seen.get(to).copied();
        self.distance.borrow_mut().insert(start, seen);
        result
    }

    pub(super) fn joined_by_usage_only(&self, a: &str, b: &str) -> bool {
        self.usage_only.contains(&(a, b)) || self.usage_only.contains(&(b, a))
    }

    pub(super) fn layer_of(&self, pkg: &str) -> Option<usize> {
        self.nodes.get(pkg).map(|n| n.layer)
    }

    pub(super) fn path_to(&self, pkg: &str, center: &str) -> WorkspaceConceptPath {
        let usage_only = self.joined_by_usage_only(pkg, center);
        if !(self.nodes.contains_key(pkg) && self.nodes.contains_key(center)) {
            return WorkspaceConceptPath {
                distance: None,
                package: pkg.to_owned(),
                relation: WorkspaceConceptPathRelation::Unmeasured,
                usage_only,
            };
        }
        if let Some(forward) = self.hops(pkg, center) {
            return WorkspaceConceptPath {
                distance: Some(forward),
                package: pkg.to_owned(),
                relation: if forward == 1 {
                    WorkspaceConceptPathRelation::Direct
                } else {
                    WorkspaceConceptPathRelation::Indirect
                },
                usage_only,
            };
        }
        if let Some(reverse) = self.hops(center, pkg) {
            return WorkspaceConceptPath {
                distance: Some(reverse),
                package: pkg.to_owned(),
                relation: WorkspaceConceptPathRelation::ReverseDirected,
                usage_only,
            };
        }
        WorkspaceConceptPath {
            distance: None,
            package: pkg.to_owned(),
            relation: WorkspaceConceptPathRelation::Disconnected,
            usage_only,
        }
    }

    pub(super) fn layer_span<'b>(
        &self,
        packages: impl IntoIterator<Item = &'b str>,
    ) -> Option<usize> {
        let mut min_l: Option<usize> = None;
        let mut max_l: Option<usize> = None;
        for pkg in packages {
            if let Some(l) = self.layer_of(pkg) {
                min_l = Some(min_l.map_or(l, |cur| cur.min(l)));
                max_l = Some(max_l.map_or(l, |cur| cur.max(l)));
            }
        }
        match (min_l, max_l) {
            (Some(lo), Some(hi)) => Some(hi - lo),
            _ => None,
        }
    }
}

pub(super) fn topology_of(
    index: &GraphIndex<'_>,
    presence: &WorkspaceConceptPresence,
    edges: Vec<WorkspaceConceptEdge>,
) -> WorkspaceConceptTopology {
    let participating: Vec<String> = presence
        .packages
        .iter()
        .filter(|pkg| index.nodes.contains_key(pkg.as_str()))
        .cloned()
        .collect();
    let participating_set: FxHashSet<&str> = participating.iter().map(String::as_str).collect();
    let center = &presence.declared_package;
    let paths: Vec<WorkspaceConceptPath> = participating
        .iter()
        .filter(|pkg| pkg.as_str() != center.as_str())
        .map(|pkg| index.path_to(pkg, center))
        .collect();

    let components = sorted_unique(
        participating
            .iter()
            .filter_map(|pkg| index.nodes.get(pkg.as_str()).map(|n| n.component.clone())),
    );
    let disconnected_packages: Vec<String> = paths
        .iter()
        .filter(|p| p.relation == WorkspaceConceptPathRelation::Disconnected)
        .map(|p| p.package.clone())
        .collect();
    let longest_chains: Vec<Vec<String>> = index
        .chains
        .iter()
        .filter(|chain| {
            chain
                .iter()
                .filter(|pkg| participating_set.contains(pkg.as_str()))
                .count()
                >= 2
        })
        .cloned()
        .collect();
    let package_layers: Vec<WorkspaceConceptPackageLayer> = presence
        .packages
        .iter()
        .map(|pkg| WorkspaceConceptPackageLayer {
            layer: index.layer_of(pkg),
            package: pkg.clone(),
        })
        .collect();
    let unknown_packages: Vec<String> = presence
        .packages
        .iter()
        .filter(|pkg| !index.nodes.contains_key(pkg.as_str()))
        .cloned()
        .collect();
    let mut usage_only_edges: Vec<String> = index
        .usage_only
        .iter()
        .filter(|&&(from, to)| participating_set.contains(from) && participating_set.contains(to))
        .map(|&(from, to)| edge_id(from, to))
        .collect();
    usage_only_edges.sort();

    WorkspaceConceptTopology {
        components,
        disconnected_packages,
        edges,
        longest_chains,
        package_layers,
        participating_packages: participating,
        paths,
        unknown_packages,
        usage_only_edges,
    }
}

pub(super) fn span_of(
    index: &GraphIndex<'_>,
    presence: &WorkspaceConceptPresence,
    topology: &WorkspaceConceptTopology,
) -> WorkspaceConceptSpan {
    let layers_vec: Vec<usize> = topology
        .package_layers
        .iter()
        .filter_map(|p| p.layer)
        .collect();
    let min_layer = layers_vec.iter().copied().min();
    let max_layer = layers_vec.iter().copied().max();
    let unique_layers: BTreeSet<usize> = layers_vec.into_iter().collect();
    let declared = [presence.declared_package.as_str()];

    WorkspaceConceptSpan {
        behavior_boundary_count: topology
            .edges
            .iter()
            .filter(|e| e.roles.contains(&ConceptEdgeRole::Behavior))
            .count(),
        behavior_layer_span: index.layer_span(
            declared
                .into_iter()
                .chain(presence.behavior_packages.iter().map(String::as_str)),
        ),
        boundary_count: topology.edges.len(),
        disconnected_regions: topology.components.len(),
        implementation_boundary_count: topology
            .edges
            .iter()
            .filter(|e| e.roles.contains(&ConceptEdgeRole::Implementation))
            .count(),
        implementation_layer_span: index.layer_span(
            declared
                .into_iter()
                .chain(presence.implementation_packages.iter().map(String::as_str)),
        ),
        layer_span: match (min_layer, max_layer) {
            (Some(lo), Some(hi)) => Some(hi - lo),
            _ => None,
        },
        layers: unique_layers.len(),
        max_layer,
        min_layer,
        packages: presence.packages.len(),
        representation_layer_span: index.layer_span(
            declared
                .into_iter()
                .chain(presence.representation_packages.iter().map(String::as_str)),
        ),
        responsibility_layer_span: index.layer_span(
            declared
                .into_iter()
                .chain(presence.behavior_packages.iter().map(String::as_str))
                .chain(presence.implementation_packages.iter().map(String::as_str)),
        ),
        usage_layer_span: index.layer_span(
            declared
                .into_iter()
                .chain(presence.reference_packages.iter().map(String::as_str)),
        ),
    }
}

pub(super) fn flow_of(
    presence: &WorkspaceConceptPresence,
    topology: &WorkspaceConceptTopology,
) -> WorkspaceConceptFlow {
    let paths: FxHashMap<&str, &WorkspaceConceptPath> = topology
        .paths
        .iter()
        .map(|p| (p.package.as_str(), p))
        .collect();
    let pick = |packages: &[String]| -> Vec<WorkspaceConceptPath> {
        packages
            .iter()
            .filter(|pkg| pkg.as_str() != presence.declared_package.as_str())
            .map(|pkg| match paths.get(pkg.as_str()) {
                Some(&path) => path.clone(),
                None => WorkspaceConceptPath {
                    distance: None,
                    package: pkg.clone(),
                    relation: WorkspaceConceptPathRelation::Unmeasured,
                    usage_only: false,
                },
            })
            .collect()
    };
    WorkspaceConceptFlow {
        semantic_to_behavior: pick(&presence.behavior_packages),
        semantic_to_conversions: pick(&presence.converter_packages),
        semantic_to_implementations: pick(&presence.implementation_packages),
        semantic_to_representations: pick(&presence.representation_packages),
        semantic_to_usage: pick(&presence.reference_packages),
    }
}

pub(super) fn propagation_of(
    index: &GraphIndex<'_>,
    presence: &WorkspaceConceptPresence,
    topology: &WorkspaceConceptTopology,
) -> WorkspaceConceptPropagation {
    let Some(center_layer) = index.layer_of(&presence.declared_package) else {
        return WorkspaceConceptPropagation::Unmeasured;
    };
    let mut role_packages: FxHashSet<&str> = FxHashSet::default();
    for pkg in presence
        .behavior_packages
        .iter()
        .chain(presence.implementation_packages.iter())
        .chain(presence.representation_packages.iter())
        .chain(presence.reference_packages.iter())
        .chain(presence.converter_packages.iter())
    {
        if pkg != &presence.declared_package {
            role_packages.insert(pkg.as_str());
        }
    }
    if role_packages.is_empty() {
        return WorkspaceConceptPropagation::SameLayer;
    }

    let mut above = false;
    let mut below = false;
    let mut connected = false;
    let mut disconnected = false;
    for path in &topology.paths {
        if !role_packages.contains(path.package.as_str()) {
            continue;
        }
        match path.relation {
            WorkspaceConceptPathRelation::Disconnected => {
                disconnected = true;
                continue;
            }
            WorkspaceConceptPathRelation::Unmeasured => {
                continue;
            }
            WorkspaceConceptPathRelation::Direct
            | WorkspaceConceptPathRelation::Indirect
            | WorkspaceConceptPathRelation::ReverseDirected => {}
        }
        connected = true;
        if let Some(layer) = index.layer_of(&path.package) {
            if layer > center_layer {
                above = true;
            }
            if layer < center_layer {
                below = true;
            }
        }
    }
    if !connected {
        return if disconnected {
            WorkspaceConceptPropagation::Disconnected
        } else {
            WorkspaceConceptPropagation::Unmeasured
        };
    }
    match (above, below) {
        (true, true) => WorkspaceConceptPropagation::Bidirectional,
        (true, false) => WorkspaceConceptPropagation::Upstream,
        (false, true) => WorkspaceConceptPropagation::Downstream,
        (false, false) => WorkspaceConceptPropagation::SameLayer,
    }
}

pub(super) fn shapes_of(
    presence: &WorkspaceConceptPresence,
    topology: &WorkspaceConceptTopology,
    span: &WorkspaceConceptSpan,
    flow: &WorkspaceConceptFlow,
    relationships: &[WorkspaceConceptRelationship],
    certainty: WorkspaceGraphCertainty,
    policy: &WorkspaceConceptsPolicy,
) -> Vec<WorkspaceConceptShape> {
    let mut shapes = Vec::new();
    let is_forward = |p: &WorkspaceConceptPath| {
        matches!(
            p.relation,
            WorkspaceConceptPathRelation::Direct | WorkspaceConceptPathRelation::Indirect
        )
    };
    if presence.packages.len() == 1 {
        shapes.push(WorkspaceConceptShape::Local);
    }
    if flow.semantic_to_implementations.iter().any(is_forward) {
        shapes.push(WorkspaceConceptShape::DownstreamImplemented);
    }
    if flow.semantic_to_usage.iter().any(is_forward) {
        shapes.push(WorkspaceConceptShape::UpstreamConsumed);
    }
    if span
        .responsibility_layer_span
        .is_some_and(|s| s >= policy.cross_layer_min_layer_span)
    {
        shapes.push(WorkspaceConceptShape::CrossLayer);
    }
    if presence.implementation_packages.len() >= 2 {
        shapes.push(WorkspaceConceptShape::ParallelImplementation);
    }
    if relationships
        .iter()
        .any(|r| r.cross_package && !r.conversions.is_empty())
    {
        shapes.push(WorkspaceConceptShape::RepresentationSplit);
    }
    if certainty == WorkspaceGraphCertainty::Complete && topology.components.len() >= 2 {
        shapes.push(WorkspaceConceptShape::MultiRegion);
    }
    shapes
}
