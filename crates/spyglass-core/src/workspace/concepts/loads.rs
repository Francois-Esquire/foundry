use std::collections::BTreeMap;

use rustc_hash::{FxHashMap, FxHashSet};

use crate::ordering::sorted_unique;
use crate::workspace::graph::{WorkspaceGraphAnalysis, WorkspaceGraphCertainty};
use crate::workspace::ingest::WorkspaceReport;

use super::edges::RoleTable;
use super::topology::GraphIndex;
use super::types::{
    ConceptEdgeRole, WorkspaceBoundaryConceptLoad, WorkspaceBoundaryRoleCounts,
    WorkspaceConceptCoverage, WorkspaceConceptDirection, WorkspaceConceptDirectionKind,
    WorkspaceConceptDirectionPath, WorkspaceConceptEdgeStructure, WorkspaceConceptEdgeVolume,
    WorkspaceConceptFamilyTopology, WorkspaceConceptIntelligenceCaution,
    WorkspaceConceptIntelligenceCautionKind, WorkspaceConceptPackageRole,
    WorkspaceConceptPairTopology, WorkspaceConceptPathRelation, WorkspaceConceptPlacement,
    WorkspaceConceptShape, WorkspaceConceptSpanDistribution, WorkspaceConceptSummary,
    WorkspaceContractFamilyCategory, WorkspacePackageConceptAsymmetry,
    WorkspacePackageConceptParticipating, WorkspacePackageConceptRoleSummary,
};

pub(super) fn directions_of(
    index: &GraphIndex<'_>,
    placements: &[WorkspaceConceptPlacement],
) -> Vec<WorkspaceConceptDirection> {
    let mut table: FxHashMap<String, WorkspaceConceptDirection> = FxHashMap::default();
    for placement in placements {
        if placement.coverage == WorkspaceConceptCoverage::ForeignOnly {
            continue;
        }
        let from = &placement.presence.declared_package;
        let role_lists: [(WorkspaceConceptDirectionKind, &[String]); 5] = [
            (
                WorkspaceConceptDirectionKind::SemanticToImplementation,
                &placement.presence.implementation_packages,
            ),
            (
                WorkspaceConceptDirectionKind::SemanticToBehavior,
                &placement.presence.behavior_packages,
            ),
            (
                WorkspaceConceptDirectionKind::SemanticToRepresentation,
                &placement.presence.representation_packages,
            ),
            (
                WorkspaceConceptDirectionKind::SemanticToUsage,
                &placement.presence.reference_packages,
            ),
            (
                WorkspaceConceptDirectionKind::SemanticToConversion,
                &placement.presence.converter_packages,
            ),
        ];
        for (kind, targets) in role_lists {
            for to in targets {
                if to == from {
                    continue;
                }
                let id = format!("{}:{}", crate::workspace::edge_id(from, to), kind.as_str());
                let entry = table
                    .entry(id.clone())
                    .or_insert_with(|| WorkspaceConceptDirection {
                        concepts: Vec::new(),
                        count: 0,
                        dependency_path: WorkspaceConceptDirectionPath {
                            forward: index.hops(from, to),
                            reverse: index.hops(to, from),
                            usage_only: index.joined_by_usage_only(from, to),
                        },
                        from: from.clone(),
                        id,
                        kind,
                        to: to.clone(),
                    });
                entry.concepts.push(placement.concept.id.clone());
                entry.count += 1;
            }
        }
    }
    let mut out: Vec<WorkspaceConceptDirection> = table
        .into_values()
        .map(|mut d| {
            d.concepts.sort();
            d
        })
        .collect();
    out.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.id.cmp(&b.id)));
    out
}

