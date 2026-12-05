use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::internals::composition::CompositionRoleKind;
use crate::internals::rewiring::facts::{
    ClosureSize, InternalRewiringScenarioKind, LocalityRelation, RewiringPreservation,
    ScenarioSubject, ScenarioUncertaintyReason,
};
use crate::internals::topology::InternalPackageRef;

pub const PACKAGE_ARCHITECTURE_REVIEW_SCHEMA_VERSION: u32 = 1;

pub(super) const DOMINANCE_RULE: &str = "A dominates B when neither has an unresolved comparison dimension; on every comparison dimension where they differ both are measured and A is no worse (a mixed dimension is a difference that is not no-worse); A is strictly better on at least one; and A keeps every required preservation B keeps. Convention alignment never bears on dominance.";

pub(super) const DISPOSITION_PRECEDENCE: &str = "insufficient-evidence when no scenario exists; multiple-tradeoffs when two or more alternatives are credible; credible-alternative when one is; preservation-required when a preservation scenario is present; uncertainty-blocked when an alternative is uncertain; otherwise preserve-current";

pub(super) const STANDING_LIMITATIONS: [ScenarioUncertaintyReason; 6] = [
    ScenarioUncertaintyReason::InternalAnchorsUnavailable,
    ScenarioUncertaintyReason::PackagePublicExternalImpact,
    ScenarioUncertaintyReason::NamespaceIdentityGap,
    ScenarioUncertaintyReason::CycleMembership,
    ScenarioUncertaintyReason::CompositionRootMembership,
    ScenarioUncertaintyReason::LargeClosure,
];

pub(super) const ARCHITECTURAL_PRESERVATIONS: [RewiringPreservation; 3] = [
    RewiringPreservation::PackageWideScope,
    RewiringPreservation::CompositionRole,
    RewiringPreservation::CrossResponsibilityContract,
];

pub(super) const PRESERVATION_KINDS: [InternalRewiringScenarioKind; 3] = [
    InternalRewiringScenarioKind::PreservePackagePrimitive,
    InternalRewiringScenarioKind::PreserveCompositionRoot,
    InternalRewiringScenarioKind::PreserveCrossResponsibilityContract,
];

pub(super) const ALIGNED_LOCALITIES: [LocalityRelation; 2] = [
    LocalityRelation::DeclaredInServingResponsibility,
    LocalityRelation::DeclaredAtSharedScope,
];

crate::wire_enum! {
    ord
    pub enum ReviewDimension {
        Locality = "locality",
        ResponsibilityBoundaries = "responsibility-boundaries",
        DependencyTopology = "dependency-topology",
        ModuleComposition = "module-composition",
        SurfaceIndirection = "surface-indirection",
        Cycles = "cycles",
        ConventionAlignment = "convention-alignment",
        MovementClosure = "movement-closure",
        Preservation = "preservation",
        Uncertainty = "uncertainty",
    }
}

impl ReviewDimension {
    pub const COMPARISON: [Self; 7] = [
        Self::Locality,
        Self::ResponsibilityBoundaries,
        Self::DependencyTopology,
        Self::ModuleComposition,
        Self::SurfaceIndirection,
        Self::Cycles,
        Self::MovementClosure,
    ];

    pub const NON_BLOCKING: [Self; 8] = [
        Self::Locality,
        Self::ResponsibilityBoundaries,
        Self::DependencyTopology,
        Self::ModuleComposition,
        Self::SurfaceIndirection,
        Self::Cycles,
        Self::ConventionAlignment,
        Self::MovementClosure,
    ];

    #[must_use]
    pub const fn role(self) -> ReviewDimensionRole {
        match self {
            Self::ConventionAlignment => ReviewDimensionRole::Supporting,
            Self::Preservation | Self::Uncertainty => ReviewDimensionRole::Blocking,
            Self::Locality
            | Self::ResponsibilityBoundaries
            | Self::DependencyTopology
            | Self::ModuleComposition
            | Self::SurfaceIndirection
            | Self::Cycles
            | Self::MovementClosure => ReviewDimensionRole::Comparison,
        }
    }

