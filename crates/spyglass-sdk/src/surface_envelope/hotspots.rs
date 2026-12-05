use rustc_hash::FxHashMap;
use serde::{Deserialize, Serialize};
use spyglass_core::discovery::FileKind;
use spyglass_core::evolution::churn::{ChurnReport, GitHistoryUnavailableReason};
use spyglass_core::evolution::hotspots::HotspotSignal;
use spyglass_core::ordering::{js_locale_compare, share, strict_less_percentile_u64};

use super::complexity::LocalComplexityReportV35;
use super::gravity::{DependencyGravityReportV35, DependencyGravityV35};
use super::types::SurfaceCoreInputV35;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HotspotCountPairV35 {
    pub max: usize,
    pub total: usize,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HotspotNestingV35 {
    pub max: usize,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HotspotComplexityV35 {
    pub control_flow_decisions: HotspotCountPairV35,
    pub expression_decisions: HotspotCountPairV35,
    pub functions: usize,
    pub nesting: HotspotNestingV35,
    pub statements: HotspotCountPairV35,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HotspotModuleGravityV35 {
    pub fan_in: usize,
    pub fan_out: usize,
    pub transitive_dependencies: usize,
    pub transitive_dependents: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HotspotArchitectureV35 {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub module_gravity: Option<HotspotModuleGravityV35>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub package: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HotspotEvolutionV35 {
    pub additions: u64,
    pub commit_percentile: f64,
    pub commits: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub days_since_last_change: Option<i64>,
    pub deletions: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_changed_at: Option<String>,
    pub line_churn_percentile: f64,
    pub lines_changed: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HotspotRankV35 {
    pub commit_percentile: f64,
    pub complexity_percentile: f64,
    pub line_churn_percentile: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileHotspotV35 {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub architecture: Option<HotspotArchitectureV35>,
    pub complexity: HotspotComplexityV35,
    pub evolution: HotspotEvolutionV35,
    pub file: String,
    pub kind: FileKind,
    pub rank: HotspotRankV35,
    pub signals: Vec<HotspotSignal>,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HotspotSummaryV35 {
    pub eligible_source_files: usize,
    pub files_above_commit_p90: usize,
    pub files_above_commit_p95: usize,
    pub hotspot_share: f64,
    pub hotspots: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HotspotReportAvailableV35 {
    pub available: bool,
    pub files: Vec<FileHotspotV35>,
    pub summary: HotspotSummaryV35,
    pub target: String,
    pub window_days: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HotspotReportUnavailableV35 {
    pub available: bool,
    pub reason: GitHistoryUnavailableReason,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum HotspotReportV35 {
    Available(HotspotReportAvailableV35),
    Unavailable(HotspotReportUnavailableV35),
}

pub(super) fn build_hotspots_v35(
    input: &SurfaceCoreInputV35<'_>,
    local_complexity: &LocalComplexityReportV35,
    dependency_gravity: &DependencyGravityReportV35,
) -> HotspotReportV35 {
    let churn = match input.churn {
        ChurnReport::Available(data) => data,
        ChurnReport::Unavailable { reason } => {
            return HotspotReportV35::Unavailable(HotspotReportUnavailableV35 {
                available: false,
                reason: *reason,
            });
        }
    };

    let policy = &input.policy.hotspots;

    let mut complexity_by_file: FxHashMap<&str, HotspotComplexityV35> = FxHashMap::default();
    for func in &local_complexity.functions {
        let entry = complexity_by_file.entry(func.file.as_str()).or_default();
        entry.functions += 1;
        entry.control_flow_decisions.total += func.metrics.decisions.control_flow;
        entry.control_flow_decisions.max = entry
            .control_flow_decisions
            .max
            .max(func.metrics.decisions.control_flow);
        entry.expression_decisions.total += func.metrics.decisions.expression;
        entry.expression_decisions.max = entry
            .expression_decisions
            .max
            .max(func.metrics.decisions.expression);
        entry.nesting.max = entry.nesting.max.max(func.metrics.nesting.max);
        entry.statements.total += func.metrics.statements;
        entry.statements.max = entry.statements.max.max(func.metrics.statements);
    }

    let modules_by_id: FxHashMap<&str, &DependencyGravityV35> = dependency_gravity
        .modules
        .iter()
        .map(|m| (m.node.id.as_str(), m))
        .collect();

    let eligible: Vec<&_> = churn
        .files
        .iter()
        .filter(|file| policy.eligible_kinds.contains(&file.kind))
        .collect();

    let mut max_cf_sorted: Vec<u64> = eligible
        .iter()
        .map(|f| {
            complexity_by_file
                .get(f.file.as_str())
                .map_or(0, |c| c.control_flow_decisions.max as u64)
        })
        .collect();
    max_cf_sorted.sort_unstable();

    let mut files: Vec<FileHotspotV35> = Vec::new();
    for file in &eligible {
        let vector = complexity_by_file
            .get(file.file.as_str())
            .copied()
            .unwrap_or_default();

        if file.rank.commit_percentile < policy.min_commit_percentile {
            continue;
        }
        let branch_heavy =
            vector.control_flow_decisions.max >= policy.min_max_control_flow_decisions;
        let deep = vector.nesting.max >= policy.min_max_nesting;
        let dense = vector.control_flow_decisions.total >= policy.min_total_control_flow_decisions
            && vector.functions >= policy.min_functions_for_dense;
        if !(branch_heavy || deep || dense) {
            continue;
        }

        let module = modules_by_id.get(file.file.as_str()).copied();
        let architecture = if module.is_none() && input.target.name.is_none() {
            None
        } else {
            Some(HotspotArchitectureV35 {
                module_gravity: module.map(|m| HotspotModuleGravityV35 {
                    fan_in: m.direct.fan_in,
                    fan_out: m.direct.fan_out,
                    transitive_dependencies: m.transitive.dependencies,
                    transitive_dependents: m.transitive.dependents,
                }),
                package: input.target.name.clone(),
            })
        };

        let mut signals = vec![HotspotSignal::FrequentChange];
        if branch_heavy {
            signals.push(HotspotSignal::BranchHeavy);
        }
        if deep {
            signals.push(HotspotSignal::DeepControlFlow);
        }
        if dense {
            signals.push(HotspotSignal::ComplexityDense);
        }
        if module.is_some_and(|m| {
            m.direct.fan_in >= policy.min_module_fan_in
                || m.direct.fan_out >= policy.min_module_fan_out
        }) {
            signals.push(HotspotSignal::ArchitecturallyCentral);
        }

        files.push(FileHotspotV35 {
            architecture,
            complexity: vector,
            evolution: HotspotEvolutionV35 {
                additions: file.additions,
                commit_percentile: file.rank.commit_percentile,
                commits: file.commits,
                days_since_last_change: file.days_since_last_change,
                deletions: file.deletions,
                last_changed_at: file.last_changed_at.clone(),
                line_churn_percentile: file.rank.line_churn_percentile,
                lines_changed: file.lines_changed,
            },
            file: file.file.clone(),
            kind: file.kind,
            rank: HotspotRankV35 {
                commit_percentile: file.rank.commit_percentile,
                complexity_percentile: strict_less_percentile_u64(
                    &max_cf_sorted,
                    vector.control_flow_decisions.max as u64,
                ),
                line_churn_percentile: file.rank.line_churn_percentile,
            },
            signals,
        });
    }

    files.sort_by(|a, b| {
        b.evolution
            .commit_percentile
            .total_cmp(&a.evolution.commit_percentile)
            .then_with(|| b.evolution.commits.cmp(&a.evolution.commits))
            .then_with(|| {
                b.complexity
                    .control_flow_decisions
                    .max
                    .cmp(&a.complexity.control_flow_decisions.max)
            })
            .then_with(|| js_locale_compare(&a.file, &b.file))
    });

    let files_above_commit_p90 = eligible
        .iter()
        .filter(|f| f.rank.commit_percentile >= 0.9)
        .count();
    let files_above_commit_p95 = eligible
        .iter()
        .filter(|f| f.rank.commit_percentile >= 0.95)
        .count();

    HotspotReportV35::Available(HotspotReportAvailableV35 {
        available: true,
        summary: HotspotSummaryV35 {
            eligible_source_files: eligible.len(),
            files_above_commit_p90,
            files_above_commit_p95,
            hotspot_share: share(files.len(), eligible.len()),
            hotspots: files.len(),
        },
        files,
        target: input
            .target
            .name
            .clone()
            .unwrap_or_else(|| input.target.path.clone()),
        window_days: churn.history.window_days,
    })
}
