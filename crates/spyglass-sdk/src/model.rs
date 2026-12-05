use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use spyglass_core::config::{AnalysisPolicy, WorkspaceConfig};
use spyglass_core::dependencies::{
    DependencyAnalysisAvailability, DependencyInventory, DependencyPackageRole, ExternalImportSite,
    InventoryPackageManifest, SkipReason, build_dependency_inventory, enrich_dependency_usage,
    resolve_dependency_graph,
};
use spyglass_core::evolution::churn::GitHistoryUnavailableReason;
use spyglass_core::internals::pipeline::{PackageInternals, package_internals};
use spyglass_core::jsonc::strip_jsonc;
use spyglass_core::lenses::rules::CheckOutcome;
use spyglass_core::surface::report::SurfaceReport;
use spyglass_core::workspace::concepts::{ConceptsIndex, build_concepts_index};
use spyglass_core::workspace::ingest::{
    WorkspaceIngestOptions, WorkspaceReport, ingest_workspace_reports_with_options,
};
use spyglass_core::workspace::intelligence::{
    WorkspaceIntelligence, analyze_workspace_intelligence,
};
use spyglass_core::workspace::projections::{WorkspaceProjections, build_all_projections};
use spyglass_ts::SemanticEngine;
use spyglass_ts::types::{
    ExtractionPolicy as TsExtractionPolicy, PackageSource, SemanticDiagnostic, WorkspaceInput,
};

use crate::SdkError;
use crate::bridge::{
    SurfaceBuildContext, build_git_history_with_reason, build_surface_report_for_package,
    build_workspace_module_graph, compute_module_gravity, compute_package_gravity,
    to_ingest_surface_report, to_package_local_report,
};
use crate::discovery::{
    DiscoveredPackage, WorkspaceDiscovery, collect_tsconfig_extends_chain, discover_workspace,
    path_within_package,
};
use crate::envelopes::{
    DEPENDENCY_INVENTORY_FILE, DatasetEnvelopesInputV5, DatasetEnvelopesV5, DatasetManifestOptions,
    DatasetManifestV5, RulesEnvelope, SemanticsDeclarationSource, SemanticsModuleIndexV5,
    SemanticsSkippedDirectoryV5, build_dataset_envelopes_v5, internals_file, lens_file,
    module_edge_shard_file, module_shard_file, package_projection_file, package_report_file,
    posix_basename, to_json,
};
use crate::surface_envelope::SurfaceReportV35;
use crate::vfs::{DatasetSink, MemoryDatasetSink, WorkspaceSource};

const PROJECTION_NAMES: [&str; 9] = [
    "manifest",
    "overview",
    "package-roles",
    "directions",
    "boundaries",
    "dependency-graph",
    "implementation-flow",
    "behavior-flow",
    "patterns",
];

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnalyzeOptions {
    #[serde(default)]
    pub policy: AnalysisPolicy,
    #[serde(default = "default_true")]
    pub include_internals: bool,
    #[serde(default = "default_true")]
    pub include_module_edges: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub analyzed_at: Option<String>,
    #[serde(default = "default_true")]
    pub normalize_ts7_base_url: bool,
}

fn default_true() -> bool {
    true
}

