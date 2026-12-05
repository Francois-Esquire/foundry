use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::concepts::overlap::ConceptIdentity;
use crate::concepts::recentering::candidates::PackageShareEntry;
use crate::concepts::recentering::miscentering::{MiscenteredConceptFinding, MiscenteringSignal};

crate::wire_enum! {

    #[derive(PartialOrd, Ord)]
    pub enum RecenteringScenarioKind {
        PreserveCurrent = "preserve-current",
        RehomeSemanticCenter = "rehome-semantic-center",
        RehomeBehavior = "rehome-behavior",
        ConsolidateBehavior = "consolidate-behavior",
        FormalizeRepresentationBoundary = "formalize-representation-boundary",
        SplitResponsibility = "split-responsibility",
    }
}

impl RecenteringScenarioKind {
    #[must_use]
    pub const fn direction(self) -> ScenarioEvidenceDirection {
        match self {
            Self::PreserveCurrent => ScenarioEvidenceDirection::Preserve,
            Self::RehomeSemanticCenter | Self::RehomeBehavior => ScenarioEvidenceDirection::Rehome,
            Self::ConsolidateBehavior => ScenarioEvidenceDirection::Consolidate,
            Self::FormalizeRepresentationBoundary | Self::SplitResponsibility => {
                ScenarioEvidenceDirection::Split
            }
        }
    }
}

