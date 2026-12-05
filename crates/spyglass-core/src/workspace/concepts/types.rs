use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::concepts::inventory::ConceptSeedKind;
use crate::concepts::locality::BehavioralLocalityShape;
use crate::concepts::overlap::ConceptOverlapShape;
use crate::concepts::ownership::OwnershipAlignment;
use crate::concepts::recentering::{ArchitecturalReviewDisposition, RecenteringStatus};
use crate::evolution::coupling::{CouplingContext, CouplingScope, StaticPathRelation};
use crate::workspace::graph::{WorkspaceGraphCertainty, WorkspaceNodeTransitive};

pub const DATASET_SCHEMA_VERSION: u32 = 5;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceConceptsPolicy {
    pub cross_layer_min_layer_span: usize,
}

impl Default for WorkspaceConceptsPolicy {
    fn default() -> Self {
        Self {
            cross_layer_min_layer_span: 2,
        }
    }
}

crate::wire_enum! {
    pub enum WorkspaceConceptCoverage {
        Authoritative = "authoritative",
        Partial = "partial",
        ForeignOnly = "foreign-only",
    }
}

crate::wire_enum! {
    #[derive(PartialOrd, Ord)]
    pub enum WorkspaceConceptPackageRole {
        Declares = "declares",
        Implements = "implements",
        Represents = "represents",
        Uses = "uses",
        Behaves = "behaves",
        Converts = "converts",
    }
}

