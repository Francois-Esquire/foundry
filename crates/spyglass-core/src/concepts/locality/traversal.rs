use std::collections::VecDeque;

use indexmap::IndexSet;
use rustc_hash::{FxHashMap, FxHashSet};

use super::types::{
    ConceptBoundaryEdge, ConceptDistance, ConceptTraversalContext, ConceptTraversalOrigin,
};

#[derive(Debug, Clone, Copy)]
pub(super) struct Reach {
    distance: usize,
    via_aggregator: bool,
}

pub(super) struct Distances<'a> {
    memo: FxHashMap<String, FxHashMap<String, Reach>>,
    out: FxHashMap<String, IndexSet<String>>,
    aggregators: Option<&'a FxHashSet<String>>,
}

impl<'a> Distances<'a> {
    pub(super) fn new(
        out: FxHashMap<String, IndexSet<String>>,
        aggregators: Option<&'a FxHashSet<String>>,
    ) -> Self {
        Self {
            memo: FxHashMap::default(),
            out,
            aggregators,
        }
    }

    pub(super) fn has_edge(&self, from: &str, to: &str) -> bool {
        self.out
            .get(from)
            .is_some_and(|targets| targets.contains(to))
    }

    fn between(&mut self, from: &str, to: &str) -> Option<Reach> {
        self.from(from).get(to).copied()
    }

    fn from(&mut self, start: &str) -> &FxHashMap<String, Reach> {
        if !self.memo.contains_key(start) {
            let mut reach: FxHashMap<String, Reach> = FxHashMap::default();
            reach.insert(
                start.to_string(),
                Reach {
                    distance: 0,
                    via_aggregator: false,
                },
            );
            let mut queue: VecDeque<String> = VecDeque::new();
            queue.push_back(start.to_string());
            while let Some(current) = queue.pop_front() {
                let Some(&own) = reach.get(&current) else {
                    continue;
                };
                let via = own.via_aggregator
                    || (current.as_str() != start
                        && self.aggregators.is_some_and(|set| set.contains(&current)));
                if let Some(neighbors) = self.out.get(&current) {
                    for next in neighbors {
                        if reach.contains_key(next) {
                            continue;
                        }
                        reach.insert(
                            next.clone(),
                            Reach {
                                distance: own.distance + 1,
                                via_aggregator: via,
                            },
                        );
                        queue.push_back(next.clone());
                    }
                }
            }
            reach.remove(start);
            self.memo.insert(start.to_string(), reach);
        }
        &self.memo[start]
    }
}

pub(super) fn adjacency_of<I>(edges: I) -> FxHashMap<String, IndexSet<String>>
where
    I: IntoIterator<Item = (String, String)>,
{
    let mut out: FxHashMap<String, IndexSet<String>> = FxHashMap::default();
    for (from, to) in edges {
        if from == to {
            continue;
        }
        out.entry(from).or_default().insert(to);
    }
    out
}

pub(super) fn measure_distance(
    graph: &mut Distances<'_>,
    from: &str,
    to: &str,
    with_aggregator: bool,
) -> ConceptDistance {
    let outward = graph.between(from, to);
    let inward = graph.between(to, from);
    ConceptDistance {
        from: from.to_string(),
        inward: inward.map(|r| r.distance),
        outward: outward.map(|r| r.distance),
        to: to.to_string(),
        via_aggregator: if with_aggregator {
            Some(
                outward.is_some_and(|r| r.via_aggregator)
                    || inward.is_some_and(|r| r.via_aggregator),
            )
        } else {
            None
        },
    }
}

fn nearest(item: &ConceptDistance) -> Option<usize> {
    match (item.outward, item.inward) {
        (None, i) => i,
        (o, None) => o,
        (Some(o), Some(i)) => Some(o.min(i)),
    }
}

fn farthest(items: &[ConceptDistance]) -> Option<usize> {
    items.iter().filter_map(nearest).max()
}

fn disconnected_count(items: &[ConceptDistance]) -> usize {
    items.iter().filter(|item| nearest(item).is_none()).count()
}

pub(super) struct StaticIndex<'a> {
    pub(super) modules: Distances<'a>,
    pub(super) packages: Distances<'a>,
}

pub(super) fn measure_traversal(
    origin: ConceptTraversalOrigin,
    source_modules: &[String],
    source_packages: &[String],
    index: &mut StaticIndex<'_>,
) -> (ConceptTraversalContext, Vec<ConceptBoundaryEdge>) {
    let center_distances: Vec<ConceptDistance> = source_packages
        .iter()
        .filter(|pkg| pkg.as_str() != origin.package.as_str())
        .map(|pkg| measure_distance(&mut index.packages, &origin.package, pkg, false))
        .collect();

    let mut package_distances: Vec<ConceptDistance> = Vec::new();
    for i in 0..source_packages.len() {
        for j in (i + 1)..source_packages.len() {
            package_distances.push(measure_distance(
                &mut index.packages,
                &source_packages[i],
                &source_packages[j],
                false,
            ));
        }
    }

    let module_distances: Vec<ConceptDistance> = source_modules
        .iter()
        .filter(|module| module.as_str() != origin.module.as_str())
        .map(|module| measure_distance(&mut index.modules, &origin.module, module, true))
        .collect();

    let mut boundary_edges: Vec<ConceptBoundaryEdge> = Vec::new();
    for from in source_packages {
        for to in source_packages {
            if from != to && index.packages.has_edge(from, to) {
                boundary_edges.push(ConceptBoundaryEdge {
                    from: from.clone(),
                    to: to.clone(),
                });
            }
        }
    }

    let traversal = ConceptTraversalContext {
        center_distances,
        disconnected_modules: disconnected_count(&module_distances),
        disconnected_package_pairs: disconnected_count(&package_distances),
        max_module_distance: farthest(&module_distances),
        max_package_distance: farthest(&package_distances),
        module_distances,
        origin,
        package_distances,
        participating_modules: source_modules.to_vec(),
        participating_packages: source_packages.to_vec(),
    };
    (traversal, boundary_edges)
}
