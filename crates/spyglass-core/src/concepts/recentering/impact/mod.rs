mod assemble;
mod behavior;
mod contract;
mod graph;
mod plan;
mod types;

use rustc_hash::FxHashMap;

use crate::concepts::ownership::OwnershipAnchor;
use crate::concepts::recentering::candidates::{ConceptRecenteringPolicy, RecenteringFacts};
use crate::concepts::recentering::miscentering::{
    MiscenteredConceptFinding, MiscenteredConceptReport,
};
use crate::concepts::recentering::scenarios::{RecenteringScenarioReport, derive_scenario_facts};

pub use assemble::simulate_scenario_impact;
pub use types::{
    BehaviorImpact, BoundaryImpact, BoundaryReduction, DeltaDirection, DependencyImpact,
    EvolutionImpact, HistoricalEvidenceAlignment, ImpactCertainty, ImplementationImpact,
    IntentCompatibility, IntentImpact, LocalityImpact, LocalityShapeTransition, LocalitySnapshot,
    PackageWeakCount, RepresentationImpact, ScenarioBehaviorPlacement, ScenarioBoundaryOutcome,
    ScenarioBoundaryState, ScenarioCertaintyCounts, ScenarioChangeEndpoint,
    ScenarioConstraintImpact, ScenarioDependencyEdge, ScenarioDirectionalDelta,
    ScenarioImpactAnalysis, ScenarioImpactEvidence, ScenarioImpactEvidenceSource,
    ScenarioImpactFacts, ScenarioImpactFinding, ScenarioImpactReport, ScenarioImpactStatus,
    ScenarioImpactSummary, ScenarioImpactUncertainty, ScenarioImpactUncertaintyKind,
    ScenarioImpactVector, ScenarioMetricDelta, ScenarioPreservation, ScenarioPreservationKind,
    ScenarioStructuralChange, ScenarioStructuralChangeKind, SeedImpactInfo, SurfaceConsumerImpact,
    SurfaceConsumerImpactKind, SurfaceImpact,
};

#[must_use]
pub fn derive_scenario_impact_facts(
    finding: &MiscenteredConceptFinding,
    facts: &RecenteringFacts,
    anchors: &[OwnershipAnchor],
) -> ScenarioImpactFacts {
    let mut boundaries = facts.boundaries.clone();
    boundaries.extend(facts.consumer_boundaries.iter().cloned());
    ScenarioImpactFacts {
        boundaries,
        couplings: facts.source_couplings.clone(),
        disconnected_pairs: facts.disconnected_pairs.clone(),
        edges: facts.behavior_edges.clone(),
        history_available: facts.history.is_some(),
        hotspot_modules: facts.hotspot_modules.clone(),
        locality: facts.locality.clone(),
        modules: facts.behavior_modules.clone(),
        scenario: derive_scenario_facts(finding, facts, anchors),
        seed: SeedImpactInfo {
            externally_used: facts.seed.externally_used,
            module: facts.seed.module.clone(),
            package_public: facts.seed.package_public,
        },
        seed_importers: facts.seed_import_sites.clone(),
        weak_by_package: facts
            .behavior
            .by_package
            .iter()
            .filter(|row| row.weak > 0)
            .map(|row| PackageWeakCount {
                package: row.package.clone(),
                weak: row.weak,
            })
            .collect(),
    }
}

#[must_use]
pub fn analyze_scenario_impacts(
    facts: &[RecenteringFacts],
    miscentered: &MiscenteredConceptReport,
    scenarios: &RecenteringScenarioReport,
    anchors: &[OwnershipAnchor],
    policy: &ConceptRecenteringPolicy,
) -> ScenarioImpactReport {
    let facts_by_id: FxHashMap<&str, &RecenteringFacts> = facts
        .iter()
        .map(|item| (item.concept.id.as_str(), item))
        .collect();
    let findings_by_id: FxHashMap<&str, &MiscenteredConceptFinding> = miscentered
        .findings
        .iter()
        .map(|item| (item.id.as_str(), item))
        .collect();

    let mut findings: Vec<ScenarioImpactFinding> = Vec::new();
    for finding in &scenarios.findings {
        let (Some(&fact), Some(&mis)) = (
            facts_by_id.get(finding.finding_id.as_str()),
            findings_by_id.get(finding.finding_id.as_str()),
        ) else {
            continue;
        };
        let derived = derive_scenario_impact_facts(mis, fact, anchors);
        let simulated_scenarios = finding
            .scenarios
            .iter()
            .map(|scenario| simulate_scenario_impact(&derived, scenario, policy))
            .collect();
        findings.push(ScenarioImpactFinding {
            finding_id: finding.finding_id.clone(),
            scenarios: simulated_scenarios,
            subject: finding.subject.clone(),
        });
    }

    let summary = summarize_impacts(&findings);
    ScenarioImpactReport {
        findings,
        summary,
        target: scenarios.target.clone(),
    }
}

