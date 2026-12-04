use rustc_hash::FxHashSet;

use crate::concepts::recentering::impact::{
    ImpactCertainty, IntentCompatibility, ScenarioImpactAnalysis, ScenarioImpactStatus,
    ScenarioImpactUncertaintyKind, ScenarioPreservationKind,
};
use crate::concepts::recentering::scenarios::RecenteringScenarioKind;

use super::dimensions::governing_packages;
use super::types::{
    ArchitecturalReviewDimension, ArchitecturalReviewEvidence, ArchitecturalScenarioCharacter,
    ArchitecturalScenarioEffect, ReviewEvidenceCompleteness, ScenarioComparison,
    ScenarioComparisonResult, ScenarioDimensionRelation, TradeoffDimensionEntry,
};

pub(super) fn uncertainty_dimension(
    kind: ScenarioImpactUncertaintyKind,
) -> ArchitecturalReviewDimension {
    match kind {
        ScenarioImpactUncertaintyKind::CompositionRootRemains => {
            ArchitecturalReviewDimension::Behavior
        }
        ScenarioImpactUncertaintyKind::ConsumerCompatibilityUnknown
        | ScenarioImpactUncertaintyKind::SurfaceTransitionUnspecified => {
            ArchitecturalReviewDimension::Surface
        }
        ScenarioImpactUncertaintyKind::HistoricalFutureAssumption => {
            ArchitecturalReviewDimension::Evolution
        }
        ScenarioImpactUncertaintyKind::SharedBoundaryEdge => ArchitecturalReviewDimension::Boundary,
        ScenarioImpactUncertaintyKind::StructuralConformanceUnobserved => {
            ArchitecturalReviewDimension::Implementation
        }
        ScenarioImpactUncertaintyKind::TargetModuleUnknown => {
            ArchitecturalReviewDimension::Locality
        }
    }
}

pub(super) fn preservation_dimension(
    kind: ScenarioPreservationKind,
) -> ArchitecturalReviewDimension {
    match kind {
        ScenarioPreservationKind::Anchor => ArchitecturalReviewDimension::Intent,
        ScenarioPreservationKind::ConsumerBoundary => ArchitecturalReviewDimension::Dependency,
        ScenarioPreservationKind::ImplementationSplit => {
            ArchitecturalReviewDimension::Implementation
        }
        ScenarioPreservationKind::PersistenceBoundary => {
            ArchitecturalReviewDimension::Representation
        }
        ScenarioPreservationKind::PublicContract | ScenarioPreservationKind::SemanticCenter => {
            ArchitecturalReviewDimension::Surface
        }
    }
}

pub(super) fn completeness(item: &ScenarioImpactAnalysis) -> ReviewEvidenceCompleteness {
    if item.status != ScenarioImpactStatus::Simulated {
        return ReviewEvidenceCompleteness::Weak;
    }
    if item
        .changes
        .iter()
        .all(|change| change.certainty == ImpactCertainty::Certain)
    {
        ReviewEvidenceCompleteness::Strong
    } else {
        ReviewEvidenceCompleteness::Partial
    }
}

pub(super) fn effects_of(item: &ScenarioImpactAnalysis) -> Vec<ArchitecturalScenarioEffect> {
    let impact = &item.impact;
    let mut effects = Vec::new();
    let current_governing: FxHashSet<&str> = impact
        .behavior
        .current_by_package
        .iter()
        .filter(|row| row.governing.unwrap_or(0) > 0)
        .map(|row| row.package.as_str())
        .collect();
    let predicted_governing = governing_packages(item);

    if item.kind != RecenteringScenarioKind::PreserveCurrent
        && let Some(ref pred) = predicted_governing
        && pred.iter().any(|p| p == &item.proposed.semantic_center)
        && (!current_governing.contains(item.baseline.semantic_center.as_str())
            || pred.len() < current_governing.len())
    {
        effects.push(ArchitecturalScenarioEffect::CenterAlignment);
    }
    if impact
        .locality
        .source_package_count
        .delta
        .is_some_and(|d| d < 0)
        && impact.locality.source_package_count.certainty == ImpactCertainty::Certain
    {
        effects.push(ArchitecturalScenarioEffect::LocalityContraction);
    }
    if impact.boundaries.eliminated.len() + impact.boundaries.reduced.len() > 0 {
        effects.push(ArchitecturalScenarioEffect::BoundaryReduction);
    }
    if !impact.dependency.removed.is_empty() {
        effects.push(ArchitecturalScenarioEffect::DependencyReduction);
    }
    if item.kind == RecenteringScenarioKind::SplitResponsibility
        || item.kind == RecenteringScenarioKind::FormalizeRepresentationBoundary
        || !impact
            .representation
            .representation_boundaries_added
            .is_empty()
    {
        effects.push(ArchitecturalScenarioEffect::ResponsibilityClarification);
    }
    if impact.surface.package_public_contract_relocated {
        effects.push(ArchitecturalScenarioEffect::SurfaceRelocation);
    }
    if !impact
        .representation
        .persistence_representations_preserved
        .is_empty()
        || item
            .preserved
            .iter()
            .any(|row| row.kind == ScenarioPreservationKind::PersistenceBoundary)
    {
        effects.push(ArchitecturalScenarioEffect::RepresentationPreservation);
    }
    if impact.intent.compatibility == IntentCompatibility::Incompatible {
        effects.push(ArchitecturalScenarioEffect::IntentConflict);
    }
    effects
}

