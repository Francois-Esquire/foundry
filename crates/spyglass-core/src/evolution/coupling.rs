use rustc_hash::{FxHashMap, FxHashSet};
use serde::{Deserialize, Deserializer, Serialize, Serializer};

use crate::config::policy::{ChangeCouplingPolicy, HistoryPolicy};
use crate::discovery::{FileKind, classify_file};
use crate::evolution::churn::{
    EvolutionTarget, GitHistory, GitHistoryUnavailableReason, OversizedPolicySnapshot,
    WorkspaceModuleGraph, collect_eligible_commits, deserialize_availability_report,
    parse_iso_timestamp_ms, serialize_available_report, serialize_unavailable_report,
};
use crate::ordering::{js_locale_compare, share};

crate::wire_enum! {

    pub enum StaticRelation {
        LeftToRight = "left-to-right",
        RightToLeft = "right-to-left",
        Bidirectional = "bidirectional",
        None = "none",
        Unmeasured = "unmeasured",
    }
}

crate::wire_enum! {

    #[derive(PartialOrd, Ord)]
    pub enum StaticPathRelation {
        Direct = "direct",
        Indirect = "indirect",
        None = "none",
        Unmeasured = "unmeasured",
    }
}

crate::wire_enum! {

    #[derive(PartialOrd, Ord)]
    pub enum CouplingContext {
        SourceSource = "source-source",
        SourceTest = "source-test",
        TestTest = "test-test",
        ConfigConfig = "config-config",
        StoryRelated = "story-related",
        Mixed = "mixed",
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum CouplingScope {
    SamePackage,
    CrossPackage,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangeCouplingPair {
    pub left: String,
    pub right: String,
    pub left_commits: usize,
    pub right_commits: usize,
    pub co_change_commits: usize,
    pub left_conditional: f64,
    pub right_conditional: f64,
    pub jaccard: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_co_changed_at: Option<String>,
    pub static_relation: StaticRelation,
    pub static_path: StaticPathRelation,
}

pub type PackageChangeCoupling = ChangeCouplingPair;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileChangeCouplingPair {
    pub left: String,
    pub right: String,
    pub left_commits: usize,
    pub right_commits: usize,
    pub co_change_commits: usize,
    pub left_conditional: f64,
    pub right_conditional: f64,
    pub jaccard: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_co_changed_at: Option<String>,
    pub static_relation: StaticRelation,
    pub static_path: StaticPathRelation,
    pub context: CouplingContext,
    pub left_package: String,
    pub right_package: String,
    pub scope: CouplingScope,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StrongestPartner {
    pub file: String,
    pub conditional: f64,
    pub jaccard: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileCouplingSummary {
    pub file: String,
    pub partners: usize,
    pub strongest: StrongestPartner,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangeCouplingHistory {
    pub commits_considered: usize,
    pub commits_excluded: usize,
    pub observed_file_pairs: usize,
    pub oversized: OversizedPolicySnapshot,
    pub window_days: Option<u64>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangeCouplingSummary {
    pub file_pairs: usize,
    pub same_package_pairs: usize,
    pub cross_package_pairs: usize,
    pub file_pairs_without_static_edge: usize,
    pub file_pairs_without_static_path: usize,
    pub package_pairs: usize,
    pub package_pairs_without_static_edge: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangeCouplingReportData {
    pub target: String,
    pub history: ChangeCouplingHistory,
    pub summary: ChangeCouplingSummary,
    pub file_pairs: Vec<FileChangeCouplingPair>,
    pub package_pairs: Vec<PackageChangeCoupling>,
    pub files: Vec<FileCouplingSummary>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum ChangeCouplingReport {
    Available(Box<ChangeCouplingReportData>),
    Unavailable { reason: GitHistoryUnavailableReason },
}

impl Serialize for ChangeCouplingReport {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Available(data) => serialize_available_report(data.as_ref(), serializer),
            Self::Unavailable { reason } => serialize_unavailable_report(*reason, serializer),
        }
    }
}

impl<'de> Deserialize<'de> for ChangeCouplingReport {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        deserialize_availability_report(
            deserializer,
            |data: ChangeCouplingReportData| Self::Available(Box::new(data)),
            |reason| Self::Unavailable { reason },
        )
    }
}

#[derive(Debug, Clone, Default)]
pub struct Reachability {
    out: FxHashMap<String, Vec<String>>,
    memo: FxHashMap<String, FxHashSet<String>>,
}

impl Reachability {
    #[must_use]
    pub fn new<'a>(edges: impl IntoIterator<Item = (&'a str, &'a str)>) -> Self {
        let mut adj: FxHashMap<String, FxHashSet<String>> = FxHashMap::default();
        for (from, to) in edges {
            adj.entry(from.to_owned())
                .or_default()
                .insert(to.to_owned());
        }
        let out = adj
            .into_iter()
            .map(|(k, v)| (k, v.into_iter().collect()))
            .collect();
        Self {
            out,
            memo: FxHashMap::default(),
        }
    }

    pub fn connected(&mut self, a: &str, b: &str) -> bool {
        self.reachable(a).contains(b) || self.reachable(b).contains(a)
    }

    fn reachable(&mut self, from: &str) -> &FxHashSet<String> {
        if !self.memo.contains_key(from) {
            let mut seen: FxHashSet<String> = FxHashSet::default();
            let mut stack: Vec<String> = vec![from.to_owned()];
            while let Some(node) = stack.pop() {
                if let Some(neighbors) = self.out.get(&node) {
                    for next in neighbors {
                        if seen.insert(next.clone()) {
                            stack.push(next.clone());
                        }
                    }
                }
            }
            self.memo.insert(from.to_owned(), seen);
        }
        &self.memo[from]
    }
}

struct PairSupport {
    count: usize,
    last_at: String,
    last_at_ms: Option<i64>,
}

#[derive(Default)]
struct PairTable {
    commits: FxHashMap<String, usize>,
    pairs: FxHashMap<(String, String), PairSupport>,
}

impl PairTable {
    fn record(&mut self, nodes: &[String], timestamp: &str, timestamp_ms: Option<i64>) {
        for node in nodes {
            *self.commits.entry(node.clone()).or_insert(0) += 1;
        }
        for (i, left) in nodes.iter().enumerate() {
            for right in &nodes[i + 1..] {
                let key = (left.clone(), right.clone());
                match self.pairs.get_mut(&key) {
                    None => {
                        self.pairs.insert(
                            key,
                            PairSupport {
                                count: 1,
                                last_at: timestamp.to_owned(),
                                last_at_ms: timestamp_ms,
                            },
                        );
                    }
                    Some(support) => {
                        support.count += 1;
                        if matches!((timestamp_ms, support.last_at_ms), (Some(c), Some(cur)) if c > cur)
                        {
                            support.last_at = timestamp.to_owned();
                            support.last_at_ms = timestamp_ms;
                        }
                    }
                }
            }
        }
    }
}

struct StaticGraph {
    edges: FxHashMap<String, FxHashSet<String>>,
    measured: FxHashSet<String>,
    reach: Reachability,
}

impl StaticGraph {
    fn new(raw_edges: FxHashSet<(String, String)>, measured: FxHashSet<String>) -> Self {
        let reach = Reachability::new(raw_edges.iter().map(|(a, b)| (a.as_str(), b.as_str())));
        let mut edges: FxHashMap<String, FxHashSet<String>> = FxHashMap::default();
        for (from, to) in raw_edges {
            edges.entry(from).or_default().insert(to);
        }
        Self {
            edges,
            measured,
            reach,
        }
    }

    fn has_edge(&self, from: &str, to: &str) -> bool {
        self.edges
            .get(from)
            .is_some_and(|targets| targets.contains(to))
    }

    fn relation(&self, left: &str, right: &str) -> StaticRelation {
        if !(self.measured.contains(left) && self.measured.contains(right)) {
            return StaticRelation::Unmeasured;
        }
        let forward = self.has_edge(left, right);
        let backward = self.has_edge(right, left);
        match (forward, backward) {
            (true, true) => StaticRelation::Bidirectional,
            (true, false) => StaticRelation::LeftToRight,
            (false, true) => StaticRelation::RightToLeft,
            (false, false) => StaticRelation::None,
        }
    }

    fn path(&mut self, left: &str, right: &str, relation: StaticRelation) -> StaticPathRelation {
        match relation {
            StaticRelation::Unmeasured => StaticPathRelation::Unmeasured,
            StaticRelation::LeftToRight
            | StaticRelation::RightToLeft
            | StaticRelation::Bidirectional => StaticPathRelation::Direct,
            StaticRelation::None => {
                if self.reach.connected(left, right) {
                    StaticPathRelation::Indirect
                } else {
                    StaticPathRelation::None
                }
            }
        }
    }
}

#[must_use]
pub fn coupling_context_of(left: FileKind, right: FileKind) -> CouplingContext {
    if left == FileKind::Story || right == FileKind::Story {
        return CouplingContext::StoryRelated;
    }
    match (left, right) {
        (FileKind::Config, FileKind::Config) => CouplingContext::ConfigConfig,
        (FileKind::Source, FileKind::Source) => CouplingContext::SourceSource,
        (FileKind::Source, FileKind::Test) | (FileKind::Test, FileKind::Source) => {
            CouplingContext::SourceTest
        }
        (FileKind::Test, FileKind::Test) => CouplingContext::TestTest,
        _ => CouplingContext::Mixed,
    }
}

#[must_use]
pub fn analyze_change_coupling(
    history: &GitHistory,
    target: &EvolutionTarget,
    graph: &WorkspaceModuleGraph,
    coupling_policy: &ChangeCouplingPolicy,
    history_policy: &HistoryPolicy,
    window_days: Option<u64>,
) -> ChangeCouplingReport {
    let history = match history {
        GitHistory::Available(history) => history,
        GitHistory::Unavailable { reason } => {
            return ChangeCouplingReport::Unavailable { reason: *reason };
        }
    };

    let mut files_table = PairTable::default();
    let mut packages_table = PairTable::default();
    let mut commits_considered = 0usize;
    let mut commits_excluded = 0usize;

    for eligible in collect_eligible_commits(history, graph, history_policy, window_days) {
        if eligible.oversized || eligible.files.len() > coupling_policy.max_paired_files_per_commit
        {
            commits_excluded += 1;
            continue;
        }
        commits_considered += 1;
        let timestamp_ms = parse_iso_timestamp_ms(&eligible.commit.timestamp);
        files_table.record(&eligible.files, &eligible.commit.timestamp, timestamp_ms);
        packages_table.record(&eligible.packages, &eligible.commit.timestamp, timestamp_ms);
    }

    let module_edges: FxHashSet<(String, String)> = graph
        .edges
        .iter()
        .map(|edge| (edge.from_file.clone(), edge.to_file.clone()))
        .collect();
    let module_measured: FxHashSet<String> = graph.modules.iter().cloned().collect();
    let mut module_graph = StaticGraph::new(module_edges, module_measured);

    let package_edges = graph.package_edges();
    let package_measured: FxHashSet<String> = graph.owners.values().cloned().collect();
    let mut package_graph = StaticGraph::new(package_edges, package_measured);

    let target_package = target.id().to_owned();

    let raw_file_pairs = strong_pairs(
        &files_table,
        coupling_policy,
        |node| target.contains_file(node),
        &mut module_graph,
    );
    let file_pairs: Vec<FileChangeCouplingPair> = raw_file_pairs
        .into_iter()
        .map(|pair| {
            let left_package = graph.owner_of(&pair.left).to_owned();
            let right_package = graph.owner_of(&pair.right).to_owned();
            let scope = if left_package == right_package {
                CouplingScope::SamePackage
            } else {
                CouplingScope::CrossPackage
            };
            let context =
                coupling_context_of(classify_file(&pair.left), classify_file(&pair.right));
            FileChangeCouplingPair {
                left: pair.left,
                right: pair.right,
                left_commits: pair.left_commits,
                right_commits: pair.right_commits,
                co_change_commits: pair.co_change_commits,
                left_conditional: pair.left_conditional,
                right_conditional: pair.right_conditional,
                jaccard: pair.jaccard,
                last_co_changed_at: pair.last_co_changed_at,
                static_relation: pair.static_relation,
                static_path: pair.static_path,
                context,
                left_package,
                right_package,
                scope,
            }
        })
        .collect();

    let package_pairs: Vec<PackageChangeCoupling> = strong_pairs(
        &packages_table,
        coupling_policy,
        |node| node == target_package,
        &mut package_graph,
    );

    let files = build_file_summaries(&file_pairs, |file| target.contains_file(file));

    let same_package_pairs = file_pairs
        .iter()
        .filter(|p| p.scope == CouplingScope::SamePackage)
        .count();
    let cross_package_pairs = file_pairs
        .iter()
        .filter(|p| p.scope == CouplingScope::CrossPackage)
        .count();
    let file_pairs_without_static_edge = file_pairs
        .iter()
        .filter(|p| p.static_relation == StaticRelation::None)
        .count();
    let file_pairs_without_static_path = file_pairs
        .iter()
        .filter(|p| p.static_path == StaticPathRelation::None)
        .count();
    let package_pairs_without_static_edge = package_pairs
        .iter()
        .filter(|p| p.static_relation == StaticRelation::None)
        .count();

    ChangeCouplingReport::Available(Box::new(ChangeCouplingReportData {
        target: target_package,
        history: ChangeCouplingHistory {
            commits_considered,
            commits_excluded,
            observed_file_pairs: files_table.pairs.len(),
            oversized: OversizedPolicySnapshot::from(history_policy),
            window_days,
        },
        summary: ChangeCouplingSummary {
            file_pairs: file_pairs.len(),
            same_package_pairs,
            cross_package_pairs,
            file_pairs_without_static_edge,
            file_pairs_without_static_path,
            package_pairs: package_pairs.len(),
            package_pairs_without_static_edge,
        },
        file_pairs,
        package_pairs,
        files,
    }))
}

fn strong_pairs(
    table: &PairTable,
    policy: &ChangeCouplingPolicy,
    involves: impl Fn(&str) -> bool,
    graph: &mut StaticGraph,
) -> Vec<ChangeCouplingPair> {
    let mut pairs = Vec::new();
    for ((left, right), support) in &table.pairs {
        if !(involves(left) || involves(right)) {
            continue;
        }
        if support.count < policy.min_co_change_commits {
            continue;
        }
        let left_commits = table.commits.get(left).copied().unwrap_or(0);
        let right_commits = table.commits.get(right).copied().unwrap_or(0);
        let left_conditional = share(support.count, left_commits);
        let right_conditional = share(support.count, right_commits);
        let jaccard = share(
            support.count,
            (left_commits + right_commits).saturating_sub(support.count),
        );
        if left_conditional < policy.min_conditional
            && right_conditional < policy.min_conditional
            && jaccard < policy.min_jaccard
        {
            continue;
        }
        let static_relation = graph.relation(left, right);
        let static_path = graph.path(left, right, static_relation);
        pairs.push(ChangeCouplingPair {
            left: left.clone(),
            right: right.clone(),
            left_commits,
            right_commits,
            co_change_commits: support.count,
            left_conditional,
            right_conditional,
            jaccard,
            last_co_changed_at: Some(support.last_at.clone()),
            static_relation,
            static_path,
        });
    }

    pairs.sort_by(|a, b| {
        b.co_change_commits
            .cmp(&a.co_change_commits)
            .then_with(|| b.jaccard.total_cmp(&a.jaccard))
            .then_with(|| {
                b.left_conditional
                    .max(b.right_conditional)
                    .total_cmp(&a.left_conditional.max(a.right_conditional))
            })
            .then_with(|| js_locale_compare(&a.left, &b.left))
            .then_with(|| js_locale_compare(&a.right, &b.right))
    });
    pairs
}

fn build_file_summaries(
    pairs: &[FileChangeCouplingPair],
    in_target: impl Fn(&str) -> bool,
) -> Vec<FileCouplingSummary> {
    let mut by_file: FxHashMap<String, FileCouplingSummary> = FxHashMap::default();
    let mut consider = |file: &str, partner: &str, conditional: f64, jaccard: f64| {
        if !in_target(file) {
            return;
        }
        match by_file.get_mut(file) {
            None => {
                by_file.insert(
                    file.to_owned(),
                    FileCouplingSummary {
                        file: file.to_owned(),
                        partners: 1,
                        strongest: StrongestPartner {
                            file: partner.to_owned(),
                            conditional,
                            jaccard,
                        },
                    },
                );
            }
            Some(current) => {
                current.partners += 1;
                let best = &current.strongest;
                let better = match jaccard.total_cmp(&best.jaccard) {
                    std::cmp::Ordering::Greater => true,
                    std::cmp::Ordering::Less => false,
                    std::cmp::Ordering::Equal => match conditional.total_cmp(&best.conditional) {
                        std::cmp::Ordering::Greater => true,
                        std::cmp::Ordering::Less => false,
                        std::cmp::Ordering::Equal => {
                            js_locale_compare(partner, best.file.as_str())
                                == std::cmp::Ordering::Less
                        }
                    },
                };
                if better {
                    current.strongest = StrongestPartner {
                        file: partner.to_owned(),
                        conditional,
                        jaccard,
                    };
                }
            }
        }
    };

    for pair in pairs {
        consider(&pair.left, &pair.right, pair.left_conditional, pair.jaccard);
        consider(
            &pair.right,
            &pair.left,
            pair.right_conditional,
            pair.jaccard,
        );
    }

    let mut out: Vec<FileCouplingSummary> = by_file.into_values().collect();
    out.sort_by(|a, b| {
        b.partners
            .cmp(&a.partners)
            .then_with(|| js_locale_compare(&a.file, &b.file))
    });
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::evolution::churn::{AvailableGitHistory, ModuleDependencyEdge};
    use crate::evolution::git_log::{GitCommit, GitFileChange};

    fn commit(hash: &str, ts: &str, files: &[&str]) -> GitCommit {
        GitCommit {
            hash: hash.into(),
            timestamp: ts.into(),
            author: "Dev".into(),
            files: files
                .iter()
                .map(|&f| GitFileChange {
                    path: f.into(),
                    previous_path: None,
                    additions: Some(1),
                    deletions: Some(0),
                })
                .collect(),
        }
    }

    #[test]
    fn detects_direct_indirect_and_unconnected_temporal_coupling() {
        let a = "packages/core/src/a.ts";
        let b = "packages/core/src/b.ts";
        let c = "packages/core/src/c.ts";
        let d = "packages/other/src/d.ts";

        let history = GitHistory::Available(AvailableGitHistory {
            analyzed_at: "2026-11-10T00:00:00Z".into(),
            shallow: false,
            tracked_files: vec![a.into(), b.into(), c.into(), d.into()],
            commits: vec![
                commit("h3", "2026-11-09T00:00:00Z", &[a, c, d]),
                commit("h2", "2026-11-08T00:00:00Z", &[a, c, d]),
                commit("h1", "2026-11-07T00:00:00Z", &[a, c, d]),
            ],
        });

        let mut owners = FxHashMap::default();
        owners.insert(a.into(), "@foundry/core".into());
        owners.insert(b.into(), "@foundry/core".into());
        owners.insert(c.into(), "@foundry/core".into());
        owners.insert(d.into(), "@foundry/other".into());

        let graph = WorkspaceModuleGraph {
            modules: vec![a.into(), b.into(), c.into(), d.into()],
            edges: vec![
                ModuleDependencyEdge {
                    from_file: a.into(),
                    to_file: b.into(),
                    type_only: None,
                },
                ModuleDependencyEdge {
                    from_file: b.into(),
                    to_file: c.into(),
                    type_only: None,
                },
            ],
            owners,
            package_roots: FxHashMap::default(),
        };

        let target = EvolutionTarget {
            rel_path: "packages/core".into(),
            package_name: Some("@foundry/core".into()),
        };

        let report = analyze_change_coupling(
            &history,
            &target,
            &graph,
            &ChangeCouplingPolicy::default(),
            &HistoryPolicy::default(),
            Some(365),
        );
        let ChangeCouplingReport::Available(data) = report else {
            panic!("expected available coupling report");
        };

        assert_eq!(data.history.commits_considered, 3);
        assert_eq!(data.history.commits_excluded, 0);
        assert_eq!(data.summary.file_pairs, 3);
        assert_eq!(data.summary.same_package_pairs, 1);
        assert_eq!(data.summary.cross_package_pairs, 2);

        let ac = data
            .file_pairs
            .iter()
            .find(|p| p.left == a && p.right == c)
            .unwrap();
        assert_eq!(ac.static_relation, StaticRelation::None);
        assert_eq!(ac.static_path, StaticPathRelation::Indirect);
        assert_eq!(ac.context, CouplingContext::SourceSource);

        let ad = data
            .file_pairs
            .iter()
            .find(|p| p.left == a && p.right == d)
            .unwrap();
        assert_eq!(ad.static_relation, StaticRelation::None);
        assert_eq!(ad.static_path, StaticPathRelation::None);
        assert_eq!(ad.scope, CouplingScope::CrossPackage);

        assert_eq!(data.summary.file_pairs_without_static_edge, 3);
        assert_eq!(data.summary.file_pairs_without_static_path, 2);
        assert_eq!(data.package_pairs.len(), 1);
        assert_eq!(data.package_pairs[0].co_change_commits, 3);
    }

    #[test]
    fn classifies_coupling_contexts() {
        assert_eq!(
            coupling_context_of(FileKind::Story, FileKind::Source),
            CouplingContext::StoryRelated
        );
        assert_eq!(
            coupling_context_of(FileKind::Test, FileKind::Source),
            CouplingContext::SourceTest
        );
        assert_eq!(
            coupling_context_of(FileKind::Config, FileKind::Source),
            CouplingContext::Mixed
        );
    }

    #[test]
    fn uses_locale_order_for_pair_and_summary_tie_breaks() {
        let z = "packages/core/src/Z.ts";
        let a = "packages/core/src/a.ts";
        let m = "packages/core/src/m.ts";

        let history = GitHistory::Available(AvailableGitHistory {
            analyzed_at: "2026-11-10T00:00:00Z".into(),
            shallow: false,
            tracked_files: vec![z.into(), a.into(), m.into()],
            commits: vec![
                commit("h3", "2026-11-09T00:00:00Z", &[z, a, m]),
                commit("h2", "2026-11-08T00:00:00Z", &[z, a, m]),
                commit("h1", "2026-11-07T00:00:00Z", &[z, a, m]),
            ],
        });

        let mut owners = FxHashMap::default();
        owners.insert(z.into(), "@foundry/core".into());
        owners.insert(a.into(), "@foundry/core".into());
        owners.insert(m.into(), "@foundry/core".into());

        let graph = WorkspaceModuleGraph {
            modules: vec![z.into(), a.into(), m.into()],
            edges: Vec::new(),
            owners,
            package_roots: FxHashMap::default(),
        };
        let target = EvolutionTarget {
            rel_path: "packages/core".into(),
            package_name: Some("@foundry/core".into()),
        };

        let report = analyze_change_coupling(
            &history,
            &target,
            &graph,
            &ChangeCouplingPolicy::default(),
            &HistoryPolicy::default(),
            Some(365),
        );
        let ChangeCouplingReport::Available(data) = report else {
            panic!("expected available coupling report");
        };

        let summary_files: Vec<&str> = data.files.iter().map(|f| f.file.as_str()).collect();
        assert_eq!(summary_files, vec![a, m, z]);
        assert_eq!(data.files[1].strongest.file, a);
    }
}
