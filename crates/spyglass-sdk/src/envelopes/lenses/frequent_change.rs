use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use spyglass_core::config::AnalysisPolicy;
use spyglass_core::discovery::FileKind;
use spyglass_core::evolution::churn::ChurnReport;

use crate::discovery::DiscoveredPackage;
use crate::surface_envelope::SurfaceReportV35;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FrequentChangeGateV1 {
    pub eligible_kinds: Vec<FileKind>,
    pub min_commit_percentile: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FrequentChangeFileV1 {
    pub commit_percentile: f64,
    pub commits: u64,
    pub file: String,
    pub lines_changed: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FrequentChangeHistoryV1 {
    pub analyzed_at: String,
    pub history_complete: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub since: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FrequentChangePackageV1 {
    pub files: Vec<FrequentChangeFileV1>,
    pub history: FrequentChangeHistoryV1,
    pub id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FrequentChangeEnvelope {
    pub gate: FrequentChangeGateV1,
    pub missing: Vec<String>,
    pub packages: Vec<FrequentChangePackageV1>,
}

#[must_use]
pub fn build_frequent_change_envelope(
    packages: &[DiscoveredPackage],
    surfaces: &BTreeMap<String, SurfaceReportV35>,
    policy: &AnalysisPolicy,
) -> FrequentChangeEnvelope {
    let gate = FrequentChangeGateV1 {
        eligible_kinds: policy.hotspots.eligible_kinds.clone(),
        min_commit_percentile: policy.hotspots.min_commit_percentile,
    };

    let mut missing = Vec::new();
    let mut measured = Vec::new();

    for pkg in packages {
        let Some(report) = surfaces.get(&pkg.id) else {
            continue;
        };
        match &report.churn {
            ChurnReport::Unavailable { .. } => {
                missing.push(pkg.id.clone());
            }
            ChurnReport::Available(data) => {
                let mut files: Vec<FrequentChangeFileV1> = data
                    .files
                    .iter()
                    .filter(|f| {
                        gate.eligible_kinds.contains(&f.kind)
                            && f.rank.commit_percentile >= gate.min_commit_percentile
                    })
                    .map(|f| FrequentChangeFileV1 {
                        commit_percentile: f.rank.commit_percentile,
                        commits: f.commits,
                        file: f.file.clone(),
                        lines_changed: f.lines_changed,
                    })
                    .collect();
                files.sort_by(|a, b| a.file.cmp(&b.file));
                measured.push(FrequentChangePackageV1 {
                    files,
                    history: FrequentChangeHistoryV1 {
                        analyzed_at: data.history.analyzed_at.clone(),
                        history_complete: data.history.history_complete,
                        since: data.history.since.clone(),
                    },
                    id: pkg.id.clone(),
                });
            }
        }
    }
    missing.sort();
    measured.sort_by(|a, b| a.id.cmp(&b.id));

    FrequentChangeEnvelope {
        gate,
        missing,
        packages: measured,
    }
}
