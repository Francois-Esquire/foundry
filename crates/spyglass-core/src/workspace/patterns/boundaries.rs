use std::collections::BTreeMap;

use crate::ordering::share;
use crate::workspace::concepts::WorkspaceBoundaryConceptLoad;

use super::context::{Context, ev, support_of};
use super::types::{
    WorkspaceBoundaryPattern, WorkspaceBoundaryPatternEvolution, WorkspaceBoundaryPatternGraph,
    WorkspaceBoundaryPatternKind, WorkspacePatternEvidenceSource,
};

pub(super) fn boundaries_of(context: &Context<'_>) -> Vec<WorkspaceBoundaryPattern> {
    let policy = context.policy;
    let mut loads: BTreeMap<&str, &WorkspaceBoundaryConceptLoad> = BTreeMap::new();
    for load in context
        .concepts
        .boundaries
        .iter()
        .chain(context.concepts.seams.iter())
    {
        loads.insert(load.boundary_id.as_str(), load);
    }

    let mut out = Vec::new();
    for load in loads.values() {
        let total = load.concept_count;
        let couplings = context.pair_couplings(&load.from, &load.to);
        let mut kinds = Vec::new();
        let mut observations = vec![ev(
            WorkspacePatternEvidenceSource::Boundary,
            "concept-load",
            vec![load.boundary_id.clone()],
            Some(serde_json::json!(total)),
        )];

        if let Some(import_sites) = load.volume.import_sites
            && import_sites >= policy.boundaries_min_import_sites
        {
            kinds.push(WorkspaceBoundaryPatternKind::HighVolumeChannel);
            observations.push(ev(
                WorkspacePatternEvidenceSource::WorkspaceGraph,
                "import-sites",
                vec![load.boundary_id.clone()],
                Some(serde_json::json!(import_sites)),
            ));
        }
        if total >= policy.boundaries_min_concepts {
            kinds.push(WorkspaceBoundaryPatternKind::HighConceptDiversity);
        }
        if load.roles.behavior >= policy.support_min_concepts
            && share(load.roles.behavior, total) >= policy.boundaries_min_role_share
        {
            kinds.push(WorkspaceBoundaryPatternKind::ImplementationChannel);
            observations.push(ev(
                WorkspacePatternEvidenceSource::WorkspaceConcepts,
                "behavior-share",
                vec![load.boundary_id.clone()],
                Some(serde_json::json!(share(load.roles.behavior, total))),
            ));
        }
        if load.roles.conversion >= policy.support_min_concepts
            && share(load.roles.conversion, total) >= policy.boundaries_min_role_share
        {
            kinds.push(WorkspaceBoundaryPatternKind::RepresentationChannel);
            observations.push(ev(
                WorkspacePatternEvidenceSource::WorkspaceConcepts,
                "conversion-share",
                vec![load.boundary_id.clone()],
                Some(serde_json::json!(share(load.roles.conversion, total))),
            ));
        }
        if load.roles.semantic_use >= policy.support_min_concepts
            && share(load.roles.semantic_use, total) >= policy.boundaries_min_role_share
            && share(load.roles.behavior, total) < policy.boundaries_min_role_share
        {
            kinds.push(WorkspaceBoundaryPatternKind::ConsumptionChannel);
            observations.push(ev(
                WorkspacePatternEvidenceSource::WorkspaceConcepts,
                "usage-share",
                vec![load.boundary_id.clone()],
                Some(serde_json::json!(share(load.roles.semantic_use, total))),
            ));
        }
        if load.structure.severed_pairs >= policy.seam_min_severed_pairs
            || context.seams.contains(load.boundary_id.as_str())
        {
            kinds.push(WorkspaceBoundaryPatternKind::StructuralSeam);
            observations.push(ev(
                WorkspacePatternEvidenceSource::WorkspaceGraph,
                "severed-pairs",
                vec![load.boundary_id.clone()],
                Some(serde_json::json!(load.structure.severed_pairs)),
            ));
        }
        let (coupling_ids, coupling_concepts) = match couplings {
            Some(c) => (
                c.ids.keys().cloned().collect::<Vec<_>>(),
                c.concepts.iter().cloned().collect::<Vec<_>>(),
            ),
            None => (Vec::new(), Vec::new()),
        };
        if coupling_ids.len() >= policy.support_min_couplings {
            kinds.push(WorkspaceBoundaryPatternKind::HistoricallyReinforced);
            observations.push(ev(
                WorkspacePatternEvidenceSource::Evolution,
                "cross-package-couplings",
                coupling_ids.clone(),
                Some(serde_json::json!(coupling_ids.len())),
            ));
        }

        if kinds.is_empty() {
            continue;
        }
        let support = support_of(
            load.concepts.clone(),
            [load.from.clone(), load.to.clone()],
            [load.boundary_id.clone()],
            observations,
        );
        let coverage = context.coverage_of([load.from.as_str(), load.to.as_str()]);
        let strength =
            context.strength_of(total, policy.boundaries_min_concepts, &support, coverage);

        out.push(WorkspaceBoundaryPattern {
            boundary_id: load.boundary_id.clone(),
            concept_load: total,
            coverage,
            evolution: WorkspaceBoundaryPatternEvolution {
                concepts: coupling_concepts,
                couplings: coupling_ids,
            },
            from: load.from.clone(),
            graph: WorkspaceBoundaryPatternGraph {
                alternative_routes: load.structure.alternative_routes,
                from_layer: context.layer_of(&load.from),
                import_sites: load.volume.import_sites,
                module_edges: load.volume.module_edges,
                seam: context.seams.contains(load.boundary_id.as_str()),
                severed_pairs: load.structure.severed_pairs,
                to_layer: context.layer_of(&load.to),
                weak_bridge: load.structure.weak_bridge,
            },
            kinds,
            role_load: load.roles,
            strength,
            support,
            to: load.to.clone(),
        });
    }
    out
}
