mod drafts;
mod facts;
mod generate;
mod placement;
mod summary;
mod types;

use rustc_hash::FxHashMap;

use crate::concepts::ownership::OwnershipAnchor;
use crate::concepts::recentering::candidates::{ConceptRecenteringPolicy, RecenteringFacts};
use crate::concepts::recentering::miscentering::MiscenteredConceptReport;

use summary::summarize_scenarios;

pub use facts::derive_scenario_facts;
pub use generate::generate_recentering_scenarios;
pub use types::{
    CandidateCenterBuckets, PackageSupportingFamilies, RecenteringScenario,
    RecenteringScenarioEvidence, RecenteringScenarioEvidenceKind, RecenteringScenarioFinding,
    RecenteringScenarioKind, RecenteringScenarioReport, RecenteringScenarioSummary,
    ScenarioAnchorContext, ScenarioAnchorInfo, ScenarioBehaviorPackage, ScenarioBoundary,
    ScenarioCandidateCenter, ScenarioCandidateCenterReasons, ScenarioCaution, ScenarioCautionKind,
    ScenarioConstraint, ScenarioEvidenceConfidence, ScenarioEvidenceDetail,
    ScenarioEvidenceDirection, ScenarioFacts, ScenarioGenerationDiagnostics, ScenarioKindCounts,
    ScenarioPlacement, ScenarioResponsibility, ScenarioResponsibilityPlacement, ScenarioStatus,
    ScenariosPerFindingStats, SkippedScenarioOutcomes,
};

