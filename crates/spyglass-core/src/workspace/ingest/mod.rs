mod fingerprint;
mod ledger;
mod merge_architecture;
mod merge_boundaries;
mod merge_concepts;
mod merge_evolution;
mod merge_graph;
mod merge_package;
mod types;

#[cfg(test)]
pub(crate) mod fixtures;
#[cfg(test)]
mod tests;

use std::collections::BTreeMap;

use rustc_hash::FxHashMap;

use crate::ordering::sorted_unique;
use crate::surface::report::SurfaceReport;

use fingerprint::{history_of, package_id_of, validate_and_deduplicate_reports, window_id_of};
use ledger::{Ledger, Tables, collect_table_metrics, materialize};
use merge_architecture::{merge_architecture, resolve_recentering_references};
use merge_boundaries::merge_boundaries;
use merge_concepts::merge_concepts;
use merge_evolution::merge_evolution;
use merge_graph::merge_graph;
use merge_package::{compute_coverage, merge_package};

pub use fingerprint::report_fingerprint;
#[cfg(test)]
pub(crate) use fixtures as test_fixtures;
pub use types::{
    SUPPORTED_PACKAGE_SCHEMAS, ScenarioConstraintKind, WORKSPACE_SCHEMA_VERSION,
    WorkspaceArchitecturalReview, WorkspaceArchitectureIndex, WorkspaceBoundary,
    WorkspaceBoundaryBreadth, WorkspaceBoundaryIndex, WorkspaceBoundaryPerspective,
    WorkspaceBoundaryPerspectives, WorkspaceBoundaryPressure, WorkspaceBoundarySymbols,
    WorkspaceBoundaryUsage, WorkspaceChurnObservation, WorkspaceConcept, WorkspaceConceptAnalysis,
    WorkspaceConceptBehaviorPackage, WorkspaceConceptDistribution, WorkspaceConceptEvolution,
    WorkspaceConceptIndex, WorkspaceConceptLocality, WorkspaceConceptObservation,
    WorkspaceConceptObservationRole, WorkspaceConceptOverlap, WorkspaceConceptOwnership,
    WorkspaceConceptPackageRepresentations, WorkspaceConceptParticipation,
    WorkspaceConceptRecentering, WorkspaceConceptRepresentations, WorkspaceConflict,
    WorkspaceConflictObservation, WorkspaceConflictResolution, WorkspaceCouplingPair,
    WorkspaceCoverage, WorkspaceDependencyEdge, WorkspaceDiagnostic, WorkspaceDiagnosticKind,
    WorkspaceEntityKind, WorkspaceEvolutionIndex, WorkspaceEvolutionaryPressure,
    WorkspaceFileChurn, WorkspaceGraph, WorkspaceGraphNode, WorkspaceHistoryWindow,
    WorkspaceHotspot, WorkspaceIdentity, WorkspaceIngestOptions, WorkspaceIngestionDiagnostics,
    WorkspaceModuleEdge, WorkspaceModuleGravity, WorkspaceModuleNode, WorkspaceObservationDensity,
    WorkspaceObservedCenter, WorkspacePackage, WorkspacePackageArchitecture,
    WorkspacePackageCoupling, WorkspacePackageGravity, WorkspacePackageIndex,
    WorkspacePackageRadius, WorkspacePackageSurface, WorkspaceProvenance,
    WorkspaceRecenteringFinding, WorkspaceRecenteringIndex, WorkspaceRecenteringScenario,
    WorkspaceReport, WorkspaceReportSource, WorkspaceReviewUnresolved, WorkspaceReviewedScenario,
    WorkspaceScenarioImpact, WorkspaceSourceProvenance,
};

struct IngestOutcome {
    tables: Tables,
    ledger: Ledger,
    sources: Vec<WorkspaceReportSource>,
    coverage: WorkspaceCoverage,
    reports_received: usize,
    report_count: usize,
    reports_rejected: usize,
    duplicates: usize,
    root: Option<String>,
}

