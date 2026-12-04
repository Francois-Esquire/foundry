use rustc_hash::{FxHashMap, FxHashSet};

use crate::concepts::recentering::ArchitecturalReviewDisposition;
use crate::workspace::graph::{WorkspaceGraphAnalysis, WorkspaceGraphCertainty};
use crate::workspace::ingest::{
    WorkspaceConcept, WorkspaceConceptAnalysis, WorkspaceConceptOverlap, WorkspaceCouplingPair,
    WorkspaceReport,
};

use super::edges::{RoleTable, concept_edges, presence_of, roles_of};
use super::evolution::{ModulePackageResolver, evolution_of, relationships_of};
use super::topology::{GraphIndex, flow_of, propagation_of, shapes_of, span_of, topology_of};
use super::types::{
    WorkspaceConceptArchitectureContext, WorkspaceConceptBoundaryContext, WorkspaceConceptCaution,
    WorkspaceConceptCautionKind, WorkspaceConceptCenterGraphContext, WorkspaceConceptCenters,
    WorkspaceConceptCoverage, WorkspaceConceptExtent, WorkspaceConceptPlacement,
    WorkspaceConceptPropagation, WorkspaceConceptRef, WorkspaceConceptRelationship,
    WorkspaceConceptRelationshipContext, WorkspaceConceptSpan, WorkspaceConceptTopology,
    WorkspaceConceptsPolicy,
};

pub(super) struct LookupTables<'a> {
    pub(super) overlaps: FxHashMap<&'a str, &'a WorkspaceConceptOverlap>,
    pub(super) couplings: FxHashMap<&'a str, &'a WorkspaceCouplingPair>,
    pub(super) reviews: FxHashMap<&'a str, ArchitecturalReviewDisposition>,
    pub(super) analyzed: FxHashSet<&'a str>,
    pub(super) anchored: FxHashSet<&'a str>,
}

impl<'a> LookupTables<'a> {
    pub(super) fn build(workspace: &'a WorkspaceReport) -> Self {
        Self {
            analyzed: workspace
                .packages
                .packages
                .iter()
                .filter(|p| p.analyzed)
                .map(|p| p.id.as_str())
                .collect(),
            anchored: workspace
                .packages
                .packages
                .iter()
                .filter(|p| p.anchored)
                .map(|p| p.id.as_str())
                .collect(),
            couplings: workspace
                .evolution
                .couplings
                .iter()
                .map(|c| (c.id.as_str(), c))
                .collect(),
            overlaps: workspace
                .concepts
                .overlaps
                .iter()
                .map(|o| (o.id.as_str(), o))
                .collect(),
            reviews: workspace
                .architecture
                .recentering
                .reviews
                .iter()
                .map(|r| (r.concept_id.as_str(), r.disposition))
                .collect(),
        }
    }
}

fn centers_of(
    index: &GraphIndex<'_>,
    concept: &WorkspaceConcept,
) -> Option<WorkspaceConceptCenters> {
    let center = &concept.ownership.as_ref()?.center;
    let layer = |pkg: &Option<String>| pkg.as_deref().and_then(|p| index.layer_of(p));
    let reach = |pkg: &Option<String>| {
        pkg.as_deref()
            .and_then(|p| index.nodes.get(p).map(|n| n.transitive))
    };
    let mut implementations = center.implementations.clone();
    implementations.sort();
    Some(WorkspaceConceptCenters {
        behavior: center.behavior.clone(),
        evolution: center.evolution.clone(),
        graph_context: WorkspaceConceptCenterGraphContext {
            semantic_layer: layer(&center.semantic),
            representation_layer: layer(&center.representation),
            usage_layer: layer(&center.usage),
            behavior_layer: layer(&center.behavior),
            semantic_reach: reach(&center.semantic),
            representation_reach: reach(&center.representation),
        },
        implementations,
        representation: center.representation.clone(),
        semantic: center.semantic.clone(),
        usage: center.usage.clone(),
    })
}

fn coverage_of(concept: &WorkspaceConcept) -> WorkspaceConceptCoverage {
    if concept.analysis != WorkspaceConceptAnalysis::SeedReport {
        return WorkspaceConceptCoverage::ForeignOnly;
    }
    if concept.ownership.is_some() && concept.locality.is_some() {
        WorkspaceConceptCoverage::Authoritative
    } else {
        WorkspaceConceptCoverage::Partial
    }
}

