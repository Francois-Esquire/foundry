use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::concepts::distribution::ConceptDistributionShape;
use crate::concepts::inventory::{ConceptRelationshipCounts, ConceptSeedKind};
use crate::concepts::locality::{BehavioralLocalityModifier, BehavioralLocalityShape};
use crate::concepts::overlap::{
    ConceptAssignability, ConceptConversion, ConceptIdentity, ConceptNameAffinity,
    ConceptOverlapDimension, ConceptOverlapShape, ConceptPropertyOverlap,
};
use crate::concepts::ownership::{
    ConceptOwnershipCenter, ConceptOwnershipTensionKind, OwnershipAlignment,
};
use crate::concepts::recentering::{
    ArchitecturalReviewDisposition, ArchitecturalReviewUncertaintyKind, DeclaredHome,
    DominatedScenario, MiscenteringSignal, RecenteringScenarioKind, RecenteringStatus,
    ReviewedScenarioStatus, ScenarioCertaintyCounts, ScenarioConstraint,
    ScenarioEvidenceConfidence, ScenarioImpactStatus, ScenarioImpactUncertaintyKind,
    ScenarioStatus, ScenarioStructuralChangeKind,
};
use crate::discovery::{FileKind, ModuleRole};
use crate::evolution::coupling::{
    CouplingContext, CouplingScope, StaticPathRelation, StaticRelation,
};
use crate::evolution::hotspots::HotspotSignal;
use crate::evolution::pressure::{
    ArchitecturalTensionKind, EvolutionaryPressureKind, HistoricalSupportStatus,
};
use crate::surface::boundary_interactions::UsageNamespace;
use crate::surface::dependencies::PackageShapeSignal;
use crate::surface::gravity::GravityMetrics;
use crate::surface::pressure::{BoundaryPressureShape, StructuralPressureKind};
use crate::surface::profile::ArchitecturalProfileSignal;
use crate::workspace::intelligence::WorkspaceIntelligence;

pub const WORKSPACE_SCHEMA_VERSION: u32 = 7;

