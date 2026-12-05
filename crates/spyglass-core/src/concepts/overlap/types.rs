use rustc_hash::FxHashMap;
use serde::{Deserialize, Serialize};

use crate::concepts::distribution::{CouplingContext, StaticPathRelation};
use crate::concepts::inventory::ConceptSeedKind;

pub const GENERIC_TOKENS: &[&str] = &[
    "record", "data", "info", "options", "config", "input", "output", "result", "model", "dto",
    "entity", "type", "props", "state", "params", "context", "error", "event", "item", "view",
];

pub const COMMON_PROPERTY_NAMES: &[&str] = &[
    "id",
    "name",
    "type",
    "value",
    "status",
    "kind",
    "key",
    "label",
    "title",
    "description",
    "className",
    "children",
    "disabled",
    "style",
    "onChange",
    "onClick",
];

pub const ERROR_BASE_NAMES: &[&str] = &["name", "message", "stack", "cause"];

pub const CONVERSION_WRAPPERS: &[&str] =
    &["Promise", "Array", "ReadonlyArray", "Readonly", "Partial"];

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptOverlapPolicy {
    pub generic_tokens: Vec<String>,
    pub name_min_jaccard: f64,
    pub common_property_names: Vec<String>,
    pub error_base_names: Vec<String>,
    pub properties_min_shared: usize,
    pub properties_min_jaccard: f64,
    pub max_index_fanout: usize,
    pub conversion_wrappers: Vec<String>,
    pub shapes_min_shared_properties: usize,
    pub shapes_near_equivalent_min_jaccard: f64,
    pub shapes_projection_min_subset_share: f64,
    pub min_evidence_dimensions: usize,
    pub report_top_candidates: usize,
}

impl Default for ConceptOverlapPolicy {
    fn default() -> Self {
        Self {
            generic_tokens: GENERIC_TOKENS.iter().map(|&s| s.to_string()).collect(),
            name_min_jaccard: 0.5,
            common_property_names: COMMON_PROPERTY_NAMES
                .iter()
                .map(|&s| s.to_string())
                .collect(),
            error_base_names: ERROR_BASE_NAMES.iter().map(|&s| s.to_string()).collect(),
            properties_min_shared: 3,
            properties_min_jaccard: 0.5,
            max_index_fanout: 40,
            conversion_wrappers: CONVERSION_WRAPPERS.iter().map(|&s| s.to_string()).collect(),
            shapes_min_shared_properties: 3,
            shapes_near_equivalent_min_jaccard: 0.8,
            shapes_projection_min_subset_share: 0.8,
            min_evidence_dimensions: 2,
            report_top_candidates: 10,
        }
    }
}

