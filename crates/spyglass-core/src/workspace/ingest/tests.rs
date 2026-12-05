use std::collections::BTreeMap;

use super::*;
use crate::concepts::inventory::ConceptSeedKind;
use crate::concepts::overlap::{ConceptIdentity, ConceptOverlapCandidate};
use crate::concepts::recentering::{DeclaredHome, MiscenteredConceptFinding, MiscenteringSignal};
use crate::discovery::FileKind;
use crate::evolution::churn::{ModuleDependencyEdge, OversizedPolicySnapshot};
use crate::evolution::coupling::{
    ChangeCouplingHistory, ChangeCouplingReport, ChangeCouplingReportData, ChangeCouplingSummary,
    CouplingContext, CouplingScope, FileChangeCouplingPair, StaticPathRelation, StaticRelation,
};
use crate::surface::gravity::GravityMetrics;
use crate::surface::report::{SurfaceModuleGravity, SurfaceTarget};
use test_fixtures::three_package_surface_reports;

#[test]
fn ingests_deduplicates_verifies_boundaries_and_rejects_ambiguous_targets() {
    let reports = three_package_surface_reports();

    let mut with_dup = reports.clone();
    with_dup.push(reports[0].clone());

    let ws = ingest_workspace_reports_with_options(
        &with_dup,
        &WorkspaceIngestOptions {
            population: Some(3),
            root: Some("acme".to_owned()),
            supported_schemas: None,
        },
    );

    assert_eq!(ws.workspace_schema_version, WORKSPACE_SCHEMA_VERSION);
    assert_eq!(ws.workspace.root.as_deref(), Some("acme"));
    assert_eq!(ws.ingestion.reports_received, 4);
    assert_eq!(ws.ingestion.reports_accepted, 3);
    assert_eq!(ws.ingestion.duplicates, 1);
    assert_eq!(ws.ingestion.reports_rejected, 0);
    assert!(ws.ingestion.coverage.complete);
    assert_eq!(ws.ingestion.coverage.population, Some(3));
    assert_eq!(ws.packages.packages.len(), 3);
    assert_eq!(ws.boundaries.boundaries.len(), 2);
    assert!(ws.boundaries.boundaries.iter().all(|b| b.verified));
    assert!(ws.graph.dependency_edges.iter().all(|e| e.verified));
    assert_eq!(ws.graph.modules.len(), 3);
    assert!(ws.graph.modules.iter().all(|m| m.gravity.is_some()));
    assert!(ws.graph.modules.iter().all(|m| m.role.is_some()));
    assert!(ws.graph.modules.iter().all(|m| m.file_kind.is_some()));
    let ws_json = serde_json::to_value(&ws).expect("workspace serializes");
    for pkg in ws_json["packages"]["packages"]
        .as_array()
        .expect("packages array")
    {
        if let Some(gravity) = pkg.get("gravity").and_then(|v| v.as_object()) {
            assert!(
                !gravity.contains_key("cycleSize"),
                "workspace package gravity must omit cycleSize"
            );
        }
    }
    for module in ws_json["graph"]["modules"]
        .as_array()
        .expect("modules array")
    {
        let role = module["role"]
            .as_object()
            .expect("module role must serialize as ModuleRole object");
        assert!(role.contains_key("entrypoint"));
        assert!(role.contains_key("kind"));
        assert!(role.contains_key("ownDeclarations"));
        assert!(role.contains_key("reExports"));
    }
    assert_eq!(ws.graph.module_edges.len(), 2);
    assert!(ws.graph.module_edges.iter().any(|e| {
        e.from == "packages/service/src/order-service.ts"
            && e.to == "packages/core/src/order.ts"
            && e.type_only == Some(true)
    }));
    assert!(ws.graph.module_edges.iter().any(|e| {
        e.from == "packages/app/src/main.ts"
            && e.to == "packages/service/src/order-service.ts"
            && e.type_only == Some(false)
    }));
    assert_eq!(ws.concepts.concepts.len(), 1);
    assert_eq!(ws.concepts.concepts[0].name, "Order");
    assert!(
        ws.ingestion
            .diagnostics
            .iter()
            .any(|d| d.kind == WorkspaceDiagnosticKind::DuplicateSource)
    );

    let mut conflicting = reports[0].clone();
    conflicting.summary.total_symbols += 5;
    let ws_ambig = ingest_workspace_reports(&[reports[0].clone(), conflicting]);
    assert_eq!(ws_ambig.ingestion.reports_accepted, 0);
    assert_eq!(ws_ambig.ingestion.reports_rejected, 2);
    assert!(
        ws_ambig
            .ingestion
            .diagnostics
            .iter()
            .any(|d| d.kind == WorkspaceDiagnosticKind::AmbiguousTarget)
    );
}

