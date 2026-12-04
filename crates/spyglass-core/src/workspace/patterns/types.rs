use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::workspace::concepts::WorkspaceBoundaryRoleCounts;
use crate::workspace::graph::{PackageGraphRole, WorkspaceGraphCertainty};

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspacePatternsPolicy {
    pub boundaries_min_concepts: usize,
    pub boundaries_min_import_sites: usize,
    pub boundaries_min_role_share: f64,
    pub consumption_min_concepts: usize,
    pub consumption_min_source_packages: usize,
    pub support_min_concepts: usize,
    pub support_min_conversion_pairs: usize,
    pub support_min_couplings: usize,
    pub support_min_reviewed_concepts: usize,
    pub support_min_source_packages: usize,
    pub support_strong_multiplier: usize,
    pub seam_min_severed_pairs: usize,
}

impl Default for WorkspacePatternsPolicy {
    fn default() -> Self {
        Self {
            boundaries_min_concepts: 20,
            boundaries_min_import_sites: 100,
            boundaries_min_role_share: 0.5,
            consumption_min_concepts: 10,
            consumption_min_source_packages: 3,
            support_min_concepts: 3,
            support_min_conversion_pairs: 3,
            support_min_couplings: 3,
            support_min_reviewed_concepts: 2,
            support_min_source_packages: 2,
            support_strong_multiplier: 2,
            seam_min_severed_pairs: 1,
        }
    }
}

