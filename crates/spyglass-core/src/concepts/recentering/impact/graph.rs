use rustc_hash::{FxHashMap, FxHashSet};

use crate::concepts::locality::BehavioralLocalityShape;
use crate::concepts::recentering::candidates::ConceptRecenteringPolicy;
use crate::concepts::recentering::edge_label;
use crate::ordering::{js_locale_compare, sorted_unique};

use super::behavior::{holds_source_behavior, predicted_span};
use super::plan::{EdgePlan, Relocation, metric};
use super::types::{
    BehaviorImpact, BoundaryImpact, BoundaryReduction, DeltaDirection, DependencyImpact,
    ImpactCertainty, LocalityImpact, LocalityShapeTransition, LocalitySnapshot,
    ScenarioBoundaryOutcome, ScenarioBoundaryState, ScenarioDependencyEdge,
    ScenarioDirectionalDelta, ScenarioImpactFacts, ScenarioMetricDelta,
};

pub(super) fn simulate_dependency_impact(plan: &EdgePlan, home: &str) -> DependencyImpact {
    let by_label: FxHashMap<String, &ScenarioDependencyEdge> = plan
        .current
        .iter()
        .map(|edge| (edge_label(&edge.from, &edge.to), edge))
        .collect();
    let mut removed: Vec<ScenarioDependencyEdge> = Vec::new();
    let mut preserved: Vec<ScenarioDependencyEdge> = Vec::new();
    let mut uncertain: Vec<ScenarioDependencyEdge> = Vec::new();

    for state in &plan.states {
        let Some(&edge) = by_label.get(&state.edge) else {
            continue;
        };
        match state.outcome {
            ScenarioBoundaryOutcome::Eliminated => removed.push(edge.clone()),
            ScenarioBoundaryOutcome::Uncertain => uncertain.push(edge.clone()),
            ScenarioBoundaryOutcome::Preserved
            | ScenarioBoundaryOutcome::Reduced
            | ScenarioBoundaryOutcome::Added => preserved.push(edge.clone()),
        }
    }

    let mut predicted: Vec<ScenarioDependencyEdge> = preserved
        .iter()
        .chain(uncertain.iter())
        .chain(plan.added.iter())
        .cloned()
        .collect();
    predicted.sort_by(|a, b| {
        js_locale_compare(&a.from, &b.from).then_with(|| js_locale_compare(&a.to, &b.to))
    });

    let fan = |pick: fn(&ScenarioDependencyEdge, &str) -> bool| -> ScenarioMetricDelta {
        let cur = plan.current.iter().filter(|e| pick(e, home)).count() as i64;
        let gone = removed.iter().filter(|e| pick(e, home)).count() as i64;
        let more = plan.added.iter().filter(|e| pick(e, home)).count() as i64;
        let has_unknown = uncertain.iter().any(|e| pick(e, home));
        let certainty = if has_unknown {
            ImpactCertainty::Unknown
        } else if gone + more > 0 {
            ImpactCertainty::Conditional
        } else {
            ImpactCertainty::Certain
        };
        metric(
            Some(cur),
            if has_unknown {
                None
            } else {
                Some(cur - gone + more)
            },
            certainty,
        )
    };

    DependencyImpact {
        added: plan.added.clone(),
        current_edges: plan.current.clone(),
        package_fan_in_delta: fan(|e, h| e.to == h),
        package_fan_out_delta: fan(|e, h| e.from == h),
        predicted_edges: predicted,
        preserved,
        removed,
        uncertain,
    }
}

pub(super) fn simulate_boundary_impact(plan: &EdgePlan) -> BoundaryImpact {
    let current = plan.states.clone();
    let mut predicted: Vec<ScenarioBoundaryState> = plan
        .states
        .iter()
        .filter(|state| state.outcome != ScenarioBoundaryOutcome::Eliminated)
        .map(|state| {
            if state.outcome == ScenarioBoundaryOutcome::Reduced {
                let mut next = state.clone();
                next.concept_import_sites = Some(
                    state.concept_import_sites.unwrap_or(0)
                        - state.concept_import_sites_removed.unwrap_or(0) as i64,
                );
                next.concept_import_sites_removed = Some(0);
                next.vacated_modules = Vec::new();
                next
            } else {
                state.clone()
            }
        })
        .chain(plan.added.iter().map(|edge| ScenarioBoundaryState {
            certainty: ImpactCertainty::Conditional,
            concept_import_sites: None,
            concept_import_sites_removed: None,
            concept_interaction_ends: false,
            edge: edge_label(&edge.from, &edge.to),
            exclusive: false,
            from: edge.from.clone(),
            import_sites: None,
            outcome: ScenarioBoundaryOutcome::Added,
            remaining_modules: Vec::new(),
            to: edge.to.clone(),
            vacated_modules: Vec::new(),
        }))
        .collect();
    predicted.sort_by(|a, b| js_locale_compare(&a.edge, &b.edge));

    let measured_current: Vec<&ScenarioBoundaryState> = current
        .iter()
        .filter(|state| state.import_sites.is_some())
        .collect();
    let current_sites: i64 = measured_current
        .iter()
        .map(|s| s.concept_import_sites.unwrap_or(0))
        .sum();
    let removed_sites: usize = measured_current
        .iter()
        .map(|s| s.concept_import_sites_removed.unwrap_or(0))
        .sum();
    let modules_current = sorted_unique(measured_current.iter().flat_map(|s| {
        s.vacated_modules
            .iter()
            .chain(s.remaining_modules.iter())
            .cloned()
    }))
    .len();
    let modules_predicted = sorted_unique(
        measured_current
            .iter()
            .flat_map(|s| s.remaining_modules.iter().cloned()),
    )
    .len();
    let changed = removed_sites > 0 || modules_predicted != modules_current;
    let delta_certainty = if changed {
        ImpactCertainty::Conditional
    } else {
        ImpactCertainty::Certain
    };

    BoundaryImpact {
        added: plan
            .added
            .iter()
            .map(|e| edge_label(&e.from, &e.to))
            .collect(),
        concept_modules_delta: metric(
            Some(modules_current as i64),
            Some(modules_predicted as i64),
            delta_certainty,
        ),
        eliminated: current
            .iter()
            .filter(|s| s.outcome == ScenarioBoundaryOutcome::Eliminated)
            .map(|s| s.edge.clone())
            .collect(),
        import_sites_delta: metric(
            Some(current_sites),
            Some(current_sites - removed_sites as i64),
            delta_certainty,
        ),
        predicted,
        preserved: current
            .iter()
            .filter(|s| s.outcome == ScenarioBoundaryOutcome::Preserved)
            .map(|s| s.edge.clone())
            .collect(),
        reduced: current
            .iter()
            .filter(|s| s.outcome == ScenarioBoundaryOutcome::Reduced)
            .map(|s| BoundaryReduction {
                certainty: s.certainty,
                concept_import_sites_removed: s.concept_import_sites_removed.unwrap_or(0),
                concept_interaction_ends: s.concept_interaction_ends,
                edge: s.edge.clone(),
                remaining_modules: s.remaining_modules.len(),
            })
            .collect(),
        current,
    }
}

