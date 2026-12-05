use serde::{Deserialize, Serialize};

use crate::concepts::distribution::ConceptDistributionShape;
use crate::concepts::inventory::{ConceptInventoryReport, ConceptSeedKind};
use crate::concepts::locality::{
    BehavioralLocalityCaution, BehavioralLocalityModifier, BehavioralLocalityShape,
    ConceptBehavioralLocalityReport, ConceptBoundaryEdge, ConceptLocalityDistribution,
    ConceptReferenceHalo,
};
use crate::concepts::overlap::{ConceptIdentity, ConceptOverlapReport};
use crate::concepts::ownership::{
    ConceptBehaviorParticipant, ConceptOwnershipReport, ConceptOwnershipTension,
    OwnershipAlignment, OwnershipAnchor,
};
use crate::surface::boundary_interactions::BoundaryInteractionReport;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum RecenteringDimension {
    Ownership,
    Behavior,
    Representation,
    Implementation,
    Evolution,
    Dependency,
    Boundary,
    Locality,
    Intent,
}

crate::wire_enum! {
    #[derive(PartialOrd, Ord)]
    pub enum RecenteringTension {
        SemanticVsBehavior = "semantic-vs-behavior",
        SemanticVsRepresentation = "semantic-vs-representation",
        SemanticVsEvolution = "semantic-vs-evolution",
        BehavioralScatter = "behavioral-scatter",
        ImplementationScatter = "implementation-scatter",
        BoundaryFriction = "boundary-friction",
        DependencyMisalignment = "dependency-misalignment",
        TemporalMisalignment = "temporal-misalignment",
        AnchorConflict = "anchor-conflict",
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum RecenteringEvidenceSource {
    ConceptOwnership,
    ConceptLocality,
    ConceptDistribution,
    ConceptOverlap,
    BoundaryInteraction,
    Gravity,
    ChangeCoupling,
    Hotspots,
    Anchor,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum RecenteringEvidenceValue {
    Int(usize),
    Float(f64),
    String(String),
    Bool(bool),
    Strings(Vec<String>),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecenteringEvidence {
    pub dimension: RecenteringDimension,
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub package: Option<String>,
    pub source: RecenteringEvidenceSource,
    pub value: RecenteringEvidenceValue,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum RecenteringSubjectKind {
    ConceptFamily,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecenteringSubject {
    pub concept: ConceptIdentity,
    pub kind: RecenteringSubjectKind,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CurrentArchitecturalPlacement {
    pub behavior_packages: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evolution_center: Option<String>,
    pub implementation_centers: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub representation_center: Option<String>,
    pub seed_package: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub semantic_center: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage_center: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum RecenteringBehaviorEvidenceKind {
    Implementation,
    Conversion,
    Construction,
    Return,
    ParameterConsumer,
}

impl RecenteringBehaviorEvidenceKind {
    #[must_use]
    pub const fn is_strong(self) -> bool {
        matches!(self, Self::Implementation | Self::Conversion | Self::Return)
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub struct BehaviorEvidenceKindCounts {
    pub construction: usize,
    pub conversion: usize,
    pub implementation: usize,
    pub parameter_consumer: usize,
    #[serde(rename = "return")]
    pub return_count: usize,
}

impl BehaviorEvidenceKindCounts {
    pub fn increment(&mut self, kind: RecenteringBehaviorEvidenceKind) {
        match kind {
            RecenteringBehaviorEvidenceKind::Construction => self.construction += 1,
            RecenteringBehaviorEvidenceKind::Conversion => self.conversion += 1,
            RecenteringBehaviorEvidenceKind::Implementation => self.implementation += 1,
            RecenteringBehaviorEvidenceKind::ParameterConsumer => self.parameter_consumer += 1,
            RecenteringBehaviorEvidenceKind::Return => self.return_count += 1,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecenteringBehaviorPackageRow {
    pub by_kind: BehaviorEvidenceKindCounts,
    pub package: String,
    pub strong: usize,
    pub weak: usize,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecenteringBehaviorProfile {
    pub by_kind: BehaviorEvidenceKindCounts,
    pub by_package: Vec<RecenteringBehaviorPackageRow>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub primary_strong_package: Option<String>,
    pub primary_strong_share: Option<f64>,
    pub source: usize,
    pub strong: usize,
    pub strong_modules: usize,
    pub top_two_strong_module_share: Option<f64>,
    pub weak: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecenteringLocalityContext {
    pub disconnected_modules: usize,
    pub disconnected_package_pairs: usize,
    pub max_module_distance: Option<usize>,
    pub modifiers: Vec<BehavioralLocalityModifier>,
    pub primary_package_share: Option<f64>,
    pub shape: BehavioralLocalityShape,
    pub source_behaviors: usize,
    pub source_modules: usize,
    pub source_packages: usize,
    pub top_two_module_share: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecenteringSourceCoupling {
    pub co_change_commits: usize,
    pub left: String,
    pub left_package: String,
    pub right: String,
    pub right_package: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecenteringHistoricalContext {
    pub cross_package_couplings: Vec<RecenteringSourceCoupling>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evolution_center: Option<String>,
    pub hotspot_modules: usize,
    pub internal_source_couplings: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepresentationBoundaryContext {
    pub converter_packages: Vec<String>,
    pub explicit_bidirectional_conversion: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub overlapping_concept: Option<ConceptIdentity>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub structural_overlap: Option<f64>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecenteringIntentContext {
    pub anchored_observed_packages: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub anchor_reason: Option<String>,
    pub representation_boundaries: Vec<RepresentationBoundaryContext>,
    pub seed_anchored: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum RecenteringCandidateShape {
    MisCentered,
    BehaviorallyScattered,
    RepresentationDrift,
    ImplementationDrift,
    BoundaryStrained,
    IntentProtected,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum RecenteringStatus {
    Candidate,
    Protected,
    InsufficientEvidence,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum RecenteringCautionKind {
    ParameterConsumerDominated,
    SparseStrongBehavior,
    BehaviorallyConcentrated,
    RepresentationBoundary,
    TestHeavyBehavior,
    StructuralConformanceUnobserved,
    TargetScopedHistory,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecenteringCaution {
    pub detail: String,
    pub kind: RecenteringCautionKind,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecenteringCandidate {
    pub behavior: RecenteringBehaviorProfile,
    pub cautions: Vec<RecenteringCaution>,
    pub current_placement: CurrentArchitecturalPlacement,
    pub dimensions: Vec<RecenteringDimension>,
    pub evidence: Vec<RecenteringEvidence>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub history: Option<RecenteringHistoricalContext>,
    pub id: String,
    pub intent: RecenteringIntentContext,
    pub locality: RecenteringLocalityContext,
    pub shapes: Vec<RecenteringCandidateShape>,
    pub status: RecenteringStatus,
    pub strong_tensions: Vec<RecenteringTension>,
    pub subject: RecenteringSubject,
    pub tensions: Vec<RecenteringTension>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub struct RecenteringShapeCounts {
    pub behaviorally_scattered: usize,
    pub boundary_strained: usize,
    pub implementation_drift: usize,
    pub intent_protected: usize,
    pub mis_centered: usize,
    pub representation_drift: usize,
}

impl RecenteringShapeCounts {
    pub fn increment(&mut self, shape: RecenteringCandidateShape) {
        match shape {
            RecenteringCandidateShape::BehaviorallyScattered => self.behaviorally_scattered += 1,
            RecenteringCandidateShape::BoundaryStrained => self.boundary_strained += 1,
            RecenteringCandidateShape::ImplementationDrift => self.implementation_drift += 1,
            RecenteringCandidateShape::IntentProtected => self.intent_protected += 1,
            RecenteringCandidateShape::MisCentered => self.mis_centered += 1,
            RecenteringCandidateShape::RepresentationDrift => self.representation_drift += 1,
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub struct RecenteringTensionCounts {
    pub anchor_conflict: usize,
    pub behavioral_scatter: usize,
    pub boundary_friction: usize,
    pub dependency_misalignment: usize,
    pub implementation_scatter: usize,
    pub semantic_vs_behavior: usize,
    pub semantic_vs_evolution: usize,
    pub semantic_vs_representation: usize,
    pub temporal_misalignment: usize,
}

impl RecenteringTensionCounts {
    pub fn increment(&mut self, tension: RecenteringTension) {
        match tension {
            RecenteringTension::AnchorConflict => self.anchor_conflict += 1,
            RecenteringTension::BehavioralScatter => self.behavioral_scatter += 1,
            RecenteringTension::BoundaryFriction => self.boundary_friction += 1,
            RecenteringTension::DependencyMisalignment => self.dependency_misalignment += 1,
            RecenteringTension::ImplementationScatter => self.implementation_scatter += 1,
            RecenteringTension::SemanticVsBehavior => self.semantic_vs_behavior += 1,
            RecenteringTension::SemanticVsEvolution => self.semantic_vs_evolution += 1,
            RecenteringTension::SemanticVsRepresentation => self.semantic_vs_representation += 1,
            RecenteringTension::TemporalMisalignment => self.temporal_misalignment += 1,
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecenteringCandidateSummary {
    pub by_shape: RecenteringShapeCounts,
    pub by_tension: RecenteringTensionCounts,
    pub candidates: usize,
    pub evaluated: usize,
    pub insufficient_evidence: usize,
    pub protected: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModuleImportSites {
    pub module: String,
    pub import_sites: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecenteringBoundaryUse {
    pub concept_imported_modules: Vec<String>,
    pub concept_imported_sites_by_module: Vec<ModuleImportSites>,
    pub concept_importing_modules: Vec<String>,
    pub concept_import_sites_by_module: Vec<ModuleImportSites>,
    pub destination_modules: usize,
    pub foreign_package: String,
    pub from: String,
    pub import_sites: usize,
    pub source_modules: usize,
    pub to: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecenteringBehaviorModule {
    pub conversion: usize,
    pub implementation: usize,
    pub module: String,
    pub package: String,
    #[serde(rename = "return")]
    pub return_count: usize,
    pub weak: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DisconnectedPackagePair {
    pub left: String,
    pub right: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageShareEntry {
    pub package: String,
    pub share: f64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageImportSites {
    pub package: String,
    pub import_sites: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum RelatedFamilyRelation {
    Conversion,
    NearEquivalent,
    Projection,
    Structural,
    Name,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RelatedFamily {
    pub bidirectional: bool,
    pub concept: ConceptIdentity,
    pub converter_packages: Vec<String>,
    pub relation: RelatedFamilyRelation,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecenteringSeedInfo {
    pub kind: ConceptSeedKind,
    pub module: String,
    pub package_public: bool,
    pub externally_used: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct RecenteringFacts {
    pub alignment: OwnershipAlignment,
    pub behavior: RecenteringBehaviorProfile,
    pub behavior_edges: Vec<ConceptBoundaryEdge>,
    pub behavior_modules: Vec<RecenteringBehaviorModule>,
    pub boundaries: Vec<RecenteringBoundaryUse>,
    pub concept: ConceptIdentity,
    pub consumer_boundaries: Vec<RecenteringBoundaryUse>,
    pub contract_without_implementations: bool,
    pub disconnected_pairs: Vec<DisconnectedPackagePair>,
    pub distribution: ConceptLocalityDistribution,
    pub distribution_shapes: Vec<ConceptDistributionShape>,
    pub halo: ConceptReferenceHalo,
    pub history: Option<RecenteringHistoricalContext>,
    pub hotspot_modules: Vec<String>,
    pub intent: RecenteringIntentContext,
    pub locality: RecenteringLocalityContext,
    pub locality_cautions: Vec<BehavioralLocalityCaution>,
    pub ownership_tensions: Vec<ConceptOwnershipTension>,
    pub placement: CurrentArchitecturalPlacement,
    pub reference_shares: Vec<PackageShareEntry>,
    pub related_families: Vec<RelatedFamily>,
    pub representation_shares: Vec<PackageShareEntry>,
    pub seed: RecenteringSeedInfo,
    pub seed_import_sites: Vec<PackageImportSites>,
    pub seed_incoming_edge_share: Option<f64>,
    pub source_couplings: Vec<RecenteringSourceCoupling>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClassifiedParticipant {
    pub kind: RecenteringBehaviorEvidenceKind,
    pub participant: ConceptBehaviorParticipant,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IncomingModuleConcentration {
    pub module: String,
    pub share: f64,
}

#[derive(Debug, Clone)]
pub struct RecenteringCandidateInput<'a> {
    pub inventory: &'a ConceptInventoryReport,
    pub overlap: &'a ConceptOverlapReport,
    pub ownership: &'a ConceptOwnershipReport,
    pub locality: &'a ConceptBehavioralLocalityReport,
    pub boundary_interactions: &'a BoundaryInteractionReport,
    pub incoming_concentration: &'a [IncomingModuleConcentration],
    pub anchors: &'a [OwnershipAnchor],
}
