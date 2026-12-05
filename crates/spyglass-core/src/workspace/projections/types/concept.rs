use serde::{Deserialize, Serialize};

use crate::concepts::distribution::ConceptDistributionShape;
use crate::concepts::locality::{BehavioralLocalityModifier, BehavioralLocalityShape};
use crate::concepts::overlap::ConceptOverlapShape;
use crate::concepts::ownership::{ConceptOwnershipTensionKind, OwnershipAlignment};
use crate::concepts::recentering::{
    ArchitecturalReviewDisposition, ArchitecturalReviewUncertaintyKind, MiscenteringSignal,
    RecenteringScenarioKind, RecenteringStatus, ScenarioCertaintyCounts,
    ScenarioEvidenceConfidence, ScenarioImpactStatus, ScenarioImpactUncertaintyKind,
    ScenarioStatus, ScenarioStructuralChangeKind,
};
use crate::workspace::concepts::{
    ConceptEdgeRole, WorkspaceConceptConversionDirection, WorkspaceConceptCoupling,
    WorkspaceConceptCoverage, WorkspaceConceptExtent, WorkspaceConceptFlow,
    WorkspaceConceptPackageLayer, WorkspaceConceptPackageRole, WorkspaceConceptPath,
    WorkspaceConceptPresence, WorkspaceConceptPropagation, WorkspaceConceptRef,
    WorkspaceConceptShape, WorkspaceConceptSpan,
};
use crate::workspace::ingest::ScenarioConstraintKind;

