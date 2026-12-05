use std::collections::BTreeMap;

use crate::concepts::recentering::ScenarioImpactUncertaintyKind;
use crate::ordering::sorted_unique;
use crate::workspace::graph::WorkspaceGraphCautionKind;

use super::context::{Context, ReviewFact};
use super::types::{
    WorkspaceArchitecturalRoleKind, WorkspaceCoveragePattern, WorkspaceCoveragePatternKind,
    WorkspacePackageRoleProfile,
};

pub(super) fn coverage_patterns_of(
    context: &Context<'_>,
    packages: &[WorkspacePackageRoleProfile],
) -> Vec<WorkspaceCoveragePattern> {
    let mut out = Vec::new();
    let missing = &context.workspace.ingestion.coverage.missing_packages;
    if !missing.is_empty() {
        out.push(WorkspaceCoveragePattern {
            concepts: Vec::new(),
            count: missing.len(),
            detail: format!(
                "{} known packages have no report; every count is a lower bound within analyzed coverage.",
                missing.len()
            ),
            entities: missing.clone(),
            kind: WorkspaceCoveragePatternKind::PartialPackageCoverage,
        });
    }
    if context
        .graph
        .cautions
        .iter()
        .any(|c| c.kind == WorkspaceGraphCautionKind::ModuleGraphCrossPackageOnly)
    {
        out.push(WorkspaceCoveragePattern {
            concepts: Vec::new(),
            count: 1,
            detail: "Module edges are known across package boundaries only; intra-package structure is not in the workspace graph.".to_owned(),
            entities: Vec::new(),
            kind: WorkspaceCoveragePatternKind::CrossPackageModuleGraphGap,
        });
    }
    let conformance: Vec<&ReviewFact> = context
        .reviews
        .facts
        .iter()
        .filter(|f| {
            f.impact_uncertainties
                .contains(&ScenarioImpactUncertaintyKind::StructuralConformanceUnobserved)
        })
        .collect();
    if !conformance.is_empty() {
        out.push(WorkspaceCoveragePattern {
            concepts: conformance.iter().map(|f| f.concept_id.clone()).collect(),
            count: conformance.len(),
            detail: format!(
                "{} reviews stay unresolved because structural conformance of implementations is unobserved.",
                conformance.len()
            ),
            entities: sorted_unique(conformance.iter().map(|f| f.declared.clone())),
            kind: WorkspaceCoveragePatternKind::StructuralConformanceGap,
        });
    }

    let mut unmeasured: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
    for fact in &context.reviews.facts {
        for edge in &fact.unmeasured_edges {
            unmeasured
                .entry(edge.as_str())
                .or_default()
                .push(fact.concept_id.as_str());
        }
    }
    for (edge, concepts) in unmeasured {
        let count = concepts.len();
        out.push(WorkspaceCoveragePattern {
            concepts: sorted_unique(concepts.into_iter().map(str::to_owned)),
            count,
            detail: format!(
                "{count} reviews could not measure {edge}: the reviewing package's report carried no interaction data for it."
            ),
            entities: vec![edge.to_owned()],
            kind: WorkspaceCoveragePatternKind::UnmeasuredEdge,
        });
    }

    let integration: Vec<String> = packages
        .iter()
        .filter(|p| {
            p.roles
                .iter()
                .any(|r| r.kind == WorkspaceArchitecturalRoleKind::ConsumptionCenter)
                && p.profile_signals.iter().any(|s| s == "integration-like")
        })
        .map(|p| p.package.clone())
        .collect();
    if !integration.is_empty() {
        out.push(WorkspaceCoveragePattern {
            concepts: Vec::new(),
            count: integration.len(),
            detail: "Consumption centers with an integration-like profile; wiring behavior is not measured per concept, so integration-center is not emitted.".to_owned(),
            entities: integration,
            kind: WorkspaceCoveragePatternKind::CompositionRootGap,
        });
    }

    out
}
