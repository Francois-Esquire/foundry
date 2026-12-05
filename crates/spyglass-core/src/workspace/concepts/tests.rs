use super::*;
use crate::workspace::graph::analyze_workspace_graph_from_report;
use crate::workspace::ingest::{
    ingest_workspace_reports, test_fixtures::three_package_surface_reports,
};

#[test]
fn analyzes_cross_workspace_concept_propagation_and_concepts_index() {
    let ws = ingest_workspace_reports(&three_package_surface_reports());
    let graph = analyze_workspace_graph_from_report(&ws);
    let concepts = analyze_workspace_concepts(&ws, &graph);

    assert_eq!(concepts.summary.concepts, 1);
    assert_eq!(concepts.summary.authoritative, 1);
    assert_eq!(concepts.summary.cross_package, 1);
    assert_eq!(concepts.summary.downstream_implemented, 1);
    assert_eq!(concepts.summary.upstream_consumed, 1);

    let order = &concepts.concepts[0];
    assert_eq!(order.concept.name, "Order");
    assert_eq!(order.propagation, WorkspaceConceptPropagation::Upstream);
    assert!(
        order
            .shapes
            .contains(&WorkspaceConceptShape::DownstreamImplemented)
    );
    assert!(
        order
            .shapes
            .contains(&WorkspaceConceptShape::UpstreamConsumed)
    );
    assert_eq!(order.span.layer_span, Some(2));
    assert!(!concepts.directions.is_empty());
    assert_eq!(concepts.package_roles.len(), 3);

    let index = build_concepts_index(&concepts);
    assert_eq!(index.schema_version, DATASET_SCHEMA_VERSION);
    assert_eq!(index.concepts.len(), 1);
    assert_eq!(index.concepts[0].name, "Order");
    assert_eq!(index.concepts[0].package, "@acme/core");
}

#[test]
fn build_concepts_index_uses_js_locale_compare_order() {
    let ws = ingest_workspace_reports(&three_package_surface_reports());
    let graph = analyze_workspace_graph_from_report(&ws);
    let mut intel = analyze_workspace_concepts(&ws, &graph);
    let base = intel.concepts[0].clone();

    let mut tile = base.clone();
    tile.concept.id = "apps/a/src/index.ts#Tile".to_owned();
    tile.concept.name = "Tile".to_owned();

    let mut describe = base.clone();
    describe.concept.id = "apps/a/src/index.ts#describe".to_owned();
    describe.concept.name = "describe".to_owned();

    let mut dash = base.clone();
    dash.concept.id = "apps/a/src/a-b.ts#Item".to_owned();
    dash.concept.name = "Item".to_owned();

    let mut under = base;
    under.concept.id = "apps/a/src/a_b.ts#Item".to_owned();
    under.concept.name = "Item".to_owned();

    intel.concepts = vec![tile, dash, describe, under];
    let index = build_concepts_index(&intel);
    let ids: Vec<&str> = index.concepts.iter().map(|c| c.id.as_str()).collect();
    assert_eq!(
        ids,
        vec![
            "apps/a/src/a_b.ts#Item",
            "apps/a/src/a-b.ts#Item",
            "apps/a/src/index.ts#describe",
            "apps/a/src/index.ts#Tile",
        ]
    );
}