use super::common::{ProjectionEvidenceRef, ProjectionShare, WorkspaceLimitationProjection};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptSummaryCenters {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub semantic: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub representation: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub behavior: Option<String>,
    pub implementations: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceConceptSummaryProjection {
    pub boundaries: usize,
    pub cautions: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub centers: Option<ConceptSummaryCenters>,
    pub concept: WorkspaceConceptRef,
    pub coverage: WorkspaceConceptCoverage,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub locality_shape: Option<BehavioralLocalityShape>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ownership_alignment: Option<OwnershipAlignment>,
    pub packages: usize,
    pub patterns: usize,
    pub propagation: WorkspaceConceptPropagation,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review_disposition: Option<ArchitecturalReviewDisposition>,
    pub shapes: Vec<WorkspaceConceptShape>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptParticipationProjection {
    pub contract_behaviors: usize,
    pub conversion_behaviors: usize,
    pub conversions: usize,
    pub implementation_behaviors: usize,
    pub implementations: usize,
    pub layer: Option<usize>,
    pub package: String,
    pub references: usize,
    pub representations: usize,
    pub roles: Vec<WorkspaceConceptPackageRole>,
    pub source_behaviors: usize,
    pub story_behaviors: usize,
    pub test_behaviors: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptEdgeProjection {
    pub alternative_routes: usize,
    pub from: String,
    pub from_declared: bool,
    pub id: String,
    pub import_sites: Option<usize>,
    pub module_edges: usize,
    pub references: Option<usize>,
    pub roles: Vec<ConceptEdgeRole>,
    pub seam: bool,
    pub severed_pairs: usize,
    pub to: String,
    pub to_declared: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptRelationshipConversionEntry {
    pub function: String,
    pub package: Option<String>,
    pub direction: WorkspaceConceptConversionDirection,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptRelationshipPath {
    pub forward: Option<usize>,
    pub reverse: Option<usize>,
    pub direct_edge: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptRelationshipProjection {
    pub bidirectional_conversion: bool,
    pub conversions: Vec<ConceptRelationshipConversionEntry>,
    pub cross_package: bool,
    pub other: String,
    pub other_name: String,
    pub other_package: String,
    pub pair: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<ConceptRelationshipPath>,
    pub shapes: Vec<ConceptOverlapShape>,
}

pub type ConceptCouplingProjection = WorkspaceConceptCoupling;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceScenarioImpactProjection {
    pub status: ScenarioImpactStatus,
    pub certainty: ScenarioCertaintyCounts,
    pub changes: Vec<ScenarioStructuralChangeKind>,
    pub uncertainties: Vec<ScenarioImpactUncertaintyKind>,
    pub unmeasured_edges: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceScenarioProjection {
    pub confidence: ScenarioEvidenceConfidence,
    pub constraints: Vec<ScenarioConstraintKind>,
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub impact: Option<WorkspaceScenarioImpactProjection>,
    pub kind: RecenteringScenarioKind,
    pub proposed_center: String,
    pub status: ScenarioStatus,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewDominatedEntry {
    pub scenario_id: String,
    pub dominated_by: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewUnresolvedEntry {
    pub kind: ArchitecturalReviewUncertaintyKind,
    pub scenario_ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceReviewProjection {
    pub baseline_dominated: bool,
    pub baseline_scenario_id: String,
    pub concept_id: String,
    pub declared_package: String,
    pub disposition: ArchitecturalReviewDisposition,
    pub dominated_scenarios: Vec<ReviewDominatedEntry>,
    pub dominating_kinds: Vec<RecenteringScenarioKind>,
    pub finding_id: String,
    pub gravity_center: Option<String>,
    pub invalid_scenarios: Vec<String>,
    pub unresolved: Vec<ReviewUnresolvedEntry>,
    pub viable_scenarios: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptCentersLayers {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub semantic: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub representation: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub behavior: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptCentersProjection {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub semantic: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub representation: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub behavior: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evolution: Option<String>,
    pub implementations: Vec<String>,
    pub layers: ConceptCentersLayers,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptDistributionProjection {
    pub shapes: Vec<ConceptDistributionShape>,
    pub packages: usize,
    pub modules: usize,
    pub references: Option<ProjectionShare>,
    pub representations: Option<ProjectionShare>,
    pub source_behavior: Option<ProjectionShare>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptEvolutionProjection {
    pub strong_member_couplings: Vec<ConceptCouplingProjection>,
    pub contextual_couplings: usize,
    pub cross_package_couplings: usize,
    pub co_change_commits: usize,
    pub hotspot_modules: Vec<String>,
    pub hotspot_packages: Vec<String>,
    pub historically_active_packages: Vec<String>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptLocalityBehaviorTotals {
    pub source: usize,
    pub test: usize,
    pub story: usize,
    pub contract: usize,
    pub implementation: usize,
    pub conversion: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptLocalityProjection {
    pub shape: BehavioralLocalityShape,
    pub modifiers: Vec<BehavioralLocalityModifier>,
    pub module_count: usize,
    pub source_module_count: usize,
    pub package_count: usize,
    pub package_boundary_count: usize,
    pub anchored: bool,
    pub behavior: ConceptLocalityBehaviorTotals,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptOwnershipProjection {
    pub alignment: OwnershipAlignment,
    pub tensions: Vec<ConceptOwnershipTensionKind>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptObservedCenterProjection {
    pub target: String,
    pub gravity: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptFindingProjection {
    pub id: String,
    pub signal: MiscenteringSignal,
    pub mismatch: f64,
    pub evidence_confidence: f64,
    pub observed_centers: Vec<ConceptObservedCenterProjection>,
    pub anchored: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptRecenteringProjection {
    pub status: RecenteringStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finding: Option<ConceptFindingProjection>,
    pub scenarios: Vec<WorkspaceScenarioProjection>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review: Option<WorkspaceReviewProjection>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptRelationshipsSummaryProjection {
    pub overlaps: Vec<ConceptRelationshipProjection>,
    pub conversion_pairs: usize,
    pub overlap_pairs: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptTopologyProjection {
    pub participating_packages: Vec<String>,
    pub unknown_packages: Vec<String>,
    pub layers: Vec<WorkspaceConceptPackageLayer>,
    pub edges: Vec<ConceptEdgeProjection>,
    pub usage_only_edges: Vec<String>,
    pub paths: Vec<WorkspaceConceptPath>,
    pub disconnected_packages: Vec<String>,
    pub components: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceConceptProjection {
    pub cautions: Vec<WorkspaceLimitationProjection>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub centers: Option<ConceptCentersProjection>,
    pub concept: WorkspaceConceptRef,
    pub coverage: WorkspaceConceptCoverage,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub distribution: Option<ConceptDistributionProjection>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evidence_refs: Option<Vec<ProjectionEvidenceRef>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evolution: Option<ConceptEvolutionProjection>,
    pub extent: WorkspaceConceptExtent,
    pub flow: WorkspaceConceptFlow,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub locality: Option<ConceptLocalityProjection>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ownership: Option<ConceptOwnershipProjection>,
    pub participation: Vec<ConceptParticipationProjection>,
    pub patterns: Vec<String>,
    pub presence: WorkspaceConceptPresence,
    pub propagation: WorkspaceConceptPropagation,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recentering: Option<ConceptRecenteringProjection>,
    pub relationships: ConceptRelationshipsSummaryProjection,
    pub shapes: Vec<WorkspaceConceptShape>,
    pub span: WorkspaceConceptSpan,
    pub topology: ConceptTopologyProjection,
}
