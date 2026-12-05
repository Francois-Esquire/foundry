use rustc_hash::{FxHashMap, FxHashSet};
use serde::{Deserialize, Deserializer, Serialize, Serializer};

use crate::config::policy::EvolutionaryPressurePolicy;
use crate::discovery::ModuleRoleKind;
use crate::evolution::churn::{
    ChurnReport, ChurnReportData, FileChurn, GitHistoryUnavailableReason,
    deserialize_availability_report, serialize_available_report, serialize_unavailable_report,
};
use crate::evolution::coupling::{
    ChangeCouplingPair, ChangeCouplingReport, ChangeCouplingReportData, CouplingContext,
    CouplingScope, FileChangeCouplingPair, StaticPathRelation,
};
use crate::evolution::radius::{ChangeRadiusReport, ChangeRadiusReportData, PackageCombination};
use crate::ordering::{js_locale_compare, share};
use crate::surface::boundary_interactions::BoundaryInteractionReport;
pub use crate::surface::pressure::{ArchitecturalIntentProfile, EvidenceValue, PressureEvidence};
use crate::surface::pressure::{PressureDimension, StructuralPressureKind};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EvolutionaryDimension {
    Churn,
    Hotspot,
    Coupling,
    Radius,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EvolutionaryEvidence {
    pub dimension: EvolutionaryDimension,
    pub metric: String,
    pub value: EvidenceValue,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subject: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProfileEvidenceItem {
    pub metric: String,
    pub value: EvidenceValue,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StructuralPressureSignalInput {
    pub kind: StructuralPressureKind,
    pub intent: ArchitecturalIntentProfile,
    pub evidence: Vec<PressureEvidence>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModuleGravitySummary {
    pub id: String,
    pub fan_in: usize,
    pub fan_out: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<ModuleRoleKind>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HotspotFileRef {
    pub file: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub module_fan_in: Option<usize>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HotspotSummaryInput {
    pub hotspots: usize,
    pub files: Vec<HotspotFileRef>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HotspotReportInput {
    Available(HotspotSummaryInput),
    Unavailable { reason: GitHistoryUnavailableReason },
}

impl Serialize for HotspotReportInput {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Available(data) => serialize_available_report(data, serializer),
            Self::Unavailable { reason } => serialize_unavailable_report(*reason, serializer),
        }
    }
}

impl<'de> Deserialize<'de> for HotspotReportInput {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        deserialize_availability_report(deserializer, Self::Available, |reason| Self::Unavailable {
            reason,
        })
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct EvolutionaryPressureInput {
    pub target: String,
    pub primary_consumer: Option<String>,
    pub gravity_modules: Vec<ModuleGravitySummary>,
    pub function_counts_by_file: FxHashMap<String, usize>,

    pub leaf_profile_evidence: Option<Vec<ProfileEvidenceItem>>,
    pub boundary_interactions: BoundaryInteractionReport,
    pub structural_pressure_signals: Vec<StructuralPressureSignalInput>,
    pub churn: ChurnReport,
    pub hotspots: HotspotReportInput,
    pub change_coupling: ChangeCouplingReport,
    pub change_radius: ChangeRadiusReport,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EvolutionarySupport {
    pub eligible_radius_commits: usize,
    pub file_coupling_pairs: usize,
    pub hotspots: usize,
    pub package_coupling_pairs: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum HistoricalSupportStatus {
    Adequate,
    Insufficient,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum EvolutionaryPressureKind {
    ReinforcedIntegrationPressure,
    ReinforcedSurfacePressure,
    ReinforcedCentralizationPressure,
    ReinforcedInternalStructurePressure,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitSupport {
    pub commits: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EvolutionaryPressureSignal {
    pub kind: EvolutionaryPressureKind,
    pub static_signal: StructuralPressureKind,
    pub intent: ArchitecturalIntentProfile,
    pub static_evidence: Vec<PressureEvidence>,
    pub evolutionary_evidence: Vec<EvolutionaryEvidence>,
    pub support: CommitSupport,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum StaticPressureStatus {
    StaticOnly,
    InsufficientHistory,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StaticPressureSupport {
    pub static_signal: StructuralPressureKind,
    pub status: StaticPressureStatus,
    pub evolutionary_evidence: Vec<EvolutionaryEvidence>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ArchitecturalTensionKind {
    StaticLeafTemporalCoupling,
    StaticPressureLowEvolution,
    TemporalCouplingWithoutStaticPath,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TensionEvidence {
    #[serde(rename = "static")]
    pub static_evidence: Vec<PressureEvidence>,
    pub evolutionary: Vec<EvolutionaryEvidence>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchitecturalTension {
    pub kind: ArchitecturalTensionKind,
    pub summary: String,
    pub support: CommitSupport,
    pub evidence: TensionEvidence,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HotStructuralHub {
    pub file: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<ModuleRoleKind>,
    pub commits: u64,
    pub commit_percentile: f64,
    pub fan_in: usize,
    pub fan_out: usize,
    pub functions: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EvolutionarySpread {
    pub cross_package_rate: f64,
    pub boundary_crossing_rate: f64,
    pub edge_less_spread_commits: usize,
    pub edge_less_spread_rate: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EvolutionaryPressureReportData {
    pub target: String,
    pub support: EvolutionarySupport,
    pub historical_support: HistoricalSupportStatus,
    pub spread: EvolutionarySpread,
    pub reinforced: Vec<EvolutionaryPressureSignal>,
    pub static_only: Vec<StaticPressureSupport>,
    pub tensions: Vec<ArchitecturalTension>,
    pub hot_structural_hubs: Vec<HotStructuralHub>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum EvolutionaryPressureReport {
    Available(Box<EvolutionaryPressureReportData>),
    Unavailable { reason: GitHistoryUnavailableReason },
}

impl Serialize for EvolutionaryPressureReport {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Available(data) => serialize_available_report(data.as_ref(), serializer),
            Self::Unavailable { reason } => serialize_unavailable_report(*reason, serializer),
        }
    }
}

impl<'de> Deserialize<'de> for EvolutionaryPressureReport {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        deserialize_availability_report(
            deserializer,
            |data: EvolutionaryPressureReportData| Self::Available(Box::new(data)),
            |reason| Self::Unavailable { reason },
        )
    }
}

struct Context<'a> {
    churn: &'a ChurnReportData,
    coupling: &'a ChangeCouplingReportData,
    hotspots: &'a HotspotSummaryInput,
    hubs: Vec<HotStructuralHub>,
    policy: &'a EvolutionaryPressurePolicy,
    radius: &'a ChangeRadiusReportData,
    recurring_package_pairs: Vec<&'a ChangeCouplingPair>,
    input: &'a EvolutionaryPressureInput,
    target: &'a str,
}

struct Verdict {
    evolutionary: Vec<EvolutionaryEvidence>,
    reinforced: bool,
}

#[must_use]
pub fn analyze_evolutionary_pressure(
    input: &EvolutionaryPressureInput,
    policy: &EvolutionaryPressurePolicy,
) -> EvolutionaryPressureReport {
    let churn = match &input.churn {
        ChurnReport::Available(churn) => churn,
        ChurnReport::Unavailable { reason } => {
            return EvolutionaryPressureReport::Unavailable { reason: *reason };
        }
    };
    let hotspots = match &input.hotspots {
        HotspotReportInput::Available(hotspots) => hotspots,
        HotspotReportInput::Unavailable { reason } => {
            return EvolutionaryPressureReport::Unavailable { reason: *reason };
        }
    };
    let coupling = match &input.change_coupling {
        ChangeCouplingReport::Available(coupling) => coupling,
        ChangeCouplingReport::Unavailable { reason } => {
            return EvolutionaryPressureReport::Unavailable { reason: *reason };
        }
    };
    let radius = match &input.change_radius {
        ChangeRadiusReport::Available(radius) => radius,
        ChangeRadiusReport::Unavailable { reason } => {
            return EvolutionaryPressureReport::Unavailable { reason: *reason };
        }
    };

    let hubs = compute_hot_structural_hubs(churn, input, policy);
    let recurring_package_pairs: Vec<&ChangeCouplingPair> = coupling
        .package_pairs
        .iter()
        .filter(|pair| pair.co_change_commits >= policy.min_package_commits)
        .collect();

    let ctx = Context {
        churn,
        coupling,
        hotspots,
        hubs,
        policy,
        radius,
        recurring_package_pairs,
        input,
        target: input.target.as_str(),
    };

    let support = EvolutionarySupport {
        eligible_radius_commits: radius.history.commits_eligible,
        file_coupling_pairs: coupling.summary.file_pairs,
        hotspots: hotspots.hotspots,
        package_coupling_pairs: coupling.summary.package_pairs,
    };
    let adequate = support.eligible_radius_commits >= policy.min_commits;

    let mut reinforced = Vec::new();
    let mut static_only = Vec::new();
    for signal in &input.structural_pressure_signals {
        let (kind, verdict) = match signal.kind {
            StructuralPressureKind::CentralizationPressure => (
                EvolutionaryPressureKind::ReinforcedCentralizationPressure,
                check_centralization(&ctx),
            ),
            StructuralPressureKind::IntegrationPressure => (
                EvolutionaryPressureKind::ReinforcedIntegrationPressure,
                check_integration(&ctx),
            ),
            StructuralPressureKind::InternalStructurePressure => (
                EvolutionaryPressureKind::ReinforcedInternalStructurePressure,
                check_internal_structure(&ctx),
            ),
            StructuralPressureKind::SurfacePressure => (
                EvolutionaryPressureKind::ReinforcedSurfacePressure,
                check_surface(&ctx),
            ),
        };
        if adequate && verdict.reinforced {
            reinforced.push(EvolutionaryPressureSignal {
                kind,
                static_signal: signal.kind,
                intent: signal.intent.clone(),
                static_evidence: signal.evidence.clone(),
                evolutionary_evidence: verdict.evolutionary,
                support: CommitSupport {
                    commits: support.eligible_radius_commits,
                },
            });
        } else {
            static_only.push(StaticPressureSupport {
                static_signal: signal.kind,
                status: if adequate {
                    StaticPressureStatus::StaticOnly
                } else {
                    StaticPressureStatus::InsufficientHistory
                },
                evolutionary_evidence: verdict.evolutionary,
            });
        }
    }

    let mut tensions = Vec::new();
    if adequate {
        if let Some(leaf) = leaf_tension(&ctx) {
            tensions.push(leaf);
        }
        if let Some(low) = low_evolution_tension(&ctx) {
            tensions.push(low);
        }
        let mut no_path = no_path_tensions(&ctx);
        no_path.sort_by(|a, b| {
            b.support
                .commits
                .cmp(&a.support.commits)
                .then_with(|| js_locale_compare(&a.summary, &b.summary))
        });
        tensions.extend(no_path);
    }

    let summary = &radius.summary;
    let edge_less = summary
        .cross_package_commits
        .saturating_sub(summary.boundary_crossing_commits);

    EvolutionaryPressureReport::Available(Box::new(EvolutionaryPressureReportData {
        target: input.target.clone(),
        support,
        historical_support: if adequate {
            HistoricalSupportStatus::Adequate
        } else {
            HistoricalSupportStatus::Insufficient
        },
        spread: EvolutionarySpread {
            cross_package_rate: summary.cross_package_rate,
            boundary_crossing_rate: summary.boundary_crossing_rate,
            edge_less_spread_commits: edge_less,
            edge_less_spread_rate: share(edge_less, summary.commits),
        },
        reinforced,
        static_only,
        tensions,
        hot_structural_hubs: ctx.hubs,
    }))
}

fn ev(
    dimension: EvolutionaryDimension,
    metric: &str,
    value: EvidenceValue,
    subject: Option<&str>,
) -> EvolutionaryEvidence {
    EvolutionaryEvidence {
        dimension,
        metric: metric.to_owned(),
        value,
        subject: subject.map(str::to_owned),
    }
}

fn partner_of_pair<'a>(pair: &'a ChangeCouplingPair, target: &str) -> &'a str {
    if pair.left == target {
        pair.right.as_str()
    } else {
        pair.left.as_str()
    }
}

fn partner_of_file_pair<'a>(pair: &'a FileChangeCouplingPair, target: &str) -> &'a str {
    if pair.left == target {
        pair.right.as_str()
    } else {
        pair.left.as_str()
    }
}

fn file_pair_label(pair: &FileChangeCouplingPair) -> String {
    format!("{} ↔ {}", pair.left, pair.right)
}

fn is_internal(module: &ModuleGravitySummary) -> bool {
    module.role != Some(ModuleRoleKind::Aggregator)
}

fn compute_hot_structural_hubs(
    churn: &ChurnReportData,
    input: &EvolutionaryPressureInput,
    policy: &EvolutionaryPressurePolicy,
) -> Vec<HotStructuralHub> {
    let modules: FxHashMap<&str, &ModuleGravitySummary> = input
        .gravity_modules
        .iter()
        .map(|m| (m.id.as_str(), m))
        .collect();

    let mut hubs = Vec::new();
    for file in &churn.files {
        let Some(&module) = modules.get(file.file.as_str()) else {
            continue;
        };
        if !policy.hot_hub_eligible_kinds.contains(&file.kind) {
            continue;
        }
        if file.rank.commit_percentile < policy.hot_hub_min_commit_percentile {
            continue;
        }
        if module.fan_in < policy.hot_hub_min_module_fan_in {
            continue;
        }
        hubs.push(HotStructuralHub {
            file: file.file.clone(),
            role: module.role,
            commits: file.commits,
            commit_percentile: file.rank.commit_percentile,
            fan_in: module.fan_in,
            fan_out: module.fan_out,
            functions: input
                .function_counts_by_file
                .get(&file.file)
                .copied()
                .unwrap_or(0),
        });
    }

    hubs.sort_by(|a, b| {
        b.commits
            .cmp(&a.commits)
            .then_with(|| js_locale_compare(&a.file, &b.file))
    });
    hubs
}

fn radius_evidence(ctx: &Context<'_>) -> Vec<EvolutionaryEvidence> {
    let summary = &ctx.radius.summary;
    vec![
        ev(
            EvolutionaryDimension::Radius,
            "crossPackageRate",
            EvidenceValue::Float(summary.cross_package_rate),
            None,
        ),
        ev(
            EvolutionaryDimension::Radius,
            "boundaryCrossingRate",
            EvidenceValue::Float(summary.boundary_crossing_rate),
            None,
        ),
        ev(
            EvolutionaryDimension::Radius,
            "packagesP50",
            EvidenceValue::Float(summary.packages.p50),
            None,
        ),
        ev(
            EvolutionaryDimension::Radius,
            "packagesP90",
            EvidenceValue::Float(summary.packages.p90),
            None,
        ),
    ]
}

fn package_pair_evidence(pair: &ChangeCouplingPair, target: &str) -> Vec<EvolutionaryEvidence> {
    let partner = partner_of_pair(pair, target);
    let target_conditional = if pair.left == target {
        pair.left_conditional
    } else {
        pair.right_conditional
    };
    vec![
        ev(
            EvolutionaryDimension::Coupling,
            "packageCoChangeCommits",
            EvidenceValue::Int(pair.co_change_commits as u64),
            Some(partner),
        ),
        ev(
            EvolutionaryDimension::Coupling,
            "targetConditional",
            EvidenceValue::Float(target_conditional),
            Some(partner),
        ),
        ev(
            EvolutionaryDimension::Coupling,
            "staticRelation",
            EvidenceValue::Text(pair.static_relation.as_str().to_owned()),
            Some(partner),
        ),
    ]
}

fn combination_with<'a>(ctx: &'a Context<'_>, partner: &str) -> Option<&'a PackageCombination> {
    ctx.radius.summary.package_combinations.iter().find(|c| {
        c.packages.len() == 2
            && c.packages.iter().any(|p| p == ctx.target)
            && c.packages.iter().any(|p| p == partner)
    })
}

fn check_integration(ctx: &Context<'_>) -> Verdict {
    let summary = &ctx.radius.summary;
    let connected: Vec<&ChangeCouplingPair> = ctx
        .recurring_package_pairs
        .iter()
        .copied()
        .filter(|pair| pair.static_path == StaticPathRelation::Direct)
        .collect();

    let mut evolutionary = radius_evidence(ctx);
    evolutionary.push(ev(
        EvolutionaryDimension::Coupling,
        "recurringConnectedPairs",
        EvidenceValue::Int(connected.len() as u64),
        None,
    ));
    for pair in &connected {
        evolutionary.extend(package_pair_evidence(pair, ctx.target));
    }

    let reinforced = summary.boundary_crossing_rate >= ctx.policy.min_boundary_crossing_rate
        || !connected.is_empty();
    Verdict {
        evolutionary,
        reinforced,
    }
}

fn check_surface(ctx: &Context<'_>) -> Verdict {
    let Some(primary) = ctx.input.primary_consumer.as_deref() else {
        return Verdict {
            evolutionary: Vec::new(),
            reinforced: false,
        };
    };
    let min = ctx.policy.min_package_commits;
    let pair = ctx
        .coupling
        .package_pairs
        .iter()
        .find(|candidate| partner_of_pair(candidate, ctx.target) == primary);
    let combination = combination_with(ctx, primary);
    let with_primary = ctx
        .radius
        .commits
        .iter()
        .filter(|commit| commit.package_set.iter().any(|p| p == primary))
        .count();

    let mut evolutionary = vec![ev(
        EvolutionaryDimension::Radius,
        "commitsWithPrimaryConsumer",
        EvidenceValue::Int(with_primary as u64),
        Some(primary),
    )];
    if let Some(pair) = pair {
        evolutionary.extend(package_pair_evidence(pair, ctx.target));
    }
    if let Some(combination) = combination {
        evolutionary.push(ev(
            EvolutionaryDimension::Radius,
            "combinationCommits",
            EvidenceValue::Int(combination.commits as u64),
            Some(primary),
        ));
    }
    let reinforced = pair.is_some_and(|p| p.co_change_commits >= min)
        || combination.is_some_and(|c| c.commits >= min);
    Verdict {
        evolutionary,
        reinforced,
    }
}

fn check_centralization(ctx: &Context<'_>) -> Verdict {
    let churn_by_file: FxHashMap<&str, &FileChurn> = ctx
        .churn
        .files
        .iter()
        .map(|f| (f.file.as_str(), f))
        .collect();
    let hotspot_files: FxHashSet<&str> =
        ctx.hotspots.files.iter().map(|h| h.file.as_str()).collect();

    let mut sites: FxHashMap<&str, usize> = FxHashMap::default();
    for boundary in &ctx.input.boundary_interactions.incoming {
        for contribution in &boundary.destination_modules {
            *sites.entry(contribution.module.as_str()).or_insert(0) += contribution.import_sites;
        }
    }

    let mut seams: Vec<(&str, usize)> = sites.into_iter().collect();
    seams.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| js_locale_compare(a.0, b.0)));
    seams.truncate(ctx.policy.centralization_top_seams);

    let mut evolutionary = Vec::new();
    let mut reinforced = false;
    for (seam, import_sites) in seams {
        let file = churn_by_file.get(seam).copied();
        let cross_pairs: Vec<&FileChangeCouplingPair> = ctx
            .coupling
            .file_pairs
            .iter()
            .filter(|pair| {
                pair.scope == CouplingScope::CrossPackage
                    && (pair.left == seam || pair.right == seam)
            })
            .collect();
        let hot = file.is_some_and(|f| {
            f.rank.commit_percentile >= ctx.policy.centralization_min_commit_percentile
        });
        let is_hotspot = hotspot_files.contains(seam);
        let seam_reinforced = hot || is_hotspot || !cross_pairs.is_empty();
        reinforced |= seam_reinforced;

        evolutionary.push(ev(
            EvolutionaryDimension::Radius,
            "incomingImportSites",
            EvidenceValue::Int(import_sites as u64),
            Some(seam),
        ));
        evolutionary.push(ev(
            EvolutionaryDimension::Churn,
            "commits",
            EvidenceValue::Int(file.map_or(0, |f| f.commits)),
            Some(seam),
        ));
        evolutionary.push(ev(
            EvolutionaryDimension::Churn,
            "commitPercentile",
            EvidenceValue::Float(file.map_or(0.0, |f| f.rank.commit_percentile)),
            Some(seam),
        ));
        evolutionary.push(ev(
            EvolutionaryDimension::Hotspot,
            "hotspot",
            EvidenceValue::Bool(is_hotspot),
            Some(seam),
        ));
        evolutionary.push(ev(
            EvolutionaryDimension::Coupling,
            "crossPackagePairs",
            EvidenceValue::Int(cross_pairs.len() as u64),
            Some(seam),
        ));
        if let Some(&strongest) = cross_pairs.first() {
            evolutionary.push(ev(
                EvolutionaryDimension::Coupling,
                "strongestPartner",
                EvidenceValue::Text(partner_of_file_pair(strongest, seam).to_owned()),
                Some(seam),
            ));
            evolutionary.push(ev(
                EvolutionaryDimension::Coupling,
                "coChangeCommits",
                EvidenceValue::Int(strongest.co_change_commits as u64),
                Some(seam),
            ));
        }
        evolutionary.push(ev(
            EvolutionaryDimension::Coupling,
            "seamReinforced",
            EvidenceValue::Bool(seam_reinforced),
            Some(seam),
        ));
    }

    Verdict {
        evolutionary,
        reinforced,
    }
}

fn check_internal_structure(ctx: &Context<'_>) -> Verdict {
    let min_fan_in = ctx.policy.hot_hub_min_module_fan_in;
    let internal_hubs: Vec<&HotStructuralHub> = ctx
        .hubs
        .iter()
        .filter(|hub| hub.role != Some(ModuleRoleKind::Aggregator))
        .collect();
    let high_gravity: FxHashSet<&str> = ctx
        .input
        .gravity_modules
        .iter()
        .filter(|m| is_internal(m) && m.fan_in >= min_fan_in)
        .map(|m| m.id.as_str())
        .collect();
    let central_hotspots: Vec<&HotspotFileRef> = ctx
        .hotspots
        .files
        .iter()
        .filter(|h| h.module_fan_in.unwrap_or(0) >= min_fan_in)
        .collect();
    let hub_pairs: Vec<&FileChangeCouplingPair> = ctx
        .coupling
        .file_pairs
        .iter()
        .filter(|pair| {
            pair.scope == CouplingScope::SamePackage
                && pair.context == CouplingContext::SourceSource
                && (high_gravity.contains(pair.left.as_str())
                    || high_gravity.contains(pair.right.as_str()))
        })
        .collect();

    let mut evolutionary = vec![
        ev(
            EvolutionaryDimension::Hotspot,
            "hotspots",
            EvidenceValue::Int(ctx.hotspots.hotspots as u64),
            None,
        ),
        ev(
            EvolutionaryDimension::Hotspot,
            "highGravityHotspots",
            EvidenceValue::Int(central_hotspots.len() as u64),
            None,
        ),
    ];
    for h in &central_hotspots {
        evolutionary.push(ev(
            EvolutionaryDimension::Hotspot,
            "moduleFanIn",
            EvidenceValue::Int(h.module_fan_in.unwrap_or(0) as u64),
            Some(h.file.as_str()),
        ));
    }
    evolutionary.push(ev(
        EvolutionaryDimension::Churn,
        "hotStructuralHubs",
        EvidenceValue::Int(ctx.hubs.len() as u64),
        None,
    ));
    evolutionary.push(ev(
        EvolutionaryDimension::Churn,
        "internalHotHubs",
        EvidenceValue::Int(internal_hubs.len() as u64),
        None,
    ));
    for hub in &ctx.hubs {
        evolutionary.push(ev(
            EvolutionaryDimension::Churn,
            "commits",
            EvidenceValue::Int(hub.commits),
            Some(hub.file.as_str()),
        ));
    }
    evolutionary.push(ev(
        EvolutionaryDimension::Coupling,
        "internalHighGravityPairs",
        EvidenceValue::Int(hub_pairs.len() as u64),
        None,
    ));
    for pair in hub_pairs.iter().take(3) {
        let label = file_pair_label(pair);
        evolutionary.push(ev(
            EvolutionaryDimension::Coupling,
            "coChangeCommits",
            EvidenceValue::Int(pair.co_change_commits as u64),
            Some(label.as_str()),
        ));
    }

    let reinforced =
        !central_hotspots.is_empty() || !internal_hubs.is_empty() || !hub_pairs.is_empty();
    Verdict {
        evolutionary,
        reinforced,
    }
}

fn leaf_tension(ctx: &Context<'_>) -> Option<ArchitecturalTension> {
    let leaf_evidence = ctx.input.leaf_profile_evidence.as_ref()?;
    let min = ctx.policy.min_package_commits;
    let pair = ctx.recurring_package_pairs.first().copied();
    let combination = ctx
        .radius
        .summary
        .package_combinations
        .iter()
        .find(|c| c.packages.len() == 2 && c.commits >= min);
    if pair.is_none() && combination.is_none() {
        return None;
    }

    let mut evolutionary = vec![ev(
        EvolutionaryDimension::Radius,
        "crossPackageRate",
        EvidenceValue::Float(ctx.radius.summary.cross_package_rate),
        None,
    )];
    if let Some(pair) = pair {
        evolutionary.extend(package_pair_evidence(pair, ctx.target));
    }
    if let Some(combination) = combination {
        let label = combination.packages.join(" + ");
        evolutionary.push(ev(
            EvolutionaryDimension::Radius,
            "combinationCommits",
            EvidenceValue::Int(combination.commits as u64),
            Some(label.as_str()),
        ));
    }

    let pair_commits = pair.map_or(0, |p| p.co_change_commits);
    let combination_commits = combination.map_or(0, |c| c.commits);
    let partner = if let Some(pair) = pair
        && pair_commits >= combination_commits
    {
        partner_of_pair(pair, ctx.target)
    } else {
        combination
            .and_then(|c| {
                c.packages
                    .iter()
                    .find(|p| p.as_str() != ctx.target)
                    .map(String::as_str)
            })
            .unwrap_or("")
    };

    let static_evidence: Vec<PressureEvidence> = leaf_evidence
        .iter()
        .map(|item| PressureEvidence {
            dimension: PressureDimension::Gravity,
            metric: item.metric.clone(),
            value: item.value.clone(),
        })
        .collect();

    Some(ArchitecturalTension {
        kind: ArchitecturalTensionKind::StaticLeafTemporalCoupling,
        summary: format!(
            "Static topology places {} at the edge of the graph; history repeatedly changes it together with {partner}.",
            ctx.target
        ),
        support: CommitSupport {
            commits: pair_commits.max(combination_commits),
        },
        evidence: TensionEvidence {
            static_evidence,
            evolutionary,
        },
    })
}

fn low_evolution_tension(ctx: &Context<'_>) -> Option<ArchitecturalTension> {
    let signals = &ctx.input.structural_pressure_signals;
    if signals.is_empty() {
        return None;
    }
    let summary = &ctx.radius.summary;
    let quiet = summary.cross_package_rate <= ctx.policy.low_evolution_max_cross_package_rate
        && ctx.hotspots.hotspots == 0
        && ctx.recurring_package_pairs.is_empty();
    if !quiet {
        return None;
    }

    let mut seen: FxHashSet<(PressureDimension, &str)> = FxHashSet::default();
    let mut statics = Vec::new();
    for signal in signals {
        for item in &signal.evidence {
            if seen.insert((item.dimension, item.metric.as_str())) {
                statics.push(item.clone());
            }
        }
    }

    let signal_names: Vec<&'static str> = signals.iter().map(|s| s.kind.as_str()).collect();

    Some(ArchitecturalTension {
        kind: ArchitecturalTensionKind::StaticPressureLowEvolution,
        summary: format!(
            "{} present statically; history shows mostly local change, no hotspots, and no recurring package coupling.",
            signal_names.join(", ")
        ),
        support: CommitSupport {
            commits: ctx.radius.history.commits_eligible,
        },
        evidence: TensionEvidence {
            static_evidence: statics,
            evolutionary: vec![
                ev(
                    EvolutionaryDimension::Churn,
                    "commits",
                    EvidenceValue::Int(ctx.churn.summary.commits),
                    None,
                ),
                ev(
                    EvolutionaryDimension::Radius,
                    "crossPackageRate",
                    EvidenceValue::Float(summary.cross_package_rate),
                    None,
                ),
                ev(
                    EvolutionaryDimension::Radius,
                    "packagesP50",
                    EvidenceValue::Float(summary.packages.p50),
                    None,
                ),
                ev(
                    EvolutionaryDimension::Hotspot,
                    "hotspots",
                    EvidenceValue::Int(0),
                    None,
                ),
                ev(
                    EvolutionaryDimension::Coupling,
                    "recurringPackagePairs",
                    EvidenceValue::Int(0),
                    None,
                ),
            ],
        },
    })
}

fn no_path_tensions(ctx: &Context<'_>) -> Vec<ArchitecturalTension> {
    let min = ctx.policy.min_file_commits;
    ctx.coupling
        .file_pairs
        .iter()
        .filter(|pair| {
            pair.static_path == StaticPathRelation::None
                && pair.context == CouplingContext::SourceSource
                && pair.co_change_commits >= min
        })
        .map(|pair| {
            let label = file_pair_label(pair);
            ArchitecturalTension {
                kind: ArchitecturalTensionKind::TemporalCouplingWithoutStaticPath,
                summary: format!("{label} change together without any static path between them."),
                support: CommitSupport {
                    commits: pair.co_change_commits,
                },
                evidence: TensionEvidence {
                    static_evidence: vec![
                        PressureEvidence {
                            dimension: PressureDimension::Gravity,
                            metric: "staticRelation".into(),
                            value: EvidenceValue::Text(pair.static_relation.as_str().to_owned()),
                        },
                        PressureEvidence {
                            dimension: PressureDimension::Gravity,
                            metric: "staticPath".into(),
                            value: EvidenceValue::Text(pair.static_path.as_str().to_owned()),
                        },
                    ],
                    evolutionary: vec![
                        ev(
                            EvolutionaryDimension::Coupling,
                            "coChangeCommits",
                            EvidenceValue::Int(pair.co_change_commits as u64),
                            Some(label.as_str()),
                        ),
                        ev(
                            EvolutionaryDimension::Coupling,
                            "leftConditional",
                            EvidenceValue::Float(pair.left_conditional),
                            Some(label.as_str()),
                        ),
                        ev(
                            EvolutionaryDimension::Coupling,
                            "rightConditional",
                            EvidenceValue::Float(pair.right_conditional),
                            Some(label.as_str()),
                        ),
                        ev(
                            EvolutionaryDimension::Coupling,
                            "jaccard",
                            EvidenceValue::Float(pair.jaccard),
                            Some(label.as_str()),
                        ),
                    ],
                },
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::discovery::FileKind;
    use crate::evolution::churn::{
        ChurnByKind, ChurnDistributions, ChurnHistoryInfo, ChurnNode, ChurnNodeKind,
        ChurnPopulation, ChurnSummary, FileChurnRank, OversizedPolicySnapshot,
    };
    use crate::evolution::coupling::{
        ChangeCouplingHistory, ChangeCouplingSummary, StaticRelation,
    };
    use crate::evolution::radius::{ChangeRadiusHistory, ChangeRadiusSummary};
    use crate::ordering::Distribution;
    use crate::surface::boundary_interactions::{
        BoundaryInteractionSummary, BoundaryInteractionTotals,
    };

    fn zero_dist() -> Distribution {
        Distribution::from_values(&[])
    }

    fn base_churn(target: &str, files: Vec<FileChurn>) -> ChurnReport {
        ChurnReport::Available(Box::new(ChurnReportData {
            history: ChurnHistoryInfo {
                window_days: Some(365),
                since: None,
                analyzed_at: "2026-11-10T00:00:00Z".into(),
                commits_analyzed: 12,
                oldest_commit: None,
                newest_commit: None,
                history_complete: true,
            },
            target: ChurnNode {
                id: target.into(),
                kind: ChurnNodeKind::Package,
                commits: 12,
                additions: 100,
                deletions: 20,
                lines_changed: 120,
                authors: 2,
                last_changed_at: None,
                days_since_last_change: None,
            },
            summary: ChurnSummary {
                files_analyzed: files.len(),
                deleted_files: 0,
                commits: 12,
                additions: 100,
                deletions: 20,
                lines_changed: 120,
                authors: 2,
                last_changed_at: None,
                by_kind: ChurnByKind::default(),
            },
            distributions: ChurnDistributions {
                commits_per_file: zero_dist(),
                lines_changed_per_file: zero_dist(),
                authors_per_file: zero_dist(),
                days_since_last_change: zero_dist(),
            },
            files,
            repository: ChurnPopulation {
                files_analyzed: 10,
                commits: 12,
                distributions: ChurnDistributions {
                    commits_per_file: zero_dist(),
                    lines_changed_per_file: zero_dist(),
                    authors_per_file: zero_dist(),
                    days_since_last_change: zero_dist(),
                },
            },
        }))
    }

    fn base_radius(
        target: &str,
        commits_eligible: usize,
        cross_package_commits: usize,
        boundary_crossing_commits: usize,
    ) -> ChangeRadiusReport {
        ChangeRadiusReport::Available(Box::new(ChangeRadiusReportData {
            target: target.into(),
            history: ChangeRadiusHistory {
                commits_observed: commits_eligible,
                commits_eligible,
                commits_excluded: 0,
                oversized: OversizedPolicySnapshot {
                    max_code_files_per_commit: 40,
                    config_sweep_min_packages: 5,
                },
                window_days: Some(365),
            },
            summary: ChangeRadiusSummary {
                commits: commits_eligible,
                single_package_commits: commits_eligible.saturating_sub(cross_package_commits),
                cross_package_commits,
                cross_package_rate: share(cross_package_commits, commits_eligible),
                boundary_crossing_commits,
                boundary_crossing_rate: share(boundary_crossing_commits, commits_eligible),
                files: zero_dist(),
                source_files: zero_dist(),
                packages: Distribution {
                    p50: 2.0,
                    p90: 3.0,
                    p95: 3.0,
                    max: 3.0,
                },
                boundaries: zero_dist(),
                package_combinations: Vec::new(),
            },
            commits: Vec::new(),
        }))
    }

    fn empty_boundary(target: &str) -> BoundaryInteractionReport {
        let zero_totals = BoundaryInteractionTotals {
            packages: 0,
            module_edges: 0,
            import_sites: 0,
            references: Some(0),
            symbols: 0,
        };
        BoundaryInteractionReport {
            target: target.into(),
            summary: BoundaryInteractionSummary {
                incoming: zero_totals,
                outgoing: BoundaryInteractionTotals {
                    references: None,
                    ..zero_totals
                },
                through_paths: 0,
            },
            incoming: Vec::new(),
            outgoing: Vec::new(),
        }
    }

    #[test]
    fn reinforces_integration_and_emits_no_path_tension_and_hot_hub() {
        let target = "@foundry/app";
        let hub_file = "apps/app/src/hub.ts";
        let other_file = "packages/other/src/x.ts";

        let churn = base_churn(
            target,
            vec![FileChurn {
                file: hub_file.into(),
                kind: FileKind::Source,
                commits: 15,
                additions: 100,
                deletions: 20,
                lines_changed: 120,
                first_changed_at: None,
                last_changed_at: None,
                days_since_last_change: None,
                authors: 2,
                ownership: None,
                rank: FileChurnRank {
                    commit_percentile: 0.98,
                    line_churn_percentile: 0.9,
                },
            }],
        );

        let coupling = ChangeCouplingReport::Available(Box::new(ChangeCouplingReportData {
            target: target.into(),
            history: ChangeCouplingHistory {
                commits_considered: 12,
                commits_excluded: 0,
                observed_file_pairs: 1,
                oversized: OversizedPolicySnapshot {
                    max_code_files_per_commit: 40,
                    config_sweep_min_packages: 5,
                },
                window_days: Some(365),
            },
            summary: ChangeCouplingSummary {
                file_pairs: 1,
                cross_package_pairs: 1,
                file_pairs_without_static_edge: 1,
                file_pairs_without_static_path: 1,
                package_pairs: 1,
                ..Default::default()
            },
            file_pairs: vec![FileChangeCouplingPair {
                left: hub_file.into(),
                right: other_file.into(),
                left_commits: 15,
                right_commits: 6,
                co_change_commits: 6,
                left_conditional: 0.4,
                right_conditional: 1.0,
                jaccard: 0.4,
                last_co_changed_at: None,
                static_relation: StaticRelation::None,
                static_path: StaticPathRelation::None,
                context: CouplingContext::SourceSource,
                left_package: target.into(),
                right_package: "@foundry/other".into(),
                scope: CouplingScope::CrossPackage,
            }],
            package_pairs: vec![ChangeCouplingPair {
                left: target.into(),
                right: "@foundry/core".into(),
                left_commits: 12,
                right_commits: 12,
                co_change_commits: 10,
                left_conditional: 10.0 / 12.0,
                right_conditional: 10.0 / 12.0,
                jaccard: 10.0 / 14.0,
                last_co_changed_at: None,
                static_relation: StaticRelation::LeftToRight,
                static_path: StaticPathRelation::Direct,
            }],
            files: Vec::new(),
        }));

        let mut fn_counts = FxHashMap::default();
        fn_counts.insert(hub_file.into(), 7);

        let input = EvolutionaryPressureInput {
            target: target.into(),
            primary_consumer: None,
            gravity_modules: vec![ModuleGravitySummary {
                id: hub_file.into(),
                fan_in: 24,
                fan_out: 4,
                role: Some(ModuleRoleKind::Internal),
            }],
            function_counts_by_file: fn_counts,
            leaf_profile_evidence: Some(vec![ProfileEvidenceItem {
                metric: "fanIn".into(),
                value: EvidenceValue::Int(0),
            }]),
            boundary_interactions: empty_boundary(target),
            structural_pressure_signals: vec![StructuralPressureSignalInput {
                kind: StructuralPressureKind::IntegrationPressure,
                intent: ArchitecturalIntentProfile::default(),
                evidence: vec![PressureEvidence {
                    dimension: PressureDimension::Gravity,
                    metric: "fanOut".into(),
                    value: EvidenceValue::Int(5),
                }],
            }],
            churn,
            hotspots: HotspotReportInput::Available(HotspotSummaryInput::default()),
            change_coupling: coupling,
            change_radius: base_radius(target, 12, 8, 6),
        };

        let report = analyze_evolutionary_pressure(&input, &EvolutionaryPressurePolicy::default());
        let EvolutionaryPressureReport::Available(data) = report else {
            panic!("expected available evolutionary pressure report");
        };

        assert_eq!(data.historical_support, HistoricalSupportStatus::Adequate);
        assert_eq!(data.hot_structural_hubs.len(), 1);
        assert_eq!(data.hot_structural_hubs[0].functions, 7);
        assert_eq!(data.reinforced.len(), 1);
        assert_eq!(
            data.reinforced[0].kind,
            EvolutionaryPressureKind::ReinforcedIntegrationPressure
        );
        assert_eq!(data.static_only.len(), 0);
        assert_eq!(data.spread.edge_less_spread_commits, 2);
        assert!((data.spread.edge_less_spread_rate - (2.0 / 12.0)).abs() < 1e-12);

        assert_eq!(data.tensions.len(), 2);
        assert_eq!(
            data.tensions[0].kind,
            ArchitecturalTensionKind::StaticLeafTemporalCoupling
        );
        assert_eq!(
            data.tensions[1].kind,
            ArchitecturalTensionKind::TemporalCouplingWithoutStaticPath
        );
        assert!(data.tensions[1].summary.contains("↔"));
    }

    #[test]
    fn marks_signals_insufficient_history_and_omits_tensions_below_min_commits() {
        let target = "@foundry/tiny";
        let input = EvolutionaryPressureInput {
            target: target.into(),
            primary_consumer: None,
            gravity_modules: Vec::new(),
            function_counts_by_file: FxHashMap::default(),
            leaf_profile_evidence: None,
            boundary_interactions: empty_boundary(target),
            structural_pressure_signals: vec![StructuralPressureSignalInput {
                kind: StructuralPressureKind::SurfacePressure,
                intent: ArchitecturalIntentProfile::default(),
                evidence: Vec::new(),
            }],
            churn: base_churn(target, Vec::new()),
            hotspots: HotspotReportInput::Available(HotspotSummaryInput::default()),
            change_coupling: ChangeCouplingReport::Available(Box::new(ChangeCouplingReportData {
                target: target.into(),
                history: ChangeCouplingHistory {
                    commits_considered: 3,
                    commits_excluded: 0,
                    observed_file_pairs: 0,
                    oversized: OversizedPolicySnapshot {
                        max_code_files_per_commit: 40,
                        config_sweep_min_packages: 5,
                    },
                    window_days: Some(365),
                },
                summary: ChangeCouplingSummary::default(),
                file_pairs: Vec::new(),
                package_pairs: Vec::new(),
                files: Vec::new(),
            })),
            change_radius: base_radius(target, 3, 0, 0),
        };

        let report = analyze_evolutionary_pressure(&input, &EvolutionaryPressurePolicy::default());
        let EvolutionaryPressureReport::Available(data) = report else {
            panic!("expected available evolutionary pressure report");
        };

        assert_eq!(
            data.historical_support,
            HistoricalSupportStatus::Insufficient
        );
        assert!(data.reinforced.is_empty());
        assert_eq!(data.static_only.len(), 1);
        assert_eq!(
            data.static_only[0].status,
            StaticPressureStatus::InsufficientHistory
        );
        assert!(data.tensions.is_empty());
    }

    #[test]
    fn emits_low_evolution_tension_and_serializes_static_evidence_key() {
        let target = "@foundry/quiet";
        let input = EvolutionaryPressureInput {
            target: target.into(),
            primary_consumer: Some("@app/web".into()),
            gravity_modules: Vec::new(),
            function_counts_by_file: FxHashMap::default(),
            leaf_profile_evidence: None,
            boundary_interactions: empty_boundary(target),
            structural_pressure_signals: vec![StructuralPressureSignalInput {
                kind: StructuralPressureKind::SurfacePressure,
                intent: ArchitecturalIntentProfile::default(),
                evidence: vec![PressureEvidence {
                    dimension: PressureDimension::Surface,
                    metric: "packagePublicSymbols".into(),
                    value: EvidenceValue::Int(60),
                }],
            }],
            churn: base_churn(target, Vec::new()),
            hotspots: HotspotReportInput::Available(HotspotSummaryInput::default()),
            change_coupling: ChangeCouplingReport::Available(Box::new(ChangeCouplingReportData {
                target: target.into(),
                history: ChangeCouplingHistory {
                    commits_considered: 12,
                    commits_excluded: 0,
                    observed_file_pairs: 0,
                    oversized: OversizedPolicySnapshot {
                        max_code_files_per_commit: 40,
                        config_sweep_min_packages: 5,
                    },
                    window_days: Some(365),
                },
                summary: ChangeCouplingSummary::default(),
                file_pairs: Vec::new(),
                package_pairs: Vec::new(),
                files: Vec::new(),
            })),
            change_radius: base_radius(target, 12, 1, 0),
        };

        let report = analyze_evolutionary_pressure(&input, &EvolutionaryPressurePolicy::default());
        let EvolutionaryPressureReport::Available(data) = report else {
            panic!("expected available evolutionary pressure report");
        };

        assert_eq!(data.historical_support, HistoricalSupportStatus::Adequate);
        assert_eq!(data.static_only.len(), 1);
        assert_eq!(data.static_only[0].status, StaticPressureStatus::StaticOnly);
        assert_eq!(data.tensions.len(), 1);
        assert_eq!(
            data.tensions[0].kind,
            ArchitecturalTensionKind::StaticPressureLowEvolution
        );

        let json = serde_json::to_value(EvolutionaryPressureReport::Available(data)).unwrap();
        assert_eq!(json["available"], serde_json::Value::Bool(true));
        assert!(json["tensions"][0]["evidence"]["static"].is_array());
    }

    #[test]
    fn uses_locale_order_for_hot_hub_tie_breaks() {
        let target = "@foundry/app";
        let z_file = "apps/app/src/Z.ts";
        let a_file = "apps/app/src/a.ts";

        let make_file_churn = |file: &str| FileChurn {
            file: file.into(),
            kind: FileKind::Source,
            commits: 15,
            additions: 10,
            deletions: 2,
            lines_changed: 12,
            first_changed_at: None,
            last_changed_at: None,
            days_since_last_change: None,
            authors: 1,
            ownership: None,
            rank: FileChurnRank {
                commit_percentile: 0.99,
                line_churn_percentile: 0.9,
            },
        };

        let input = EvolutionaryPressureInput {
            target: target.into(),
            primary_consumer: None,
            gravity_modules: vec![
                ModuleGravitySummary {
                    id: z_file.into(),
                    fan_in: 20,
                    fan_out: 1,
                    role: Some(ModuleRoleKind::Internal),
                },
                ModuleGravitySummary {
                    id: a_file.into(),
                    fan_in: 20,
                    fan_out: 1,
                    role: Some(ModuleRoleKind::Internal),
                },
            ],
            function_counts_by_file: FxHashMap::default(),
            leaf_profile_evidence: None,
            boundary_interactions: empty_boundary(target),
            structural_pressure_signals: Vec::new(),
            churn: base_churn(
                target,
                vec![make_file_churn(z_file), make_file_churn(a_file)],
            ),
            hotspots: HotspotReportInput::Available(HotspotSummaryInput::default()),
            change_coupling: ChangeCouplingReport::Available(Box::new(ChangeCouplingReportData {
                target: target.into(),
                history: ChangeCouplingHistory {
                    commits_considered: 12,
                    commits_excluded: 0,
                    observed_file_pairs: 0,
                    oversized: OversizedPolicySnapshot {
                        max_code_files_per_commit: 40,
                        config_sweep_min_packages: 5,
                    },
                    window_days: Some(365),
                },
                summary: ChangeCouplingSummary::default(),
                file_pairs: Vec::new(),
                package_pairs: Vec::new(),
                files: Vec::new(),
            })),
            change_radius: base_radius(target, 12, 0, 0),
        };

        let report = analyze_evolutionary_pressure(&input, &EvolutionaryPressurePolicy::default());
        let EvolutionaryPressureReport::Available(data) = report else {
            panic!("expected available evolutionary pressure report");
        };
        assert_eq!(data.hot_structural_hubs.len(), 2);
        assert_eq!(data.hot_structural_hubs[0].file, a_file);
        assert_eq!(data.hot_structural_hubs[1].file, z_file);
    }
}
