use rustc_hash::FxHashMap;

use crate::concepts::recentering::candidates::ConceptRecenteringPolicy;
use crate::concepts::recentering::edge_label;
use crate::concepts::recentering::scenarios::{
    RecenteringScenario, RecenteringScenarioKind, ScenarioConstraint, ScenarioPlacement,
    ScenarioResponsibility, ScenarioStatus,
};
use crate::ordering::js_locale_compare;

use super::behavior::{predicted_span, simulate_behavior_impact};
use super::contract::{
    simulate_evolution_impact, simulate_implementation_impact, simulate_intent_impact,
    simulate_representation_impact, simulate_surface_impact,
};
use super::graph::{
    simulate_boundary_impact, simulate_dependency_impact, simulate_locality_impact,
};
use super::plan::{
    EdgePlan, Relocation, compute_relocations, leaves_responsibility, packages_of, plan_edges,
    same_set,
};
use super::types::{
    ImpactCertainty, ScenarioBoundaryOutcome, ScenarioBoundaryState, ScenarioCertaintyCounts,
    ScenarioChangeEndpoint, ScenarioConstraintImpact, ScenarioImpactAnalysis,
    ScenarioImpactEvidence, ScenarioImpactEvidenceSource, ScenarioImpactFacts,
    ScenarioImpactStatus, ScenarioImpactUncertainty, ScenarioImpactUncertaintyKind,
    ScenarioImpactVector, ScenarioPreservation, ScenarioPreservationKind, ScenarioStructuralChange,
    ScenarioStructuralChangeKind, SurfaceConsumerImpactKind,
};

fn resolve_consequence(
    constraint: &ScenarioConstraint,
    home: &str,
    proposed: &ScenarioPlacement,
) -> String {
    match constraint {
        ScenarioConstraint::Anchor { package, .. } => {
            if package == home && proposed.semantic_center != home {
                format!("the semantic contract cannot leave {home}; simulated as a counterfactual")
            } else {
                format!("{package} cannot be assumed to give up or absorb responsibility")
            }
        }
        ScenarioConstraint::PublicContract { .. } => {
            "relocating the contract needs an exposure strategy; consumers unresolved".to_string()
        }
        ScenarioConstraint::RepresentationBoundary { concepts } => {
            format!("converters for {} stay where they are", concepts.join(", "))
        }
        ScenarioConstraint::StructuralConformanceUnknown { .. } => {
            "implementation and locality dimensions are partially simulated".to_string()
        }
    }
}

