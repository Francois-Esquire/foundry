use std::collections::BTreeMap;

use rustc_hash::{FxHashMap, FxHashSet};

use crate::internals::rewiring::facts::{
    InternalRewiringReport, InternalRewiringScenario, InternalRewiringScenarioKind,
    RewiringCompositionEvidence, RewiringPreservation, ScenarioFamily, ScenarioSubject,
    ScenarioUncertaintyReason,
};
use crate::ordering::sorted_unique_locale;

use super::dimensions::{
    FollowedScenario, compare_dimension, dimensions_of, effect_of, kept_preservations,
};
use super::types::{
    ARCHITECTURAL_PRESERVATIONS, DimensionComparison, DominanceRelation, EffectCertainty,
    FamilyReviewDisposition, MeasureComparison, PRESERVATION_KINDS, ReviewDimension,
    ReviewDimensionRole, ReviewDominanceSummary, ReviewMeasure, ReviewedEffectDimension,
    ReviewedRewiringScenario, STANDING_LIMITATIONS, ScenarioFamilyReview,
    ScenarioPreservationStatus, ScenarioReviewEvidence, ScenarioReviewStatus, ScenarioTradeoff,
    ScenarioUncertaintyStatus, TradeoffEvidence,
};

struct ReviewedMember<'a> {
    effects: Vec<ReviewedEffectDimension>,
    kept: Vec<RewiringPreservation>,
    scenario: &'a InternalRewiringScenario,
}

pub(super) struct FamilyReviewState<'a> {
    pub(super) scenario_by_id: FxHashMap<&'a str, &'a InternalRewiringScenario>,
    pub(super) composition_by_module: FxHashMap<&'a str, &'a RewiringCompositionEvidence>,
    pub(super) status_by_id: FxHashMap<String, ScenarioReviewStatus>,
    pub(super) pair_counts: ReviewDominanceSummary,
    pub(super) tradeoff_pair_counts: BTreeMap<(ReviewDimension, ReviewDimension), usize>,
}

impl<'a> FamilyReviewState<'a> {
    pub(super) fn new(rewiring: &'a InternalRewiringReport) -> Self {
        let scenario_by_id = rewiring
            .scenarios
            .iter()
            .map(|s| (s.id.as_str(), s))
            .collect();
        let composition_by_module = rewiring
            .composition
            .iter()
            .map(|c| (c.module.as_str(), c))
            .collect();
        Self {
            scenario_by_id,
            composition_by_module,
            status_by_id: FxHashMap::default(),
            pair_counts: ReviewDominanceSummary::default(),
            tradeoff_pair_counts: BTreeMap::new(),
        }
    }

    fn behavior_mass_of(&self, module: &str) -> usize {
        self.composition_by_module
            .get(module)
            .map_or(0, |c| c.behavior_mass)
    }

    pub(super) fn follows_another(&self, family: &ScenarioFamily) -> bool {
        family.scenario_ids.iter().any(|id| {
            self.scenario_by_id
                .get(id.as_str())
                .is_some_and(|s| s.rationale.facts.iter().any(|f| f.starts_with("follows ")))
        })
    }
}

fn dominates(
    a: &ReviewedMember<'_>,
    b: &ReviewedMember<'_>,
    required: &[RewiringPreservation],
) -> Option<Vec<ReviewDimension>> {
    let mut improves: Vec<ReviewDimension> = Vec::new();
    for dimension in ReviewDimension::COMPARISON {
        let left = effect_of(&a.effects, dimension);
        let right = effect_of(&b.effects, dimension);
        let cmp = compare_dimension(left, right);
        match cmp {
            DimensionComparison::Incomparable => return None,
            DimensionComparison::Equal => continue,
            DimensionComparison::Better => {}
            DimensionComparison::Worse | DimensionComparison::Mixed => return None,
        }
        if left.map_or(EffectCertainty::Measured, |d| d.certainty) != EffectCertainty::Measured
            || right.map_or(EffectCertainty::Measured, |d| d.certainty) != EffectCertainty::Measured
        {
            return None;
        }
        improves.push(dimension);
    }
    if improves.is_empty() {
        return None;
    }
    if required
        .iter()
        .any(|p| b.kept.contains(p) && !a.kept.contains(p))
    {
        return None;
    }
    Some(improves)
}

