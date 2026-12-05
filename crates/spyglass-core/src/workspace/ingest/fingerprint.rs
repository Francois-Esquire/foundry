use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Write as _;

use crate::evolution::churn::ChurnReport;
use crate::hash::sha256_prefix16;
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

fn write_json_string(value: &str, out: &mut String) {
    if let Ok(encoded) = serde_json::to_string(value) {
        out.push_str(&encoded);
    } else {
        out.push_str("\"\"");
    }
}

fn write_canonical_number(num: &serde_json::Number, out: &mut String) {
    if let Some(i) = num.as_i64() {
        let _ = write!(out, "{i}");
    } else if let Some(u) = num.as_u64() {
        let _ = write!(out, "{u}");
    } else if let Some(f) = num.as_f64() {
        if !f.is_finite() {
            out.push_str("null");
        } else if f == 0.0 {
            out.push('0');
        } else if f.fract() == 0.0
            && (-9_007_199_254_740_991.0..=9_007_199_254_740_991.0).contains(&f)
        {
            let _ = write!(out, "{}", f as i64);
        } else if let Ok(s) = serde_json::to_string(&f) {
            out.push_str(&s);
        } else {
            out.push_str("null");
        }
    } else {
        out.push_str("null");
    }
}

fn write_canonical_json(value: &serde_json::Value, out: &mut String) {
    match value {
        serde_json::Value::Null => out.push_str("null"),
        serde_json::Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        serde_json::Value::Number(num) => write_canonical_number(num, out),
        serde_json::Value::String(s) => write_json_string(s, out),
        serde_json::Value::Array(items) => {
            out.push('[');
            for (idx, item) in items.iter().enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                write_canonical_json(item, out);
            }
            out.push(']');
        }
        serde_json::Value::Object(map) => {
            out.push('{');
            let mut entries: Vec<(&str, &serde_json::Value)> =
                map.iter().map(|(k, v)| (k.as_str(), v)).collect();
            entries.sort_by_key(|&(k, _)| k);
            for (idx, (k, v)) in entries.into_iter().enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                write_json_string(k, out);
                out.push(':');
                write_canonical_json(v, out);
            }
            out.push('}');
        }
    }
}

#[must_use]
pub fn report_fingerprint(report: &SurfaceReport) -> String {
    match serde_json::to_value(report) {
        Ok(value) => {
            let mut canonical = String::new();
            write_canonical_json(&value, &mut canonical);
            sha256_prefix16(canonical.as_bytes())
        }
        Err(_) => {
            let fallback = format!("fallback:{report:?}");
            sha256_prefix16(fallback.as_bytes())
        }
    }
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
