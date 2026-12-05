use std::collections::BTreeMap;

use crate::internals::rewiring::facts::{
    ConventionAlignment, CycleOutcome, InternalRewiringScenario, InternalRewiringScenarioKind,
    LocalityRelation, ProposedScope, RewiringPreservation, ScenarioUncertaintyReason,
};
use crate::ordering::js_locale_compare;

use super::types::{
    ALIGNED_LOCALITIES, DimensionComparison, EffectCertainty, EffectDirection, MeasureComparison,
    PRESERVATION_KINDS, ReviewDimension, ReviewMeasure, ReviewedEffectDimension,
    ScenarioReviewStatus, UncertaintyDimensionEffect,
};

pub(super) struct FollowedScenario {
    pub(super) id: String,
    pub(super) kind: InternalRewiringScenarioKind,
    pub(super) status: Option<ScenarioReviewStatus>,
}

pub(super) fn uncertainty_effect_for(
    reason: ScenarioUncertaintyReason,
) -> Option<UncertaintyDimensionEffect> {
    match reason {
        ScenarioUncertaintyReason::ClosureBlocked => Some(UncertaintyDimensionEffect {
            certainty: EffectCertainty::Unresolved,
            dimension: ReviewDimension::MovementClosure,
        }),
        ScenarioUncertaintyReason::ClosureCrossesGroups => Some(UncertaintyDimensionEffect {
            certainty: EffectCertainty::Conditional,
            dimension: ReviewDimension::MovementClosure,
        }),
        ScenarioUncertaintyReason::CompositionRoleUnclear => Some(UncertaintyDimensionEffect {
            certainty: EffectCertainty::Unresolved,
            dimension: ReviewDimension::ResponsibilityBoundaries,
        }),
        ScenarioUncertaintyReason::MovementClosureIncomplete => Some(UncertaintyDimensionEffect {
            certainty: EffectCertainty::Conditional,
            dimension: ReviewDimension::MovementClosure,
        }),
        ScenarioUncertaintyReason::TargetModuleUnresolved => Some(UncertaintyDimensionEffect {
            certainty: EffectCertainty::Conditional,
            dimension: ReviewDimension::ModuleComposition,
        }),
        ScenarioUncertaintyReason::UnresolvedConsumers => Some(UncertaintyDimensionEffect {
            certainty: EffectCertainty::Conditional,
            dimension: ReviewDimension::ResponsibilityBoundaries,
        }),
        _ => None,
    }
}

pub(super) fn all_uncertainty_effects()
-> BTreeMap<ScenarioUncertaintyReason, UncertaintyDimensionEffect> {
    let mut map = BTreeMap::new();
    for &reason in ScenarioUncertaintyReason::ALL {
        if let Some(effect) = uncertainty_effect_for(reason) {
            map.insert(reason, effect);
        }
    }
    map
}

fn make_measure(
    name: &str,
    before: i64,
    after: i64,
    comparison: MeasureComparison,
) -> ReviewMeasure {
    ReviewMeasure {
        after,
        before,
        comparison,
        delta: after - before,
        name: name.to_owned(),
    }
}

fn direction_of(measures: &[ReviewMeasure], certainty: EffectCertainty) -> EffectDirection {
    if certainty == EffectCertainty::Unresolved {
        return EffectDirection::Unknown;
    }
    let deltas: Vec<i64> = measures
        .iter()
        .filter(|m| m.comparison != MeasureComparison::None && m.delta != 0)
        .map(|m| m.delta)
        .collect();
    if deltas.is_empty() {
        EffectDirection::Unchanged
    } else if deltas.iter().all(|&d| d < 0) {
        EffectDirection::Reduced
    } else if deltas.iter().all(|&d| d > 0) {
        EffectDirection::Increased
    } else {
        EffectDirection::Mixed
    }
}

pub(super) fn changes_nothing(scenario: &InternalRewiringScenario) -> bool {
    scenario.proposed.scope == ProposedScope::Unchanged
        || PRESERVATION_KINDS.contains(&scenario.kind)
}