pub(super) fn boundary_loads_of(
    index: &GraphIndex<'_>,
    placements: &[WorkspaceConceptPlacement],
) -> Vec<WorkspaceBoundaryConceptLoad> {
    let mut table: FxHashMap<String, WorkspaceBoundaryConceptLoad> = FxHashMap::default();
    for placement in placements {
        for concept_edge in &placement.topology.edges {
            let Some(&edge) = index
                .edges
                .get(&(concept_edge.from.as_str(), concept_edge.to.as_str()))
            else {
                continue;
            };
            let entry =
                table
                    .entry(edge.id.clone())
                    .or_insert_with(|| WorkspaceBoundaryConceptLoad {
                        boundary_id: edge.id.clone(),
                        concept_count: 0,
                        concepts: Vec::new(),
                        from: edge.from.clone(),
                        roles: WorkspaceBoundaryRoleCounts::default(),
                        structure: WorkspaceConceptEdgeStructure {
                            alternative_routes: edge.alternative_routes,
                            seam: index.seams.contains(edge.id.as_str()),
                            severed_pairs: edge.severed_pairs,
                            weak_bridge: edge.weak_bridge,
                        },
                        to: edge.to.clone(),
                        volume: WorkspaceConceptEdgeVolume {
                            distinct_symbols: edge.weights.distinct_symbols,
                            import_sites: edge.weights.import_sites,
                            module_edges: edge.weights.module_edges,
                            references: edge.weights.references,
                        },
                    });
            entry.concepts.push(placement.concept.id.clone());
            entry.concept_count += 1;
            for role in &concept_edge.roles {
                match role {
                    ConceptEdgeRole::SemanticUse => entry.roles.semantic_use += 1,
                    ConceptEdgeRole::Behavior => entry.roles.behavior += 1,
                    ConceptEdgeRole::Implementation => entry.roles.implementation += 1,
                    ConceptEdgeRole::Representation => entry.roles.representation += 1,
                    ConceptEdgeRole::Conversion => entry.roles.conversion += 1,
                }
            }
        }
    }
    let mut out: Vec<WorkspaceBoundaryConceptLoad> = table
        .into_values()
        .map(|mut b| {
            b.concepts.sort();
            b
        })
        .collect();
    out.sort_by(|a, b| {
        b.concept_count
            .cmp(&a.concept_count)
            .then_with(|| a.boundary_id.cmp(&b.boundary_id))
    });
    out
}

pub(super) fn seam_loads_of(
    graph: &WorkspaceGraphAnalysis,
    index: &GraphIndex<'_>,
    loads: &[WorkspaceBoundaryConceptLoad],
) -> Vec<WorkspaceBoundaryConceptLoad> {
    let by_boundary: FxHashMap<&str, &WorkspaceBoundaryConceptLoad> =
        loads.iter().map(|l| (l.boundary_id.as_str(), l)).collect();
    graph
        .seams
        .iter()
        .filter_map(|seam| {
            if let Some(&known) = by_boundary.get(seam.id.as_str()) {
                return Some(known.clone());
            }
            let &edge = index.edges.get(&(seam.from.as_str(), seam.to.as_str()))?;
            Some(WorkspaceBoundaryConceptLoad {
                boundary_id: edge.id.clone(),
                concept_count: 0,
                concepts: Vec::new(),
                from: edge.from.clone(),
                roles: WorkspaceBoundaryRoleCounts::default(),
                structure: WorkspaceConceptEdgeStructure {
                    alternative_routes: edge.alternative_routes,
                    seam: true,
                    severed_pairs: edge.severed_pairs,
                    weak_bridge: edge.weak_bridge,
                },
                to: edge.to.clone(),
                volume: WorkspaceConceptEdgeVolume {
                    distinct_symbols: edge.weights.distinct_symbols,
                    import_sites: edge.weights.import_sites,
                    module_edges: edge.weights.module_edges,
                    references: edge.weights.references,
                },
            })
        })
        .collect()
}

