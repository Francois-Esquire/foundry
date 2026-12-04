use serde::{Deserialize, Serialize};

use crate::concepts::locality::{BehavioralLocalityShape, ConceptBoundaryEdge};
use crate::concepts::overlap::ConceptIdentity;
use crate::concepts::recentering::candidates::{
    DisconnectedPackagePair, PackageImportSites, RecenteringBehaviorModule, RecenteringBoundaryUse,
    RecenteringLocalityContext, RecenteringSourceCoupling,
};
use crate::concepts::recentering::scenarios::{
    RecenteringScenarioKind, ScenarioConstraint, ScenarioFacts, ScenarioPlacement,
};

crate::wire_enum! {
    #[derive(PartialOrd, Ord)]
    pub enum ImpactCertainty {
        Certain = "certain",
        Conditional = "conditional",
        Unknown = "unknown",
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScenarioMetricDelta {
    pub certainty: ImpactCertainty,
    pub current: Option<i64>,
    pub delta: Option<i64>,
    pub predicted: Option<i64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum DeltaDirection {
    Increase,
    Decrease,
    Unchanged,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScenarioDirectionalDelta {
    pub certainty: ImpactCertainty,
    pub direction: DeltaDirection,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScenarioDependencyEdge {
    pub concept_import_sites: Option<usize>,
    pub concept_modules: Vec<String>,
    pub exclusive: bool,
    pub from: String,
    pub import_sites: Option<usize>,
    pub measured: bool,
    pub to: String,
}

crate::wire_enum! {
    pub enum ScenarioBoundaryOutcome {
        Eliminated = "eliminated",
        Reduced = "reduced",
        Preserved = "preserved",
        Added = "added",
        Uncertain = "uncertain",
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScenarioBoundaryState {
    pub certainty: ImpactCertainty,
    pub concept_import_sites: Option<i64>,
    pub concept_import_sites_removed: Option<usize>,
    pub concept_interaction_ends: bool,
    pub edge: String,
    pub exclusive: bool,
    pub from: String,
    pub import_sites: Option<usize>,
    pub outcome: ScenarioBoundaryOutcome,
    pub remaining_modules: Vec<String>,
    pub to: String,
    pub vacated_modules: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoundaryReduction {
    pub certainty: ImpactCertainty,
    pub concept_import_sites_removed: usize,
    pub concept_interaction_ends: bool,
    pub edge: String,
    pub remaining_modules: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DependencyImpact {
    pub added: Vec<ScenarioDependencyEdge>,
    pub current_edges: Vec<ScenarioDependencyEdge>,
    pub package_fan_in_delta: ScenarioMetricDelta,
    pub package_fan_out_delta: ScenarioMetricDelta,
    pub predicted_edges: Vec<ScenarioDependencyEdge>,
    pub preserved: Vec<ScenarioDependencyEdge>,
    pub removed: Vec<ScenarioDependencyEdge>,
    pub uncertain: Vec<ScenarioDependencyEdge>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoundaryImpact {
    pub added: Vec<String>,
    pub concept_modules_delta: ScenarioMetricDelta,
    pub current: Vec<ScenarioBoundaryState>,
    pub eliminated: Vec<String>,
    pub import_sites_delta: ScenarioMetricDelta,
    pub predicted: Vec<ScenarioBoundaryState>,
    pub preserved: Vec<String>,
    pub reduced: Vec<BoundaryReduction>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalitySnapshot {
    pub behavioral_boundary_edges: Option<usize>,
    pub disconnected_package_pairs: Option<usize>,
    pub max_traversal_distance: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shape: Option<BehavioralLocalityShape>,
    pub source_module_count: Option<usize>,
    pub source_package_count: usize,
    pub source_packages: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalityShapeTransition {
    pub certainty: ImpactCertainty,
    pub from: BehavioralLocalityShape,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to: Option<BehavioralLocalityShape>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalityImpact {
    pub behavioral_boundary_edges: ScenarioMetricDelta,
    pub current: LocalitySnapshot,
    pub disconnected_behavior_pairs: ScenarioMetricDelta,
    pub max_traversal_distance: ScenarioDirectionalDelta,
    pub predicted: LocalitySnapshot,
    pub shape_transition: LocalityShapeTransition,
    pub source_module_count: ScenarioMetricDelta,
    pub source_package_count: ScenarioMetricDelta,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScenarioBehaviorPlacement {
    pub conversion: Option<usize>,
    pub governing: Option<usize>,
    pub implementation: Option<usize>,
    pub package: String,
    pub weak: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BehaviorImpact {
    pub certainty: ImpactCertainty,
    pub consumer_behavior_unaffected: usize,
    pub current_by_package: Vec<ScenarioBehaviorPlacement>,
    pub governing_behavior_preserved: i64,
    pub governing_behavior_relocated: usize,
    pub governing_behavior_unplaced: usize,
    pub packages_added: Vec<String>,
    pub packages_removed: Vec<String>,
    pub predicted_by_package: Vec<ScenarioBehaviorPlacement>,
}

crate::wire_enum! {
    pub enum SurfaceConsumerImpactKind {
        Unaffected = "unaffected",
        Unresolved = "unresolved",
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SurfaceConsumerImpact {
    pub externally_used: bool,
    pub impact: SurfaceConsumerImpactKind,
    pub package_public: bool,
    pub packages: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SurfaceImpact {
    pub consumers: SurfaceConsumerImpact,
    pub current_public_packages: Vec<String>,
    pub package_public_contract_relocated: bool,
    pub predicted_public_packages: Vec<String>,
    pub public_exposure_added: Vec<String>,
    pub public_exposure_removed: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reexport_requirement: Option<ImpactCertainty>,
    pub surface_cautions: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepresentationImpact {
    pub certainty: ImpactCertainty,
    pub converters_preserved: Vec<String>,
    pub overlap_pairs_affected: Vec<String>,
    pub persistence_representations_preserved: Vec<String>,
    pub representation_boundaries_added: Vec<String>,
    pub representation_boundaries_removed: Vec<String>,
    pub semantic_representations_current: Vec<String>,
    pub semantic_representations_predicted: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImplementationImpact {
    pub current_centers: Vec<String>,
    pub parallel_implementation_preserved: bool,
    pub predicted_centers: Vec<String>,
    pub preserved_implementations: Vec<String>,
    pub relocated_implementation_responsibility: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum HistoricalEvidenceAlignment {
    Improves,
    Unchanged,
    Mixed,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EvolutionImpact {
    pub coupling_relationships_co_located: usize,
    pub coupling_relationships_preserved: usize,
    pub coupling_relationships_still_cross_boundary: usize,
    pub coupling_relationships_unknown: usize,
    pub historical_evidence_alignment: HistoricalEvidenceAlignment,
    pub historically_coupled_files_affected: usize,
    pub hotspot_behavior_relocated: usize,
}

crate::wire_enum! {
    pub enum IntentCompatibility {
        Compatible = "compatible",
        Constrained = "constrained",
        Incompatible = "incompatible",
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IntentImpact {
    pub anchored_responsibilities_added: Vec<String>,
    pub anchored_responsibilities_removed: Vec<String>,
    pub anchors_preserved: Vec<String>,
    pub anchors_violated: Vec<String>,
    pub compatibility: IntentCompatibility,
    pub public_boundary_changes: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScenarioImpactVector {
    pub behavior: BehaviorImpact,
    pub boundaries: BoundaryImpact,
    pub dependency: DependencyImpact,
    pub evolution: EvolutionImpact,
    pub implementation: ImplementationImpact,
    pub intent: IntentImpact,
    pub locality: LocalityImpact,
    pub representation: RepresentationImpact,
    pub surface: SurfaceImpact,
}

crate::wire_enum! {
    #[derive(PartialOrd, Ord)]
    pub enum ScenarioStructuralChangeKind {
        SemanticCenterChange = "semantic-center-change",
        BehaviorCenterChange = "behavior-center-change",
        BehaviorConsolidation = "behavior-consolidation",
        BoundaryElimination = "boundary-elimination",
        BoundaryReduction = "boundary-reduction",
        BoundaryAddition = "boundary-addition",
        DependencyElimination = "dependency-elimination",
        DependencyAddition = "dependency-addition",
        SurfaceRelocation = "surface-relocation",
        RepresentationBoundaryPreserved = "representation-boundary-preserved",
        RepresentationBoundaryAdded = "representation-boundary-added",
        ImplementationSplitPreserved = "implementation-split-preserved",
        AnchorConstraint = "anchor-constraint",
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ScenarioImpactEvidenceSource {
    Scenario,
    BoundaryInteraction,
    DependencyGravity,
    ConceptLocality,
    ConceptDistribution,
    ConceptOverlap,
    ConceptOwnership,
    ChangeCoupling,
    Hotspots,
    Surface,
    Anchor,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScenarioImpactEvidence {
    pub detail: String,
    pub source: ScenarioImpactEvidenceSource,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ScenarioChangeEndpoint {
    String(String),
    Number(i64),
    Strings(Vec<String>),
}

impl ScenarioChangeEndpoint {
    pub(super) fn sort_key(&self) -> String {
        match self {
            Self::String(s) => s.clone(),
            Self::Number(n) => n.to_string(),
            Self::Strings(list) => list.join(","),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScenarioStructuralChange {
    pub certainty: ImpactCertainty,
    pub evidence: Vec<ScenarioImpactEvidence>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from: Option<ScenarioChangeEndpoint>,
    pub kind: ScenarioStructuralChangeKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to: Option<ScenarioChangeEndpoint>,
}

crate::wire_enum! {
    pub enum ScenarioPreservationKind {
        SemanticCenter = "semantic-center",
        ImplementationSplit = "implementation-split",
        PersistenceBoundary = "persistence-boundary",
        Anchor = "anchor",
        PublicContract = "public-contract",
        ConsumerBoundary = "consumer-boundary",
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScenarioPreservation {
    pub detail: String,
    pub kind: ScenarioPreservationKind,
}

crate::wire_enum! {
    #[derive(PartialOrd, Ord)]
    pub enum ScenarioImpactUncertaintyKind {
        TargetModuleUnknown = "target-module-unknown",
        ConsumerCompatibilityUnknown = "consumer-compatibility-unknown",
        StructuralConformanceUnobserved = "structural-conformance-unobserved",
        CompositionRootRemains = "composition-root-remains",
        SharedBoundaryEdge = "shared-boundary-edge",
        SurfaceTransitionUnspecified = "surface-transition-unspecified",
        HistoricalFutureAssumption = "historical-future-assumption",
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScenarioImpactUncertainty {
    pub detail: String,
    pub kind: ScenarioImpactUncertaintyKind,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScenarioConstraintImpact {
    pub consequence: String,
    pub constraint: ScenarioConstraint,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ScenarioImpactStatus {
    Simulated,
    PartiallySimulated,
    Blocked,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScenarioCertaintyCounts {
    pub certain: usize,
    pub conditional: usize,
    pub unknown: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScenarioImpactAnalysis {
    pub baseline: ScenarioPlacement,
    pub certainty: ScenarioCertaintyCounts,
    pub changes: Vec<ScenarioStructuralChange>,
    pub concept: ConceptIdentity,
    pub constraints: Vec<ScenarioConstraintImpact>,
    pub finding_id: String,
    pub impact: ScenarioImpactVector,
    pub kind: RecenteringScenarioKind,
    pub preserved: Vec<ScenarioPreservation>,
    pub proposed: ScenarioPlacement,
    pub scenario_id: String,
    pub status: ScenarioImpactStatus,
    pub summary: Vec<String>,
    pub uncertainties: Vec<ScenarioImpactUncertainty>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScenarioImpactFinding {
    pub finding_id: String,
    pub scenarios: Vec<ScenarioImpactAnalysis>,
    pub subject: ConceptIdentity,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScenarioImpactSummary {
    pub anchor_conflicts: usize,
    pub blocked: usize,
    pub boundary_additions: usize,
    pub boundary_eliminations: usize,
    pub boundary_reductions: usize,
    pub certain_changes: usize,
    pub conditional_changes: usize,
    pub dependency_eliminations: usize,
    pub locality_decreases: usize,
    pub locality_increases: usize,
    pub partially_simulated: usize,
    pub representation_boundaries_preserved: usize,
    pub runtime_ms: f64,
    pub scenarios: usize,
    pub simulated: usize,
    pub surface_relocations: usize,
    pub unknown_consequences: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScenarioImpactReport {
    pub findings: Vec<ScenarioImpactFinding>,
    pub summary: ScenarioImpactSummary,
    pub target: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SeedImpactInfo {
    pub externally_used: bool,
    pub module: String,
    pub package_public: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PackageWeakCount {
    pub package: String,
    pub weak: usize,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ScenarioImpactFacts {
    pub boundaries: Vec<RecenteringBoundaryUse>,
    pub couplings: Vec<RecenteringSourceCoupling>,
    pub disconnected_pairs: Vec<DisconnectedPackagePair>,
    pub edges: Vec<ConceptBoundaryEdge>,
    pub history_available: bool,
    pub hotspot_modules: Vec<String>,
    pub locality: RecenteringLocalityContext,
    pub modules: Vec<RecenteringBehaviorModule>,
    pub scenario: ScenarioFacts,
    pub seed: SeedImpactInfo,
    pub seed_importers: Vec<PackageImportSites>,
    pub weak_by_package: Vec<PackageWeakCount>,
}