crate::wire_enum! {

    #[derive(PartialOrd, Ord)]
    pub enum ConceptOverlapDimension {
        Name = "name",
        Structure = "structure",
        Usage = "usage",
        Conversion = "conversion",
        Distribution = "distribution",
        Temporal = "temporal",
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ConceptOverlapEvidenceKind {
    NameTokenOverlap,
    PropertyOverlap,
    Assignability,
    Conversion,
    SharedConsumer,
    DistributionOverlap,
    TemporalCoupling,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ConceptOverlapEvidenceValue {
    Int(usize),
    Float(f64),
    String(String),
    Bool(bool),
    Strings(Vec<String>),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptOverlapEvidence {
    pub dimension: ConceptOverlapDimension,
    pub kind: ConceptOverlapEvidenceKind,
    pub value: ConceptOverlapEvidenceValue,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptIdentity {
    pub file: String,
    pub id: String,
    pub in_target: bool,
    pub kind: ConceptSeedKind,
    pub name: String,
    pub package: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptNameAffinity {
    pub jaccard: f64,
    pub shared_tokens: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptPropertyOverlap {
    pub base_shared: Vec<String>,
    pub compatible_shared: Vec<String>,
    pub jaccard: f64,
    pub left_only: Vec<String>,
    pub right_only: Vec<String>,
    pub shared: Vec<String>,
    pub shared_over_left: f64,
    pub shared_over_right: f64,
}

crate::wire_enum! {
    pub enum ConceptAssignability {
        LeftToRight = "left-to-right",
        RightToLeft = "right-to-left",
        Both = "both",
        Neither = "neither",
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptConversion {
    pub file: String,
    pub from: String,
    pub function: String,
    pub to: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptOverlapUsageContext {
    pub shared_consumers: Vec<String>,
    pub shared_modules: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptOverlapDistributionContext {
    pub package_jaccard: f64,
    pub shared_modules: Vec<String>,
    pub shared_packages: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptOverlapTemporalContext {
    pub co_change_commits: usize,
    pub context: CouplingContext,
    pub jaccard: f64,
    pub left_conditional: f64,
    pub right_conditional: f64,
    pub static_path: StaticPathRelation,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ConceptOverlapShape {
    NearEquivalent,
    ProjectionLike,
    ConversionPair,
    StructurallyOverlapping,
}

#[derive(Debug, Clone, PartialEq)]
pub struct OverlapFacts {
    pub assignability: Option<ConceptAssignability>,
    pub conversions: Vec<ConceptConversion>,
    pub distribution_context: Option<ConceptOverlapDistributionContext>,
    pub left: ConceptIdentity,
    pub name: Option<ConceptNameAffinity>,
    pub right: ConceptIdentity,
    pub structure: Option<ConceptPropertyOverlap>,
    pub temporal_context: Option<ConceptOverlapTemporalContext>,
    pub usage: Option<ConceptOverlapUsageContext>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptOverlapCandidate {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub assignability: Option<ConceptAssignability>,
    pub bidirectional_conversion: bool,
    pub conversions: Vec<ConceptConversion>,
    pub cross_package: bool,
    pub dimensions: Vec<ConceptOverlapDimension>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub distribution_context: Option<ConceptOverlapDistributionContext>,
    pub evidence: Vec<ConceptOverlapEvidence>,
    pub left: ConceptIdentity,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<ConceptNameAffinity>,
    pub right: ConceptIdentity,
    pub shapes: Vec<ConceptOverlapShape>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub structure: Option<ConceptPropertyOverlap>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub temporal_context: Option<ConceptOverlapTemporalContext>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<ConceptOverlapUsageContext>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairsGenerated {
    pub name: usize,
    pub property: usize,
    pub conversion: usize,
    pub temporal: usize,
    pub total: usize,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptOverlapGeneration {
    pub candidates: usize,
    pub indexed_declarations: usize,
    pub pairs_compared: usize,
    pub pairs_generated: PairsGenerated,
    pub seeds: usize,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptOverlapSummary {
    pub bidirectional_conversion_pairs: usize,
    pub candidates: usize,
    pub conversion_pairs: usize,
    pub cross_package_candidates: usize,
    pub near_equivalent: usize,
    pub projection_like: usize,
    pub structurally_overlapping: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptOverlapReport {
    pub candidates: Vec<ConceptOverlapCandidate>,
    pub generation: ConceptOverlapGeneration,
    pub summary: ConceptOverlapSummary,
    pub target: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OverlapDeclarationInput {
    pub declaration_key: String,
    pub file: String,
    pub id: String,
    pub kind: ConceptSeedKind,
    pub name: String,
    pub package: String,
    pub seed_of_packages: Vec<String>,
    pub syntax_properties: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OverlapConversionInput {
    pub file: String,
    pub from_id: String,
    pub from_key: String,
    pub function: String,
    pub to_id: String,
    pub to_key: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OverlapPairStructuralInput {
    pub left_key: String,
    pub right_key: String,
    pub assignability: Option<ConceptAssignability>,
    pub has_structure: bool,
    pub left_data_like: bool,
    pub right_data_like: bool,
    pub left_error_like: bool,
    pub right_error_like: bool,
    pub left_property_count: usize,
    pub right_property_count: usize,
    pub shared_properties: Vec<String>,
    pub compatible_shared_properties: Vec<String>,
    pub left_only_properties: Vec<String>,
    pub right_only_properties: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProposedOverlapPair {
    pub left_key: String,
    pub right_key: String,
    pub left: ConceptIdentity,
    pub right: ConceptIdentity,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OverlapPairPlan {
    pub target: String,
    pub indexed_declarations: usize,
    pub seeds: usize,
    pub pairs_generated: PairsGenerated,
    pub pairs: Vec<ProposedOverlapPair>,
    pub conversion_index: FxHashMap<String, FxHashMap<String, Vec<ConceptConversion>>>,
}