pub(super) fn package_roles_of(
    workspace: &WorkspaceReport,
    placements: &[WorkspaceConceptPlacement],
    role_tables: &FxHashMap<String, RoleTable>,
) -> Vec<WorkspacePackageConceptRoleSummary> {
    let analyzed: FxHashMap<&str, bool> = workspace
        .packages
        .packages
        .iter()
        .map(|p| (p.id.as_str(), p.analyzed))
        .collect();
    let mut rows: BTreeMap<String, WorkspacePackageConceptRoleSummary> = BTreeMap::new();
    let make_row = |pkg: &str| WorkspacePackageConceptRoleSummary {
        analyzed: analyzed.get(pkg).copied().unwrap_or(false),
        asymmetry: WorkspacePackageConceptAsymmetry::default(),
        behavior_centers: 0,
        declared_concepts: 0,
        evolution_centers: 0,
        implementation_centers: 0,
        package: pkg.to_owned(),
        participating: WorkspacePackageConceptParticipating::default(),
        representation_centers: 0,
        semantic_centers: 0,
        usage_centers: 0,
    };
    for pkg in &workspace.packages.packages {
        rows.entry(pkg.id.clone())
            .or_insert_with(|| make_row(&pkg.id));
    }

    for placement in placements {
        rows.entry(placement.concept.package.clone())
            .or_insert_with(|| make_row(&placement.concept.package))
            .declared_concepts += 1;

        if let Some(centers) = &placement.centers {
            if let Some(pkg) = &centers.semantic {
                rows.entry(pkg.clone())
                    .or_insert_with(|| make_row(pkg))
                    .semantic_centers += 1;
            }
            if let Some(pkg) = &centers.behavior {
                rows.entry(pkg.clone())
                    .or_insert_with(|| make_row(pkg))
                    .behavior_centers += 1;
            }
            if let Some(pkg) = &centers.representation {
                rows.entry(pkg.clone())
                    .or_insert_with(|| make_row(pkg))
                    .representation_centers += 1;
            }
            if let Some(pkg) = &centers.usage {
                rows.entry(pkg.clone())
                    .or_insert_with(|| make_row(pkg))
                    .usage_centers += 1;
            }
            if let Some(pkg) = &centers.evolution {
                rows.entry(pkg.clone())
                    .or_insert_with(|| make_row(pkg))
                    .evolution_centers += 1;
            }
            for pkg in &centers.implementations {
                rows.entry(pkg.clone())
                    .or_insert_with(|| make_row(pkg))
                    .implementation_centers += 1;
            }
        }

        if let Some(table) = role_tables.get(&placement.concept.id) {
            for (pkg, roles) in &table.roles {
                let entry = &mut rows
                    .entry(pkg.clone())
                    .or_insert_with(|| make_row(pkg))
                    .participating;
                entry.total += 1;
                if roles.contains(&WorkspaceConceptPackageRole::Implements) {
                    entry.implementing += 1;
                }
                if roles.contains(&WorkspaceConceptPackageRole::Behaves) {
                    entry.behaving += 1;
                }
                if roles.contains(&WorkspaceConceptPackageRole::Represents) {
                    entry.representing += 1;
                }
                if roles.contains(&WorkspaceConceptPackageRole::Uses) {
                    entry.using += 1;
                }
                if roles.contains(&WorkspaceConceptPackageRole::Converts) {
                    entry.converting += 1;
                }
            }
        }
    }

    rows.into_values()
        .map(|mut r| {
            r.asymmetry = WorkspacePackageConceptAsymmetry {
                behaving_minus_declared: r.participating.behaving as isize
                    - r.declared_concepts as isize,
                implementing_minus_declared: r.participating.implementing as isize
                    - r.declared_concepts as isize,
                representing_minus_declared: r.participating.representing as isize
                    - r.declared_concepts as isize,
            };
            r
        })
        .collect()
}

pub(super) fn families_of(
    placements: &[WorkspaceConceptPlacement],
) -> Vec<WorkspaceConceptFamilyTopology> {
    placements
        .iter()
        .filter_map(|placement| {
            let implementations = &placement.presence.implementation_packages;
            if placement.coverage == WorkspaceConceptCoverage::ForeignOnly
                || implementations.is_empty()
            {
                return None;
            }
            let contract = &placement.presence.declared_package;
            let paths = &placement.flow.semantic_to_implementations;
            let mut categories = Vec::new();
            let has_foreign = implementations.iter().any(|pkg| pkg != contract);
            if has_foreign {
                categories.push(WorkspaceContractFamilyCategory::CrossPackageImplementation);
            } else {
                categories.push(WorkspaceContractFamilyCategory::SinglePackageContract);
            }
            if implementations.len() >= 2 {
                categories.push(WorkspaceContractFamilyCategory::ParallelImplementation);
            }
            if paths.iter().any(|p| {
                matches!(
                    p.relation,
                    WorkspaceConceptPathRelation::Direct | WorkspaceConceptPathRelation::Indirect
                )
            }) {
                categories.push(WorkspaceContractFamilyCategory::DownstreamImplementation);
            }
            if paths
                .iter()
                .any(|p| p.relation == WorkspaceConceptPathRelation::Disconnected)
            {
                categories.push(WorkspaceContractFamilyCategory::DisconnectedImplementation);
            }
            let impl_set: FxHashSet<&str> = implementations.iter().map(String::as_str).collect();
            Some(WorkspaceConceptFamilyTopology {
                boundaries: placement
                    .topology
                    .edges
                    .iter()
                    .filter(|e| e.roles.contains(&ConceptEdgeRole::Implementation))
                    .map(|e| e.id.clone())
                    .collect(),
                categories,
                concept: placement.concept.id.clone(),
                contract_package: contract.clone(),
                couplings: placement
                    .evolution
                    .as_ref()
                    .map(|e| {
                        e.strong_member_couplings
                            .iter()
                            .map(|c| c.id.clone())
                            .collect()
                    })
                    .unwrap_or_default(),
                implementation_packages: implementations.clone(),
                layers: placement
                    .topology
                    .package_layers
                    .iter()
                    .filter(|l| l.package == *contract || impl_set.contains(l.package.as_str()))
                    .cloned()
                    .collect(),
                name: placement.concept.name.clone(),
                paths: paths.clone(),
            })
        })
        .collect()
}

