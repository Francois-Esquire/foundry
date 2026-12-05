use serde::{Deserialize, Serialize};

use crate::concepts::overlap::ConceptOverlapShape;
use crate::workspace::concepts::{WorkspaceConceptEdgeStructure, WorkspaceConceptPackageRole};
use crate::workspace::graph::PackageGraphRole;
use crate::workspace::patterns::{
    WorkspaceArchitecturalRoleKind, WorkspaceBoundaryPatternKind, WorkspaceDirectionPattern,
};

use super::common::{ProjectionCoverage, WorkspaceReviewContextProjection};
use super::overview::WorkspaceGraphPreset;
use super::package::{ConceptDirectionRole, StaticDependencyDirection};

fn deserialize_some_option<'de, D, T>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceGraphNodeMetricsSummary {
    pub fan_in: usize,
    pub fan_out: usize,
    pub declared_concepts: usize,
    pub participating_concepts: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceGraphProjectionNode {
    pub analyzed: bool,
    pub anchored: bool,
    pub cautions: Vec<String>,
    pub graph_role: Option<PackageGraphRole>,
    pub id: String,
    pub kind: String,
    pub label: String,
    pub layer: Option<usize>,
    pub metrics: WorkspaceGraphNodeMetricsSummary,
    pub roles: Vec<WorkspaceArchitecturalRoleKind>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DependencyEdgeConcepts {
    pub total: usize,
    pub semantic_use: usize,
    pub behavior: usize,
    pub implementation: usize,
    pub representation: usize,
    pub conversion: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DependencyEdgeWeightsSummary {
    pub module_edges: usize,
    pub import_sites: Option<usize>,
    pub references: Option<usize>,
}

pub type DependencyEdgeStructureSummary = WorkspaceConceptEdgeStructure;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceDependencyEdgeProjection {
    pub concepts: DependencyEdgeConcepts,
    pub dependency: DependencyEdgeWeightsSummary,
    pub from: String,
    pub id: String,
    pub patterns: Vec<WorkspaceBoundaryPatternKind>,
    pub structure: DependencyEdgeStructureSummary,
    pub to: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectionEdgeConcepts {
    pub count: usize,
    pub concept_ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceDirectionEdgeProjection {
    pub concepts: DirectionEdgeConcepts,
    pub from: String,
    pub id: String,
    pub pair_patterns: Vec<WorkspaceDirectionPattern>,
    pub role: ConceptDirectionRole,
    pub static_dependency_direction: StaticDependencyDirection,
    pub to: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceReviewEdgeProjection {
    pub from: String,
    pub id: String,
    pub reviews: WorkspaceReviewContextProjection,
    pub to: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum WorkspaceGraphProjectionEdge {
    Dependency(WorkspaceDependencyEdgeProjection),
    Direction(WorkspaceDirectionEdgeProjection),
    Review(WorkspaceReviewEdgeProjection),
}

impl WorkspaceGraphProjectionEdge {
    pub(in crate::workspace::projections) fn source_pkg(&self) -> &str {
        match self {
            Self::Dependency(e) => &e.from,
            Self::Direction(e) => &e.from,
            Self::Review(e) => &e.from,
        }
    }

    pub(in crate::workspace::projections) fn to_pkg(&self) -> &str {
        match self {
            Self::Dependency(e) => &e.to,
            Self::Direction(e) => &e.to,
            Self::Review(e) => &e.to,
        }
    }

    pub(in crate::workspace::projections) fn concept_count(&self) -> usize {
        match self {
            Self::Dependency(e) => e.concepts.total,
            Self::Direction(e) => e.concepts.count,
            Self::Review(e) => e.reviews.reviewed,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum WorkspaceGraphGroupKind {
    Layer,
    Component,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceGraphProjectionGroup {
    pub id: String,
    pub kind: WorkspaceGraphGroupKind,
    pub members: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceGraphFilter {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub connected_only: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min_concepts: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub packages: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceGraphProjectionMetadata {
    pub scope: String,
    pub preset: WorkspaceGraphPreset,
    pub edge_source: String,
    pub filter: WorkspaceGraphFilter,
    pub coverage: ProjectionCoverage,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceGraphProjection {
    pub edges: Vec<WorkspaceGraphProjectionEdge>,
    pub groups: Vec<WorkspaceGraphProjectionGroup>,
    pub metadata: WorkspaceGraphProjectionMetadata,
    pub nodes: Vec<WorkspaceGraphProjectionNode>,
}

crate::wire_enum! {
    pub enum ConceptGraphEdgeKind {
        DeclaredIn = "declared-in",
        ImplementedIn = "implemented-in",
        BehaviorIn = "behavior-in",
        RepresentedIn = "represented-in",
        UsedIn = "used-in",
        ConvertedIn = "converted-in",
        Overlap = "overlap",
        Dependency = "dependency",
    }
}

impl ConceptGraphEdgeKind {
    #[must_use]
    pub const fn from_role(role: WorkspaceConceptPackageRole) -> Self {
        match role {
            WorkspaceConceptPackageRole::Declares => Self::DeclaredIn,
            WorkspaceConceptPackageRole::Implements => Self::ImplementedIn,
            WorkspaceConceptPackageRole::Behaves => Self::BehaviorIn,
            WorkspaceConceptPackageRole::Represents => Self::RepresentedIn,
            WorkspaceConceptPackageRole::Uses => Self::UsedIn,
            WorkspaceConceptPackageRole::Converts => Self::ConvertedIn,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ConceptGraphNodeKind {
    Concept,
    Package,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptGraphNode {
    pub focus: bool,
    pub id: String,
    pub kind: ConceptGraphNodeKind,
    pub label: String,
    #[serde(
        default,
        deserialize_with = "deserialize_some_option",
        skip_serializing_if = "Option::is_none"
    )]
    pub layer: Option<Option<usize>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub package: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptGraphEdge {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conversion: Option<bool>,
    pub from: String,
    pub id: String,
    #[serde(
        default,
        deserialize_with = "deserialize_some_option",
        skip_serializing_if = "Option::is_none"
    )]
    pub import_sites: Option<Option<usize>>,
    pub kind: ConceptGraphEdgeKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub module_edges: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shapes: Option<Vec<ConceptOverlapShape>>,
    pub to: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptGraphMetadata {
    pub scope: String,
    pub coverage: ProjectionCoverage,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceConceptGraphProjection {
    pub concept: String,
    pub edges: Vec<ConceptGraphEdge>,
    pub metadata: ConceptGraphMetadata,
    pub nodes: Vec<ConceptGraphNode>,
}
