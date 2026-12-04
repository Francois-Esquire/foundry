use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::workspace::patterns::WorkspacePatternEvidenceStrength;

use super::common::{
    ProjectionCoverage, ProjectionEntityKind, WorkspaceLimitationProjection,
    WorkspacePatternIndexEntry, WorkspaceProjectionScope,
};
use super::graph::WorkspaceGraphProjection;
use super::package::WorkspacePackageProjection;
use super::query::{WorkspaceDirectionListProjection, WorkspaceMatrixProjection};

crate::wire_enum! {
    pub enum WorkspaceMatrixKind {
        PackageConceptRoles = "package-concept-roles",
        PackageDirection = "package-direction",
        BoundaryConceptLoad = "boundary-concept-load",
        Review = "review",
    }
}

crate::wire_enum! {
    pub enum WorkspaceGraphPreset {
        ArchitectureOverview = "architecture-overview",
        DependencyTopology = "dependency-topology",
        StructuralSeam = "structural-seam",
        ImplementationFlow = "implementation-flow",
        BehaviorFlow = "behavior-flow",
        RepresentationFlow = "representation-flow",
        UsageFlow = "usage-flow",
        ConversionFlow = "conversion-flow",
        ArchitectureReview = "architecture-review",
    }
}

crate::wire_enum! {
    pub enum WorkspaceQueryKind {
        Overview = "overview",
        Package = "package",
        Concept = "concept",
        Boundary = "boundary",
        Pattern = "pattern",
        Review = "review",
        Graph = "graph",
        ConceptGraph = "concept-graph",
        Matrix = "matrix",
        Rank = "rank",
        Directions = "directions",
        Reviews = "reviews",
        Search = "search",
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceProjectionManifest {
    pub available_scopes: Vec<WorkspaceProjectionScope>,
    pub matrices: Vec<WorkspaceMatrixKind>,
    pub presets: Vec<WorkspaceGraphPreset>,
    pub projection_schema_version: u32,
    pub query_capabilities: Vec<WorkspaceQueryKind>,
    pub workspace_schema_version: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectionSummary {
    pub count: usize,
    pub entity_id: String,
    pub entity_kind: ProjectionEntityKind,
    pub kinds: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub strength: Option<WorkspacePatternEvidenceStrength>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OverviewStatementSummary {
    pub kind: String,
    pub detail: String,
    pub pattern_ids: Vec<String>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OverviewStrengthCounts {
    pub strong: usize,
    pub moderate: usize,
    pub limited: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OverviewArchitectureSection {
    pub package_roles: Vec<ProjectionSummary>,
    pub concept_patterns: Vec<ProjectionSummary>,
    pub boundary_patterns: Vec<ProjectionSummary>,
    pub statements: Vec<OverviewStatementSummary>,
    pub strength: OverviewStrengthCounts,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceReviewTotals {
    pub credible_alternatives: usize,
    pub dominated_baselines: usize,
    pub insufficient_evidence: usize,
    pub intent_blocked: usize,
    pub preserve_current: usize,
    pub reviewed: usize,
    pub tradeoffs: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OverviewTopologySection {
    pub sources: Vec<String>,
    pub sinks: Vec<String>,
    pub isolated: Vec<String>,
    pub articulation: Vec<String>,
    pub max_depth: usize,
    pub components: usize,
    pub cycles: usize,
    pub seams: Vec<String>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OverviewWorkspaceTotals {
    pub packages: usize,
    pub analyzed_packages: usize,
    pub modules: usize,
    pub concepts: usize,
    pub authoritative_concepts: usize,
    pub boundaries: usize,
    pub concept_bearing_boundaries: usize,
    pub overlap_pairs: usize,
    pub conversion_pairs: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceOverviewProjection {
    pub architecture: OverviewArchitectureSection,
    pub coverage: ProjectionCoverage,
    pub limitations: Vec<WorkspaceLimitationProjection>,
    pub policy_version: Option<u32>,
    pub projection_schema_version: u32,
    pub reviews: WorkspaceReviewTotals,
    pub topology: OverviewTopologySection,
    pub workspace: OverviewWorkspaceTotals,
    pub workspace_schema_version: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceProjections {
    pub manifest: WorkspaceProjectionManifest,
    pub overview: WorkspaceOverviewProjection,
    pub package_roles: WorkspaceMatrixProjection,
    pub directions: WorkspaceDirectionListProjection,
    pub boundaries: WorkspaceMatrixProjection,
    pub dependency_graph: WorkspaceGraphProjection,
    pub implementation_flow: WorkspaceGraphProjection,
    pub behavior_flow: WorkspaceGraphProjection,
    pub patterns: Vec<WorkspacePatternIndexEntry>,
    pub packages: BTreeMap<String, WorkspacePackageProjection>,
}
