use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::hash::sha256_prefix12;
use crate::internals::locality::LayerSpan;
use crate::internals::topology::{
    ConceptRelationshipKind, InternalModuleRole, InternalPackageRef, SymbolKind,
};

pub const INTERNAL_RESPONSIBILITY_SCHEMA_VERSION: u32 = 1;
pub const DEFAULT_RESPONSIBILITIES_TOP_MODULES: usize = 3;
pub const DEFAULT_RESPONSIBILITIES_TOP_SYMBOLS: usize = 3;

pub(super) const CONNECTOR_ROLES: [InternalModuleRole; 3] = [
    InternalModuleRole::Aggregator,
    InternalModuleRole::HighFanIn,
    InternalModuleRole::HighFanOut,
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ResponsibilityEvidenceKind {
    Path,
    Dependency,
    Cycle,
    Concept,
    Behavior,
    SymbolFlow,
    Seam,
}

crate::wire_enum! {
    ord
    pub enum ResponsibilityJoinReason {
        ConceptFlow = "concept-flow",
        DirectoryDependency = "directory-dependency",
        DirectoryFallback = "directory-fallback",
    }
}

crate::wire_enum! {
    ord
    pub enum ResponsibilityAmbiguityReason {
        Aggregator = "aggregator",
        DistributedPrimitive = "distributed-primitive",
        WideDependent = "wide-dependent",
        Bridge = "bridge",
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ResponsibilityUnitKind {
    Cycle,
    Module,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResponsibilityUnit {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cycle: Option<String>,
    pub id: String,
    pub kind: ResponsibilityUnitKind,
    pub modules: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResponsibilityJoin {
    pub left: String,
    pub reasons: Vec<ResponsibilityJoinReason>,
    pub right: String,
    pub symbols: Vec<String>,
}

crate::wire_enum! {
    ord
    pub enum ResponsibilityPathAgreement {
        MatchesPathRegion = "matches-path-region",
        WithinPathRegion = "within-path-region",
        SpansPathRegions = "spans-path-regions",
    }
}

crate::wire_enum! {
    ord
    pub enum ResponsibilityLabelBasis {
        Directory = "directory",
        Concept = "concept",
        Module = "module",
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResponsibilityConceptEntry {
    pub concept_id: String,
    pub modules: usize,
    pub name: String,
    pub relationships: Vec<ConceptRelationshipKind>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DominantBehaviorModule {
    pub module: String,
    pub statements: usize,
    pub share: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResponsibilityBehaviorInfo {
    pub mass: usize,
    pub bearing_modules: usize,
    pub dominant_modules: Vec<DominantBehaviorModule>,
    pub concept_owned_mass: usize,
    pub concept_owners: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResponsibilityConceptsInfo {
    pub declared: Vec<ResponsibilityConceptEntry>,
    pub referenced: Vec<ResponsibilityConceptEntry>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResponsibilityConstructionInfo {
    pub joins: Vec<ResponsibilityJoin>,
    pub joins_by_reason: BTreeMap<ResponsibilityJoinReason, usize>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DominantDirectoryInfo {
    pub id: String,
    pub modules: usize,
    pub share: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResponsibilityPathInfo {
    pub directories: Vec<String>,
    pub path_regions: Vec<String>,
    pub dominant_directory: DominantDirectoryInfo,
    pub agreement: ResponsibilityPathAgreement,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResponsibilitySymbolsInfo {
    pub declared: usize,
    pub local: usize,
    pub crossing: usize,
    pub consumed_from_outside: usize,
    pub distributed_consumed: usize,
    pub behavior_disagrees_with_usage: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResponsibilityTopologyInfo {
    pub internal_edges: usize,
    pub inbound_edges: usize,
    pub outbound_edges: usize,
    pub cycles: Vec<String>,
    pub layer_span: LayerSpan,
    pub dependency_sources: usize,
    pub dependency_sinks: usize,
    pub roles: BTreeMap<InternalModuleRole, usize>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResponsibilityRegion {
    pub attached: Vec<String>,
    pub behavior: ResponsibilityBehaviorInfo,
    pub concepts: ResponsibilityConceptsInfo,
    pub construction: ResponsibilityConstructionInfo,
    pub evidence: Vec<ResponsibilityEvidenceKind>,
    pub id: String,
    pub label: String,
    pub label_basis: ResponsibilityLabelBasis,
    pub modules: Vec<String>,
    pub path: ResponsibilityPathInfo,
    pub symbols: ResponsibilitySymbolsInfo,
    pub topology: ResponsibilityTopologyInfo,
    pub units: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DominantRelationshipSymbol {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub symbol_id: Option<String>,
    pub import_sites: usize,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RelationshipPathRegions {
    pub within: usize,
    pub across: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResponsibilityRelationship {
    pub concepts: Vec<String>,
    pub dominant_symbols: Vec<DominantRelationshipSymbol>,
    pub from: String,
    pub import_sites: usize,
    pub mediated_edges: usize,
    pub module_edges: usize,
    pub path_regions: RelationshipPathRegions,
    pub source_modules: Vec<String>,
    pub symbol_flow: usize,
    pub target_modules: Vec<String>,
    pub to: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResponsibilityCandidate {
    pub edges: usize,
    pub localized_symbols: usize,
    pub region: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResponsibilityAmbiguity {
    pub candidates: Vec<ResponsibilityCandidate>,
    pub module: String,
    pub reason: ResponsibilityAmbiguityReason,
    pub roles: Vec<InternalModuleRole>,
}

crate::wire_enum! {
    ord
    pub enum ResponsibilityModuleStatus {
        Assigned = "assigned",
        Attached = "attached",
        Unresolved = "unresolved",
    }
}

crate::wire_enum! {
    ord
    pub enum ResponsibilityAffinityKind {
        Concept = "concept",
        Dependency = "dependency",
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResponsibilityAffinity {
    pub edges: usize,
    pub kinds: Vec<ResponsibilityAffinityKind>,
    pub region: String,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModuleConceptCounts {
    pub declared: usize,
    pub participating: usize,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModuleLocalizedSymbolCounts {
    pub declared: usize,
    pub consumed: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResponsibilityModuleEvidence {
    pub affinities: Vec<ResponsibilityAffinity>,
    pub behavior_mass: usize,
    pub concepts: ModuleConceptCounts,
    pub connector: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cycle: Option<String>,
    pub directory: String,
    pub localized_symbols: ModuleLocalizedSymbolCounts,
    pub module: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path_agrees_with_region: Option<bool>,
    pub path_region: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub region: Option<String>,
    pub roles: Vec<InternalModuleRole>,
    pub status: ResponsibilityModuleStatus,
    pub unit: String,
}

crate::wire_enum! {
    ord
    pub enum ResponsibilitySymbolLocality {
        ResponsibilityLocal = "responsibility-local",
        ResponsibilityCrossing = "responsibility-crossing",
        Unplaced = "unplaced",
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResponsibilitySymbolContext {
    pub concept_seed: bool,
    pub consumer_modules: usize,
    pub consumer_regions: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub declaration_region: Option<String>,
    pub kind: SymbolKind,
    pub locality: ResponsibilitySymbolLocality,
    pub name: String,
    pub symbol_id: String,
    pub unresolved_consumers: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResponsibilityPathSeamComparison {
    pub across_responsibilities: usize,
    pub from: String,
    pub module_edges: usize,
    pub to: String,
    pub unresolved: usize,
    pub within_responsibility: usize,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResponsibilityBehaviorMassSummary {
    pub total: usize,
    pub top_region_share: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InternalResponsibilitySummary {
    pub assigned_modules: usize,
    pub attached_modules: usize,
    pub behavior_bearing_regions: usize,
    pub behavior_light_regions: usize,
    pub behavior_mass: ResponsibilityBehaviorMassSummary,
    pub by_label_basis: BTreeMap<ResponsibilityLabelBasis, usize>,
    pub by_path_agreement: BTreeMap<ResponsibilityPathAgreement, usize>,
    pub connectors: usize,
    pub cycle_units: usize,
    pub joins_by_reason: BTreeMap<ResponsibilityJoinReason, usize>,
    pub largest_region: usize,
    pub multi_module_regions: usize,
    pub path_regions_split: usize,
    pub path_seams_collapsed: usize,
    pub primary_modules: usize,
    pub region_cycles: usize,
    pub regions: usize,
    pub regions_with_declared_concepts: usize,
    pub regions_without_concepts: usize,
    pub regions_with_several_concepts: usize,
    pub relationships: usize,
    pub relationships_hidden_in_path_regions: usize,
    pub responsibilities_spanning_directories: usize,
    pub responsibilities_spanning_paths: usize,
    pub single_module_regions: usize,
    pub symbols: BTreeMap<ResponsibilitySymbolLocality, usize>,
    pub units: usize,
    pub unresolved_by_reason: BTreeMap<ResponsibilityAmbiguityReason, usize>,
    pub unresolved_modules: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InternalResponsibilityReportPolicy {
    pub attachment: String,
    pub bridge: String,
    pub connector_roles: Vec<InternalModuleRole>,
    pub identity: String,
    pub joins: BTreeMap<ResponsibilityJoinReason, String>,
    pub label: String,
    pub localized_symbol: String,
    pub localized_symbol_cutoff: usize,
    pub order: String,
    pub technical_roots: Vec<String>,
    pub unit: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InternalResponsibilityReport {
    pub limitations: Vec<String>,
    pub modules: Vec<ResponsibilityModuleEvidence>,
    pub package: InternalPackageRef,
    pub path_seams: Vec<ResponsibilityPathSeamComparison>,
    pub policy: InternalResponsibilityReportPolicy,
    pub region_cycles: Vec<Vec<String>>,
    pub regions: Vec<ResponsibilityRegion>,
    pub relationships: Vec<ResponsibilityRelationship>,
    pub schema_version: u32,
    pub summary: InternalResponsibilitySummary,
    pub symbols: Vec<ResponsibilitySymbolContext>,
    pub units: Vec<ResponsibilityUnit>,
    pub unresolved: Vec<ResponsibilityAmbiguity>,
}

#[must_use]
pub fn responsibility_id(modules: &[String]) -> String {
    let joined = modules.join("\n");
    format!("responsibility:{}", sha256_prefix12(joined.as_bytes()))
}