#[test]
fn report_fingerprint_distinguishes_differing_facts_with_equal_summaries() {
    let core = three_package_surface_reports().remove(0);
    let base_fp = report_fingerprint(&core);
    assert_eq!(base_fp.len(), 16);
    assert_eq!(base_fp, report_fingerprint(&core.clone()));

    let mut diff_edge = core.clone();
    diff_edge.dependencies.incoming[0].module_edge_list[0].from_file =
        "packages/service/src/alt-order-service.ts".to_owned();
    assert_ne!(base_fp, report_fingerprint(&diff_edge));

    let ws_ambig = ingest_workspace_reports(&[core.clone(), diff_edge]);
    assert_eq!(ws_ambig.ingestion.reports_accepted, 0);
    assert_eq!(ws_ambig.ingestion.reports_rejected, 2);
    assert_eq!(ws_ambig.ingestion.duplicates, 0);
    assert!(
        ws_ambig
            .ingestion
            .diagnostics
            .iter()
            .any(|d| d.kind == WorkspaceDiagnosticKind::AmbiguousTarget)
    );
    assert!(
        !ws_ambig
            .ingestion
            .diagnostics
            .iter()
            .any(|d| d.kind == WorkspaceDiagnosticKind::DuplicateSource)
    );

    let mut diff_gravity = core.clone();
    diff_gravity.module_gravity[0].fan_in += 1;
    assert_ne!(base_fp, report_fingerprint(&diff_gravity));

    let mut diff_concept = core;
    diff_concept.concept_inventory.families[0].seed.name = "OrderV2".to_owned();
    assert_ne!(base_fp, report_fingerprint(&diff_concept));
}

#[test]
fn ingests_standalone_root_package_with_empty_target_path() {
    let mut report = three_package_surface_reports()
        .into_iter()
        .last()
        .expect("app report");
    report.target = SurfaceTarget {
        name: Some("standalone-app".to_owned()),
        boundary_type: "package".to_owned(),
        path: String::new(),
    };
    report.anchor = None;
    report.dependencies.incoming.clear();
    report.dependencies.outgoing.clear();
    report.dependencies.consumer_packages = 0;
    report.dependencies.dependency_packages = 0;
    report.boundary_interactions.target = "standalone-app".to_owned();
    report.boundary_interactions.incoming.clear();
    report.boundary_interactions.outgoing.clear();
    report.structural_pressure.target = "standalone-app".to_owned();
    report.structural_pressure.signals.clear();
    report.structural_pressure.boundaries.clear();
    report.hotspots.clear();
    report.dependency_gravity.clear();
    report.dependency_gravity.insert(
        "standalone-app".to_owned(),
        GravityMetrics {
            fan_in: 0,
            fan_out: 0,
            transitive_dependents: 0,
            transitive_dependencies: 0,
            dependent_reach: 0.0,
            dependency_reach: 0.0,
            upstream_depth: 0,
            downstream_depth: 0,
            cycle_member: false,
            cycle_size: 0,
        },
    );
    report.module_gravity = vec![
        SurfaceModuleGravity {
            id: "src/index.ts".to_owned(),
            role: None,
            file_kind: Some(FileKind::Source),
            fan_in: 0,
            fan_out: 1,
            transitive_dependencies: 1,
            transitive_dependents: 0,
        },
        SurfaceModuleGravity {
            id: "src/util.ts".to_owned(),
            role: None,
            file_kind: Some(FileKind::Source),
            fan_in: 1,
            fan_out: 0,
            transitive_dependencies: 0,
            transitive_dependents: 1,
        },
    ];

    let ws = ingest_workspace_reports(&[report.clone()]);
    assert_eq!(ws.ingestion.reports_accepted, 1);
    assert_eq!(ws.ingestion.reports_rejected, 0);
    assert_eq!(ws.packages.packages.len(), 1);
    assert_eq!(ws.packages.packages[0].id, "standalone-app");
    assert_eq!(ws.packages.packages[0].path.as_deref(), Some(""));
    assert_eq!(ws.graph.modules.len(), 2);
    assert!(
        !ws.ingestion
            .diagnostics
            .iter()
            .any(|d| d.kind == WorkspaceDiagnosticKind::MissingTarget)
    );
    assert!(ws.ingestion.coverage.complete);

    let mut unnamed_root = report.clone();
    unnamed_root.target.name = None;
    unnamed_root.dependency_gravity.clear();
    let ws_unnamed = ingest_workspace_reports(&[unnamed_root]);
    assert_eq!(ws_unnamed.ingestion.reports_accepted, 1);
    assert_eq!(ws_unnamed.packages.packages.len(), 1);
    assert_eq!(ws_unnamed.packages.packages[0].id, ".");

    let mut invalid = report;
    invalid.target = SurfaceTarget {
        name: None,
        boundary_type: String::new(),
        path: String::new(),
    };
    let ws_invalid = ingest_workspace_reports(&[invalid]);
    assert_eq!(ws_invalid.ingestion.reports_accepted, 0);
    assert_eq!(ws_invalid.ingestion.reports_rejected, 1);
    assert!(
        ws_invalid
            .ingestion
            .diagnostics
            .iter()
            .any(|d| d.kind == WorkspaceDiagnosticKind::MissingTarget)
    );
}