impl WorkspaceConceptPackageRole {
    #[must_use]
    pub const fn edge_role(self) -> Option<ConceptEdgeRole> {
        match self {
            Self::Declares => None,
            Self::Uses => Some(ConceptEdgeRole::SemanticUse),
            Self::Behaves => Some(ConceptEdgeRole::Behavior),
            Self::Implements => Some(ConceptEdgeRole::Implementation),
            Self::Represents => Some(ConceptEdgeRole::Representation),
            Self::Converts => Some(ConceptEdgeRole::Conversion),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceConceptRoleEntry {
    pub package: String,
    pub roles: Vec<WorkspaceConceptPackageRole>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceConceptPresence {
    pub behavior_packages: Vec<String>,
    pub contract_behavior_packages: Vec<String>,
    pub converter_packages: Vec<String>,
    pub declared_package: String,
    pub implementation_packages: Vec<String>,
    pub packages: Vec<String>,
    pub reference_packages: Vec<String>,
    pub representation_packages: Vec<String>,
    pub roles: Vec<WorkspaceConceptRoleEntry>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceConceptExtent {
    pub behavior_packages: usize,
    pub converter_packages: usize,
    pub implementation_packages: usize,
    pub implementations: Option<usize>,
    pub module_count: Option<usize>,
    pub package_count: usize,
    pub reference_packages: usize,
    pub references: Option<usize>,
    pub representation_packages: usize,
    pub representations: Option<usize>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceConceptCenterGraphContext {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub semantic_layer: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub representation_layer: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage_layer: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub behavior_layer: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub semantic_reach: Option<WorkspaceNodeTransitive>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub representation_reach: Option<WorkspaceNodeTransitive>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceConceptCenters {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub behavior: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evolution: Option<String>,
    pub graph_context: WorkspaceConceptCenterGraphContext,
    pub implementations: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub representation: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub semantic: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<String>,
}

crate::wire_enum! {
    pub enum WorkspaceConceptPathRelation {
        Direct = "direct",
        Indirect = "indirect",
        ReverseDirected = "reverse-directed",
        Disconnected = "disconnected",
        Unmeasured = "unmeasured",
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceConceptPath {
    pub distance: Option<usize>,
    pub package: String,
    pub relation: WorkspaceConceptPathRelation,
    pub usage_only: bool,
}

crate::wire_enum! {
    #[derive(PartialOrd, Ord)]
    pub enum ConceptEdgeRole {
        SemanticUse = "semantic-use",
        Behavior = "behavior",
        Implementation = "implementation",
        Representation = "representation",
        Conversion = "conversion",
    }
}

crate::wire_enum! {
    pub enum WorkspaceConceptEvidenceKind {
        PackageRole = "package-role",
        DependencyEdge = "dependency-edge",
        Boundary = "boundary",
        ShortestPath = "shortest-path",
        Component = "component",
        Conversion = "conversion",
        Coupling = "coupling",
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceConceptEvidence {
    pub entities: Vec<String>,
    pub kind: WorkspaceConceptEvidenceKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceConceptEdgeStructure {
    pub severed_pairs: usize,
    pub alternative_routes: usize,
    pub weak_bridge: bool,
    pub seam: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceConceptEdgeVolume {
    pub module_edges: usize,
    pub import_sites: Option<usize>,
    pub references: Option<usize>,
    pub distinct_symbols: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceConceptEdge {
    pub evidence: Vec<WorkspaceConceptEvidence>,
    pub from: String,
    pub from_declared: bool,
    pub id: String,
    pub roles: Vec<ConceptEdgeRole>,
    pub structure: WorkspaceConceptEdgeStructure,
    pub to: String,
    pub to_declared: bool,
    pub volume: WorkspaceConceptEdgeVolume,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceConceptPackageLayer {
    pub package: String,
    pub layer: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceConceptTopology {
    pub components: Vec<String>,
    pub disconnected_packages: Vec<String>,
    pub edges: Vec<WorkspaceConceptEdge>,
    pub longest_chains: Vec<Vec<String>>,
    pub package_layers: Vec<WorkspaceConceptPackageLayer>,
    pub participating_packages: Vec<String>,
    pub paths: Vec<WorkspaceConceptPath>,
    pub unknown_packages: Vec<String>,
    pub usage_only_edges: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceConceptSpan {
    pub behavior_boundary_count: usize,
    pub behavior_layer_span: Option<usize>,
    pub boundary_count: usize,
    pub disconnected_regions: usize,
    pub implementation_boundary_count: usize,
    pub implementation_layer_span: Option<usize>,
    pub layer_span: Option<usize>,
    pub layers: usize,
    pub max_layer: Option<usize>,
    pub min_layer: Option<usize>,
    pub packages: usize,
    pub representation_layer_span: Option<usize>,
    pub responsibility_layer_span: Option<usize>,
    pub usage_layer_span: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceConceptFlow {
    pub semantic_to_behavior: Vec<WorkspaceConceptPath>,
    pub semantic_to_conversions: Vec<WorkspaceConceptPath>,
    pub semantic_to_implementations: Vec<WorkspaceConceptPath>,
    pub semantic_to_representations: Vec<WorkspaceConceptPath>,
    pub semantic_to_usage: Vec<WorkspaceConceptPath>,
}

crate::wire_enum! {
    pub enum WorkspaceConceptPropagation {
        Upstream = "upstream",
        Downstream = "downstream",
        Bidirectional = "bidirectional",
        SameLayer = "same-layer",
        Disconnected = "disconnected",
        Unmeasured = "unmeasured",
    }
}

crate::wire_enum! {
    pub enum WorkspaceConceptShape {
        Local = "local",
        DownstreamImplemented = "downstream-implemented",
        UpstreamConsumed = "upstream-consumed",
        CrossLayer = "cross-layer",
        ParallelImplementation = "parallel-implementation",
        RepresentationSplit = "representation-split",
        MultiRegion = "multi-region",
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceConceptBoundaryContext {
    pub behavior_boundaries: usize,
    pub count: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub highest_severance: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub highest_volume: Option<String>,
    pub implementation_boundaries: usize,
    pub seams: Vec<String>,
}

crate::wire_enum! {
    pub enum WorkspaceConceptConversionDirection {
        Outgoing = "outgoing",
        Incoming = "incoming",
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceConceptConversion {
    pub direction: WorkspaceConceptConversionDirection,
    pub file: String,
    pub function: String,
    pub package: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceConceptRelationship {
    pub bidirectional_conversion: bool,
    pub conversions: Vec<WorkspaceConceptConversion>,
    pub cross_package: bool,
    pub other: String,
    pub other_package: String,
    pub pair: String,
    pub shapes: Vec<ConceptOverlapShape>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceConceptRelationshipContext {
    pub conversions: Vec<WorkspaceConceptRelationship>,
    pub overlaps: Vec<WorkspaceConceptRelationship>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceConceptDependencyPath {
    pub forward: Option<usize>,
    pub reverse: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceConceptCoupling {
    pub co_change_commits: usize,
    pub context: CouplingContext,
    pub dependency_path: WorkspaceConceptDependencyPath,
    pub id: String,
    pub jaccard: f64,
    pub left: String,
    pub left_package: String,
    pub right: String,
    pub right_package: String,
    pub scope: CouplingScope,
    pub static_path: StaticPathRelation,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceConceptEvolutionContext {
    pub contextual_couplings: Vec<WorkspaceConceptCoupling>,
    pub cross_package_couplings: usize,
    pub historically_active_packages: Vec<String>,
    pub hotspot_packages: Vec<String>,
    pub strong_member_couplings: Vec<WorkspaceConceptCoupling>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceConceptArchitectureContext {
    pub anchored: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub locality_shape: Option<BehavioralLocalityShape>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ownership_alignment: Option<OwnershipAlignment>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recentering_finding: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recentering_status: Option<RecenteringStatus>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review_disposition: Option<ArchitecturalReviewDisposition>,
}

crate::wire_enum! {
    pub enum WorkspaceConceptCautionKind {
        ForeignOnly = "foreign-only",
        PartialAnalysis = "partial-analysis",
        PartialGraphCoverage = "partial-graph-coverage",
        PackageNotInGraph = "package-not-in-graph",
        UsageOnlyFlow = "usage-only-flow",
        NoImplementationEvidence = "no-implementation-evidence",
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceConceptCaution {
    pub detail: String,
    pub entities: Vec<String>,
    pub kind: WorkspaceConceptCautionKind,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceConceptRef {
    pub id: String,
    pub name: String,
    pub kind: ConceptSeedKind,
    pub package: String,
    pub file: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceConceptPlacement {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub architecture: Option<WorkspaceConceptArchitectureContext>,
    pub boundaries: WorkspaceConceptBoundaryContext,
    pub cautions: Vec<WorkspaceConceptCaution>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub centers: Option<WorkspaceConceptCenters>,
    pub concept: WorkspaceConceptRef,
    pub coverage: WorkspaceConceptCoverage,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evolution: Option<WorkspaceConceptEvolutionContext>,
    pub extent: WorkspaceConceptExtent,
    pub flow: WorkspaceConceptFlow,
    pub presence: WorkspaceConceptPresence,
    pub propagation: WorkspaceConceptPropagation,
    pub relationships: WorkspaceConceptRelationshipContext,
    pub shapes: Vec<WorkspaceConceptShape>,
    pub span: WorkspaceConceptSpan,
    pub topology: WorkspaceConceptTopology,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspacePackageConceptAsymmetry {
    pub implementing_minus_declared: isize,
    pub behaving_minus_declared: isize,
    pub representing_minus_declared: isize,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspacePackageConceptParticipating {
    pub total: usize,
    pub implementing: usize,
    pub behaving: usize,
    pub representing: usize,
    pub using: usize,
    pub converting: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspacePackageConceptRoleSummary {
    pub analyzed: bool,
    pub asymmetry: WorkspacePackageConceptAsymmetry,
    pub behavior_centers: usize,
    pub declared_concepts: usize,
    pub evolution_centers: usize,
    pub implementation_centers: usize,
    pub package: String,
    pub participating: WorkspacePackageConceptParticipating,
    pub representation_centers: usize,
    pub semantic_centers: usize,
    pub usage_centers: usize,
}

crate::wire_enum! {
    pub enum WorkspaceConceptDirectionKind {
        SemanticToImplementation = "semantic-to-implementation",
        SemanticToBehavior = "semantic-to-behavior",
        SemanticToRepresentation = "semantic-to-representation",
        SemanticToUsage = "semantic-to-usage",
        SemanticToConversion = "semantic-to-conversion",
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceConceptDirectionPath {
    pub forward: Option<usize>,
    pub reverse: Option<usize>,
    pub usage_only: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceConceptDirection {
    pub concepts: Vec<String>,
    pub count: usize,
    pub dependency_path: WorkspaceConceptDirectionPath,
    pub from: String,
    pub id: String,
    pub kind: WorkspaceConceptDirectionKind,
    pub to: String,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceBoundaryRoleCounts {
    pub semantic_use: usize,
    pub behavior: usize,
    pub implementation: usize,
    pub representation: usize,
    pub conversion: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceBoundaryConceptLoad {
    pub boundary_id: String,
    pub concept_count: usize,
    pub concepts: Vec<String>,
    pub from: String,
    pub roles: WorkspaceBoundaryRoleCounts,
    pub structure: WorkspaceConceptEdgeStructure,
    pub to: String,
    pub volume: WorkspaceConceptEdgeVolume,
}

crate::wire_enum! {
    pub enum WorkspaceContractFamilyCategory {
        SinglePackageContract = "single-package-contract",
        CrossPackageImplementation = "cross-package-implementation",
        ParallelImplementation = "parallel-implementation",
        DownstreamImplementation = "downstream-implementation",
        DisconnectedImplementation = "disconnected-implementation",
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceConceptFamilyTopology {
    pub boundaries: Vec<String>,
    pub categories: Vec<WorkspaceContractFamilyCategory>,
    pub concept: String,
    pub contract_package: String,
    pub couplings: Vec<String>,
    pub implementation_packages: Vec<String>,
    pub layers: Vec<WorkspaceConceptPackageLayer>,
    pub name: String,
    pub paths: Vec<WorkspaceConceptPath>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceConceptPairCoupling {
    pub co_change_commits: usize,
    pub context: CouplingContext,
    pub static_path: StaticPathRelation,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceConceptPairTopology {
    pub bidirectional_conversion: bool,
    pub converter_packages: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub coupling: Option<WorkspaceConceptPairCoupling>,
    pub direct_edge: Option<String>,
    pub left: String,
    pub left_package: String,
    pub pair: String,
    pub path: WorkspaceConceptDependencyPath,
    pub right: String,
    pub right_package: String,
    pub same_component: Option<bool>,
    pub same_layer: Option<bool>,
    pub same_package: bool,
    pub shapes: Vec<ConceptOverlapShape>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceConceptRelationshipIndex {
    pub bidirectional_conversion_pairs: usize,
    pub conversion_pairs: usize,
    pub cross_package_pairs: usize,
    pub overlap_pairs: usize,
    pub pairs: Vec<WorkspaceConceptPairTopology>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceConceptSpanDistribution {
    pub boundaries: BTreeMap<String, usize>,
    pub layer_span: BTreeMap<String, usize>,
    pub packages: BTreeMap<String, usize>,
    pub responsibility_layer_span: BTreeMap<String, usize>,
    pub usage_layer_span: BTreeMap<String, usize>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceConceptSummary {
    pub authoritative: usize,
    pub concept_bearing_boundaries: usize,
    pub concepts: usize,
    pub conversion_pairs: usize,
    pub cross_layer: usize,
    pub cross_package: usize,
    pub directions: usize,
    pub downstream_implemented: usize,
    pub families: usize,
    pub foreign_only: usize,
    pub local: usize,
    pub multi_region: usize,
    pub overlap_pairs: usize,
    pub parallel_implementation: usize,
    pub partial: usize,
    pub representation_split: usize,
    pub upstream_consumed: usize,
}

crate::wire_enum! {
    pub enum WorkspaceConceptIntelligenceCautionKind {
        PartialCoverage = "partial-coverage",
        ForeignOnlyConcepts = "foreign-only-concepts",
        UnknownPackages = "unknown-packages",
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceConceptIntelligenceCaution {
    pub detail: String,
    pub entities: Vec<String>,
    pub kind: WorkspaceConceptIntelligenceCautionKind,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceConceptIntelligence {
    pub boundaries: Vec<WorkspaceBoundaryConceptLoad>,
    pub cautions: Vec<WorkspaceConceptIntelligenceCaution>,
    pub certainty: WorkspaceGraphCertainty,
    pub concepts: Vec<WorkspaceConceptPlacement>,
    pub directions: Vec<WorkspaceConceptDirection>,
    pub distributions: WorkspaceConceptSpanDistribution,
    pub families: Vec<WorkspaceConceptFamilyTopology>,
    pub package_roles: Vec<WorkspacePackageConceptRoleSummary>,
    pub relationships: WorkspaceConceptRelationshipIndex,
    pub seams: Vec<WorkspaceBoundaryConceptLoad>,
    pub summary: WorkspaceConceptSummary,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptsIndexCenters {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub semantic: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub representation: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub behavior: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptsIndexEntry {
    pub centers: ConceptsIndexCenters,
    pub coverage: WorkspaceConceptCoverage,
    pub file: String,
    pub id: String,
    pub kind: ConceptSeedKind,
    pub name: String,
    pub package: String,
    pub packages: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptsIndex {
    pub concepts: Vec<ConceptsIndexEntry>,
    pub schema_version: u32,
}