fn collect_structural_changes(
    facts: &ScenarioImpactFacts,
    scenario: &RecenteringScenario,
    plan: &EdgePlan,
    impact: &ScenarioImpactVector,
) -> Vec<ScenarioStructuralChange> {
    let current = &scenario.current;
    let proposed = &scenario.proposed;
    let home = current.semantic_center.as_str();
    let behavior = &impact.behavior;
    let locality = &impact.locality;
    let representation = &impact.representation;
    let implementation = &impact.implementation;
    let intent = &impact.intent;

    let mut changes: Vec<ScenarioStructuralChange> = Vec::new();
    let mut push_change = |kind: ScenarioStructuralChangeKind,
                           certainty: ImpactCertainty,
                           evidence: Vec<ScenarioImpactEvidence>,
                           from: Option<ScenarioChangeEndpoint>,
                           to: Option<ScenarioChangeEndpoint>| {
        changes.push(ScenarioStructuralChange {
            certainty,
            evidence,
            from,
            kind,
            to,
        });
    };

    if proposed.semantic_center != home {
        push_change(
            ScenarioStructuralChangeKind::SemanticCenterChange,
            ImpactCertainty::Certain,
            vec![ScenarioImpactEvidence {
                detail: "the scenario moves the semantic contract".to_string(),
                source: ScenarioImpactEvidenceSource::Scenario,
            }],
            Some(ScenarioChangeEndpoint::String(home.to_string())),
            Some(ScenarioChangeEndpoint::String(
                proposed.semantic_center.clone(),
            )),
        );
        push_change(
            ScenarioStructuralChangeKind::SurfaceRelocation,
            if facts.seed.package_public {
                ImpactCertainty::Certain
            } else {
                ImpactCertainty::Conditional
            },
            vec![ScenarioImpactEvidence {
                detail: if facts.seed.package_public {
                    format!("package-public seed in {home}; exposure strategy unmodeled")
                } else {
                    format!("seed is not package-public in {home}")
                },
                source: ScenarioImpactEvidenceSource::Surface,
            }],
            Some(ScenarioChangeEndpoint::String(home.to_string())),
            Some(ScenarioChangeEndpoint::String(
                proposed.semantic_center.clone(),
            )),
        );
    }

    let behavior_now = packages_of(current, ScenarioResponsibility::DomainBehavior);
    let behavior_next = packages_of(proposed, ScenarioResponsibility::DomainBehavior);
    if !same_set(behavior_now, behavior_next) {
        let relocates = behavior.governing_behavior_relocated > 0;
        let kind =
            if relocates && behavior_next.len() < behavior_now.len() && behavior_next.len() == 1 {
                ScenarioStructuralChangeKind::BehaviorConsolidation
            } else {
                ScenarioStructuralChangeKind::BehaviorCenterChange
            };
        let second_ev = if relocates {
            ScenarioImpactEvidence {
                detail: format!(
                    "source behavior packages {} \u{2192} {}; {} governing behavior(s) relocate, {} consumer behavior(s) stay",
                    locality.current.source_package_count,
                    locality.predicted.source_package_count,
                    behavior.governing_behavior_relocated,
                    behavior.consumer_behavior_unaffected
                ),
                source: ScenarioImpactEvidenceSource::ConceptLocality,
            }
        } else {
            ScenarioImpactEvidence {
                detail: "reclassification only: conversion-only behavior reads as conversion responsibility; nothing relocates".to_string(),
                source: ScenarioImpactEvidenceSource::Scenario,
            }
        };
        push_change(
            kind,
            behavior.certainty,
            vec![
                ScenarioImpactEvidence {
                    detail: format!(
                        "domain behavior {} \u{2192} {}",
                        behavior_now.join(", "),
                        behavior_next.join(", ")
                    ),
                    source: ScenarioImpactEvidenceSource::Scenario,
                },
                second_ev,
            ],
            Some(ScenarioChangeEndpoint::Strings(behavior_now.to_vec())),
            Some(ScenarioChangeEndpoint::Strings(behavior_next.to_vec())),
        );
    }

    for state in &plan.states {
        if state.outcome == ScenarioBoundaryOutcome::Eliminated {
            push_change(
                ScenarioStructuralChangeKind::BoundaryElimination,
                state.certainty,
                vec![ScenarioImpactEvidence {
                    detail: format!(
                        "{} concept module(s) leave the edge; {} concept import site(s) of {}",
                        state.vacated_modules.len(),
                        state.concept_import_sites_removed.unwrap_or(0),
                        state.import_sites.unwrap_or(0)
                    ),
                    source: ScenarioImpactEvidenceSource::BoundaryInteraction,
                }],
                Some(ScenarioChangeEndpoint::String(state.edge.clone())),
                None,
            );
            push_change(
                ScenarioStructuralChangeKind::DependencyElimination,
                ImpactCertainty::Conditional,
                vec![ScenarioImpactEvidence {
                    detail: "every import site on the edge names a concept module, at module granularity".to_string(),
                    source: ScenarioImpactEvidenceSource::BoundaryInteraction,
                }],
                Some(ScenarioChangeEndpoint::String(state.edge.clone())),
                None,
            );
        } else if state.outcome == ScenarioBoundaryOutcome::Reduced {
            let detail = if state.concept_interaction_ends {
                format!(
                    "the concept stops crossing the edge ({} of {} import sites); unrelated traffic keeps it",
                    state.concept_import_sites_removed.unwrap_or(0),
                    state.import_sites.unwrap_or(0)
                )
            } else {
                format!(
                    "{} concept module(s) leave the edge, {} remain; {} concept import site(s) of {} removed",
                    state.vacated_modules.len(),
                    state.remaining_modules.len(),
                    state.concept_import_sites_removed.unwrap_or(0),
                    state.import_sites.unwrap_or(0)
                )
            };
            push_change(
                ScenarioStructuralChangeKind::BoundaryReduction,
                state.certainty,
                vec![ScenarioImpactEvidence {
                    detail,
                    source: ScenarioImpactEvidenceSource::BoundaryInteraction,
                }],
                Some(ScenarioChangeEndpoint::String(state.edge.clone())),
                None,
            );
        }
    }

    for edge in &plan.added {
        let label = edge_label(&edge.from, &edge.to);
        push_change(
            ScenarioStructuralChangeKind::BoundaryAddition,
            ImpactCertainty::Conditional,
            vec![ScenarioImpactEvidence {
                detail: format!(
                    "{} would hold responsibility for a contract in {} without a current concept edge",
                    edge.from, edge.to
                ),
                source: ScenarioImpactEvidenceSource::Scenario,
            }],
            None,
            Some(ScenarioChangeEndpoint::String(label.clone())),
        );
        push_change(
            ScenarioStructuralChangeKind::DependencyAddition,
            ImpactCertainty::Conditional,
            vec![ScenarioImpactEvidence {
                detail: "no current package edge between them is known to the concept".to_string(),
                source: ScenarioImpactEvidenceSource::Scenario,
            }],
            None,
            Some(ScenarioChangeEndpoint::String(label)),
        );
    }

    if !facts.scenario.boundaries.is_empty() && representation.overlap_pairs_affected.is_empty() {
        push_change(
            ScenarioStructuralChangeKind::RepresentationBoundaryPreserved,
            ImpactCertainty::Certain,
            facts
                .scenario
                .boundaries
                .iter()
                .map(|boundary| ScenarioImpactEvidence {
                    detail: format!(
                        "{} converts in {}",
                        boundary.concept.name,
                        boundary.converter_packages.join(", ")
                    ),
                    source: ScenarioImpactEvidenceSource::ConceptOverlap,
                })
                .collect(),
            Some(ScenarioChangeEndpoint::Strings(
                facts
                    .scenario
                    .boundaries
                    .iter()
                    .map(|b| b.concept.name.clone())
                    .collect(),
            )),
            None,
        );
    }
    if !representation.representation_boundaries_added.is_empty() {
        push_change(
            ScenarioStructuralChangeKind::RepresentationBoundaryAdded,
            ImpactCertainty::Certain,
            vec![ScenarioImpactEvidence {
                detail: "semantic and stored representations become explicitly separated; converter responsibility stays put; no new type or module is modeled".to_string(),
                source: ScenarioImpactEvidenceSource::Scenario,
            }],
            None,
            Some(ScenarioChangeEndpoint::Strings(
                representation.representation_boundaries_added.clone(),
            )),
        );
    }
    if implementation.parallel_implementation_preserved {
        push_change(
            ScenarioStructuralChangeKind::ImplementationSplitPreserved,
            ImpactCertainty::Certain,
            vec![ScenarioImpactEvidence {
                detail: format!(
                    "{} implementation centers unchanged",
                    implementation.current_centers.len()
                ),
                source: ScenarioImpactEvidenceSource::ConceptOwnership,
            }],
            Some(ScenarioChangeEndpoint::Strings(
                implementation.current_centers.clone(),
            )),
            None,
        );
    }
    if !intent.anchors_violated.is_empty()
        || !intent.anchored_responsibilities_added.is_empty()
        || !intent.anchored_responsibilities_removed.is_empty()
    {
        let mut parts: Vec<String> = Vec::new();
        for pkg in &intent.anchors_violated {
            parts.push(format!("{pkg} loses the semantic contract"));
        }
        for row in &intent.anchored_responsibilities_added {
            parts.push(format!("gains {row}"));
        }
        for row in &intent.anchored_responsibilities_removed {
            parts.push(format!("loses {row}"));
        }
        push_change(
            ScenarioStructuralChangeKind::AnchorConstraint,
            ImpactCertainty::Certain,
            vec![ScenarioImpactEvidence {
                detail: parts.join("; "),
                source: ScenarioImpactEvidenceSource::Anchor,
            }],
            None,
            None,
        );
    }

    let mut keyed: Vec<(ScenarioStructuralChange, String, String)> = changes
        .into_iter()
        .map(|change| {
            let from_key = change
                .from
                .as_ref()
                .map(ScenarioChangeEndpoint::sort_key)
                .unwrap_or_default();
            let to_key = change
                .to
                .as_ref()
                .map(ScenarioChangeEndpoint::sort_key)
                .unwrap_or_default();
            (change, from_key, to_key)
        })
        .collect();
    keyed.sort_by(|(a, a_from, a_to), (b, b_from, b_to)| {
        a.kind
            .cmp(&b.kind)
            .then_with(|| js_locale_compare(a_from, b_from))
            .then_with(|| js_locale_compare(a_to, b_to))
    });
    keyed.into_iter().map(|(change, _, _)| change).collect()
}

