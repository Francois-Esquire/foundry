use std::collections::BTreeMap;

use rustc_hash::FxHashSet;
use serde::Serialize;
use spyglass_core::discovery::{FileKind, classify_file};
use spyglass_core::evolution::churn::ModuleDependencyEdge;
use spyglass_core::hash::sha256_prefix16;
use spyglass_core::ordering::js_locale_compare;
use spyglass_core::surface::boundary_interactions::UsageNamespace;
use spyglass_core::surface::opportunities::ReductionOperation;

use crate::discovery::{DiscoveredPackage, path_within_package};

use super::dependencies::{SurfaceDependenciesV35, SymbolDependencyUsageV35};
use super::opportunities::ReductionOpportunityV35;
use super::symbols::SurfaceSymbolV35;
use super::types::{
    FoldBoundaryUsageV35, FoldDestinationV35, FoldFileKindV35, FoldFileV35, FoldPackagePlanV35,
    FoldResolutionV35, PackageMetadataImpactKindV35, PackageMetadataImpactV35, PlanBlockerV35,
    PlanConsequenceV35, PlanPackageRefV35, PlanStatusV35, PlannedChangeKindV35, PlannedChangeV35,
    StructuralDeltaV35, SurfaceCoreInputV35,
};
use spyglass_core::jsonc::strip_jsonc;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct FoldFpConsumed<'a> {
    import_sites: usize,
    references: usize,
    symbol_name: &'a str,
    usage_namespace: UsageNamespace,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct FoldFpMetadata<'a> {
    file: &'a str,
    kind: PackageMetadataImpactKindV35,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct FoldFpFacts<'a> {
    blockers: Vec<&'a str>,
    boundary_usage: FoldBoundaryUsageV35,
    consumed_surface: Vec<FoldFpConsumed<'a>>,
    dependency_edges: &'a [ModuleDependencyEdge],
    destination: &'a FoldDestinationV35,
    files: &'a [FoldFileV35],
    metadata: Vec<FoldFpMetadata<'a>>,
    operation: ReductionOperation,
    potentially_internalized: &'a [String],
    source: &'a PlanPackageRefV35,
    status: PlanStatusV35,
}

#[allow(clippy::too_many_arguments)]
fn fold_plan_fingerprint(
    blockers: &[PlanBlockerV35],
    boundary_usage: FoldBoundaryUsageV35,
    consumed_surface: &[SymbolDependencyUsageV35],
    dependency_edges: &[ModuleDependencyEdge],
    destination: &FoldDestinationV35,
    files: &[FoldFileV35],
    package_metadata: &[PackageMetadataImpactV35],
    potentially_internalized: &[String],
    source: &PlanPackageRefV35,
    status: PlanStatusV35,
) -> String {
    let facts = FoldFpFacts {
        blockers: blockers.iter().map(|b| b.reason.as_str()).collect(),
        boundary_usage,
        consumed_surface: consumed_surface
            .iter()
            .map(|u| FoldFpConsumed {
                import_sites: u.import_sites,
                references: u.references,
                symbol_name: u.symbol_name.as_str(),
                usage_namespace: u.usage_namespace,
            })
            .collect(),
        dependency_edges,
        destination,
        files,
        metadata: package_metadata
            .iter()
            .map(|m| FoldFpMetadata {
                file: m.file.as_str(),
                kind: m.kind,
            })
            .collect(),
        operation: ReductionOperation::FoldPackage,
        potentially_internalized,
        source,
        status,
    };
    let encoded = serde_json::to_string(&facts)
        .expect("canonical fold plan fingerprint struct serialization is infallible");
    sha256_prefix16(encoded.as_bytes())
}

fn join_rel(dir: &str, child: &str) -> String {
    if dir.is_empty() || dir == "." {
        child.to_owned()
    } else {
        format!("{dir}/{child}")
    }
}

fn strip_pkg_prefix<'a>(file: &'a str, pkg_path: &str) -> &'a str {
    if pkg_path.is_empty() || pkg_path == "." {
        file
    } else {
        file.strip_prefix(pkg_path)
            .and_then(|rest| rest.strip_prefix('/'))
            .unwrap_or(file)
    }
}