fn cautions_of(
    concept: &WorkspaceConcept,
    coverage: WorkspaceConceptCoverage,
    topology: &WorkspaceConceptTopology,
    graph: &WorkspaceGraphAnalysis,
    analyzed: &FxHashSet<&str>,
) -> Vec<WorkspaceConceptCaution> {
    let mut cautions = Vec::new();
    match coverage {
        WorkspaceConceptCoverage::ForeignOnly => {
            cautions.push(WorkspaceConceptCaution {
                detail: "Known only as an overlap partner; the declaring package's report was not ingested, so roles and centers are unavailable.".to_owned(),
                entities: vec![concept.package.clone()],
                kind: WorkspaceConceptCautionKind::ForeignOnly,
            });
        }
        WorkspaceConceptCoverage::Partial => {
            cautions.push(WorkspaceConceptCaution {
                detail: "The seed report lacks ownership or locality for this concept.".to_owned(),
                entities: vec![concept.id.clone()],
                kind: WorkspaceConceptCautionKind::PartialAnalysis,
            });
        }
        WorkspaceConceptCoverage::Authoritative => {}
    }
    let unanalyzed: Vec<String> = topology
        .participating_packages
        .iter()
        .filter(|pkg| !analyzed.contains(pkg.as_str()))
        .cloned()
        .collect();
    if graph.certainty == WorkspaceGraphCertainty::Partial && !unanalyzed.is_empty() {
        cautions.push(WorkspaceConceptCaution {
            detail: "Participating packages without a report; paths, layers, and regions are lower bounds.".to_owned(),
            entities: unanalyzed,
            kind: WorkspaceConceptCautionKind::PartialGraphCoverage,
        });
    }
    if !topology.unknown_packages.is_empty() {
        cautions.push(WorkspaceConceptCaution {
            detail: "Presence packages that are not workspace graph nodes.".to_owned(),
            entities: topology.unknown_packages.clone(),
            kind: WorkspaceConceptCautionKind::PackageNotInGraph,
        });
    }
    if !topology.usage_only_edges.is_empty() {
        cautions.push(WorkspaceConceptCaution {
            detail: "Concept packages joined by a re-export-only edge; usage flow without a structural dependency edge.".to_owned(),
            entities: topology.usage_only_edges.clone(),
            kind: WorkspaceConceptCautionKind::UsageOnlyFlow,
        });
    }
    if coverage == WorkspaceConceptCoverage::Authoritative
        && concept.relationships.is_none_or(|r| r.implements == 0)
        && concept
            .ownership
            .as_ref()
            .is_none_or(|o| o.center.implementations.is_empty())
    {
        cautions.push(WorkspaceConceptCaution {
            detail:
                "No `implements` clause names the concept; structural conformance is unobserved."
                    .to_owned(),
            entities: Vec::new(),
            kind: WorkspaceConceptCautionKind::NoImplementationEvidence,
        });
    }
    cautions
}

fn boundary_context_of(
    topology: &WorkspaceConceptTopology,
    span: &WorkspaceConceptSpan,
) -> WorkspaceConceptBoundaryContext {
    let highest_volume = topology
        .edges
        .iter()
        .max_by(|a, b| {
            let va = a.volume.import_sites.unwrap_or(a.volume.module_edges);
            let vb = b.volume.import_sites.unwrap_or(b.volume.module_edges);
            va.cmp(&vb).then_with(|| b.id.cmp(&a.id))
        })
        .map(|e| e.id.clone());
    let highest_severance = topology
        .edges
        .iter()
        .filter(|e| e.structure.severed_pairs > 0)
        .max_by(|a, b| {
            a.structure
                .severed_pairs
                .cmp(&b.structure.severed_pairs)
                .then_with(|| b.id.cmp(&a.id))
        })
        .map(|e| e.id.clone());
    let seams: Vec<String> = topology
        .edges
        .iter()
        .filter(|e| e.structure.seam)
        .map(|e| e.id.clone())
        .collect();
    WorkspaceConceptBoundaryContext {
        behavior_boundaries: span.behavior_boundary_count,
        count: topology.edges.len(),
        highest_severance,
        highest_volume,
        implementation_boundaries: span.implementation_boundary_count,
        seams,
    }
}

