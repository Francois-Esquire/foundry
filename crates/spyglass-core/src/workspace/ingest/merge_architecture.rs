use std::collections::BTreeSet;

use serde::Serialize;

use crate::concepts::recentering::{ScenarioImpactUncertaintyKind, ScenarioStructuralChangeKind};
use crate::evolution::pressure::EvolutionaryPressureReport;
use crate::ordering::sorted_unique;
use crate::surface::report::SurfaceReport;
use crate::workspace::edge_id;

use super::ledger::{Ledger, Tables, entity_facts_json};
use super::types::{
    ScenarioConstraintKind, WorkspaceArchitecturalReview, WorkspaceBoundaryPressure,
    WorkspaceConflictObservation, WorkspaceConflictResolution, WorkspaceDiagnosticKind,
    WorkspaceEntityKind, WorkspaceEvolutionaryPressure, WorkspaceObservedCenter,
    WorkspacePackageArchitecture, WorkspaceProvenance, WorkspaceRecenteringFinding,
    WorkspaceRecenteringScenario, WorkspaceReviewUnresolved, WorkspaceReviewedScenario,
    WorkspaceScenarioImpact,
};

fn verify_identical<T: Serialize>(
    ledger: &mut Ledger,
    entity: WorkspaceEntityKind,
    id: &str,
    existing: &T,
    incoming: &T,
    (prev_src, cur_src): (&str, &str),
) {
    ledger.cross_check(
        entity,
        id,
        "facts",
        vec![
            WorkspaceConflictObservation {
                source_package: prev_src.to_owned(),
                value: entity_facts_json(existing, false),
            },
            WorkspaceConflictObservation {
                source_package: cur_src.to_owned(),
                value: entity_facts_json(incoming, false),
            },
        ],
        WorkspaceConflictResolution::Unresolved,
    );
}