#[test]
fn handles_empty_workspace_and_single_package_local_concept() {
    let empty_ws = ingest_workspace_reports(&[]);
    let empty_graph = analyze_workspace_graph_from_report(&empty_ws);
    let empty_concepts = analyze_workspace_concepts(&empty_ws, &empty_graph);
    assert_eq!(empty_concepts.summary.concepts, 0);
    assert!(empty_concepts.concepts.is_empty());
    assert!(empty_concepts.directions.is_empty());
    assert!(empty_concepts.boundaries.is_empty());

    let mut single_report = three_package_surface_reports().remove(0);
    single_report.dependencies.incoming.clear();
    single_report.dependencies.outgoing.clear();
    single_report.dependencies.consumer_packages = 0;
    single_report.dependencies.dependency_packages = 0;
    single_report.boundary_interactions.incoming.clear();
    single_report.boundary_interactions.outgoing.clear();
    single_report.dependency_gravity_population = Some(1);
    single_report
        .dependency_gravity
        .retain(|k, _| k == "@acme/core");
    for fam in &mut single_report.concept_inventory.families {
        fam.distribution.packages.retain(|p| p == "@acme/core");
        fam.representations.retain(|r| r.package == "@acme/core");
        fam.evidence.retain(|e| e.package == "@acme/core");
        if let Some(dist) = fam.distribution_analysis.as_mut() {
            dist.packages.retain(|p| p.package == "@acme/core");
            dist.references
                .by_package
                .retain(|p| p.package == "@acme/core");
            dist.representations
                .packages
                .retain(|p| p.package == "@acme/core");
        }
    }
    single_report.concept_overlap.candidates.clear();
    for c in &mut single_report.concept_ownership.concepts {
        c.candidates.retain(|p| p.package == "@acme/core");
        c.behavior.by_package.retain(|p| p.package == "@acme/core");
        c.behavior
            .participants
            .retain(|p| p.package == "@acme/core");
        c.center.implementations.retain(|p| p == "@acme/core");
        if c.center.behavior.as_deref() != Some("@acme/core") {
            c.center.behavior = Some("@acme/core".to_owned());
        }
    }
    for c in &mut single_report.concept_behavioral_locality.concepts {
        c.behavior.by_package.retain(|p| p.package == "@acme/core");
        c.behavior.by_module.retain(|m| m.package == "@acme/core");
    }
    let single_ws = ingest_workspace_reports(&[single_report]);
    let single_graph = analyze_workspace_graph_from_report(&single_ws);
    let single_concepts = analyze_workspace_concepts(&single_ws, &single_graph);
    assert_eq!(single_concepts.summary.concepts, 1);
    let local = &single_concepts.concepts[0];
    assert!(local.shapes.contains(&WorkspaceConceptShape::Local));
    assert_eq!(local.propagation, WorkspaceConceptPropagation::SameLayer);
    assert_eq!(single_concepts.summary.local, 1);
}

#[test]
fn unknown_role_packages_report_unmeasured_propagation() {
    let mut reports = three_package_surface_reports();
    let mut core_only = reports.remove(0);
    core_only.dependencies.incoming.clear();
    core_only.dependencies.outgoing.clear();
    core_only.dependencies.consumer_packages = 0;
    core_only.dependencies.dependency_packages = 0;
    core_only.boundary_interactions.incoming.clear();
    core_only.boundary_interactions.outgoing.clear();
    core_only.concept_overlap.candidates.clear();
    core_only.dependency_gravity_population = Some(1);
    core_only
        .dependency_gravity
        .retain(|k, _| k == "@acme/core");

    let ws_unknown = ingest_workspace_reports(&[core_only.clone()]);
    let graph_unknown = analyze_workspace_graph_from_report(&ws_unknown);
    let concepts_unknown = analyze_workspace_concepts(&ws_unknown, &graph_unknown);
    assert_eq!(concepts_unknown.concepts.len(), 1);
    let unknown_order = &concepts_unknown.concepts[0];
    assert!(
        unknown_order
            .topology
            .unknown_packages
            .contains(&"@acme/service".to_owned())
    );
    assert!(unknown_order.topology.paths.is_empty());
    assert_eq!(
        unknown_order.propagation,
        WorkspaceConceptPropagation::Unmeasured
    );

    let mut isolated_svc = reports.remove(0);
    isolated_svc.dependencies.incoming.clear();
    isolated_svc.dependencies.outgoing.clear();
    isolated_svc.dependencies.consumer_packages = 0;
    isolated_svc.dependencies.dependency_packages = 0;
    isolated_svc.boundary_interactions.incoming.clear();
    isolated_svc.boundary_interactions.outgoing.clear();
    isolated_svc.concept_overlap.candidates.clear();
    isolated_svc.dependency_gravity_population = Some(2);
    isolated_svc
        .dependency_gravity
        .retain(|k, _| k == "@acme/service");
    core_only.dependency_gravity_population = Some(2);

    let ws_disconnected = ingest_workspace_reports(&[core_only, isolated_svc]);
    let graph_disconnected = analyze_workspace_graph_from_report(&ws_disconnected);
    let concepts_disconnected = analyze_workspace_concepts(&ws_disconnected, &graph_disconnected);
    assert_eq!(concepts_disconnected.concepts.len(), 1);
    let disconnected_order = &concepts_disconnected.concepts[0];
    assert!(
        disconnected_order
            .topology
            .disconnected_packages
            .contains(&"@acme/service".to_owned())
    );
    assert_eq!(
        disconnected_order.propagation,
        WorkspaceConceptPropagation::Disconnected
    );
}
