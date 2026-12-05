use serde::{Deserialize, Serialize};

use crate::surface::dependencies::PackageShapeSignal;
use crate::workspace::concepts::{
    WorkspaceConceptDependencyPath, WorkspaceConceptDirectionKind,
    WorkspacePackageConceptParticipating,
};
use crate::workspace::graph::PackageGraphRole;
use crate::workspace::patterns::{
    WorkspaceArchitecturalRoleKind, WorkspaceBoundaryPatternKind, WorkspacePatternCoverage,
    WorkspacePatternEvidenceStrength,
};

use super::common::{
    ProjectionCoverage, ProjectionEvidenceRef, WorkspaceLimitationProjection,
    WorkspaceReviewContextProjection,
};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchitecturalRoleProjection {
    pub concept_count: usize,
    pub concept_ids: Vec<String>,
    pub coverage: WorkspacePatternCoverage,
    pub kind: WorkspaceArchitecturalRoleKind,
    pub pattern_id: String,
    pub source_packages: Vec<String>,
    pub strength: WorkspacePatternEvidenceStrength,
}

crate::wire_enum! {
    pub enum ConceptDirectionRole {
        Implementation = "implementation",
        Behavior = "behavior",
        Representation = "representation",
        Usage = "usage",
        Conversion = "conversion",
    }
}

impl ConceptDirectionRole {
    #[must_use]
    pub const fn from_direction_kind(kind: WorkspaceConceptDirectionKind) -> Self {
        match kind {
            WorkspaceConceptDirectionKind::SemanticToImplementation => Self::Implementation,
            WorkspaceConceptDirectionKind::SemanticToBehavior => Self::Behavior,
            WorkspaceConceptDirectionKind::SemanticToRepresentation => Self::Representation,
            WorkspaceConceptDirectionKind::SemanticToUsage => Self::Usage,
            WorkspaceConceptDirectionKind::SemanticToConversion => Self::Conversion,
        }
    }

    #[must_use]
    pub const fn past_participle(self) -> &'static str {
        match self {
            Self::Usage => "used",
            Self::Behavior => "behaved",
            Self::Conversion => "converted",
            Self::Representation => "represented",
            Self::Implementation => "implemented",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum StaticDependencyDirection {
    Forward,
    Reverse,
    UsageOnly,
    None,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptDirectionProjection {
    pub concepts: Vec<String>,
    pub count: usize,
    pub dependency_path: WorkspaceConceptDependencyPath,
    pub from: String,
    pub id: String,
    pub role: ConceptDirectionRole,
    pub static_dependency_direction: StaticDependencyDirection,
    pub to: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum BoundaryDirection {
    Outgoing,
    Incoming,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoundarySummaryProjection {
    pub boundary_id: String,
    pub concept_count: usize,
    pub direction: BoundaryDirection,
    pub from: String,
    pub import_sites: Option<usize>,
    pub module_edges: usize,
    pub patterns: Vec<WorkspaceBoundaryPatternKind>,
    pub seam: bool,
    pub severed_pairs: Option<usize>,
    pub to: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageReviewDirectionEntry {
    pub from: String,
    pub to: String,
    pub reviews: WorkspaceReviewContextProjection,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspacePackageReviewProjection {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub as_declaring_package: Option<WorkspaceReviewContextProjection>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub as_gravity_center: Option<WorkspaceReviewContextProjection>,
    pub directions: Vec<PackageReviewDirectionEntry>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageForeignConceptCounts {
    pub implemented: usize,
    pub behaved: usize,
    pub represented: usize,
    pub used: usize,
    pub converted: usize,
    pub sources: usize,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageConceptCountsProjection {
    pub declared: usize,
    pub declared_cross_package: usize,
    pub semantic_centers: usize,
    pub implementation_centers: usize,
    pub behavior_centers: usize,
    pub representation_centers: usize,
    pub usage_centers: usize,
    pub evolution_centers: usize,
    pub participating: WorkspacePackageConceptParticipating,
    pub foreign: PackageForeignConceptCounts,
    pub conversions_owned: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageGraphProjectionSummary {
    pub role: PackageGraphRole,
    pub layer: usize,
    pub component: String,
    pub cycle: bool,
    pub fan_in: usize,
    pub fan_out: usize,
    pub dependent_reach: usize,
    pub dependency_reach: usize,
    pub dependent_reach_share: f64,
    pub dependency_reach_share: f64,
    pub betweenness: f64,
    pub articulation: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageSurfaceProjectionSummary {
    pub total_symbols: usize,
    pub package_public_symbols: usize,
    pub externally_used_symbols: usize,
    pub export_utilization: f64,
    pub consumer_packages: usize,
    pub dependency_packages: usize,
    pub shape_signals: Vec<PackageShapeSignal>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspacePackageProjection {
    pub analyzed: bool,
    pub anchored: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub anchor_reason: Option<String>,
    pub boundaries: Vec<BoundarySummaryProjection>,
    pub cautions: Vec<WorkspaceLimitationProjection>,
    pub concepts: PackageConceptCountsProjection,
    pub coverage: ProjectionCoverage,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evidence_refs: Option<Vec<ProjectionEvidenceRef>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub graph: Option<PackageGraphProjectionSummary>,
    pub incoming_directions: Vec<ConceptDirectionProjection>,
    pub name: String,
    pub outgoing_directions: Vec<ConceptDirectionProjection>,
    pub package: String,
    pub patterns: Vec<String>,
    pub profile_signals: Vec<String>,
    pub reviews: WorkspacePackageReviewProjection,
    pub roles: Vec<ArchitecturalRoleProjection>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub surface: Option<PackageSurfaceProjectionSummary>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageSummaryConceptTotals {
    pub declared: usize,
    pub participating: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageSummaryDirectionTotals {
    pub incoming: usize,
    pub outgoing: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageSummaryRoleEntry {
    pub kind: WorkspaceArchitecturalRoleKind,
    pub concept_count: usize,
    pub strength: WorkspacePatternEvidenceStrength,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspacePackageSummaryProjection {
    pub analyzed: bool,
    pub boundaries: usize,
    pub cautions: Vec<String>,
    pub concepts: PackageSummaryConceptTotals,
    pub coverage: ProjectionCoverage,
    pub directions: PackageSummaryDirectionTotals,
    pub package: String,
    pub patterns: usize,
    pub reviewed: usize,
    pub roles: Vec<PackageSummaryRoleEntry>,
}
