use std::collections::{BTreeMap, BTreeSet};

use serde::Serialize;

use crate::evolution::churn::ChurnReport;
use crate::surface::report::SurfaceReport;

use super::ledger::{Ledger, hash_json};
use super::types::{
    WorkspaceDiagnosticKind, WorkspaceHistoryWindow, WorkspaceReportSource,
    WorkspaceSourceProvenance,
};

pub(super) fn package_id_of(report: &SurfaceReport) -> String {
    if let Some(name) = report.target.name.as_deref().filter(|n| !n.is_empty()) {
        name.to_owned()
    } else if report.target.path.is_empty() {
        ".".to_owned()
    } else {
        report.target.path.clone()
    }
}

pub(super) fn history_of(report: &SurfaceReport) -> Option<WorkspaceHistoryWindow> {
    match &report.churn {
        ChurnReport::Available(data) => Some(WorkspaceHistoryWindow {
            analyzed_at: data.history.analyzed_at.clone(),
            commits_analyzed: data.history.commits_analyzed,
            since: data.history.since.clone(),
            window_days: data.history.window_days,
        }),
        ChurnReport::Unavailable { .. } => None,
    }
}

pub(super) fn window_id_of(history: Option<&WorkspaceHistoryWindow>) -> String {
    match history {
        None => "no-history".to_owned(),
        Some(h) => hash_json(&(h.window_days, h.since.as_deref(), &h.analyzed_at)),
    }
}

struct JsFloat(f64);

impl Serialize for JsFloat {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let v = self.0;
        if !v.is_finite() {
            return serializer.serialize_none();
        }
        if v == 0.0 {
            return serializer.serialize_i64(0);
        }
        if v.fract() == 0.0 && (-9_007_199_254_740_991.0..=9_007_199_254_740_991.0).contains(&v) {
            return serializer.serialize_i64(v as i64);
        }
        serializer.serialize_f64(v)
    }
}

#[must_use]
pub fn report_fingerprint(report: &SurfaceReport) -> String {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct FingerprintBoundaryTotals {
        import_sites: usize,
        module_edges: usize,
        packages: usize,
        references: Option<usize>,
        symbols: usize,
    }
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct FingerprintBoundarySummary {
        incoming: FingerprintBoundaryTotals,
        outgoing: FingerprintBoundaryTotals,
        through_paths: usize,
    }
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct FingerprintFamilies {
        aliases: usize,
        cross_package_families: usize,
        distributed_families: usize,
        families: usize,
        implementations: usize,
        seeds: usize,
    }
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct FingerprintHistory {
        window_days: Option<u64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        since: Option<String>,
        analyzed_at: String,
        commits_analyzed: usize,
    }
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct FingerprintSummary {
        declared_surface_ratio: JsFloat,
        export_utilization: JsFloat,
        externally_used_symbols: usize,
        external_surface_ratio: JsFloat,
        module_exported_symbols: usize,
        module_only_exports: usize,
        package_public_symbols: usize,
        total_symbols: usize,
        unused_external_exports: usize,
    }
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct FingerprintTarget<'a> {
        #[serde(skip_serializing_if = "Option::is_none")]
        name: Option<&'a str>,
        boundary_type: &'a str,
        path: &'a str,
    }
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct FingerprintPayload<'a> {
        boundaries: FingerprintBoundarySummary,
        families: FingerprintFamilies,
        history: Option<FingerprintHistory>,
        policy_version: u32,
        schema_version: u32,
        summary: FingerprintSummary,
        target: FingerprintTarget<'a>,
    }

    let b = &report.boundary_interactions.summary;
    let f = &report.concept_inventory.summary;
    let s = &report.summary;
    let history = history_of(report).map(|h| FingerprintHistory {
        window_days: h.window_days,
        since: h.since,
        analyzed_at: h.analyzed_at,
        commits_analyzed: h.commits_analyzed,
    });

    hash_json(&FingerprintPayload {
        boundaries: FingerprintBoundarySummary {
            incoming: FingerprintBoundaryTotals {
                import_sites: b.incoming.import_sites,
                module_edges: b.incoming.module_edges,
                packages: b.incoming.packages,
                references: b.incoming.references,
                symbols: b.incoming.symbols,
            },
            outgoing: FingerprintBoundaryTotals {
                import_sites: b.outgoing.import_sites,
                module_edges: b.outgoing.module_edges,
                packages: b.outgoing.packages,
                references: b.outgoing.references,
                symbols: b.outgoing.symbols,
            },
            through_paths: b.through_paths,
        },
        families: FingerprintFamilies {
            aliases: f.aliases,
            cross_package_families: f.cross_package_families,
            distributed_families: f.distributed_families,
            families: f.families,
            implementations: f.implementations,
            seeds: f.seeds,
        },
        history,
        policy_version: report.policy_version,
        schema_version: report.schema_version,
        summary: FingerprintSummary {
            declared_surface_ratio: JsFloat(s.declared_surface_ratio),
            export_utilization: JsFloat(s.export_utilization),
            externally_used_symbols: s.externally_used_symbols,
            external_surface_ratio: JsFloat(s.external_surface_ratio),
            module_exported_symbols: s.module_exported_symbols,
            module_only_exports: s.module_only_exports,
            package_public_symbols: s.package_public_symbols,
            total_symbols: s.total_symbols,
            unused_external_exports: s.unused_external_exports,
        },
        target: FingerprintTarget {
            name: report.target.name.as_deref(),
            boundary_type: &report.target.boundary_type,
            path: &report.target.path,
        },
    })
}

