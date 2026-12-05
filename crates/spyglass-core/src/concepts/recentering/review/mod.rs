mod comparison;
mod dimensions;
mod disposition;
mod effects;
mod types;

use indexmap::IndexMap;
use rustc_hash::FxHashMap;

use crate::concepts::recentering::candidates::ConceptRecenteringPolicy;
use crate::concepts::recentering::impact::{
    ImpactCertainty, ScenarioImpactAnalysis, ScenarioImpactFinding, ScenarioImpactReport,
};
use crate::concepts::recentering::miscentering::MiscenteringSignal;
use crate::concepts::recentering::scenarios::{
    RecenteringScenarioFinding, RecenteringScenarioKind, RecenteringScenarioReport,
};
use crate::ordering::js_locale_compare;

use comparison::PairCache;
use dimensions::intent_of;
use disposition::{DispositionContext, UnresolvedContext, collect_unresolved, resolve_disposition};
use effects::{
    character_of, completeness, dedupe_evidence, effects_of, evidence_rows, is_invalid_scenario,
    preservation_dimension, uncertainty_dimension,
};

pub use comparison::compare_scenario_impacts;
pub use types::{
    ArchitecturalReviewDimension, ArchitecturalReviewDisposition, ArchitecturalReviewEvidence,
    ArchitecturalReviewReport, ArchitecturalReviewSummary, ArchitecturalReviewUncertainty,
    ArchitecturalReviewUncertaintyKind, ArchitecturalScenarioCharacter,
    ArchitecturalScenarioEffect, ArchitecturalScenarioReview, ArchitecturalTradeoff,
    DominatedScenario, ReviewEvidenceCompleteness, ReviewedScenario, ReviewedScenarioStatus,
    ScenarioComparison, ScenarioComparisonResult, ScenarioDimensionComparison,
    ScenarioDimensionRelation, TradeoffDimensionEntry,
};

struct ScenarioClassification {
    status_map: FxHashMap<String, ReviewedScenarioStatus>,
    dominated: Vec<DominatedScenario>,
    indistinguishable: IndexMap<String, String>,
}

fn classify_scenarios<'a>(
    ordered: &[&'a ScenarioImpactAnalysis],
    baseline: &'a ScenarioImpactAnalysis,
    pairs: &mut PairCache<'a>,
) -> ScenarioClassification {
    let mut status_map: FxHashMap<String, ReviewedScenarioStatus> = FxHashMap::default();
    let mut dominated: Vec<DominatedScenario> = Vec::new();
    let mut indistinguishable: IndexMap<String, String> = IndexMap::new();

    for (index, &item) in ordered.iter().enumerate() {
        if is_invalid_scenario(item) {
            status_map.insert(item.scenario_id.clone(), ReviewedScenarioStatus::Invalid);
            continue;
        }
        let twin = ordered[..index].iter().copied().find(|&earlier| {
            !is_invalid_scenario(earlier)
                && pairs.get_versus(item, earlier).result == ScenarioComparisonResult::Equivalent
        });
        if let Some(t) = twin {
            indistinguishable.insert(item.scenario_id.clone(), t.scenario_id.clone());
        }
        let dominator = ordered.iter().copied().find(|&other| {
            other.scenario_id != item.scenario_id
                && !is_invalid_scenario(other)
                && pairs.get_versus(other, item).result == ScenarioComparisonResult::LeftDominates
        });
        if let Some(dom) = dominator {
            let cmp = pairs.get_versus(dom, item);
            let rows: Vec<&ScenarioDimensionComparison> = cmp
                .dimensions
                .iter()
                .filter(|row| {
                    row.relation == ScenarioDimensionRelation::LeftBetter
                        && row.dimension.is_graded()
                })
                .collect();
            dominated.push(DominatedScenario {
                dimensions: rows.iter().map(|r| r.dimension).collect(),
                dominated_by: dom.scenario_id.clone(),
                evidence: rows
                    .iter()
                    .map(|r| {
                        format!(
                            "{}: {} ({})",
                            r.dimension.as_str(),
                            r.evidence.join("; "),
                            r.certainty.as_str()
                        )
                    })
                    .collect(),
                scenario_id: item.scenario_id.clone(),
            });
        }
        let assigned = if item.kind == RecenteringScenarioKind::PreserveCurrent {
            ReviewedScenarioStatus::Baseline
        } else if twin.is_some() {
            ReviewedScenarioStatus::Indistinguishable
        } else if dominator.is_some() {
            ReviewedScenarioStatus::Dominated
        } else if completeness(item) == ReviewEvidenceCompleteness::Weak
            || pairs.get_versus(item, baseline).result
                == ScenarioComparisonResult::InsufficientEvidence
        {
            ReviewedScenarioStatus::InsufficientEvidence
        } else {
            ReviewedScenarioStatus::Viable
        };
        status_map.insert(item.scenario_id.clone(), assigned);
    }

    ScenarioClassification {
        status_map,
        dominated,
        indistinguishable,
    }
}