    #[must_use]
    pub const fn definition(self) -> &'static str {
        match self {
            Self::ConventionAlignment => {
                "whether the proposed placement matches, competes with, or differs from an observed convention; supporting evidence only"
            }
            Self::Cycles => {
                "cycle membership of the subject module: kept, left, or a potential new cycle"
            }
            Self::DependencyTopology => {
                "edges of the affected subgraph, retargeted edges, and the subject module's fan-in and fan-out"
            }
            Self::Locality => {
                "subject symbols declared where their measured scope places them: inside the responsibility they serve, or at the shared scope their consumers span"
            }
            Self::ModuleComposition => {
                "primary module count, and the scope and role groups of the subject module"
            }
            Self::MovementClosure => {
                "same-module declarations the move must carry, may import back, or is blocked by"
            }
            Self::Preservation => {
                "architectural preservations a preservation scenario of the family asserts; an alternative that gives one up cannot dominate one that keeps it"
            }
            Self::ResponsibilityBoundaries => {
                "primary edges crossing responsibilities, edges with an unresolved endpoint, and subject symbols consumed outside their declaring responsibility"
            }
            Self::SurfaceIndirection => {
                "distinct target modules a consuming responsibility reaches, symbols newly exposed through a surface, and behavior an intermediary would hand to its consumer"
            }
            Self::Uncertainty => {
                "reasons an effect is conditional or unresolved; unresolved dimensions block dominance in both directions"
            }
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ReviewDimensionRole {
    Comparison,
    Supporting,
    Blocking,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EffectDirection {
    Reduced,
    Increased,
    Unchanged,
    Mixed,
    Unknown,
}

crate::wire_enum! {
    ord
    pub enum EffectCertainty {
        Measured = "measured",
        Conditional = "conditional",
        Unresolved = "unresolved",
    }
}

impl EffectCertainty {
    #[must_use]
    pub const fn order_index(self) -> usize {
        match self {
            Self::Measured => 0,
            Self::Conditional => 1,
            Self::Unresolved => 2,
        }
    }

    #[must_use]
    pub const fn weaker(self, other: Self) -> Self {
        if self.order_index() >= other.order_index() {
            self
        } else {
            other
        }
    }

    #[must_use]
    pub const fn definition(self) -> &'static str {
        match self {
            Self::Conditional => {
                "simulated under a stated assumption (a new module, unresolved consumers, an incomplete closure)"
            }
            Self::Measured => "simulated from canonical topology with no open assumption",
            Self::Unresolved => {
                "cannot be classified until missing evidence is resolvable (a blocked closure, an unplaced target scope); blocks dominance both ways"
            }
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MeasureComparison {
    Lower,
    Higher,
    None,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DimensionComparison {
    Better,
    Worse,
    Equal,
    Mixed,
    Incomparable,
}

crate::wire_enum! {
    ord
    pub enum ScenarioReviewStatus {
        Baseline = "baseline",
        Preservation = "preservation",
        Credible = "credible",
        Uncertain = "uncertain",
        Equivalent = "equivalent",
        Dominated = "dominated",
        PreservationConflict = "preservation-conflict",
    }
}

impl ScenarioReviewStatus {
    #[must_use]
    pub const fn definition(self) -> &'static str {
        match self {
            Self::Baseline => "the family's reference arrangement",
            Self::Credible => {
                "nondominated, every dimension resolvable, measured strictly better than the baseline on a dimension or trading measures inside one"
            }
            Self::Dominated => "strictly dominated by another scenario of the family",
            Self::Equivalent => "nondominated and measured equal to the baseline everywhere",
            Self::Preservation => "a preservation scenario; reviewed like any other",
            Self::PreservationConflict => {
                "gives up a preservation a preservation scenario of the family requires"
            }
            Self::Uncertain => {
                "nondominated, but a dimension is unresolved or its only differences from the baseline are conditional"
            }
        }
    }
}

crate::wire_enum! {
    ord
    pub enum FamilyReviewDisposition {
        PreserveCurrent = "preserve-current",
        CredibleAlternative = "credible-alternative",
        MultipleTradeoffs = "multiple-tradeoffs",
        PreservationRequired = "preservation-required",
        UncertaintyBlocked = "uncertainty-blocked",
        InsufficientEvidence = "insufficient-evidence",
    }
}

impl FamilyReviewDisposition {
    #[must_use]
    pub const fn definition(self) -> &'static str {
        match self {
            Self::CredibleAlternative => {
                "exactly one alternative is nondominated with a measured advantage over the baseline; a comparison, not a recommendation"
            }
            Self::InsufficientEvidence => {
                "every candidate for the subject was ineligible; nothing to compare"
            }
            Self::MultipleTradeoffs => {
                "two or more alternatives are nondominated with measured advantages on different dimensions; no scenario dominates the others"
            }
            Self::PreservationRequired => {
                "a preservation scenario holds and no alternative survives with a measured advantage; the broad scope, wiring role, or contract stays"
            }
            Self::PreserveCurrent => {
                "every alternative is dominated or equivalent; the current arrangement stands on the evidence"
            }
            Self::UncertaintyBlocked => {
                "no alternative is dominated and none is credible: each has an unresolved dimension, or differs from the baseline only under a condition"
            }
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SubjectReviewKind {
    Module,
    ResponsibilityRelationship,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewMeasure {
    pub after: i64,
    pub before: i64,
    pub comparison: MeasureComparison,
    pub delta: i64,
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewedEffectDimension {
    pub certainty: EffectCertainty,
    pub conditions: Vec<String>,
    pub dimension: ReviewDimension,
    pub direction: EffectDirection,
    pub measures: Vec<ReviewMeasure>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScenarioPreservationStatus {
    pub kept: Vec<RewiringPreservation>,
    pub missing: Vec<RewiringPreservation>,
    pub required: Vec<RewiringPreservation>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScenarioUncertaintyStatus {
    pub conditional_dimensions: Vec<ReviewDimension>,
    pub reasons: Vec<ScenarioUncertaintyReason>,
    pub standing: Vec<ScenarioUncertaintyReason>,
    pub unresolved_dimensions: Vec<ReviewDimension>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScenarioReviewEvidence {
    pub scenario: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewedRewiringScenario {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub closure: Option<ClosureSize>,
    pub dominated_by: Vec<String>,
    pub dominates: Vec<String>,
    pub effects: Vec<ReviewedEffectDimension>,
    pub evidence: ScenarioReviewEvidence,
    pub family_id: String,
    pub kind: InternalRewiringScenarioKind,
    pub measured_advantages: Vec<ReviewDimension>,
    pub measured_costs: Vec<ReviewDimension>,
    pub measured_tradeoffs: Vec<ReviewDimension>,
    pub preservation: ScenarioPreservationStatus,
    pub scenario_id: String,
    pub status: ScenarioReviewStatus,
    pub uncertainty: ScenarioUncertaintyStatus,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TradeoffEvidence {
    pub left: Vec<ReviewMeasure>,
    pub right: Vec<ReviewMeasure>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScenarioTradeoff {
    pub certainty: EffectCertainty,
    pub comparison: DimensionComparison,
    pub dimension: ReviewDimension,
    pub evidence: TradeoffEvidence,
    pub left: String,
    pub right: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DominanceRelation {
    pub dominant: String,
    pub dominated: String,
    pub improves: Vec<ReviewDimension>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScenarioFamilyReview {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub baseline: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub baseline_kind: Option<InternalRewiringScenarioKind>,
    pub disposition: FamilyReviewDisposition,
    pub dominance: Vec<DominanceRelation>,
    pub dominated: Vec<String>,
    pub id: String,
    pub missing_evidence: Vec<String>,
    pub nondominated: Vec<String>,
    pub preservation_requirements: Vec<RewiringPreservation>,
    pub reasons: Vec<String>,
    pub scenarios: Vec<String>,
    pub subject: ScenarioSubject,
    pub tradeoffs: Vec<ScenarioTradeoff>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubjectComplexity {
    pub alternatives: usize,
    pub changing_dimensions: usize,
    pub families: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub largest_closure: Option<ClosureSize>,
    pub nondominated_alternatives: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope_groups: Option<usize>,
    pub uncertain_alternatives: usize,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubjectCurrentEvidence {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub responsibility: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub composition_roles: Option<Vec<CompositionRoleKind>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub composition_root: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exported_symbols: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope_groups: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cycle: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubjectReviewRef {
    pub kind: SubjectReviewKind,
    pub key: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubjectArchitectureReview {
    pub complex: bool,
    pub complexity: SubjectComplexity,
    pub current_evidence: SubjectCurrentEvidence,
    pub dispositions: BTreeMap<FamilyReviewDisposition, usize>,
    pub families: Vec<String>,
    pub nondominated_scenarios: Vec<String>,
    pub subject: SubjectReviewRef,
    pub unresolved_questions: Vec<String>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewConventionSummary {
    pub supported_credible: usize,
    pub supported_dominated: usize,
    pub supported_uncertain: usize,
    pub competing_tradeoffs: usize,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewDominanceSummary {
    pub baseline_over_alternative: usize,
    pub alternative_over_baseline: usize,
    pub alternative_over_alternative: usize,
    pub no_dominance: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewFamiliesSummary {
    pub total: usize,
    pub by_disposition: BTreeMap<FamilyReviewDisposition, usize>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct FamilySizeCounts {
    #[serde(rename = "1")]
    pub one: usize,
    #[serde(rename = "2")]
    pub two: usize,
    #[serde(rename = "3")]
    pub three: usize,
    #[serde(rename = "4+")]
    pub four_plus: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InsufficientEvidenceReasonCount {
    pub reason: String,
    pub count: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewScenariosSummary {
    pub total: usize,
    pub by_status: BTreeMap<ScenarioReviewStatus, usize>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TradeoffPairCount {
    pub dimensions: [ReviewDimension; 2],
    pub count: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageArchitectureReviewSummary {
    pub by_kind: BTreeMap<InternalRewiringScenarioKind, BTreeMap<ScenarioReviewStatus, usize>>,
    pub closure_by_status: BTreeMap<ClosureSize, BTreeMap<ScenarioReviewStatus, usize>>,
    pub complex_subjects: Vec<String>,
    pub composition_roots_preserved: usize,
    pub conventions: ReviewConventionSummary,
    pub dominance: ReviewDominanceSummary,
    pub families: ReviewFamiliesSummary,
    pub family_sizes: FamilySizeCounts,
    pub high_uncertainty_alternatives: Vec<String>,
    pub insufficient_evidence_reasons: Vec<InsufficientEvidenceReasonCount>,
    pub low_uncertainty_alternatives: Vec<String>,
    pub preservation_reasons: BTreeMap<RewiringPreservation, usize>,
    pub responsibility_dependent_alternatives: usize,
    pub scenarios: ReviewScenariosSummary,
    pub tradeoff_pairs: Vec<TradeoffPairCount>,
    pub uncertainty_reasons: BTreeMap<ScenarioUncertaintyReason, usize>,
    pub unresolved_dimensions: BTreeMap<ReviewDimension, usize>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComplexSubjectPolicy {
    pub minimum_nondominated_alternatives: usize,
    pub minimum_changing_dimensions: usize,
}

impl Default for ComplexSubjectPolicy {
    fn default() -> Self {
        Self {
            minimum_nondominated_alternatives: 2,
            minimum_changing_dimensions: 3,
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InternalReviewPolicy {
    pub complex_subject: ComplexSubjectPolicy,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UncertaintyDimensionEffect {
    pub dimension: ReviewDimension,
    pub certainty: EffectCertainty,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageArchitectureReviewPolicy {
    pub architectural_preservations: Vec<RewiringPreservation>,
    pub certainty: BTreeMap<EffectCertainty, String>,
    pub comparison_scope: String,
    pub complex_subject: ComplexSubjectPolicy,
    pub dimension_definitions: BTreeMap<ReviewDimension, String>,
    pub dimension_roles: BTreeMap<ReviewDimension, ReviewDimensionRole>,
    pub dimensions: Vec<ReviewDimension>,
    pub disposition_definitions: BTreeMap<FamilyReviewDisposition, String>,
    pub disposition_precedence: String,
    pub dispositions: Vec<FamilyReviewDisposition>,
    pub dominance: String,
    pub ranking: String,
    pub score: String,
    pub severity: String,
    pub standing_limitations: Vec<ScenarioUncertaintyReason>,
    pub status_definitions: BTreeMap<ScenarioReviewStatus, String>,
    pub statuses: Vec<ScenarioReviewStatus>,
    pub uncertainty_effects: BTreeMap<ScenarioUncertaintyReason, UncertaintyDimensionEffect>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageArchitectureReview {
    pub families: Vec<ScenarioFamilyReview>,
    pub limitations: Vec<String>,
    pub package: InternalPackageRef,
    pub policy: PackageArchitectureReviewPolicy,
    pub scenarios: Vec<ReviewedRewiringScenario>,
    pub schema_version: u32,
    pub subjects: Vec<SubjectArchitectureReview>,
    pub summary: PackageArchitectureReviewSummary,
}
