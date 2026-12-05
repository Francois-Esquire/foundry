use std::collections::BTreeMap;

use rustc_hash::FxHashMap;

use crate::internals::rewiring::facts::{
    ClosureSize, ConventionAlignment, InternalRewiringScenario, InternalRewiringScenarioKind,
    RewiringPreservation, ScenarioUncertaintyReason,
};
use crate::ordering::js_locale_compare;

use super::types::{
    FamilyReviewDisposition, FamilySizeCounts, InsufficientEvidenceReasonCount,
    PackageArchitectureReviewSummary, ReviewConventionSummary, ReviewDimension,
    ReviewDominanceSummary, ReviewFamiliesSummary, ReviewScenariosSummary,
    ReviewedRewiringScenario, ScenarioFamilyReview, ScenarioReviewStatus,
    SubjectArchitectureReview, TradeoffPairCount,
};

pub(super) fn summarize_review(
    families: &[ScenarioFamilyReview],
    scenarios: &[ReviewedRewiringScenario],
    subjects: &[SubjectArchitectureReview],
    dominance: ReviewDominanceSummary,
    tradeoff_pair_counts: &BTreeMap<(ReviewDimension, ReviewDimension), usize>,
    scenario_by_id: &FxHashMap<&str, &InternalRewiringScenario>,
) -> PackageArchitectureReviewSummary {
    let mut by_disposition: BTreeMap<FamilyReviewDisposition, usize> = FamilyReviewDisposition::ALL
        .iter()
        .copied()
        .map(|d| (d, 0))
        .collect();
    let mut family_sizes = FamilySizeCounts::default();
    for family in families {
        *by_disposition.entry(family.disposition).or_insert(0) += 1;
        match family.scenarios.len() {
            0 => {}
            1 => family_sizes.one += 1,
            2 => family_sizes.two += 1,
            3 => family_sizes.three += 1,
            _ => family_sizes.four_plus += 1,
        }
    }

    let mut by_status: BTreeMap<ScenarioReviewStatus, usize> = ScenarioReviewStatus::ALL
        .iter()
        .copied()
        .map(|s| (s, 0))
        .collect();
    let mut by_kind: BTreeMap<InternalRewiringScenarioKind, BTreeMap<ScenarioReviewStatus, usize>> =
        BTreeMap::new();
    let mut closure_by_status: BTreeMap<ClosureSize, BTreeMap<ScenarioReviewStatus, usize>> =
        ClosureSize::ALL
            .iter()
            .copied()
            .map(|c| (c, BTreeMap::new()))
            .collect();
    let mut uncertainty_reasons: BTreeMap<ScenarioUncertaintyReason, usize> = BTreeMap::new();
    let mut unresolved_dimensions: BTreeMap<ReviewDimension, usize> = BTreeMap::new();
    let mut conventions = ReviewConventionSummary::default();
    let mut responsibility_dependent = 0usize;
    let mut roots_preserved = 0usize;
    let mut low: Vec<&ReviewedRewiringScenario> = Vec::new();
    let mut high: Vec<&ReviewedRewiringScenario> = Vec::new();

    for reviewed in scenarios {
        *by_status.entry(reviewed.status).or_insert(0) += 1;
        *by_kind
            .entry(reviewed.kind)
            .or_default()
            .entry(reviewed.status)
            .or_insert(0) += 1;
        if let Some(c) = reviewed.closure {
            *closure_by_status
                .entry(c)
                .or_default()
                .entry(reviewed.status)
                .or_insert(0) += 1;
        }
        if reviewed.kind == InternalRewiringScenarioKind::PreserveCompositionRoot {
            roots_preserved += 1;
        }
        if matches!(
            reviewed.status,
            ScenarioReviewStatus::Baseline | ScenarioReviewStatus::Preservation
        ) {
            continue;
        }
        for &reason in &reviewed.uncertainty.reasons {
            *uncertainty_reasons.entry(reason).or_insert(0) += 1;
        }
        for &dim in &reviewed.uncertainty.unresolved_dimensions {
            *unresolved_dimensions.entry(dim).or_insert(0) += 1;
        }
        let alignment = scenario_by_id
            .get(reviewed.scenario_id.as_str())
            .map(|s| s.effects.conventions.alignment);
        if alignment == Some(ConventionAlignment::MatchesConvention) {
            match reviewed.status {
                ScenarioReviewStatus::Credible => conventions.supported_credible += 1,
                ScenarioReviewStatus::Dominated => conventions.supported_dominated += 1,
                ScenarioReviewStatus::Uncertain => conventions.supported_uncertain += 1,
                _ => {}
            }
        }
        if alignment == Some(ConventionAlignment::CompetingConvention)
            && reviewed.status == ScenarioReviewStatus::Credible
        {
            conventions.competing_tradeoffs += 1;
        }
        if reviewed
            .measured_advantages
            .contains(&ReviewDimension::Locality)
            || reviewed
                .measured_advantages
                .contains(&ReviewDimension::ResponsibilityBoundaries)
        {
            responsibility_dependent += 1;
        }
        if reviewed.status == ScenarioReviewStatus::Credible
            && reviewed.uncertainty.conditional_dimensions.is_empty()
            && matches!(
                reviewed.closure,
                None | Some(ClosureSize::Independent | ClosureSize::Small)
            )
        {
            low.push(reviewed);
        }
        if reviewed.status == ScenarioReviewStatus::Uncertain
            && reviewed.uncertainty.unresolved_dimensions.len()
                + reviewed.uncertainty.conditional_dimensions.len()
                >= 2
        {
            high.push(reviewed);
        }
    }

    let mut insufficient: FxHashMap<&str, usize> = FxHashMap::default();
    let mut preservation_reasons: BTreeMap<RewiringPreservation, usize> = BTreeMap::new();
    for family in families {
        if family.disposition == FamilyReviewDisposition::InsufficientEvidence {
            for reason in &family.missing_evidence {
                *insufficient.entry(reason.as_str()).or_insert(0) += 1;
            }
        }
        if family.disposition == FamilyReviewDisposition::PreservationRequired {
            for &pres in &family.preservation_requirements {
                *preservation_reasons.entry(pres).or_insert(0) += 1;
            }
        }
    }

    let uncertainty_weight = |r: &ReviewedRewiringScenario| -> usize {
        r.uncertainty.unresolved_dimensions.len() * 2 + r.uncertainty.conditional_dimensions.len()
    };
    high.sort_by(|a, b| {
        uncertainty_weight(b)
            .cmp(&uncertainty_weight(a))
            .then_with(|| js_locale_compare(&a.scenario_id, &b.scenario_id))
    });
    low.sort_by(|a, b| js_locale_compare(&a.scenario_id, &b.scenario_id));

    let mut insufficient_reasons: Vec<InsufficientEvidenceReasonCount> = insufficient
        .into_iter()
        .map(|(reason, count)| InsufficientEvidenceReasonCount {
            count,
            reason: reason.to_owned(),
        })
        .collect();
    insufficient_reasons.sort_by(|a, b| {
        b.count
            .cmp(&a.count)
            .then_with(|| js_locale_compare(&a.reason, &b.reason))
    });

    let mut keyed_tradeoff_pairs: Vec<(String, TradeoffPairCount)> = tradeoff_pair_counts
        .iter()
        .map(|(&(x, y), &count)| {
            (
                format!("{}↔{}", x.as_str(), y.as_str()),
                TradeoffPairCount {
                    count,
                    dimensions: [x, y],
                },
            )
        })
        .collect();
    keyed_tradeoff_pairs.sort_by(|a, b| {
        b.1.count
            .cmp(&a.1.count)
            .then_with(|| js_locale_compare(&a.0, &b.0))
    });
    let tradeoff_pairs: Vec<TradeoffPairCount> = keyed_tradeoff_pairs
        .into_iter()
        .map(|(_, pair)| pair)
        .collect();

    PackageArchitectureReviewSummary {
        by_kind,
        closure_by_status,
        complex_subjects: subjects
            .iter()
            .filter(|s| s.complex)
            .map(|s| s.subject.key.clone())
            .collect(),
        composition_roots_preserved: roots_preserved,
        conventions,
        dominance,
        families: ReviewFamiliesSummary {
            by_disposition,
            total: families.len(),
        },
        family_sizes,
        high_uncertainty_alternatives: high.into_iter().map(|r| r.scenario_id.clone()).collect(),
        insufficient_evidence_reasons: insufficient_reasons,
        low_uncertainty_alternatives: low.into_iter().map(|r| r.scenario_id.clone()).collect(),
        preservation_reasons,
        responsibility_dependent_alternatives: responsibility_dependent,
        scenarios: ReviewScenariosSummary {
            by_status,
            total: scenarios.len(),
        },
        tradeoff_pairs,
        uncertainty_reasons,
        unresolved_dimensions,
    }
}