#[test]
fn strips_provenance_and_verified_from_conflict_observation_payloads() {
    let mut reports = three_package_surface_reports();
    let left_id = ConceptIdentity {
        file: "packages/core/src/order.ts".to_owned(),
        id: "packages/core/src/order.ts#Order".to_owned(),
        in_target: true,
        kind: ConceptSeedKind::Interface,
        name: "Order".to_owned(),
        package: "@acme/core".to_owned(),
    };
    let right_id = ConceptIdentity {
        file: "packages/service/src/order-service.ts".to_owned(),
        id: "packages/service/src/order-service.ts#OrderDto".to_owned(),
        in_target: false,
        kind: ConceptSeedKind::Interface,
        name: "OrderDto".to_owned(),
        package: "@acme/service".to_owned(),
    };

    let overlap_a = ConceptOverlapCandidate {
        assignability: None,
        bidirectional_conversion: false,
        conversions: Vec::new(),
        cross_package: true,
        dimensions: Vec::new(),
        distribution_context: None,
        evidence: Vec::new(),
        left: left_id.clone(),
        name: None,
        right: right_id.clone(),
        shapes: Vec::new(),
        structure: None,
        temporal_context: None,
        usage: None,
    };
    let mut overlap_b = overlap_a.clone();
    overlap_b.bidirectional_conversion = true;
    reports[0].concept_overlap.candidates.push(overlap_a);
    reports[1].concept_overlap.candidates.push(overlap_b);

    let make_coupling = |target: &str, co_change_commits: usize| {
        ChangeCouplingReport::Available(Box::new(ChangeCouplingReportData {
            target: target.to_owned(),
            history: ChangeCouplingHistory {
                commits_considered: 5,
                commits_excluded: 0,
                observed_file_pairs: 1,
                oversized: OversizedPolicySnapshot {
                    max_code_files_per_commit: 40,
                    config_sweep_min_packages: 5,
                },
                window_days: Some(365),
            },
            summary: ChangeCouplingSummary::default(),
            file_pairs: vec![FileChangeCouplingPair {
                left: "packages/core/src/order.ts".to_owned(),
                right: "packages/service/src/order-service.ts".to_owned(),
                left_commits: 5,
                right_commits: 5,
                co_change_commits,
                left_conditional: 0.8,
                right_conditional: 0.8,
                jaccard: 0.6,
                last_co_changed_at: None,
                static_relation: StaticRelation::RightToLeft,
                static_path: StaticPathRelation::Direct,
                context: CouplingContext::SourceSource,
                left_package: "@acme/core".to_owned(),
                right_package: "@acme/service".to_owned(),
                scope: CouplingScope::CrossPackage,
            }],
            package_pairs: Vec::new(),
            files: Vec::new(),
        }))
    };
    reports[0].change_coupling = make_coupling("@acme/core", 4);
    reports[1].change_coupling = make_coupling("@acme/service", 3);

    let make_finding = |mismatch: f64| MiscenteredConceptFinding {
        anchored: false,
        cautions: Vec::new(),
        concept: left_id.clone(),
        declared_home: DeclaredHome {
            anchored: false,
            anchor_reason: None,
            module: "packages/core/src/order.ts".to_owned(),
            package: "@acme/core".to_owned(),
        },
        evidence: Vec::new(),
        evidence_confidence: 0.8,
        gravity_families: Vec::new(),
        id: "finding:order".to_owned(),
        mismatch,
        observed_centers: Vec::new(),
        signal: MiscenteringSignal::ExternalGravity,
        summary: "miscentered".to_owned(),
        supporting_families: Vec::new(),
        weights: BTreeMap::new(),
    };
    reports[0]
        .recentering_candidates
        .miscentered
        .findings
        .push(make_finding(0.7));
    reports[1]
        .recentering_candidates
        .miscentered
        .findings
        .push(make_finding(0.9));

    let ws = ingest_workspace_reports(&reports);
    for entity in ["overlap", "coupling", "finding"] {
        let conflict = ws
            .ingestion
            .conflicts
            .iter()
            .find(|c| c.entity == entity)
            .unwrap_or_else(|| panic!("expected {entity} conflict"));
        for obs in &conflict.observations {
            let obj = obs
                .value
                .as_object()
                .expect("conflict observation value must be object");
            assert!(
                !obj.contains_key("provenance"),
                "{entity} conflict payload leaked provenance"
            );
            assert!(
                !obj.contains_key("verified"),
                "{entity} conflict payload leaked verified"
            );
        }
    }
}

