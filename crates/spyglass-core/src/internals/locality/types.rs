use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::internals::topology::{InternalDistribution, InternalPackageRef, SymbolKind};

pub const SYMBOL_LOCALITY_SCHEMA_VERSION: u32 = 1;

crate::wire_enum! {
    pub enum ArchitecturalScopeKind {
        Module = "module",
        Directory = "directory",
        Region = "region",
        Package = "package",
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchitecturalScope {
    pub id: String,
    pub kind: ArchitecturalScopeKind,
    pub modules: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent: Option<String>,
    pub path: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchitecturalScopeRef {
    pub id: String,
    pub kind: ArchitecturalScopeKind,
    pub path: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalityShare {
    pub binding_occurrences: usize,
    pub binding_share: f64,
    pub id: String,
    pub import_site_share: f64,
    pub import_sites: usize,
    pub modules: usize,
    pub share: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegionShare {
    pub binding_occurrences: usize,
    pub binding_share: f64,
    pub id: String,
    pub import_site_share: f64,
    pub import_sites: usize,
    pub modules: usize,
    pub share: f64,
    pub significant: bool,
}

crate::wire_enum! {
    ord
    pub enum SymbolDistributionShape {
        ModuleLocalized = "module-localized",
        DirectoryLocalized = "directory-localized",
        RegionLocalized = "region-localized",
        MultiRegion = "multi-region",
        PackageDistributed = "package-distributed",
    }
}

crate::wire_enum! {
    ord
    pub enum DeclarationPlacement {
        Aligned = "aligned",
        BroaderThanConsumers = "broader-than-consumers",
        NarrowerThanConsumers = "narrower-than-consumers",
        CrossRegion = "cross-region",
        CrossDirectory = "cross-directory",
        Split = "split",
        Distributed = "distributed",
        Unclear = "unclear",
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum DirectoryRelationship {
    Same,
    Ancestor,
    Descendant,
    Disjoint,
}

crate::wire_enum! {
    ord
    pub enum SymbolUsage {
        Type = "type",
        Value = "value",
        Both = "both",
    }
}

crate::wire_enum! {
    ord
    pub enum DeclarationShape {
        Behavior = "behavior",
        Contract = "contract",
        Value = "value",
    }
}

crate::wire_enum! {
    ord
    pub enum SymbolLocalityLimitation {
        SingleConsumer = "single-consumer",
        NamespaceMemberDerived = "namespace-member-derived",
        NamespaceBareUse = "namespace-bare-use",
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SymbolLocalityEvidence {
    Complete,
    Partial,
    Limited,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DominantBehaviorRegion {
    pub id: String,
    pub share: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SymbolBehaviorInfo {
    pub declaration_shape: DeclarationShape,
    pub declaration_functions: usize,
    pub consumer_statements: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dominant_behavior_region: Option<DominantBehaviorRegion>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agrees_with_usage: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommonDirectoryInfo {
    pub path: String,
    pub depth: usize,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SymbolConsumersInfo {
    pub modules: usize,
    pub directories: usize,
    pub regions: usize,
    pub import_sites: usize,
    pub namespace_sites: usize,
    pub binding_occurrences: usize,
    pub mediated: usize,
    pub type_only: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SymbolDeclarationInfo {
    pub module: String,
    pub directory: String,
    pub region: String,
    pub depth: usize,
    pub scope: ArchitecturalScopeRef,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SymbolSeamsInfo {
    pub crossed: Vec<String>,
    pub cross_region_consumers: usize,
    pub cross_region_share: f64,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LayerSpan {
    pub min: usize,
    pub max: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SymbolCycleInfo {
    pub id: String,
    pub consumer_share: f64,
    pub declaration_member: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SymbolStructureInfo {
    pub consumer_components: usize,
    pub layer_span: LayerSpan,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cycle: Option<SymbolCycleInfo>,
    pub bridge_consumer_share: f64,
    pub aggregator_consumer_share: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SymbolLocalityFinding {
    pub behavior: SymbolBehaviorInfo,
    pub common_directory: CommonDirectoryInfo,
    pub common_scope: ArchitecturalScopeRef,
    pub concept_seed: bool,
    pub consumer_modules: Vec<String>,
    pub consumers: SymbolConsumersInfo,
    pub declaration: SymbolDeclarationInfo,
    pub directory_relationship: DirectoryRelationship,
    pub distribution: SymbolDistributionShape,
    pub dominant_directory: LocalityShare,
    pub dominant_module: LocalityShare,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dominant_region: Option<RegionShare>,
    pub evidence: SymbolLocalityEvidence,
    pub exported: bool,
    pub kind: SymbolKind,
    pub limitations: Vec<SymbolLocalityLimitation>,
    pub name: String,
    pub package_public: bool,
    pub placement: DeclarationPlacement,
    pub regions: Vec<RegionShare>,
    pub seams: SymbolSeamsInfo,
    pub significant_regions: usize,
    pub structure: SymbolStructureInfo,
    pub symbol_id: String,
    pub top_region: RegionShare,
    pub usage: SymbolUsage,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SymbolLocalityDistributions {
    pub consumer_modules: InternalDistribution,
    pub consumer_directories: InternalDistribution,
    pub consumer_regions: InternalDistribution,
    pub top_region_share: InternalDistribution,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SymbolLocalitySummary {
    pub anonymous_default_exports: usize,
    pub bare_namespace_sites: usize,
    pub behavior_disagrees_with_usage: usize,
    pub by_declaration_shape: BTreeMap<DeclarationShape, usize>,
    pub by_distribution: BTreeMap<SymbolDistributionShape, usize>,
    pub by_placement: BTreeMap<DeclarationPlacement, usize>,
    pub by_usage: BTreeMap<SymbolUsage, usize>,
    pub concept_seeds: usize,
    pub cross_seam_symbols: usize,
    pub distributions: SymbolLocalityDistributions,
    pub limitations: BTreeMap<SymbolLocalityLimitation, usize>,
    pub package_public: usize,
    pub symbols: usize,
    pub unresolved_default_import_sites: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SymbolLocalityReportPolicy {
    pub common_scope: String,
    pub dominance_denominator: String,
    pub dominant_share_threshold: f64,
    pub minimum_consumers: usize,
    pub significant_share_threshold: f64,
    pub technical_roots: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SymbolLocalityReport {
    pub limitations: Vec<String>,
    pub package: InternalPackageRef,
    pub policy: SymbolLocalityReportPolicy,
    pub schema_version: u32,
    pub scopes: Vec<ArchitecturalScope>,
    pub summary: SymbolLocalitySummary,
    pub symbols: Vec<SymbolLocalityFinding>,
}