pub(super) fn merge_architecture(
    t: &mut Tables,
    ledger: &mut Ledger,
    report: &SurfaceReport,
    self_pkg: &str,
) {
    let evolutionary_pressure = match &report.evolutionary_pressure {
        EvolutionaryPressureReport::Available(data) => Some(WorkspaceEvolutionaryPressure {
            historical_support: data.historical_support,
            reinforced: data.reinforced.iter().map(|s| s.kind).collect(),
            tensions: data.tensions.iter().map(|t| t.kind).collect(),
        }),
        EvolutionaryPressureReport::Unavailable { .. } => None,
    };

    t.architecture.observe_keep(
        ledger,
        self_pkg.to_owned(),
        self_pkg,
        WorkspacePackageArchitecture {
            anchored: report.anchor.is_some(),
            boundary_pressure: report
                .structural_pressure
                .boundaries
                .iter()
                .map(|b| WorkspaceBoundaryPressure {
                    from: b.from.clone(),
                    to: b.to.clone(),
                    shape: b.shape,
                })
                .collect(),
            evolutionary_pressure,
            package: self_pkg.to_owned(),
            profile_signals: report.architectural_profile.clone(),
            provenance: WorkspaceProvenance::default(),
            structural_pressure: report
                .structural_pressure
                .signals
                .iter()
                .map(|s| s.kind)
                .collect(),
        },
    );

    let recentering = &report.recentering_candidates;
    for finding in &recentering.miscentered.findings {
        let fid = finding.id.clone();
        let value = WorkspaceRecenteringFinding {
            anchored: finding.anchored,
            concept: finding.concept.clone(),
            declared_home: finding.declared_home.clone(),
            evidence_confidence: finding.evidence_confidence,
            id: fid.clone(),
            mismatch: finding.mismatch,
            observed_centers: finding
                .observed_centers
                .iter()
                .map(|c| WorkspaceObservedCenter {
                    target: c.target.clone(),
                    gravity: c.gravity,
                    anchored: c.anchored,
                })
                .collect(),
            provenance: WorkspaceProvenance::default(),
            signal: finding.signal,
        };
        t.findings.observe(
            ledger,
            fid.clone(),
            self_pkg,
            value,
            |ledger, ex, inc, by| {
                verify_identical(ledger, WorkspaceEntityKind::Finding, &fid, ex, &inc, by);
            },
        );
    }

    for finding in &recentering.scenarios.findings {
        for scenario in &finding.scenarios {
            let sid = scenario.id.clone();
            let mut constraints: Vec<ScenarioConstraintKind> = scenario
                .constraints
                .iter()
                .map(ScenarioConstraintKind::from_constraint)
                .collect();
            constraints.sort();
            constraints.dedup();
            let value = WorkspaceRecenteringScenario {
                concept_id: scenario.subject.id.clone(),
                confidence: scenario.confidence,
                constraints,
                finding_id: scenario.finding_id.clone(),
                id: sid.clone(),
                kind: scenario.kind,
                proposed_center: scenario.proposed.semantic_center.clone(),
                provenance: WorkspaceProvenance::default(),
                resolved: false,
                status: scenario.status,
            };
            t.scenarios.observe(
                ledger,
                sid.clone(),
                self_pkg,
                value,
                |ledger, ex, inc, by| {
                    verify_identical(ledger, WorkspaceEntityKind::Scenario, &sid, ex, &inc, by);
                },
            );
        }
    }

    for finding in &recentering.impacts.findings {
        for impact in &finding.scenarios {
            let sid = impact.scenario_id.clone();
            let mut changes: Vec<ScenarioStructuralChangeKind> =
                impact.changes.iter().map(|c| c.kind).collect();
            changes.sort_by(|a, b| a.as_str().cmp(b.as_str()));
            changes.dedup();
            let mut uncertainties: Vec<ScenarioImpactUncertaintyKind> =
                impact.uncertainties.iter().map(|u| u.kind).collect();
            uncertainties.sort_by(|a, b| a.as_str().cmp(b.as_str()));
            uncertainties.dedup();
            let unmeasured_edges = sorted_unique(
                impact
                    .impact
                    .dependency
                    .uncertain
                    .iter()
                    .filter(|e| !e.measured)
                    .map(|e| edge_id(&e.from, &e.to)),
            );
            let value = WorkspaceScenarioImpact {
                certainty: impact.certainty,
                changes,
                finding_id: impact.finding_id.clone(),
                provenance: WorkspaceProvenance::default(),
                resolved: false,
                scenario_id: sid.clone(),
                status: impact.status,
                summary: impact.summary.clone(),
                uncertainties,
                unmeasured_edges,
            };
            t.impacts.observe(
                ledger,
                sid.clone(),
                self_pkg,
                value,
                |ledger, ex, inc, by| {
                    verify_identical(ledger, WorkspaceEntityKind::Impact, &sid, ex, &inc, by);
                },
            );
        }
    }

    for review in &recentering.reviews.reviews {
        let fid = review.finding_id.clone();
        let value = WorkspaceArchitecturalReview {
            baseline_scenario_id: review.baseline_scenario_id.clone(),
            concept_id: review.concept.id.clone(),
            disposition: review.disposition,
            dominated: review.dominated.clone(),
            finding_id: fid.clone(),
            invalid: review.invalid.clone(),
            provenance: WorkspaceProvenance::default(),
            resolved: false,
            scenarios: review
                .scenarios
                .iter()
                .map(|s| WorkspaceReviewedScenario {
                    scenario_id: s.scenario_id.clone(),
                    status: s.status,
                })
                .collect(),
            unresolved: review
                .unresolved
                .iter()
                .map(|u| WorkspaceReviewUnresolved {
                    kind: u.kind,
                    scenario_ids: u.scenario_ids.clone(),
                })
                .collect(),
            viable: review.viable.clone(),
        };
        t.reviews.observe(
            ledger,
            fid.clone(),
            self_pkg,
            value,
            |ledger, ex, inc, by| {
                verify_identical(ledger, WorkspaceEntityKind::Review, &fid, ex, &inc, by);
            },
        );
    }
}

pub(super) fn resolve_recentering_references(t: &mut Tables, ledger: &mut Ledger) {
    let finding_ids: BTreeSet<String> = t.findings.entries.keys().cloned().collect();
    let scenario_ids: BTreeSet<String> = t.scenarios.entries.keys().cloned().collect();

    for (id, obs) in &mut t.scenarios.entries {
        obs.value.resolved = finding_ids.contains(&obs.value.finding_id);
        if !obs.value.resolved {
            ledger.diagnostic(
                WorkspaceDiagnosticKind::BrokenReference,
                format!(
                    "scenario {id} refers to missing finding {}",
                    obs.value.finding_id
                ),
                None,
            );
        }
    }
    for (id, obs) in &mut t.impacts.entries {
        obs.value.resolved = scenario_ids.contains(id);
        if !obs.value.resolved {
            ledger.diagnostic(
                WorkspaceDiagnosticKind::BrokenReference,
                format!("impact refers to missing scenario {id}"),
                None,
            );
        }
    }
    for (id, obs) in &mut t.reviews.entries {
        let missing: Vec<String> = obs
            .value
            .scenarios
            .iter()
            .map(|s| s.scenario_id.clone())
            .filter(|sid| !scenario_ids.contains(sid))
            .collect();
        obs.value.resolved = finding_ids.contains(id) && missing.is_empty();
        if !obs.value.resolved {
            let detail = if finding_ids.contains(id) {
                format!(
                    "review {id} refers to missing scenarios {}",
                    missing.join(", ")
                )
            } else {
                format!("review {id} refers to a missing finding")
            };
            ledger.diagnostic(WorkspaceDiagnosticKind::BrokenReference, detail, None);
        }
    }
}
