mod boundaries;
mod concepts;
mod context;
mod coverage;
mod evolution;
mod packages;
mod pairs;
mod reviews;
mod statements;
mod types;

#[cfg(test)]
mod tests;

use crate::workspace::concepts::WorkspaceConceptIntelligence;
use crate::workspace::graph::WorkspaceGraphAnalysis;
use crate::workspace::ingest::WorkspaceReport;

use boundaries::boundaries_of;
use concepts::{ConceptCandidates, concept_patterns_of};
use context::build_context;
use coverage::coverage_patterns_of;
use evolution::evolutionary_patterns_of;
use packages::{collect_package_facts, packages_of};
use pairs::pairs_of;
use reviews::review_patterns_of;
use statements::{cautions_of, statements_of, summary_of, thresholds_of};

pub use reviews::review_gravity_center;
pub use types::{
    WorkspaceArchitecturalPatterns, WorkspaceArchitecturalRole, WorkspaceArchitecturalRoleKind,
    WorkspaceArchitectureStatement, WorkspaceArchitectureStatementKind, WorkspaceBoundaryPattern,
    WorkspaceBoundaryPatternEvolution, WorkspaceBoundaryPatternGraph, WorkspaceBoundaryPatternKind,
    WorkspaceConceptPattern, WorkspaceConceptPatternKind, WorkspaceCoveragePattern,
    WorkspaceCoveragePatternKind, WorkspaceDirectionPattern, WorkspaceEvolutionaryPattern,
    WorkspaceEvolutionaryPatternKind, WorkspacePackagePairPattern, WorkspacePackageRoleCounts,
    WorkspacePackageRoleGraph, WorkspacePackageRoleProfile, WorkspacePairConceptRoles,
    WorkspacePairEvolution, WorkspacePairGraphInfo, WorkspacePatternCaution,
    WorkspacePatternCautionKind, WorkspacePatternCoverage, WorkspacePatternEvidence,
    WorkspacePatternEvidenceSource, WorkspacePatternEvidenceStrength, WorkspacePatternSummary,
    WorkspacePatternSupport, WorkspacePatternThreshold, WorkspacePatternsPolicy,
    WorkspaceReviewContext, WorkspaceReviewPattern, WorkspaceReviewPatternScope,
    WorkspaceThresholdCounts,
};

#[must_use]
pub fn analyze_workspace_patterns(
    workspace: &WorkspaceReport,
    graph: &WorkspaceGraphAnalysis,
    concepts: &WorkspaceConceptIntelligence,
) -> WorkspaceArchitecturalPatterns {
    analyze_workspace_patterns_with_policy(
        workspace,
        graph,
        concepts,
        &WorkspacePatternsPolicy::default(),
    )
}

#[must_use]
pub fn analyze_workspace_patterns_with_policy(
    workspace: &WorkspaceReport,
    graph: &WorkspaceGraphAnalysis,
    concepts: &WorkspaceConceptIntelligence,
    policy: &WorkspacePatternsPolicy,
) -> WorkspaceArchitecturalPatterns {
    let context = build_context(workspace, graph, concepts, policy);
    let mut role_candidates = Vec::new();
    let facts = collect_package_facts(&context);
    let packages = packages_of(&context, &facts, &mut role_candidates);
    let package_pairs = pairs_of(&context);
    let boundaries = boundaries_of(&context);
    let mut concept_candidates = ConceptCandidates::default();
    let concept_patterns = concept_patterns_of(&context, &mut concept_candidates);
    let mut coupling_candidates = Vec::new();
    let evolutionary_patterns = evolutionary_patterns_of(&context, &mut coupling_candidates);
    let review_patterns = review_patterns_of(&context);
    let coverage_patterns = coverage_patterns_of(&context, &packages);

    let thresholds = thresholds_of(
        concepts,
        policy,
        &role_candidates,
        &package_pairs,
        &concept_candidates,
        &coupling_candidates,
    );
    let cautions = cautions_of(workspace, graph, policy, &package_pairs, &coverage_patterns);
    let statements = statements_of(&context, &packages, &concept_patterns);
    let summary = summary_of(
        &packages,
        &package_pairs,
        &boundaries,
        &concept_patterns,
        &evolutionary_patterns,
        &review_patterns,
        &coverage_patterns,
    );

    WorkspaceArchitecturalPatterns {
        boundaries,
        cautions,
        certainty: graph.certainty,
        concept_patterns,
        coverage_patterns,
        evolutionary_patterns,
        package_pairs,
        packages,
        review_patterns,
        statements,
        summary,
        thresholds,
    }
}
