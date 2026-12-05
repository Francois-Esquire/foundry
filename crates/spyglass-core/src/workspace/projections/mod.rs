mod boundary;
mod concept;
mod context;
mod graph;
mod manifest;
mod matrix;
mod overview;
mod package;
mod pattern;
mod rank;
mod types;

#[cfg(test)]
mod tests;

pub use boundary::project_workspace_boundary;
pub use concept::{project_workspace_concept, summarize_workspace_concept};
pub use context::{
    WorkspaceProjectionContext, create_projection_context, project_all_reviews,
    project_workspace_review,
};
pub use graph::{project_concept_graph, project_workspace_graph};
pub use manifest::{build_all_projections, workspace_projection_manifest};
pub use matrix::project_workspace_matrix;
pub use overview::project_workspace_overview;
pub use package::{project_workspace_package, summarize_workspace_package};
pub use pattern::{list_workspace_patterns, project_workspace_pattern};
pub use rank::{
    list_concept_directions, list_workspace_reviews, rank_workspace, resolve_workspace_entity,
    search_workspace,
};
pub use types::{
    ArchitecturalRoleProjection, BoundaryConceptsPerImportSite, BoundaryConceptsProjection,
    BoundaryDirection, BoundaryEvolutionProjection, BoundaryLayersProjection, BoundaryLoadMetric,
    BoundaryPatternsProjection, BoundaryRankMetric, BoundaryRatiosProjection,
    BoundaryStructureProjection, BoundarySummaryProjection, BoundaryUsageCounts,
    BoundaryVolumeProjection, ConceptCentersLayers, ConceptCentersProjection,
    ConceptCouplingProjection, ConceptDirectionFilter, ConceptDirectionProjection,
    ConceptDirectionRole, ConceptDistributionProjection, ConceptEdgeProjection,
    ConceptEvolutionProjection, ConceptFindingProjection, ConceptGraphEdge, ConceptGraphEdgeKind,
    ConceptGraphMetadata, ConceptGraphNode, ConceptGraphNodeKind, ConceptLocalityBehaviorTotals,
    ConceptLocalityProjection, ConceptObservedCenterProjection, ConceptOwnershipProjection,
    ConceptParticipationProjection, ConceptRankMetric, ConceptRecenteringProjection,
    ConceptRelationshipConversionEntry, ConceptRelationshipPath, ConceptRelationshipProjection,
    ConceptRelationshipsSummaryProjection, ConceptSummaryCenters, ConceptTopologyProjection,
    DependencyEdgeConcepts, DependencyEdgeStructureSummary, DependencyEdgeWeightsSummary,
    DirectionEdgeConcepts, OverviewArchitectureSection, OverviewStatementSummary,
    OverviewStrengthCounts, OverviewTopologySection, OverviewWorkspaceTotals,
    PackageConceptCountsProjection, PackageForeignConceptCounts, PackageGraphProjectionSummary,
    PackageRankMetric, PackageReviewDirectionEntry, PackageSummaryConceptTotals,
    PackageSummaryDirectionTotals, PackageSummaryRoleEntry, PackageSurfaceProjectionSummary,
    PatternListFilter, ProjectionAxisEntity, ProjectionCoverage, ProjectionDetail,
    ProjectionEntityKind, ProjectionEvidenceRef, ProjectionEvidenceSource, ProjectionInsight,
    ProjectionInsightSupport, ProjectionShare, ProjectionSummary, ReviewDominatedEntry,
    ReviewListFilter, ReviewMatrixMetric, ReviewUnresolvedEntry, StaticDependencyDirection,
    WORKSPACE_PROJECTION_SCHEMA_VERSION, WorkspaceBoundaryProjection,
    WorkspaceConceptGraphProjection, WorkspaceConceptProjection, WorkspaceConceptSummaryProjection,
    WorkspaceDependencyEdgeProjection, WorkspaceDirectionEdgeProjection,
    WorkspaceDirectionListProjection, WorkspaceEntityResolution, WorkspaceGraphFilter,
    WorkspaceGraphGroupKind, WorkspaceGraphNodeMetricsSummary, WorkspaceGraphPreset,
    WorkspaceGraphProjection, WorkspaceGraphProjectionEdge, WorkspaceGraphProjectionGroup,
    WorkspaceGraphProjectionMetadata, WorkspaceGraphProjectionNode, WorkspaceLimitationProjection,
    WorkspaceMatrixCell, WorkspaceMatrixKind, WorkspaceMatrixMetric, WorkspaceMatrixProjection,
    WorkspaceOverviewProjection, WorkspacePackageProjection, WorkspacePackageReviewProjection,
    WorkspacePackageSummaryProjection, WorkspacePatternFamily, WorkspacePatternIndexEntry,
    WorkspacePatternProjection, WorkspaceProjectionIndex, WorkspaceProjectionManifest,
    WorkspaceProjectionScope, WorkspaceProjections, WorkspaceQueryEntity, WorkspaceQueryKind,
    WorkspaceRankEntry, WorkspaceRankProjection, WorkspaceRankQuery,
    WorkspaceReviewContextProjection, WorkspaceReviewEdgeProjection, WorkspaceReviewListProjection,
    WorkspaceReviewProjection, WorkspaceReviewTotals, WorkspaceScenarioImpactProjection,
    WorkspaceScenarioProjection, WorkspaceSearchMode, WorkspaceSearchProjection,
};
