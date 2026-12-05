use rustc_hash::FxHashMap;

use crate::concepts::recentering::candidates::ConceptRecenteringPolicy;
use crate::concepts::recentering::impact::{
    ImpactCertainty, ScenarioImpactAnalysis, ScenarioImpactStatus,
};

use super::dimensions::{
    behavior_dimension, boundary_dimension, compare_uncertainty_dimension, dependency_dimension,
    evolution_dimension, implementation_dimension, intent_dimension, locality_dimension,
    representation_dimension, surface_dimension,
};
use super::types::{
    ScenarioComparison, ScenarioComparisonResult, ScenarioDimensionComparison,
    ScenarioDimensionRelation,
};

fn resolve_comparison_result(
    graded: &[&ScenarioDimensionComparison],
    partial: bool,
    require_certain: bool,
) -> ScenarioComparisonResult {
    let left_better: Vec<&&ScenarioDimensionComparison> = graded
        .iter()
        .filter(|row| row.relation == ScenarioDimensionRelation::LeftBetter)
        .collect();
    let right_better: Vec<&&ScenarioDimensionComparison> = graded
        .iter()
        .filter(|row| row.relation == ScenarioDimensionRelation::RightBetter)
        .collect();
    let unknown = graded
        .iter()
        .any(|row| row.relation == ScenarioDimensionRelation::Unknown);
    let has_tradeoff = graded
        .iter()
        .any(|row| row.relation == ScenarioDimensionRelation::Tradeoff);

    if left_better.is_empty() && right_better.is_empty() {
        if has_tradeoff {
            return ScenarioComparisonResult::Tradeoff;
        }
        return if unknown {
            ScenarioComparisonResult::InsufficientEvidence
        } else {
            ScenarioComparisonResult::Equivalent
        };
    }
    if partial {
        return ScenarioComparisonResult::InsufficientEvidence;
    }
    if has_tradeoff || (!left_better.is_empty() && !right_better.is_empty()) {
        return ScenarioComparisonResult::Tradeoff;
    }
    if unknown {
        return ScenarioComparisonResult::InsufficientEvidence;
    }
    let winner = if !left_better.is_empty() {
        &left_better
    } else {
        &right_better
    };
    if require_certain
        && !winner
            .iter()
            .any(|row| row.certainty == ImpactCertainty::Certain)
    {
        return ScenarioComparisonResult::InsufficientEvidence;
    }
    if !left_better.is_empty() {
        ScenarioComparisonResult::LeftDominates
    } else {
        ScenarioComparisonResult::RightDominates
    }
}

#[must_use]
pub fn compare_scenario_impacts(
    left: &ScenarioImpactAnalysis,
    right: &ScenarioImpactAnalysis,
    policy: &ConceptRecenteringPolicy,
) -> ScenarioComparison {
    let dimensions = vec![
        dependency_dimension(left, right),
        boundary_dimension(left, right),
        locality_dimension(left, right),
        surface_dimension(left, right),
        behavior_dimension(left, right),
        representation_dimension(left, right),
        implementation_dimension(left, right),
        evolution_dimension(left, right),
        intent_dimension(left, right),
        compare_uncertainty_dimension(left, right),
    ];
    let graded: Vec<&ScenarioDimensionComparison> = dimensions
        .iter()
        .filter(|row| row.dimension.is_graded())
        .collect();
    let partial = left.status == ScenarioImpactStatus::PartiallySimulated
        || right.status == ScenarioImpactStatus::PartiallySimulated;
    let result =
        resolve_comparison_result(&graded, partial, policy.review.require_certain_evidence);

    ScenarioComparison {
        dimensions,
        left_scenario_id: left.scenario_id.clone(),
        result,
        right_scenario_id: right.scenario_id.clone(),
    }
}

pub(super) struct PairCache<'a> {
    policy: &'a ConceptRecenteringPolicy,
    cache: FxHashMap<(&'a str, &'a str), ScenarioComparison>,
}

impl<'a> PairCache<'a> {
    pub(super) fn build(
        ordered: &[&'a ScenarioImpactAnalysis],
        policy: &'a ConceptRecenteringPolicy,
    ) -> (Self, Vec<ScenarioComparison>) {
        let mut comparisons = Vec::new();
        let mut cache = FxHashMap::default();
        for (i, &left) in ordered.iter().enumerate() {
            for &right in &ordered[(i + 1)..] {
                let cmp = compare_scenario_impacts(left, right, policy);
                cache.insert(
                    (left.scenario_id.as_str(), right.scenario_id.as_str()),
                    cmp.clone(),
                );
                comparisons.push(cmp);
            }
        }
        (Self { policy, cache }, comparisons)
    }

    pub(super) fn get_versus(
        &mut self,
        left: &'a ScenarioImpactAnalysis,
        right: &'a ScenarioImpactAnalysis,
    ) -> &ScenarioComparison {
        let key = (left.scenario_id.as_str(), right.scenario_id.as_str());
        self.cache
            .entry(key)
            .or_insert_with(|| compare_scenario_impacts(left, right, self.policy))
    }
}