#[must_use]
pub fn ingest_workspace_reports(reports: &[SurfaceReport]) -> WorkspaceReport {
    ingest_workspace_reports_with_options(reports, &WorkspaceIngestOptions::default())
}

#[must_use]
pub fn ingest_workspace_reports_with_options(
    inputs: &[SurfaceReport],
    options: &WorkspaceIngestOptions,
) -> WorkspaceReport {
    let supported = options
        .supported_schemas
        .as_deref()
        .unwrap_or(SUPPORTED_PACKAGE_SCHEMAS);
    let mut ledger = Ledger::default();
    let validated = validate_and_deduplicate_reports(inputs, supported, &mut ledger);
    let reports = validated.reports;
    let mut sources = validated.sources;

    let mut tables = Tables::new();
    let mut paths: Vec<(String, String)> = reports
        .iter()
        .map(|r| (package_id_of(r), r.target.path.clone()))
        .collect();
    paths.sort_by(|a, b| b.1.len().cmp(&a.1.len()).then_with(|| a.0.cmp(&b.0)));

    let package_of = |file: &str| -> Option<String> {
        paths
            .iter()
            .find(|(_, path)| {
                if path.is_empty() {
                    !file.is_empty()
                } else {
                    file == path
                        || (file.starts_with(path.as_str())
                            && file.as_bytes().get(path.len()) == Some(&b'/'))
                }
            })
            .map(|(id, _)| id.clone())
    };

    for report in &reports {
        let self_pkg = merge_package(&mut tables, &mut ledger, report);
        let window_id = window_id_of(history_of(report).as_ref());
        merge_graph(&mut tables, &mut ledger, report, &self_pkg);
        merge_boundaries(&mut tables, &mut ledger, report, &self_pkg);
        merge_concepts(&mut tables, &mut ledger, report, &self_pkg);
        merge_evolution(
            &mut tables,
            &mut ledger,
            report,
            &self_pkg,
            &window_id,
            &package_of,
        );
        merge_architecture(&mut tables, &mut ledger, report, &self_pkg);
    }

    resolve_recentering_references(&mut tables, &mut ledger);
    let coverage = compute_coverage(&reports, &sources, &tables, options, &mut ledger);
    sources.sort_by(|a, b| a.package.cmp(&b.package));

    materialize_workspace_report(IngestOutcome {
        tables,
        ledger,
        sources,
        coverage,
        reports_received: inputs.len(),
        report_count: reports.len(),
        reports_rejected: validated.rejected,
        duplicates: validated.duplicates,
        root: options.root.clone(),
    })
}

