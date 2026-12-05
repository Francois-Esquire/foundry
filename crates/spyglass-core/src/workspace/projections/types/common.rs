use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::workspace::graph::WorkspaceGraphCertainty;
use crate::workspace::patterns::{
    WorkspacePatternCoverage, WorkspacePatternEvidenceStrength, WorkspaceReviewContext,
};

pub const WORKSPACE_PROJECTION_SCHEMA_VERSION: u32 = 1;

crate::wire_enum! {
    pub enum WorkspaceProjectionScope {
        Workspace = "workspace",
        Package = "package",
        Concept = "concept",
        Boundary = "boundary",
        Pattern = "pattern",
    }
}

crate::wire_enum! {
    #[derive(PartialOrd, Ord)]
    pub enum ProjectionEntityKind {
        Package = "package",
        Module = "module",
        Concept = "concept",
        Boundary = "boundary",
        Pattern = "pattern",
        Review = "review",
        Scenario = "scenario",
        Finding = "finding",
        Coupling = "coupling",
        Overlap = "overlap",
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ProjectionEvidenceSource {
    Workspace,
    Graph,
    Concept,
    Pattern,
    V8Review,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectionEvidenceRef {
    pub entity_ids: Vec<String>,
    pub kind: String,
    pub source: ProjectionEvidenceSource,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ProjectionDetail {
    Summary,
    #[default]
    Standard,
    Evidence,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectionCoverage {
    pub certainty: WorkspaceGraphCertainty,
    pub missing_packages: Vec<String>,
    pub packages_analyzed: usize,
    pub packages_known: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectionInsightSupport {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub count: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entity_ids: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectionInsight {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<Vec<String>>,
    pub evidence_refs: Vec<ProjectionEvidenceRef>,
    pub headline: String,
    pub support: ProjectionInsightSupport,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceLimitationProjection {
    pub detail: String,
    pub entities: Vec<String>,
    pub kind: String,
    pub scope: WorkspaceProjectionScope,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum WorkspacePatternFamily {
    PackageRole,
    PackagePair,
    Boundary,
    Concept,
    Evolutionary,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspacePatternIndexEntry {
    pub boundaries: Vec<String>,
    pub concept_count: usize,
    pub concepts: Vec<String>,
    pub coverage: WorkspacePatternCoverage,
    pub family: WorkspacePatternFamily,
    pub id: String,
    pub kinds: Vec<String>,
    pub packages: Vec<String>,
    pub source_id: String,
    pub strength: WorkspacePatternEvidenceStrength,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceQueryEntity {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub aliases: Option<Vec<String>>,
    pub id: String,
    pub kind: ProjectionEntityKind,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub package: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceProjectionIndex {
    pub boundaries_by_package: BTreeMap<String, Vec<String>>,
    pub concepts_by_package: BTreeMap<String, Vec<String>>,
    pub entities: Vec<WorkspaceQueryEntity>,
    pub gravity_center_by_finding: BTreeMap<String, String>,
    pub patterns: Vec<WorkspacePatternIndexEntry>,
    pub patterns_by_boundary: BTreeMap<String, Vec<String>>,
    pub patterns_by_concept: BTreeMap<String, Vec<String>>,
    pub patterns_by_package: BTreeMap<String, Vec<String>>,
}

pub type WorkspaceReviewContextProjection = WorkspaceReviewContext;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectionShare {
    pub count: Option<usize>,
    pub package: String,
    pub share: Option<f64>,
    pub total: usize,
}
