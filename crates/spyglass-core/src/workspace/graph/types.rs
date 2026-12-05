use serde::{Deserialize, Serialize};

use crate::discovery::ModuleRole;

crate::wire_enum! {
    pub enum PackageGraphRole {
        Isolated = "isolated",
        Source = "source",
        Sink = "sink",
        Intermediate = "intermediate",
    }
}

pub type WorkspacePackageGraphRole = PackageGraphRole;

crate::wire_enum! {
    pub enum WorkspaceGraphCertainty {
        Complete = "complete",
        Partial = "partial",
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceComponent {
    pub id: String,
    pub nodes: Vec<String>,
    pub size: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceStrongComponent {
    pub id: String,
    pub nodes: Vec<String>,
    pub size: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceTopology {
    pub articulation_packages: Vec<String>,
    pub connected_components: usize,
    pub module_connected_components: usize,
    pub module_density: Option<f64>,
    pub module_edges: usize,
    pub module_nodes: usize,
    pub module_sinks: Vec<String>,
    pub module_sources: Vec<String>,
    pub package_components: Vec<WorkspaceComponent>,
    pub package_density: Option<f64>,
    pub package_edges: usize,
    pub package_isolated: Vec<String>,
    pub package_nodes: usize,
    pub package_sinks: Vec<String>,
    pub package_sources: Vec<String>,
    pub usage_only_edges: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceNodeDepth {
    pub upstream: usize,
    pub downstream: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceNodeDirect {
    pub fan_in: usize,
    pub fan_out: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceNodeReach {
    pub dependent_share: f64,
    pub dependency_share: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceNodeTransitive {
    pub dependents: usize,
    pub dependencies: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceNodeGraphFacts {
    pub component: String,
    pub cycle: bool,
    pub depth: WorkspaceNodeDepth,
    pub direct: WorkspaceNodeDirect,
    pub layer: usize,
    pub reach: WorkspaceNodeReach,
    pub strong_component: Option<String>,
    pub transitive: WorkspaceNodeTransitive,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspacePackageGraphAnalysis {
    pub analyzed: bool,
    pub anchored: bool,
    pub articulation: bool,
    pub betweenness: f64,
    pub component: String,
    pub cycle: bool,
    pub depth: WorkspaceNodeDepth,
    pub direct: WorkspaceNodeDirect,
    pub layer: usize,
    pub package: String,
    pub reach: WorkspaceNodeReach,
    pub role: PackageGraphRole,
    pub strong_component: Option<String>,
    pub transitive: WorkspaceNodeTransitive,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceModuleGraphAnalysis {
    pub component: String,
    pub cycle: bool,
    pub depth: WorkspaceNodeDepth,
    pub direct: WorkspaceNodeDirect,
    pub layer: usize,
    pub module: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub package: Option<String>,
    pub reach: WorkspaceNodeReach,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<ModuleRole>,
    pub strong_component: Option<String>,
    pub transitive: WorkspaceNodeTransitive,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceEdgeWeights {
    pub distinct_symbols: Option<usize>,
    pub import_sites: Option<usize>,
    pub module_edges: usize,
    pub references: Option<usize>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceEdgeSeparation {
    pub from: usize,
    pub to: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspacePackageGraphEdge {
    pub alternative_routes: usize,
    pub betweenness: f64,
    pub from: String,
    pub id: String,
    pub separates: Option<WorkspaceEdgeSeparation>,
    pub severed_pairs: usize,
    pub to: String,
    pub verified: bool,
    pub weak_bridge: bool,
    pub weights: WorkspaceEdgeWeights,
}

crate::wire_enum! {
    pub enum WorkspaceGraphEvidenceKind {
        DependencyEdge = "dependency-edge",
        Boundary = "boundary",
        Reachability = "reachability",
        ShortestPath = "shortest-path",
        Component = "component",
        Cycle = "cycle",
        Anchor = "anchor",
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceGraphEvidence {
    pub entities: Vec<String>,
    pub kind: WorkspaceGraphEvidenceKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceGraphSeam {
    pub alternative_paths: Option<usize>,
    pub anchored: Vec<String>,
    pub boundary: String,
    pub bridge_strength: Option<f64>,
    pub downstream_packages: usize,
    pub evidence: Vec<WorkspaceGraphEvidence>,
    pub from: String,
    pub id: String,
    pub severed_pairs: usize,
    pub to: String,
    pub upstream_packages: usize,
    pub weak_bridge: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceCorridor {
    pub destination_packages: Vec<String>,
    pub evidence: Vec<WorkspaceGraphEvidence>,
    pub id: String,
    pub length: usize,
    pub packages: Vec<String>,
    pub source_packages: Vec<String>,
    pub support: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceRankedNode {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<ModuleRole>,
    pub value: f64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceGraphCenters {
    pub bridge_packages: Vec<WorkspaceRankedNode>,
    pub high_dependency_reach_packages: Vec<WorkspaceRankedNode>,
    pub high_dependent_reach_packages: Vec<WorkspaceRankedNode>,
    pub high_fan_in_modules: Vec<WorkspaceRankedNode>,
    pub high_fan_in_packages: Vec<WorkspaceRankedNode>,
    pub high_fan_out_packages: Vec<WorkspaceRankedNode>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceLayer {
    pub index: usize,
    pub nodes: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceLayerAnalysis {
    pub max_module_depth: usize,
    pub max_package_depth: usize,
    pub module_layers: Vec<WorkspaceLayer>,
    pub package_layers: Vec<WorkspaceLayer>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceCycleAnalysis {
    pub largest_module_cycle: usize,
    pub module_cycles: usize,
    pub module_strong_components: Vec<WorkspaceStrongComponent>,
    pub package_cycles: usize,
    pub package_strong_components: Vec<WorkspaceStrongComponent>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceReachabilitySummary {
    pub longest_module_chains: Vec<Vec<String>>,
    pub longest_package_chains: Vec<Vec<String>>,
    pub module_pairs_reachable: usize,
    pub module_pairs_unreachable: usize,
    pub package_pairs_reachable: usize,
    pub package_pairs_unreachable: usize,
}

crate::wire_enum! {
    pub enum WorkspaceGraphCautionKind {
        PartialCoverage = "partial-coverage",
        ModuleGraphCrossPackageOnly = "module-graph-cross-package-only",
        UsageOnlyEdges = "usage-only-edges",
        CorridorEnumerationCapped = "corridor-enumeration-capped",
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceGraphCaution {
    pub detail: String,
    pub entities: Vec<String>,
    pub kind: WorkspaceGraphCautionKind,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceGraphPopulation {
    pub modules: usize,
    pub packages: usize,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceGraphSummary {
    pub components: usize,
    pub corridors: usize,
    pub cycles: usize,
    pub max_module_depth: usize,
    pub max_package_depth: usize,
    pub package_edges: usize,
    pub packages: usize,
    pub seams: usize,
    pub sinks: usize,
    pub sources: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceGraphAnalysis {
    pub cautions: Vec<WorkspaceGraphCaution>,
    pub centers: WorkspaceGraphCenters,
    pub certainty: WorkspaceGraphCertainty,
    pub corridors: Vec<WorkspaceCorridor>,
    pub cycles: WorkspaceCycleAnalysis,
    pub edges: Vec<WorkspacePackageGraphEdge>,
    pub layers: WorkspaceLayerAnalysis,
    pub modules: Vec<WorkspaceModuleGraphAnalysis>,
    pub packages: Vec<WorkspacePackageGraphAnalysis>,
    pub population: WorkspaceGraphPopulation,
    pub reachability: WorkspaceReachabilitySummary,
    pub seams: Vec<WorkspaceGraphSeam>,
    pub summary: WorkspaceGraphSummary,
    pub topology: WorkspaceTopology,
}