fn describe_parts(r: &ReviewedRewiringScenario) -> String {
    let mut parts: Vec<String> = Vec::new();
    let mut push_dims = |prefix: &str, dims: &[ReviewDimension]| {
        if !dims.is_empty() {
            let joined = dims
                .iter()
                .map(|d| d.as_str())
                .collect::<Vec<_>>()
                .join(", ");
            parts.push(format!("{prefix} {joined}"));
        }
    };
    push_dims("better on", &r.measured_advantages);
    push_dims("worse on", &r.measured_costs);
    push_dims("trades inside", &r.measured_tradeoffs);
    push_dims("conditional on", &r.uncertainty.conditional_dimensions);
    parts.join("; ")
}

fn describe_scenario(r: &ReviewedRewiringScenario) -> String {
    format!("{}: {}", r.kind.as_str(), describe_parts(r))
}

pub(super) fn review_family(
    family: &ScenarioFamily,
    state: &mut FamilyReviewState<'_>,
) -> (ScenarioFamilyReview, Vec<ReviewedRewiringScenario>) {
    let mut members: Vec<ReviewedMember<'_>> = family
        .scenario_ids
        .iter()
        .filter_map(|id| state.scenario_by_id.get(id.as_str()).copied())
        .map(|scenario| {
            let followed = scenario
                .rationale
                .facts
                .iter()
                .find_map(|f| f.strip_prefix("follows "))
                .map(|followed_id| {
                    let followed_kind = state
                        .scenario_by_id
                        .get(followed_id)
                        .map_or(scenario.kind, |s| s.kind);
                    FollowedScenario {
                        id: followed_id.to_owned(),
                        kind: followed_kind,
                        status: state.status_by_id.get(followed_id).copied(),
                    }
                });
            let effects = dimensions_of(scenario, |m| state.behavior_mass_of(m), followed.as_ref());
            ReviewedMember {
                effects,
                kept: Vec::new(),
                scenario,
            }
        })
        .collect();

    let baseline_idx = members
        .iter()
        .position(|m| m.scenario.kind == InternalRewiringScenarioKind::PreserveCurrent)
        .or_else(|| {
            members
                .iter()
                .position(|m| PRESERVATION_KINDS.contains(&m.scenario.kind))
        });

    let mut required: Vec<RewiringPreservation> = members
        .iter()
        .filter(|m| PRESERVATION_KINDS.contains(&m.scenario.kind))
        .flat_map(|m| m.scenario.preservations.iter().copied())
        .filter(|p| ARCHITECTURAL_PRESERVATIONS.contains(p))
        .collect();
    required.sort();
    required.dedup();

    for m in &mut members {
        m.kept = kept_preservations(m.scenario, &required);
    }

    let mut dominance: Vec<DominanceRelation> = Vec::new();
    let mut dominated_by: FxHashMap<&str, Vec<String>> = FxHashMap::default();
    let mut dominates_map: FxHashMap<&str, Vec<String>> = FxHashMap::default();

    for (ai, a) in members.iter().enumerate() {
        for (bi, b) in members.iter().enumerate() {
            if ai == bi {
                continue;
            }
            if let Some(improves) = dominates(a, b, &required) {
                dominance.push(DominanceRelation {
                    dominant: a.scenario.id.clone(),
                    dominated: b.scenario.id.clone(),
                    improves,
                });
                dominated_by
                    .entry(b.scenario.id.as_str())
                    .or_default()
                    .push(a.scenario.id.clone());
                dominates_map
                    .entry(a.scenario.id.as_str())
                    .or_default()
                    .push(b.scenario.id.clone());
            }
        }
    }

    let is_baseline_idx = |idx: usize| -> bool { baseline_idx == Some(idx) };
    let is_alternative_idx = |idx: usize| -> bool {
        !is_baseline_idx(idx) && !PRESERVATION_KINDS.contains(&members[idx].scenario.kind)
    };

    for i in 0..members.len() {
        for j in (i + 1)..members.len() {
            let id_a = members[i].scenario.id.as_str();
            let id_b = members[j].scenario.id.as_str();
            let ab = dominated_by
                .get(id_b)
                .is_some_and(|list| list.iter().any(|x| x == id_a));
            let ba = dominated_by
                .get(id_a)
                .is_some_and(|list| list.iter().any(|x| x == id_b));
            if !ab && !ba {
                state.pair_counts.no_dominance += 1;
                continue;
            }
            let (dom_idx, loser_idx) = if ab { (i, j) } else { (j, i) };
            if is_baseline_idx(dom_idx) && is_alternative_idx(loser_idx) {
                state.pair_counts.baseline_over_alternative += 1;
            } else if is_alternative_idx(dom_idx) && is_baseline_idx(loser_idx) {
                state.pair_counts.alternative_over_baseline += 1;
            } else {
                state.pair_counts.alternative_over_alternative += 1;
            }
        }
    }

    let mut reviewed_members: Vec<ReviewedRewiringScenario> = Vec::with_capacity(members.len());
    for (idx, m) in members.iter().enumerate() {
        let kept = m.kept.clone();
        let missing: Vec<RewiringPreservation> = required
            .iter()
            .copied()
            .filter(|p| !kept.contains(p))
            .collect();
        let conditional: Vec<ReviewDimension> = m
            .effects
            .iter()
            .filter(|d| d.certainty == EffectCertainty::Conditional)
            .map(|d| d.dimension)
            .collect();
        let unresolved: Vec<ReviewDimension> = m
            .effects
            .iter()
            .filter(|d| d.certainty == EffectCertainty::Unresolved)
            .map(|d| d.dimension)
            .collect();

        let mut advantages: Vec<ReviewDimension> = Vec::new();
        let mut costs: Vec<ReviewDimension> = Vec::new();
        let mut mixed: Vec<ReviewDimension> = Vec::new();
        let mut conditional_difference = false;

        if let Some(b_idx) = baseline_idx.filter(|&b| idx != b) {
            let base = &members[b_idx];
            for dimension in ReviewDimension::COMPARISON {
                let left = effect_of(&m.effects, dimension);
                let right = effect_of(&base.effects, dimension);
                let cmp = compare_dimension(left, right);
                let measured = left.map_or(EffectCertainty::Measured, |d| d.certainty)
                    == EffectCertainty::Measured
                    && right.map_or(EffectCertainty::Measured, |d| d.certainty)
                        == EffectCertainty::Measured;
                if cmp == DimensionComparison::Better && measured {
                    advantages.push(dimension);
                }
                if cmp == DimensionComparison::Worse && measured {
                    costs.push(dimension);
                }
                if cmp == DimensionComparison::Mixed && measured {
                    mixed.push(dimension);
                }
                if cmp != DimensionComparison::Equal && !measured {
                    conditional_difference = true;
                }
            }
        }

        let dom_by_list = dominated_by
            .get(m.scenario.id.as_str())
            .cloned()
            .unwrap_or_default();
        let status = if is_baseline_idx(idx) {
            ScenarioReviewStatus::Baseline
        } else if PRESERVATION_KINDS.contains(&m.scenario.kind) {
            ScenarioReviewStatus::Preservation
        } else if !missing.is_empty() {
            ScenarioReviewStatus::PreservationConflict
        } else if !dom_by_list.is_empty() {
            ScenarioReviewStatus::Dominated
        } else if !unresolved.is_empty() {
            ScenarioReviewStatus::Uncertain
        } else if !advantages.is_empty() || !mixed.is_empty() {
            ScenarioReviewStatus::Credible
        } else if conditional_difference {
            ScenarioReviewStatus::Uncertain
        } else {
            ScenarioReviewStatus::Equivalent
        };

        let reasons: Vec<ScenarioUncertaintyReason> =
            m.scenario.uncertainties.iter().map(|u| u.reason).collect();
        let standing: Vec<ScenarioUncertaintyReason> = reasons
            .iter()
            .copied()
            .filter(|r| STANDING_LIMITATIONS.contains(r))
            .collect();

        reviewed_members.push(ReviewedRewiringScenario {
            closure: m.scenario.closure.as_ref().map(|c| c.size),
            dominated_by: sorted_unique_locale(dom_by_list),
            dominates: sorted_unique_locale(
                dominates_map
                    .get(m.scenario.id.as_str())
                    .cloned()
                    .unwrap_or_default(),
            ),
            effects: m.effects.clone(),
            evidence: ScenarioReviewEvidence {
                scenario: m.scenario.id.clone(),
            },
            family_id: family.subject.key.clone(),
            kind: m.scenario.kind,
            measured_advantages: advantages,
            measured_costs: costs,
            measured_tradeoffs: mixed,
            preservation: ScenarioPreservationStatus {
                kept,
                missing,
                required: required.clone(),
            },
            scenario_id: m.scenario.id.clone(),
            status,
            uncertainty: ScenarioUncertaintyStatus {
                conditional_dimensions: conditional,
                reasons,
                standing,
                unresolved_dimensions: unresolved,
            },
        });
    }

    for r in &reviewed_members {
        state.status_by_id.insert(r.scenario_id.clone(), r.status);
    }

    let nondominated: Vec<String> = reviewed_members
        .iter()
        .filter(|r| r.dominated_by.is_empty())
        .map(|r| r.scenario_id.clone())
        .collect();
    let nondominated_set: FxHashSet<&str> = nondominated.iter().map(String::as_str).collect();
    let nondominated_members: Vec<&ReviewedMember<'_>> = members
        .iter()
        .filter(|m| nondominated_set.contains(m.scenario.id.as_str()))
        .collect();

    let tradeoffs = collect_tradeoffs(&nondominated_members, &mut state.tradeoff_pair_counts);

    let (disposition, mut reasons) = classify_disposition(&members, &reviewed_members, &required);

    if let Some(b_idx) = baseline_idx {
        let base_id = members[b_idx].scenario.id.as_str();
        if let Some(base_dom) = dominated_by.get(base_id).filter(|list| !list.is_empty()) {
            let dom_names = base_dom
                .iter()
                .map(|id| {
                    state
                        .scenario_by_id
                        .get(id.as_str())
                        .map_or(id.as_str(), |s| s.kind.as_str())
                })
                .collect::<Vec<_>>()
                .join(", ");
            reasons.push(format!("baseline dominated by {dom_names}"));
        }
    }

    let dominated: Vec<String> = reviewed_members
        .iter()
        .filter(|r| !r.dominated_by.is_empty())
        .map(|r| r.scenario_id.clone())
        .collect();

    let family_review = ScenarioFamilyReview {
        baseline: baseline_idx.map(|i| members[i].scenario.id.clone()),
        baseline_kind: baseline_idx.map(|i| members[i].scenario.kind),
        disposition,
        dominance,
        dominated,
        id: family.subject.key.clone(),
        missing_evidence: Vec::new(),
        nondominated,
        preservation_requirements: required,
        reasons,
        scenarios: family.scenario_ids.clone(),
        subject: family.subject.clone(),
        tradeoffs,
    };

    (family_review, reviewed_members)
}

