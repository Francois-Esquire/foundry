use std::collections::BTreeMap;

use rustc_hash::{FxHashMap, FxHashSet};
use serde::{Deserialize, Serialize};
use spyglass_core::config::{ANALYSIS_POLICY_VERSION, WORKSPACE_INTELLIGENCE_POLICY_VERSION};
use spyglass_core::internals::pipeline::PackageInternals;
use spyglass_core::ordering::js_locale_compare;
use spyglass_core::surface::report::SURFACE_REPORT_SCHEMA_VERSION;
use spyglass_core::workspace::concepts::{ConceptsIndex, DATASET_SCHEMA_VERSION};
use spyglass_core::workspace::ingest::{WORKSPACE_SCHEMA_VERSION, WorkspaceReport};
use spyglass_core::workspace::projections::{
    WORKSPACE_PROJECTION_SCHEMA_VERSION, WorkspaceProjections,
};

use crate::discovery::DiscoveredPackage;
use crate::surface_envelope::SurfaceReportV35;

use super::layout::{
    DEFAULT_EPOCH_TIMESTAMP, canonical_lens_manifest_entries, internals_file, module_shard_file,
    package_projection_file, package_report_file,
};
use super::modules::{SemanticsModuleEdgeShardV5, SemanticsModuleShardV5};
use super::places::posix_basename;

spyglass_core::wire_enum! {
    #[derive(Default)]
    pub enum SemanticsDeclarationSource {
        PnpmWorkspaceYaml = "pnpm-workspace.yaml",
        PackageJsonWorkspaces = "package.json#workspaces",
        #[default]
        PackageJson = "package.json",
    }
}