fn histogram(values: impl IntoIterator<Item = Option<usize>>) -> BTreeMap<String, usize> {
    let mut counts = BTreeMap::new();
    for val in values {
        let key = match val {
            Some(n) => n.to_string(),
            None => "null".to_owned(),
        };
        *counts.entry(key).or_insert(0) += 1;
    }
    counts
}

pub(super) fn distributions_of(
    placements: &[WorkspaceConceptPlacement],
) -> WorkspaceConceptSpanDistribution {
    let measured: Vec<&WorkspaceConceptPlacement> = placements
        .iter()
        .filter(|p| p.coverage != WorkspaceConceptCoverage::ForeignOnly)
        .collect();
    WorkspaceConceptSpanDistribution {
        boundaries: histogram(measured.iter().map(|p| Some(p.span.boundary_count))),
        layer_span: histogram(measured.iter().map(|p| p.span.layer_span)),
        packages: histogram(measured.iter().map(|p| Some(p.span.packages))),
        responsibility_layer_span: histogram(
            measured.iter().map(|p| p.span.responsibility_layer_span),
        ),
        usage_layer_span: histogram(measured.iter().map(|p| p.span.usage_layer_span)),
    }
}

pub(super) fn intelligence_cautions_of(
    workspace: &WorkspaceReport,
    graph: &WorkspaceGraphAnalysis,
    placements: &[WorkspaceConceptPlacement],
    foreign_only: &[&WorkspaceConceptPlacement],
) -> Vec<WorkspaceConceptIntelligenceCaution> {
    let unknown = sorted_unique(
        placements
            .iter()
            .flat_map(|p| p.topology.unknown_packages.iter().cloned()),
    );
    let mut cautions = Vec::new();
    if graph.certainty == WorkspaceGraphCertainty::Partial {
        cautions.push(WorkspaceConceptIntelligenceCaution {
            detail: "Package coverage is partial; concept paths, layers, regions, and boundary loads are lower bounds.".to_owned(),
            entities: workspace.ingestion.coverage.missing_packages.clone(),
            kind: WorkspaceConceptIntelligenceCautionKind::PartialCoverage,
        });
    }
    if !foreign_only.is_empty() {
        cautions.push(WorkspaceConceptIntelligenceCaution {
            detail: format!(
                "{} concepts are known only as overlap partners and carry no roles, centers, or shapes.",
                foreign_only.len()
            ),
            entities: sorted_unique(foreign_only.iter().map(|p| p.concept.package.clone())),
            kind: WorkspaceConceptIntelligenceCautionKind::ForeignOnlyConcepts,
        });
    }
    if !unknown.is_empty() {
        cautions.push(WorkspaceConceptIntelligenceCaution {
            detail: "Concept presence names packages that are not graph nodes.".to_owned(),
            entities: unknown,
            kind: WorkspaceConceptIntelligenceCautionKind::UnknownPackages,
        });
    }
    cautions
}

pub(super) fn summary_of(
    placements: &[WorkspaceConceptPlacement],
    boundaries: &[WorkspaceBoundaryConceptLoad],
    directions: &[WorkspaceConceptDirection],
    families: &[WorkspaceConceptFamilyTopology],
    pairs: &[WorkspaceConceptPairTopology],
    conversion_pairs: usize,
    foreign_only_count: usize,
) -> WorkspaceConceptSummary {
    let count_shape = |shape: WorkspaceConceptShape| -> usize {
        placements
            .iter()
            .filter(|p| p.shapes.contains(&shape))
            .count()
    };
    WorkspaceConceptSummary {
        authoritative: placements
            .iter()
            .filter(|p| p.coverage == WorkspaceConceptCoverage::Authoritative)
            .count(),
        concept_bearing_boundaries: boundaries.len(),
        concepts: placements.len(),
        conversion_pairs,
        cross_layer: count_shape(WorkspaceConceptShape::CrossLayer),
        cross_package: placements
            .iter()
            .filter(|p| {
                p.coverage != WorkspaceConceptCoverage::ForeignOnly && p.presence.packages.len() > 1
            })
            .count(),
        directions: directions.len(),
        downstream_implemented: count_shape(WorkspaceConceptShape::DownstreamImplemented),
        families: families.len(),
        foreign_only: foreign_only_count,
        local: count_shape(WorkspaceConceptShape::Local),
        multi_region: count_shape(WorkspaceConceptShape::MultiRegion),
        overlap_pairs: pairs.len(),
        parallel_implementation: count_shape(WorkspaceConceptShape::ParallelImplementation),
        partial: placements
            .iter()
            .filter(|p| p.coverage == WorkspaceConceptCoverage::Partial)
            .count(),
        representation_split: count_shape(WorkspaceConceptShape::RepresentationSplit),
        upstream_consumed: count_shape(WorkspaceConceptShape::UpstreamConsumed),
    }
}