fn collect_tradeoffs(
    nondominated_members: &[&ReviewedMember<'_>],
    tradeoff_pair_counts: &mut BTreeMap<(ReviewDimension, ReviewDimension), usize>,
) -> Vec<ScenarioTradeoff> {
    let mut tradeoffs: Vec<ScenarioTradeoff> = Vec::new();
    for i in 0..nondominated_members.len() {
        for j in (i + 1)..nondominated_members.len() {
            let a = nondominated_members[i];
            let b = nondominated_members[j];
            let mut left_better: Vec<ReviewDimension> = Vec::new();
            let mut right_better: Vec<ReviewDimension> = Vec::new();

            for dimension in ReviewDimension::NON_BLOCKING {
                let left = effect_of(&a.effects, dimension);
                let right = effect_of(&b.effects, dimension);
                let cmp = compare_dimension(left, right);
                if cmp == DimensionComparison::Equal {
                    continue;
                }
                let left_certainty = left.map_or(EffectCertainty::Measured, |d| d.certainty);
                let right_certainty = right.map_or(EffectCertainty::Measured, |d| d.certainty);
                let certainty = left_certainty.weaker(right_certainty);
                let left_measures = left.map_or(&[][..], |d| d.measures.as_slice());
                let right_measures = right.map_or(&[][..], |d| d.measures.as_slice());
                let differing = |own: &[ReviewMeasure], other: &[ReviewMeasure]| {
                    own.iter()
                        .filter(|m| {
                            m.comparison != MeasureComparison::None
                                && m.delta
                                    != other
                                        .iter()
                                        .find(|o| o.name == m.name)
                                        .map_or(0, |o| o.delta)
                        })
                        .cloned()
                        .collect::<Vec<_>>()
                };
                tradeoffs.push(ScenarioTradeoff {
                    certainty,
                    comparison: cmp,
                    dimension,
                    evidence: TradeoffEvidence {
                        left: differing(left_measures, right_measures),
                        right: differing(right_measures, left_measures),
                    },
                    left: a.scenario.id.clone(),
                    right: b.scenario.id.clone(),
                });
                if dimension.role() != ReviewDimensionRole::Comparison
                    || certainty != EffectCertainty::Measured
                {
                    continue;
                }
                if cmp == DimensionComparison::Better {
                    left_better.push(dimension);
                } else if cmp == DimensionComparison::Worse {
                    right_better.push(dimension);
                }
            }

            for &x in &left_better {
                for &y in &right_better {
                    let pair = if x <= y { (x, y) } else { (y, x) };
                    *tradeoff_pair_counts.entry(pair).or_insert(0) += 1;
                }
            }
        }
    }
    tradeoffs
}

fn classify_disposition(
    members: &[ReviewedMember<'_>],
    reviewed_members: &[ReviewedRewiringScenario],
    required: &[RewiringPreservation],
) -> (FamilyReviewDisposition, Vec<String>) {
    let alternatives: Vec<&ReviewedRewiringScenario> = reviewed_members
        .iter()
        .filter(|r| {
            r.status != ScenarioReviewStatus::Baseline
                && r.status != ScenarioReviewStatus::Preservation
        })
        .collect();
    let credible: Vec<&ReviewedRewiringScenario> = alternatives
        .iter()
        .copied()
        .filter(|r| r.status == ScenarioReviewStatus::Credible)
        .collect();
    let uncertain: Vec<&ReviewedRewiringScenario> = alternatives
        .iter()
        .copied()
        .filter(|r| r.status == ScenarioReviewStatus::Uncertain)
        .collect();
    let has_preservation = members
        .iter()
        .any(|m| PRESERVATION_KINDS.contains(&m.scenario.kind));

    let mut reasons: Vec<String> = Vec::new();
    let disposition = if credible.len() >= 2 {
        reasons.push(format!(
            "{} alternatives nondominated with measured differences",
            credible.len()
        ));
        for r in &credible {
            reasons.push(describe_scenario(r));
        }
        reasons.push("no scenario dominates the others on all measured dimensions".to_owned());
        FamilyReviewDisposition::MultipleTradeoffs
    } else if credible.len() == 1 {
        reasons.push(format!("nondominated · {}", describe_scenario(credible[0])));
        FamilyReviewDisposition::CredibleAlternative
    } else if has_preservation {
        let req_text = if required.is_empty() {
            "nothing architectural".to_owned()
        } else {
            required
                .iter()
                .map(|p| p.as_str())
                .collect::<Vec<_>>()
                .join(", ")
        };
        reasons.push(format!(
            "preservation scenario present; requires {req_text}"
        ));
        if !uncertain.is_empty() {
            let desc = uncertain
                .iter()
                .map(|r| {
                    let dims = r
                        .uncertainty
                        .unresolved_dimensions
                        .iter()
                        .chain(r.uncertainty.conditional_dimensions.iter())
                        .map(|d| d.as_str())
                        .collect::<Vec<_>>()
                        .join(", ");
                    format!("{} ({dims})", r.kind.as_str())
                })
                .collect::<Vec<_>>()
                .join("; ");
            reasons.push(format!(
                "{} alternatives uncertain: {desc}",
                uncertain.len()
            ));
        }
        FamilyReviewDisposition::PreservationRequired
    } else if !uncertain.is_empty() {
        let desc = uncertain
            .iter()
            .map(|r| {
                let dims = r
                    .uncertainty
                    .unresolved_dimensions
                    .iter()
                    .map(|d| format!("{} unresolved", d.as_str()))
                    .chain(
                        r.uncertainty
                            .conditional_dimensions
                            .iter()
                            .map(|d| format!("{} conditional", d.as_str())),
                    )
                    .collect::<Vec<_>>()
                    .join(", ");
                format!("{} ({dims})", r.kind.as_str())
            })
            .collect::<Vec<_>>()
            .join("; ");
        reasons.push(format!(
            "{} alternatives nondominated but not comparable: {desc}",
            uncertain.len()
        ));
        for r in &uncertain {
            if !r.measured_advantages.is_empty() || !r.measured_costs.is_empty() {
                reasons.push(format!(
                    "{} measured: {}",
                    r.kind.as_str(),
                    describe_parts(r)
                ));
            }
        }
        FamilyReviewDisposition::UncertaintyBlocked
    } else {
        if alternatives.is_empty() {
            reasons.push("no alternative".to_owned());
        } else {
            let dom_cnt = alternatives
                .iter()
                .filter(|r| r.status == ScenarioReviewStatus::Dominated)
                .count();
            let eq_cnt = alternatives
                .iter()
                .filter(|r| r.status == ScenarioReviewStatus::Equivalent)
                .count();
            let conflict_cnt = alternatives
                .iter()
                .filter(|r| r.status == ScenarioReviewStatus::PreservationConflict)
                .count();
            reasons.push(format!(
                "{dom_cnt} dominated, {eq_cnt} equivalent, {conflict_cnt} in preservation conflict"
            ));
        }
        FamilyReviewDisposition::PreserveCurrent
    };

    (disposition, reasons)
}

pub(super) fn build_ineligible_families(
    rewiring: &InternalRewiringReport,
    family_keys: &FxHashSet<String>,
) -> Vec<ScenarioFamilyReview> {
    struct IneligibleEntry {
        subject: ScenarioSubject,
        missing: Vec<String>,
        reasons: Vec<String>,
    }

    let mut ineligible: FxHashMap<String, IneligibleEntry> = FxHashMap::default();
    for candidate in &rewiring.candidates {
        if candidate.eligibility.eligible || family_keys.contains(&candidate.subject.key) {
            continue;
        }
        let entry = ineligible
            .entry(candidate.subject.key.clone())
            .or_insert_with(|| IneligibleEntry {
                subject: candidate.subject.clone(),
                missing: Vec::new(),
                reasons: Vec::new(),
            });
        for m in &candidate.eligibility.missing_evidence {
            entry
                .missing
                .push(format!("{}: {m}", candidate.kind.as_str()));
        }
        entry
            .reasons
            .extend(candidate.eligibility.reasons.iter().cloned());
    }

    ineligible
        .into_iter()
        .map(|(key, entry)| ScenarioFamilyReview {
            baseline: None,
            baseline_kind: None,
            disposition: FamilyReviewDisposition::InsufficientEvidence,
            dominance: Vec::new(),
            dominated: Vec::new(),
            id: key,
            missing_evidence: sorted_unique_locale(entry.missing),
            nondominated: Vec::new(),
            preservation_requirements: Vec::new(),
            reasons: sorted_unique_locale(entry.reasons),
            scenarios: Vec::new(),
            subject: entry.subject,
            tradeoffs: Vec::new(),
        })
        .collect()
}