spyglass_core::wire_enum! {
    pub enum SemanticsSkipReason {
        NoPackageManifest = "no package manifest",
        Excluded = "excluded",
        AnalysisUnsupported = "analysis unsupported",
        GeneratedOutput = "generated output",
        Gitignored = "gitignored",
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SemanticsSkippedDirectoryV5 {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub path: String,
    pub reason: SemanticsSkipReason,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SemanticsDeclaredDependenciesV5 {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dependencies: Option<BTreeMap<String, String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dev_dependencies: Option<BTreeMap<String, String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub peer_dependencies: Option<BTreeMap<String, String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub optional_dependencies: Option<BTreeMap<String, String>>,
}

spyglass_core::wire_enum! {
    pub enum SemanticsPackageStatus {
        Complete = "complete",
        Failed = "failed",
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SemanticsManifestPackageModulesV5 {
    pub count: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shard: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SemanticsManifestPackageV5 {
    pub declared_dependencies: SemanticsDeclaredDependenciesV5,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub internals: Option<String>,
    pub modules: SemanticsManifestPackageModulesV5,
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub projection: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub report: Option<String>,
    pub status: SemanticsPackageStatus,
}

spyglass_core::wire_enum! {
    pub enum SemanticsPhase {
        Discover = "discover",
        Fingerprint = "fingerprint",
        Analyze = "analyze",
        Derive = "derive",
        Ingest = "ingest",
        Intelligence = "intelligence",
        Project = "project",
        Write = "write",
        Lenses = "lenses",
        Visualization = "visualization",
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SemanticsPhaseTimingV5 {
    pub duration_ms: u64,
    pub name: SemanticsPhase,
}

spyglass_core::wire_enum! {
    #[derive(Default)]
    pub enum SemanticsGenerationMode {
        #[default]
        Full = "full",
        Incremental = "incremental",
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SemanticsGenerationInputsV5 {
    pub config: String,
    pub hash: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SemanticsGenerationMetadataV5 {
    pub artifacts_generated: usize,
    pub artifacts_reused: usize,
    pub command: String,
    pub concurrency: usize,
    pub derived: bool,
    pub finished_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub inputs: Option<SemanticsGenerationInputsV5>,
    pub mode: SemanticsGenerationMode,
    pub package_failures: usize,
    pub packages_analyzed: usize,
    pub packages_reused: usize,
    pub partial: bool,
    pub phases: Vec<SemanticsPhaseTimingV5>,
    pub started_at: String,
    pub total_duration_ms: u64,
}

spyglass_core::wire_enum! {
    pub enum DatasetCoverage {
        Complete = "complete",
        Partial = "partial",
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DatasetManifestCountsV5 {
    pub boundaries: usize,
    pub concepts: usize,
    pub modules: usize,
    pub packages: usize,
    pub patterns: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DatasetManifestDiscoveryV5 {
    pub declaration_source: SemanticsDeclarationSource,
    pub exclude_unmatched: Vec<String>,
    pub package_patterns: Vec<String>,
    pub package_patterns_unmatched: Vec<String>,
    pub packages_found: usize,
    pub units_analyzed: usize,
    pub units_discovered: usize,
    pub units_skipped: Vec<SemanticsSkippedDirectoryV5>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DatasetManifestProjectionFilesV5 {
    pub behavior_flow: String,
    pub boundaries: String,
    pub dependency_graph: String,
    pub directions: String,
    pub implementation_flow: String,
    pub manifest: String,
    pub overview: String,
    pub package_roles: String,
    pub patterns: String,
}

impl Default for DatasetManifestProjectionFilesV5 {
    fn default() -> Self {
        Self {
            behavior_flow: "projections/behavior-flow.json".to_owned(),
            boundaries: "projections/boundaries.json".to_owned(),
            dependency_graph: "projections/dependency-graph.json".to_owned(),
            directions: "projections/directions.json".to_owned(),
            implementation_flow: "projections/implementation-flow.json".to_owned(),
            manifest: "projections/manifest.json".to_owned(),
            overview: "projections/overview.json".to_owned(),
            package_roles: "projections/package-roles.json".to_owned(),
            patterns: "projections/patterns.json".to_owned(),
        }
    }
}

fn default_manifest_file() -> String {
    "manifest.json".to_owned()
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DatasetManifestFilesV5 {
    pub concept_index: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dependency_inventory: Option<String>,
    #[serde(default = "default_manifest_file")]
    pub manifest: String,
    pub module_index: String,
    pub projections: DatasetManifestProjectionFilesV5,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub visualization: Option<String>,
    pub workspace: String,
}

impl Default for DatasetManifestFilesV5 {
    fn default() -> Self {
        Self {
            concept_index: "concepts/index.json".to_owned(),
            dependency_inventory: Some("dependencies/inventory.json".to_owned()),
            manifest: default_manifest_file(),
            module_index: "modules/index.json".to_owned(),
            projections: DatasetManifestProjectionFilesV5::default(),
            visualization: Some("visualization/map.json".to_owned()),
            workspace: "workspace.json".to_owned(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DatasetManifestLensEntryV5 {
    pub file: String,
    pub schema_version: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DatasetManifestVersionsV5 {
    pub package_policy: u32,
    pub package_schema: u32,
    pub projection_schema: u32,
    pub workspace_intelligence_policy: u32,
    pub workspace_schema: u32,
}

impl Default for DatasetManifestVersionsV5 {
    fn default() -> Self {
        Self {
            package_policy: ANALYSIS_POLICY_VERSION,
            package_schema: SURFACE_REPORT_SCHEMA_VERSION,
            projection_schema: WORKSPACE_PROJECTION_SCHEMA_VERSION,
            workspace_intelligence_policy: WORKSPACE_INTELLIGENCE_POLICY_VERSION,
            workspace_schema: WORKSPACE_SCHEMA_VERSION,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DatasetManifestWorkspaceV5 {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub root: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DatasetManifestV5 {
    pub counts: DatasetManifestCountsV5,
    pub coverage: DatasetCoverage,
    pub discovery: DatasetManifestDiscoveryV5,
    pub files: DatasetManifestFilesV5,
    pub generated_at: String,
    pub generation: SemanticsGenerationMetadataV5,
    pub lenses: BTreeMap<String, DatasetManifestLensEntryV5>,
    pub packages: Vec<SemanticsManifestPackageV5>,
    pub schema_version: u32,
    pub versions: DatasetManifestVersionsV5,
    pub workspace: DatasetManifestWorkspaceV5,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DatasetManifestOptions {
    pub declaration_source: Option<SemanticsDeclarationSource>,
    pub exclude_unmatched: Vec<String>,
    pub package_patterns: Vec<String>,
    pub package_patterns_unmatched: Vec<String>,
    pub units_discovered: Option<usize>,
    pub units_skipped: Vec<SemanticsSkippedDirectoryV5>,
    pub workspace_name: Option<String>,
    pub declared_dependencies: BTreeMap<String, SemanticsDeclaredDependenciesV5>,
    pub package_errors: BTreeMap<String, String>,
    pub command: Option<String>,
    pub concurrency: Option<usize>,
    pub derived: Option<bool>,
    pub mode: SemanticsGenerationMode,
    pub started_at: Option<String>,
    pub finished_at: Option<String>,
    pub total_duration_ms: u64,
    pub phases: Vec<SemanticsPhaseTimingV5>,
    pub inputs: Option<SemanticsGenerationInputsV5>,
    pub artifacts_generated: Option<usize>,
    pub artifacts_reused: usize,
    pub packages_analyzed: Option<usize>,
    pub packages_reused: usize,
    pub dependency_inventory_file: Option<String>,
    pub visualization_file: Option<String>,
}

pub struct DatasetManifestInputV5<'a> {
    pub root: &'a str,
    pub packages: &'a [DiscoveredPackage],
    pub surfaces: &'a BTreeMap<String, SurfaceReportV35>,
    pub internals: &'a BTreeMap<String, PackageInternals>,
    pub workspace: &'a WorkspaceReport,
    pub projections: &'a WorkspaceProjections,
    pub concepts_index: &'a ConceptsIndex,
    pub module_shards: &'a [SemanticsModuleShardV5],
    pub module_edge_shards: &'a [SemanticsModuleEdgeShardV5],
}

#[must_use]
pub fn build_dataset_manifest_v5(
    input: &DatasetManifestInputV5<'_>,
    options: &DatasetManifestOptions,
) -> DatasetManifestV5 {
    let module_count_by_pkg: FxHashMap<&str, usize> = input
        .module_shards
        .iter()
        .map(|s| (s.package.as_str(), s.modules.len()))
        .collect();
    let total_modules: usize = input.module_shards.iter().map(|s| s.modules.len()).sum();

    let workspace_pkgs: FxHashSet<&str> = input
        .workspace
        .packages
        .packages
        .iter()
        .map(|p| p.id.as_str())
        .collect();

    let mut manifest_packages: Vec<SemanticsManifestPackageV5> = input
        .packages
        .iter()
        .map(|pkg| {
            let has_report = input.surfaces.contains_key(&pkg.id);
            let has_internals = has_report && input.internals.contains_key(&pkg.id);
            let has_projection = workspace_pkgs.contains(pkg.id.as_str());
            let count = module_count_by_pkg
                .get(pkg.id.as_str())
                .copied()
                .unwrap_or(0);
            let status = if has_report {
                SemanticsPackageStatus::Complete
            } else {
                SemanticsPackageStatus::Failed
            };
            SemanticsManifestPackageV5 {
                declared_dependencies: options
                    .declared_dependencies
                    .get(&pkg.id)
                    .cloned()
                    .unwrap_or_else(|| pkg.declared_dependencies.clone()),
                error: options.package_errors.get(&pkg.id).cloned(),
                id: pkg.id.clone(),
                internals: has_internals.then(|| internals_file(&pkg.id)),
                modules: SemanticsManifestPackageModulesV5 {
                    count,
                    shard: (count > 0).then(|| module_shard_file(&pkg.id)),
                },
                path: pkg.path.clone(),
                projection: has_projection.then(|| package_projection_file(&pkg.id)),
                report: has_report.then(|| package_report_file(&pkg.id)),
                status,
            }
        })
        .collect();
    manifest_packages.sort_by(|a, b| js_locale_compare(&a.id, &b.id));

    let failures = manifest_packages
        .iter()
        .filter(|p| p.status == SemanticsPackageStatus::Failed)
        .count();
    let partial = failures > 0 || !input.workspace.ingestion.coverage.complete;

    let finished_at = options
        .finished_at
        .clone()
        .unwrap_or_else(|| DEFAULT_EPOCH_TIMESTAMP.to_owned());
    let started_at = options
        .started_at
        .clone()
        .unwrap_or_else(|| finished_at.clone());

    let declaration_source = options.declaration_source.unwrap_or_else(|| {
        if input.packages.len() == 1 && input.packages[0].path.is_empty() {
            SemanticsDeclarationSource::PackageJson
        } else {
            SemanticsDeclarationSource::PackageJsonWorkspaces
        }
    });

    let estimated_artifacts = {
        let base_files = 13usize;
        let lens_files = 10usize;
        let report_files = input.surfaces.len();
        let proj_files = input.projections.packages.len();
        let internal_files = input.internals.len();
        let mod_shards = input.module_shards.len();
        let edge_shards = input.module_edge_shards.len();
        let optional_files = usize::from(options.dependency_inventory_file.is_some())
            + usize::from(options.visualization_file.is_some());
        base_files
            + lens_files
            + report_files
            + proj_files
            + internal_files
            + mod_shards
            + edge_shards
            + optional_files
    };
    let artifacts_generated = options
        .artifacts_generated
        .unwrap_or_else(|| estimated_artifacts.saturating_sub(options.artifacts_reused));

    let packages_analyzed = options
        .packages_analyzed
        .unwrap_or_else(|| manifest_packages.len().saturating_sub(failures));

    let workspace_name = options.workspace_name.clone();

    let defaults = DatasetManifestFilesV5::default();
    let files = DatasetManifestFilesV5 {
        dependency_inventory: options
            .dependency_inventory_file
            .clone()
            .or(defaults.dependency_inventory),
        visualization: options
            .visualization_file
            .clone()
            .or(defaults.visualization),
        ..defaults
    };

    DatasetManifestV5 {
        counts: DatasetManifestCountsV5 {
            boundaries: input.workspace.boundaries.boundaries.len(),
            concepts: input.concepts_index.concepts.len(),
            modules: total_modules,
            packages: input.workspace.packages.packages.len(),
            patterns: input.projections.patterns.len(),
        },
        coverage: if partial {
            DatasetCoverage::Partial
        } else {
            DatasetCoverage::Complete
        },
        discovery: DatasetManifestDiscoveryV5 {
            declaration_source,
            exclude_unmatched: options.exclude_unmatched.clone(),
            package_patterns: options.package_patterns.clone(),
            package_patterns_unmatched: options.package_patterns_unmatched.clone(),
            packages_found: input.packages.len(),
            units_analyzed: manifest_packages.len().saturating_sub(failures),
            units_discovered: options
                .units_discovered
                .unwrap_or(input.packages.len() + options.units_skipped.len()),
            units_skipped: options.units_skipped.clone(),
        },
        files,
        generated_at: finished_at.clone(),
        generation: SemanticsGenerationMetadataV5 {
            artifacts_generated,
            artifacts_reused: options.artifacts_reused,
            command: options
                .command
                .clone()
                .unwrap_or_else(|| "generateSemantics".to_owned()),
            concurrency: options.concurrency.unwrap_or(1),
            derived: options.derived.unwrap_or(true),
            finished_at,
            inputs: options.inputs.clone(),
            mode: options.mode,
            package_failures: failures,
            packages_analyzed,
            packages_reused: options.packages_reused,
            partial,
            phases: options.phases.clone(),
            started_at,
            total_duration_ms: options.total_duration_ms,
        },
        lenses: canonical_lens_manifest_entries(),
        packages: manifest_packages,
        schema_version: DATASET_SCHEMA_VERSION,
        versions: DatasetManifestVersionsV5::default(),
        workspace: DatasetManifestWorkspaceV5 {
            name: workspace_name,
            root: posix_basename(input.root).to_owned(),
        },
    }
}
