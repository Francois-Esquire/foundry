use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::discovery::{FileKind, ModuleRole};
use crate::ordering::nearest_rank_usize;

pub const INTERNAL_PACKAGE_TOPOLOGY_SCHEMA_VERSION: u32 = 2;
pub const DEFAULT_TOPOLOGY_TOP_SYMBOLS: usize = 8;

pub(super) const ALL_FILE_KINDS: [FileKind; 5] = [
    FileKind::Source,
    FileKind::Test,
    FileKind::Story,
    FileKind::Config,
    FileKind::Other,
];

crate::wire_enum! {
    ord
    pub enum InternalModuleRole {
        Isolated = "isolated",
        DependencySource = "dependency-source",
        DependencySink = "dependency-sink",
        HighFanIn = "high-fan-in",
        HighFanOut = "high-fan-out",
        Aggregator = "aggregator",
        Bridge = "bridge",
        Satellite = "satellite",
        CycleMember = "cycle-member",
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum InternalEdgeLocality {
    SameDirectory,
    SameRegion,
    CrossRegion,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InternalEdgeSymbol {
    pub binding_occurrences: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub declaration_module: Option<String>,
    pub import_sites: usize,
    pub mediated: bool,
    pub name: String,
    pub namespace_sites: usize,
    pub re_export_sites: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub symbol_id: Option<String>,
    pub type_only_sites: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InternalModuleEdge {
    pub binding_occurrences: usize,
    pub distance: usize,
    pub import_sites: usize,
    pub locality: InternalEdgeLocality,
    pub namespace_sites: usize,
    pub primary: bool,
    pub re_export_sites: usize,
    pub side_effect_sites: usize,
    pub source: String,
    pub symbols: Vec<InternalEdgeSymbol>,
    pub target: String,
    pub type_only_sites: usize,
    pub value_sites: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InternalModuleNode {
    pub consumed_symbols: usize,
    pub context_fan_in: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cycle: Option<String>,
    pub declared_symbols: usize,
    pub directory: String,
    pub exported_symbols: usize,
    pub external_fan_out: usize,
    pub fan_in: usize,
    pub fan_out: usize,
    pub file_kind: FileKind,
    pub id: String,
    pub incoming_import_sites: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub layer: Option<usize>,
    pub outgoing_import_sites: usize,
    pub primary: bool,
    pub provided_symbols: usize,
    pub region: String,
    pub symbol_consumers: usize,
    pub syntactic_role: ModuleRole,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InternalDirectoryNode {
    pub child_directories: Vec<String>,
    pub depth: usize,
    pub descendant_modules: usize,
    pub direct_modules: Vec<String>,
    pub id: String,
    pub incoming_edges: usize,
    pub internal_edges: usize,
    pub outgoing_edges: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent: Option<String>,
    pub region: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InternalDirectoryEdge {
    pub from: String,
    pub import_sites: usize,
    pub module_edges: usize,
    pub source_modules: usize,
    pub symbols: usize,
    pub target_modules: usize,
    pub to: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InternalRegionNode {
    pub directories: usize,
    pub id: String,
    pub inbound_modules: usize,
    pub incoming_edges: usize,
    pub internal_edges: usize,
    pub modules: usize,
    pub outbound_modules: usize,
    pub outgoing_edges: usize,
    pub primary_modules: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InternalSeamParticipant {
    pub module: String,
    pub module_edges: usize,
    pub share: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InternalSeamSymbol {
    pub import_sites: usize,
    pub name: String,
    pub share: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InternalSeam {
    pub aggregator_target_share: f64,
    pub binding_occurrences: usize,
    pub from: String,
    pub import_sites: usize,
    pub module_edges: usize,
    pub source_modules: Vec<String>,
    pub source_participation: f64,
    pub symbol_flow: usize,
    pub target_modules: Vec<String>,
    pub target_participation: f64,
    pub to: String,
    pub top_source: InternalSeamParticipant,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub top_symbol: Option<InternalSeamSymbol>,
    pub top_target: InternalSeamParticipant,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum InternalCycleScope {
    Directory,
    Region,
    CrossRegion,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InternalCycle {
    pub directories: Vec<String>,
    pub entry_edges: usize,
    pub exit_edges: usize,
    pub id: String,
    pub import_sites: usize,
    pub internal_edges: usize,
    pub modules: Vec<String>,
    pub regions: Vec<String>,
    pub scope: InternalCycleScope,
    pub symbol_flow: usize,
    pub top_symbols: Vec<InternalSeamSymbol>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InternalLayer {
    pub index: usize,
    pub modules: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InternalModuleRoleAssignment {
    pub module: String,
    pub roles: Vec<InternalModuleRole>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InternalSymbolConsumer {
    pub binding_occurrences: usize,
    pub import_sites: usize,
    pub module: String,
    pub namespace_sites: usize,
    pub type_only_sites: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub via: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InternalConsumedSymbol {
    pub binding_occurrences: usize,
    pub consumer_directories: Vec<String>,
    pub consumer_modules: usize,
    pub consumer_regions: Vec<String>,
    pub consumers: Vec<InternalSymbolConsumer>,
    pub declaration_module: String,
    pub declaration_region: String,
    pub exported: bool,
    pub import_sites: usize,
    pub name: String,
    pub namespace_sites: usize,
    pub symbol_id: String,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InternalDistribution {
    pub max: usize,
    pub median: usize,
    pub min: usize,
    pub p90: usize,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HighFanCutoff {
    pub fan_in: usize,
    pub fan_out: usize,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InternalTopologyDistributions {
    pub fan_in: InternalDistribution,
    pub fan_out: InternalDistribution,
    pub edge_symbols: InternalDistribution,
    pub directory_modules: InternalDistribution,
    pub seam_module_edges: InternalDistribution,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InternalTopologySummary {
    pub aggregators: usize,
    pub bridges: usize,
    pub context_edges_by_kind: BTreeMap<FileKind, usize>,
    pub cross_region_cycles: usize,
    pub cycle_members: usize,
    pub cycles: usize,
    pub dependency_sinks: usize,
    pub dependency_sources: usize,
    pub directories: usize,
    pub distributions: InternalTopologyDistributions,
    pub edges: usize,
    pub high_fan_cutoff: HighFanCutoff,
    pub high_fan_in: usize,
    pub high_fan_out: usize,
    pub isolated: usize,
    pub largest_cycle: usize,
    pub layers: usize,
    pub modules: usize,
    pub modules_by_kind: BTreeMap<FileKind, usize>,
    pub primary_edges: usize,
    pub primary_modules: usize,
    pub regions: usize,
    pub satellites: usize,
    pub seams: usize,
    pub self_imports: usize,
    pub weak_components: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InternalPackageRef {
    pub id: String,
    pub root: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InternalTopologyHighFanPolicy {
    pub percentile: f64,
    pub minimum: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InternalTopologyReportPolicy {
    pub high_fan: InternalTopologyHighFanPolicy,
    pub layer: String,
    pub primary_edge: String,
    pub structural_connectivity: String,
    pub technical_roots: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InternalPackageTopology {
    pub consumed_surface: Vec<InternalConsumedSymbol>,
    pub cycles: Vec<InternalCycle>,
    pub directories: Vec<InternalDirectoryNode>,
    pub directory_edges: Vec<InternalDirectoryEdge>,
    pub edges: Vec<InternalModuleEdge>,
    pub layers: Vec<InternalLayer>,
    pub modules: Vec<InternalModuleNode>,
    pub package: InternalPackageRef,
    pub policy: InternalTopologyReportPolicy,
    pub regions: Vec<InternalRegionNode>,
    pub roles: Vec<InternalModuleRoleAssignment>,
    pub schema_version: u32,
    pub seams: Vec<InternalSeam>,
    pub self_imports: Vec<String>,
    pub summary: InternalTopologySummary,
}

#[must_use]
pub(crate) fn internal_distribution(values: &[usize]) -> InternalDistribution {
    if values.is_empty() {
        return InternalDistribution::default();
    }
    let mut sorted = values.to_vec();
    sorted.sort_unstable();
    InternalDistribution {
        max: sorted.last().copied().unwrap_or(0),
        median: nearest_rank_usize(&sorted, 0.5),
        min: sorted.first().copied().unwrap_or(0),
        p90: nearest_rank_usize(&sorted, 0.9),
    }
}

#[must_use]
pub(crate) fn high_fan_cutoff(values: &[usize], minimum: usize, percentile: f64) -> Option<usize> {
    let mut connected: Vec<usize> = values.iter().copied().filter(|&v| v > 0).collect();
    if connected.is_empty() {
        return None;
    }
    connected.sort_unstable();
    Some(minimum.max(nearest_rank_usize(&connected, percentile)))
}
