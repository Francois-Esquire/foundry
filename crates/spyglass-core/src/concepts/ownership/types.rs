use std::collections::BTreeMap;

use rustc_hash::{FxHashMap, FxHashSet};
use serde::{Deserialize, Serialize};

use crate::concepts::distribution::{
    ConceptPackagePresence, CouplingContext, FileChangeCouplingPair,
};
use crate::concepts::inventory::ConceptInventoryReport;
use crate::concepts::overlap::{ConceptIdentity, ConceptOverlapReport};
use crate::discovery::FileKind;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptOwnershipPolicy {
    pub candidates_min_reference_share: f64,
    pub candidates_min_representations: usize,
    pub candidates_min_behaviors: usize,
    pub support_min_references: usize,
    pub support_min_behaviors: usize,
    pub representation_center_min_share: f64,
    pub representation_center_min_representations: usize,
    pub representation_center_file_kinds: Vec<FileKind>,
    pub usage_center_min_share: f64,
    pub usage_center_min_references: usize,
    pub behavior_center_min_share: f64,
    pub behavior_center_min_behaviors: usize,
    pub behavior_center_file_kinds: Vec<FileKind>,
    pub evolution_center_min_historical_support: usize,
    pub evolution_center_coupling_contexts: Vec<CouplingContext>,
    pub tensions_min_share: f64,
    pub tensions_min_representations: usize,
    pub tensions_min_behaviors: usize,
    pub tensions_anchor_min_converging_dimensions: usize,
    pub report_top_concepts: usize,
}

impl Default for ConceptOwnershipPolicy {
    fn default() -> Self {
        Self {
            candidates_min_reference_share: 0.1,
            candidates_min_representations: 2,
            candidates_min_behaviors: 2,
            support_min_references: 3,
            support_min_behaviors: 2,
            representation_center_min_share: 0.5,
            representation_center_min_representations: 3,
            representation_center_file_kinds: vec![FileKind::Source],
            usage_center_min_share: 0.4,
            usage_center_min_references: 5,
            behavior_center_min_share: 0.5,
            behavior_center_min_behaviors: 3,
            behavior_center_file_kinds: vec![FileKind::Source],
            evolution_center_min_historical_support: 3,
            evolution_center_coupling_contexts: vec![CouplingContext::SourceSource],
            tensions_min_share: 0.75,
            tensions_min_representations: 5,
            tensions_min_behaviors: 5,
            tensions_anchor_min_converging_dimensions: 2,
            report_top_concepts: 10,
        }
    }
}

crate::wire_enum! {

    #[derive(PartialOrd, Ord)]
    pub enum OwnershipDimension {
        Declaration = "declaration",
        Representation = "representation",
        Implementation = "implementation",
        Reference = "reference",
        Behavior = "behavior",
        Conversion = "conversion",
        Evolution = "evolution",
        Architecture = "architecture",
        Intent = "intent",
    }
}

