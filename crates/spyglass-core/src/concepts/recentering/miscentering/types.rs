use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::concepts::overlap::ConceptIdentity;

use super::super::candidates::RecenteringEvidenceSource;

crate::wire_enum! {
    #[derive(PartialOrd, Ord)]
    pub enum MiscenteringGravityFamily {
        BehavioralLocality = "behavioral-locality",
        SymbolDistribution = "symbol-distribution",
        ConsumerGravity = "consumer-gravity",
    }
}

crate::wire_enum! {
    #[derive(PartialOrd, Ord)]
    pub enum MiscenteringEvidenceKind {
        ConsumerGravity = "consumer-gravity",
        DependencyGravity = "dependency-gravity",
        SymbolDistribution = "symbol-distribution",
        BehavioralLocality = "behavioral-locality",
        BoundaryCrossing = "boundary-crossing",
        ConceptDistribution = "concept-distribution",
        Ownership = "ownership",
    }
}

impl From<MiscenteringGravityFamily> for MiscenteringEvidenceKind {
    fn from(family: MiscenteringGravityFamily) -> Self {
        match family {
            MiscenteringGravityFamily::BehavioralLocality => Self::BehavioralLocality,
            MiscenteringGravityFamily::SymbolDistribution => Self::SymbolDistribution,
            MiscenteringGravityFamily::ConsumerGravity => Self::ConsumerGravity,
        }
    }
}

crate::wire_enum! {
    pub enum MiscenteringSignal {
        ExternalGravity = "external-gravity",
        SplitGravity = "split-gravity",
        BoundaryDrift = "boundary-drift",
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum MiscenteringEvidenceValue {
    Float(f64),
    String(String),
    Strings(Vec<String>),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MiscenteringEvidence {
    pub kind: MiscenteringEvidenceKind,
    pub metric: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub package: Option<String>,
    pub source: RecenteringEvidenceSource,
    pub supports: bool,
    pub value: MiscenteringEvidenceValue,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeclaredHome {
    pub anchored: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub anchor_reason: Option<String>,
    pub module: String,
    pub package: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObservedCenter {
    pub anchored: bool,
    pub gravity: f64,
    pub shares: BTreeMap<MiscenteringGravityFamily, f64>,
    pub target: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum MiscenteringCautionKind {
    DeclaredHomeAnchored,
    ObservedCenterAnchored,
    AdapterImplementations,
    UnobservedConformance,
    ConsumptionHeavy,
    RepresentationBoundary,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MiscenteringCaution {
    pub detail: String,
    pub kind: MiscenteringCautionKind,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MiscenteredConceptFinding {
    pub anchored: bool,
    pub cautions: Vec<MiscenteringCaution>,
    pub concept: ConceptIdentity,
    pub declared_home: DeclaredHome,
    pub evidence: Vec<MiscenteringEvidence>,
    pub evidence_confidence: f64,
    pub gravity_families: Vec<MiscenteringGravityFamily>,
    pub id: String,
    pub mismatch: f64,
    pub observed_centers: Vec<ObservedCenter>,
    pub signal: MiscenteringSignal,
    pub summary: String,
    pub supporting_families: Vec<MiscenteringEvidenceKind>,
    pub weights: BTreeMap<MiscenteringGravityFamily, f64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum MiscenteringOutcome {
    Finding,
    Aligned,
    BehaviorLight,
    UsageOnly,
    Unclear,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub struct MiscenteringSignalCounts {
    pub boundary_drift: usize,
    pub external_gravity: usize,
    pub split_gravity: usize,
}

impl MiscenteringSignalCounts {
    pub fn increment(&mut self, signal: MiscenteringSignal) {
        match signal {
            MiscenteringSignal::BoundaryDrift => self.boundary_drift += 1,
            MiscenteringSignal::ExternalGravity => self.external_gravity += 1,
            MiscenteringSignal::SplitGravity => self.split_gravity += 1,
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub struct MiscenteringOutcomeCounts {
    pub aligned: usize,
    pub behavior_light: usize,
    pub finding: usize,
    pub unclear: usize,
    pub usage_only: usize,
}

impl MiscenteringOutcomeCounts {
    pub fn increment(&mut self, outcome: MiscenteringOutcome) {
        match outcome {
            MiscenteringOutcome::Aligned => self.aligned += 1,
            MiscenteringOutcome::BehaviorLight => self.behavior_light += 1,
            MiscenteringOutcome::Finding => self.finding += 1,
            MiscenteringOutcome::Unclear => self.unclear += 1,
            MiscenteringOutcome::UsageOnly => self.usage_only += 1,
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MiscenteredConceptSummary {
    pub anchored: usize,
    pub by_signal: MiscenteringSignalCounts,
    pub evaluated: usize,
    pub findings: usize,
    pub outcomes: MiscenteringOutcomeCounts,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MiscenteringAssessedConcept {
    pub concept: ConceptIdentity,
    pub outcome: MiscenteringOutcome,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MiscenteredConceptReport {
    pub assessed: Vec<MiscenteringAssessedConcept>,
    pub findings: Vec<MiscenteredConceptFinding>,
    pub summary: MiscenteredConceptSummary,
    pub target: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GoverningBehavior {
    pub adapters: usize,
    pub construction: usize,
    pub conversions: usize,
    pub count: usize,
    pub package: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct MiscenteringAssessment {
    pub finding: Option<MiscenteredConceptFinding>,
    pub outcome: MiscenteringOutcome,
}
