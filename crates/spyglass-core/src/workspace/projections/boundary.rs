use crate::workspace::pair_id;

use super::context::{WorkspaceProjectionContext, limitation, projection_coverage, ratio, refs_of};
use super::types::{
    BoundaryConceptsPerImportSite, BoundaryConceptsProjection, BoundaryEvolutionProjection,
    BoundaryLayersProjection, BoundaryPatternsProjection, BoundaryRatiosProjection,
    BoundaryStructureProjection, BoundaryUsageCounts, BoundaryVolumeProjection, ProjectionDetail,
    ProjectionEvidenceRef, ProjectionEvidenceSource, WorkspaceBoundaryProjection,
    WorkspaceProjectionScope,
};

#[must_use]
pub fn project_workspace_boundary(
    context: &WorkspaceProjectionContext<'_>,
    id: &str,
    detail: ProjectionDetail,
) -> Option<WorkspaceBoundaryProjection> {
    let boundary = context.boundary_by_id.get(id).copied()?;
    let edge = context.edge_by_id.get(id).copied();
    let load = context.load_by_boundary.get(id).copied();
    let pattern = context.boundary_pattern_by_id.get(id).copied();
    let pair_key = pair_id(&boundary.from, &boundary.to);
    let evolution = context
        .patterns
        .evolutionary_patterns
        .iter()
        .find(|e| e.id == pair_key);
    let layer = |pkg: &str| context.graph_node_by_id.get(pkg).map(|n| n.layer);
    let concepts: Vec<String> = load.map(|l| l.concepts.clone()).unwrap_or_default();

    let mut cautions = Vec::new();
    if edge.is_none() {
        cautions.push(limitation(
            "usage-only-boundary",
            WorkspaceProjectionScope::Boundary,
            vec![id.to_owned()],
            "No import module edge; the destination saw usage through re-exports only, so the boundary is not a package-graph edge and has no structure facts.",
        ));
    }
    let unanalyzed: Vec<String> = [boundary.from.as_str(), boundary.to.as_str()]
        .into_iter()
        .filter(|&p| context.package_by_id.get(p).is_none_or(|k| !k.analyzed))
        .map(str::to_owned)
        .collect();
    if !unanalyzed.is_empty() {
        cautions.push(limitation(
            "partial-coverage",
            WorkspaceProjectionScope::Boundary,
            unanalyzed,
            "An endpoint package was not analyzed; concept counts are what the other side observed.",
        ));
    }
    if boundary.perspectives.destination.is_none() {
        cautions.push(limitation(
            "source-perspective-only",
            WorkspaceProjectionScope::Boundary,
            vec![id.to_owned()],
            "Only the importing package observed this boundary; symbol references and surface coverage are unknown.",
        ));
    }

    let evidence_refs = (detail == ProjectionDetail::Evidence).then(|| {
        let mut refs = vec![ProjectionEvidenceRef {
            entity_ids: vec![id.to_owned()],
            kind: "boundary".to_owned(),
            source: ProjectionEvidenceSource::Workspace,
            value: None,
        }];
        if edge.is_some() {
            refs.push(ProjectionEvidenceRef {
                entity_ids: vec![id.to_owned()],
                kind: "package-edge".to_owned(),
                source: ProjectionEvidenceSource::Graph,
                value: None,
            });
        }
        if !concepts.is_empty() {
            refs.push(ProjectionEvidenceRef {
                entity_ids: concepts.clone(),
                kind: "boundary-concepts".to_owned(),
                source: ProjectionEvidenceSource::Concept,
                value: Some(serde_json::json!(concepts.len())),
            });
        }
        if let Some(pat) = pattern {
            refs.extend(refs_of(&pat.support.observations));
        }
        if let Some(evo) = evolution {
            refs.push(ProjectionEvidenceRef {
                entity_ids: evo.couplings.clone(),
                kind: "couplings".to_owned(),
                source: ProjectionEvidenceSource::Workspace,
                value: Some(serde_json::json!(evo.co_change_commits)),
            });
        }
        refs
    });

    let concept_total = load.map_or(0, |l| l.concept_count);
    Some(WorkspaceBoundaryProjection {
        boundary_id: id.to_owned(),
        cautions,
        concepts: BoundaryConceptsProjection {
            behavior: load.map_or(0, |l| l.roles.behavior),
            concept_ids: concepts,
            conversion: load.map_or(0, |l| l.roles.conversion),
            implementation: load.map_or(0, |l| l.roles.implementation),
            representation: load.map_or(0, |l| l.roles.representation),
            semantic_use: load.map_or(0, |l| l.roles.semantic_use),
            total: concept_total,
        },
        coverage: projection_coverage(context),
        evidence_refs,
        evolution: evolution.map(|e| BoundaryEvolutionProjection {
            co_change_commits: e.co_change_commits,
            concepts: e.concepts.clone(),
            couplings: e.couplings.clone(),
            kinds: e.kinds.clone(),
            pattern_id: format!("evolutionary:{}", e.id),
        }),
        from: boundary.from.clone(),
        layers: BoundaryLayersProjection {
            from: layer(&boundary.from),
            to: layer(&boundary.to),
        },
        patterns: BoundaryPatternsProjection {
            coverage: pattern.map(|p| p.coverage),
            kinds: pattern.map(|p| p.kinds.clone()).unwrap_or_default(),
            pattern_id: pattern
                .and_then(|p| (!p.kinds.is_empty()).then(|| format!("boundary:{id}"))),
            strength: pattern.map(|p| p.strength),
        },
        ratios: BoundaryRatiosProjection {
            concepts_per_import_site: BoundaryConceptsPerImportSite {
                concepts: concept_total,
                import_sites: boundary.import_sites,
                value: ratio(concept_total, boundary.import_sites),
            },
        },
        structure: BoundaryStructureProjection {
            alternative_routes: edge.map(|e| e.alternative_routes),
            betweenness: edge.map(|e| e.betweenness),
            in_package_graph: edge.is_some(),
            seam: context.seam_ids.contains(id),
            severed_pairs: edge.map(|e| e.severed_pairs),
            weak_bridge: edge.is_some_and(|e| e.weak_bridge),
        },
        to: boundary.to.clone(),
        verified: boundary.verified,
        volume: BoundaryVolumeProjection {
            breadth: boundary.breadth,
            distinct_symbols: boundary.symbols.distinct,
            import_sites: boundary.import_sites,
            module_edges: boundary.module_edges,
            package_public_symbols: boundary.symbols.package_public,
            references: boundary.symbols.references,
            surface_coverage: boundary.surface_coverage,
            usage: BoundaryUsageCounts {
                both_symbols: boundary.usage.both_symbols,
                type_only_symbols: boundary.usage.type_only_symbols,
                value_only_symbols: boundary.usage.value_only_symbols,
            },
        },
    })
}