fn materialize_workspace_report(outcome: IngestOutcome) -> WorkspaceReport {
    let IngestOutcome {
        tables: t,
        ledger,
        sources,
        coverage,
        reports_received,
        report_count,
        reports_rejected,
        duplicates,
        root,
    } = outcome;

    let mut overlaps_by_concept: FxHashMap<String, Vec<String>> = FxHashMap::default();
    for (id, obs) in &t.overlaps.entries {
        overlaps_by_concept
            .entry(obs.value.left.id.clone())
            .or_default()
            .push(id.clone());
        overlaps_by_concept
            .entry(obs.value.right.id.clone())
            .or_default()
            .push(id.clone());
    }

    let mut metrics = collect_table_metrics(&t, &ledger);

    let packages = materialize(t.packages, |p, prov| p.provenance = prov);
    metrics
        .naive
        .insert(WorkspaceEntityKind::Package, packages.len());

    let graph_nodes: Vec<WorkspaceGraphNode> = packages
        .iter()
        .map(|p| WorkspaceGraphNode {
            analyzed: p.analyzed,
            anchored: p.anchored,
            package: p.id.clone(),
            provenance: p.provenance.clone(),
        })
        .collect();

    let mut concepts = materialize(t.concepts, |c, prov| c.provenance = prov);
    for concept in &mut concepts {
        let mut seen_obs: BTreeMap<
            (String, WorkspaceConceptObservationRole),
            WorkspaceConceptObservation,
        > = BTreeMap::new();
        for obs in concept.observations.drain(..) {
            seen_obs.insert((obs.source.clone(), obs.role), obs);
        }
        concept.observations = seen_obs.into_values().collect();
        concept.overlaps = overlaps_by_concept
            .remove(&concept.id)
            .map(sorted_unique)
            .unwrap_or_default();
    }

    let mut by_package: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for concept in &concepts {
        by_package
            .entry(concept.package.clone())
            .or_default()
            .push(concept.id.clone());
    }

    let mut churn = materialize(t.churn, |c, prov| c.provenance = prov);
    for file in &mut churn {
        file.observations.sort_by(|a, b| a.source.cmp(&b.source));
    }

    let mut conflicts = ledger.conflicts;
    conflicts.sort_by(|a, b| {
        a.entity
            .cmp(&b.entity)
            .then_with(|| a.entity_id.cmp(&b.entity_id))
            .then_with(|| a.field.cmp(&b.field))
    });

    let mut diagnostics = ledger.diagnostics;
    diagnostics.sort_by(|a, b| {
        a.kind
            .cmp(&b.kind)
            .then_with(|| {
                a.source
                    .as_deref()
                    .unwrap_or("")
                    .cmp(b.source.as_deref().unwrap_or(""))
            })
            .then_with(|| a.detail.cmp(&b.detail))
    });

    let canonical_boundaries = metrics
        .canonical
        .get(&WorkspaceEntityKind::Boundary)
        .copied()
        .unwrap_or(0);
    let canonical_concepts = metrics
        .canonical
        .get(&WorkspaceEntityKind::Concept)
        .copied()
        .unwrap_or(0);
    let canonical_modules = metrics
        .canonical
        .get(&WorkspaceEntityKind::Module)
        .copied()
        .unwrap_or(0);
    let canonical_packages = packages.len();

    WorkspaceReport {
        architecture: WorkspaceArchitectureIndex {
            packages: materialize(t.architecture, |a, prov| a.provenance = prov),
            recentering: WorkspaceRecenteringIndex {
                findings: materialize(t.findings, |f, prov| f.provenance = prov),
                impacts: materialize(t.impacts, |i, prov| i.provenance = prov),
                reviews: materialize(t.reviews, |r, prov| r.provenance = prov),
                scenarios: materialize(t.scenarios, |s, prov| s.provenance = prov),
            },
        },
        boundaries: WorkspaceBoundaryIndex {
            boundaries: materialize(t.boundaries, |b, prov| b.provenance = prov),
        },
        concepts: WorkspaceConceptIndex {
            by_package,
            concepts,
            overlaps: materialize(t.overlaps, |o, prov| o.provenance = prov),
        },
        evolution: WorkspaceEvolutionIndex {
            churn,
            couplings: materialize(t.couplings, |c, prov| c.provenance = prov),
            hotspots: materialize(t.hotspots, |h, prov| h.provenance = prov),
            package_couplings: materialize(t.package_couplings, |p, prov| p.provenance = prov),
            radius: materialize(t.radius, |r, prov| r.provenance = prov),
        },
        graph: WorkspaceGraph {
            dependency_edges: materialize(t.dependency_edges, |e, prov| e.provenance = prov),
            module_edges: materialize(t.module_edges, |e, prov| e.provenance = prov),
            modules: materialize(t.modules, |m, prov| m.provenance = prov),
            packages: graph_nodes,
        },
        ingestion: WorkspaceIngestionDiagnostics {
            canonical: metrics.canonical,
            canonical_boundaries,
            canonical_concepts,
            canonical_modules,
            canonical_packages,
            conflicts,
            coverage,
            density: metrics.density,
            diagnostics,
            duplicates,
            naive: metrics.naive,
            reports_accepted: sources.len(),
            reports_received,
            reports_rejected,
        },
        intelligence: None,
        packages: WorkspacePackageIndex { packages },
        sources,
        workspace: WorkspaceIdentity {
            package_count: canonical_packages,
            report_count,
            root,
        },
        workspace_schema_version: WORKSPACE_SCHEMA_VERSION,
    }
}
