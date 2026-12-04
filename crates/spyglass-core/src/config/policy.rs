use serde::{Deserialize, Serialize};

use crate::discovery::FileKind;

pub const ANALYSIS_POLICY_VERSION: u32 = 27;
pub const WORKSPACE_INTELLIGENCE_POLICY_VERSION: u32 = 2;

const HIGH_CONCENTRATION_SHARE: f64 = 0.8;
const BRANCH_HEAVY_CONTROL_FLOW: usize = 6;

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct AnalysisPolicy {
    pub extraction: ExtractionPolicy,
    pub dependency: DependencyPolicy,
    pub architectural_profiles: ArchitecturalProfilesPolicy,
    pub structural_pressure: StructuralPressurePolicy,
    pub opportunities: OpportunitiesPolicy,
    pub history: HistoryPolicy,
    pub churn: ChurnPolicy,
    pub hotspots: HotspotsPolicy,
    pub change_coupling: ChangeCouplingPolicy,
    pub change_radius: ChangeRadiusPolicy,
    pub evolutionary_pressure: EvolutionaryPressurePolicy,
    pub internal_topology: InternalTopologyPolicy,
    pub internal_locality: InternalLocalityPolicy,
    pub primitive_conventions: PrimitiveConventionsPolicy,
    pub composition_root: CompositionRootPolicy,
    pub workspace_graph: WorkspaceGraphPolicy,
    pub lenses: LensesPolicy,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ExtractionPolicy {
    pub count_logical_operators: bool,
    pub count_nullish_coalescing: bool,
    pub max_alias_hops: usize,
    pub max_reexport_chain_depth: usize,
    pub seed_kinds: Vec<String>,
    pub conversion_wrappers: Vec<String>,
}

impl Default for ExtractionPolicy {
    fn default() -> Self {
        Self {
            count_logical_operators: true,
            count_nullish_coalescing: false,
            max_alias_hops: 32,
            max_reexport_chain_depth: 16,
            seed_kinds: vec![
                "interface".into(),
                "class".into(),
                "type".into(),
                "enum".into(),
            ],
            conversion_wrappers: vec![
                "Promise".into(),
                "Array".into(),
                "ReadonlyArray".into(),
                "Readonly".into(),
                "Partial".into(),
            ],
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct DependencyPolicy {
    pub high_share: f64,
    pub distributed_max_share: f64,
    pub distributed_min_consumers: usize,
    pub high_fan_in: usize,
    pub high_fan_out: usize,
}

impl Default for DependencyPolicy {
    fn default() -> Self {
        Self {
            high_share: HIGH_CONCENTRATION_SHARE,
            distributed_max_share: 0.5,
            distributed_min_consumers: 3,
            high_fan_in: 4,
            high_fan_out: 6,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ArchitecturalProfilesPolicy {
    pub foundation_min_fan_in: usize,
    pub foundation_max_fan_out: usize,
    pub integration_max_fan_in: usize,
    pub integration_min_fan_out: usize,
    pub shared_hub_min_fan_in: usize,
    pub shared_hub_min_consumers: usize,
    pub shared_hub_min_avg_symbol_distribution: f64,
    pub leaf_max_fan_in: usize,
    pub leaf_min_fan_out: usize,
    pub leaf_max_fan_out: usize,
    pub surface_heavy_min_public_symbols: usize,
    pub surface_heavy_max_export_utilization: f64,
    pub narrowly_consumed_min_primary_share: f64,
    pub broadly_consumed_min_consumers: usize,
    pub broadly_consumed_max_primary_share: f64,
}

impl Default for ArchitecturalProfilesPolicy {
    fn default() -> Self {
        Self {
            foundation_min_fan_in: 2,
            foundation_max_fan_out: 1,
            integration_max_fan_in: 2,
            integration_min_fan_out: 3,
            shared_hub_min_fan_in: 3,
            shared_hub_min_consumers: 3,
            shared_hub_min_avg_symbol_distribution: 1.5,
            leaf_max_fan_in: 1,
            leaf_min_fan_out: 1,
            leaf_max_fan_out: 2,
            surface_heavy_min_public_symbols: 20,
            surface_heavy_max_export_utilization: 0.25,
            narrowly_consumed_min_primary_share: HIGH_CONCENTRATION_SHARE,
            broadly_consumed_min_consumers: 3,
            broadly_consumed_max_primary_share: HIGH_CONCENTRATION_SHARE,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct StructuralPressurePolicy {
    pub surface_min_public_symbols: usize,
    pub surface_max_export_utilization: f64,
    pub surface_min_primary_consumer_share: f64,
    pub integration_min_fan_out: usize,
    pub integration_min_dependency_reach: f64,
    pub integration_min_outgoing_import_sites: usize,
    pub centralization_min_fan_in: usize,
    pub centralization_min_incoming_references: usize,
    pub centralization_min_destination_concentration: f64,
    pub internal_min_depth_delta: usize,
    pub internal_min_top_module_fan_in: usize,
    pub internal_branch_heavy_control_flow: usize,
    pub internal_min_branch_heavy_functions: usize,
    pub boundary_min_import_sites: usize,
    pub boundary_min_references: usize,
    pub boundary_min_symbols: usize,
    pub boundary_concentrated_min_import_sites: usize,
    pub boundary_concentrated_share: f64,
}

impl Default for StructuralPressurePolicy {
    fn default() -> Self {
        Self {
            surface_min_public_symbols: 50,
            surface_max_export_utilization: 0.25,
            surface_min_primary_consumer_share: HIGH_CONCENTRATION_SHARE,
            integration_min_fan_out: 3,
            integration_min_dependency_reach: 0.1,
            integration_min_outgoing_import_sites: 50,
            centralization_min_fan_in: 3,
            centralization_min_incoming_references: 100,
            centralization_min_destination_concentration: 0.2,
            internal_min_depth_delta: 10,
            internal_min_top_module_fan_in: 20,
            internal_branch_heavy_control_flow: BRANCH_HEAVY_CONTROL_FLOW,
            internal_min_branch_heavy_functions: 3,
            boundary_min_import_sites: 50,
            boundary_min_references: 100,
            boundary_min_symbols: 25,
            boundary_concentrated_min_import_sites: 20,
            boundary_concentrated_share: 0.5,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct OpportunitiesPolicy {
    pub fold_required_consumers: usize,
    pub fold_narrow_distribution_ceiling: f64,
    pub fold_weight_single_consumer: f64,
    pub fold_weight_reference_concentration: f64,
    pub fold_weight_surface_concentration: f64,
    pub fold_weight_narrow_distribution: f64,
    pub fold_weight_one_way_dependency: f64,
    pub preserve_min_consumers: usize,
    pub preserve_max_primary_reference_share: f64,
    pub preserve_broad_distribution_ceiling: f64,
    pub preserve_weight_multiple_consumers: f64,
    pub preserve_weight_low_concentration: f64,
    pub preserve_weight_broad_distribution: f64,
}

impl Default for OpportunitiesPolicy {
    fn default() -> Self {
        Self {
            fold_required_consumers: 1,
            fold_narrow_distribution_ceiling: 2.0,
            fold_weight_single_consumer: 0.30,
            fold_weight_reference_concentration: 0.20,
            fold_weight_surface_concentration: 0.20,
            fold_weight_narrow_distribution: 0.15,
            fold_weight_one_way_dependency: 0.15,
            preserve_min_consumers: 3,
            preserve_max_primary_reference_share: HIGH_CONCENTRATION_SHARE,
            preserve_broad_distribution_ceiling: 2.0,
            preserve_weight_multiple_consumers: 0.40,
            preserve_weight_low_concentration: 0.35,
            preserve_weight_broad_distribution: 0.25,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct HistoryPolicy {
    pub eligible_kinds: Vec<FileKind>,
    pub config_dominant_min_share: f64,
    pub source_dominant_max_config_share: f64,
    pub max_code_files_per_commit: usize,
    pub config_sweep_min_packages: usize,
}

impl Default for HistoryPolicy {
    fn default() -> Self {
        Self {
            eligible_kinds: vec![
                FileKind::Source,
                FileKind::Test,
                FileKind::Story,
                FileKind::Config,
            ],
            config_dominant_min_share: 0.5,
            source_dominant_max_config_share: 0.25,
            max_code_files_per_commit: 40,
            config_sweep_min_packages: 5,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ChurnPolicy {
    pub window_days: Option<u64>,
    pub top_files: usize,
}

impl Default for ChurnPolicy {
    fn default() -> Self {
        Self {
            window_days: Some(365),
            top_files: 5,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct HotspotsPolicy {
    pub eligible_kinds: Vec<FileKind>,
    pub min_commit_percentile: f64,
    pub min_max_control_flow_decisions: usize,
    pub min_max_nesting: usize,
    pub min_total_control_flow_decisions: usize,
    pub min_functions_for_dense: usize,
    pub min_module_fan_in: usize,
    pub min_module_fan_out: usize,
    pub top_files: usize,
}

impl Default for HotspotsPolicy {
    fn default() -> Self {
        Self {
            eligible_kinds: vec![FileKind::Source],
            min_commit_percentile: 0.9,
            min_max_control_flow_decisions: BRANCH_HEAVY_CONTROL_FLOW,
            min_max_nesting: 4,
            min_total_control_flow_decisions: 15,
            min_functions_for_dense: 5,
            min_module_fan_in: 20,
            min_module_fan_out: 10,
            top_files: 10,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ChangeCouplingPolicy {
    pub min_co_change_commits: usize,
    pub min_conditional: f64,
    pub min_jaccard: f64,
    pub max_paired_files_per_commit: usize,
    pub top_pairs: usize,
}

impl Default for ChangeCouplingPolicy {
    fn default() -> Self {
        Self {
            min_co_change_commits: 3,
            min_conditional: 0.5,
            min_jaccard: 0.3,
            max_paired_files_per_commit: 200,
            top_pairs: 10,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ChangeRadiusPolicy {
    pub top_commits: usize,
    pub top_combinations: usize,
}

impl Default for ChangeRadiusPolicy {
    fn default() -> Self {
        Self {
            top_commits: 5,
            top_combinations: 5,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct EvolutionaryPressurePolicy {
    pub min_commits: usize,
    pub min_boundary_crossing_rate: f64,
    pub min_package_commits: usize,
    pub min_file_commits: usize,
    pub centralization_top_seams: usize,
    pub centralization_min_commit_percentile: f64,
    pub hot_hub_eligible_kinds: Vec<FileKind>,
    pub hot_hub_min_commit_percentile: f64,
    pub hot_hub_min_module_fan_in: usize,
    pub low_evolution_max_cross_package_rate: f64,
}

impl Default for EvolutionaryPressurePolicy {
    fn default() -> Self {
        Self {
            min_commits: 10,
            min_boundary_crossing_rate: 0.5,
            min_package_commits: 10,
            min_file_commits: 5,
            centralization_top_seams: 3,
            centralization_min_commit_percentile: 0.9,
            hot_hub_eligible_kinds: vec![FileKind::Source],
            hot_hub_min_commit_percentile: 0.95,
            hot_hub_min_module_fan_in: 20,
            low_evolution_max_cross_package_rate: 0.25,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct InternalTopologyPolicy {
    pub technical_roots: Vec<String>,
    pub high_fan_percentile: f64,
    pub high_fan_minimum: usize,
}

impl Default for InternalTopologyPolicy {
    fn default() -> Self {
        Self {
            technical_roots: vec!["src".into(), "source".into(), "lib".into()],
            high_fan_percentile: 0.9,
            high_fan_minimum: 3,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct InternalLocalityPolicy {
    pub dominant_share_threshold: f64,
    pub significant_share_threshold: f64,
    pub minimum_consumers: usize,
}

impl Default for InternalLocalityPolicy {
    fn default() -> Self {
        Self {
            dominant_share_threshold: 0.6,
            significant_share_threshold: 0.1,
            minimum_consumers: 2,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct PrimitiveConventionsPolicy {
    pub schema_libraries: Vec<String>,
    pub package_wide_min_responsibilities: usize,
    pub package_wide_responsibility_share: f64,
    pub dedicated_role_share: f64,
    pub hub_min_symbols: usize,
    pub hub_min_responsibilities: usize,
    pub utility_max_statements: usize,
    pub utility_min_consumers: usize,
    pub convention_min_support: usize,
    pub role_basenames: Vec<String>,
}

impl Default for PrimitiveConventionsPolicy {
    fn default() -> Self {
        Self {
            schema_libraries: vec![
                "zod".into(),
                "valibot".into(),
                "yup".into(),
                "arktype".into(),
                "superstruct".into(),
                "@sinclair/typebox".into(),
                "@effect/schema".into(),
                "effect/Schema".into(),
                "drizzle-orm".into(),
            ],
            package_wide_min_responsibilities: 3,
            package_wide_responsibility_share: 0.1,
            dedicated_role_share: 0.8,
            hub_min_symbols: 4,
            hub_min_responsibilities: 2,
            utility_max_statements: 15,
            utility_min_consumers: 2,
            convention_min_support: 3,
            role_basenames: vec![
                "types".into(),
                "constants".into(),
                "config".into(),
                "schema".into(),
                "schemas".into(),
                "contracts".into(),
                "utils".into(),
                "helpers".into(),
                "shared".into(),
            ],
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct CompositionRootPolicy {
    pub minimum_responsibilities: usize,
    pub maximum_exported_symbols: usize,
    pub minimum_wiring_sites: usize,
    pub minimum_wired_responsibilities: usize,
    pub orchestration_max_exported_symbols: usize,
}

impl Default for CompositionRootPolicy {
    fn default() -> Self {
        Self {
            minimum_responsibilities: 3,
            maximum_exported_symbols: 3,
            minimum_wiring_sites: 2,
            minimum_wired_responsibilities: 2,
            orchestration_max_exported_symbols: 6,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct WorkspaceGraphPolicy {
    pub seam_min_severed_pairs: usize,
    pub seam_min_region_size: usize,
    pub corridor_min_support: usize,
    pub corridor_min_length: usize,
    pub corridor_max_paths_per_pair: usize,
    pub top_chains: usize,
    pub top_packages: usize,
    pub top_modules: usize,
}

impl Default for WorkspaceGraphPolicy {
    fn default() -> Self {
        Self {
            seam_min_severed_pairs: 1,
            seam_min_region_size: 2,
            corridor_min_support: 2,
            corridor_min_length: 2,
            corridor_max_paths_per_pair: 32,
            top_chains: 5,
            top_packages: 10,
            top_modules: 10,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct LensesPolicy {
    pub placement_dominant_share: f64,
    pub responsibility_modularity_epsilon: f64,
    pub proximity_min_close_groups: usize,
}

impl Default for LensesPolicy {
    fn default() -> Self {
        Self {
            placement_dominant_share: 0.6,
            responsibility_modularity_epsilon: 1e-12,
            proximity_min_close_groups: 2,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deserializes_empty_and_partial_policy_with_defaults() {
        let empty: AnalysisPolicy = serde_json::from_str("{}").unwrap();
        assert_eq!(empty, AnalysisPolicy::default());

        let partial: AnalysisPolicy = serde_json::from_str(
            r#"{"extraction":{"maxAliasHops":8},"churn":{"windowDays":null}}"#,
        )
        .unwrap();
        let mut expected = AnalysisPolicy::default();
        expected.extraction.max_alias_hops = 8;
        expected.churn.window_days = None;
        assert_eq!(partial, expected);
    }
}
