use indexmap::IndexMap;
use rustc_hash::{FxHashMap, FxHashSet};
use serde::{Deserialize, Deserializer, Serialize, Serializer};

use crate::config::policy::{ChurnPolicy, HistoryPolicy};
use crate::discovery::{FileKind, classify_file, is_excluded_path};
use crate::evolution::git_log::{
    CommitComposition, GitCommit, classify_commit_composition, resolve_rename_aliases,
};
use crate::ordering::{Distribution, strict_less_percentile_u64};

pub const DAY_MS: i64 = 86_400_000;

pub const ROOT_OWNER: &str = "<root>";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum GitHistoryUnavailableReason {
    GitUnavailable,
    NotGitRepository,
    NotCollected,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AvailableGitHistory {
    pub analyzed_at: String,
    pub shallow: bool,
    pub commits: Vec<GitCommit>,
    pub tracked_files: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GitHistory {
    Available(AvailableGitHistory),
    Unavailable { reason: GitHistoryUnavailableReason },
}

impl Serialize for GitHistory {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Available(data) => serialize_available_report(data, serializer),
            Self::Unavailable { reason } => serialize_unavailable_report(*reason, serializer),
        }
    }
}

impl<'de> Deserialize<'de> for GitHistory {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        deserialize_availability_report(deserializer, Self::Available, |reason| Self::Unavailable {
            reason,
        })
    }
}

pub(crate) fn serialize_available_report<T: Serialize, S: Serializer>(
    inner: &T,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    #[derive(Serialize)]
    struct Envelope<'a, U: Serialize> {
        available: bool,
        #[serde(flatten)]
        inner: &'a U,
    }
    Envelope {
        available: true,
        inner,
    }
    .serialize(serializer)
}

pub(crate) fn serialize_unavailable_report<S: Serializer>(
    reason: GitHistoryUnavailableReason,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    #[derive(Serialize)]
    struct Envelope {
        available: bool,
        reason: GitHistoryUnavailableReason,
    }
    Envelope {
        available: false,
        reason,
    }
    .serialize(serializer)
}