fn is_config_script_basename(name: &str) -> bool {
    const EXTS: [&str; 12] = [
        ".config.ts",
        ".config.tsx",
        ".config.mts",
        ".config.mtsx",
        ".config.cts",
        ".config.ctsx",
        ".config.js",
        ".config.jsx",
        ".config.mjs",
        ".config.mjsx",
        ".config.cjs",
        ".config.cjsx",
    ];
    EXTS.iter().any(|ext| name.ends_with(ext))
}

const SKIP_DIRS: [&str; 8] = [
    "node_modules",
    "dist",
    "build",
    "out",
    "coverage",
    ".next",
    ".turbo",
    ".cache",
];

fn has_skipped_dir_segment(rel_path: &str) -> bool {
    let mut segments = rel_path.split('/');
    let _filename = segments.next_back();
    segments.any(|seg| SKIP_DIRS.contains(&seg))
}

pub(super) fn inventory_fold_files(
    pkg: &DiscoveredPackage,
    workspace_files: Option<&BTreeMap<String, String>>,
) -> Vec<FoldFileV35> {
    let mut files = Vec::new();
    let mut classify_and_push = |file: &str| {
        let rel_within = strip_pkg_prefix(file, &pkg.path);
        if has_skipped_dir_segment(rel_within) {
            return;
        }
        let entry_name = file.rsplit('/').next().unwrap_or(file);
        if is_config_script_basename(entry_name) {
            files.push(FoldFileV35 {
                file: file.to_owned(),
                kind: FoldFileKindV35::Config,
            });
        } else if (entry_name.ends_with(".ts") || entry_name.ends_with(".tsx"))
            && !entry_name.ends_with(".d.ts")
        {
            let kind = if classify_file(rel_within) == FileKind::Test {
                FoldFileKindV35::Test
            } else {
                FoldFileKindV35::Source
            };
            files.push(FoldFileV35 {
                file: file.to_owned(),
                kind,
            });
        }
    };

    if let Some(wf) = workspace_files {
        for file in wf.keys() {
            if path_within_package(file, &pkg.path) {
                classify_and_push(file);
            }
        }
    } else {
        for file in &pkg.files {
            classify_and_push(file);
        }
    }
    files.sort_by(|a, b| js_locale_compare(&a.file, &b.file));
    files
}

fn format_fold_file_counts(files: &[FoldFileV35]) -> String {
    let mut source = 0usize;
    let mut test = 0usize;
    let mut config = 0usize;
    let mut other = 0usize;
    for f in files {
        match f.kind {
            FoldFileKindV35::Source => source += 1,
            FoldFileKindV35::Test => test += 1,
            FoldFileKindV35::Config => config += 1,
            FoldFileKindV35::Other => other += 1,
        }
    }
    let mut parts = Vec::new();
    for (label, count) in [
        ("source", source),
        ("test", test),
        ("config", config),
        ("other", other),
    ] {
        if count > 0 {
            let plural = if count == 1 { "" } else { "s" };
            parts.push(format!("{count} {label} file{plural}"));
        }
    }
    parts.join(", ")
}

fn dir_exists_in_workspace(
    dir_rel: &str,
    dest: &DiscoveredPackage,
    workspace_files: Option<&BTreeMap<String, String>>,
) -> bool {
    let prefix = format!("{dir_rel}/");
    if dest.files.iter().any(|f| f.starts_with(&prefix)) {
        return true;
    }
    workspace_files.is_some_and(|wf| wf.keys().any(|k| k.starts_with(&prefix)))
}

pub(super) fn resolve_posix_relative(base_dir: &str, rel: &str) -> Option<String> {
    let mut parts: Vec<&str> = if base_dir.is_empty() || base_dir == "." {
        Vec::new()
    } else {
        base_dir.split('/').filter(|s| !s.is_empty()).collect()
    };
    for seg in rel.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                parts.pop()?;
            }
            other => parts.push(other),
        }
    }
    Some(parts.join("/"))
}