pub(super) fn character_of(
    item: &ScenarioImpactAnalysis,
    effects: &[ArchitecturalScenarioEffect],
    versus_baseline: Option<&ScenarioComparison>,
) -> ArchitecturalScenarioCharacter {
    if item.kind == RecenteringScenarioKind::PreserveCurrent {
        return ArchitecturalScenarioCharacter::NoChange;
    }
    let certain_reduction = !item.impact.boundaries.eliminated.is_empty()
        || versus_baseline.is_some_and(|cmp| {
            cmp.dimensions.iter().any(|row| {
                matches!(
                    row.dimension,
                    ArchitecturalReviewDimension::Locality
                        | ArchitecturalReviewDimension::Behavior
                        | ArchitecturalReviewDimension::Dependency
                ) && row.relation == ScenarioDimensionRelation::LeftBetter
                    && row.certainty == ImpactCertainty::Certain
            })
        });
    if certain_reduction {
        return ArchitecturalScenarioCharacter::StructuralReduction;
    }
    if effects.contains(&ArchitecturalScenarioEffect::CenterAlignment)
        || effects.contains(&ArchitecturalScenarioEffect::SurfaceRelocation)
    {
        return ArchitecturalScenarioCharacter::Relocation;
    }
    if effects.contains(&ArchitecturalScenarioEffect::ResponsibilityClarification) {
        return ArchitecturalScenarioCharacter::Clarification;
    }
    if versus_baseline.is_some_and(|cmp| cmp.result == ScenarioComparisonResult::Equivalent) {
        ArchitecturalScenarioCharacter::NoChange
    } else {
        ArchitecturalScenarioCharacter::Relocation
    }
}

pub(super) fn evidence_rows(
    comparison: &ScenarioComparison,
    relation: ScenarioDimensionRelation,
    label: &str,
    source_scenario_id: &str,
) -> Vec<ArchitecturalReviewEvidence> {
    comparison
        .dimensions
        .iter()
        .filter(|row| row.relation == relation && row.dimension.is_graded())
        .map(|row| ArchitecturalReviewEvidence {
            certainty: row.certainty,
            detail: row.evidence.join("; "),
            dimension: row.dimension,
            kind: format!("{}-{label}", row.dimension.as_str()),
            source_scenario_id: source_scenario_id.to_string(),
        })
        .collect()
}

pub(super) fn dedupe_evidence(
    rows: Vec<ArchitecturalReviewEvidence>,
) -> Vec<ArchitecturalReviewEvidence> {
    let mut seen: FxHashSet<(ArchitecturalReviewDimension, String)> = FxHashSet::default();
    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        if seen.insert((row.dimension, row.detail.clone())) {
            out.push(row);
        }
    }
    out
}

pub(super) fn is_invalid_scenario(item: &ScenarioImpactAnalysis) -> bool {
    item.kind != RecenteringScenarioKind::PreserveCurrent
        && item.impact.intent.compatibility == IntentCompatibility::Incompatible
}

pub(super) fn format_dimension_list(rows: &[TradeoffDimensionEntry]) -> String {
    if rows.is_empty() {
        "none".to_string()
    } else {
        rows.iter()
            .map(|r| r.dimension.as_str())
            .collect::<Vec<_>>()
            .join(", ")
    }
}
