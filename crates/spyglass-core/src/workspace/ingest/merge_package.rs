use std::collections::BTreeSet;

use crate::ordering::sorted_unique;
use crate::surface::report::SurfaceReport;

use super::fingerprint::{is_module_path, package_id_of};
use super::ledger::{Ledger, Tables};
use super::types::{
    WorkspaceCoverage, WorkspaceDiagnosticKind, WorkspaceIngestOptions, WorkspacePackage,
    WorkspacePackageGravity, WorkspacePackageSurface, WorkspaceProvenance, WorkspaceReportSource,
};

pub(super) fn mention_package(t: &mut Tables, ledger: &mut Ledger, source: &str, name: &str) {
    t.packages.observe_keep(
        ledger,
        name.to_owned(),
        source,
        WorkspacePackage {
            analyzed: false,
            anchored: false,
            anchor_reason: None,
            gravity: None,
            id: name.to_owned(),
            name: name.to_owned(),
            path: None,
            provenance: WorkspaceProvenance::default(),
            surface: None,
        },
    );
}

pub(super) fn merge_package(t: &mut Tables, ledger: &mut Ledger, report: &SurfaceReport) -> String {
    let id = package_id_of(report);
    let own = WorkspacePackage {
        analyzed: true,
        anchored: report.anchor.is_some(),
        anchor_reason: report.anchor.as_ref().and_then(|a| a.reason.clone()),
        gravity: report
            .dependency_gravity
            .get(&id)
            .map(WorkspacePackageGravity::from),
        id: id.clone(),
        name: id.clone(),
        path: Some(report.target.path.clone()),
        provenance: WorkspaceProvenance::default(),
        surface: Some(WorkspacePackageSurface {
            consumer_packages: report.dependencies.consumer_packages,
            dependency_packages: report.dependencies.dependency_packages,
            export_utilization: report.summary.export_utilization,
            externally_used_symbols: report.summary.externally_used_symbols,
            package_public_symbols: report.summary.package_public_symbols,
            shape_signals: report.dependencies.shape_signals.clone(),
            total_symbols: report.summary.total_symbols,
            unused_external_exports: report.summary.unused_external_exports,
        }),
    };
    t.packages.observe(
        ledger,
        id.clone(),
        &id,
        own,
        |_ledger, existing, incoming, _by| {
            if incoming.analyzed {
                *existing = incoming;
            }
        },
    );
    id
}

pub(super) fn compute_coverage(
    reports: &[&SurfaceReport],
    sources: &[WorkspaceReportSource],
    t: &Tables,
    options: &WorkspaceIngestOptions,
    ledger: &mut Ledger,
) -> WorkspaceCoverage {
    let population: Option<usize> = if options.population.is_some() {
        options.population
    } else {
        let populations: BTreeSet<usize> = reports
            .iter()
            .filter_map(|r| {
                let count = r.dependency_gravity_population.unwrap_or_else(|| {
                    r.dependency_gravity
                        .keys()
                        .filter(|k| !is_module_path(k, &r.target.path))
                        .count()
                });
                (count > 0).then_some(count)
            })
            .collect();
        if populations.len() == 1 {
            populations.into_iter().next()
        } else {
            if populations.len() > 1 {
                let list = populations
                    .iter()
                    .map(usize::to_string)
                    .collect::<Vec<_>>()
                    .join(", ");
                ledger.diagnostic(
                    WorkspaceDiagnosticKind::PopulationMismatch,
                    format!("reports disagree on workspace package count: {list}"),
                    None,
                );
            }
            None
        }
    };
    let analyzed = sorted_unique(sources.iter().map(|s| s.package.clone()));
    let known: Vec<String> = t.packages.entries.keys().cloned().collect();
    let missing_packages: Vec<String> = known
        .iter()
        .filter(|name| {
            t.packages
                .entries
                .get(name.as_str())
                .is_none_or(|e| !e.value.analyzed)
        })
        .cloned()
        .collect();
    let complete =
        missing_packages.is_empty() && population.is_none_or(|pop| pop == analyzed.len());
    if !complete {
        ledger.diagnostic(
            WorkspaceDiagnosticKind::PartialCoverage,
            format!(
                "{} of {} packages analyzed",
                analyzed.len(),
                population.unwrap_or(known.len())
            ),
            None,
        );
    }
    WorkspaceCoverage {
        complete,
        missing_packages,
        packages_analyzed: analyzed.len(),
        packages_known: known.len(),
        population,
    }
}