pub(super) fn simulate_locality_impact(
    facts: &ScenarioImpactFacts,
    behavior: &BehaviorImpact,
    moves: &FxHashMap<String, Relocation>,
    plan: &EdgePlan,
    policy: &ConceptRecenteringPolicy,
) -> LocalityImpact {
    let mut current_packages: Vec<String> = behavior
        .current_by_package
        .iter()
        .filter(|row| holds_source_behavior(row))
        .map(|row| row.package.clone())
        .collect();
    current_packages.sort();
    let predicted_packages = predicted_span(behavior);
    let any_move = !moves.is_empty();
    let in_span: FxHashSet<&str> = predicted_packages.iter().map(String::as_str).collect();
    let remaining_edges = facts
        .edges
        .iter()
        .filter(|e| in_span.contains(e.from.as_str()) && in_span.contains(e.to.as_str()))
        .count();
    let added_behavior_edges = plan
        .added
        .iter()
        .filter(|e| in_span.contains(e.from.as_str()) && in_span.contains(e.to.as_str()))
        .count();
    let disconnected = facts
        .disconnected_pairs
        .iter()
        .filter(|p| in_span.contains(p.left.as_str()) && in_span.contains(p.right.as_str()))
        .count();

    let from = facts.locality.shape;
    let (to, shape_certainty) = if !any_move {
        (Some(from), ImpactCertainty::Certain)
    } else if predicted_packages.len() == 1 {
        let dest = predicted_packages[0].as_str();
        let modules_there = facts
            .modules
            .iter()
            .filter(|row| row.package == dest && !moves.contains_key(&row.module))
            .count();
        if modules_there >= policy.impact.single_package_distributed_min_modules {
            (
                Some(BehavioralLocalityShape::SinglePackageDistributed),
                ImpactCertainty::Conditional,
            )
        } else {
            (None, ImpactCertainty::Unknown)
        }
    } else {
        (None, ImpactCertainty::Unknown)
    };

    let current = LocalitySnapshot {
        behavioral_boundary_edges: Some(facts.edges.len()),
        disconnected_package_pairs: Some(facts.disconnected_pairs.len()),
        max_traversal_distance: facts.locality.max_module_distance,
        shape: Some(from),
        source_module_count: Some(facts.locality.source_modules),
        source_package_count: current_packages.len(),
        source_packages: current_packages,
    };
    let predicted = LocalitySnapshot {
        behavioral_boundary_edges: Some(remaining_edges + added_behavior_edges),
        disconnected_package_pairs: Some(disconnected),
        max_traversal_distance: if any_move {
            None
        } else {
            facts.locality.max_module_distance
        },
        shape: to,
        source_module_count: if any_move {
            None
        } else {
            Some(facts.locality.source_modules)
        },
        source_package_count: predicted_packages.len(),
        source_packages: predicted_packages,
    };

    LocalityImpact {
        behavioral_boundary_edges: metric(
            current.behavioral_boundary_edges.map(|v| v as i64),
            predicted.behavioral_boundary_edges.map(|v| v as i64),
            if added_behavior_edges > 0 {
                ImpactCertainty::Conditional
            } else {
                ImpactCertainty::Certain
            },
        ),
        disconnected_behavior_pairs: metric(
            current.disconnected_package_pairs.map(|v| v as i64),
            predicted.disconnected_package_pairs.map(|v| v as i64),
            ImpactCertainty::Certain,
        ),
        max_traversal_distance: if any_move {
            ScenarioDirectionalDelta {
                certainty: ImpactCertainty::Unknown,
                direction: DeltaDirection::Unknown,
            }
        } else {
            ScenarioDirectionalDelta {
                certainty: ImpactCertainty::Certain,
                direction: DeltaDirection::Unchanged,
            }
        },
        shape_transition: LocalityShapeTransition {
            certainty: shape_certainty,
            from,
            to,
        },
        source_module_count: metric(
            current.source_module_count.map(|v| v as i64),
            predicted.source_module_count.map(|v| v as i64),
            if any_move {
                ImpactCertainty::Unknown
            } else {
                ImpactCertainty::Certain
            },
        ),
        source_package_count: metric(
            Some(current.source_package_count as i64),
            Some(predicted.source_package_count as i64),
            ImpactCertainty::Certain,
        ),
        current,
        predicted,
    }
}
