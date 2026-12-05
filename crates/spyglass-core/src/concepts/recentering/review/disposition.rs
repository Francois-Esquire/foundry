use rustc_hash::FxHashMap;

use crate::concepts::recentering::edge_label;
use crate::concepts::recentering::impact::{
    ScenarioImpactAnalysis, ScenarioImpactStatus, ScenarioImpactUncertaintyKind,
};

use super::ScenarioClassification;
use super::comparison::PairCache;
use super::effects::{completeness, format_dimension_list};
use super::types::{
    ArchitecturalReviewDisposition, ArchitecturalReviewUncertainty,
    ArchitecturalReviewUncertaintyKind, ArchitecturalTradeoff, ReviewEvidenceCompleteness,
    ReviewedScenario, ReviewedScenarioStatus, ScenarioComparison, ScenarioComparisonResult,
    ScenarioDimensionComparison, ScenarioDimensionRelation,
};

fn scenario_kind_label(by_id: &FxHashMap<&str, &ScenarioImpactAnalysis>, id: &str) -> String {
    by_id
        .get(id)
        .map_or_else(|| id.to_string(), |item| item.kind.as_str().to_string())
}

pub(super) struct UnresolvedContext<'a> {
    pub(super) ordered: &'a [&'a ScenarioImpactAnalysis],
    pub(super) by_id: &'a FxHashMap<&'a str, &'a ScenarioImpactAnalysis>,
    pub(super) baseline: &'a ScenarioImpactAnalysis,
    pub(super) alternatives: &'a [&'a ScenarioImpactAnalysis],
    pub(super) comparisons: &'a [ScenarioComparison],
    pub(super) classification: &'a ScenarioClassification,
}

pub(super) fn collect_unresolved<'a>(
    ctx: &UnresolvedContext<'a>,
    pairs: &mut PairCache<'a>,
) -> Vec<ArchitecturalReviewUncertainty> {
    let mut unresolved: Vec<ArchitecturalReviewUncertainty> = Vec::new();
    let partial_ids: Vec<String> = ctx
        .ordered
        .iter()
        .filter(|item| item.status == ScenarioImpactStatus::PartiallySimulated)
        .map(|item| item.scenario_id.clone())
        .collect();
    if !partial_ids.is_empty() {
        let mut causes: Vec<String> = Vec::new();
        for &item in ctx.ordered {
            if item.status != ScenarioImpactStatus::PartiallySimulated {
                continue;
            }
            for row in &item.uncertainties {
                if row.kind == ScenarioImpactUncertaintyKind::StructuralConformanceUnobserved {
                    causes.push(row.detail.clone());
                }
            }
            for edge in &item.impact.dependency.uncertain {
                if !edge.measured {
                    causes.push(format!(
                        "unmeasured edge {}",
                        edge_label(&edge.from, &edge.to)
                    ));
                }
            }
        }
        causes.sort();
        causes.dedup();
        unresolved.push(ArchitecturalReviewUncertainty {
            detail: if causes.is_empty() {
                "a dimension is unmeasured".to_string()
            } else {
                causes.join("; ")
            },
            kind: ArchitecturalReviewUncertaintyKind::PartialSimulation,
            scenario_ids: partial_ids,
        });
    }

    for &item in ctx.alternatives {
        if ctx.classification.status_map.get(&item.scenario_id)
            != Some(&ReviewedScenarioStatus::InsufficientEvidence)
            || item.status == ScenarioImpactStatus::PartiallySimulated
        {
            continue;
        }
        let cmp = pairs.get_versus(item, ctx.baseline);
        let conditional: Vec<&ScenarioDimensionComparison> = cmp
            .dimensions
            .iter()
            .filter(|row| {
                row.relation == ScenarioDimensionRelation::LeftBetter && row.dimension.is_graded()
            })
            .collect();
        if !conditional.is_empty() {
            unresolved.push(ArchitecturalReviewUncertainty {
                detail: format!(
                    "differs from the baseline only through {}",
                    conditional
                        .iter()
                        .map(|r| format!("{} ({})", r.dimension.as_str(), r.certainty.as_str()))
                        .collect::<Vec<_>>()
                        .join(", ")
                ),
                kind: ArchitecturalReviewUncertaintyKind::ConditionalEvidenceOnly,
                scenario_ids: vec![item.scenario_id.clone()],
            });
        }
    }

    for comparison in ctx.comparisons {
        let unknown_dims: Vec<&ScenarioDimensionComparison> = comparison
            .dimensions
            .iter()
            .filter(|row| {
                row.relation == ScenarioDimensionRelation::Unknown && row.dimension.is_graded()
            })
            .collect();
        if unknown_dims.is_empty() {
            continue;
        }
        unresolved.push(ArchitecturalReviewUncertainty {
            detail: unknown_dims
                .iter()
                .map(|r| format!("{}: {}", r.dimension.as_str(), r.evidence.join("; ")))
                .collect::<Vec<_>>()
                .join("; "),
            kind: ArchitecturalReviewUncertaintyKind::UnknownDimension,
            scenario_ids: vec![
                comparison.left_scenario_id.clone(),
                comparison.right_scenario_id.clone(),
            ],
        });
    }

    for (id, twin) in &ctx.classification.indistinguishable {
        let later = ctx.by_id.get(id.as_str()).copied();
        let earlier = ctx.by_id.get(twin.as_str()).copied();
        let same_arrangement = later
            .zip(earlier)
            .is_some_and(|(l, e)| l.proposed == e.proposed);
        unresolved.push(ArchitecturalReviewUncertainty {
            detail: if same_arrangement {
                format!(
                    "{} has the same consequences as {}; not a distinct alternative",
                    scenario_kind_label(ctx.by_id, id),
                    scenario_kind_label(ctx.by_id, twin)
                )
            } else {
                format!(
                    "{} has the same graded consequences as {}; the arrangements differ only in which package holds the responsibility",
                    scenario_kind_label(ctx.by_id, id),
                    scenario_kind_label(ctx.by_id, twin)
                )
            },
            kind: ArchitecturalReviewUncertaintyKind::IndistinguishableScenarios,
            scenario_ids: vec![twin.clone(), id.clone()],
        });
    }

    unresolved
}