#[test]
fn uses_dependency_gravity_population_for_unscoped_path_packages() {
    let mut reports = three_package_surface_reports();
    reports.truncate(2);
    let paths = ["packages/utils", "packages/app"];
    for (report, path) in reports.iter_mut().zip(paths) {
        report.target = SurfaceTarget {
            name: None,
            boundary_type: "package".to_owned(),
            path: path.to_owned(),
        };
        report.dependencies.incoming.clear();
        report.dependencies.outgoing.clear();
        report.dependencies.consumer_packages = 0;
        report.dependencies.dependency_packages = 0;
        report.boundary_interactions.incoming.clear();
        report.boundary_interactions.outgoing.clear();
        report.concept_inventory.families.clear();
        report.concept_overlap.candidates.clear();
        report.dependency_gravity.clear();
        report.dependency_gravity.insert(
            path.to_owned(),
            GravityMetrics {
                fan_in: 0,
                fan_out: 0,
                transitive_dependents: 0,
                transitive_dependencies: 0,
                dependent_reach: 0.0,
                dependency_reach: 0.0,
                upstream_depth: 0,
                downstream_depth: 0,
                cycle_member: false,
                cycle_size: 0,
            },
        );
        report.dependency_gravity_population = Some(2);
    }

    let ws = ingest_workspace_reports(&reports);
    assert_eq!(ws.ingestion.coverage.population, Some(2));
    assert!(ws.ingestion.coverage.complete);
}

