use super::*;
use crate::workspace::concepts::analyze_workspace_concepts;
use crate::workspace::graph::{WorkspaceGraphCertainty, analyze_workspace_graph_from_report};
use crate::workspace::ingest::{
    ingest_workspace_reports, test_fixtures::three_package_surface_reports,
};

#[test]
fn analyzes_all_seven_pattern_families_thresholds_and_statements() {
    let ws = ingest_workspace_reports(&three_package_surface_reports());
    let graph = analyze_workspace_graph_from_report(&ws);
    let concepts = analyze_workspace_concepts(&ws, &graph);

    let policy = WorkspacePatternsPolicy {
        support_min_concepts: 1,
        support_min_source_packages: 1,
        consumption_min_concepts: 1,
        consumption_min_source_packages: 1,
        boundaries_min_concepts: 1,
        ..WorkspacePatternsPolicy::default()
    };
    let patterns = analyze_workspace_patterns_with_policy(&ws, &graph, &concepts, &policy);

    assert_eq!(patterns.certainty, WorkspaceGraphCertainty::Complete);
    assert_eq!(patterns.packages.len(), 3);
    assert_eq!(patterns.thresholds.len(), 16);
    assert!(!patterns.package_pairs.is_empty());
    assert!(!patterns.boundaries.is_empty());

    let core_profile = patterns
        .packages
        .iter()
        .find(|p| p.package == "@acme/core")
        .unwrap();
    assert!(
        core_profile
            .roles
            .iter()
            .any(|r| r.kind == WorkspaceArchitecturalRoleKind::SemanticCenter)
    );

    let svc_profile = patterns
        .packages
        .iter()
        .find(|p| p.package == "@acme/service")
        .unwrap();
    assert!(
        svc_profile
            .roles
            .iter()
            .any(|r| r.kind == WorkspaceArchitecturalRoleKind::ImplementationCenter)
    );

    assert!(
        patterns
            .statements
            .iter()
            .any(|s| s.kind == WorkspaceArchitectureStatementKind::SemanticUpstreamConsumption)
    );
    assert!(
        patterns
            .statements
            .iter()
            .any(|s| s.kind
                == WorkspaceArchitectureStatementKind::DownstreamImplementationConvergence)
    );
}

#[test]
fn conversion_center_preserves_overlaps_encounter_order() {
    use crate::concepts::inventory::ConceptSeedKind;
    use crate::concepts::overlap::{ConceptConversion, ConceptIdentity};
    use crate::workspace::ingest::{WorkspaceConceptOverlap, WorkspaceProvenance};

    let mut ws = ingest_workspace_reports(&three_package_surface_reports());
    ws.concepts.overlaps = vec![
        WorkspaceConceptOverlap {
            assignability: None,
            bidirectional_conversion: false,
            conversions: vec![ConceptConversion {
                file: "packages/app/src/conv.ts".to_owned(),
                from: "packages/service/src/z.ts#Z".to_owned(),
                function: "zToY".to_owned(),
                to: "packages/core/src/y.ts#Y".to_owned(),
            }],
            cross_package: true,
            dimensions: Vec::new(),
            id: "pair-z-y".to_owned(),
            left: ConceptIdentity {
                file: "packages/service/src/z.ts".to_owned(),
                id: "packages/service/src/z.ts#Z".to_owned(),
                in_target: true,
                kind: ConceptSeedKind::Interface,
                name: "Z".to_owned(),
                package: "@acme/service".to_owned(),
            },
            name: None,
            provenance: WorkspaceProvenance {
                observed_by: vec!["@acme/app".to_owned()],
            },
            right: ConceptIdentity {
                file: "packages/core/src/y.ts".to_owned(),
                id: "packages/core/src/y.ts#Y".to_owned(),
                in_target: true,
                kind: ConceptSeedKind::Interface,
                name: "Y".to_owned(),
                package: "@acme/core".to_owned(),
            },
            shapes: Vec::new(),
            structure: None,
            verified: true,
        },
        WorkspaceConceptOverlap {
            assignability: None,
            bidirectional_conversion: false,
            conversions: vec![ConceptConversion {
                file: "packages/app/src/conv.ts".to_owned(),
                from: "packages/alpha/src/a.ts#A".to_owned(),
                function: "aToB".to_owned(),
                to: "packages/beta/src/b.ts#B".to_owned(),
            }],
            cross_package: true,
            dimensions: Vec::new(),
            id: "pair-a-b".to_owned(),
            left: ConceptIdentity {
                file: "packages/alpha/src/a.ts".to_owned(),
                id: "packages/alpha/src/a.ts#A".to_owned(),
                in_target: true,
                kind: ConceptSeedKind::Interface,
                name: "A".to_owned(),
                package: "@acme/alpha".to_owned(),
            },
            name: None,
            provenance: WorkspaceProvenance {
                observed_by: vec!["@acme/app".to_owned()],
            },
            right: ConceptIdentity {
                file: "packages/beta/src/b.ts".to_owned(),
                id: "packages/beta/src/b.ts#B".to_owned(),
                in_target: true,
                kind: ConceptSeedKind::Interface,
                name: "B".to_owned(),
                package: "@acme/beta".to_owned(),
            },
            shapes: Vec::new(),
            structure: None,
            verified: true,
        },
    ];

    let graph = analyze_workspace_graph_from_report(&ws);
    let concepts = analyze_workspace_concepts(&ws, &graph);
    let policy = WorkspacePatternsPolicy {
        support_min_concepts: 1,
        support_min_source_packages: 1,
        ..WorkspacePatternsPolicy::default()
    };
    let patterns = analyze_workspace_patterns_with_policy(&ws, &graph, &concepts, &policy);
    let app_profile = patterns
        .packages
        .iter()
        .find(|p| p.package == "@acme/app")
        .unwrap();
    let conv_role = app_profile
        .roles
        .iter()
        .find(|r| r.kind == WorkspaceArchitecturalRoleKind::ConversionCenter)
        .unwrap();
    let conv_obs = conv_role
        .support
        .observations
        .iter()
        .find(|o| o.kind == "conversion-pairs")
        .unwrap();
    assert_eq!(conv_obs.entities, vec!["pair-z-y", "pair-a-b"]);
}

