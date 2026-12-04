use crate::config::policy::WorkspaceGraphPolicy;
use crate::surface::gravity::DirectedGraph;
use crate::workspace::edge_id;
use crate::workspace::ingest::{
    WORKSPACE_SCHEMA_VERSION, WorkspaceArchitectureIndex, WorkspaceBoundaryIndex,
    WorkspaceConceptIndex, WorkspaceCoverage, WorkspaceDependencyEdge, WorkspaceEvolutionIndex,
    WorkspaceGraph, WorkspaceGraphNode, WorkspaceIdentity, WorkspaceIngestionDiagnostics,
    WorkspacePackageIndex, WorkspaceProvenance, WorkspaceReport, ingest_workspace_reports,
    test_fixtures::three_package_surface_reports,
};

use super::algorithms::{IndexedGraph, find_corridors};
use super::{
    WorkspaceGraphCertainty, WorkspaceGraphEvidenceKind, analyze_workspace_graph_from_report,
    analyze_workspace_graph_from_report_with_policy,
};

fn synthetic_workspace(packages: &[&str], edges: &[(&str, &str)]) -> WorkspaceReport {
    WorkspaceReport {
        architecture: WorkspaceArchitectureIndex::default(),
        boundaries: WorkspaceBoundaryIndex::default(),
        concepts: WorkspaceConceptIndex::default(),
        evolution: WorkspaceEvolutionIndex::default(),
        graph: WorkspaceGraph {
            dependency_edges: edges
                .iter()
                .map(|&(from, to)| WorkspaceDependencyEdge {
                    from: from.to_owned(),
                    id: edge_id(from, to),
                    module_edges: 1,
                    provenance: WorkspaceProvenance::default(),
                    to: to.to_owned(),
                    verified: true,
                })
                .collect(),
            module_edges: Vec::new(),
            modules: Vec::new(),
            packages: packages
                .iter()
                .map(|&pkg| WorkspaceGraphNode {
                    analyzed: true,
                    anchored: false,
                    package: pkg.to_owned(),
                    provenance: WorkspaceProvenance::default(),
                })
                .collect(),
        },
        ingestion: WorkspaceIngestionDiagnostics {
            coverage: WorkspaceCoverage {
                complete: true,
                missing_packages: Vec::new(),
                packages_analyzed: packages.len(),
                packages_known: packages.len(),
                population: Some(packages.len()),
            },
            ..WorkspaceIngestionDiagnostics::default()
        },
        intelligence: None,
        packages: WorkspacePackageIndex::default(),
        sources: Vec::new(),
        workspace: WorkspaceIdentity {
            package_count: packages.len(),
            report_count: packages.len(),
            root: None,
        },
        workspace_schema_version: WORKSPACE_SCHEMA_VERSION,
    }
}

#[test]
fn finds_maximally_pruned_corridors_and_analyzes_from_report() {
    let graph = DirectedGraph::new(["a", "b", "c", "d"], [("a", "b"), ("b", "c"), ("c", "d")]);
    let ig = IndexedGraph::from_directed(&graph);
    let (corridors, _capped) = find_corridors(&graph.nodes, &ig, &WorkspaceGraphPolicy::default());
    let ids: Vec<&str> = corridors.iter().map(|c| c.id.as_str()).collect();
    assert_eq!(ids, vec!["a→b→c", "b→c→d"]);
    assert!(corridors.iter().all(|c| c.support == 2 && c.length == 2));

    let ws = ingest_workspace_reports(&three_package_surface_reports());
    let analysis = analyze_workspace_graph_from_report(&ws);
    assert_eq!(analysis.certainty, WorkspaceGraphCertainty::Complete);
    assert_eq!(analysis.summary.packages, 3);
    assert_eq!(analysis.summary.package_edges, 2);
    assert_eq!(analysis.summary.max_package_depth, 2);
    assert_eq!(analysis.seams.len(), 2);
    assert_eq!(
        analysis.reachability.longest_package_chains,
        vec![vec!["@acme/app", "@acme/service", "@acme/core"]]
    );
}

#[test]
fn bidirectional_two_cycle_is_not_weak_bridge_or_component_seam() {
    let ws = synthetic_workspace(
        &["a", "b", "u", "v"],
        &[("a", "u"), ("u", "v"), ("v", "u"), ("v", "b")],
    );
    let analysis = analyze_workspace_graph_from_report(&ws);
    let uv = analysis
        .edges
        .iter()
        .find(|e| e.from == "u" && e.to == "v")
        .expect("u→v edge");
    assert!(!uv.weak_bridge);
    assert_eq!(uv.separates, None);

    let vu = analysis
        .edges
        .iter()
        .find(|e| e.from == "v" && e.to == "u")
        .expect("v→u edge");
    assert!(!vu.weak_bridge);
    assert_eq!(vu.separates, None);

    let uv_seam = analysis
        .seams
        .iter()
        .find(|seam| seam.id == "u→v")
        .expect("u→v seam via severed pairs");
    assert!(!uv_seam.weak_bridge);
    assert!(
        !uv_seam
            .evidence
            .iter()
            .any(|ev| ev.kind == WorkspaceGraphEvidenceKind::Component)
    );
    assert!(analysis.seams.iter().all(|seam| seam.id != "v→u"));
}

#[test]
fn condensation_label_matches_ts_when_kosaraju_seed_differs_from_min_member() {
    let ws = synthetic_workspace(&["a", "b", "c"], &[("a", "c"), ("b", "c"), ("c", "b")]);
    let analysis = analyze_workspace_graph_from_report(&ws);
    assert_eq!(
        analysis.reachability.longest_package_chains,
        vec![vec!["a".to_owned(), "c".to_owned()]]
    );
}

#[test]
fn handles_empty_workspace_and_respects_top_packages_policy() {
    let empty = synthetic_workspace(&[], &[]);
    let empty_analysis = analyze_workspace_graph_from_report(&empty);
    assert_eq!(empty_analysis.summary.packages, 0);
    assert_eq!(empty_analysis.summary.package_edges, 0);
    assert_eq!(empty_analysis.topology.package_density, None);
    assert!(empty_analysis.packages.is_empty());
    assert!(empty_analysis.seams.is_empty());

    let ws = ingest_workspace_reports(&three_package_surface_reports());
    let policy = WorkspaceGraphPolicy {
        top_packages: 1,
        ..WorkspaceGraphPolicy::default()
    };
    let analysis = analyze_workspace_graph_from_report_with_policy(&ws, &policy);
    assert_eq!(analysis.centers.high_fan_in_packages.len(), 1);
    assert_eq!(analysis.centers.high_fan_out_packages.len(), 1);
    assert_eq!(analysis.centers.high_dependency_reach_packages.len(), 1);
    assert_eq!(analysis.centers.high_dependent_reach_packages.len(), 1);
}