fn build_reviewed_scenarios<'a>(
    ordered: &[&'a ScenarioImpactAnalysis],
    baseline: &'a ScenarioImpactAnalysis,
    alternatives: &[&'a ScenarioImpactAnalysis],
    status_map: &FxHashMap<String, ReviewedScenarioStatus>,
    pairs: &mut PairCache<'a>,
) -> Vec<ReviewedScenario> {
    let baseline_id = baseline.scenario_id.as_str();
    ordered
        .iter()
        .copied()
        .map(|item| {
            let effects = effects_of(item);
            let uncertainties: Vec<ArchitecturalReviewEvidence> = item
                .uncertainties
                .iter()
                .map(|row| ArchitecturalReviewEvidence {
                    certainty: ImpactCertainty::Unknown,
                    detail: row.detail.clone(),
                    dimension: uncertainty_dimension(row.kind),
                    kind: row.kind.as_str().to_string(),
                    source_scenario_id: item.scenario_id.clone(),
                })
                .collect();
            let preservations: Vec<ArchitecturalReviewEvidence> = item
                .preserved
                .iter()
                .map(|row| ArchitecturalReviewEvidence {
                    certainty: ImpactCertainty::Certain,
                    detail: row.detail.clone(),
                    dimension: preservation_dimension(row.kind),
                    kind: row.kind.as_str().to_string(),
                    source_scenario_id: item.scenario_id.clone(),
                })
                .collect();
            let (strengths, costs, character) = if item.scenario_id == baseline_id {
                let valid_alts: Vec<&ScenarioImpactAnalysis> = alternatives
                    .iter()
                    .copied()
                    .filter(|alt| !is_invalid_scenario(alt))
                    .collect();
                let mut raw_strengths = Vec::new();
                let mut raw_costs = Vec::new();
                for &alt in &valid_alts {
                    let cmp = pairs.get_versus(baseline, alt);
                    raw_strengths.extend(evidence_rows(
                        cmp,
                        ScenarioDimensionRelation::LeftBetter,
                        "gain",
                        &alt.scenario_id,
                    ));
                    raw_costs.extend(evidence_rows(
                        cmp,
                        ScenarioDimensionRelation::RightBetter,
                        "cost",
                        &alt.scenario_id,
                    ));
                    raw_costs.extend(evidence_rows(
                        cmp,
                        ScenarioDimensionRelation::Tradeoff,
                        "change",
                        &alt.scenario_id,
                    ));
                }
                (
                    dedupe_evidence(raw_strengths),
                    dedupe_evidence(raw_costs),
                    character_of(item, &effects, None),
                )
            } else {
                let cmp = pairs.get_versus(item, baseline);
                let s = evidence_rows(
                    cmp,
                    ScenarioDimensionRelation::LeftBetter,
                    "gain",
                    &item.scenario_id,
                );
                let mut c = evidence_rows(
                    cmp,
                    ScenarioDimensionRelation::RightBetter,
                    "cost",
                    &item.scenario_id,
                );
                c.extend(evidence_rows(
                    cmp,
                    ScenarioDimensionRelation::Tradeoff,
                    "change",
                    &item.scenario_id,
                ));
                (s, c, character_of(item, &effects, Some(cmp)))
            };
            ReviewedScenario {
                character,
                constraints: item.constraints.clone(),
                costs,
                effects,
                evidence_completeness: completeness(item),
                intent_compatibility: intent_of(item),
                kind: item.kind,
                preservations,
                scenario_id: item.scenario_id.clone(),
                status: status_map
                    .get(&item.scenario_id)
                    .copied()
                    .unwrap_or(ReviewedScenarioStatus::Viable),
                strengths,
                uncertainties,
            }
        })
        .collect()
}

fn build_tradeoffs<'a>(
    alternatives: &[&'a ScenarioImpactAnalysis],
    baseline: &'a ScenarioImpactAnalysis,
    pairs: &mut PairCache<'a>,
) -> Vec<ArchitecturalTradeoff> {
    alternatives
        .iter()
        .copied()
        .map(|item| {
            let cmp = pairs.get_versus(item, baseline);
            let pick = |relation: ScenarioDimensionRelation| -> Vec<TradeoffDimensionEntry> {
                cmp.dimensions
                    .iter()
                    .filter(|row| row.relation == relation && row.dimension.is_graded())
                    .map(|row| TradeoffDimensionEntry {
                        dimension: row.dimension,
                        evidence: format!(
                            "{} ({})",
                            row.evidence.join("; "),
                            row.certainty.as_str()
                        ),
                    })
                    .collect()
            };
            let mut costs = pick(ScenarioDimensionRelation::RightBetter);
            costs.extend(pick(ScenarioDimensionRelation::Tradeoff));
            ArchitecturalTradeoff {
                costs,
                gains: pick(ScenarioDimensionRelation::LeftBetter),
                scenario_id: item.scenario_id.clone(),
            }
        })
        .collect()
}

#[must_use]
pub fn review_scenario_set(
    finding: &ScenarioImpactFinding,
    scenarios: Option<&RecenteringScenarioFinding>,
    policy: &ConceptRecenteringPolicy,
) -> Option<ArchitecturalScenarioReview> {
    let mut ordered: Vec<&ScenarioImpactAnalysis> = finding.scenarios.iter().collect();
    ordered.sort_by(|a, b| {
        a.kind
            .cmp(&b.kind)
            .then_with(|| js_locale_compare(&a.scenario_id, &b.scenario_id))
    });
    let by_id: FxHashMap<&str, &ScenarioImpactAnalysis> = ordered
        .iter()
        .copied()
        .map(|item| (item.scenario_id.as_str(), item))
        .collect();

    let baseline = ordered
        .iter()
        .copied()
        .find(|item| item.kind == RecenteringScenarioKind::PreserveCurrent)?;
    let baseline_id = baseline.scenario_id.as_str();

    let (mut pairs, comparisons) = PairCache::build(&ordered, policy);
    let classification = classify_scenarios(&ordered, baseline, &mut pairs);

    let baseline_dominated = classification
        .dominated
        .iter()
        .any(|row| row.scenario_id == baseline_id);
    let alternatives: Vec<&ScenarioImpactAnalysis> = ordered
        .iter()
        .copied()
        .filter(|item| item.scenario_id != baseline_id)
        .collect();

    let reviewed = build_reviewed_scenarios(
        &ordered,
        baseline,
        &alternatives,
        &classification.status_map,
        &mut pairs,
    );
    let tradeoffs = build_tradeoffs(&alternatives, baseline, &mut pairs);

    let mut viable: Vec<String> = Vec::new();
    if !baseline_dominated && completeness(baseline) != ReviewEvidenceCompleteness::Weak {
        viable.push(baseline.scenario_id.clone());
    }
    for row in &reviewed {
        if row.status == ReviewedScenarioStatus::Viable {
            viable.push(row.scenario_id.clone());
        }
    }
    let invalid_ids: Vec<String> = reviewed
        .iter()
        .filter(|row| row.status == ReviewedScenarioStatus::Invalid)
        .map(|row| row.scenario_id.clone())
        .collect();

    let unresolved = collect_unresolved(
        &UnresolvedContext {
            ordered: &ordered,
            by_id: &by_id,
            baseline,
            alternatives: &alternatives,
            comparisons: &comparisons,
            classification: &classification,
        },
        &mut pairs,
    );

    let (disposition, rationale) = resolve_disposition(
        &DispositionContext {
            ordered: &ordered,
            by_id: &by_id,
            baseline,
            baseline_dominated,
            alternatives: &alternatives,
            reviewed: &reviewed,
            tradeoffs: &tradeoffs,
            invalid_ids: &invalid_ids,
            classification: &classification,
        },
        &mut pairs,
    );

    let counts =
        |value: ReviewedScenarioStatus| reviewed.iter().filter(|row| row.status == value).count();
    let scenario_signal = scenarios.map_or(MiscenteringSignal::ExternalGravity, |s| s.signal);
    let signal_label = scenario_signal.as_str().replace('-', " ");
    let summary = format!(
        "{}: {signal_label} finding; {} scenarios; {} viable \u{00b7} {} dominated \u{00b7} {} invalid \u{00b7} {} indistinguishable \u{00b7} {} insufficient; {}",
        finding.subject.name,
        ordered.len(),
        viable.len(),
        counts(ReviewedScenarioStatus::Dominated) + usize::from(baseline_dominated),
        counts(ReviewedScenarioStatus::Invalid),
        counts(ReviewedScenarioStatus::Indistinguishable),
        counts(ReviewedScenarioStatus::InsufficientEvidence),
        disposition.as_str()
    );

    Some(ArchitecturalScenarioReview {
        baseline_scenario_id: baseline.scenario_id.clone(),
        comparisons,
        concept: finding.subject.clone(),
        disposition,
        dominated: classification.dominated,
        finding_id: finding.finding_id.clone(),
        invalid: invalid_ids,
        rationale,
        scenarios: reviewed,
        signal: scenario_signal,
        summary,
        tradeoffs,
        unresolved,
        viable,
    })
}

#[must_use]
pub fn analyze_architectural_reviews(
    impacts: &ScenarioImpactReport,
    scenarios: &RecenteringScenarioReport,
    policy: &ConceptRecenteringPolicy,
) -> ArchitecturalReviewReport {
    let scenario_findings: FxHashMap<&str, &RecenteringScenarioFinding> = scenarios
        .findings
        .iter()
        .map(|item| (item.finding_id.as_str(), item))
        .collect();
    let reviews: Vec<ArchitecturalScenarioReview> = impacts
        .findings
        .iter()
        .filter_map(|finding| {
            review_scenario_set(
                finding,
                scenario_findings.get(finding.finding_id.as_str()).copied(),
                policy,
            )
        })
        .collect();
    let summary = summarize_reviews(&reviews);
    ArchitecturalReviewReport {
        reviews,
        summary,
        target: impacts.target.clone(),
    }
}

fn summarize_reviews(reviews: &[ArchitecturalScenarioReview]) -> ArchitecturalReviewSummary {
    let disp_count = |value: ArchitecturalReviewDisposition| {
        reviews
            .iter()
            .filter(|row| row.disposition == value)
            .count()
    };
    let scenarios: Vec<&ReviewedScenario> = reviews
        .iter()
        .flat_map(|row| row.scenarios.iter())
        .collect();
    let status_count =
        |value: ReviewedScenarioStatus| scenarios.iter().filter(|row| row.status == value).count();
    let dominated_baselines = reviews
        .iter()
        .filter(|row| {
            row.dominated
                .iter()
                .any(|item| item.scenario_id == row.baseline_scenario_id)
        })
        .count();

    ArchitecturalReviewSummary {
        credible_alternative: disp_count(ArchitecturalReviewDisposition::CredibleAlternative),
        dominated: status_count(ReviewedScenarioStatus::Dominated) + dominated_baselines,
        dominated_baselines,
        findings_reviewed: reviews.len(),
        indistinguishable: status_count(ReviewedScenarioStatus::Indistinguishable),
        insufficient_evidence: disp_count(ArchitecturalReviewDisposition::InsufficientEvidence),
        insufficient_evidence_scenarios: status_count(ReviewedScenarioStatus::InsufficientEvidence),
        intent_blocked: disp_count(ArchitecturalReviewDisposition::IntentBlocked),
        invalid: status_count(ReviewedScenarioStatus::Invalid),
        multiple_tradeoffs: disp_count(ArchitecturalReviewDisposition::MultipleTradeoffs),
        preserve_current: disp_count(ArchitecturalReviewDisposition::PreserveCurrent),
        runtime_ms: 0.0,
        scenarios_reviewed: scenarios.len(),
        viable: reviews.iter().map(|row| row.viable.len()).sum(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::concepts::recentering::impact::{
        derive_scenario_impact_facts, simulate_scenario_impact,
    };
    use crate::concepts::recentering::miscentering::assess_miscentering;
    use crate::concepts::recentering::scenarios::{
        derive_scenario_facts, generate_recentering_scenarios,
    };

    #[test]
    fn reviews_nine_dimensions_and_identifies_credible_alternative() {
        let policy = ConceptRecenteringPolicy::default();
        let facts = super::super::candidates::tests::base_facts("@acme/core", "@acme/foreign");
        let finding = assess_miscentering(&facts, &[], &policy)
            .finding
            .expect("expected finding");
        let s_facts = derive_scenario_facts(&finding, &facts, &[]);
        let scenario_finding = generate_recentering_scenarios(&s_facts, &policy);
        let impact_facts = derive_scenario_impact_facts(&finding, &facts, &[]);

        let impact_finding = ScenarioImpactFinding {
            finding_id: scenario_finding.finding_id.clone(),
            scenarios: scenario_finding
                .scenarios
                .iter()
                .map(|s| simulate_scenario_impact(&impact_facts, s, &policy))
                .collect(),
            subject: scenario_finding.subject.clone(),
        };

        let review = review_scenario_set(&impact_finding, Some(&scenario_finding), &policy)
            .expect("expected review");

        assert_eq!(review.scenarios.len(), 3);
        assert!(
            review
                .comparisons
                .iter()
                .all(|cmp| cmp.dimensions.len() == 10)
        );
        assert_eq!(
            review.disposition,
            ArchitecturalReviewDisposition::MultipleTradeoffs
        );
        assert!(
            review
                .viable
                .iter()
                .any(|id| id != &review.baseline_scenario_id),
            "expected at least one viable alternative scenario"
        );
    }

    #[test]
    fn orders_scenarios_with_js_locale_compare_and_covers_dispositions() {
        let policy = ConceptRecenteringPolicy::default();
        let facts = super::super::candidates::tests::base_facts("@acme/core", "@acme/foreign");
        let finding = assess_miscentering(&facts, &[], &policy)
            .finding
            .expect("expected finding");
        let s_facts = derive_scenario_facts(&finding, &facts, &[]);
        let scenario_finding = generate_recentering_scenarios(&s_facts, &policy);
        let impact_facts = derive_scenario_impact_facts(&finding, &facts, &[]);
        let simulated: Vec<ScenarioImpactAnalysis> = scenario_finding
            .scenarios
            .iter()
            .map(|s| simulate_scenario_impact(&impact_facts, s, &policy))
            .collect();

        let baseline = simulated
            .iter()
            .find(|s| s.kind == RecenteringScenarioKind::PreserveCurrent)
            .expect("expected baseline")
            .clone();
        let rehome_semantic = simulated
            .iter()
            .find(|s| s.kind == RecenteringScenarioKind::RehomeSemanticCenter)
            .expect("expected rehome-semantic-center")
            .clone();
        let rehome_behavior = simulated
            .iter()
            .find(|s| s.kind == RecenteringScenarioKind::RehomeBehavior)
            .expect("expected rehome-behavior")
            .clone();

        let mut dash = rehome_behavior.clone();
        dash.kind = RecenteringScenarioKind::ConsolidateBehavior;
        dash.scenario_id = "c::consolidate-behavior::@acme/a-b".to_string();
        dash.status = crate::concepts::recentering::impact::ScenarioImpactStatus::Simulated;
        dash.impact.evolution.historical_evidence_alignment =
            crate::concepts::recentering::impact::HistoricalEvidenceAlignment::Unchanged;
        dash.uncertainties.clear();
        let mut under = dash.clone();
        under.scenario_id = "c::consolidate-behavior::@acme/a_b".to_string();

        let tied_finding = ScenarioImpactFinding {
            finding_id: scenario_finding.finding_id.clone(),
            scenarios: vec![baseline.clone(), dash, under],
            subject: scenario_finding.subject.clone(),
        };
        let tied_review = review_scenario_set(&tied_finding, Some(&scenario_finding), &policy)
            .expect("expected review");
        assert_eq!(
            tied_review.scenarios[1].scenario_id,
            "c::consolidate-behavior::@acme/a_b"
        );
        assert_eq!(
            tied_review.scenarios[2].scenario_id,
            "c::consolidate-behavior::@acme/a-b"
        );
        assert_eq!(
            tied_review.scenarios[2].status,
            ReviewedScenarioStatus::Indistinguishable
        );

        let tradeoff_finding = ScenarioImpactFinding {
            finding_id: scenario_finding.finding_id.clone(),
            scenarios: vec![baseline, rehome_semantic],
            subject: scenario_finding.subject.clone(),
        };
        let tradeoff_review =
            review_scenario_set(&tradeoff_finding, Some(&scenario_finding), &policy)
                .expect("expected tradeoff review");
        assert_eq!(
            tradeoff_review.disposition,
            ArchitecturalReviewDisposition::MultipleTradeoffs
        );

        let anchors = vec![crate::concepts::ownership::OwnershipAnchor {
            target: "@acme/core".to_string(),
            reason: Some("public contract".to_string()),
        }];
        let anchored_finding = assess_miscentering(&facts, &anchors, &policy)
            .finding
            .expect("expected anchored finding");
        let anchored_s_facts = derive_scenario_facts(&anchored_finding, &facts, &anchors);
        let anchored_scenarios = generate_recentering_scenarios(&anchored_s_facts, &policy);
        let anchored_impact_facts =
            derive_scenario_impact_facts(&anchored_finding, &facts, &anchors);
        let anchored_only_blocked: Vec<ScenarioImpactAnalysis> = anchored_scenarios
            .scenarios
            .iter()
            .filter(|s| {
                matches!(
                    s.kind,
                    RecenteringScenarioKind::PreserveCurrent
                        | RecenteringScenarioKind::RehomeSemanticCenter
                )
            })
            .map(|s| simulate_scenario_impact(&anchored_impact_facts, s, &policy))
            .collect();
        let blocked_finding = ScenarioImpactFinding {
            finding_id: anchored_scenarios.finding_id.clone(),
            scenarios: anchored_only_blocked,
            subject: anchored_scenarios.subject.clone(),
        };
        let blocked_review =
            review_scenario_set(&blocked_finding, Some(&anchored_scenarios), &policy)
                .expect("expected blocked review");
        assert_eq!(
            blocked_review.disposition,
            ArchitecturalReviewDisposition::IntentBlocked
        );
    }
}