fn summarize_impacts(findings: &[ScenarioImpactFinding]) -> ScenarioImpactSummary {
    let all: Vec<&ScenarioImpactAnalysis> =
        findings.iter().flat_map(|f| f.scenarios.iter()).collect();
    let status_count =
        |value: ScenarioImpactStatus| all.iter().filter(|i| i.status == value).count();
    ScenarioImpactSummary {
        anchor_conflicts: all
            .iter()
            .filter(|i| i.impact.intent.compatibility == IntentCompatibility::Incompatible)
            .count(),
        blocked: status_count(ScenarioImpactStatus::Blocked),
        boundary_additions: all.iter().map(|i| i.impact.boundaries.added.len()).sum(),
        boundary_eliminations: all
            .iter()
            .map(|i| i.impact.boundaries.eliminated.len())
            .sum(),
        boundary_reductions: all.iter().map(|i| i.impact.boundaries.reduced.len()).sum(),
        certain_changes: all.iter().map(|i| i.certainty.certain).sum(),
        conditional_changes: all.iter().map(|i| i.certainty.conditional).sum(),
        dependency_eliminations: all.iter().map(|i| i.impact.dependency.removed.len()).sum(),
        locality_decreases: all
            .iter()
            .filter(|i| {
                i.impact
                    .locality
                    .source_package_count
                    .delta
                    .is_some_and(|d| d < 0)
            })
            .count(),
        locality_increases: all
            .iter()
            .filter(|i| {
                i.impact
                    .locality
                    .source_package_count
                    .delta
                    .is_some_and(|d| d > 0)
            })
            .count(),
        partially_simulated: status_count(ScenarioImpactStatus::PartiallySimulated),
        representation_boundaries_preserved: all
            .iter()
            .map(|i| {
                i.preserved
                    .iter()
                    .filter(|r| r.kind == ScenarioPreservationKind::PersistenceBoundary)
                    .count()
            })
            .sum(),
        runtime_ms: 0.0,
        scenarios: all.len(),
        simulated: status_count(ScenarioImpactStatus::Simulated),
        surface_relocations: all
            .iter()
            .filter(|i| i.impact.surface.package_public_contract_relocated)
            .count(),
        unknown_consequences: all.iter().map(|i| i.certainty.unknown).sum(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::concepts::recentering::miscentering::assess_miscentering;
    use crate::concepts::recentering::scenarios::{
        RecenteringScenarioKind, derive_scenario_facts, generate_recentering_scenarios,
    };

    #[test]
    fn simulates_exclusive_boundary_elimination_and_relocation_deltas() {
        let policy = ConceptRecenteringPolicy::default();
        let facts = super::super::candidates::tests::base_facts("@acme/core", "@acme/foreign");
        let finding = assess_miscentering(&facts, &[], &policy)
            .finding
            .expect("expected finding");
        let s_facts = derive_scenario_facts(&finding, &facts, &[]);
        let scenario_finding = generate_recentering_scenarios(&s_facts, &policy);
        let impact_facts = derive_scenario_impact_facts(&finding, &facts, &[]);

        let rehome_behavior = scenario_finding
            .scenarios
            .iter()
            .find(|s| s.kind == RecenteringScenarioKind::RehomeBehavior)
            .expect("expected rehome-behavior");
        let sim = simulate_scenario_impact(&impact_facts, rehome_behavior, &policy);

        assert_eq!(sim.status, ScenarioImpactStatus::Simulated);
        assert_eq!(sim.impact.behavior.governing_behavior_relocated, 4);
        assert_eq!(sim.impact.locality.source_package_count.delta, Some(-1));
        assert_eq!(
            sim.impact.boundaries.eliminated,
            vec!["@acme/foreign \u{2192} @acme/core".to_string()]
        );
        assert_eq!(sim.impact.dependency.removed.len(), 1);
    }

    #[test]
    fn preserves_signed_negative_predicted_concept_import_sites_on_reduced_boundary() {
        let policy = ConceptRecenteringPolicy::default();
        let mut facts = super::super::candidates::tests::base_facts("@acme/core", "@acme/foreign");
        facts.boundaries[0].import_sites = 40;
        facts.boundaries[0].concept_imported_sites_by_module[0].import_sites = 5;
        facts.boundaries[0].concept_import_sites_by_module[0].import_sites = 13;

        let finding = assess_miscentering(&facts, &[], &policy)
            .finding
            .expect("expected finding");
        let s_facts = derive_scenario_facts(&finding, &facts, &[]);
        let scenario_finding = generate_recentering_scenarios(&s_facts, &policy);
        let impact_facts = derive_scenario_impact_facts(&finding, &facts, &[]);

        let rehome_behavior = scenario_finding
            .scenarios
            .iter()
            .find(|s| s.kind == RecenteringScenarioKind::RehomeBehavior)
            .expect("expected rehome-behavior");
        let sim = simulate_scenario_impact(&impact_facts, rehome_behavior, &policy);

        assert_eq!(sim.impact.boundaries.reduced.len(), 1);
        assert_eq!(sim.impact.boundaries.import_sites_delta.current, Some(5));
        assert_eq!(sim.impact.boundaries.import_sites_delta.predicted, Some(-8));
        assert_eq!(sim.impact.boundaries.import_sites_delta.delta, Some(-13));
        assert_eq!(
            sim.impact.boundaries.predicted[0].concept_import_sites,
            Some(-8)
        );
        let json = serde_json::to_value(&sim.impact.boundaries.predicted[0])
            .expect("serializes boundary state");
        assert_eq!(json["conceptImportSites"], -8);
    }
}