fn source_of(report: &SurfaceReport) -> WorkspaceReportSource {
    WorkspaceReportSource {
        anchored: report.anchor.is_some(),
        history: history_of(report),
        package: package_id_of(report),
        policy_version: Some(report.policy_version),
        provenance: WorkspaceSourceProvenance {
            source: "analysis-report".to_owned(),
        },
        report_id: report_fingerprint(report),
        schema_version: report.schema_version,
        target: report.target.path.clone(),
    }
}

fn has_module_extension(key: &str) -> bool {
    [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]
        .iter()
        .any(|ext| key.ends_with(ext))
}

pub(super) fn is_module_path(key: &str, target_path: &str) -> bool {
    if !target_path.is_empty()
        && key.starts_with(target_path)
        && key.as_bytes().get(target_path.len()) == Some(&b'/')
    {
        return true;
    }
    if key.starts_with('@') {
        key.matches('/').count() > 1 || has_module_extension(key)
    } else {
        key.contains('/') || (target_path.is_empty() && has_module_extension(key))
    }
}

pub(super) struct ValidatedReports<'a> {
    pub(super) reports: Vec<&'a SurfaceReport>,
    pub(super) sources: Vec<WorkspaceReportSource>,
    pub(super) rejected: usize,
    pub(super) duplicates: usize,
}

pub(super) fn validate_and_deduplicate_reports<'a>(
    inputs: &'a [SurfaceReport],
    supported: &[u32],
    ledger: &mut Ledger,
) -> ValidatedReports<'a> {
    let mut accepted: Vec<&'a SurfaceReport> = Vec::new();
    let mut rejected = 0usize;
    for report in inputs {
        if !supported.contains(&report.schema_version) {
            rejected += 1;
            let list = supported
                .iter()
                .map(u32::to_string)
                .collect::<Vec<_>>()
                .join(", ");
            ledger.diagnostic(
                WorkspaceDiagnosticKind::UnsupportedSchema,
                format!(
                    "schema {} is not supported (accepted: {list})",
                    report.schema_version
                ),
                None,
            );
            continue;
        }
        let has_name = report
            .target
            .name
            .as_deref()
            .is_some_and(|name| !name.is_empty());
        if report.target.path.is_empty() && !has_name && report.target.boundary_type.is_empty() {
            rejected += 1;
            ledger.diagnostic(
                WorkspaceDiagnosticKind::MissingTarget,
                "target.path is missing",
                None,
            );
            continue;
        }
        accepted.push(report);
    }

    let mut by_target: BTreeMap<String, Vec<&'a SurfaceReport>> = BTreeMap::new();
    for report in accepted {
        by_target
            .entry(package_id_of(report))
            .or_default()
            .push(report);
    }

    let mut duplicates = 0usize;
    let mut reports: Vec<&'a SurfaceReport> = Vec::new();
    for (id, group) in by_target {
        let fingerprints: BTreeSet<String> = group.iter().map(|r| report_fingerprint(r)).collect();
        if fingerprints.len() > 1 {
            rejected += group.len();
            ledger.diagnostic(
                WorkspaceDiagnosticKind::AmbiguousTarget,
                format!("{} differing reports for {id}; all rejected", group.len()),
                Some(id),
            );
            continue;
        }
        if let Some((&first, rest)) = group.split_first() {
            reports.push(first);
            duplicates += rest.len();
            for _ in rest {
                ledger.diagnostic(
                    WorkspaceDiagnosticKind::DuplicateSource,
                    "identical report ignored",
                    Some(id.clone()),
                );
            }
        }
    }

    let sources: Vec<WorkspaceReportSource> = reports.iter().map(|r| source_of(r)).collect();
    let mut policies: BTreeSet<u32> = BTreeSet::new();
    for source in &sources {
        if let Some(pv) = source.policy_version {
            policies.insert(pv);
        } else {
            ledger.diagnostic(
                WorkspaceDiagnosticKind::UnknownPolicy,
                format!(
                    "schema {} report carries no policyVersion",
                    source.schema_version
                ),
                Some(source.package.clone()),
            );
        }
    }
    if policies.len() > 1 {
        let list = policies
            .iter()
            .map(u32::to_string)
            .collect::<Vec<_>>()
            .join(", ");
        ledger.diagnostic(
            WorkspaceDiagnosticKind::MixedPolicy,
            format!("policy versions {list}; derived facts may not be comparable across sources"),
            None,
        );
    }

    ValidatedReports {
        reports,
        sources,
        rejected,
        duplicates,
    }
}