#[test]
fn detects_review_coverage_and_statement_prose_across_families() {
    use crate::concepts::inventory::ConceptSeedKind;
    use crate::concepts::overlap::ConceptIdentity;
    use crate::concepts::recentering::{
        ArchitecturalReviewDisposition, DeclaredHome, DominatedScenario, MiscenteringSignal,
        RecenteringScenarioKind, ScenarioEvidenceConfidence, ScenarioStatus,
    };
    use crate::workspace::ingest::{
        WorkspaceArchitecturalReview, WorkspaceObservedCenter, WorkspaceProvenance,
        WorkspaceRecenteringFinding, WorkspaceRecenteringScenario,
    };

    let mut ws = ingest_workspace_reports(&three_package_surface_reports());
    let concept_id = "packages/core/src/order.ts#Order".to_owned();
    let finding_id = "finding-order".to_owned();
    ws.architecture
        .recentering
        .findings
        .push(WorkspaceRecenteringFinding {
            anchored: false,
            concept: ConceptIdentity {
                file: "packages/core/src/order.ts".to_owned(),
                id: concept_id.clone(),
                in_target: true,
                kind: ConceptSeedKind::Interface,
                name: "Order".to_owned(),
                package: "@acme/core".to_owned(),
            },
            declared_home: DeclaredHome {
                anchor_reason: None,
                anchored: false,
                module: "packages/core/src/order.ts".to_owned(),
                package: "@acme/core".to_owned(),
            },
            evidence_confidence: 0.9,
            id: finding_id.clone(),
            mismatch: 0.8,
            observed_centers: vec![WorkspaceObservedCenter {
                anchored: false,
                gravity: 0.8,
                target: "@acme/service".to_owned(),
            }],
            provenance: WorkspaceProvenance {
                observed_by: vec!["@acme/core".to_owned()],
            },
            signal: MiscenteringSignal::ExternalGravity,
        });
    ws.architecture.recentering.scenarios.extend([
        WorkspaceRecenteringScenario {
            concept_id: concept_id.clone(),
            confidence: ScenarioEvidenceConfidence::Strong,
            constraints: Vec::new(),
            finding_id: finding_id.clone(),
            id: "s-base".to_owned(),
            kind: RecenteringScenarioKind::PreserveCurrent,
            proposed_center: "@acme/core".to_owned(),
            provenance: WorkspaceProvenance {
                observed_by: vec!["@acme/core".to_owned()],
            },
            resolved: true,
            status: ScenarioStatus::Plausible,
        },
        WorkspaceRecenteringScenario {
            concept_id: concept_id.clone(),
            confidence: ScenarioEvidenceConfidence::Strong,
            constraints: Vec::new(),
            finding_id: finding_id.clone(),
            id: "s-rehome".to_owned(),
            kind: RecenteringScenarioKind::RehomeBehavior,
            proposed_center: "@acme/service".to_owned(),
            provenance: WorkspaceProvenance {
                observed_by: vec!["@acme/core".to_owned()],
            },
            resolved: true,
            status: ScenarioStatus::Plausible,
        },
    ]);
    ws.architecture
        .recentering
        .reviews
        .push(WorkspaceArchitecturalReview {
            baseline_scenario_id: "s-base".to_owned(),
            concept_id,
            disposition: ArchitecturalReviewDisposition::CredibleAlternative,
            dominated: vec![DominatedScenario {
                dimensions: Vec::new(),
                dominated_by: "s-rehome".to_owned(),
                evidence: Vec::new(),
                scenario_id: "s-base".to_owned(),
            }],
            finding_id,
            invalid: Vec::new(),
            provenance: WorkspaceProvenance {
                observed_by: vec!["@acme/core".to_owned()],
            },
            resolved: true,
            scenarios: Vec::new(),
            unresolved: Vec::new(),
            viable: vec!["s-rehome".to_owned()],
        });

    let graph = analyze_workspace_graph_from_report(&ws);
    let concepts = analyze_workspace_concepts(&ws, &graph);
    let policy = WorkspacePatternsPolicy {
        support_min_concepts: 1,
        support_min_source_packages: 1,
        support_min_reviewed_concepts: 1,
        consumption_min_concepts: 1,
        consumption_min_source_packages: 1,
        boundaries_min_concepts: 1,
        ..WorkspacePatternsPolicy::default()
    };
    let patterns = analyze_workspace_patterns_with_policy(&ws, &graph, &concepts, &policy);
    assert!(!patterns.review_patterns.is_empty());
    assert!(!patterns.concept_patterns.is_empty());
    assert!(patterns.statements.iter().any(|s| s.kind
        == WorkspaceArchitectureStatementKind::ReviewTensionConcentration
        && !s.detail.is_empty()));
}
