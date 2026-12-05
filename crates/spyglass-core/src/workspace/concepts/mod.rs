mod edges;
mod evolution;
mod loads;
mod place;
mod topology;
mod types;

#[cfg(test)]
mod tests;

use rustc_hash::FxHashMap;

use crate::workspace::graph::WorkspaceGraphAnalysis;
use crate::workspace::ingest::{WorkspaceConcept, WorkspaceReport};

use edges::RoleTable;
use evolution::{ModulePackageResolver, pairs_of};
use loads::{
    boundary_loads_of, directions_of, distributions_of, families_of, intelligence_cautions_of,
    package_roles_of, seam_loads_of, summary_of,
};
use place::{LookupTables, place_concept};
use topology::GraphIndex;

pub use types::{
    ConceptEdgeRole, ConceptsIndex, ConceptsIndexCenters, ConceptsIndexEntry,
    DATASET_SCHEMA_VERSION, WorkspaceBoundaryConceptLoad, WorkspaceBoundaryRoleCounts,
    WorkspaceConceptArchitectureContext, WorkspaceConceptBoundaryContext, WorkspaceConceptCaution,
    WorkspaceConceptCautionKind, WorkspaceConceptCenterGraphContext, WorkspaceConceptCenters,
    WorkspaceConceptConversion, WorkspaceConceptConversionDirection, WorkspaceConceptCoupling,
    WorkspaceConceptCoverage, WorkspaceConceptDependencyPath, WorkspaceConceptDirection,
    WorkspaceConceptDirectionKind, WorkspaceConceptDirectionPath, WorkspaceConceptEdge,
    WorkspaceConceptEdgeStructure, WorkspaceConceptEdgeVolume, WorkspaceConceptEvidence,
    WorkspaceConceptEvidenceKind, WorkspaceConceptEvolutionContext, WorkspaceConceptExtent,
    WorkspaceConceptFamilyTopology, WorkspaceConceptFlow, WorkspaceConceptIntelligence,
    WorkspaceConceptIntelligenceCaution, WorkspaceConceptIntelligenceCautionKind,
    WorkspaceConceptPackageLayer, WorkspaceConceptPackageRole, WorkspaceConceptPairCoupling,
    WorkspaceConceptPairTopology, WorkspaceConceptPath, WorkspaceConceptPathRelation,
    WorkspaceConceptPlacement, WorkspaceConceptPresence, WorkspaceConceptPropagation,
    WorkspaceConceptRef, WorkspaceConceptRelationship, WorkspaceConceptRelationshipContext,
    WorkspaceConceptRelationshipIndex, WorkspaceConceptRoleEntry, WorkspaceConceptShape,
    WorkspaceConceptSpan, WorkspaceConceptSpanDistribution, WorkspaceConceptSummary,
    WorkspaceConceptTopology, WorkspaceConceptsPolicy, WorkspaceContractFamilyCategory,
    WorkspacePackageConceptAsymmetry, WorkspacePackageConceptParticipating,
    WorkspacePackageConceptRoleSummary,
};

#[must_use]
pub fn build_concepts_index(intelligence: &WorkspaceConceptIntelligence) -> ConceptsIndex {
    let mut entries: Vec<ConceptsIndexEntry> = intelligence
        .concepts
        .iter()
        .map(|placement| ConceptsIndexEntry {
            centers: ConceptsIndexCenters {
                semantic: placement.centers.as_ref().and_then(|c| c.semantic.clone()),
                representation: placement
                    .centers
                    .as_ref()
                    .and_then(|c| c.representation.clone()),
                usage: placement.centers.as_ref().and_then(|c| c.usage.clone()),
                behavior: placement.centers.as_ref().and_then(|c| c.behavior.clone()),
            },
            coverage: placement.coverage,
            file: placement.concept.file.clone(),
            id: placement.concept.id.clone(),
            kind: placement.concept.kind,
            name: placement.concept.name.clone(),
            package: placement.concept.package.clone(),
            packages: placement.presence.packages.clone(),
        })
        .collect();
    entries.sort_by(|a, b| crate::ordering::js_locale_compare(&a.id, &b.id));
    ConceptsIndex {
        concepts: entries,
        schema_version: DATASET_SCHEMA_VERSION,
    }
}

#[must_use]
pub fn analyze_workspace_concepts(
    workspace: &WorkspaceReport,
    graph: &WorkspaceGraphAnalysis,
) -> WorkspaceConceptIntelligence {
    analyze_workspace_concepts_with_policy(workspace, graph, &WorkspaceConceptsPolicy::default())
}

#[must_use]
pub fn analyze_workspace_concepts_with_policy(
    workspace: &WorkspaceReport,
    graph: &WorkspaceGraphAnalysis,
    policy: &WorkspaceConceptsPolicy,
) -> WorkspaceConceptIntelligence {
    let index = GraphIndex::build(graph);
    let resolver = ModulePackageResolver::new(workspace);
    let tables = LookupTables::build(workspace);

    let mut sorted_concepts: Vec<&WorkspaceConcept> = workspace.concepts.concepts.iter().collect();
    sorted_concepts.sort_by(|a, b| a.id.cmp(&b.id));

    let mut role_tables: FxHashMap<String, RoleTable> = FxHashMap::default();
    let mut placements = Vec::with_capacity(sorted_concepts.len());
    for concept in sorted_concepts {
        let (placement, table) = place_concept(concept, graph, &index, &tables, &resolver, policy);
        role_tables.insert(concept.id.clone(), table);
        placements.push(placement);
    }

    let directions = directions_of(&index, &placements);
    let boundaries = boundary_loads_of(&index, &placements);
    let seams = seam_loads_of(graph, &index, &boundaries);
    let families = families_of(&placements);
    let pairs = pairs_of(
        &index,
        &workspace.concepts.overlaps,
        &tables.couplings,
        &resolver,
    );
    let package_roles = package_roles_of(workspace, &placements, &role_tables);
    let distributions = distributions_of(&placements);

    let conversion_pairs = workspace
        .concepts
        .overlaps
        .iter()
        .filter(|o| !o.conversions.is_empty())
        .count();
    let foreign_only: Vec<&WorkspaceConceptPlacement> = placements
        .iter()
        .filter(|p| p.coverage == WorkspaceConceptCoverage::ForeignOnly)
        .collect();
    let cautions = intelligence_cautions_of(workspace, graph, &placements, &foreign_only);
    let summary = summary_of(
        &placements,
        &boundaries,
        &directions,
        &families,
        &pairs,
        conversion_pairs,
        foreign_only.len(),
    );

    WorkspaceConceptIntelligence {
        boundaries,
        cautions,
        certainty: graph.certainty,
        concepts: placements,
        directions,
        distributions,
        families,
        package_roles,
        relationships: WorkspaceConceptRelationshipIndex {
            bidirectional_conversion_pairs: pairs
                .iter()
                .filter(|p| p.bidirectional_conversion)
                .count(),
            conversion_pairs,
            cross_package_pairs: pairs.iter().filter(|p| !p.same_package).count(),
            overlap_pairs: pairs.len(),
            pairs,
        },
        seams,
        summary,
    }
}
