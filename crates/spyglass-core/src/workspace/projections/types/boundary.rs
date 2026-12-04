use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::workspace::ingest::WorkspaceBoundaryBreadth;
use crate::workspace::patterns::{
    WorkspaceBoundaryPatternKind, WorkspaceEvolutionaryPatternKind, WorkspacePatternCoverage,
    WorkspacePatternEvidenceStrength,
};

use super::common::{
    ProjectionCoverage, ProjectionEvidenceRef, ProjectionInsight, WorkspaceLimitationProjection,
    WorkspacePatternFamily, WorkspaceReviewContextProjection,
};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoundaryConceptsProjection {
    pub total: usize,
    pub semantic_use: usize,
    pub behavior: usize,
    pub implementation: usize,
    pub representation: usize,
    pub conversion: usize,
    pub concept_ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoundaryEvolutionProjection {
    pub pattern_id: String,
    pub kinds: Vec<WorkspaceEvolutionaryPatternKind>,
    pub couplings: Vec<String>,
    pub concepts: Vec<String>,
    pub co_change_commits: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoundaryLayersProjection {
    pub from: Option<usize>,
    pub to: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoundaryPatternsProjection {
    pub kinds: Vec<WorkspaceBoundaryPatternKind>,
    pub pattern_id: Option<String>,
    pub strength: Option<WorkspacePatternEvidenceStrength>,
    pub coverage: Option<WorkspacePatternCoverage>,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoundaryConceptsPerImportSite {
    pub value: Option<f64>,
    pub concepts: usize,
    pub import_sites: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoundaryRatiosProjection {
    pub concepts_per_import_site: BoundaryConceptsPerImportSite,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoundaryStructureProjection {
    pub in_package_graph: bool,
    pub severed_pairs: Option<usize>,
    pub alternative_routes: Option<usize>,
    pub weak_bridge: bool,
    pub seam: bool,
    pub betweenness: Option<f64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoundaryUsageCounts {
    pub type_only_symbols: usize,
    pub value_only_symbols: usize,
    pub both_symbols: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoundaryVolumeProjection {
    pub module_edges: usize,
    pub import_sites: usize,
    pub references: Option<usize>,
    pub distinct_symbols: usize,
    pub package_public_symbols: Option<usize>,
    pub surface_coverage: Option<f64>,
    pub usage: BoundaryUsageCounts,
    pub breadth: WorkspaceBoundaryBreadth,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceBoundaryProjection {
    pub boundary_id: String,
    pub cautions: Vec<WorkspaceLimitationProjection>,
    pub concepts: BoundaryConceptsProjection,
    pub coverage: ProjectionCoverage,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evidence_refs: Option<Vec<ProjectionEvidenceRef>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evolution: Option<BoundaryEvolutionProjection>,
    pub from: String,
    pub layers: BoundaryLayersProjection,
    pub patterns: BoundaryPatternsProjection,
    pub ratios: BoundaryRatiosProjection,
    pub structure: BoundaryStructureProjection,
    pub to: String,
    pub verified: bool,
    pub volume: BoundaryVolumeProjection,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspacePatternProjection {
    pub boundaries: Vec<String>,
    pub cautions: Vec<WorkspaceLimitationProjection>,
    pub concept_count: usize,
    pub concepts: Vec<String>,
    pub coverage: WorkspacePatternCoverage,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evidence_refs: Option<Vec<ProjectionEvidenceRef>>,
    pub family: WorkspacePatternFamily,
    pub id: String,
    pub insight: ProjectionInsight,
    pub kinds: Vec<String>,
    pub packages: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reviews: Option<WorkspaceReviewContextProjection>,
    pub strength: WorkspacePatternEvidenceStrength,
    pub structure: BTreeMap<String, serde_json::Value>,
}