impl Default for AnalyzeOptions {
    fn default() -> Self {
        Self {
            policy: AnalysisPolicy::default(),
            include_internals: true,
            include_module_edges: true,
            analyzed_at: None,
            normalize_ts7_base_url: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceModel {
    pub root: String,
    pub packages: Vec<DiscoveredPackage>,
    pub config: WorkspaceConfig,
    pub policy: AnalysisPolicy,
    pub surfaces: BTreeMap<String, SurfaceReportV35>,
    pub internals: BTreeMap<String, PackageInternals>,
    pub workspace_report: WorkspaceReport,
    pub workspace_intelligence: WorkspaceIntelligence,
    pub projections: WorkspaceProjections,
    pub concepts_index: ConceptsIndex,
    pub envelopes: DatasetEnvelopesV5,
    pub diagnostics: Vec<SemanticDiagnostic>,
}

impl WorkspaceModel {
    #[must_use]
    pub fn resolve_package(&self, key: &str) -> Option<&DiscoveredPackage> {
        self.packages
            .iter()
            .find(|p| p.id == key || p.path == key || p.name.as_deref() == Some(key))
    }

    #[must_use]
    pub fn surface(&self, package: &str) -> Option<&SurfaceReportV35> {
        self.surfaces.get(package).or_else(|| {
            self.resolve_package(package)
                .and_then(|p| self.surfaces.get(&p.id))
        })
    }

    #[must_use]
    pub fn internals(&self, package: &str) -> Option<&PackageInternals> {
        self.internals.get(package).or_else(|| {
            self.resolve_package(package)
                .and_then(|p| self.internals.get(&p.id))
        })
    }

    #[must_use]
    pub fn manifest(&self) -> &DatasetManifestV5 {
        &self.envelopes.manifest
    }

    #[must_use]
    pub fn modules_index(&self) -> &SemanticsModuleIndexV5 {
        &self.envelopes.module_index
    }

    #[must_use]
    pub fn dependency_inventory(&self) -> &DependencyInventory {
        &self.envelopes.dependency_inventory
    }

    #[must_use]
    pub fn rules_lens(&self) -> &RulesEnvelope {
        &self.envelopes.lenses.rules
    }

    #[must_use]
    pub fn check(&self) -> CheckOutcome {
        CheckOutcome::from_counts(
            self.envelopes.lenses.rules.missing.len(),
            self.envelopes.lenses.rules.violations.len(),
        )
    }

    pub fn lens_json(&self, lens: &str) -> Result<serde_json::Value, SdkError> {
        self.envelopes.lenses.lens_json(lens)
    }

    fn projection_json_string(&self, name: &str) -> Result<String, SdkError> {
        match name {
            "manifest" => to_json(&self.projections.manifest),
            "overview" => to_json(&self.projections.overview),
            "package-roles" => to_json(&self.projections.package_roles),
            "directions" => to_json(&self.projections.directions),
            "boundaries" => to_json(&self.projections.boundaries),
            "dependency-graph" => to_json(&self.projections.dependency_graph),
            "implementation-flow" => to_json(&self.projections.implementation_flow),
            "behavior-flow" => to_json(&self.projections.behavior_flow),
            "patterns" => to_json(&self.projections.patterns),
            other => Err(SdkError::UnknownProjection {
                projection: other.to_owned(),
            }),
        }
    }

    pub fn projection_json(&self, name: &str) -> Result<serde_json::Value, SdkError> {
        let json = self.projection_json_string(name)?;
        serde_json::from_str(&json).map_err(|err| SdkError::Serialization(err.to_string()))
    }

    pub fn to_virtual_files(&self) -> Result<BTreeMap<String, String>, SdkError> {
        let mut sink = MemoryDatasetSink::new();
        self.write_to_sink(&mut sink)?;
        Ok(sink.into_files())
    }

    #[must_use]
    pub fn list_virtual_files(&self) -> Vec<String> {
        let mut files = vec![
            "manifest.json".to_owned(),
            "workspace.json".to_owned(),
            "concepts/index.json".to_owned(),
            "modules/index.json".to_owned(),
        ];
        if self.envelopes.dependency_inventory.is_some() {
            files.push(DEPENDENCY_INVENTORY_FILE.to_owned());
        }
        for pkg_id in self.surfaces.keys() {
            files.push(package_report_file(pkg_id));
        }
        for pkg_id in self.projections.packages.keys() {
            files.push(package_projection_file(pkg_id));
        }
        for pkg_id in self.internals.keys() {
            files.push(internals_file(pkg_id));
        }
        for name in PROJECTION_NAMES {
            files.push(format!("projections/{name}.json"));
        }
        for shard in &self.envelopes.module_shards {
            files.push(module_shard_file(&shard.package));
        }
        for shard in &self.envelopes.module_edge_shards {
            files.push(module_edge_shard_file(&shard.package));
        }
        for lens_id in self.envelopes.manifest.lenses.keys() {
            files.push(lens_file(lens_id));
        }
        files.sort();
        files
    }

    pub fn read_virtual_file(&self, path: &str) -> Result<Option<String>, SdkError> {
        match path {
            "manifest.json" => return to_json(&self.envelopes.manifest).map(Some),
            "workspace.json" => return to_json(&self.workspace_report).map(Some),
            "concepts/index.json" => return to_json(&self.concepts_index).map(Some),
            "modules/index.json" => return to_json(&self.envelopes.module_index).map(Some),
            DEPENDENCY_INVENTORY_FILE => {
                return self
                    .envelopes
                    .dependency_inventory
                    .as_ref()
                    .map(to_json)
                    .transpose();
            }
            _ => {}
        }

        if let Some(name) = path
            .strip_prefix("projections/")
            .and_then(|rest| rest.strip_suffix(".json"))
        {
            return if PROJECTION_NAMES.contains(&name) {
                self.projection_json_string(name).map(Some)
            } else {
                Ok(None)
            };
        }

        if let Some(lens_id) = path
            .strip_prefix("lenses/")
            .and_then(|rest| rest.strip_suffix(".json"))
        {
            return match self.envelopes.lenses.lens_json_string(lens_id) {
                Ok(json) => Ok(Some(json)),
                Err(SdkError::UnknownLens { .. }) => Ok(None),
                Err(err) => Err(err),
            };
        }

        if path.starts_with("modules/edges/") {
            for shard in &self.envelopes.module_edge_shards {
                if module_edge_shard_file(&shard.package) == path {
                    return to_json(shard).map(Some);
                }
            }
            return Ok(None);
        }

        if path.starts_with("modules/") {
            for shard in &self.envelopes.module_shards {
                if module_shard_file(&shard.package) == path {
                    return to_json(shard).map(Some);
                }
            }
            return Ok(None);
        }

        if path.starts_with("internals/") {
            for (pkg_id, report) in &self.internals {
                if internals_file(pkg_id) == path {
                    return to_json(report).map(Some);
                }
            }
            return Ok(None);
        }

        if path.starts_with("packages/") {
            if path.ends_with(".projection.json") {
                for (pkg_id, proj) in &self.projections.packages {
                    if package_projection_file(pkg_id) == path {
                        return to_json(proj).map(Some);
                    }
                }
                return Ok(None);
            }
            for (pkg_id, report) in &self.surfaces {
                if package_report_file(pkg_id) == path {
                    return to_json(report).map(Some);
                }
            }
            return Ok(None);
        }

        Ok(None)
    }

    pub fn write_to_sink(&self, sink: &mut dyn DatasetSink) -> Result<(), SdkError> {
        sink.write_file("workspace.json", &to_json(&self.workspace_report)?)?;
        sink.write_file("concepts/index.json", &to_json(&self.concepts_index)?)?;

        for (pkg_id, report) in &self.surfaces {
            sink.write_file(&package_report_file(pkg_id), &to_json(report)?)?;
        }

        for (pkg_id, proj) in &self.projections.packages {
            sink.write_file(&package_projection_file(pkg_id), &to_json(proj)?)?;
        }

        for (pkg_id, report) in &self.internals {
            sink.write_file(&internals_file(pkg_id), &to_json(report)?)?;
        }

        for name in PROJECTION_NAMES {
            sink.write_file(
                &format!("projections/{name}.json"),
                &self.projection_json_string(name)?,
            )?;
        }

        self.envelopes.write_to_sink(sink)?;

        Ok(())
    }
}

#[derive(Debug, Clone, Default)]
pub struct SpyglassSdk;

impl SpyglassSdk {
    #[must_use]
    pub const fn new() -> Self {
        Self
    }

    pub fn analyze(
        &self,
        source: &dyn WorkspaceSource,
        options: &AnalyzeOptions,
    ) -> Result<WorkspaceModel, SdkError> {
        self.analyze_with_progress(source, options, |_, _| {})
    }

    pub fn analyze_with_progress<F>(
        &self,
        source: &dyn WorkspaceSource,
        options: &AnalyzeOptions,
        mut on_progress: F,
    ) -> Result<WorkspaceModel, SdkError>
    where
        F: FnMut(&str, Option<&str>),
    {
        on_progress("discover", None);
        let config = source.config()?;
        let git_input = source.git_history()?;
        let git_unavailable_reason = if git_input.is_none() {
            source.git_history_unavailable_reason()
        } else {
            GitHistoryUnavailableReason::NotCollected
        };
        let WorkspaceDiscovery {
            root,
            workspace_name,
            declaration_source,
            package_patterns,
            package_patterns_unmatched,
            exclude_unmatched,
            units_discovered,
            units_skipped,
            packages,
            boundaries,
            files_map,
            root_files,
            compiler_paths,
            tsconfig,
            all_files,
        } = discover_workspace(source, &config)?;

        let ts_policy = TsExtractionPolicy {
            concept_seed_kinds: options.policy.extraction.seed_kinds.clone(),
            overlap_conversion_wrappers: options.policy.extraction.conversion_wrappers.clone(),
            count_logical_operators: options.policy.extraction.count_logical_operators,
            count_nullish_coalescing: options.policy.extraction.count_nullish_coalescing,
            skip_references: false,
            normalize_ts7_base_url: options.normalize_ts7_base_url,
        };

        on_progress("prepare", None);
        let mut engine = SemanticEngine::new();
        let reply = engine
            .open_workspace(
                WorkspaceInput {
                    root: root.clone(),
                    files: files_map.clone(),
                    declarations: BTreeMap::new(),
                    root_files,
                    boundaries: boundaries.clone(),
                    compiler_paths: compiler_paths.clone(),
                    compiler_options: None,
                    tsconfig: tsconfig.clone(),
                    mode: Some("in-memory".to_owned()),
                    types_policy: Some("explicit-declarations-and-bundled-libs".to_owned()),
                    include_module_edges: options.include_module_edges,
                },
                ts_policy.clone(),
            )
            .map_err(SdkError::SemanticEngine)?;

        let session_id = reply.session_id;
        let mut snapshot = reply.snapshot;

        let module_graph = build_workspace_module_graph(&packages, &snapshot);
        let package_gravity = compute_package_gravity(&packages, &module_graph);
        let module_gravity = compute_module_gravity(&module_graph);
        let tracked_files = git_input
            .as_ref()
            .and_then(|g| g.tracked_files.as_deref())
            .unwrap_or(&all_files);
        let git_history = build_git_history_with_reason(
            git_input.as_ref().map(|g| g.log.as_str()),
            tracked_files,
            options.analyzed_at.as_deref(),
            git_input.as_ref().is_some_and(|g| g.shallow),
            git_unavailable_reason,
        );
        drop(git_input);
        drop(all_files);

        let mut local_facts_by_pkg: BTreeMap<String, spyglass_ts::types::PackageLocalFacts> =
            BTreeMap::new();
        let mut internals_by_pkg: BTreeMap<String, PackageInternals> = BTreeMap::new();

        for (pkg, boundary) in packages.iter().zip(boundaries.iter()) {
            if pkg.files.is_empty() {
                continue;
            }
            on_progress("analyze", Some(&pkg.id));
            let facts_result = if has_package_local_tsconfig_resolution(&pkg.path, &files_map) {
                let mut pkg_files_map: BTreeMap<String, String> = BTreeMap::new();
                for path in &pkg.files {
                    if let Some(content) = files_map.get(path) {
                        pkg_files_map.insert(path.clone(), content.clone());
                    }
                }
                let pkg_json_path = format!("{}/package.json", pkg.path);
                if let Some(pkg_json) = files_map.get(&pkg_json_path) {
                    pkg_files_map.insert(pkg_json_path, pkg_json.clone());
                }
                for (path, content) in &files_map {
                    if path_within_package(path, &pkg.path)
                        && (path.ends_with(".d.ts")
                            || path.ends_with(".d.mts")
                            || path.ends_with(".d.cts"))
                    {
                        pkg_files_map
                            .entry(path.clone())
                            .or_insert_with(|| content.clone());
                    }
                }
                let pkg_tsconfig = find_package_tsconfig(&pkg.path, &files_map);
                if let Some(ref cfg) = pkg_tsconfig {
                    for cfg_in_chain in collect_tsconfig_extends_chain(cfg, &files_map) {
                        if let Some(content) = files_map.get(&cfg_in_chain) {
                            pkg_files_map.insert(cfg_in_chain, content.clone());
                        }
                    }
                }
                if files_map.contains_key("tsconfig.json") {
                    for cfg_in_chain in collect_tsconfig_extends_chain("tsconfig.json", &files_map)
                    {
                        if let Some(content) = files_map.get(&cfg_in_chain) {
                            pkg_files_map
                                .entry(cfg_in_chain)
                                .or_insert_with(|| content.clone());
                        }
                    }
                }

                let pkg_source = PackageSource {
                    root: root.clone(),
                    boundary: boundary.clone(),
                    files: pkg_files_map,
                    root_files: pkg.files.clone(),
                    compiler_paths: compiler_paths.clone(),
                    compiler_options: None,
                    tsconfig: pkg_tsconfig.or_else(|| tsconfig.clone()),
                };

                engine.extract_package_local(pkg_source, ts_policy.clone())
            } else {
                engine.extract_package_local_from_session(session_id, boundary, &ts_policy)
            };

            match facts_result {
                Ok(facts) => {
                    if options.include_internals {
                        let local_report = to_package_local_report(pkg, &facts, &pkg.files);
                        let pkg_internals = package_internals(&local_report, &options.policy);
                        internals_by_pkg.insert(pkg.id.clone(), pkg_internals);
                    }
                    local_facts_by_pkg.insert(pkg.id.clone(), facts);
                }
                Err(err) => {
                    engine.dispose_session(session_id);
                    return Err(SdkError::SemanticEngine(err));
                }
            }
        }
        drop(boundaries);
        drop(compiler_paths);
        drop(tsconfig);

        on_progress("derive", None);
        let mut surfaces: BTreeMap<String, SurfaceReportV35> = BTreeMap::new();
        let mut overlap_error: Option<String> = None;
        {
            let surface_ctx = SurfaceBuildContext {
                packages: &packages,
                snapshot: &snapshot,
                workspace_files: &files_map,
                package_patterns: &package_patterns,
                git_history: &git_history,
                module_graph: &module_graph,
                package_gravity: &package_gravity,
                module_gravity: &module_gravity,
                policy: &options.policy,
            };

            for pkg in &packages {
                let local_facts = local_facts_by_pkg.get(&pkg.id);
                let pkg_internals = internals_by_pkg.get(&pkg.id);
                let report = build_surface_report_for_package(
                    pkg,
                    &surface_ctx,
                    local_facts,
                    pkg_internals,
                    |queries| {
                        if overlap_error.is_some() {
                            return Vec::new();
                        }
                        match engine.evaluate_overlap_pairs(session_id, queries) {
                            Ok(facts) => facts,
                            Err(err) => {
                                overlap_error = Some(err);
                                Vec::new()
                            }
                        }
                    },
                );
                if overlap_error.is_some() {
                    break;
                }
                surfaces.insert(pkg.id.clone(), report);
            }
        }

        if let Some(err) = overlap_error {
            engine.dispose_session(session_id);
            return Err(SdkError::SemanticEngine(err));
        }

        engine.dispose_session(session_id);
        drop(engine);
        let dependency_inventory = build_workspace_dependency_inventory(
            source,
            &files_map,
            &root,
            declaration_source,
            &packages,
            &units_skipped,
            &local_facts_by_pkg,
        )?;
        drop(local_facts_by_pkg);
        let diagnostics = std::mem::take(&mut snapshot.diagnostics);
        drop(snapshot);
        drop(files_map);
        drop(git_history);
        drop(package_gravity);
        drop(module_gravity);

        on_progress("assemble", None);
        let ordered_reports: Vec<SurfaceReport> =
            surfaces.values().map(to_ingest_surface_report).collect();
        let ingest_options = WorkspaceIngestOptions {
            population: Some(packages.len()),
            root: workspace_name
                .clone()
                .or_else(|| Some(posix_basename(&root).to_owned())),
            supported_schemas: None,
        };
        let mut workspace_report =
            ingest_workspace_reports_with_options(&ordered_reports, &ingest_options);
        let workspace_intelligence =
            analyze_workspace_intelligence(&workspace_report, &options.policy.workspace_graph);
        workspace_report.intelligence = Some(workspace_intelligence.clone());
        let projections = build_all_projections(&workspace_report, &workspace_intelligence);
        let concepts_index = build_concepts_index(&workspace_intelligence.concepts);

        let declared_dependencies: BTreeMap<_, _> = packages
            .iter()
            .map(|pkg| (pkg.id.clone(), pkg.declared_dependencies.clone()))
            .collect();
        let manifest_options = DatasetManifestOptions {
            declaration_source,
            exclude_unmatched,
            package_patterns,
            package_patterns_unmatched,
            units_discovered: Some(units_discovered),
            units_skipped,
            workspace_name,
            declared_dependencies,
            started_at: options.analyzed_at.clone(),
            finished_at: options.analyzed_at.clone(),
            ..DatasetManifestOptions::default()
        };

        let envelopes = build_dataset_envelopes_v5(
            DatasetEnvelopesInputV5 {
                root: &root,
                packages: &packages,
                config: &config,
                policy: &options.policy,
                surfaces: &surfaces,
                internals: &internals_by_pkg,
                workspace_report: &workspace_report,
                projections: &projections,
                concepts_index: &concepts_index,
                module_graph: &module_graph,
                dependency_inventory,
            },
            &manifest_options,
        );

        Ok(WorkspaceModel {
            root,
            packages,
            config,
            policy: options.policy.clone(),
            surfaces,
            internals: internals_by_pkg,
            workspace_report,
            workspace_intelligence,
            projections,
            concepts_index,
            envelopes,
            diagnostics,
        })
    }
}

fn package_manifest_rel_path(pkg_path: &str) -> String {
    if pkg_path.is_empty() {
        "package.json".to_owned()
    } else {
        format!("{pkg_path}/package.json")
    }
}

fn read_manifest_text(
    source: &dyn WorkspaceSource,
    files_map: &BTreeMap<String, String>,
    rel_path: &str,
) -> Result<Option<String>, SdkError> {
    if let Some(cached) = files_map.get(rel_path) {
        return Ok(Some(cached.clone()));
    }
    source.read_text(rel_path)
}

fn build_workspace_dependency_inventory(
    source: &dyn WorkspaceSource,
    files_map: &BTreeMap<String, String>,
    root: &str,
    declaration_source: Option<SemanticsDeclarationSource>,
    packages: &[DiscoveredPackage],
    units_skipped: &[SemanticsSkippedDirectoryV5],
    local_facts_by_pkg: &BTreeMap<String, spyglass_ts::types::PackageLocalFacts>,
) -> Result<DependencyInventory, SdkError> {
    let mut manifests: Vec<InventoryPackageManifest> = Vec::new();

    for pkg in packages {
        if let Some(json) =
            read_manifest_text(source, files_map, &package_manifest_rel_path(&pkg.path))?
        {
            manifests.push(InventoryPackageManifest {
                path: pkg.path.clone(),
                role: DependencyPackageRole::Workspace,
                analysis: DependencyAnalysisAvailability::Available,
                manifest_json: json,
            });
        }
    }

    for skipped in units_skipped {
        if skipped.reason == SkipReason::AnalysisUnsupported
            && skipped.name.is_some()
            && let Some(json) =
                read_manifest_text(source, files_map, &package_manifest_rel_path(&skipped.path))?
        {
            manifests.push(InventoryPackageManifest {
                path: skipped.path.clone(),
                role: DependencyPackageRole::Workspace,
                analysis: DependencyAnalysisAvailability::Unsupported,
                manifest_json: json,
            });
        }
    }

    if declaration_source != Some(SemanticsDeclarationSource::PackageJson)
        && let Some(root_json) = read_manifest_text(source, files_map, "package.json")?
    {
        manifests.push(InventoryPackageManifest {
            path: String::new(),
            role: DependencyPackageRole::Root,
            analysis: DependencyAnalysisAvailability::Unsupported,
            manifest_json: root_json,
        });
    }

    let mut inventory = build_dependency_inventory(posix_basename(root), &manifests, units_skipped)
        .map_err(|(path, message)| SdkError::InvalidConfig { path, message })?;
    let bun_lock = match read_manifest_text(source, files_map, "bun.lock") {
        Ok(text) => text,
        Err(_) => Some(String::new()),
    };
    inventory.graph = Some(resolve_dependency_graph(bun_lock.as_deref(), &inventory));

    let imports_by_package: BTreeMap<String, Vec<ExternalImportSite<'_>>> = local_facts_by_pkg
        .iter()
        .map(|(pkg_id, facts)| {
            let sites = facts
                .imports
                .iter()
                .filter(|imp| imp.scope == "external")
                .map(|imp| ExternalImportSite {
                    source_module: imp.source_module.as_str(),
                    specifier: imp.specifier.as_str(),
                    type_only: imp.type_only,
                })
                .collect();
            (pkg_id.clone(), sites)
        })
        .collect();

    Ok(enrich_dependency_usage(inventory, &imports_by_package))
}

fn has_package_local_tsconfig_resolution(
    pkg_path: &str,
    files_map: &BTreeMap<String, String>,
) -> bool {
    if pkg_path.is_empty() {
        return false;
    }
    let Some(cfg_path) = find_package_tsconfig(pkg_path, files_map) else {
        return false;
    };
    for path in collect_tsconfig_extends_chain(&cfg_path, files_map) {
        if path == "tsconfig.json" {
            continue;
        }
        let Some(raw) = files_map.get(&path) else {
            continue;
        };
        if let Ok(cleaned) = strip_jsonc(raw)
            && let Ok(val) = serde_json::from_str::<serde_json::Value>(&cleaned)
            && let Some(co) = val.get("compilerOptions")
        {
            let has_paths = co
                .get("paths")
                .and_then(serde_json::Value::as_object)
                .is_some_and(|paths| !paths.is_empty());
            let has_base_url = co
                .get("baseUrl")
                .and_then(serde_json::Value::as_str)
                .is_some_and(|s| !s.trim().is_empty());
            if has_paths || has_base_url {
                return true;
            }
        }
    }
    false
}

fn find_package_tsconfig(pkg_path: &str, files_map: &BTreeMap<String, String>) -> Option<String> {
    if pkg_path.is_empty() {
        return files_map
            .contains_key("tsconfig.json")
            .then(|| "tsconfig.json".to_owned());
    }
    let candidate = format!("{pkg_path}/tsconfig.json");
    files_map.contains_key(&candidate).then_some(candidate)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_inherited_extends_chain_paths_and_base_url_with_jsonc_and_ignores_root_only() {
        let mut files = BTreeMap::new();
        files.insert(
            "tsconfig.json".to_owned(),
            r#"{
                "compilerOptions": { "paths": { "@root/*": ["./src/*"], }, },
            }"#
            .to_owned(),
        );
        files.insert(
            "configs/base.json".to_owned(),
            r#"{
                "extends": "../tsconfig.json",
                "compilerOptions": {
                    "paths": { "~/*": ["./src/*"], },
                },
            }"#
            .to_owned(),
        );
        files.insert(
            "packages/app/tsconfig.json".to_owned(),
            r#"{
                "extends": "../../configs/base",
            }"#
            .to_owned(),
        );
        files.insert(
            "packages/base-url/tsconfig.json".to_owned(),
            r#"{
                "compilerOptions": { "baseUrl": "./src" }
            }"#
            .to_owned(),
        );
        files.insert(
            "packages/lib/tsconfig.json".to_owned(),
            r#"{
                "extends": "../../tsconfig.json",
            }"#
            .to_owned(),
        );

        assert!(has_package_local_tsconfig_resolution(
            "packages/app",
            &files
        ));
        assert!(has_package_local_tsconfig_resolution(
            "packages/base-url",
            &files
        ));
        assert!(!has_package_local_tsconfig_resolution(
            "packages/lib",
            &files
        ));
        assert_eq!(
            collect_tsconfig_extends_chain("packages/app/tsconfig.json", &files),
            vec![
                "packages/app/tsconfig.json".to_owned(),
                "configs/base.json".to_owned(),
                "tsconfig.json".to_owned(),
            ]
        );
    }

    #[test]
    fn unreadable_bun_lock_degrades_graph_resolution_instead_of_aborting_scan() {
        struct UnreadableLockSource {
            inner: crate::MemoryFs,
        }

        impl WorkspaceSource for UnreadableLockSource {
            fn root(&self) -> &str {
                self.inner.root()
            }

            fn list_files(&self) -> Result<Vec<String>, SdkError> {
                self.inner.list_files()
            }

            fn read_text(&self, rel_path: &str) -> Result<Option<String>, SdkError> {
                if rel_path == "bun.lock" {
                    return Err(SdkError::Io {
                        path: "bun.lock".to_owned(),
                        message: "permission denied".to_owned(),
                    });
                }
                self.inner.read_text(rel_path)
            }

            fn config(&self) -> Result<spyglass_core::config::WorkspaceConfig, SdkError> {
                self.inner.config()
            }
        }

        let fs = crate::MemoryFs::new("/workspace")
            .with_file(
                "package.json",
                r#"{"name":"root","workspaces":["packages/*"]}"#,
            )
            .with_file(
                "packages/a/package.json",
                r#"{"name":"@ws/a","dependencies":{"zod":"^3.0.0"}}"#,
            )
            .with_file(
                "packages/a/src/index.ts",
                "import { z } from 'zod'; export const x = z;",
            );
        let source = UnreadableLockSource { inner: fs };
        let model = crate::SpyglassSdk::new()
            .analyze(&source, &AnalyzeOptions::default())
            .expect("scan should succeed when bun.lock is unreadable");
        let graph = model
            .dependency_inventory()
            .graph
            .as_ref()
            .expect("dependency graph should be present");
        assert_eq!(
            graph.resolution.status,
            spyglass_core::dependencies::DependencyResolutionStatus::Unavailable
        );
        assert!(
            graph
                .resolution
                .issues
                .iter()
                .any(|issue| issue.contains("Unsupported or unreadable bun.lock"))
        );
        assert!(
            model
                .dependency_inventory()
                .packages
                .iter()
                .any(|pkg| pkg.name == "@ws/a")
        );
    }
}