fn collect_preservations(
    facts: &ScenarioImpactFacts,
    scenario: &RecenteringScenario,
    impact: &ScenarioImpactVector,
) -> Vec<ScenarioPreservation> {
    let home = scenario.current.semantic_center.as_str();
    let proposed = &scenario.proposed;
    let mut preserved: Vec<ScenarioPreservation> = Vec::new();

    if proposed.semantic_center == home {
        preserved.push(ScenarioPreservation {
            detail: home.to_string(),
            kind: ScenarioPreservationKind::SemanticCenter,
        });
    }
    if impact.implementation.parallel_implementation_preserved {
        preserved.push(ScenarioPreservation {
            detail: impact.implementation.current_centers.join(", "),
            kind: ScenarioPreservationKind::ImplementationSplit,
        });
    }
    for boundary in &facts.scenario.boundaries {
        if boundary.persistence_like
            && impact
                .representation
                .persistence_representations_preserved
                .contains(&boundary.package)
        {
            preserved.push(ScenarioPreservation {
                detail: format!("{} in {}", boundary.concept.name, boundary.package),
                kind: ScenarioPreservationKind::PersistenceBoundary,
            });
        }
    }
    for pkg in &impact.intent.anchors_preserved {
        preserved.push(ScenarioPreservation {
            detail: pkg.clone(),
            kind: ScenarioPreservationKind::Anchor,
        });
    }
    if proposed.semantic_center == home && facts.seed.package_public {
        preserved.push(ScenarioPreservation {
            detail: home.to_string(),
            kind: ScenarioPreservationKind::PublicContract,
        });
    }
    if !impact.surface.consumers.packages.is_empty() {
        preserved.push(ScenarioPreservation {
            detail: format!(
                "{} keep referencing the concept where they are",
                impact.surface.consumers.packages.join(", ")
            ),
            kind: ScenarioPreservationKind::ConsumerBoundary,
        });
    }
    preserved
}

