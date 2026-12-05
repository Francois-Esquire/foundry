use rustc_hash::FxHashMap;

use crate::evolution::coupling::{CouplingContext, CouplingScope};
use crate::ordering::sorted_unique;
use crate::workspace::ingest::{
    WorkspaceConcept, WorkspaceConceptOverlap, WorkspaceCouplingPair, WorkspaceReport,
};

use super::topology::GraphIndex;
use super::types::{
    WorkspaceConceptConversion, WorkspaceConceptConversionDirection, WorkspaceConceptCoupling,
    WorkspaceConceptDependencyPath, WorkspaceConceptEvolutionContext, WorkspaceConceptPairCoupling,
    WorkspaceConceptPairTopology, WorkspaceConceptRelationship,
};

pub(super) struct ModulePackageResolver {
    by_module: FxHashMap<String, String>,
    paths: Vec<(String, String)>,
}

impl ModulePackageResolver {
    pub(super) fn new(workspace: &WorkspaceReport) -> Self {
        let mut by_module: FxHashMap<String, String> = FxHashMap::default();
        for module in &workspace.graph.modules {
            if let Some(pkg) = &module.package {
                by_module.insert(module.id.clone(), pkg.clone());
            }
        }
        for churn in &workspace.evolution.churn {
            if let Some(pkg) = &churn.package {
                by_module
                    .entry(churn.file.clone())
                    .or_insert_with(|| pkg.clone());
            }
        }
        let mut paths: Vec<(String, String)> = workspace
            .packages
            .packages
            .iter()
            .filter_map(|p| p.path.as_ref().map(|path| (p.id.clone(), path.clone())))
            .collect();
        paths.sort_by_key(|a| std::cmp::Reverse(a.1.len()));
        Self { by_module, paths }
    }

    pub(super) fn resolve(&self, module: &str) -> Option<String> {
        if let Some(known) = self.by_module.get(module) {
            return Some(known.clone());
        }
        self.paths
            .iter()
            .find(|(_, path)| {
                module.starts_with(path.as_str())
                    && module.as_bytes().get(path.len()) == Some(&b'/')
            })
            .map(|(id, _)| id.clone())
    }
}

pub(super) fn relationships_of(
    concept: &WorkspaceConcept,
    overlaps: &FxHashMap<&str, &WorkspaceConceptOverlap>,
    resolver: &ModulePackageResolver,
) -> Vec<WorkspaceConceptRelationship> {
    concept
        .overlaps
        .iter()
        .filter_map(|id| {
            let pair = overlaps.get(id.as_str())?;
            let other = if pair.left.id == concept.id {
                &pair.right
            } else {
                &pair.left
            };
            Some(WorkspaceConceptRelationship {
                bidirectional_conversion: pair.bidirectional_conversion,
                conversions: pair
                    .conversions
                    .iter()
                    .map(|c| WorkspaceConceptConversion {
                        direction: if c.from == concept.id {
                            WorkspaceConceptConversionDirection::Outgoing
                        } else {
                            WorkspaceConceptConversionDirection::Incoming
                        },
                        file: c.file.clone(),
                        function: c.function.clone(),
                        package: resolver.resolve(&c.file),
                    })
                    .collect(),
                cross_package: pair.cross_package,
                other: other.id.clone(),
                other_package: other.package.clone(),
                pair: id.clone(),
                shapes: pair.shapes.clone(),
            })
        })
        .collect()
}

fn coupling_of(index: &GraphIndex<'_>, pair: &WorkspaceCouplingPair) -> WorkspaceConceptCoupling {
    WorkspaceConceptCoupling {
        co_change_commits: pair.co_change_commits,
        context: pair.context,
        dependency_path: WorkspaceConceptDependencyPath {
            forward: index.hops(&pair.left_package, &pair.right_package),
            reverse: index.hops(&pair.right_package, &pair.left_package),
        },
        id: pair.id.clone(),
        jaccard: pair.jaccard,
        left: pair.left.clone(),
        left_package: pair.left_package.clone(),
        right: pair.right.clone(),
        right_package: pair.right_package.clone(),
        scope: pair.scope,
        static_path: pair.static_path,
    }
}