pub(super) fn kept_preservations(
    scenario: &InternalRewiringScenario,
    required: &[RewiringPreservation],
) -> Vec<RewiringPreservation> {
    if changes_nothing(scenario) {
        let mut set: Vec<RewiringPreservation> = scenario
            .preservations
            .iter()
            .chain(required.iter())
            .copied()
            .collect();
        set.sort();
        set.dedup();
        set
    } else {
        scenario.preservations.clone()
    }
}

pub(super) fn dimensions_of(
    scenario: &InternalRewiringScenario,
    behavior_mass_of: impl Fn(&str) -> usize,
    follows: Option<&FollowedScenario>,
) -> Vec<ReviewedEffectDimension> {
    let unchanged = changes_nothing(scenario);
    if unchanged {
        return Vec::new();
    }

    let e = &scenario.effects;
    let symbols = e.locality.symbols as i64;
    let aligned = |rel: LocalityRelation| -> i64 {
        if ALIGNED_LOCALITIES.contains(&rel) {
            symbols
        } else {
            0
        }
    };
    let subject_module = e.dependencies.modules.first();
    let absorbed = scenario
        .proposed
        .collapse
        .as_ref()
        .map_or(0usize, |c| behavior_mass_of(&c.intermediary));

    let cycle_before = e.cycles.membership.len() as i64;
    let cycle_after = match e.cycles.outcome {
        CycleOutcome::MembershipRemoved => cycle_before - 1,
        CycleOutcome::PotentialNewCycle => cycle_before + 1,
        _ => cycle_before,
    };

    let convention_value: i64 = match e.conventions.alignment {
        ConventionAlignment::MatchesConvention => 2,
        ConventionAlignment::DiffersFromConvention => 0,
        _ => 1,
    };

    let mut dep_measures = vec![
        make_measure(
            "edges",
            (e.dependencies.edges_removed + e.dependencies.edges_retargeted) as i64,
            (e.dependencies.edges_retargeted + e.dependencies.edges_added) as i64,
            MeasureComparison::Lower,
        ),
        make_measure(
            "retargetedEdges",
            0,
            e.dependencies.edges_retargeted as i64,
            MeasureComparison::None,
        ),
    ];
    if let Some(sm) = subject_module {
        dep_measures.push(make_measure(
            "fanIn",
            sm.fan_in.before as i64,
            sm.fan_in.after as i64,
            MeasureComparison::None,
        ));
        dep_measures.push(make_measure(
            "fanOut",
            sm.fan_out.before as i64,
            sm.fan_out.after as i64,
            MeasureComparison::None,
        ));
    }

    let mut surface_measures = Vec::new();
    if let Some(di) = e.dependencies.deep_imports {
        surface_measures.push(make_measure(
            "deepImports",
            di.before as i64,
            di.after as i64,
            MeasureComparison::Lower,
        ));
    }
    if let Some(surf) = &scenario.proposed.surface {
        surface_measures.push(make_measure(
            "surfaceSymbols",
            0,
            surf.symbol_ids.len() as i64,
            MeasureComparison::Lower,
        ));
    }
    if scenario.proposed.collapse.is_some() {
        surface_measures.push(make_measure(
            "absorbedStatements",
            0,
            absorbed as i64,
            MeasureComparison::None,
        ));
    }

    let mut measures: BTreeMap<ReviewDimension, Vec<ReviewMeasure>> = BTreeMap::new();
    measures.insert(
        ReviewDimension::ConventionAlignment,
        vec![make_measure(
            "conventionMatch",
            1,
            convention_value,
            MeasureComparison::Higher,
        )],
    );
    measures.insert(
        ReviewDimension::Cycles,
        vec![make_measure(
            "cycleRisk",
            cycle_before,
            cycle_after,
            MeasureComparison::Lower,
        )],
    );
    measures.insert(ReviewDimension::DependencyTopology, dep_measures);
    measures.insert(
        ReviewDimension::Locality,
        vec![make_measure(
            "alignedSymbols",
            aligned(e.locality.before),
            aligned(e.locality.after),
            MeasureComparison::Higher,
        )],
    );
    measures.insert(
        ReviewDimension::ModuleComposition,
        vec![
            make_measure(
                "modules",
                e.module_composition.modules.before as i64,
                e.module_composition.modules.after as i64,
                MeasureComparison::Lower,
            ),
            make_measure(
                "scopeGroups",
                e.module_composition.scope_groups.before as i64,
                e.module_composition.scope_groups.after as i64,
                MeasureComparison::Lower,
            ),
            make_measure(
                "roleGroups",
                e.module_composition.role_groups.before as i64,
                e.module_composition.role_groups.after as i64,
                MeasureComparison::Lower,
            ),
        ],
    );
    measures.insert(
        ReviewDimension::MovementClosure,
        vec![
            make_measure(
                "required",
                0,
                scenario.closure.as_ref().map_or(0, |c| c.required.len()) as i64,
                MeasureComparison::Lower,
            ),
            make_measure(
                "blockers",
                0,
                scenario.closure.as_ref().map_or(0, |c| c.blockers.len()) as i64,
                MeasureComparison::Lower,
            ),
            make_measure(
                "optional",
                0,
                scenario.closure.as_ref().map_or(0, |c| c.optional.len()) as i64,
                MeasureComparison::None,
            ),
            make_measure(
                "movedSymbols",
                0,
                scenario.closure.as_ref().map_or(0, |c| c.subject.len()) as i64,
                MeasureComparison::None,
            ),
        ],
    );
    measures.insert(
        ReviewDimension::ResponsibilityBoundaries,
        vec![
            make_measure(
                "crossEdges",
                e.responsibility_boundaries.cross_edges.before as i64,
                e.responsibility_boundaries.cross_edges.after as i64,
                MeasureComparison::Lower,
            ),
            make_measure(
                "unresolvedEdges",
                e.responsibility_boundaries.unresolved_edges.before as i64,
                e.responsibility_boundaries.unresolved_edges.after as i64,
                MeasureComparison::Lower,
            ),
            make_measure(
                "crossingSymbols",
                e.responsibility_boundaries.crossing_symbols.before as i64,
                e.responsibility_boundaries.crossing_symbols.after as i64,
                MeasureComparison::Lower,
            ),
            make_measure(
                "withinEdges",
                e.responsibility_boundaries.within_edges.before as i64,
                e.responsibility_boundaries.within_edges.after as i64,
                MeasureComparison::None,
            ),
        ],
    );
    measures.insert(ReviewDimension::SurfaceIndirection, surface_measures);

    let mut certainty: BTreeMap<ReviewDimension, EffectCertainty> = ReviewDimension::ALL
        .iter()
        .copied()
        .map(|d| (d, EffectCertainty::Measured))
        .collect();
    let mut conditions: BTreeMap<ReviewDimension, Vec<String>> = ReviewDimension::ALL
        .iter()
        .copied()
        .map(|d| (d, Vec::new()))
        .collect();

    for u in &scenario.uncertainties {
        if let Some(effect) = uncertainty_effect_for(u.reason) {
            let slot = certainty
                .entry(effect.dimension)
                .or_insert(EffectCertainty::Measured);
            *slot = slot.weaker(effect.certainty);
            conditions
                .entry(effect.dimension)
                .or_default()
                .push(format!("{}: {}", u.reason.as_str(), u.detail));
        }
    }

    let unresolved_edges = e.responsibility_boundaries.unresolved_edges;
    if unresolved_edges.after > unresolved_edges.before
        && scenario.proposed.responsibility.is_none()
        && matches!(
            scenario.proposed.scope,
            ProposedScope::PackageWide | ProposedScope::CrossResponsibility
        )
    {
        certainty.insert(
            ReviewDimension::ResponsibilityBoundaries,
            EffectCertainty::Unresolved,
        );
        conditions
            .entry(ReviewDimension::ResponsibilityBoundaries)
            .or_default()
            .push(
                "unresolved-edge artifact: the target scope has no responsibility, so edges into it cannot be classified as within or cross"
                    .to_owned(),
            );
    }

    if absorbed > 0 {
        let slot = certainty
            .entry(ReviewDimension::ModuleComposition)
            .or_insert(EffectCertainty::Measured);
        *slot = slot.weaker(EffectCertainty::Conditional);
        conditions
            .entry(ReviewDimension::ModuleComposition)
            .or_default()
            .push(format!(
                "the intermediary's {absorbed} statements move to its consumer"
            ));
    }

    if let Some(f) = follows.filter(|f| f.status != Some(ScenarioReviewStatus::Credible)) {
        let status_label = f.status.map_or("missing", ScenarioReviewStatus::as_str);
        for dim in ReviewDimension::COMPARISON {
            let dim_measures = measures.get(&dim).map_or(&[][..], Vec::as_slice);
            if direction_of(dim_measures, EffectCertainty::Measured) == EffectDirection::Unchanged {
                continue;
            }
            let slot = certainty.entry(dim).or_insert(EffectCertainty::Measured);
            *slot = slot.weaker(EffectCertainty::Conditional);
            conditions.entry(dim).or_default().push(format!(
                "follows {} {}, which is {status_label}",
                f.kind.as_str(),
                f.id
            ));
        }
    }

    ReviewDimension::NON_BLOCKING
        .into_iter()
        .map(|dimension| {
            let dim_certainty = certainty
                .get(&dimension)
                .copied()
                .unwrap_or(EffectCertainty::Measured);
            let dim_measures = measures.remove(&dimension).unwrap_or_default();
            let dim_conditions = conditions.remove(&dimension).unwrap_or_default();
            let direction = direction_of(&dim_measures, dim_certainty);
            ReviewedEffectDimension {
                certainty: dim_certainty,
                conditions: dim_conditions,
                dimension,
                direction,
                measures: dim_measures,
            }
        })
        .collect()
}

