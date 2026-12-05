use rustc_hash::FxHashMap;
use serde::{Deserialize, Serialize};

use crate::concepts::distribution::{CouplingContext, FileChangeCouplingPair, StaticPathRelation};
use crate::concepts::inventory::ConceptInventoryReport;
use crate::concepts::overlap::{ConceptIdentity, ConceptOverlapReport};
use crate::concepts::ownership::{
    BehaviorParticipantRole, ConceptOwnershipReport, OwnershipAnchor, OwnershipHotspotInput,
};
use crate::discovery::{FileKind, ModuleRoleKind};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BehavioralLocalityPolicy {
    pub support_min_source_behaviors: usize,
    pub support_sparse_source_behaviors: usize,
    pub behavior_light_max_source_behaviors: usize,
    pub behavior_light_min_reference_modules: usize,
    pub single_package_distributed_min_modules: usize,
    pub cross_package_distributed_min_packages: usize,
    pub cross_package_distributed_min_modules: usize,
    pub cross_package_distributed_min_traversal_distance: usize,
    pub parallel_implementations_min_packages: usize,
    pub report_top_concepts: usize,
    pub report_top_modules: usize,
    pub report_top_external_companions: usize,
}

impl Default for BehavioralLocalityPolicy {
    fn default() -> Self {
        Self {
            support_min_source_behaviors: 1,
            support_sparse_source_behaviors: 3,
            behavior_light_max_source_behaviors: 2,
            behavior_light_min_reference_modules: 5,
            single_package_distributed_min_modules: 3,
            cross_package_distributed_min_packages: 3,
            cross_package_distributed_min_modules: 6,
            cross_package_distributed_min_traversal_distance: 2,
            parallel_implementations_min_packages: 2,
            report_top_concepts: 10,
            report_top_modules: 10,
            report_top_external_companions: 5,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum BehaviorRole {
    Contract,
    Implementation,
    Conversion,
}

impl From<BehaviorParticipantRole> for BehaviorRole {
    fn from(role: BehaviorParticipantRole) -> Self {
        match role {
            BehaviorParticipantRole::Contract => Self::Contract,
            BehaviorParticipantRole::Implementation => Self::Implementation,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptBehaviorPackage {
    pub behaviors: usize,
    pub contract_behaviors: usize,
    pub conversion_behaviors: usize,
    pub implementation_behaviors: usize,
    pub modules: usize,
    pub package: String,
    pub source_behaviors: usize,
    pub source_modules: usize,
    pub story_behaviors: usize,
    pub test_behaviors: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptBehaviorModule {
    pub behaviors: usize,
    pub contract_behaviors: usize,
    pub conversion_behaviors: usize,
    pub implementation_behaviors: usize,
    pub kind: FileKind,
    pub module: String,
    pub package: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<ModuleRoleKind>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptBehaviorMap {
    pub by_module: Vec<ConceptBehaviorModule>,
    pub by_package: Vec<ConceptBehaviorPackage>,
    pub other: usize,
    pub source: usize,
    pub story: usize,
    pub test: usize,
    pub total: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptBoundaryEdge {
    pub from: String,
    pub to: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptBehaviorSpan {
    pub boundary_edges: Vec<ConceptBoundaryEdge>,
    pub module_count: usize,
    pub package_boundary_count: usize,
    pub package_count: usize,
    pub source_module_count: usize,
    pub source_package_count: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptDistance {
    pub from: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub inward: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outward: Option<usize>,
    pub to: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub via_aggregator: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptTraversalOrigin {
    pub package: String,
    pub module: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptTraversalContext {
    pub center_distances: Vec<ConceptDistance>,
    pub disconnected_modules: usize,
    pub disconnected_package_pairs: usize,
    pub max_module_distance: Option<usize>,
    pub max_package_distance: Option<usize>,
    pub module_distances: Vec<ConceptDistance>,
    pub origin: ConceptTraversalOrigin,
    pub package_distances: Vec<ConceptDistance>,
    pub participating_modules: Vec<String>,
    pub participating_packages: Vec<String>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptChangeSurface {
    pub converter_modules: usize,
    pub hotspot_modules: usize,
    pub implementation_modules: usize,
    pub packages: usize,
    pub source_modules: usize,
    pub strongly_coupled_behavior_modules: usize,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptReferenceHalo {
    pub modules: usize,
    pub packages: usize,
    pub references: usize,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptBehaviorConcentration {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub primary_module: Option<String>,
    pub primary_module_share: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub primary_package: Option<String>,
    pub primary_package_share: Option<f64>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptDistributionSlot {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub package: Option<String>,
    pub share: Option<f64>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptLocalityDistribution {
    pub representation: ConceptDistributionSlot,
    pub usage: ConceptDistributionSlot,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptBehaviorCoupling {
    pub aggregator_mediated: bool,
    pub co_change_commits: usize,
    pub context: CouplingContext,
    pub jaccard: f64,
    pub left: String,
    pub left_conditional: f64,
    pub right: String,
    pub right_conditional: f64,
    pub static_path: StaticPathRelation,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptExternalCompanion {
    pub co_change_commits: usize,
    pub context: CouplingContext,
    pub external: String,
    pub external_package: String,
    pub module: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptBehaviorHotspot {
    pub module: String,
    pub commits: usize,
    pub commit_percentile: f64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptBehaviorTemporalContext {
    pub external_companions: Vec<ConceptExternalCompanion>,
    pub hotspots: Vec<ConceptBehaviorHotspot>,
    pub internal_couplings: Vec<ConceptBehaviorCoupling>,
}

crate::wire_enum! {
    pub enum BehavioralLocalityShape {
        Local = "local",
        SinglePackageDistributed = "single-package-distributed",
        CrossPackageLocalized = "cross-package-localized",
        CrossPackageDistributed = "cross-package-distributed",
        BehaviorLight = "behavior-light",
        InsufficientEvidence = "insufficient-evidence",
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum BehavioralLocalityModifier {
    ParallelImplementations,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum BehavioralLocalityCautionKind {
    StructuralConformanceUnobserved,
    TestHeavyBehavior,
    SparseSourceBehavior,
    DisconnectedStaticPath,
    TargetScopedHistory,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BehavioralLocalityCaution {
    pub detail: String,
    pub kind: BehavioralLocalityCautionKind,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BehavioralLocalityShapeResult {
    pub primary: BehavioralLocalityShape,
    pub modifiers: Vec<BehavioralLocalityModifier>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptBehavioralLocality {
    pub anchored: bool,
    pub behavior: ConceptBehaviorMap,
    pub cautions: Vec<BehavioralLocalityCaution>,
    pub change_surface: ConceptChangeSurface,
    pub concentration: ConceptBehaviorConcentration,
    pub concept: ConceptIdentity,
    pub distribution: ConceptLocalityDistribution,
    pub halo: ConceptReferenceHalo,
    pub shape: BehavioralLocalityShapeResult,
    pub span: ConceptBehaviorSpan,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub temporal: Option<ConceptBehaviorTemporalContext>,
    pub traversal: ConceptTraversalContext,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptBehavioralLocalitySummary {
    pub analyzed: usize,
    pub behavior_light: usize,
    pub cross_package_distributed: usize,
    pub cross_package_localized: usize,
    pub insufficient_evidence: usize,
    pub local: usize,
    pub parallel_implementations: usize,
    pub single_package_distributed: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptBehavioralLocalityReport {
    pub concepts: Vec<ConceptBehavioralLocality>,
    pub summary: ConceptBehavioralLocalitySummary,
    pub target: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct LocalityFacts {
    pub anchored: bool,
    pub behavior: ConceptBehaviorMap,
    pub change_surface: ConceptChangeSurface,
    pub concentration: ConceptBehaviorConcentration,
    pub concept: ConceptIdentity,
    pub distribution: ConceptLocalityDistribution,
    pub halo: ConceptReferenceHalo,
    pub span: ConceptBehaviorSpan,
    pub temporal: Option<ConceptBehaviorTemporalContext>,
    pub traversal: ConceptTraversalContext,
    pub contract_without_implementations: bool,
    pub foreign_source_behavior: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ModuleEdgeInput {
    pub from_file: String,
    pub to_file: String,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct TemporalLocalityInput {
    pub hotspots_available: bool,
    pub hotspots: Vec<OwnershipHotspotInput>,
    pub change_coupling_available: bool,
    pub file_pairs: Vec<FileChangeCouplingPair>,
}

#[derive(Debug, Clone)]
pub struct ConceptBehavioralLocalityInput<'a> {
    pub target: &'a str,
    pub inventory: &'a ConceptInventoryReport,
    pub overlap: &'a ConceptOverlapReport,
    pub ownership: &'a ConceptOwnershipReport,
    pub package_by_file: &'a FxHashMap<String, String>,
    pub module_edges: &'a [ModuleEdgeInput],
    pub module_roles: &'a FxHashMap<String, ModuleRoleKind>,
    pub anchor: Option<&'a OwnershipAnchor>,
    pub temporal: Option<&'a TemporalLocalityInput>,
}