crate::wire_enum! {
    pub enum WorkspacePatternEvidenceSource {
        WorkspaceGraph = "workspace-graph",
        WorkspaceConcepts = "workspace-concepts",
        Boundary = "boundary",
        Evolution = "evolution",
        V8Review = "v8-review",
        Anchor = "anchor",
        PackageProfile = "package-profile",
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspacePatternEvidence {
    pub entities: Vec<String>,
    pub kind: String,
    pub source: WorkspacePatternEvidenceSource,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspacePatternSupport {
    pub boundaries: Vec<String>,
    pub boundary_count: usize,
    pub concept_count: usize,
    pub concepts: Vec<String>,
    pub observations: Vec<WorkspacePatternEvidence>,
    pub packages: Vec<String>,
}

crate::wire_enum! {
    pub enum WorkspacePatternEvidenceStrength {
        Strong = "strong",
        Moderate = "moderate",
        Limited = "limited",
    }
}

impl WorkspacePatternEvidenceStrength {
    #[must_use]
    pub const fn rank(self) -> u8 {
        match self {
            Self::Strong => 0,
            Self::Moderate => 1,
            Self::Limited => 2,
        }
    }
}

crate::wire_enum! {
    pub enum WorkspacePatternCoverage {
        Complete = "complete",
        Partial = "partial",
    }
}

crate::wire_enum! {
    pub enum WorkspaceArchitecturalRoleKind {
        SemanticCenter = "semantic-center",
        ImplementationCenter = "implementation-center",
        RepresentationCenter = "representation-center",
        ConversionCenter = "conversion-center",
        ConsumptionCenter = "consumption-center",
        IntegrationCenter = "integration-center",
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceArchitecturalRole {
    pub coverage: WorkspacePatternCoverage,
    pub kind: WorkspaceArchitecturalRoleKind,
    pub package: String,
    pub source_packages: Vec<String>,
    pub strength: WorkspacePatternEvidenceStrength,
    pub support: WorkspacePatternSupport,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceReviewContext {
    pub credible_alternatives: Vec<String>,
    pub dispositions: BTreeMap<String, usize>,
    pub dominated_baselines: Vec<String>,
    pub dominating_kinds: BTreeMap<String, usize>,
    pub preserved: Vec<String>,
    pub reviewed: usize,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspacePackageRoleCounts {
    pub declared: usize,
    pub declared_cross_package: usize,
    pub direction_targets: usize,
    pub foreign_implemented: usize,
    pub foreign_behaved: usize,
    pub foreign_represented: usize,
    pub foreign_used: usize,
    pub foreign_converted: usize,
    pub foreign_sources: usize,
    pub conversions_owned: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspacePackageRoleGraph {
    pub layer: usize,
    pub fan_in: usize,
    pub fan_out: usize,
    pub dependency_reach_share: f64,
    pub dependent_reach_share: f64,
    pub articulation: bool,
    pub role: PackageGraphRole,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspacePackageRoleProfile {
    pub analyzed: bool,
    pub counts: WorkspacePackageRoleCounts,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub graph: Option<WorkspacePackageRoleGraph>,
    pub package: String,
    pub profile_signals: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reviews: Option<WorkspaceReviewContext>,
    pub roles: Vec<WorkspaceArchitecturalRole>,
}

crate::wire_enum! {
    pub enum WorkspaceDirectionPattern {
        StableResponsibilitySplit = "stable-responsibility-split",
        RepeatedExternalization = "repeated-externalization",
        RepeatedConsumption = "repeated-consumption",
        RepresentationProjection = "representation-projection",
        ImplementationChannel = "implementation-channel",
        Mixed = "mixed",
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspacePairConceptRoles {
    pub implementation: Vec<String>,
    pub behavior: Vec<String>,
    pub representation: Vec<String>,
    pub usage: Vec<String>,
    pub conversion: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspacePairEvolution {
    pub couplings: Vec<String>,
    pub concepts: Vec<String>,
    pub co_change_commits: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspacePairGraphInfo {
    pub forward: Option<usize>,
    pub reverse: Option<usize>,
    pub usage_only: bool,
    pub direct_edge: Option<String>,
    pub from_layer: Option<usize>,
    pub to_layer: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspacePackagePairPattern {
    pub concept_count: usize,
    pub concept_roles: WorkspacePairConceptRoles,
    pub conversion_pairs: Vec<String>,
    pub coverage: WorkspacePatternCoverage,
    pub evolution: WorkspacePairEvolution,
    pub from: String,
    pub graph: WorkspacePairGraphInfo,
    pub id: String,
    pub patterns: Vec<WorkspaceDirectionPattern>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reviews: Option<WorkspaceReviewContext>,
    pub strength: WorkspacePatternEvidenceStrength,
    pub support: WorkspacePatternSupport,
    pub to: String,
}

crate::wire_enum! {
    pub enum WorkspaceBoundaryPatternKind {
        HighVolumeChannel = "high-volume-channel",
        HighConceptDiversity = "high-concept-diversity",
        ImplementationChannel = "implementation-channel",
        RepresentationChannel = "representation-channel",
        ConsumptionChannel = "consumption-channel",
        StructuralSeam = "structural-seam",
        HistoricallyReinforced = "historically-reinforced",
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceBoundaryPatternEvolution {
    pub couplings: Vec<String>,
    pub concepts: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceBoundaryPatternGraph {
    pub import_sites: Option<usize>,
    pub module_edges: usize,
    pub severed_pairs: usize,
    pub alternative_routes: usize,
    pub weak_bridge: bool,
    pub seam: bool,
    pub from_layer: Option<usize>,
    pub to_layer: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceBoundaryPattern {
    pub boundary_id: String,
    pub concept_load: usize,
    pub coverage: WorkspacePatternCoverage,
    pub evolution: WorkspaceBoundaryPatternEvolution,
    pub from: String,
    pub graph: WorkspaceBoundaryPatternGraph,
    pub kinds: Vec<WorkspaceBoundaryPatternKind>,
    pub role_load: WorkspaceBoundaryRoleCounts,
    pub strength: WorkspacePatternEvidenceStrength,
    pub support: WorkspacePatternSupport,
    pub to: String,
}

crate::wire_enum! {
    pub enum WorkspaceConceptPatternKind {
        ParallelContractImplementations = "parallel-contract-implementations",
        CrossPackageConversionProjection = "cross-package-conversion-projection",
        SharedSemanticPrimitive = "shared-semantic-primitive",
        CrossLayerContract = "cross-layer-contract",
        RepeatedBehaviorExternalization = "repeated-behavior-externalization",
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceConceptPattern {
    pub concepts: Vec<String>,
    pub coverage: WorkspacePatternCoverage,
    pub id: String,
    pub kind: WorkspaceConceptPatternKind,
    pub packages: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reviews: Option<WorkspaceReviewContext>,
    pub strength: WorkspacePatternEvidenceStrength,
    pub structure: BTreeMap<String, serde_json::Value>,
    pub support: WorkspacePatternSupport,
}

crate::wire_enum! {
    pub enum WorkspaceEvolutionaryPatternKind {
        RepeatedCrossBoundaryChange = "repeated-cross-boundary-change",
        ImplementationCochange = "implementation-cochange",
        RepresentationCochange = "representation-cochange",
        StaticTemporalAlignment = "static-temporal-alignment",
        StaticTemporalTension = "static-temporal-tension",
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceEvolutionaryPattern {
    pub boundaries: Vec<String>,
    pub co_change_commits: usize,
    pub concepts: Vec<String>,
    pub couplings: Vec<String>,
    pub coverage: WorkspacePatternCoverage,
    pub id: String,
    pub kinds: Vec<WorkspaceEvolutionaryPatternKind>,
    pub packages: Vec<String>,
    pub strength: WorkspacePatternEvidenceStrength,
    pub support: WorkspacePatternSupport,
}

crate::wire_enum! {
    pub enum WorkspaceReviewPatternScope {
        Package = "package",
        GravityCenter = "gravity-center",
        Direction = "direction",
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceReviewPattern {
    pub entity_ids: Vec<String>,
    pub id: String,
    pub impact_uncertainties: BTreeMap<String, usize>,
    pub reviews: WorkspaceReviewContext,
    pub scope: WorkspaceReviewPatternScope,
    pub unresolved_causes: BTreeMap<String, usize>,
}

crate::wire_enum! {
    pub enum WorkspaceCoveragePatternKind {
        StructuralConformanceGap = "structural-conformance-gap",
        PartialPackageCoverage = "partial-package-coverage",
        CrossPackageModuleGraphGap = "cross-package-module-graph-gap",
        CompositionRootGap = "composition-root-gap",
        UnmeasuredEdge = "unmeasured-edge",
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceCoveragePattern {
    pub concepts: Vec<String>,
    pub count: usize,
    pub detail: String,
    pub entities: Vec<String>,
    pub kind: WorkspaceCoveragePatternKind,
}

crate::wire_enum! {
    pub enum WorkspaceArchitectureStatementKind {
        SemanticUpstreamConsumption = "semantic-upstream-consumption",
        DownstreamImplementationConvergence = "downstream-implementation-convergence",
        ConsumptionConcentration = "consumption-concentration",
        ConversionConcentration = "conversion-concentration",
        ParallelImplementationMotif = "parallel-implementation-motif",
        ConversionProjectionMotif = "conversion-projection-motif",
        ReviewTensionConcentration = "review-tension-concentration",
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceArchitectureStatement {
    pub concept_count: usize,
    pub detail: String,
    pub kind: WorkspaceArchitectureStatementKind,
    pub packages: Vec<String>,
    pub pattern_ids: Vec<String>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceThresholdCounts {
    pub below: usize,
    pub at: usize,
    pub above: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspacePatternThreshold {
    pub counts: WorkspaceThresholdCounts,
    pub name: String,
    pub value: usize,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspacePatternSummary {
    pub boundary_patterns: usize,
    pub concept_patterns: usize,
    pub coverage_patterns: usize,
    pub evolutionary_patterns: usize,
    pub limited: usize,
    pub moderate: usize,
    pub package_pair_patterns: usize,
    pub package_roles: usize,
    pub packages_with_roles: usize,
    pub review_patterns: usize,
    pub strong: usize,
}

crate::wire_enum! {
    pub enum WorkspacePatternCautionKind {
        PartialCoverage = "partial-coverage",
        LowerBoundSupport = "lower-bound-support",
        SparseReviewCoverage = "sparse-review-coverage",
        NoWiringEvidence = "no-wiring-evidence",
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspacePatternCaution {
    pub detail: String,
    pub entities: Vec<String>,
    pub kind: WorkspacePatternCautionKind,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceArchitecturalPatterns {
    pub boundaries: Vec<WorkspaceBoundaryPattern>,
    pub cautions: Vec<WorkspacePatternCaution>,
    pub certainty: WorkspaceGraphCertainty,
    pub concept_patterns: Vec<WorkspaceConceptPattern>,
    pub coverage_patterns: Vec<WorkspaceCoveragePattern>,
    pub evolutionary_patterns: Vec<WorkspaceEvolutionaryPattern>,
    pub package_pairs: Vec<WorkspacePackagePairPattern>,
    pub packages: Vec<WorkspacePackageRoleProfile>,
    pub review_patterns: Vec<WorkspaceReviewPattern>,
    pub statements: Vec<WorkspaceArchitectureStatement>,
    pub summary: WorkspacePatternSummary,
    pub thresholds: Vec<WorkspacePatternThreshold>,
}