#[must_use]
pub fn analyze_recentering_scenarios(
    target: &str,
    miscentered: &MiscenteredConceptReport,
    facts: &[RecenteringFacts],
    anchors: &[OwnershipAnchor],
    policy: &ConceptRecenteringPolicy,
) -> RecenteringScenarioReport {
    let facts_by_id: FxHashMap<&str, &RecenteringFacts> = facts
        .iter()
        .map(|item| (item.concept.id.as_str(), item))
        .collect();
    let mut findings: Vec<RecenteringScenarioFinding> = Vec::new();
    for finding in &miscentered.findings {
        let Some(&source) = facts_by_id.get(finding.id.as_str()) else {
            continue;
        };
        let derived = derive_scenario_facts(finding, source, anchors);
        findings.push(generate_recentering_scenarios(&derived, policy));
    }
    let summary = summarize_scenarios(&findings, miscentered);
    RecenteringScenarioReport {
        findings,
        summary,
        target: target.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::concepts::recentering::miscentering::assess_miscentering;

    #[test]
    fn generates_baseline_and_rehome_scenarios_for_external_gravity() {
        let policy = ConceptRecenteringPolicy::default();
        let facts = super::super::candidates::tests::base_facts("@acme/core", "@acme/foreign");
        let finding = assess_miscentering(&facts, &[], &policy)
            .finding
            .expect("expected finding");
        let s_facts = derive_scenario_facts(&finding, &facts, &[]);
        let result = generate_recentering_scenarios(&s_facts, &policy);

        let kinds: Vec<RecenteringScenarioKind> = result.scenarios.iter().map(|s| s.kind).collect();
        assert_eq!(
            kinds,
            vec![
                RecenteringScenarioKind::PreserveCurrent,
                RecenteringScenarioKind::RehomeSemanticCenter,
                RecenteringScenarioKind::RehomeBehavior,
            ]
        );
        assert!(result.scenarios.len() <= policy.scenarios.max_scenarios_per_finding);
    }

    #[test]
    fn anchored_home_blocks_rehome_semantic_center() {
        let policy = ConceptRecenteringPolicy::default();
        let anchors = vec![OwnershipAnchor {
            target: "@acme/core".to_string(),
            reason: Some("public contract".to_string()),
        }];
        let facts = super::super::candidates::tests::base_facts("@acme/core", "@acme/foreign");
        let finding = assess_miscentering(&facts, &anchors, &policy)
            .finding
            .expect("expected finding");
        let s_facts = derive_scenario_facts(&finding, &facts, &anchors);
        let result = generate_recentering_scenarios(&s_facts, &policy);

        let rehome = result
            .scenarios
            .iter()
            .find(|s| s.kind == RecenteringScenarioKind::RehomeSemanticCenter)
            .expect("expected rehome-semantic-center");
        assert_eq!(rehome.status, ScenarioStatus::Blocked);
        assert!(rehome.constraints.iter().any(
            |c| matches!(c, ScenarioConstraint::Anchor { package, .. } if package == "@acme/core")
        ));
    }

    #[test]
    fn orders_candidate_centers_and_drafts_with_js_locale_compare() {
        let policy = ConceptRecenteringPolicy::default();
        let mut facts = super::super::candidates::tests::base_facts("@acme/core", "@acme/a-b");
        facts.boundaries.clear();
        facts.seed_import_sites.clear();
        facts.behavior.by_package = vec![
            crate::concepts::recentering::candidates::RecenteringBehaviorPackageRow {
                by_kind: crate::concepts::recentering::candidates::BehaviorEvidenceKindCounts {
                    return_count: 3,
                    ..Default::default()
                },
                package: "@acme/a-b".to_string(),
                strong: 3,
                weak: 0,
            },
            crate::concepts::recentering::candidates::RecenteringBehaviorPackageRow {
                by_kind: crate::concepts::recentering::candidates::BehaviorEvidenceKindCounts {
                    return_count: 3,
                    ..Default::default()
                },
                package: "@acme/a_b".to_string(),
                strong: 3,
                weak: 0,
            },
        ];
        facts.behavior.strong = 6;
        facts.behavior.weak = 0;
        facts.behavior.source = 6;
        let halves = vec![
            crate::concepts::recentering::candidates::PackageShareEntry {
                package: "@acme/a-b".to_string(),
                share: 0.5,
            },
            crate::concepts::recentering::candidates::PackageShareEntry {
                package: "@acme/a_b".to_string(),
                share: 0.5,
            },
        ];
        facts.representation_shares = halves.clone();
        facts.reference_shares = halves;

        let mut finding = assess_miscentering(&facts, &[], &policy)
            .finding
            .expect("expected finding");
        finding.signal =
            crate::concepts::recentering::miscentering::MiscenteringSignal::SplitGravity;
        let s_facts = derive_scenario_facts(&finding, &facts, &[]);
        let result = generate_recentering_scenarios(&s_facts, &policy);

        let center_pkgs: Vec<&str> = result
            .candidate_centers
            .iter()
            .map(|c| c.package.as_str())
            .collect();
        assert_eq!(center_pkgs, vec!["@acme/a_b", "@acme/a-b", "@acme/core"]);

        let consolidate_dests: Vec<&str> = result
            .scenarios
            .iter()
            .filter(|s| s.kind == RecenteringScenarioKind::ConsolidateBehavior)
            .filter_map(|s| {
                s.proposed
                    .responsibilities
                    .iter()
                    .find(|r| r.responsibility == ScenarioResponsibility::DomainBehavior)
                    .and_then(|r| r.packages.first().map(String::as_str))
            })
            .collect();
        assert_eq!(consolidate_dests, vec!["@acme/a_b", "@acme/a-b"]);
    }

    #[test]
    fn generates_split_responsibility_formalize_boundary_and_deduplicates_drafts() {
        let mut policy = ConceptRecenteringPolicy::default();
        policy.scenarios.max_scenarios_per_finding = 10;

        let mut facts = super::super::candidates::tests::base_facts("@acme/core", "@acme/foreign");
        facts.placement.implementation_centers = vec!["@acme/impl".to_string()];
        facts.behavior.by_package[1].by_kind.return_count = 1;
        facts.behavior.by_package[1].strong = 1;
        facts.behavior.by_package.push(
            crate::concepts::recentering::candidates::RecenteringBehaviorPackageRow {
                by_kind: crate::concepts::recentering::candidates::BehaviorEvidenceKindCounts {
                    conversion: 2,
                    ..Default::default()
                },
                package: "@acme/conv".to_string(),
                strong: 2,
                weak: 0,
            },
        );
        facts.behavior.strong = 7;
        facts.behavior.source = 8;
        let overlap_id = crate::concepts::overlap::ConceptIdentity {
            file: "packages/persist/src/order.ts".to_string(),
            id: "packages/persist/src/order.ts#OrderRow".to_string(),
            in_target: false,
            kind: crate::concepts::ConceptSeedKind::Interface,
            name: "OrderRow".to_string(),
            package: "@acme/persist".to_string(),
        };
        facts.intent.representation_boundaries = vec![
            crate::concepts::recentering::candidates::RepresentationBoundaryContext {
                converter_packages: vec!["@acme/persist".to_string()],
                explicit_bidirectional_conversion: true,
                overlapping_concept: Some(overlap_id.clone()),
                structural_overlap: Some(0.6),
            },
        ];
        facts.related_families = vec![crate::concepts::recentering::candidates::RelatedFamily {
            bidirectional: true,
            concept: overlap_id,
            converter_packages: vec!["@acme/persist".to_string()],
            relation: crate::concepts::recentering::candidates::RelatedFamilyRelation::Projection,
        }];

        let finding = assess_miscentering(&facts, &[], &policy)
            .finding
            .expect("expected finding");
        let s_facts = derive_scenario_facts(&finding, &facts, &[]);
        let result = generate_recentering_scenarios(&s_facts, &policy);

        assert!(
            result
                .scenarios
                .iter()
                .any(|s| s.kind == RecenteringScenarioKind::FormalizeRepresentationBoundary)
        );
        assert!(
            result
                .scenarios
                .iter()
                .any(|s| s.kind == RecenteringScenarioKind::SplitResponsibility)
        );

        let mut dup_facts =
            super::super::candidates::tests::base_facts("@acme/core", "@acme/foreign");
        dup_facts.placement.implementation_centers = vec!["@acme/impl".to_string()];
        dup_facts.behavior.by_package[0].by_kind.conversion = 2;
        dup_facts.behavior.by_package[0].strong = 6;
        dup_facts.behavior.strong = 6;
        dup_facts.behavior.source = 7;
        let dup_finding = assess_miscentering(&dup_facts, &[], &policy)
            .finding
            .expect("expected finding");
        let dup_s_facts = derive_scenario_facts(&dup_finding, &dup_facts, &[]);
        let dup_result = generate_recentering_scenarios(&dup_s_facts, &policy);
        assert!(dup_result.diagnostics.deduplicated >= 1);
    }

    #[test]
    fn skips_formalize_representation_boundary_when_converter_packages_empty() {
        let mut policy = ConceptRecenteringPolicy::default();
        policy.scenarios.max_scenarios_per_finding = 10;

        let mut facts = super::super::candidates::tests::base_facts("@acme/core", "@acme/foreign");
        let overlap_id = crate::concepts::overlap::ConceptIdentity {
            file: "packages/persist/src/order.ts".to_string(),
            id: "packages/persist/src/order.ts#OrderRow".to_string(),
            in_target: false,
            kind: crate::concepts::ConceptSeedKind::Interface,
            name: "OrderRow".to_string(),
            package: "@acme/persist".to_string(),
        };
        facts.intent.representation_boundaries = vec![
            crate::concepts::recentering::candidates::RepresentationBoundaryContext {
                converter_packages: Vec::new(),
                explicit_bidirectional_conversion: false,
                overlapping_concept: Some(overlap_id),
                structural_overlap: Some(0.6),
            },
        ];

        let finding = assess_miscentering(&facts, &[], &policy)
            .finding
            .expect("expected finding");
        let s_facts = derive_scenario_facts(&finding, &facts, &[]);
        assert!(!s_facts.boundaries.is_empty());
        assert!(
            s_facts
                .boundaries
                .iter()
                .all(|b| b.converter_packages.is_empty())
        );

        let result = generate_recentering_scenarios(&s_facts, &policy);
        assert!(
            !result
                .scenarios
                .iter()
                .any(|s| s.kind == RecenteringScenarioKind::FormalizeRepresentationBoundary)
        );
    }
}