pub(super) fn tsconfig_references_source(
    tsconfig_text: &str,
    dest_dir: &str,
    source_dir: &str,
) -> bool {
    let Ok(cleaned) = strip_jsonc(tsconfig_text) else {
        return false;
    };
    let Ok(val) = serde_json::from_str::<serde_json::Value>(&cleaned) else {
        return false;
    };
    let Some(refs) = val.get("references").and_then(serde_json::Value::as_array) else {
        return false;
    };
    refs.iter().any(|entry| {
        entry
            .get("path")
            .and_then(serde_json::Value::as_str)
            .and_then(|ref_path| resolve_posix_relative(dest_dir, ref_path))
            .is_some_and(|resolved| resolved == source_dir)
    })
}

fn dest_declares_dependency(dest: &DiscoveredPackage, source_name: &str) -> bool {
    [
        dest.declared_dependencies.dependencies.as_ref(),
        dest.declared_dependencies.dev_dependencies.as_ref(),
        dest.declared_dependencies.peer_dependencies.as_ref(),
    ]
    .into_iter()
    .flatten()
    .any(|section| section.contains_key(source_name))
}

pub(super) fn build_fold_plans_v35(
    input: &SurfaceCoreInputV35<'_>,
    symbols: &[SurfaceSymbolV35],
    dependencies: &SurfaceDependenciesV35,
    opportunities: &[ReductionOpportunityV35],
) -> Vec<FoldPackagePlanV35> {
    let Some(fold) = opportunities
        .iter()
        .find(|o| o.operation == ReductionOperation::FoldPackage)
    else {
        return Vec::new();
    };
    let Some(fold_target) = &fold.target else {
        return Vec::new();
    };

    let pkg = input.pkg;
    let source_name = pkg.name.as_deref().unwrap_or(pkg.path.as_str());
    let destination_name = fold_target.name.as_str();
    let primary = dependencies.incoming.first();

    let mut blockers: Vec<PlanBlockerV35> = Vec::new();
    let mut status = PlanStatusV35::Ready;

    let dest_pkg = input.all_packages.iter().find(|candidate| {
        candidate.id == destination_name
            || candidate.name.as_deref() == Some(destination_name)
            || candidate.path == destination_name
    });

    let destination = match dest_pkg {
        None => {
            status = PlanStatusV35::Unsupported;
            blockers.push(PlanBlockerV35 {
                detail: format!(
                    "Destination {destination_name} could not be resolved to a workspace package."
                ),
                reason: "destination-unresolved".to_owned(),
            });
            FoldDestinationV35 {
                package: destination_name.to_owned(),
                path: None,
                resolution: FoldResolutionV35::Unresolved,
                directory: None,
            }
        }
        Some(dest) => {
            let short_name = source_name.rsplit('/').next().filter(|s| !s.is_empty());
            let src_dir = join_rel(&dest.path, "src");
            if let Some(sn) = short_name
                && dir_exists_in_workspace(&src_dir, dest, input.workspace_files)
            {
                let sub_dir = join_rel(&src_dir, sn);
                let resolution = if dir_exists_in_workspace(&sub_dir, dest, input.workspace_files) {
                    FoldResolutionV35::Resolved
                } else {
                    FoldResolutionV35::Suggested
                };
                FoldDestinationV35 {
                    package: destination_name.to_owned(),
                    path: Some(dest.path.clone()),
                    resolution,
                    directory: Some(format!("src/{sn}")),
                }
            } else {
                FoldDestinationV35 {
                    package: destination_name.to_owned(),
                    path: Some(dest.path.clone()),
                    resolution: FoldResolutionV35::Unresolved,
                    directory: None,
                }
            }
        }
    };

    if primary.map(|p| p.package.as_str()) != Some(destination_name) {
        status = PlanStatusV35::Blocked;
        blockers.push(PlanBlockerV35 {
            detail: format!(
                "The fold opportunity targets {destination_name}, but current analysis identifies {} primary consumer.",
                primary.map_or("no", |p| p.package.as_str())
            ),
            reason: "destination-mismatch".to_owned(),
        });
    }

    if let Some(anchor) = input.anchor {
        if status != PlanStatusV35::Unsupported {
            status = PlanStatusV35::Blocked;
        }
        let detail = match &anchor.reason {
            None => "Source package is an anchored boundary.".to_owned(),
            Some(reason) => format!("Source package is an anchored boundary: {reason}."),
        };
        blockers.push(PlanBlockerV35 {
            detail,
            reason: "anchored-boundary".to_owned(),
        });
    }

    if pkg.boundary_type != "package" || pkg.name.is_none() {
        status = PlanStatusV35::Unsupported;
        blockers.push(PlanBlockerV35 {
            detail: format!(
                "{} is not a workspace package; package ownership of the fold source cannot be resolved.",
                pkg.path
            ),
            reason: "unresolved-package-ownership".to_owned(),
        });
    }

    let files = inventory_fold_files(pkg, input.workspace_files);
    let dependency_edges = primary.map_or_else(Vec::new, |p| p.module_edges.clone());
    let consumed_surface = primary.map_or_else(Vec::new, |p| p.symbols.clone());
    let usage_namespace = primary.map_or(UsageNamespace::None, |p| p.usage_namespace);
    let boundary_usage = FoldBoundaryUsageV35 {
        consumed_symbols: consumed_surface.len(),
        import_sites: primary.map_or(0, |p| p.import_sites),
        module_edges: dependency_edges.len(),
        usage_namespace,
    };

    let mut potentially_internalized: Vec<String> = symbols
        .iter()
        .filter(|s| s.package_public)
        .map(|s| s.name.clone())
        .collect();
    potentially_internalized.sort_by(|a, b| js_locale_compare(a, b));

    let mut external_consumers: Vec<String> = dependencies
        .incoming
        .iter()
        .skip(1)
        .map(|c| c.package.clone())
        .collect();
    external_consumers.sort_by(|a, b| js_locale_compare(a, b));

    let package_metadata = if status == PlanStatusV35::Unsupported {
        Vec::new()
    } else {
        let mut impacts = Vec::new();
        let src_manifest = join_rel(&pkg.path, "package.json");
        let has_src_manifest = input
            .workspace_files
            .map_or(pkg.boundary_type == "package", |wf| {
                wf.contains_key(&src_manifest)
            });
        if has_src_manifest {
            impacts.push(PackageMetadataImpactV35 {
                detail: format!(
                    "{source_name} package manifest defines the boundary being removed."
                ),
                file: src_manifest,
                kind: PackageMetadataImpactKindV35::SourceManifest,
            });
        }

        let src_tsconfig = join_rel(&pkg.path, "tsconfig.json");
        if input
            .workspace_files
            .is_some_and(|wf| wf.contains_key(&src_tsconfig))
        {
            impacts.push(PackageMetadataImpactV35 {
                detail: format!(
                    "{source_name} TypeScript project configuration would be absorbed or removed."
                ),
                file: src_tsconfig,
                kind: PackageMetadataImpactKindV35::SourceTsconfig,
            });
        }

        if let Some(dest) = dest_pkg {
            if dest_declares_dependency(dest, source_name) {
                impacts.push(PackageMetadataImpactV35 {
                    detail: format!(
                        "{destination_name} declares a dependency on {source_name}; removable after the fold."
                    ),
                    file: join_rel(&dest.path, "package.json"),
                    kind: PackageMetadataImpactKindV35::ConsumerDependency,
                });
            }
            let dest_tsconfig = join_rel(&dest.path, "tsconfig.json");
            if let Some(tsconfig_text) = input.workspace_files.and_then(|wf| wf.get(&dest_tsconfig))
                && tsconfig_references_source(tsconfig_text, &dest.path, &pkg.path)
            {
                impacts.push(PackageMetadataImpactV35 {
                    detail: format!(
                        "{destination_name} declares a TypeScript project reference to {source_name}."
                    ),
                    file: dest_tsconfig,
                    kind: PackageMetadataImpactKindV35::ProjectReference,
                });
            }
        }

        if input.package_patterns.iter().any(|p| p == &pkg.path) {
            impacts.push(PackageMetadataImpactV35 {
                detail: format!(
                    "Root workspace configuration lists {} explicitly.",
                    pkg.path
                ),
                file: "package.json".to_owned(),
                kind: PackageMetadataImpactKindV35::WorkspaceEntry,
            });
        }
        impacts
    };

    let mut planned_changes = Vec::new();
    if status != PlanStatusV35::Unsupported {
        let source_manifest_rel = format!("{}/package.json", pkg.path);
        planned_changes.push(PlannedChangeV35 {
            description: format!(
                "Move {} into {destination_name}.",
                format_fold_file_counts(&files)
            ),
            file: pkg.path.clone(),
            kind: PlannedChangeKindV35::MoveFile,
        });
        let consuming_modules: FxHashSet<&str> = dependency_edges
            .iter()
            .map(|edge| edge.from_file.as_str())
            .collect();
        planned_changes.push(PlannedChangeV35 {
            description: format!(
                "Rewrite {} import sites ({} module edges across {} modules) currently importing {source_name}.",
                boundary_usage.import_sites,
                boundary_usage.module_edges,
                consuming_modules.len()
            ),
            file: destination
                .path
                .clone()
                .unwrap_or_else(|| pkg.path.clone()),
            kind: PlannedChangeKindV35::RewriteImport,
        });
        planned_changes.push(PlannedChangeV35 {
            description: format!(
                "Up to {} package-public symbols become internal to {destination_name}.",
                potentially_internalized.len()
            ),
            file: pkg.path.clone(),
            kind: PlannedChangeKindV35::InternalizeSurface,
        });
        for impact in &package_metadata {
            match impact.kind {
                PackageMetadataImpactKindV35::ConsumerDependency => {
                    planned_changes.push(PlannedChangeV35 {
                        description: format!(
                            "Remove the {source_name} dependency from {destination_name}."
                        ),
                        file: impact.file.clone(),
                        kind: PlannedChangeKindV35::RemovePackageDependency,
                    });
                }
                PackageMetadataImpactKindV35::ProjectReference => {
                    planned_changes.push(PlannedChangeV35 {
                        description: format!(
                            "Update the TypeScript project reference pointing at {source_name}."
                        ),
                        file: impact.file.clone(),
                        kind: PlannedChangeKindV35::UpdateProjectReference,
                    });
                }
                _ => {}
            }
        }
        planned_changes.push(PlannedChangeV35 {
            description: format!("Remove the {source_name} workspace package boundary."),
            file: source_manifest_rel,
            kind: PlannedChangeKindV35::RemovePackageBoundary,
        });
        let config_files = files
            .iter()
            .filter(|f| f.kind == FoldFileKindV35::Config)
            .count();
        if config_files > 0 {
            let plural = if config_files == 1 { "" } else { "s" };
            planned_changes.push(PlannedChangeV35 {
                description: format!("Review {config_files} source-package config file{plural}."),
                file: pkg.path.clone(),
                kind: PlannedChangeKindV35::ReviewConfig,
            });
        }
    }

    let predicted_delta = if status == PlanStatusV35::Unsupported {
        PlanConsequenceV35::default()
    } else {
        PlanConsequenceV35 {
            certain: StructuralDeltaV35 {
                files_moved: Some(files.len() as isize),
                import_sites_rewritten: Some(boundary_usage.import_sites as isize),
                package_boundaries: Some(-1),
                package_dependency_edges: Some(-1),
                ..StructuralDeltaV35::default()
            },
            potential: StructuralDeltaV35 {
                exported_symbols: Some(-(potentially_internalized.len() as isize)),
                ..StructuralDeltaV35::default()
            },
        }
    };

    blockers.sort_by(|a, b| {
        js_locale_compare(&a.reason, &b.reason)
            .then_with(|| js_locale_compare(&a.detail, &b.detail))
    });

    let source = PlanPackageRefV35 {
        package: source_name.to_owned(),
        path: pkg.path.clone(),
    };
    let fingerprint = fold_plan_fingerprint(
        &blockers,
        boundary_usage,
        &consumed_surface,
        &dependency_edges,
        &destination,
        &files,
        &package_metadata,
        &potentially_internalized,
        &source,
        status,
    );

    vec![FoldPackagePlanV35 {
        blockers,
        boundary_usage,
        cautions: fold.cautions.clone(),
        consumed_surface,
        dependency_edges,
        destination,
        evidence: fold.evidence.clone(),
        external_consumers,
        files,
        fingerprint,
        id: format!("plan:{}", fold.id),
        intelligence: None,
        operation: ReductionOperation::FoldPackage,
        package_metadata,
        planned_changes,
        potentially_internalized,
        predicted_delta,
        source,
        status,
    }]
}