fn architecture_context_of(
    concept: &WorkspaceConcept,
    coverage: WorkspaceConceptCoverage,
    tables: &LookupTables<'_>,
) -> Option<WorkspaceConceptArchitectureContext> {
    let review_disposition = tables.reviews.get(concept.id.as_str()).copied();
    (coverage != WorkspaceConceptCoverage::ForeignOnly).then(|| {
        WorkspaceConceptArchitectureContext {
            anchored: tables.anchored.contains(concept.package.as_str())
                || concept.locality.as_ref().is_some_and(|l| l.anchored),
            locality_shape: concept.locality.as_ref().map(|l| l.shape),
            ownership_alignment: concept.ownership.as_ref().map(|o| o.alignment),
            recentering_finding: concept
                .recentering
                .as_ref()
                .and_then(|r| r.finding_id.clone()),
            recentering_status: concept.recentering.as_ref().map(|r| r.status),
            review_disposition,
        }
    })
}

pub(super) fn place_concept(
    concept: &WorkspaceConcept,
    graph: &WorkspaceGraphAnalysis,
    index: &GraphIndex<'_>,
    tables: &LookupTables<'_>,
    resolver: &ModulePackageResolver,
    policy: &WorkspaceConceptsPolicy,
) -> (WorkspaceConceptPlacement, RoleTable) {
    let coverage = coverage_of(concept);
    let table = roles_of(concept, &tables.overlaps, resolver);
    let presence = presence_of(concept, &table);
    let edges = concept_edges(index, &presence, &table);
    let topology = topology_of(index, &presence, edges);
    let span = span_of(index, &presence, &topology);
    let flow = flow_of(&presence, &topology);
    let relationships = relationships_of(concept, &tables.overlaps, resolver);
    let shapes = if coverage == WorkspaceConceptCoverage::ForeignOnly {
        Vec::new()
    } else {
        shapes_of(
            &presence,
            &topology,
            &span,
            &flow,
            &relationships,
            graph.certainty,
            policy,
        )
    };

    let boundaries = boundary_context_of(&topology, &span);
    let centers = centers_of(index, concept);
    let evolution = evolution_of(index, concept, &tables.couplings, resolver);
    let architecture = architecture_context_of(concept, coverage, tables);

    let implementations = concept.ownership.as_ref().map(|own| {
        own.participation
            .iter()
            .map(|p| p.implementations)
            .sum::<usize>()
    });
    let conversions: Vec<WorkspaceConceptRelationship> = relationships
        .iter()
        .filter(|r| !r.conversions.is_empty())
        .cloned()
        .collect();
    let cautions = cautions_of(concept, coverage, &topology, graph, &tables.analyzed);
    let propagation = if coverage == WorkspaceConceptCoverage::ForeignOnly {
        WorkspaceConceptPropagation::Unmeasured
    } else {
        propagation_of(index, &presence, &topology)
    };

    let placement = WorkspaceConceptPlacement {
        architecture,
        boundaries,
        cautions,
        centers,
        concept: WorkspaceConceptRef {
            id: concept.id.clone(),
            name: concept.name.clone(),
            kind: concept.kind,
            package: concept.package.clone(),
            file: concept.file.clone(),
        },
        coverage,
        evolution,
        extent: WorkspaceConceptExtent {
            behavior_packages: presence.behavior_packages.len(),
            converter_packages: presence.converter_packages.len(),
            implementation_packages: presence.implementation_packages.len(),
            implementations,
            module_count: concept.distribution.as_ref().map(|d| d.module_count),
            package_count: presence.packages.len(),
            reference_packages: presence.reference_packages.len(),
            references: concept.distribution.as_ref().map(|d| d.references),
            representation_packages: presence.representation_packages.len(),
            representations: concept.representations.as_ref().map(|r| r.total),
        },
        flow,
        presence,
        propagation,
        relationships: WorkspaceConceptRelationshipContext {
            conversions,
            overlaps: relationships,
        },
        shapes,
        span,
        topology,
    };
    (placement, table)
}
