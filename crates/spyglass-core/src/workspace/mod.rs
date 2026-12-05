pub mod concepts;
pub mod graph;
pub mod ingest;
pub mod intelligence;
pub mod patterns;
pub mod projections;

#[must_use]
pub(crate) fn pair_id(a: &str, b: &str) -> String {
    if a <= b {
        format!("{a}|{b}")
    } else {
        format!("{b}|{a}")
    }
}

#[must_use]
pub(crate) fn edge_id(from: &str, to: &str) -> String {
    format!("{from}→{to}")
}

pub use concepts::{
    ConceptsIndex, ConceptsIndexCenters, ConceptsIndexEntry, DATASET_SCHEMA_VERSION,
    WorkspaceConceptIntelligence, WorkspaceConceptPlacement, WorkspaceConceptPropagation,
    WorkspaceConceptShape, WorkspaceConceptsPolicy, analyze_workspace_concepts,
    analyze_workspace_concepts_with_policy, build_concepts_index,
};
pub use graph::{
    PackageGraphRole, WORKSPACE_INTELLIGENCE_POLICY_VERSION, WorkspaceCorridor,
    WorkspaceGraphAnalysis, WorkspaceGraphCertainty, WorkspaceGraphSeam, WorkspacePackageGraphRole,
    analyze_workspace_graph_from_report, analyze_workspace_graph_from_report_with_policy,
};
pub use ingest::{
    SUPPORTED_PACKAGE_SCHEMAS, WORKSPACE_SCHEMA_VERSION, WorkspaceConflict, WorkspaceCoverage,
    WorkspaceDiagnostic, WorkspaceDiagnosticKind, WorkspaceEntityKind, WorkspaceIngestOptions,
    WorkspaceReport, ingest_workspace_reports, ingest_workspace_reports_with_options,
    report_fingerprint,
};
pub use intelligence::{
    WorkspaceIntelligence, analyze_workspace, analyze_workspace_intelligence,
    analyze_workspace_intelligence_with_policies,
};
pub use patterns::{
    WorkspaceArchitecturalPatterns, WorkspaceArchitecturalRoleKind, WorkspaceArchitectureStatement,
    WorkspaceArchitectureStatementKind, WorkspacePatternsPolicy, analyze_workspace_patterns,
    analyze_workspace_patterns_with_policy, review_gravity_center,
};
pub use projections::{
    BoundaryLoadMetric, ConceptDirectionFilter, ConceptDirectionProjection, ConceptDirectionRole,
    PatternListFilter, ProjectionDetail, ProjectionEntityKind, ReviewListFilter,
    ReviewMatrixMetric, WORKSPACE_PROJECTION_SCHEMA_VERSION, WorkspaceBoundaryProjection,
    WorkspaceConceptGraphProjection, WorkspaceConceptProjection, WorkspaceDirectionListProjection,
    WorkspaceEntityResolution, WorkspaceGraphFilter, WorkspaceGraphPreset,
    WorkspaceGraphProjection, WorkspaceMatrixMetric, WorkspaceMatrixProjection,
    WorkspaceOverviewProjection, WorkspacePackageProjection, WorkspacePatternIndexEntry,
    WorkspacePatternProjection, WorkspaceProjectionContext, WorkspaceProjectionManifest,
    WorkspaceProjections, WorkspaceRankProjection, WorkspaceRankQuery,
    WorkspaceReviewListProjection, WorkspaceReviewProjection, WorkspaceSearchMode,
    WorkspaceSearchProjection, build_all_projections, create_projection_context,
    list_concept_directions, list_workspace_patterns, list_workspace_reviews, project_all_reviews,
    project_concept_graph, project_workspace_boundary, project_workspace_concept,
    project_workspace_graph, project_workspace_matrix, project_workspace_overview,
    project_workspace_package, project_workspace_pattern, project_workspace_review, rank_workspace,
    resolve_workspace_entity, search_workspace, summarize_workspace_concept,
    summarize_workspace_package, workspace_projection_manifest,
};