pub(super) struct DispositionContext<'a> {
    pub(super) ordered: &'a [&'a ScenarioImpactAnalysis],
    pub(super) by_id: &'a FxHashMap<&'a str, &'a ScenarioImpactAnalysis>,
    pub(super) baseline: &'a ScenarioImpactAnalysis,
    pub(super) baseline_dominated: bool,
    pub(super) alternatives: &'a [&'a ScenarioImpactAnalysis],
    pub(super) reviewed: &'a [ReviewedScenario],
    pub(super) tradeoffs: &'a [ArchitecturalTradeoff],
    pub(super) invalid_ids: &'a [String],
    pub(super) classification: &'a ScenarioClassification,
}

pub(super) fn resolve_disposition<'a>(
    ctx: &DispositionContext<'a>,
    pairs: &mut PairCache<'a>,
) -> (ArchitecturalReviewDisposition, Vec<String>) {
    let baseline_id = ctx.baseline.scenario_id.as_str();
    let baseline_dominated = ctx.baseline_dominated;
    let dominators_of_baseline: Vec<String> = ctx
        .classification
        .dominated
        .iter()
        .filter(|row| row.scenario_id == baseline_id)
        .map(|row| row.dominated_by.clone())
        .collect();
    let viable_dominators: Vec<&ScenarioImpactAnalysis> = ctx
        .alternatives
        .iter()
        .copied()
        .filter(|&item| {
            ctx.classification.status_map.get(&item.scenario_id)
                == Some(&ReviewedScenarioStatus::Viable)
                && pairs.get_versus(item, ctx.baseline).result
                    == ScenarioComparisonResult::LeftDominates
        })
        .collect();
    let viable_alternatives: Vec<&ScenarioImpactAnalysis> = ctx
        .alternatives
        .iter()
        .copied()
        .filter(|&item| {
            ctx.classification.status_map.get(&item.scenario_id)
                == Some(&ReviewedScenarioStatus::Viable)
        })
        .collect();

    let mut dominators_trade_off = false;
    for (i, &left) in viable_dominators.iter().enumerate() {
        for &right in &viable_dominators[(i + 1)..] {
            if pairs.get_versus(left, right).result == ScenarioComparisonResult::Tradeoff {
                dominators_trade_off = true;
                break;
            }
        }
        if dominators_trade_off {
            break;
        }
    }

    let mut rationale: Vec<String> = Vec::new();
    let disposition = if ctx.alternatives.is_empty() {
        rationale.push("no alternative scenario was generated".to_string());
        ArchitecturalReviewDisposition::PreserveCurrent
    } else if let Some(&first_dom) = viable_dominators.first()
        && !dominators_trade_off
    {
        let row = ctx.classification.dominated.iter().find(|item| {
            item.scenario_id == baseline_id && item.dominated_by == first_dom.scenario_id
        });
        let dims = row.map_or_else(
            || "graded dimensions".to_string(),
            |r| {
                r.dimensions
                    .iter()
                    .map(|d| d.as_str())
                    .collect::<Vec<_>>()
                    .join(", ")
            },
        );
        rationale.push(format!(
            "baseline is dominated by {} on {dims}",
            first_dom.kind.as_str()
        ));
        ArchitecturalReviewDisposition::CredibleAlternative
    } else if !viable_alternatives.is_empty() {
        for &item in &viable_alternatives {
            let row = ctx
                .tradeoffs
                .iter()
                .find(|t| t.scenario_id == item.scenario_id);
            let gains = row.map_or_else(|| "none".to_string(), |r| format_dimension_list(&r.gains));
            let costs = row.map_or_else(|| "none".to_string(), |r| format_dimension_list(&r.costs));
            rationale.push(format!(
                "{}: gains {gains}; costs {costs}",
                item.kind.as_str()
            ));
        }
        ArchitecturalReviewDisposition::MultipleTradeoffs
    } else if !ctx.invalid_ids.is_empty() {
        for &item in ctx.ordered {
            if !ctx.invalid_ids.contains(&item.scenario_id) {
                continue;
            }
            let reason = if item.impact.intent.anchors_violated.is_empty() {
                "blocked by explicit intent".to_string()
            } else {
                format!(
                    "violates {}",
                    item.impact.intent.anchors_violated.join(", ")
                )
            };
            rationale.push(format!("{} is invalid: {reason}", item.kind.as_str()));
        }
        ArchitecturalReviewDisposition::IntentBlocked
    } else if ctx
        .reviewed
        .iter()
        .any(|row| row.status == ReviewedScenarioStatus::InsufficientEvidence)
        || completeness(ctx.baseline) == ReviewEvidenceCompleteness::Weak
    {
        rationale.push(
            "every alternative is dominated, partially simulated, or differs from the baseline only conditionally".to_string(),
        );
        ArchitecturalReviewDisposition::InsufficientEvidence
    } else {
        for row in &ctx.classification.dominated {
            rationale.push(format!(
                "{} is dominated by {} on {}",
                scenario_kind_label(ctx.by_id, &row.scenario_id),
                scenario_kind_label(ctx.by_id, &row.dominated_by),
                row.dimensions
                    .iter()
                    .map(|d| d.as_str())
                    .collect::<Vec<_>>()
                    .join(", ")
            ));
        }
        for (id, twin) in &ctx.classification.indistinguishable {
            rationale.push(format!(
                "{} is indistinguishable from {}",
                scenario_kind_label(ctx.by_id, id),
                scenario_kind_label(ctx.by_id, twin)
            ));
        }
        ArchitecturalReviewDisposition::PreserveCurrent
    };

    if baseline_dominated && disposition != ArchitecturalReviewDisposition::CredibleAlternative {
        rationale.push(format!(
            "baseline is dominated by {}",
            dominators_of_baseline
                .iter()
                .map(|id| scenario_kind_label(ctx.by_id, id))
                .collect::<Vec<_>>()
                .join(", ")
        ));
    }
    if disposition != ArchitecturalReviewDisposition::IntentBlocked {
        for id in ctx.invalid_ids {
            rationale.push(format!(
                "{} is invalid under explicit intent",
                scenario_kind_label(ctx.by_id, id)
            ));
        }
    }

    (disposition, rationale)
}