crate::wire_enum! {

    #[derive(PartialOrd, Ord)]
    pub enum ScenarioResponsibility {
        SemanticContract = "semantic-contract",
        DomainBehavior = "domain-behavior",
        Implementation = "implementation",
        Persistence = "persistence",
        Representation = "representation",
        Conversion = "conversion",
        Integration = "integration",
        Consumption = "consumption",
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScenarioResponsibilityPlacement {
    pub packages: Vec<String>,
    pub responsibility: ScenarioResponsibility,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScenarioPlacement {
    pub responsibilities: Vec<ScenarioResponsibilityPlacement>,
    pub semantic_center: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScenarioCandidateCenterReasons {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub semantic: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub behavior: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub representation: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub implementation: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evolution: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conversion: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub supporting_families: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScenarioCandidateCenter {
    pub anchored: bool,
    pub package: String,
    pub reasons: ScenarioCandidateCenterReasons,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum ScenarioConstraint {
    Anchor { package: String, reason: String },
    RepresentationBoundary { concepts: Vec<String> },
    StructuralConformanceUnknown { concept: String },
    PublicContract { package: String },
}

crate::wire_enum! {
    pub enum RecenteringScenarioEvidenceKind {
        DeclaredHome = "declared-home",
        GoverningBehaviorCenter = "governing-behavior-center",
        RepresentationCenter = "representation-center",
        ImplementationCenter = "implementation-center",
        SupportingFamilyCenter = "supporting-family-center",
        ConversionBoundary = "conversion-boundary",
        LocalizedCurrentSplit = "localized-current-split",
        Anchor = "anchor",
        PublicContract = "public-contract",
        BoundaryContext = "boundary-context",
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ScenarioEvidenceDirection {
    Preserve,
    Rehome,
    Consolidate,
    Split,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ScenarioEvidenceDetail {
    String(String),
    Int(usize),
    Float(f64),
    Bool(bool),
}

impl ScenarioEvidenceDetail {
    pub(super) fn key_string(&self) -> String {
        match self {
            Self::String(s) => s.clone(),
            Self::Int(n) => n.to_string(),
            Self::Float(f) => f.to_string(),
            Self::Bool(b) => b.to_string(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecenteringScenarioEvidence {
    pub detail: ScenarioEvidenceDetail,
    pub kind: RecenteringScenarioEvidenceKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub package: Option<String>,
    pub supports: ScenarioEvidenceDirection,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ScenarioEvidenceConfidence {
    Strong,
    Moderate,
    Weak,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ScenarioStatus {
    Plausible,
    Constrained,
    Blocked,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ScenarioCautionKind {
    CounterEvidence,
    IntegrationCenter,
    UnobservedConformance,
    ConsumptionHeavy,
    ObservedCenterAnchored,
    CompositionRootUnknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScenarioCaution {
    pub detail: String,
    pub kind: ScenarioCautionKind,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScenarioAnchorContext {
    pub anchored_centers: Vec<String>,
    pub home_anchored: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecenteringScenario {
    pub affected_responsibilities: Vec<ScenarioResponsibility>,
    pub anchor_context: ScenarioAnchorContext,
    pub cautions: Vec<ScenarioCaution>,
    pub confidence: ScenarioEvidenceConfidence,
    pub constraints: Vec<ScenarioConstraint>,
    pub current: ScenarioPlacement,
    pub finding_id: String,
    pub id: String,
    pub kind: RecenteringScenarioKind,
    pub preserved_responsibilities: Vec<ScenarioResponsibility>,
    pub proposed: ScenarioPlacement,
    pub rationale: Vec<RecenteringScenarioEvidence>,
    pub status: ScenarioStatus,
    pub subject: ConceptIdentity,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScenarioGenerationDiagnostics {
    pub blocked: usize,
    pub centers_considered: usize,
    pub deduplicated: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub no_alternative_reason: Option<String>,
    pub proposed: usize,
    pub truncated: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecenteringScenarioFinding {
    pub candidate_centers: Vec<ScenarioCandidateCenter>,
    pub diagnostics: ScenarioGenerationDiagnostics,
    pub finding_id: String,
    pub scenarios: Vec<RecenteringScenario>,
    pub signal: MiscenteringSignal,
    pub subject: ConceptIdentity,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub struct ScenarioKindCounts {
    pub consolidate_behavior: usize,
    pub formalize_representation_boundary: usize,
    pub preserve_current: usize,
    pub rehome_behavior: usize,
    pub rehome_semantic_center: usize,
    pub split_responsibility: usize,
}

impl ScenarioKindCounts {
    pub fn increment(&mut self, kind: RecenteringScenarioKind) {
        match kind {
            RecenteringScenarioKind::ConsolidateBehavior => self.consolidate_behavior += 1,
            RecenteringScenarioKind::FormalizeRepresentationBoundary => {
                self.formalize_representation_boundary += 1;
            }
            RecenteringScenarioKind::PreserveCurrent => self.preserve_current += 1,
            RecenteringScenarioKind::RehomeBehavior => self.rehome_behavior += 1,
            RecenteringScenarioKind::RehomeSemanticCenter => self.rehome_semantic_center += 1,
            RecenteringScenarioKind::SplitResponsibility => self.split_responsibility += 1,
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CandidateCenterBuckets {
    pub one: usize,
    pub two: usize,
    pub three_plus: usize,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScenariosPerFindingStats {
    pub max: usize,
    pub p50: usize,
    pub p90: usize,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub struct SkippedScenarioOutcomes {
    pub aligned: usize,
    pub behavior_light: usize,
    pub unclear: usize,
    pub usage_only: usize,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecenteringScenarioSummary {
    pub baseline_only: usize,
    pub blocked: usize,
    pub blocked_by_anchor: usize,
    pub by_destination: BTreeMap<String, usize>,
    pub by_kind: ScenarioKindCounts,
    pub candidate_centers: CandidateCenterBuckets,
    pub constrained: usize,
    pub constrained_by_incomplete_evidence: usize,
    pub findings: usize,
    pub findings_with_alternatives: usize,
    pub plausible: usize,
    pub scenarios: usize,
    pub scenarios_per_finding: ScenariosPerFindingStats,
    pub skipped: SkippedScenarioOutcomes,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecenteringScenarioReport {
    pub findings: Vec<RecenteringScenarioFinding>,
    pub summary: RecenteringScenarioSummary,
    pub target: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScenarioAnchorInfo {
    pub package: String,
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ScenarioBehaviorPackage {
    pub adapters: usize,
    pub construction: usize,
    pub conversions: usize,
    pub governing: usize,
    pub governing_share: f64,
    pub package: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScenarioBoundary {
    pub concept: ConceptIdentity,
    pub converter_packages: Vec<String>,
    pub package: String,
    pub persistence_like: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PackageSupportingFamilies {
    pub families: Vec<String>,
    pub package: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ScenarioFacts {
    pub anchors: Vec<ScenarioAnchorInfo>,
    pub behavior: Vec<ScenarioBehaviorPackage>,
    pub boundaries: Vec<ScenarioBoundary>,
    pub consumption_heavy: bool,
    pub evolution_center: Option<String>,
    pub finding: MiscenteredConceptFinding,
    pub home: String,
    pub implementation_centers: Vec<String>,
    pub public_contract: bool,
    pub reference_shares: Vec<PackageShareEntry>,
    pub representation_shares: Vec<PackageShareEntry>,
    pub supporting_families: Vec<PackageSupportingFamilies>,
    pub unobserved_conformance: bool,
}