fn collect_uncertainties(
    facts: &ScenarioImpactFacts,
    scenario: &RecenteringScenario,
    plan: &EdgePlan,
    moves: &FxHashMap<String, Relocation>,
    impact: &ScenarioImpactVector,
) -> Vec<ScenarioImpactUncertainty> {
    let current = &scenario.current;
    let proposed = &scenario.proposed;
    let mut uncertainties: Vec<ScenarioImpactUncertainty> = Vec::new();

    if !moves.is_empty() {
        uncertainties.push(ScenarioImpactUncertainty {
            detail: format!(
                "{} module(s) would carry responsibility; the scenario names packages, not modules",
                moves.len()
            ),
            kind: ScenarioImpactUncertaintyKind::TargetModuleUnknown,
        });
    }
    if impact.surface.consumers.impact == SurfaceConsumerImpactKind::Unresolved {
        uncertainties.push(ScenarioImpactUncertainty {
            detail: format!(
                "{} consuming package(s) import a contract that moves; whether they change is unresolved",
                impact.surface.consumers.packages.len()
            ),
            kind: ScenarioImpactUncertaintyKind::ConsumerCompatibilityUnknown,
        });
    }
    if facts.scenario.unobserved_conformance {
        uncertainties.push(ScenarioImpactUncertainty {
            detail: "implementations conforming structurally would change implementation and locality dimensions".to_string(),
            kind: ScenarioImpactUncertaintyKind::StructuralConformanceUnobserved,
        });
    }
    for row in &facts.scenario.behavior {
        if row.construction == 0 {
            continue;
        }
        if leaves_responsibility(
            current,
            proposed,
            &row.package,
            ScenarioResponsibility::DomainBehavior,
        ) {
            uncertainties.push(ScenarioImpactUncertainty {
                detail: format!(
                    "{} still constructs the concept {} time(s); its wiring edge stays",
                    row.package, row.construction
                ),
                kind: ScenarioImpactUncertaintyKind::CompositionRootRemains,
            });
        }
    }
    let shared_edges: Vec<&ScenarioBoundaryState> = plan
        .states
        .iter()
        .filter(|s| {
            matches!(
                s.outcome,
                ScenarioBoundaryOutcome::Reduced | ScenarioBoundaryOutcome::Uncertain
            )
        })
        .collect();
    if !shared_edges.is_empty() {
        uncertainties.push(ScenarioImpactUncertainty {
            detail: shared_edges
                .iter()
                .map(|s| format!("{} ({})", s.edge, s.outcome.as_str()))
                .collect::<Vec<_>>()
                .join("; "),
            kind: ScenarioImpactUncertaintyKind::SharedBoundaryEdge,
        });
    }
    if impact.surface.package_public_contract_relocated {
        uncertainties.push(ScenarioImpactUncertainty {
            detail: "re-export, consumer migration, or facade is not chosen here".to_string(),
            kind: ScenarioImpactUncertaintyKind::SurfaceTransitionUnspecified,
        });
    }
    if impact.evolution.coupling_relationships_co_located > 0 {
        uncertainties.push(ScenarioImpactUncertainty {
            detail: "co-location describes past co-change under the proposed placement, not future churn".to_string(),
            kind: ScenarioImpactUncertaintyKind::HistoricalFutureAssumption,
        });
    }
    uncertainties
}