crate::wire_enum! {

    #[derive(PartialOrd, Ord)]
    pub enum OwnershipRole {
        SemanticCenter = "semantic-center",
        ImplementationCenter = "implementation-center",
        UsageCenter = "usage-center",
        RepresentationCenter = "representation-center",
        BehaviorCenter = "behavior-center",
        EvolutionCenter = "evolution-center",
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum OwnershipEvidenceValue {
    Int(usize),
    Float(f64),
    String(String),
    Bool(bool),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnershipEvidence {
    pub dimension: OwnershipDimension,
    pub metric: String,
    pub package: String,
    pub value: OwnershipEvidenceValue,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BehaviorKindCounts {
    pub contract: usize,
    pub implementation: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptBehaviorPackageSummary {
    pub package: String,
    pub functions: usize,
    pub methods: usize,
    pub constructors: usize,
    pub contract: usize,
    pub implementation: usize,
    pub share: f64,
    pub kinds: BTreeMap<FileKind, BehaviorKindCounts>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParticipantLineRange {
    pub start: usize,
    pub end: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BehaviorMemberKind {
    Function,
    Method,
    Constructor,
}

crate::wire_enum! {
    pub enum BehaviorParticipantRole {
        Contract = "contract",
        Implementation = "implementation",
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptBehaviorParticipant {
    pub file: String,
    pub kind: FileKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lines: Option<ParticipantLineRange>,
    pub member: BehaviorMemberKind,
    pub package: String,
    pub role: BehaviorParticipantRole,
    pub symbol: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptBehaviorDistribution {
    pub by_package: Vec<ConceptBehaviorPackageSummary>,
    pub contract_total: usize,
    pub participants: Vec<ConceptBehaviorParticipant>,
    pub total: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptRepresentationKinds {
    pub kinds: BTreeMap<FileKind, usize>,
    pub package: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptEvolutionHotspot {
    pub file: String,
    pub commits: usize,
    pub commit_percentile: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptEvolutionCoupling {
    pub aggregator_mediated: bool,
    pub co_change_commits: usize,
    pub conditional: f64,
    pub context: CouplingContext,
    pub file: String,
    pub jaccard: f64,
    pub partner_conditional: f64,
    pub partner_file: String,
    pub partner_package: String,
    pub static_path: crate::concepts::distribution::StaticPathRelation,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptEvolutionEvidence {
    pub changed_representation_files: usize,
    pub commits: usize,
    pub couplings: Vec<ConceptEvolutionCoupling>,
    pub hotspot_representations: usize,
    pub hotspots: Vec<ConceptEvolutionHotspot>,
    pub package: String,
    pub strong_coupling_pairs: usize,
    pub support: usize,
    pub supporting_coupling_pairs: usize,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptOwnershipParticipation {
    pub behaviors: usize,
    pub conversions: usize,
    pub implementations: usize,
    pub references: usize,
    pub representations: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptOwnershipCandidate {
    pub dimensions: Vec<OwnershipDimension>,
    pub evidence: Vec<OwnershipEvidence>,
    pub package: String,
    pub participation: ConceptOwnershipParticipation,
    pub roles: Vec<OwnershipRole>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptOwnershipCenter {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub behavior: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evolution: Option<String>,
    pub implementations: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub representation: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub semantic: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<String>,
}

crate::wire_enum! {
    pub enum OwnershipAlignment {
        Aligned = "aligned",
        Distributed = "distributed",
        Divergent = "divergent",
        InsufficientEvidence = "insufficient-evidence",
    }
}

crate::wire_enum! {
    ord
    pub enum ConceptOwnershipTensionKind {
        SeedVsBehavior = "seed-vs-behavior",
        SeedVsRepresentation = "seed-vs-representation",
        SeedVsEvolution = "seed-vs-evolution",
        UsageVsSemanticCenter = "usage-vs-semantic-center",
        AnchorVsObservedCenter = "anchor-vs-observed-center",
    }
}

impl ConceptOwnershipTensionKind {
    #[must_use]
    pub const fn is_seed_vs(self) -> bool {
        matches!(
            self,
            Self::SeedVsBehavior | Self::SeedVsRepresentation | Self::SeedVsEvolution
        )
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptOwnershipTension {
    pub kind: ConceptOwnershipTensionKind,
    pub observed_package: String,
    pub seed_package: String,
    pub value: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum OwnershipCautionKind {
    SparseHistory,
    AnchoredSeed,
    NoImplementationEvidence,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnershipCaution {
    pub detail: String,
    pub kind: OwnershipCautionKind,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptOwnershipOverlapContext {
    pub conversion_packages: Vec<String>,
    pub other: ConceptIdentity,
    pub representation_boundary: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptOwnershipAnalysis {
    pub alignment: OwnershipAlignment,
    pub behavior: ConceptBehaviorDistribution,
    pub candidates: Vec<ConceptOwnershipCandidate>,
    pub cautions: Vec<OwnershipCaution>,
    pub center: ConceptOwnershipCenter,
    pub concept: ConceptIdentity,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evolution: Option<Vec<ConceptEvolutionEvidence>>,
    pub overlap: Vec<ConceptOwnershipOverlapContext>,
    pub representation_kinds: Vec<ConceptRepresentationKinds>,
    pub tensions: Vec<ConceptOwnershipTension>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptOwnershipSummary {
    pub aligned: usize,
    pub analyzed: usize,
    pub distributed: usize,
    pub divergent: usize,
    pub insufficient_evidence: usize,
    pub tensions: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptOwnershipReport {
    pub concepts: Vec<ConceptOwnershipAnalysis>,
    pub summary: ConceptOwnershipSummary,
    pub target: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OwnershipAnchor {
    pub target: String,
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OwnershipAnchorNotice {
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PackageConversionCount {
    pub package: String,
    pub count: usize,
}

#[derive(Debug, Clone, PartialEq)]
pub struct OwnershipFacts {
    pub anchor: Option<OwnershipAnchorNotice>,
    pub architecture_signals: Vec<String>,
    pub behavior: ConceptBehaviorDistribution,
    pub concept: ConceptIdentity,
    pub contract_like: bool,
    pub conversions: Vec<PackageConversionCount>,
    pub evolution: Option<Vec<ConceptEvolutionEvidence>>,
    pub overlap: Vec<ConceptOwnershipOverlapContext>,
    pub packages: Vec<ConceptPackagePresence>,
    pub reference_total: usize,
    pub representation_kinds: Vec<ConceptRepresentationKinds>,
    pub representation_total: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnershipClassMemberInput {
    pub end_line: usize,
    pub kind: String,
    pub name: String,
    pub start_line: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnershipDeclarationInput {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bodied_members: Option<Vec<OwnershipClassMemberInput>>,
    pub contract_like: bool,
    pub end_line: usize,
    pub kind: String,
    pub name: String,
    pub start_line: usize,
}

#[derive(Debug, Clone, PartialEq)]
pub struct OwnershipHotspotInput {
    pub file: String,
    pub commits: usize,
    pub commit_percentile: f64,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct TemporalOwnershipInput {
    pub churn_available: bool,
    pub commits_by_file: FxHashMap<String, usize>,
    pub hotspots_available: bool,
    pub hotspots: Vec<OwnershipHotspotInput>,
    pub change_coupling_available: bool,
    pub file_pairs: Vec<FileChangeCouplingPair>,
    pub aggregator_files: FxHashSet<String>,
}

#[derive(Debug, Clone)]
pub struct ConceptOwnershipInput<'a> {
    pub target: &'a str,
    pub inventory: &'a ConceptInventoryReport,
    pub overlap: &'a ConceptOverlapReport,

    pub declarations_by_file: &'a BTreeMap<String, BTreeMap<String, OwnershipDeclarationInput>>,

    pub package_by_file: &'a FxHashMap<String, String>,
    pub architecture_signals: &'a [String],
    pub anchor: Option<&'a OwnershipAnchor>,
    pub temporal: Option<&'a TemporalOwnershipInput>,
}