pub const SUPPORTED_PACKAGE_SCHEMAS: &[u32] = &[32, 33, 34, 35];

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceIngestOptions {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub population: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub root: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub supported_schemas: Option<Vec<u32>>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceProvenance {
    pub observed_by: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceHistoryWindow {
    pub window_days: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub since: Option<String>,
    pub analyzed_at: String,
    pub commits_analyzed: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceSourceProvenance {
    pub source: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceReportSource {
    pub anchored: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub history: Option<WorkspaceHistoryWindow>,
    pub package: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub policy_version: Option<u32>,
    pub provenance: WorkspaceSourceProvenance,
    pub report_id: String,
    pub schema_version: u32,
    pub target: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceIdentity {
    pub package_count: usize,
    pub report_count: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub root: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspacePackageSurface {
    pub consumer_packages: usize,
    pub dependency_packages: usize,
    pub export_utilization: f64,
    pub externally_used_symbols: usize,
    pub package_public_symbols: usize,
    pub shape_signals: Vec<PackageShapeSignal>,
    pub total_symbols: usize,
    pub unused_external_exports: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspacePackageGravity {
    pub cycle_member: bool,
    pub dependency_reach: f64,
    pub dependent_reach: f64,
    pub downstream_depth: usize,
    pub fan_in: usize,
    pub fan_out: usize,
    pub transitive_dependencies: usize,
    pub transitive_dependents: usize,
    pub upstream_depth: usize,
}

impl From<&GravityMetrics> for WorkspacePackageGravity {
    fn from(g: &GravityMetrics) -> Self {
        Self {
            cycle_member: g.cycle_member,
            dependency_reach: g.dependency_reach,
            dependent_reach: g.dependent_reach,
            downstream_depth: g.downstream_depth,
            fan_in: g.fan_in,
            fan_out: g.fan_out,
            transitive_dependencies: g.transitive_dependencies,
            transitive_dependents: g.transitive_dependents,
            upstream_depth: g.upstream_depth,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspacePackage {
    pub analyzed: bool,
    pub anchored: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub anchor_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gravity: Option<WorkspacePackageGravity>,
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    pub provenance: WorkspaceProvenance,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub surface: Option<WorkspacePackageSurface>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspacePackageIndex {
    pub packages: Vec<WorkspacePackage>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceGraphNode {
    pub analyzed: bool,
    pub anchored: bool,
    pub package: String,
    pub provenance: WorkspaceProvenance,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceModuleGravity {
    pub fan_in: usize,
    pub fan_out: usize,
    pub transitive_dependents: usize,
    pub transitive_dependencies: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceModuleNode {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_kind: Option<FileKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gravity: Option<WorkspaceModuleGravity>,
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub package: Option<String>,
    pub provenance: WorkspaceProvenance,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<ModuleRole>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceDependencyEdge {
    pub from: String,
    pub id: String,
    pub module_edges: usize,
    pub provenance: WorkspaceProvenance,
    pub to: String,
    pub verified: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceModuleEdge {
    pub from: String,
    pub from_package: String,
    pub id: String,
    pub provenance: WorkspaceProvenance,
    pub to: String,
    pub to_package: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub type_only: Option<bool>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceGraph {
    pub dependency_edges: Vec<WorkspaceDependencyEdge>,
    pub module_edges: Vec<WorkspaceModuleEdge>,
    pub modules: Vec<WorkspaceModuleNode>,
    pub packages: Vec<WorkspaceGraphNode>,
}

crate::wire_enum! {
    pub enum WorkspaceConceptAnalysis {
        SeedReport = "seed-report",
        ForeignOnly = "foreign-only",
    }
}

crate::wire_enum! {
    ord
    pub enum WorkspaceConceptObservationRole {
        Seed = "seed",
        OverlapPartner = "overlap-partner",
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceConceptObservation {
    pub role: WorkspaceConceptObservationRole,
    pub source: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceConceptDistribution {
    pub module_count: usize,
    pub packages: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub primary_package: Option<String>,
    pub primary_share: Option<f64>,
    pub references: usize,
    pub shapes: Vec<ConceptDistributionShape>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceConceptParticipation {
    pub conversions: usize,
    pub implementations: usize,
    pub package: String,
    pub references: usize,
    pub representations: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceConceptOwnership {
    pub alignment: OwnershipAlignment,
    pub center: ConceptOwnershipCenter,
    pub participation: Vec<WorkspaceConceptParticipation>,
    pub tensions: Vec<ConceptOwnershipTensionKind>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceConceptBehaviorPackage {
    pub contract_behaviors: usize,
    pub conversion_behaviors: usize,
    pub implementation_behaviors: usize,
    pub package: String,
    pub source_behaviors: usize,
    pub story_behaviors: usize,
    pub test_behaviors: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceConceptLocality {
    pub anchored: bool,
    pub behavior: Vec<WorkspaceConceptBehaviorPackage>,
    pub modifiers: Vec<BehavioralLocalityModifier>,
    pub module_count: usize,
    pub package_boundary_count: usize,
    pub package_count: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub primary_package: Option<String>,
    pub primary_package_share: Option<f64>,
    pub shape: BehavioralLocalityShape,
    pub source_module_count: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceConceptEvolution {
    pub couplings: Vec<String>,
    pub hotspot_modules: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceConceptRecentering {
    pub status: RecenteringStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finding_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceConceptPackageRepresentations {
    pub package: String,
    pub representations: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceConceptRepresentations {
    pub total: usize,
    pub by_package: Vec<WorkspaceConceptPackageRepresentations>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceConcept {
    pub analysis: WorkspaceConceptAnalysis,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub distribution: Option<WorkspaceConceptDistribution>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evolution: Option<WorkspaceConceptEvolution>,
    pub file: String,
    pub id: String,
    pub kind: ConceptSeedKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub locality: Option<WorkspaceConceptLocality>,
    pub name: String,
    pub observations: Vec<WorkspaceConceptObservation>,
    pub overlaps: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ownership: Option<WorkspaceConceptOwnership>,
    pub package: String,
    pub provenance: WorkspaceProvenance,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recentering: Option<WorkspaceConceptRecentering>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relationships: Option<ConceptRelationshipCounts>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub representations: Option<WorkspaceConceptRepresentations>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceConceptOverlap {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub assignability: Option<ConceptAssignability>,
    pub bidirectional_conversion: bool,
    pub conversions: Vec<ConceptConversion>,
    pub cross_package: bool,
    pub dimensions: Vec<ConceptOverlapDimension>,
    pub id: String,
    pub left: ConceptIdentity,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<ConceptNameAffinity>,
    pub provenance: WorkspaceProvenance,
    pub right: ConceptIdentity,
    pub shapes: Vec<ConceptOverlapShape>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub structure: Option<ConceptPropertyOverlap>,
    pub verified: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceConceptIndex {
    pub by_package: BTreeMap<String, Vec<String>>,
    pub concepts: Vec<WorkspaceConcept>,
    pub overlaps: Vec<WorkspaceConceptOverlap>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceBoundaryBreadth {
    pub source_modules: usize,
    pub destination_modules: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceBoundaryUsage {
    pub namespace: UsageNamespace,
    pub type_only_symbols: usize,
    pub value_only_symbols: usize,
    pub both_symbols: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceBoundaryPerspective {
    pub breadth: WorkspaceBoundaryBreadth,
    pub distinct_symbols: usize,
    pub import_sites: usize,
    pub module_edges: usize,
    pub observed_by: String,
    pub usage: WorkspaceBoundaryUsage,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceBoundaryPerspectives {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<WorkspaceBoundaryPerspective>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub destination: Option<WorkspaceBoundaryPerspective>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceBoundarySymbols {
    pub distinct: usize,
    pub package_public: Option<usize>,
    pub references: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceBoundary {
    pub breadth: WorkspaceBoundaryBreadth,
    pub from: String,
    pub id: String,
    pub import_sites: usize,
    pub module_edges: usize,
    pub perspectives: WorkspaceBoundaryPerspectives,
    pub provenance: WorkspaceProvenance,
    pub surface_coverage: Option<f64>,
    pub symbols: WorkspaceBoundarySymbols,
    pub to: String,
    pub usage: WorkspaceBoundaryUsage,
    pub verified: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceBoundaryIndex {
    pub boundaries: Vec<WorkspaceBoundary>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceChurnObservation {
    pub additions: u64,
    pub commits: u64,
    pub deletions: u64,
    pub lines_changed: u64,
    pub source: String,
    pub window: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceFileChurn {
    pub additions: u64,
    pub authors: usize,
    pub commits: u64,
    pub deletions: u64,
    pub file: String,
    pub kind: FileKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_changed_at: Option<String>,
    pub lines_changed: u64,
    pub observations: Vec<WorkspaceChurnObservation>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub package: Option<String>,
    pub provenance: WorkspaceProvenance,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceHotspot {
    pub commit_percentile: f64,
    pub commits: u64,
    pub complexity_percentile: f64,
    pub file: String,
    pub kind: FileKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub package: Option<String>,
    pub provenance: WorkspaceProvenance,
    pub signals: Vec<HotspotSignal>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceCouplingPair {
    pub co_change_commits: usize,
    pub context: CouplingContext,
    pub id: String,
    pub jaccard: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_co_changed_at: Option<String>,
    pub left: String,
    pub left_commits: usize,
    pub left_conditional: f64,
    pub left_package: String,
    pub provenance: WorkspaceProvenance,
    pub right: String,
    pub right_commits: usize,
    pub right_conditional: f64,
    pub right_package: String,
    pub scope: CouplingScope,
    pub static_path: StaticPathRelation,
    pub static_relation: StaticRelation,
    pub verified: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspacePackageCoupling {
    pub co_change_commits: usize,
    pub id: String,
    pub jaccard: f64,
    pub left: String,
    pub left_commits: usize,
    pub left_conditional: f64,
    pub provenance: WorkspaceProvenance,
    pub right: String,
    pub right_commits: usize,
    pub right_conditional: f64,
    pub static_path: StaticPathRelation,
    pub static_relation: StaticRelation,
    pub verified: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspacePackageRadius {
    pub boundaries_p50: f64,
    pub boundary_crossing_rate: f64,
    pub commits: usize,
    pub cross_package_rate: f64,
    pub files_p50: f64,
    pub package: String,
    pub packages_p50: f64,
    pub provenance: WorkspaceProvenance,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceEvolutionIndex {
    pub churn: Vec<WorkspaceFileChurn>,
    pub couplings: Vec<WorkspaceCouplingPair>,
    pub hotspots: Vec<WorkspaceHotspot>,
    pub package_couplings: Vec<WorkspacePackageCoupling>,
    pub radius: Vec<WorkspacePackageRadius>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceBoundaryPressure {
    pub from: String,
    pub to: String,
    pub shape: BoundaryPressureShape,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceEvolutionaryPressure {
    pub historical_support: HistoricalSupportStatus,
    pub reinforced: Vec<EvolutionaryPressureKind>,
    pub tensions: Vec<ArchitecturalTensionKind>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspacePackageArchitecture {
    pub anchored: bool,
    pub boundary_pressure: Vec<WorkspaceBoundaryPressure>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evolutionary_pressure: Option<WorkspaceEvolutionaryPressure>,
    pub package: String,
    pub profile_signals: Vec<ArchitecturalProfileSignal>,
    pub provenance: WorkspaceProvenance,
    pub structural_pressure: Vec<StructuralPressureKind>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceObservedCenter {
    pub target: String,
    pub gravity: f64,
    pub anchored: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceRecenteringFinding {
    pub anchored: bool,
    pub concept: ConceptIdentity,
    pub declared_home: DeclaredHome,
    pub evidence_confidence: f64,
    pub id: String,
    pub mismatch: f64,
    pub observed_centers: Vec<WorkspaceObservedCenter>,
    pub provenance: WorkspaceProvenance,
    pub signal: MiscenteringSignal,
}

crate::wire_enum! {
    ord
    pub enum ScenarioConstraintKind {
        Anchor = "anchor",
        RepresentationBoundary = "representation-boundary",
        StructuralConformanceUnknown = "structural-conformance-unknown",
        PublicContract = "public-contract",
    }
}

impl ScenarioConstraintKind {
    #[must_use]
    pub const fn from_constraint(constraint: &ScenarioConstraint) -> Self {
        match constraint {
            ScenarioConstraint::Anchor { .. } => Self::Anchor,
            ScenarioConstraint::RepresentationBoundary { .. } => Self::RepresentationBoundary,
            ScenarioConstraint::StructuralConformanceUnknown { .. } => {
                Self::StructuralConformanceUnknown
            }
            ScenarioConstraint::PublicContract { .. } => Self::PublicContract,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceRecenteringScenario {
    pub concept_id: String,
    pub confidence: ScenarioEvidenceConfidence,
    pub constraints: Vec<ScenarioConstraintKind>,
    pub finding_id: String,
    pub id: String,
    pub kind: RecenteringScenarioKind,
    pub proposed_center: String,
    pub provenance: WorkspaceProvenance,
    pub resolved: bool,
    pub status: ScenarioStatus,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceScenarioImpact {
    pub certainty: ScenarioCertaintyCounts,
    pub changes: Vec<ScenarioStructuralChangeKind>,
    pub finding_id: String,
    pub provenance: WorkspaceProvenance,
    pub resolved: bool,
    pub scenario_id: String,
    pub status: ScenarioImpactStatus,
    pub summary: Vec<String>,
    pub uncertainties: Vec<ScenarioImpactUncertaintyKind>,
    pub unmeasured_edges: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceReviewedScenario {
    pub scenario_id: String,
    pub status: ReviewedScenarioStatus,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceReviewUnresolved {
    pub kind: ArchitecturalReviewUncertaintyKind,
    pub scenario_ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceArchitecturalReview {
    pub baseline_scenario_id: String,
    pub concept_id: String,
    pub disposition: ArchitecturalReviewDisposition,
    pub dominated: Vec<DominatedScenario>,
    pub finding_id: String,
    pub invalid: Vec<String>,
    pub provenance: WorkspaceProvenance,
    pub resolved: bool,
    pub scenarios: Vec<WorkspaceReviewedScenario>,
    pub unresolved: Vec<WorkspaceReviewUnresolved>,
    pub viable: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceRecenteringIndex {
    pub findings: Vec<WorkspaceRecenteringFinding>,
    pub impacts: Vec<WorkspaceScenarioImpact>,
    pub reviews: Vec<WorkspaceArchitecturalReview>,
    pub scenarios: Vec<WorkspaceRecenteringScenario>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceArchitectureIndex {
    pub packages: Vec<WorkspacePackageArchitecture>,
    pub recentering: WorkspaceRecenteringIndex,
}

crate::wire_enum! {
    pub enum WorkspaceConflictResolution {
        Identical = "identical",
        TargetScoped = "target-scoped",
        PreferredAuthority = "preferred-authority",
        Unresolved = "unresolved",
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceConflictObservation {
    pub source_package: String,
    pub value: serde_json::Value,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceConflict {
    pub entity: String,
    pub entity_id: String,
    pub field: String,
    pub observations: Vec<WorkspaceConflictObservation>,
    pub resolution: WorkspaceConflictResolution,
}

crate::wire_enum! {
    ord
    pub enum WorkspaceDiagnosticKind {
        InvalidShape = "invalid-shape",
        UnsupportedSchema = "unsupported-schema",
        MissingTarget = "missing-target",
        DuplicateSource = "duplicate-source",
        AmbiguousTarget = "ambiguous-target",
        UnknownPolicy = "unknown-policy",
        MixedPolicy = "mixed-policy",
        PopulationMismatch = "population-mismatch",
        BrokenReference = "broken-reference",
        PartialCoverage = "partial-coverage",
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceDiagnostic {
    pub detail: String,
    pub kind: WorkspaceDiagnosticKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceCoverage {
    pub complete: bool,
    pub missing_packages: Vec<String>,
    pub packages_analyzed: usize,
    pub packages_known: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub population: Option<usize>,
}

crate::wire_enum! {
    #[derive(PartialOrd, Ord)]
    pub enum WorkspaceEntityKind {
        Package = "package",
        Module = "module",
        ModuleEdge = "moduleEdge",
        DependencyEdge = "dependencyEdge",
        Boundary = "boundary",
        Concept = "concept",
        Overlap = "overlap",
        Churn = "churn",
        Hotspot = "hotspot",
        Coupling = "coupling",
        PackageCoupling = "packageCoupling",
        Finding = "finding",
        Scenario = "scenario",
        Impact = "impact",
        Review = "review",
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceObservationDensity {
    pub one: usize,
    pub three_plus: usize,
    pub two: usize,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceIngestionDiagnostics {
    pub canonical: BTreeMap<WorkspaceEntityKind, usize>,
    pub canonical_boundaries: usize,
    pub canonical_concepts: usize,
    pub canonical_modules: usize,
    pub canonical_packages: usize,
    pub conflicts: Vec<WorkspaceConflict>,
    pub coverage: WorkspaceCoverage,
    pub density: BTreeMap<WorkspaceEntityKind, WorkspaceObservationDensity>,
    pub diagnostics: Vec<WorkspaceDiagnostic>,
    pub duplicates: usize,
    pub naive: BTreeMap<WorkspaceEntityKind, usize>,
    pub reports_accepted: usize,
    pub reports_received: usize,
    pub reports_rejected: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceReport {
    pub architecture: WorkspaceArchitectureIndex,
    pub boundaries: WorkspaceBoundaryIndex,
    pub concepts: WorkspaceConceptIndex,
    pub evolution: WorkspaceEvolutionIndex,
    pub graph: WorkspaceGraph,
    pub ingestion: WorkspaceIngestionDiagnostics,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub intelligence: Option<WorkspaceIntelligence>,
    pub packages: WorkspacePackageIndex,
    pub sources: Vec<WorkspaceReportSource>,
    pub workspace: WorkspaceIdentity,
    pub workspace_schema_version: u32,
}
