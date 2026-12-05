use super::*;
use crate::config::policy::WorkspaceGraphPolicy;
use crate::workspace::concepts::build_concepts_index;
use crate::workspace::ingest::{
    ingest_workspace_reports, test_fixtures::three_package_surface_reports,
};
use crate::workspace::intelligence::analyze_workspace_intelligence;

#[test]
fn builds_all_nine_workspace_projections_per_package_projections_and_concepts_index() {
    let ws = ingest_workspace_reports(&three_package_surface_reports());
    let intel = analyze_workspace_intelligence(&ws, &WorkspaceGraphPolicy::default());
    let projections = build_all_projections(&ws, &intel);

    assert_eq!(
        projections.manifest.projection_schema_version,
        WORKSPACE_PROJECTION_SCHEMA_VERSION
    );
    assert_eq!(projections.manifest.workspace_schema_version, 7);
    assert_eq!(projections.manifest.presets.len(), 9);
    assert_eq!(projections.manifest.matrices.len(), 4);

    assert_eq!(projections.overview.workspace.packages, 3);
    assert_eq!(projections.overview.workspace.analyzed_packages, 3);
    assert_eq!(projections.overview.workspace.concepts, 1);
    assert_eq!(projections.overview.topology.max_depth, 2);

    assert_eq!(projections.package_roles.id, "package-concept-roles");
    assert!(!projections.package_roles.rows.is_empty());

    assert!(!projections.directions.directions.is_empty());

    assert_eq!(projections.boundaries.id, "boundary-concept-load:concepts");

    assert_eq!(
        projections.dependency_graph.metadata.preset,
        WorkspaceGraphPreset::DependencyTopology
    );
    assert_eq!(projections.dependency_graph.nodes.len(), 3);
    assert_eq!(projections.dependency_graph.edges.len(), 2);

    assert_eq!(
        projections.implementation_flow.metadata.preset,
        WorkspaceGraphPreset::ImplementationFlow
    );
    assert_eq!(projections.implementation_flow.edges.len(), 1);

    assert_eq!(
        projections.behavior_flow.metadata.preset,
        WorkspaceGraphPreset::BehaviorFlow
    );

    assert!(!projections.patterns.is_empty());

    assert_eq!(projections.packages.len(), 3);
    let core_proj = &projections.packages["@acme/core"];
    assert!(core_proj.analyzed);
    assert!(core_proj.anchored);
    assert_eq!(core_proj.concepts.declared, 1);
    assert!(!core_proj.outgoing_directions.is_empty());

    let ctx = create_projection_context(&ws, &intel);
    let order_id = "packages/core/src/order.ts#Order";
    let concept_proj =
        project_workspace_concept(&ctx, order_id, ProjectionDetail::Evidence).unwrap();
    assert_eq!(concept_proj.concept.name, "Order");
    assert!(concept_proj.evidence_refs.is_some());
    let concept_graph = project_concept_graph(&ctx, order_id).unwrap();
    assert!(concept_graph.nodes.len() >= 2);

    let boundary_proj =
        project_workspace_boundary(&ctx, "@acme/service→@acme/core", ProjectionDetail::Evidence)
            .unwrap();
    assert!(boundary_proj.verified);
    assert!(boundary_proj.evidence_refs.is_some());

    let resolved = resolve_workspace_entity(&ctx, "core", Some(ProjectionEntityKind::Package));
    assert!(matches!(
        resolved,
        WorkspaceEntityResolution::Resolved { .. }
    ));

    let ranked = rank_workspace(
        &ctx,
        WorkspaceRankQuery::Packages {
            metric: PackageRankMetric::DeclaredConcepts,
            limit: Some(5),
        },
    );
    assert_eq!(ranked.entries[0].id, "@acme/core");

    let concepts_index = build_concepts_index(&intel.concepts);
    assert_eq!(concepts_index.concepts.len(), 1);
    assert_eq!(concepts_index.schema_version, 5);

    let json = serde_json::to_value(&projections).expect("serialize WorkspaceProjections");
    for key in [
        "manifest",
        "overview",
        "packageRoles",
        "directions",
        "boundaries",
        "dependencyGraph",
        "implementationFlow",
        "behaviorFlow",
        "patterns",
        "packages",
    ] {
        assert!(json.get(key).is_some(), "missing projection key {key}");
    }
}