pub(super) fn effect_of(
    reviewed: &[ReviewedEffectDimension],
    dimension: ReviewDimension,
) -> Option<&ReviewedEffectDimension> {
    reviewed.iter().find(|d| d.dimension == dimension)
}

pub(super) fn compare_dimension(
    a: Option<&ReviewedEffectDimension>,
    b: Option<&ReviewedEffectDimension>,
) -> DimensionComparison {
    let a_certainty = a.map_or(EffectCertainty::Measured, |d| d.certainty);
    let b_certainty = b.map_or(EffectCertainty::Measured, |d| d.certainty);
    if a_certainty == EffectCertainty::Unresolved || b_certainty == EffectCertainty::Unresolved {
        return DimensionComparison::Incomparable;
    }
    let a_measures = a.map_or(&[][..], |d| d.measures.as_slice());
    let b_measures = b.map_or(&[][..], |d| d.measures.as_slice());
    let mut names: Vec<&str> = a_measures
        .iter()
        .chain(b_measures.iter())
        .filter(|m| m.comparison != MeasureComparison::None)
        .map(|m| m.name.as_str())
        .collect();
    names.sort_by(|x, y| js_locale_compare(x, y));
    names.dedup();
    let mut better = 0usize;
    let mut worse = 0usize;
    for name in names {
        let left = a_measures.iter().find(|m| m.name == name);
        let right = b_measures.iter().find(|m| m.name == name);
        let comparison = left
            .or(right)
            .map_or(MeasureComparison::None, |m| m.comparison);
        let dl = left.map_or(0, |m| m.delta);
        let dr = right.map_or(0, |m| m.delta);
        if dl == dr {
            continue;
        }
        let left_lower = dl < dr;
        let is_better = match comparison {
            MeasureComparison::Lower => left_lower,
            MeasureComparison::Higher | MeasureComparison::None => !left_lower,
        };
        if is_better {
            better += 1;
        } else {
            worse += 1;
        }
    }
    if better == 0 && worse == 0 {
        DimensionComparison::Equal
    } else if worse == 0 {
        DimensionComparison::Better
    } else if better == 0 {
        DimensionComparison::Worse
    } else {
        DimensionComparison::Mixed
    }
}