pub(super) fn evolution_of(
    index: &GraphIndex<'_>,
    concept: &WorkspaceConcept,
    couplings: &FxHashMap<&str, &WorkspaceCouplingPair>,
    resolver: &ModulePackageResolver,
) -> Option<WorkspaceConceptEvolutionContext> {
    let evo = concept.evolution.as_ref()?;
    let pairs: Vec<WorkspaceConceptCoupling> = evo
        .couplings
        .iter()
        .filter_map(|id| couplings.get(id.as_str()).map(|p| coupling_of(index, p)))
        .collect();
    let strong: Vec<WorkspaceConceptCoupling> = pairs
        .iter()
        .filter(|p| p.context == CouplingContext::SourceSource)
        .cloned()
        .collect();
    let contextual: Vec<WorkspaceConceptCoupling> = pairs
        .into_iter()
        .filter(|p| p.context != CouplingContext::SourceSource)
        .collect();
    let hotspot_packages = sorted_unique(
        evo.hotspot_modules
            .iter()
            .filter_map(|m| resolver.resolve(m)),
    );
    let historically_active_packages = sorted_unique(
        hotspot_packages.iter().cloned().chain(
            strong
                .iter()
                .flat_map(|p| [p.left_package.clone(), p.right_package.clone()]),
        ),
    );
    let cross_package_couplings = strong
        .iter()
        .filter(|p| p.scope == CouplingScope::CrossPackage)
        .count();
    Some(WorkspaceConceptEvolutionContext {
        contextual_couplings: contextual,
        cross_package_couplings,
        historically_active_packages,
        hotspot_packages,
        strong_member_couplings: strong,
    })
}

pub(super) fn pairs_of(
    index: &GraphIndex<'_>,
    overlaps: &[WorkspaceConceptOverlap],
    couplings: &FxHashMap<&str, &WorkspaceCouplingPair>,
    resolver: &ModulePackageResolver,
) -> Vec<WorkspaceConceptPairTopology> {
    let mut pairs: Vec<WorkspaceConceptPairTopology> = overlaps
        .iter()
        .map(|pair| {
            let left_node = index.nodes.get(pair.left.package.as_str()).copied();
            let right_node = index.nodes.get(pair.right.package.as_str()).copied();
            let direct_edge = index
                .edges
                .get(&(pair.left.package.as_str(), pair.right.package.as_str()))
                .or_else(|| {
                    index
                        .edges
                        .get(&(pair.right.package.as_str(), pair.left.package.as_str()))
                })
                .map(|e| e.id.clone());
            let file_pair_id = crate::workspace::pair_id(&pair.left.file, &pair.right.file);
            let coupling =
                couplings
                    .get(file_pair_id.as_str())
                    .map(|c| WorkspaceConceptPairCoupling {
                        co_change_commits: c.co_change_commits,
                        context: c.context,
                        static_path: c.static_path,
                    });
            let (same_component, same_layer) = match (left_node, right_node) {
                (Some(l), Some(r)) => (Some(l.component == r.component), Some(l.layer == r.layer)),
                _ => (None, None),
            };
            WorkspaceConceptPairTopology {
                bidirectional_conversion: pair.bidirectional_conversion,
                converter_packages: sorted_unique(
                    pair.conversions
                        .iter()
                        .filter_map(|c| resolver.resolve(&c.file)),
                ),
                coupling,
                direct_edge,
                left: pair.left.id.clone(),
                left_package: pair.left.package.clone(),
                pair: pair.id.clone(),
                path: WorkspaceConceptDependencyPath {
                    forward: index.hops(&pair.left.package, &pair.right.package),
                    reverse: index.hops(&pair.right.package, &pair.left.package),
                },
                right: pair.right.id.clone(),
                right_package: pair.right.package.clone(),
                same_component,
                same_layer,
                same_package: pair.left.package == pair.right.package,
                shapes: pair.shapes.clone(),
            }
        })
        .collect();
    pairs.sort_by(|a, b| a.pair.cmp(&b.pair));
    pairs
}