#[test]
fn roleless_incoming_module_gravity_preserves_existing_stub() {
    let mut reports = three_package_surface_reports();
    let stub_module = "packages/service/src/order-service.ts";
    reports[1].module_gravity = vec![SurfaceModuleGravity {
        id: stub_module.to_owned(),
        role: None,
        file_kind: Some(FileKind::Source),
        fan_in: 9,
        fan_out: 4,
        transitive_dependencies: 5,
        transitive_dependents: 6,
    }];

    let ws = ingest_workspace_reports(&reports);
    let node = ws
        .graph
        .modules
        .iter()
        .find(|m| m.id == stub_module)
        .expect("stub module node");
    assert_eq!(node.role, None);
    assert_eq!(node.file_kind, Some(FileKind::Source));
    assert_eq!(
        node.gravity,
        Some(WorkspaceModuleGravity {
            fan_in: 9,
            fan_out: 4,
            transitive_dependencies: 5,
            transitive_dependents: 6,
        })
    );
    assert!(
        !ws.ingestion
            .conflicts
            .iter()
            .any(|c| c.entity == "module" && c.entity_id == stub_module)
    );

    let core_module = "packages/core/src/order.ts";
    let expected_role = reports[0].module_gravity[0].role;
    assert!(expected_role.is_some());
    let mut roleless_core = reports[0].module_gravity[0].clone();
    roleless_core.role = None;
    reports[1].module_gravity.push(roleless_core);

    let ws_preserve_role = ingest_workspace_reports(&reports);
    let core_node = ws_preserve_role
        .graph
        .modules
        .iter()
        .find(|m| m.id == core_module)
        .expect("core module node");
    assert_eq!(core_node.role, expected_role);
    assert_eq!(core_node.file_kind, Some(FileKind::Source));
    assert!(
        !ws_preserve_role
            .ingestion
            .conflicts
            .iter()
            .any(|c| c.entity == "module" && c.entity_id == core_module)
    );

    let conflicting_gravity = reports[1]
        .module_gravity
        .last_mut()
        .expect("roleless core gravity");
    conflicting_gravity.fan_in += 1;
    let ws_conflict = ingest_workspace_reports(&reports);
    assert!(
        ws_conflict
            .ingestion
            .conflicts
            .iter()
            .any(|c| c.entity == "module" && c.entity_id == core_module && c.field == "gravity")
    );
}

#[test]
fn dependency_edge_verification_compares_concrete_module_edges() {
    let mut reports = three_package_surface_reports();
    reports[1].dependencies.outgoing[0].modules[0].from_file =
        "packages/service/src/other-service.ts".to_owned();

    let ws = ingest_workspace_reports(&reports);
    let edge = ws
        .graph
        .dependency_edges
        .iter()
        .find(|e| e.from == "@acme/service" && e.to == "@acme/core")
        .expect("service to core edge");
    assert_eq!(edge.module_edges, 1);
    assert!(!edge.verified);
    assert!(ws.ingestion.conflicts.iter().any(|c| {
        c.entity == "dependencyEdge" && c.entity_id == edge.id && c.field == "moduleEdges"
    }));

    let mut reordered = three_package_surface_reports();
    let extra_edge = ModuleDependencyEdge {
        from_file: "packages/service/src/extra.ts".to_owned(),
        to_file: "packages/core/src/order.ts".to_owned(),
        type_only: Some(false),
    };
    reordered[0].dependencies.incoming[0]
        .module_edge_list
        .push(extra_edge.clone());
    reordered[1].dependencies.outgoing[0]
        .modules
        .insert(0, extra_edge);

    let ws_reordered = ingest_workspace_reports(&reordered);
    let verified_edge = ws_reordered
        .graph
        .dependency_edges
        .iter()
        .find(|e| e.from == "@acme/service" && e.to == "@acme/core")
        .expect("reordered service to core edge");
    assert_eq!(verified_edge.module_edges, 2);
    assert!(verified_edge.verified);
    assert!(
        !ws_reordered
            .ingestion
            .conflicts
            .iter()
            .any(|c| c.entity == "dependencyEdge" && c.entity_id == verified_edge.id)
    );
}

#[test]
fn role_bearing_owner_upgrades_package_after_earlier_roleless_gravity_record() {
    let mut reports = three_package_surface_reports();
    let owned_module = "packages/service/src/order-service.ts";
    let expected_owner_pkg = reports[1]
        .target
        .name
        .clone()
        .unwrap_or_else(|| reports[1].target.path.clone());
    let expected_role = reports[1]
        .module_gravity
        .iter()
        .find(|m| m.id == owned_module)
        .and_then(|m| m.role)
        .expect("service module has role");
    let mut roleless_from_earlier = reports[1]
        .module_gravity
        .iter()
        .find(|m| m.id == owned_module)
        .cloned()
        .expect("service module gravity");
    roleless_from_earlier.role = None;
    reports[0].module_gravity.push(roleless_from_earlier);

    let ws = ingest_workspace_reports(&reports);
    let module = ws
        .graph
        .modules
        .iter()
        .find(|m| m.id == owned_module)
        .expect("module present");
    assert_eq!(module.role, Some(expected_role));
    assert_eq!(module.package.as_deref(), Some(expected_owner_pkg.as_str()));
}