pub(crate) fn deserialize_availability_report<'de, T, R, D, FA, FU>(
    deserializer: D,
    on_available: FA,
    on_unavailable: FU,
) -> Result<R, D::Error>
where
    T: serde::de::DeserializeOwned,
    D: Deserializer<'de>,
    FA: FnOnce(T) -> R,
    FU: FnOnce(GitHistoryUnavailableReason) -> R,
{
    let value = serde_json::Value::deserialize(deserializer)?;
    let available = value
        .get("available")
        .and_then(serde_json::Value::as_bool)
        .ok_or_else(|| serde::de::Error::missing_field("available"))?;
    if available {
        let data: T = serde_json::from_value(value).map_err(serde::de::Error::custom)?;
        Ok(on_available(data))
    } else {
        #[derive(Deserialize)]
        struct UnavailableFields {
            reason: GitHistoryUnavailableReason,
        }
        let fields: UnavailableFields =
            serde_json::from_value(value).map_err(serde::de::Error::custom)?;
        Ok(on_unavailable(fields.reason))
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EvolutionTarget {
    pub rel_path: String,

    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub package_name: Option<String>,
}

impl EvolutionTarget {
    #[must_use]
    pub fn id(&self) -> &str {
        self.package_name.as_deref().unwrap_or(&self.rel_path)
    }

    #[must_use]
    pub fn contains_file(&self, file: &str) -> bool {
        self.rel_path.is_empty()
            || file == self.rel_path
            || (file.starts_with(&self.rel_path)
                && file.as_bytes().get(self.rel_path.len()) == Some(&b'/'))
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModuleDependencyEdge {
    pub from_file: String,
    pub to_file: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub type_only: Option<bool>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceModuleGraph {
    pub modules: Vec<String>,
    pub edges: Vec<ModuleDependencyEdge>,
    pub owners: FxHashMap<String, String>,

    #[serde(default)]
    pub package_roots: FxHashMap<String, String>,
}

impl WorkspaceModuleGraph {
    #[must_use]
    pub fn owner_of<'a>(&'a self, file: &str) -> &'a str {
        if let Some(owner) = self.owners.get(file) {
            return owner.as_str();
        }
        let mut cursor = file;
        while let Some((dir, _)) = cursor.rsplit_once('/') {
            if let Some(owner) = self.package_roots.get(dir) {
                return owner.as_str();
            }
            cursor = dir;
        }
        ROOT_OWNER
    }

    #[must_use]
    pub fn package_edges(&self) -> FxHashSet<(String, String)> {
        let mut out = FxHashSet::default();
        for edge in &self.edges {
            if let (Some(from), Some(to)) = (
                self.owners.get(&edge.from_file),
                self.owners.get(&edge.to_file),
            ) && from != to
            {
                out.insert((from.clone(), to.clone()));
            }
        }
        out
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FilesByKind {
    pub config: usize,
    pub other: usize,
    pub source: usize,
    pub story: usize,
    pub test: usize,
}

impl FilesByKind {
    pub fn increment(&mut self, kind: FileKind) {
        match kind {
            FileKind::Config => self.config += 1,
            FileKind::Other => self.other += 1,
            FileKind::Source => self.source += 1,
            FileKind::Story => self.story += 1,
            FileKind::Test => self.test += 1,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OversizedPolicySnapshot {
    pub max_code_files_per_commit: usize,
    pub config_sweep_min_packages: usize,
}

impl From<&HistoryPolicy> for OversizedPolicySnapshot {
    fn from(policy: &HistoryPolicy) -> Self {
        Self {
            max_code_files_per_commit: policy.max_code_files_per_commit,
            config_sweep_min_packages: policy.config_sweep_min_packages,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EligibleCommit<'a> {
    pub commit: &'a GitCommit,
    pub composition: CommitComposition,
    pub files: Vec<String>,
    pub files_by_kind: FilesByKind,
    pub oversized: bool,
    pub packages: Vec<String>,
}

fn compute_since_ms(now: Option<i64>, window_days: Option<u64>) -> Option<i64> {
    let now = now?;
    let days = i64::try_from(window_days?).ok()?;
    let offset = days.checked_mul(DAY_MS)?;
    now.checked_sub(offset)
}

#[must_use]
pub fn collect_eligible_commits<'a>(
    history: &'a AvailableGitHistory,
    graph: &WorkspaceModuleGraph,
    policy: &HistoryPolicy,
    window_days: Option<u64>,
) -> Vec<EligibleCommit<'a>> {
    let aliases = resolve_rename_aliases(&history.commits);
    collect_eligible_commits_with_aliases(history, graph, policy, window_days, &aliases)
}

#[must_use]
pub(crate) fn collect_eligible_commits_with_aliases<'a>(
    history: &'a AvailableGitHistory,
    graph: &WorkspaceModuleGraph,
    policy: &HistoryPolicy,
    window_days: Option<u64>,
    aliases: &FxHashMap<String, String>,
) -> Vec<EligibleCommit<'a>> {
    let now = parse_iso_timestamp_ms(&history.analyzed_at);
    let since = compute_since_ms(now, window_days);
    let current: FxHashSet<&str> = history.tracked_files.iter().map(String::as_str).collect();

    let is_eligible_file = |file: &str| {
        current.contains(file)
            && !is_excluded_path(file)
            && policy.eligible_kinds.contains(&classify_file(file))
    };

    let mut result = Vec::new();
    for commit in &history.commits {
        if let Some(since_ms) = since
            && parse_iso_timestamp_ms(&commit.timestamp).is_some_and(|ts| ts < since_ms)
        {
            continue;
        }
        let mut files: Vec<String> = commit
            .files
            .iter()
            .map(|change| {
                aliases
                    .get(&change.path)
                    .cloned()
                    .unwrap_or_else(|| change.path.clone())
            })
            .filter(|file| is_eligible_file(file))
            .collect();
        files.sort();
        files.dedup();
        if files.is_empty() {
            continue;
        }

        let mut files_by_kind = FilesByKind::default();
        for file in &files {
            files_by_kind.increment(classify_file(file));
        }

        let mut packages: Vec<String> = files
            .iter()
            .map(|file| graph.owner_of(file))
            .filter(|&pkg| pkg != ROOT_OWNER)
            .map(str::to_owned)
            .collect();
        packages.sort();
        packages.dedup();

        let composition = classify_commit_composition(files.len(), files_by_kind.config, policy);
        let code_files = files
            .len()
            .saturating_sub(files_by_kind.config + files_by_kind.other);
        let oversized = code_files > policy.max_code_files_per_commit
            || (composition == CommitComposition::ConfigDominant
                && packages.len() >= policy.config_sweep_min_packages);

        result.push(EligibleCommit {
            commit,
            composition,
            files,
            files_by_kind,
            oversized,
            packages,
        });
    }
    result
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileOwnership {
    pub primary_author: String,
    pub primary_author_share: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileChurnRank {
    pub commit_percentile: f64,
    pub line_churn_percentile: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileChurn {
    pub file: String,
    pub kind: FileKind,
    pub commits: u64,
    pub additions: u64,
    pub deletions: u64,
    pub lines_changed: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub first_changed_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_changed_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub days_since_last_change: Option<i64>,
    pub authors: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ownership: Option<FileOwnership>,
    pub rank: FileChurnRank,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ChurnNodeKind {
    Package,
    Module,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChurnNode {
    pub id: String,
    pub kind: ChurnNodeKind,
    pub commits: u64,
    pub additions: u64,
    pub deletions: u64,
    pub lines_changed: u64,
    pub authors: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_changed_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub days_since_last_change: Option<i64>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChurnKindTotals {
    pub files: usize,
    pub commits: u64,
    pub lines_changed: u64,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChurnByKind {
    pub config: ChurnKindTotals,
    pub other: ChurnKindTotals,
    pub source: ChurnKindTotals,
    pub story: ChurnKindTotals,
    pub test: ChurnKindTotals,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChurnDistributions {
    pub commits_per_file: Distribution,
    pub lines_changed_per_file: Distribution,
    pub authors_per_file: Distribution,
    pub days_since_last_change: Distribution,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChurnSummary {
    pub files_analyzed: usize,
    pub deleted_files: usize,
    pub commits: u64,
    pub additions: u64,
    pub deletions: u64,
    pub lines_changed: u64,
    pub authors: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_changed_at: Option<String>,
    pub by_kind: ChurnByKind,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChurnHistoryInfo {
    pub window_days: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub since: Option<String>,
    pub analyzed_at: String,
    pub commits_analyzed: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub oldest_commit: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub newest_commit: Option<String>,
    pub history_complete: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChurnPopulation {
    pub files_analyzed: usize,
    pub commits: u64,
    pub distributions: ChurnDistributions,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChurnReportData {
    pub history: ChurnHistoryInfo,
    pub target: ChurnNode,
    pub summary: ChurnSummary,
    pub distributions: ChurnDistributions,
    pub files: Vec<FileChurn>,
    pub repository: ChurnPopulation,
}

#[derive(Debug, Clone, PartialEq)]
pub enum ChurnReport {
    Available(Box<ChurnReportData>),
    Unavailable { reason: GitHistoryUnavailableReason },
}

impl Serialize for ChurnReport {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Available(data) => serialize_available_report(data.as_ref(), serializer),
            Self::Unavailable { reason } => serialize_unavailable_report(*reason, serializer),
        }
    }
}

impl<'de> Deserialize<'de> for ChurnReport {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        deserialize_availability_report(
            deserializer,
            |data: ChurnReportData| Self::Available(Box::new(data)),
            |reason| Self::Unavailable { reason },
        )
    }
}

#[derive(Default)]
struct PathStats {
    additions: u64,
    deletions: u64,
    authors: IndexMap<String, u64>,
    first_changed_at: Option<String>,
    first_changed_at_ms: Option<i64>,
    last_changed_at: Option<String>,
    last_changed_at_ms: Option<i64>,
    window_commits: FxHashSet<String>,
}

struct UnrankedFileChurn {
    file: String,
    kind: FileKind,
    commits: u64,
    additions: u64,
    deletions: u64,
    lines_changed: u64,
    first_changed_at: Option<String>,
    last_changed_at: Option<String>,
    days_since_last_change: Option<i64>,
    authors: usize,
    ownership: Option<FileOwnership>,
}

#[must_use]
pub fn analyze_churn(
    history: &GitHistory,
    target: &EvolutionTarget,
    policy: &ChurnPolicy,
) -> ChurnReport {
    let history = match history {
        GitHistory::Available(history) => history,
        GitHistory::Unavailable { reason } => {
            return ChurnReport::Unavailable { reason: *reason };
        }
    };

    let now = parse_iso_timestamp_ms(&history.analyzed_at);
    let window_days = policy.window_days;
    let since = compute_since_ms(now, window_days);

    let commit_timestamps: Vec<Option<i64>> = history
        .commits
        .iter()
        .map(|commit| parse_iso_timestamp_ms(&commit.timestamp))
        .collect();
    let stats = collect_path_stats(history, &commit_timestamps, since);

    let tracked: Vec<&str> = history
        .tracked_files
        .iter()
        .map(String::as_str)
        .filter(|file| !is_excluded_path(file))
        .collect();
    let current: FxHashSet<&str> = tracked.iter().copied().collect();

    let empty = PathStats::default();
    let repository_files: Vec<UnrankedFileChurn> = tracked
        .iter()
        .map(|&file| build_unranked_file_churn(file, stats.get(file).unwrap_or(&empty), now))
        .collect();

    let mut commit_populations: FxHashMap<FileKind, Vec<u64>> = FxHashMap::default();
    let mut line_churn_populations: FxHashMap<FileKind, Vec<u64>> = FxHashMap::default();
    for file in &repository_files {
        commit_populations
            .entry(file.kind)
            .or_default()
            .push(file.commits);
        line_churn_populations
            .entry(file.kind)
            .or_default()
            .push(file.lines_changed);
    }
    for values in commit_populations.values_mut() {
        values.sort_unstable();
    }
    for values in line_churn_populations.values_mut() {
        values.sort_unstable();
    }

    let repository_files_analyzed = repository_files.len();
    let repository_distributions = compute_distributions(&repository_files, |f| {
        (
            f.authors,
            f.commits,
            f.days_since_last_change,
            f.lines_changed,
        )
    });

    let mut target_unranked: Vec<UnrankedFileChurn> = repository_files
        .into_iter()
        .filter(|f| target.contains_file(&f.file))
        .collect();
    target_unranked.sort_unstable_by(|a, b| a.file.cmp(&b.file));

    let files: Vec<FileChurn> = target_unranked
        .into_iter()
        .map(|unranked| {
            let commit_pop = commit_populations
                .get(&unranked.kind)
                .map_or(&[][..], Vec::as_slice);
            let line_pop = line_churn_populations
                .get(&unranked.kind)
                .map_or(&[][..], Vec::as_slice);
            FileChurn {
                file: unranked.file,
                kind: unranked.kind,
                commits: unranked.commits,
                additions: unranked.additions,
                deletions: unranked.deletions,
                lines_changed: unranked.lines_changed,
                first_changed_at: unranked.first_changed_at,
                last_changed_at: unranked.last_changed_at,
                days_since_last_change: unranked.days_since_last_change,
                authors: unranked.authors,
                ownership: unranked.ownership,
                rank: FileChurnRank {
                    commit_percentile: strict_less_percentile_u64(commit_pop, unranked.commits),
                    line_churn_percentile: strict_less_percentile_u64(
                        line_pop,
                        unranked.lines_changed,
                    ),
                },
            }
        })
        .collect();

    let deleted_files = stats
        .keys()
        .filter(|path| {
            target.contains_file(path)
                && !is_excluded_path(path)
                && !current.contains(path.as_str())
        })
        .count();

    let window_commits: Vec<&GitCommit> = history
        .commits
        .iter()
        .zip(commit_timestamps.iter())
        .filter(|(commit, ts)| {
            !commit.files.is_empty()
                && since.is_none_or(|since_ms| ts.is_some_and(|t| t >= since_ms))
        })
        .map(|(commit, _)| commit)
        .collect();
    let newest_commit = window_commits.first().map(|c| c.hash.clone());
    let oldest_commit = window_commits.last().map(|c| c.hash.clone());

    let summary = summarize_churn(&files, &stats, deleted_files);
    let target_distributions = compute_distributions(&files, |f| {
        (
            f.authors,
            f.commits,
            f.days_since_last_change,
            f.lines_changed,
        )
    });

    let target_days = summary
        .last_changed_at
        .as_deref()
        .and_then(|ts| now.and_then(|n| days_between(ts, n)));

    ChurnReport::Available(Box::new(ChurnReportData {
        history: ChurnHistoryInfo {
            window_days,
            since: since.map(format_iso_utc),
            analyzed_at: history.analyzed_at.clone(),
            commits_analyzed: window_commits.len(),
            oldest_commit,
            newest_commit,
            history_complete: !history.shallow,
        },
        target: ChurnNode {
            id: target.id().to_owned(),
            kind: ChurnNodeKind::Package,
            commits: summary.commits,
            additions: summary.additions,
            deletions: summary.deletions,
            lines_changed: summary.lines_changed,
            authors: summary.authors,
            last_changed_at: summary.last_changed_at.clone(),
            days_since_last_change: target_days,
        },
        summary,
        distributions: target_distributions,
        files,
        repository: ChurnPopulation {
            files_analyzed: repository_files_analyzed,
            commits: unique_commits(&tracked, &stats),
            distributions: repository_distributions,
        },
    }))
}

fn collect_path_stats(
    history: &AvailableGitHistory,
    commit_timestamps: &[Option<i64>],
    since: Option<i64>,
) -> FxHashMap<String, PathStats> {
    let mut stats: FxHashMap<String, PathStats> = FxHashMap::default();
    let aliases = resolve_rename_aliases(&history.commits);
    for (commit, &ts_ms) in history.commits.iter().zip(commit_timestamps.iter()) {
        let in_window = since.is_none_or(|since_ms| ts_ms.is_some_and(|ts| ts >= since_ms));
        for change in &commit.files {
            let path = aliases
                .get(&change.path)
                .map_or(change.path.as_str(), String::as_str);
            let record = stats.entry(path.to_owned()).or_default();
            if record.last_changed_at.is_none()
                || matches!((ts_ms, record.last_changed_at_ms), (Some(c), Some(cur)) if c > cur)
            {
                record.last_changed_at = Some(commit.timestamp.clone());
                record.last_changed_at_ms = ts_ms;
            }
            if record.first_changed_at.is_none()
                || matches!((record.first_changed_at_ms, ts_ms), (Some(first), Some(c)) if first > c)
            {
                record.first_changed_at = Some(commit.timestamp.clone());
                record.first_changed_at_ms = ts_ms;
            }
            if !in_window {
                continue;
            }
            record.window_commits.insert(commit.hash.clone());
            record.additions += change.additions.unwrap_or(0);
            record.deletions += change.deletions.unwrap_or(0);
            *record.authors.entry(commit.author.clone()).or_insert(0) += 1;
        }
    }
    stats
}

fn build_unranked_file_churn(file: &str, stats: &PathStats, now: Option<i64>) -> UnrankedFileChurn {
    let commits = stats.window_commits.len() as u64;
    let mut primary: Option<(&str, u64)> = None;
    for (author, &count) in &stats.authors {
        if primary.is_none_or(|(_, best)| count > best) {
            primary = Some((author.as_str(), count));
        }
    }
    let days_since_last_change = stats
        .last_changed_at_ms
        .and_then(|from_ms| now.map(|n| (n - from_ms).div_euclid(DAY_MS)));
    let ownership = primary.map(|(author, count)| FileOwnership {
        primary_author: author.to_owned(),
        primary_author_share: if commits == 0 {
            0.0
        } else {
            count as f64 / commits as f64
        },
    });
    UnrankedFileChurn {
        file: file.to_owned(),
        kind: classify_file(file),
        commits,
        additions: stats.additions,
        deletions: stats.deletions,
        lines_changed: stats.additions + stats.deletions,
        first_changed_at: stats.first_changed_at.clone(),
        last_changed_at: stats.last_changed_at.clone(),
        days_since_last_change,
        authors: stats.authors.len(),
        ownership,
    }
}

fn compute_distributions<T>(
    files: &[T],
    extract: impl Fn(&T) -> (usize, u64, Option<i64>, u64),
) -> ChurnDistributions {
    let mut authors = Vec::with_capacity(files.len());
    let mut commits = Vec::with_capacity(files.len());
    let mut days = Vec::new();
    let mut lines = Vec::with_capacity(files.len());
    for file in files {
        let (a, c, d, l) = extract(file);
        authors.push(a as f64);
        commits.push(c as f64);
        if let Some(day) = d {
            days.push(day as f64);
        }
        lines.push(l as f64);
    }
    ChurnDistributions {
        authors_per_file: Distribution::from_values(&authors),
        commits_per_file: Distribution::from_values(&commits),
        days_since_last_change: Distribution::from_values(&days),
        lines_changed_per_file: Distribution::from_values(&lines),
    }
}

fn unique_commits(files: &[&str], stats: &FxHashMap<String, PathStats>) -> u64 {
    let mut seen: FxHashSet<&str> = FxHashSet::default();
    for &file in files {
        if let Some(record) = stats.get(file) {
            for hash in &record.window_commits {
                seen.insert(hash.as_str());
            }
        }
    }
    seen.len() as u64
}

fn kind_totals(
    files: &[FileChurn],
    kind: FileKind,
    stats: &FxHashMap<String, PathStats>,
) -> ChurnKindTotals {
    let of_kind: Vec<&FileChurn> = files.iter().filter(|f| f.kind == kind).collect();
    let paths: Vec<&str> = of_kind.iter().map(|f| f.file.as_str()).collect();
    let lines_changed = of_kind.iter().map(|f| f.lines_changed).sum();
    ChurnKindTotals {
        files: of_kind.len(),
        commits: unique_commits(&paths, stats),
        lines_changed,
    }
}

fn summarize_churn(
    files: &[FileChurn],
    stats: &FxHashMap<String, PathStats>,
    deleted_files: usize,
) -> ChurnSummary {
    let mut authors: FxHashSet<&str> = FxHashSet::default();
    let mut last_changed_at: Option<String> = None;
    for file in files {
        if let Some(record) = stats.get(&file.file) {
            for author in record.authors.keys() {
                authors.insert(author.as_str());
            }
        }
        if let Some(ts) = &file.last_changed_at
            && is_later_timestamp(ts, last_changed_at.as_deref())
        {
            last_changed_at = Some(ts.clone());
        }
    }
    let additions: u64 = files.iter().map(|f| f.additions).sum();
    let deletions: u64 = files.iter().map(|f| f.deletions).sum();
    let all_paths: Vec<&str> = files.iter().map(|f| f.file.as_str()).collect();
    ChurnSummary {
        files_analyzed: files.len(),
        deleted_files,
        commits: unique_commits(&all_paths, stats),
        additions,
        deletions,
        lines_changed: additions + deletions,
        authors: authors.len(),
        last_changed_at,
        by_kind: ChurnByKind {
            config: kind_totals(files, FileKind::Config, stats),
            other: kind_totals(files, FileKind::Other, stats),
            source: kind_totals(files, FileKind::Source, stats),
            story: kind_totals(files, FileKind::Story, stats),
            test: kind_totals(files, FileKind::Test, stats),
        },
    }
}

#[must_use]
pub(crate) fn is_later_timestamp(candidate: &str, current: Option<&str>) -> bool {
    match current {
        None => true,
        Some(cur) => match (
            parse_iso_timestamp_ms(candidate),
            parse_iso_timestamp_ms(cur),
        ) {
            (Some(c), Some(cur_ms)) => c > cur_ms,
            _ => false,
        },
    }
}

#[must_use]
pub(crate) fn days_between(from: &str, to_ms: i64) -> Option<i64> {
    parse_iso_timestamp_ms(from).map(|from_ms| (to_ms - from_ms).div_euclid(DAY_MS))
}

#[must_use]
pub fn parse_iso_timestamp_ms(raw: &str) -> Option<i64> {
    let s = raw.trim();
    if !s.is_ascii() {
        return None;
    }
    let bytes = s.as_bytes();
    if bytes.len() < 10 || bytes[4] != b'-' || bytes[7] != b'-' {
        return None;
    }
    let year: i64 = s.get(0..4)?.parse().ok()?;
    let month: u32 = s.get(5..7)?.parse().ok()?;
    let day: u32 = s.get(8..10)?.parse().ok()?;
    if !(1..=12).contains(&month) || !(1..=days_in_month(year, month)).contains(&day) {
        return None;
    }
    let days = days_from_civil(year, month, day);
    if bytes.len() == 10 {
        return Some(days * DAY_MS);
    }
    if !matches!(bytes[10], b'T' | b't' | b' ') {
        return None;
    }
    let time_and_tz = s.get(11..)?;
    if time_and_tz.len() < 8 {
        return None;
    }
    let tb = time_and_tz.as_bytes();
    if tb[2] != b':' || tb[5] != b':' {
        return None;
    }
    let hour: u64 = time_and_tz.get(0..2)?.parse().ok()?;
    let minute: u64 = time_and_tz.get(3..5)?.parse().ok()?;
    let second: u64 = time_and_tz.get(6..8)?.parse().ok()?;
    if hour > 23 || minute > 59 || second > 60 {
        return None;
    }
    let mut rest = time_and_tz.get(8..)?;
    let mut millis: u64 = 0;
    if let Some(after_dot) = rest.strip_prefix('.') {
        let frac_len = after_dot.bytes().take_while(u8::is_ascii_digit).count();
        if frac_len == 0 {
            return None;
        }
        let frac = &after_dot[..frac_len];
        let mut scale = 100u64;
        for b in frac.bytes().take(3) {
            millis += u64::from(b - b'0') * scale;
            scale /= 10;
        }
        rest = &after_dot[frac_len..];
    }
    let offset_ms: i64 = if rest.is_empty() || rest == "Z" || rest == "z" {
        0
    } else {
        let sign: i64 = match rest.as_bytes()[0] {
            b'+' => 1,
            b'-' => -1,
            _ => return None,
        };
        let tz = &rest[1..];
        let (tz_h, tz_m): (i64, i64) = if tz.len() == 5 && tz.as_bytes()[2] == b':' {
            (tz[0..2].parse().ok()?, tz[3..5].parse().ok()?)
        } else if tz.len() == 4 {
            (tz[0..2].parse().ok()?, tz[2..4].parse().ok()?)
        } else if tz.len() == 2 {
            (tz[0..2].parse().ok()?, 0)
        } else {
            return None;
        };
        if !(0..=23).contains(&tz_h) || !(0..=59).contains(&tz_m) {
            return None;
        }
        sign * (tz_h * 3_600_000 + tz_m * 60_000)
    };
    let time_ms = (hour * 3_600_000 + minute * 60_000 + second * 1_000 + millis) as i64;
    Some(days * DAY_MS + time_ms - offset_ms)
}

#[must_use]
pub fn format_iso_utc(epoch_ms: i64) -> String {
    let days = epoch_ms.div_euclid(DAY_MS);
    let rem_ms = epoch_ms.rem_euclid(DAY_MS) as u64;
    let (year, month, day) = civil_from_days(days);
    let hours = rem_ms / 3_600_000;
    let minutes = (rem_ms % 3_600_000) / 60_000;
    let seconds = (rem_ms % 60_000) / 1_000;
    let millis = rem_ms % 1_000;
    format!("{year:04}-{month:02}-{day:02}T{hours:02}:{minutes:02}:{seconds:02}.{millis:03}Z")
}

const fn days_in_month(year: i64, month: u32) -> u32 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if (year % 4 == 0 && year % 100 != 0) || year % 400 == 0 {
                29
            } else {
                28
            }
        }
        _ => 0,
    }
}

fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let y = year - i64::from(month <= 2);
    let era = y.div_euclid(400);
    let yoe = (y - era * 400) as u64;
    let m_adj = if month > 2 {
        u64::from(month) - 3
    } else {
        u64::from(month) + 9
    };
    let doy = (153 * m_adj + 2) / 5 + u64::from(day) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe as i64 - 719_468
}

fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = (if mp < 10 { mp + 3 } else { mp - 9 }) as u32;
    let year = y + i64::from(m <= 2);
    (year, m, d)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::evolution::git_log::GitFileChange;

    fn file_change(path: &str, add: u64, del: u64) -> GitFileChange {
        GitFileChange {
            path: path.into(),
            previous_path: None,
            additions: Some(add),
            deletions: Some(del),
        }
    }

    #[test]
    fn parses_and_formats_iso_timestamps_with_offsets() {
        assert_eq!(parse_iso_timestamp_ms("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(format_iso_utc(0), "1970-01-01T00:00:00.000Z");

        let utc = parse_iso_timestamp_ms("2026-11-01T12:00:00.250Z").unwrap();
        let plus2 = parse_iso_timestamp_ms("2026-11-01T14:00:00.25+02:00").unwrap();
        let minus5 = parse_iso_timestamp_ms("2026-11-01T07:00:00.250-05:00").unwrap();
        assert_eq!(utc, plus2);
        assert_eq!(utc, minus5);
        assert_eq!(format_iso_utc(utc), "2026-11-01T12:00:00.250Z");
    }

    #[test]
    fn validates_gregorian_calendar_dates_and_leap_years() {
        let leap_2024 = parse_iso_timestamp_ms("2024-02-29T00:00:00Z").unwrap();
        assert_eq!(format_iso_utc(leap_2024), "2024-02-29T00:00:00.000Z");

        let leap_2000 = parse_iso_timestamp_ms("2000-02-29T00:00:00Z").unwrap();
        assert_eq!(format_iso_utc(leap_2000), "2000-02-29T00:00:00.000Z");
        assert!(parse_iso_timestamp_ms("2000-02-29").is_some());

        assert_eq!(parse_iso_timestamp_ms("2023-02-29T00:00:00Z"), None);
        assert_eq!(parse_iso_timestamp_ms("1900-02-29T00:00:00Z"), None);
        assert_eq!(parse_iso_timestamp_ms("1900-02-29"), None);
        assert_eq!(parse_iso_timestamp_ms("2024-02-31T00:00:00Z"), None);
        assert_eq!(parse_iso_timestamp_ms("2024-04-31T00:00:00Z"), None);
        assert_eq!(parse_iso_timestamp_ms("2024-02-00T00:00:00Z"), None);
    }

    #[test]
    fn analyzes_churn_window_renames_rankings_and_deleted_files() {
        let history = GitHistory::Available(AvailableGitHistory {
            analyzed_at: "2026-11-11T00:00:00.000Z".into(),
            shallow: false,
            tracked_files: vec![
                "packages/core/src/a.ts".into(),
                "packages/core/src/b.ts".into(),
                "packages/core/src/a.test.ts".into(),
                "packages/core/dist/bundle.js".into(),
                "packages/other/src/c.ts".into(),
            ],
            commits: vec![
                GitCommit {
                    hash: "c3".into(),
                    timestamp: "2026-11-10T00:00:00Z".into(),
                    author: "Alice".into(),
                    files: vec![
                        GitFileChange {
                            path: "packages/core/src/a.ts".into(),
                            previous_path: Some("packages/core/src/a-old.ts".into()),
                            additions: Some(10),
                            deletions: Some(2),
                        },
                        file_change("packages/core/src/a.test.ts", 5, 0),
                    ],
                },
                GitCommit {
                    hash: "c2".into(),
                    timestamp: "2026-11-05T00:00:00Z".into(),
                    author: "Bob".into(),
                    files: vec![
                        file_change("packages/core/src/a-old.ts", 20, 4),
                        file_change("packages/core/src/deleted.ts", 3, 1),
                    ],
                },
                GitCommit {
                    hash: "c1".into(),
                    timestamp: "2025-01-01T00:00:00Z".into(),
                    author: "Cara".into(),
                    files: vec![file_change("packages/core/src/a-old.ts", 100, 0)],
                },
            ],
        });

        let target = EvolutionTarget {
            rel_path: "packages/core".into(),
            package_name: Some("@foundry/core".into()),
        };
        let policy = ChurnPolicy {
            window_days: Some(365),
            top_files: 5,
        };
        let report = analyze_churn(&history, &target, &policy);
        let ChurnReport::Available(data) = report else {
            panic!("expected available churn report");
        };

        assert_eq!(data.target.id, "@foundry/core");
        assert_eq!(data.summary.files_analyzed, 3);
        assert_eq!(data.summary.deleted_files, 1);
        assert_eq!(data.summary.commits, 2);
        assert_eq!(data.summary.authors, 2);
        assert_eq!(data.history.commits_analyzed, 2);
        assert_eq!(data.history.newest_commit.as_deref(), Some("c3"));
        assert_eq!(data.history.oldest_commit.as_deref(), Some("c2"));
        assert!(data.history.history_complete);

        let a = data
            .files
            .iter()
            .find(|f| f.file == "packages/core/src/a.ts")
            .unwrap();
        assert_eq!(a.commits, 2);
        assert_eq!(a.additions, 30);
        assert_eq!(a.deletions, 6);
        assert_eq!(a.lines_changed, 36);
        assert_eq!(a.days_since_last_change, Some(1));
        assert_eq!(a.first_changed_at.as_deref(), Some("2025-01-01T00:00:00Z"));
        assert_eq!(a.last_changed_at.as_deref(), Some("2026-11-10T00:00:00Z"));
        assert_eq!(a.authors, 2);
        assert_eq!(
            a.ownership.as_ref().map(|o| o.primary_author.as_str()),
            Some("Alice")
        );

        assert!((a.rank.commit_percentile - (2.0 / 3.0)).abs() < 1e-12);

        let json = serde_json::to_value(ChurnReport::Available(data)).unwrap();
        assert_eq!(json["available"], serde_json::Value::Bool(true));
        assert_eq!(json["target"]["kind"], "package");
    }

    #[test]
    fn serializes_unavailable_report_with_boolean_flag() {
        let report = ChurnReport::Unavailable {
            reason: GitHistoryUnavailableReason::NotCollected,
        };
        let json = serde_json::to_value(&report).unwrap();
        assert_eq!(json["available"], serde_json::Value::Bool(false));
        assert_eq!(json["reason"], "not-collected");
        let roundtrip: ChurnReport = serde_json::from_value(json).unwrap();
        assert_eq!(roundtrip, report);
    }

    #[test]
    fn handles_available_empty_history_window_and_shallow_flag() {
        let target = EvolutionTarget {
            rel_path: "apps/a".into(),
            package_name: Some("@s/a".into()),
        };
        let policy = ChurnPolicy {
            window_days: Some(365),
            top_files: 5,
        };

        let shallow_history = GitHistory::Available(AvailableGitHistory {
            analyzed_at: "2027-01-01T00:00:00.000Z".into(),
            shallow: true,
            tracked_files: Vec::new(),
            commits: Vec::new(),
        });
        let ChurnReport::Available(shallow_data) =
            analyze_churn(&shallow_history, &target, &policy)
        else {
            panic!("expected available churn report");
        };
        assert!(shallow_data.files.is_empty());
        assert_eq!(shallow_data.history.analyzed_at, "2027-01-01T00:00:00.000Z");
        assert_eq!(
            shallow_data.history.since.as_deref(),
            Some("2026-01-01T00:00:00.000Z")
        );
        assert_eq!(shallow_data.history.commits_analyzed, 0);
        assert_eq!(shallow_data.history.oldest_commit, None);
        assert_eq!(shallow_data.history.newest_commit, None);
        assert!(!shallow_data.history.history_complete);

        let full_history = GitHistory::Available(AvailableGitHistory {
            analyzed_at: "2027-01-01T00:00:00.000Z".into(),
            shallow: false,
            tracked_files: Vec::new(),
            commits: Vec::new(),
        });
        let ChurnReport::Available(full_data) = analyze_churn(&full_history, &target, &policy)
        else {
            panic!("expected available churn report");
        };
        assert!(full_data.history.history_complete);
    }
}
