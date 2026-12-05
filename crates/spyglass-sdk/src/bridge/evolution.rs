use std::collections::BTreeMap;

use rustc_hash::{FxHashMap, FxHashSet};

use spyglass_core::concepts::distribution::TemporalDistributionInput;
use spyglass_core::concepts::locality::TemporalLocalityInput;
use spyglass_core::concepts::ownership::{OwnershipHotspotInput, TemporalOwnershipInput};
use spyglass_core::concepts::recentering::IncomingModuleConcentration;
use spyglass_core::evolution::churn::{
    AvailableGitHistory, ChurnReport, GitHistory, GitHistoryUnavailableReason,
};
use spyglass_core::evolution::coupling::{ChangeCouplingReport, FileChangeCouplingPair};
use spyglass_core::evolution::git_log::parse_git_log;
use spyglass_core::ordering::share;
use spyglass_core::surface::boundary_interactions::BoundaryInteractionReport;

use crate::surface_envelope::HotspotReportV35;

#[must_use]
pub fn build_git_history_with_shallow(
    raw_git_log: Option<&str>,
    tracked_files: &[String],
    analyzed_at: Option<&str>,
    shallow: bool,
) -> GitHistory {
    build_git_history_with_reason(
        raw_git_log,
        tracked_files,
        analyzed_at,
        shallow,
        GitHistoryUnavailableReason::NotCollected,
    )
}

#[must_use]
pub fn build_git_history_with_reason(
    raw_git_log: Option<&str>,
    tracked_files: &[String],
    analyzed_at: Option<&str>,
    shallow: bool,
    unavailable_reason: GitHistoryUnavailableReason,
) -> GitHistory {
    let Some(raw) = raw_git_log else {
        return GitHistory::Unavailable {
            reason: unavailable_reason,
        };
    };
    let commits = parse_git_log(raw);
    let fallback_ts = commits
        .first()
        .map(|c| c.timestamp.clone())
        .unwrap_or_else(|| "1970-01-01T00:00:00Z".to_owned());
    GitHistory::Available(AvailableGitHistory {
        analyzed_at: analyzed_at.map_or(fallback_ts, str::to_owned),
        shallow,
        commits,
        tracked_files: tracked_files.to_vec(),
    })
}

pub(super) fn build_temporal_distribution(
    churn: &ChurnReport,
    hotspots: &HotspotReportV35,
    change_coupling: &ChangeCouplingReport,
    file_pairs: &[FileChangeCouplingPair],
) -> Option<TemporalDistributionInput> {
    let ChurnReport::Available(data) = churn else {
        return None;
    };
    let hotspots_available = matches!(hotspots, HotspotReportV35::Available(_));
    let hotspot_files = match hotspots {
        HotspotReportV35::Available(h) => h.files.iter().map(|f| f.file.clone()).collect(),
        HotspotReportV35::Unavailable(_) => Vec::new(),
    };
    Some(TemporalDistributionInput {
        churn_available: true,
        churn_files: data.files.iter().map(|f| f.file.clone()).collect(),
        hotspots_available,
        hotspot_files,
        change_coupling_available: matches!(change_coupling, ChangeCouplingReport::Available(_)),
        file_pairs: file_pairs.to_vec(),
    })
}

pub(super) fn build_temporal_ownership(
    churn: &ChurnReport,
    hotspots: &HotspotReportV35,
    change_coupling: &ChangeCouplingReport,
    file_pairs: &[FileChangeCouplingPair],
    aggregator_files: FxHashSet<String>,
) -> Option<TemporalOwnershipInput> {
    let ChurnReport::Available(data) = churn else {
        return None;
    };
    let commits_by_file: FxHashMap<String, usize> = data
        .files
        .iter()
        .map(|f| (f.file.clone(), f.commits as usize))
        .collect();
    let hotspots_available = matches!(hotspots, HotspotReportV35::Available(_));
    let hotspot_inputs = match hotspots {
        HotspotReportV35::Available(h) => h
            .files
            .iter()
            .map(|f| OwnershipHotspotInput {
                file: f.file.clone(),
                commits: f.evolution.commits as usize,
                commit_percentile: f.evolution.commit_percentile,
            })
            .collect(),
        HotspotReportV35::Unavailable(_) => Vec::new(),
    };
    Some(TemporalOwnershipInput {
        churn_available: true,
        commits_by_file,
        hotspots_available,
        hotspots: hotspot_inputs,
        change_coupling_available: matches!(change_coupling, ChangeCouplingReport::Available(_)),
        file_pairs: file_pairs.to_vec(),
        aggregator_files,
    })
}

pub(super) fn build_temporal_locality(
    churn: &ChurnReport,
    hotspots: &HotspotReportV35,
    change_coupling: &ChangeCouplingReport,
    file_pairs: &[FileChangeCouplingPair],
) -> Option<TemporalLocalityInput> {
    if !matches!(churn, ChurnReport::Available(_)) {
        return None;
    }
    let hotspots_available = matches!(hotspots, HotspotReportV35::Available(_));
    let hotspot_inputs = match hotspots {
        HotspotReportV35::Available(h) => h
            .files
            .iter()
            .map(|f| OwnershipHotspotInput {
                file: f.file.clone(),
                commits: f.evolution.commits as usize,
                commit_percentile: f.evolution.commit_percentile,
            })
            .collect(),
        HotspotReportV35::Unavailable(_) => Vec::new(),
    };
    Some(TemporalLocalityInput {
        hotspots_available,
        hotspots: hotspot_inputs,
        change_coupling_available: matches!(change_coupling, ChangeCouplingReport::Available(_)),
        file_pairs: file_pairs.to_vec(),
    })
}

pub(super) fn compute_incoming_module_concentration(
    boundary_interactions: &BoundaryInteractionReport,
) -> Vec<IncomingModuleConcentration> {
    let mut totals: BTreeMap<String, usize> = BTreeMap::new();
    let mut grand_total = 0usize;
    for interaction in &boundary_interactions.incoming {
        for dst in &interaction.destination_modules {
            if dst.module_edges == 0 {
                continue;
            }
            *totals.entry(dst.module.clone()).or_insert(0) += dst.module_edges;
            grand_total += dst.module_edges;
        }
    }
    totals
        .into_iter()
        .map(|(module, count)| IncomingModuleConcentration {
            module,
            share: share(count, grand_total),
        })
        .collect()
}
