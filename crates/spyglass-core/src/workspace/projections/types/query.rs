use serde::{Deserialize, Serialize};

use crate::concepts::recentering::ArchitecturalReviewDisposition;
use crate::workspace::patterns::WorkspacePatternEvidenceStrength;

use super::common::{
    ProjectionCoverage, ProjectionEntityKind, WorkspacePatternFamily, WorkspaceQueryEntity,
};
use super::concept::WorkspaceReviewProjection;
use super::package::{ConceptDirectionProjection, ConceptDirectionRole};

crate::wire_enum! {
    pub enum BoundaryLoadMetric {
        Concepts = "concepts",
        ImportSites = "importSites",
        ModuleEdges = "moduleEdges",
        SeveredPairs = "severedPairs",
        Behavior = "behavior",
        Implementation = "implementation",
        Representation = "representation",
        SemanticUse = "semanticUse",
        Conversion = "conversion",
    }
}

crate::wire_enum! {
    pub enum ReviewMatrixMetric {
        Reviewed = "reviewed",
        CredibleAlternatives = "credibleAlternatives",
        DominatedBaselines = "dominatedBaselines",
        PreserveCurrent = "preserveCurrent",
        InsufficientEvidence = "insufficientEvidence",
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum WorkspaceMatrixMetric {
    PackageConceptRoles,
    PackageDirection { metric: ConceptDirectionRole },
    BoundaryConceptLoad { metric: BoundaryLoadMetric },
    Review { metric: ReviewMatrixMetric },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectionAxisEntity {
    pub id: String,
    pub kind: String,
    pub label: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceMatrixCell {
    pub column: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entity_ids: Option<Vec<String>>,
    pub row: String,
    pub value: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceMatrixProjection {
    pub cells: Vec<WorkspaceMatrixCell>,
    pub columns: Vec<ProjectionAxisEntity>,
    pub coverage: ProjectionCoverage,
    pub id: String,
    pub metric: WorkspaceMatrixMetric,
    pub metric_label: String,
    pub rows: Vec<ProjectionAxisEntity>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PackageRankMetric {
    DeclaredConcepts,
    SemanticCenters,
    ImplementationCenters,
    BehaviorCenters,
    RepresentationCenters,
    UsageCenters,
    ForeignImplemented,
    ForeignUsed,
    RoleCount,
    FanIn,
    FanOut,
    DependentReach,
    DependencyReach,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum BoundaryRankMetric {
    Concepts,
    ImportSites,
    ModuleEdges,
    SeveredPairs,
    BehaviorConcepts,
    ImplementationConcepts,
    ConceptsPerImportSite,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ConceptRankMetric {
    Packages,
    Boundaries,
    ResponsibilityLayerSpan,
    BehaviorLayerSpan,
    ImplementationPackages,
    ReferencePackages,
    CrossPackageCouplings,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum WorkspaceRankQuery {
    Packages {
        metric: PackageRankMetric,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        limit: Option<usize>,
    },
    Boundaries {
        metric: BoundaryRankMetric,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        limit: Option<usize>,
    },
    Concepts {
        metric: ConceptRankMetric,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        limit: Option<usize>,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceRankEntry {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub denominator: Option<usize>,
    pub id: String,
    pub kind: ProjectionEntityKind,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub numerator: Option<usize>,
    pub value: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceRankProjection {
    pub coverage: ProjectionCoverage,
    pub entries: Vec<WorkspaceRankEntry>,
    pub query: WorkspaceRankQuery,
    pub sort: String,
    pub total: usize,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptDirectionFilter {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min_count: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<ConceptDirectionRole>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceDirectionListProjection {
    pub directions: Vec<ConceptDirectionProjection>,
    pub filter: ConceptDirectionFilter,
    pub sort: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewListFilter {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub baseline_dominated: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub declared_package: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub disposition: Option<ArchitecturalReviewDisposition>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gravity_center: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceReviewListProjection {
    pub filter: ReviewListFilter,
    pub reviews: Vec<WorkspaceReviewProjection>,
    pub sort: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PatternListFilter {
    pub family: Option<WorkspacePatternFamily>,
    pub kind: Option<String>,
    pub package: Option<String>,
    pub strength: Option<WorkspacePatternEvidenceStrength>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum WorkspaceSearchMode {
    Exact,
    Prefix,
    #[default]
    Contains,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceSearchProjection {
    pub kinds: Option<Vec<ProjectionEntityKind>>,
    pub matches: Vec<WorkspaceQueryEntity>,
    pub mode: WorkspaceSearchMode,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "kebab-case")]
pub enum WorkspaceEntityResolution {
    Resolved {
        entity: WorkspaceQueryEntity,
    },
    Ambiguous {
        candidates: Vec<WorkspaceQueryEntity>,
    },
    NotFound,
}
