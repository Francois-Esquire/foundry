use serde::{Deserialize, Serialize};

use crate::concepts::overlap::ConceptIdentity;
use crate::concepts::recentering::impact::{
    ImpactCertainty, IntentCompatibility, ScenarioConstraintImpact,
};
use crate::concepts::recentering::miscentering::MiscenteringSignal;
use crate::concepts::recentering::scenarios::RecenteringScenarioKind;

crate::wire_enum! {
    #[derive(PartialOrd, Ord)]
    pub enum ArchitecturalReviewDimension {
        Dependency = "dependency",
        Boundary = "boundary",
        Locality = "locality",
        Surface = "surface",
        Behavior = "behavior",
        Representation = "representation",
        Implementation = "implementation",
        Evolution = "evolution",
        Intent = "intent",
        Uncertainty = "uncertainty",
    }
}

impl ArchitecturalReviewDimension {
    #[must_use]
    pub const fn is_graded(self) -> bool {
        !matches!(self, Self::Uncertainty)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchitecturalReviewEvidence {
    pub certainty: ImpactCertainty,
    pub detail: String,
    pub dimension: ArchitecturalReviewDimension,
    pub kind: String,
    pub source_scenario_id: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ReviewedScenarioStatus {
    Baseline,
    Viable,
    Dominated,
    Invalid,
    Indistinguishable,
    InsufficientEvidence,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ReviewEvidenceCompleteness {
    Strong,
    Partial,
    Weak,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ArchitecturalScenarioEffect {
    CenterAlignment,
    LocalityContraction,
    BoundaryReduction,
    DependencyReduction,
    ResponsibilityClarification,
    SurfaceRelocation,
    RepresentationPreservation,
    IntentConflict,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ArchitecturalScenarioCharacter {
    StructuralReduction,
    Relocation,
    Clarification,
    NoChange,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewedScenario {
    pub character: ArchitecturalScenarioCharacter,
    pub constraints: Vec<ScenarioConstraintImpact>,
    pub costs: Vec<ArchitecturalReviewEvidence>,
    pub effects: Vec<ArchitecturalScenarioEffect>,
    pub evidence_completeness: ReviewEvidenceCompleteness,
    pub intent_compatibility: IntentCompatibility,
    pub kind: RecenteringScenarioKind,
    pub preservations: Vec<ArchitecturalReviewEvidence>,
    pub scenario_id: String,
    pub status: ReviewedScenarioStatus,
    pub strengths: Vec<ArchitecturalReviewEvidence>,
    pub uncertainties: Vec<ArchitecturalReviewEvidence>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ScenarioDimensionRelation {
    LeftBetter,
    RightBetter,
    Equivalent,
    Tradeoff,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScenarioDimensionComparison {
    pub certainty: ImpactCertainty,
    pub dimension: ArchitecturalReviewDimension,
    pub evidence: Vec<String>,
    pub relation: ScenarioDimensionRelation,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ScenarioComparisonResult {
    LeftDominates,
    RightDominates,
    Tradeoff,
    Equivalent,
    InsufficientEvidence,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScenarioComparison {
    pub dimensions: Vec<ScenarioDimensionComparison>,
    pub left_scenario_id: String,
    pub result: ScenarioComparisonResult,
    pub right_scenario_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TradeoffDimensionEntry {
    pub dimension: ArchitecturalReviewDimension,
    pub evidence: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchitecturalTradeoff {
    pub costs: Vec<TradeoffDimensionEntry>,
    pub gains: Vec<TradeoffDimensionEntry>,
    pub scenario_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DominatedScenario {
    pub dimensions: Vec<ArchitecturalReviewDimension>,
    pub dominated_by: String,
    pub evidence: Vec<String>,
    pub scenario_id: String,
}

crate::wire_enum! {
    pub enum ArchitecturalReviewUncertaintyKind {
        PartialSimulation = "partial-simulation",
        ConditionalEvidenceOnly = "conditional-evidence-only",
        UnknownDimension = "unknown-dimension",
        IndistinguishableScenarios = "indistinguishable-scenarios",
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchitecturalReviewUncertainty {
    pub detail: String,
    pub kind: ArchitecturalReviewUncertaintyKind,
    pub scenario_ids: Vec<String>,
}

crate::wire_enum! {
    pub enum ArchitecturalReviewDisposition {
        PreserveCurrent = "preserve-current",
        CredibleAlternative = "credible-alternative",
        MultipleTradeoffs = "multiple-tradeoffs",
        IntentBlocked = "intent-blocked",
        InsufficientEvidence = "insufficient-evidence",
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchitecturalScenarioReview {
    pub baseline_scenario_id: String,
    pub comparisons: Vec<ScenarioComparison>,
    pub concept: ConceptIdentity,
    pub disposition: ArchitecturalReviewDisposition,
    pub dominated: Vec<DominatedScenario>,
    pub finding_id: String,
    pub invalid: Vec<String>,
    pub rationale: Vec<String>,
    pub scenarios: Vec<ReviewedScenario>,
    pub signal: MiscenteringSignal,
    pub summary: String,
    pub tradeoffs: Vec<ArchitecturalTradeoff>,
    pub unresolved: Vec<ArchitecturalReviewUncertainty>,
    pub viable: Vec<String>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchitecturalReviewSummary {
    pub credible_alternative: usize,
    pub dominated: usize,
    pub dominated_baselines: usize,
    pub findings_reviewed: usize,
    pub indistinguishable: usize,
    pub insufficient_evidence: usize,
    pub insufficient_evidence_scenarios: usize,
    pub intent_blocked: usize,
    pub invalid: usize,
    pub multiple_tradeoffs: usize,
    pub preserve_current: usize,
    pub runtime_ms: f64,
    pub scenarios_reviewed: usize,
    pub viable: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchitecturalReviewReport {
    pub reviews: Vec<ArchitecturalScenarioReview>,
    pub summary: ArchitecturalReviewSummary,
    pub target: String,
}