#[test]
fn review_dominating_kinds_are_sorted_by_wire_string() {
    use crate::concepts::recentering::{
        ArchitecturalReviewDisposition, DominatedScenario, RecenteringScenarioKind,
        ScenarioEvidenceConfidence, ScenarioStatus,
    };
    use crate::workspace::ingest::{
        WorkspaceArchitecturalReview, WorkspaceProvenance, WorkspaceRecenteringScenario,
    };

    let mut ws = ingest_workspace_reports(&three_package_surface_reports());
    let concept_id = "packages/core/src/order.ts#Order".to_owned();
    let finding_id = "finding-order".to_owned();
    ws.architecture.recentering.scenarios.extend([
        WorkspaceRecenteringScenario {
            concept_id: concept_id.clone(),
            confidence: ScenarioEvidenceConfidence::Strong,
            constraints: Vec::new(),
            finding_id: finding_id.clone(),
            id: "s-sem".to_owned(),
            kind: RecenteringScenarioKind::RehomeSemanticCenter,
            proposed_center: "@acme/service".to_owned(),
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
            id: "s-beh".to_owned(),
            kind: RecenteringScenarioKind::RehomeBehavior,
            proposed_center: "@acme/service".to_owned(),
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
            id: "s-cons".to_owned(),
            kind: RecenteringScenarioKind::ConsolidateBehavior,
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
            concept_id: concept_id.clone(),
            disposition: ArchitecturalReviewDisposition::CredibleAlternative,
            dominated: vec![
                DominatedScenario {
                    dimensions: Vec::new(),
                    dominated_by: "s-sem".to_owned(),
                    evidence: Vec::new(),
                    scenario_id: "s-base".to_owned(),
                },
                DominatedScenario {
                    dimensions: Vec::new(),
                    dominated_by: "s-beh".to_owned(),
                    evidence: Vec::new(),
                    scenario_id: "s-base".to_owned(),
                },
                DominatedScenario {
                    dimensions: Vec::new(),
                    dominated_by: "s-cons".to_owned(),
                    evidence: Vec::new(),
                    scenario_id: "s-base".to_owned(),
                },
            ],
            finding_id,
            invalid: Vec::new(),
            provenance: WorkspaceProvenance {
                observed_by: vec!["@acme/core".to_owned()],
            },
            resolved: true,
            scenarios: Vec::new(),
            unresolved: Vec::new(),
            viable: Vec::new(),
        });

    let intel = analyze_workspace_intelligence(&ws, &WorkspaceGraphPolicy::default());
    let ctx = create_projection_context(&ws, &intel);
    let rev = project_workspace_review(&ctx, &concept_id).unwrap();
    assert_eq!(
        rev.dominating_kinds,
        vec![
            RecenteringScenarioKind::ConsolidateBehavior,
            RecenteringScenarioKind::RehomeBehavior,
            RecenteringScenarioKind::RehomeSemanticCenter,
        ]
    );
}

#[test]
fn build_all_projections_omits_unanalyzed_mentioned_packages() {
    use crate::workspace::ingest::{WorkspacePackage, WorkspaceProvenance};

    let mut ws = ingest_workspace_reports(&three_package_surface_reports());
    ws.packages.packages.push(WorkspacePackage {
        analyzed: false,
        anchored: false,
        anchor_reason: None,
        gravity: None,
        id: "@acme/foreign".to_owned(),
        name: "@acme/foreign".to_owned(),
        path: None,
        provenance: WorkspaceProvenance {
            observed_by: vec!["@acme/app".to_owned()],
        },
        surface: None,
    });
    let intel = analyze_workspace_intelligence(&ws, &WorkspaceGraphPolicy::default());
    let projections = build_all_projections(&ws, &intel);
    assert!(projections.packages.contains_key("@acme/core"));
    assert!(!projections.packages.contains_key("@acme/foreign"));
}

#[test]
fn overview_limitations_deduplicate_preserving_first_slot_and_last_value() {
    use crate::workspace::concepts::{
        WorkspaceConceptIntelligenceCaution, WorkspaceConceptIntelligenceCautionKind,
    };
    use crate::workspace::patterns::{WorkspacePatternCaution, WorkspacePatternCautionKind};

    let ws = ingest_workspace_reports(&three_package_surface_reports());
    let mut intel = analyze_workspace_intelligence(&ws, &WorkspaceGraphPolicy::default());
    intel
        .concepts
        .cautions
        .push(WorkspaceConceptIntelligenceCaution {
            detail: "shared-detail".to_owned(),
            entities: vec!["first".to_owned()],
            kind: WorkspaceConceptIntelligenceCautionKind::PartialCoverage,
        });
    intel.patterns.cautions.push(WorkspacePatternCaution {
        detail: "other-detail".to_owned(),
        entities: vec!["middle".to_owned()],
        kind: WorkspacePatternCautionKind::LowerBoundSupport,
    });
    intel.patterns.cautions.push(WorkspacePatternCaution {
        detail: "shared-detail".to_owned(),
        entities: vec!["last".to_owned()],
        kind: WorkspacePatternCautionKind::PartialCoverage,
    });

    let ctx = create_projection_context(&ws, &intel);
    let overview = project_workspace_overview(&ctx);
    let matching: Vec<(usize, &WorkspaceLimitationProjection)> = overview
        .limitations
        .iter()
        .enumerate()
        .filter(|(_, l)| l.detail == "shared-detail" || l.detail == "other-detail")
        .collect();
    assert_eq!(matching.len(), 2);
    assert_eq!(matching[0].1.detail, "shared-detail");
    assert_eq!(matching[0].1.entities, vec!["last".to_owned()]);
    assert_eq!(matching[1].1.detail, "other-detail");
}

#[test]
fn concept_graph_option_option_roundtrips_and_short_id_handles_empty_scope() {
    let node_null = ConceptGraphNode {
        focus: false,
        id: "@acme/x".to_owned(),
        kind: ConceptGraphNodeKind::Package,
        label: "x".to_owned(),
        layer: Some(None),
        package: None,
    };
    let node_json = serde_json::to_string(&node_null).unwrap();
    assert!(node_json.contains("\"layer\":null"));
    let node_back: ConceptGraphNode = serde_json::from_str(&node_json).unwrap();
    assert_eq!(node_back.layer, Some(None));

    let node_absent = ConceptGraphNode {
        focus: true,
        id: "c#A".to_owned(),
        kind: ConceptGraphNodeKind::Concept,
        label: "A".to_owned(),
        layer: None,
        package: Some("@acme/x".to_owned()),
    };
    let absent_json = serde_json::to_string(&node_absent).unwrap();
    assert!(!absent_json.contains("\"layer\""));
    let absent_back: ConceptGraphNode = serde_json::from_str(&absent_json).unwrap();
    assert_eq!(absent_back.layer, None);

    let edge_null = ConceptGraphEdge {
        conversion: None,
        from: "@acme/a".to_owned(),
        id: "dependency:@acme/a→@acme/b".to_owned(),
        import_sites: Some(None),
        kind: ConceptGraphEdgeKind::Dependency,
        module_edges: Some(1),
        shapes: None,
        to: "@acme/b".to_owned(),
    };
    let edge_json = serde_json::to_string(&edge_null).unwrap();
    assert!(edge_json.contains("\"importSites\":null"));
    let edge_back: ConceptGraphEdge = serde_json::from_str(&edge_json).unwrap();
    assert_eq!(edge_back.import_sites, Some(None));

    assert_eq!(super::context::short_id("@/foo"), "@/foo");
    assert_eq!(super::context::short_id("@acme/foo"), "foo");
}

#[test]
fn rank_search_and_resolve_cover_zero_import_sites_and_all_resolutions() {
    let mut ws = ingest_workspace_reports(&three_package_surface_reports());
    if let Some(first_boundary) = ws.boundaries.boundaries.first_mut() {
        first_boundary.import_sites = 0;
    }
    let intel = analyze_workspace_intelligence(&ws, &WorkspaceGraphPolicy::default());
    let mut ctx = create_projection_context(&ws, &intel);

    let ranked = rank_workspace(
        &ctx,
        WorkspaceRankQuery::Boundaries {
            metric: BoundaryRankMetric::ConceptsPerImportSite,
            limit: None,
        },
    );
    assert!(
        ranked
            .entries
            .iter()
            .all(|e| e.value.is_finite() && e.value > 0.0)
    );

    let search = search_workspace(
        &ctx,
        "order",
        WorkspaceSearchMode::Contains,
        Some(&[ProjectionEntityKind::Concept]),
    );
    assert_eq!(search.matches.len(), 1);
    assert_eq!(search.matches[0].name, "Order");

    assert!(matches!(
        resolve_workspace_entity(&ctx, "@acme/core", Some(ProjectionEntityKind::Package)),
        WorkspaceEntityResolution::Resolved { .. }
    ));
    assert!(matches!(
        resolve_workspace_entity(&ctx, "does-not-exist", None),
        WorkspaceEntityResolution::NotFound
    ));

    ctx.index.entities.push(WorkspaceQueryEntity {
        aliases: None,
        id: "dup-1".to_owned(),
        kind: ProjectionEntityKind::Concept,
        name: "Ambig".to_owned(),
        package: Some("@acme/core".to_owned()),
    });
    ctx.index.entities.push(WorkspaceQueryEntity {
        aliases: None,
        id: "dup-2".to_owned(),
        kind: ProjectionEntityKind::Concept,
        name: "Ambig".to_owned(),
        package: Some("@acme/service".to_owned()),
    });
    assert!(matches!(
        resolve_workspace_entity(&ctx, "Ambig", Some(ProjectionEntityKind::Concept)),
        WorkspaceEntityResolution::Ambiguous { candidates } if candidates.len() == 2
    ));
}
