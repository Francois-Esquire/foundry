use rustc_hash::{FxHashMap, FxHashSet};
use serde::{Deserialize, Deserializer, Serialize, Serializer};

use crate::config::policy::{ChangeRadiusPolicy, HistoryPolicy};
use crate::evolution::churn::{
    EvolutionTarget, FilesByKind, GitHistory, GitHistoryUnavailableReason, OversizedPolicySnapshot,
    WorkspaceModuleGraph, collect_eligible_commits_with_aliases, deserialize_availability_report,
    parse_iso_timestamp_ms, serialize_available_report, serialize_unavailable_report,
};
use crate::evolution::git_log::{CommitComposition, GitCommit, resolve_rename_aliases};
use crate::ordering::{Distribution, js_locale_compare, share};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitRadius {
    pub hash: String,
    pub timestamp: String,
    pub composition: CommitComposition,
    pub files: usize,
    pub source_files: usize,
    pub files_by_kind: FilesByKind,
    pub target_files: usize,
    pub target_file_share: f64,
    pub packages: usize,
    pub target_packages: usize,
    pub package_set: Vec<String>,
    pub package_boundaries_crossed: usize,
    pub additions: Option<u64>,
    pub deletions: Option<u64>,
    pub lines_changed: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageCombination {
    pub packages: Vec<String>,
    pub commits: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangeRadiusHistory {
    pub commits_observed: usize,
    pub commits_eligible: usize,
    pub commits_excluded: usize,
    pub oversized: OversizedPolicySnapshot,
    pub window_days: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangeRadiusSummary {
    pub commits: usize,
    pub single_package_commits: usize,
    pub cross_package_commits: usize,
    pub cross_package_rate: f64,
    pub boundary_crossing_commits: usize,
    pub boundary_crossing_rate: f64,
    pub files: Distribution,
    pub source_files: Distribution,
    pub packages: Distribution,
    pub boundaries: Distribution,
    pub package_combinations: Vec<PackageCombination>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangeRadiusReportData {
    pub target: String,
    pub history: ChangeRadiusHistory,
    pub summary: ChangeRadiusSummary,
    pub commits: Vec<CommitRadius>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum ChangeRadiusReport {
    Available(Box<ChangeRadiusReportData>),
    Unavailable { reason: GitHistoryUnavailableReason },
}

impl Serialize for ChangeRadiusReport {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Available(data) => serialize_available_report(data.as_ref(), serializer),
            Self::Unavailable { reason } => serialize_unavailable_report(*reason, serializer),
        }
    }
}

impl<'de> Deserialize<'de> for ChangeRadiusReport {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        deserialize_availability_report(
            deserializer,
            |data: ChangeRadiusReportData| Self::Available(Box::new(data)),
            |reason| Self::Unavailable { reason },
        )
    }
}

#[must_use]
pub fn analyze_change_radius(
    history: &GitHistory,
    target: &EvolutionTarget,
    graph: &WorkspaceModuleGraph,
    radius_policy: &ChangeRadiusPolicy,
    history_policy: &HistoryPolicy,
    window_days: Option<u64>,
) -> ChangeRadiusReport {
    let history = match history {
        GitHistory::Available(history) => history,
        GitHistory::Unavailable { reason } => {
            return ChangeRadiusReport::Unavailable { reason: *reason };
        }
    };

    let mut edges_by_from: FxHashMap<String, Vec<String>> = FxHashMap::default();
    for (from, to) in graph.package_edges() {
        edges_by_from.entry(from).or_default().push(to);
    }
    let target_package = target.id().to_owned();
    let aliases = resolve_rename_aliases(&history.commits);

    let mut commits_observed = 0usize;
    let mut commits_excluded = 0usize;
    let mut commits_with_ts: Vec<(Option<i64>, CommitRadius)> = Vec::new();
    let mut combinations: FxHashMap<Vec<String>, usize> = FxHashMap::default();

    for eligible in
        collect_eligible_commits_with_aliases(history, graph, history_policy, window_days, &aliases)
    {
        let target_files = eligible
            .files
            .iter()
            .filter(|file| target.contains_file(file))
            .count();
        if target_files == 0 {
            continue;
        }
        commits_observed += 1;
        if eligible.oversized {
            commits_excluded += 1;
            continue;
        }

        let touched: FxHashSet<&str> = eligible.packages.iter().map(String::as_str).collect();
        let boundaries: usize = eligible
            .packages
            .iter()
            .filter_map(|from| edges_by_from.get(from.as_str()))
            .flat_map(|targets| targets.iter())
            .filter(|to| touched.contains(to.as_str()))
            .count();

        if eligible.packages.len() > 1 {
            *combinations.entry(eligible.packages.clone()).or_insert(0) += 1;
        }

        let eligible_file_set: FxHashSet<&str> =
            eligible.files.iter().map(String::as_str).collect();
        let (additions, deletions, lines_changed) =
            line_totals(eligible.commit, &eligible_file_set, &aliases);

        let file_count = eligible.files.len();
        let target_packages = usize::from(touched.contains(target_package.as_str()));
        let ts_ms = parse_iso_timestamp_ms(&eligible.commit.timestamp);

        commits_with_ts.push((
            ts_ms,
            CommitRadius {
                hash: eligible.commit.hash.clone(),
                timestamp: eligible.commit.timestamp.clone(),
                composition: eligible.composition,
                files: file_count,
                source_files: eligible.files_by_kind.source,
                files_by_kind: eligible.files_by_kind,
                target_files,
                target_file_share: share(target_files, file_count),
                packages: eligible.packages.len(),
                target_packages,
                package_set: eligible.packages,
                package_boundaries_crossed: boundaries,
                additions,
                deletions,
                lines_changed,
            },
        ));
    }

    commits_with_ts.sort_by(|(ta, a), (tb, b)| {
        b.packages
            .cmp(&a.packages)
            .then_with(|| b.source_files.cmp(&a.source_files))
            .then_with(|| b.files.cmp(&a.files))
            .then_with(|| match (tb, ta) {
                (Some(tb), Some(ta)) => tb.cmp(ta),
                _ => std::cmp::Ordering::Equal,
            })
            .then_with(|| js_locale_compare(&a.hash, &b.hash))
    });
    let commits: Vec<CommitRadius> = commits_with_ts.into_iter().map(|(_, c)| c).collect();

    let total = commits.len();
    let cross_package = commits.iter().filter(|c| c.packages > 1).count();
    let crossing_boundary = commits
        .iter()
        .filter(|c| c.package_boundaries_crossed > 0)
        .count();

    let mut package_combinations: Vec<PackageCombination> = combinations
        .into_iter()
        .map(|(packages, count)| PackageCombination {
            packages,
            commits: count,
        })
        .collect();
    package_combinations.sort_by(|a, b| {
        b.commits
            .cmp(&a.commits)
            .then_with(|| a.packages.len().cmp(&b.packages.len()))
            .then_with(|| js_locale_compare(&a.packages.join(","), &b.packages.join(",")))
    });
    package_combinations.truncate(radius_policy.top_combinations);

    let file_vals: Vec<f64> = commits.iter().map(|c| c.files as f64).collect();
    let source_vals: Vec<f64> = commits.iter().map(|c| c.source_files as f64).collect();
    let pkg_vals: Vec<f64> = commits.iter().map(|c| c.packages as f64).collect();
    let boundary_vals: Vec<f64> = commits
        .iter()
        .map(|c| c.package_boundaries_crossed as f64)
        .collect();

    ChangeRadiusReport::Available(Box::new(ChangeRadiusReportData {
        target: target_package,
        history: ChangeRadiusHistory {
            commits_observed,
            commits_eligible: total,
            commits_excluded,
            oversized: OversizedPolicySnapshot::from(history_policy),
            window_days,
        },
        summary: ChangeRadiusSummary {
            commits: total,
            single_package_commits: total - cross_package,
            cross_package_commits: cross_package,
            cross_package_rate: share(cross_package, total),
            boundary_crossing_commits: crossing_boundary,
            boundary_crossing_rate: share(crossing_boundary, total),
            files: Distribution::from_values(&file_vals),
            source_files: Distribution::from_values(&source_vals),
            packages: Distribution::from_values(&pkg_vals),
            boundaries: Distribution::from_values(&boundary_vals),
            package_combinations,
        },
        commits,
    }))
}

fn line_totals(
    commit: &GitCommit,
    eligible_files: &FxHashSet<&str>,
    aliases: &FxHashMap<String, String>,
) -> (Option<u64>, Option<u64>, Option<u64>) {
    let mut additions: Option<u64> = None;
    let mut deletions: Option<u64> = None;
    for change in &commit.files {
        let aliased = aliases
            .get(&change.path)
            .map_or(change.path.as_str(), String::as_str);
        if !eligible_files.contains(aliased) {
            continue;
        }
        if let Some(add) = change.additions {
            additions = Some(additions.unwrap_or(0) + add);
        }
        if let Some(del) = change.deletions {
            deletions = Some(deletions.unwrap_or(0) + del);
        }
    }
    let lines_changed = match (additions, deletions) {
        (None, None) => None,
        (a, d) => Some(a.unwrap_or(0) + d.unwrap_or(0)),
    };
    (additions, deletions, lines_changed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::evolution::churn::{AvailableGitHistory, ModuleDependencyEdge};
    use crate::evolution::git_log::GitFileChange;

    fn change(path: &str, add: Option<u64>, del: Option<u64>) -> GitFileChange {
        GitFileChange {
            path: path.into(),
            previous_path: None,
            additions: add,
            deletions: del,
        }
    }

    #[test]
    fn computes_radius_boundaries_combinations_and_null_lines() {
        let a = "packages/core/src/a.ts";
        let b = "packages/app/src/b.ts";
        let c = "packages/utils/src/c.ts";

        let history = GitHistory::Available(AvailableGitHistory {
            analyzed_at: "2026-11-10T00:00:00Z".into(),
            shallow: false,
            tracked_files: vec![a.into(), b.into(), c.into()],
            commits: vec![
                GitCommit {
                    hash: "c3".into(),
                    timestamp: "2026-11-09T00:00:00Z".into(),
                    author: "Alice".into(),
                    files: vec![change(a, Some(10), Some(2)), change(b, Some(4), Some(1))],
                },
                GitCommit {
                    hash: "c2".into(),
                    timestamp: "2026-11-08T00:00:00Z".into(),
                    author: "Bob".into(),
                    files: vec![change(a, Some(3), Some(0)), change(c, Some(2), Some(0))],
                },
                GitCommit {
                    hash: "c1".into(),
                    timestamp: "2026-11-07T00:00:00Z".into(),
                    author: "Cara".into(),
                    files: vec![change(a, None, None)],
                },
                GitCommit {
                    hash: "c0".into(),
                    timestamp: "2026-11-06T00:00:00Z".into(),
                    author: "Dan".into(),
                    files: vec![change(b, Some(1), Some(0))],
                },
            ],
        });

        let mut owners = FxHashMap::default();
        owners.insert(a.into(), "@foundry/core".into());
        owners.insert(b.into(), "@foundry/app".into());
        owners.insert(c.into(), "@foundry/utils".into());

        let graph = WorkspaceModuleGraph {
            modules: vec![a.into(), b.into(), c.into()],
            edges: vec![ModuleDependencyEdge {
                from_file: b.into(),
                to_file: a.into(),
                type_only: None,
            }],
            owners,
            package_roots: FxHashMap::default(),
        };

        let target = EvolutionTarget {
            rel_path: "packages/core".into(),
            package_name: Some("@foundry/core".into()),
        };

        let report = analyze_change_radius(
            &history,
            &target,
            &graph,
            &ChangeRadiusPolicy::default(),
            &HistoryPolicy::default(),
            Some(365),
        );
        let ChangeRadiusReport::Available(data) = report else {
            panic!("expected available change radius report");
        };

        assert_eq!(data.history.commits_observed, 3);
        assert_eq!(data.history.commits_eligible, 3);
        assert_eq!(data.history.commits_excluded, 0);
        assert_eq!(data.summary.single_package_commits, 1);
        assert_eq!(data.summary.cross_package_commits, 2);
        assert_eq!(data.summary.boundary_crossing_commits, 1);
        assert!((data.summary.cross_package_rate - (2.0 / 3.0)).abs() < 1e-12);
        assert!((data.summary.boundary_crossing_rate - (1.0 / 3.0)).abs() < 1e-12);
        assert_eq!(data.summary.package_combinations.len(), 2);

        assert_eq!(data.commits[0].hash, "c3");
        assert_eq!(data.commits[0].package_boundaries_crossed, 1);
        assert_eq!(data.commits[0].lines_changed, Some(17));
        assert_eq!(data.commits[1].hash, "c2");
        assert_eq!(data.commits[1].package_boundaries_crossed, 0);
        assert_eq!(data.commits[2].hash, "c1");
        assert_eq!(data.commits[2].additions, None);
        assert_eq!(data.commits[2].deletions, None);
        assert_eq!(data.commits[2].lines_changed, None);
    }

    #[test]
    fn uses_locale_order_for_hash_and_combination_tie_breaks() {
        let a = "packages/core/src/a.ts";
        let z_pkg = "packages/Z/src/z.ts";
        let a_pkg = "packages/a/src/a.ts";

        let history = GitHistory::Available(AvailableGitHistory {
            analyzed_at: "2026-11-10T00:00:00Z".into(),
            shallow: false,
            tracked_files: vec![a.into(), z_pkg.into(), a_pkg.into()],
            commits: vec![
                GitCommit {
                    hash: "Z1".into(),
                    timestamp: "2026-11-09T00:00:00Z".into(),
                    author: "Alice".into(),
                    files: vec![change(a, Some(1), Some(0)), change(z_pkg, Some(1), Some(0))],
                },
                GitCommit {
                    hash: "a1".into(),
                    timestamp: "2026-11-09T00:00:00Z".into(),
                    author: "Bob".into(),
                    files: vec![change(a, Some(1), Some(0)), change(a_pkg, Some(1), Some(0))],
                },
            ],
        });

        let mut owners = FxHashMap::default();
        owners.insert(a.into(), "@foundry/core".into());
        owners.insert(z_pkg.into(), "Z-pkg".into());
        owners.insert(a_pkg.into(), "a-pkg".into());

        let graph = WorkspaceModuleGraph {
            modules: vec![a.into(), z_pkg.into(), a_pkg.into()],
            edges: Vec::new(),
            owners,
            package_roots: FxHashMap::default(),
        };
        let target = EvolutionTarget {
            rel_path: "packages/core".into(),
            package_name: Some("@foundry/core".into()),
        };

        let report = analyze_change_radius(
            &history,
            &target,
            &graph,
            &ChangeRadiusPolicy::default(),
            &HistoryPolicy::default(),
            Some(365),
        );
        let ChangeRadiusReport::Available(data) = report else {
            panic!("expected available change radius report");
        };

        assert_eq!(data.commits[0].hash, "a1");
        assert_eq!(data.commits[1].hash, "Z1");
        assert_eq!(data.summary.package_combinations[0].packages[1], "a-pkg");
        assert_eq!(data.summary.package_combinations[1].packages[1], "Z-pkg");
    }
}