fn build_impact_summary(
    scenario: &RecenteringScenario,
    impact: &ScenarioImpactVector,
    preserved: &[ScenarioPreservation],
) -> Vec<String> {
    let home = scenario.current.semantic_center.as_str();
    let proposed = &scenario.proposed;
    let mut summary: Vec<String> = Vec::new();

    if scenario.kind == RecenteringScenarioKind::PreserveCurrent {
        summary.push("no placement delta; current structure retained as the baseline".to_string());
    }
    if proposed.semantic_center != home {
        summary.push(format!(
            "semantic contract {home} \u{2192} {} (certain)",
            proposed.semantic_center
        ));
    }
    if impact.locality.source_package_count.delta != Some(0) {
        summary.push(format!(
            "source behavior packages {} \u{2192} {} (certain)",
            impact.locality.current.source_package_count,
            impact.locality.predicted.source_package_count
        ));
    }
    if impact.behavior.governing_behavior_relocated > 0 {
        summary.push(format!(
            "{} governing behavior(s) relocate; {} consumer behavior(s) stay",
            impact.behavior.governing_behavior_relocated,
            impact.behavior.consumer_behavior_unaffected
        ));
    }
    for edge in &impact.boundaries.eliminated {
        summary.push(format!("boundary {edge} eliminated (conditional)"));
    }
    for row in &impact.boundaries.reduced {
        if row.concept_interaction_ends {
            summary.push(format!(
                "boundary {} reduced: the concept stops crossing it, unrelated traffic remains (conditional)",
                row.edge
            ));
        } else {
            summary.push(format!(
                "boundary {} reduced: {} concept import site(s) removed, {} concept module(s) remain (conditional)",
                row.edge, row.concept_import_sites_removed, row.remaining_modules
            ));
        }
    }
    for edge in &impact.boundaries.added {
        summary.push(format!("boundary {edge} added (conditional)"));
    }
    if impact
        .locality
        .disconnected_behavior_pairs
        .delta
        .is_some_and(|d| d < 0)
    {
        summary.push(format!(
            "disconnected behavior package pairs {} \u{2192} {} (certain)",
            impact
                .locality
                .current
                .disconnected_package_pairs
                .unwrap_or(0),
            impact
                .locality
                .predicted
                .disconnected_package_pairs
                .unwrap_or(0)
        ));
    }
    if !impact.surface.consumers.packages.is_empty() {
        summary.push(format!(
            "consumers in {} {}",
            impact.surface.consumers.packages.join(", "),
            impact.surface.consumers.impact.as_str()
        ));
    }
    if impact.surface.package_public_contract_relocated {
        summary.push("public surface transition unresolved".to_string());
    }
    if impact.implementation.parallel_implementation_preserved {
        summary.push("parallel implementations preserved".to_string());
    }
    for item in preserved {
        if item.kind == ScenarioPreservationKind::PersistenceBoundary {
            summary.push(format!("persistence boundary preserved: {}", item.detail));
        }
    }
    if impact.evolution.coupling_relationships_co_located > 0 {
        summary.push(format!(
            "{} historically coupled pair(s) would become co-located",
            impact.evolution.coupling_relationships_co_located
        ));
    }
    if impact.evolution.hotspot_behavior_relocated > 0 {
        summary.push(format!(
            "{} hotspot module(s) affected; local complexity unchanged",
            impact.evolution.hotspot_behavior_relocated
        ));
    }
    summary.push(format!("intent {}", impact.intent.compatibility.as_str()));
    summary
}

#[must_use]
pub fn simulate_scenario_impact(
    facts: &ScenarioImpactFacts,
    scenario: &RecenteringScenario,
    policy: &ConceptRecenteringPolicy,
) -> ScenarioImpactAnalysis {
    let current = &scenario.current;
    let proposed = &scenario.proposed;
    let home = current.semantic_center.as_str();

    let moves = compute_relocations(facts, current, proposed);
    let behavior = simulate_behavior_impact(facts, current, proposed);
    let span = predicted_span(&behavior);
    let plan = plan_edges(facts, current, proposed, &moves, &span, policy);
    let dependency = simulate_dependency_impact(&plan, home);
    let boundaries = simulate_boundary_impact(&plan);
    let locality = simulate_locality_impact(facts, &behavior, &moves, &plan, policy);
    let surface = simulate_surface_impact(facts, scenario);
    let representation = simulate_representation_impact(facts, scenario);
    let implementation = simulate_implementation_impact(scenario);
    let evolution = simulate_evolution_impact(facts, &moves);
    let intent = simulate_intent_impact(facts, scenario);

    let impact = ScenarioImpactVector {
        behavior,
        boundaries,
        dependency,
        evolution,
        implementation,
        intent,
        locality,
        representation,
        surface,
    };

    let changes = collect_structural_changes(facts, scenario, &plan, &impact);
    let preserved = collect_preservations(facts, scenario, &impact);
    let uncertainties = collect_uncertainties(facts, scenario, &plan, &moves, &impact);

    let constraints: Vec<ScenarioConstraintImpact> = scenario
        .constraints
        .iter()
        .map(|constraint| ScenarioConstraintImpact {
            consequence: resolve_consequence(constraint, home, proposed),
            constraint: constraint.clone(),
        })
        .collect();

    let status = if scenario.status == ScenarioStatus::Blocked {
        ScenarioImpactStatus::Blocked
    } else if facts.scenario.unobserved_conformance
        || plan
            .states
            .iter()
            .any(|s| s.outcome == ScenarioBoundaryOutcome::Uncertain && s.import_sites.is_none())
    {
        ScenarioImpactStatus::PartiallySimulated
    } else {
        ScenarioImpactStatus::Simulated
    };

    let count_certainty = |c: ImpactCertainty| changes.iter().filter(|i| i.certainty == c).count();
    let certainty = ScenarioCertaintyCounts {
        certain: count_certainty(ImpactCertainty::Certain),
        conditional: count_certainty(ImpactCertainty::Conditional),
        unknown: count_certainty(ImpactCertainty::Unknown) + uncertainties.len(),
    };
    let summary = build_impact_summary(scenario, &impact, &preserved);

    ScenarioImpactAnalysis {
        baseline: current.clone(),
        certainty,
        changes,
        concept: scenario.subject.clone(),
        constraints,
        finding_id: scenario.finding_id.clone(),
        impact,
        kind: scenario.kind,
        preserved,
        proposed: proposed.clone(),
        scenario_id: scenario.id.clone(),
        status,
        summary,
        uncertainties,
    }
}
