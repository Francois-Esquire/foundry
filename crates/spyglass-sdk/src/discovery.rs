use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};
use spyglass_core::WorkspaceConfig;
use spyglass_core::discovery::{FIXTURE_DIR, is_excluded_path, normalize_workspace_path};
use spyglass_core::ordering::js_locale_compare;
use spyglass_ts::types::{BoundaryEntrypointInput, BoundaryInput};

use crate::SdkError;
use crate::envelopes::{
    SemanticsDeclarationSource, SemanticsDeclaredDependenciesV5, SemanticsSkipReason,
    SemanticsSkippedDirectoryV5,
};
use crate::surface_envelope::strip_jsonc;
use crate::vfs::{WorkspaceSource, normalize_rel_path};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredPackage {
    pub id: String,

    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,

    pub path: String,

    pub boundary_type: String,

    pub explicitly_publishable: bool,

    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub export_subpaths: Vec<String>,

    #[serde(default)]
    pub entrypoints: Vec<BoundaryEntrypointInput>,

    #[serde(default)]
    pub files: Vec<String>,

    #[serde(default)]
    pub declared_dependencies: SemanticsDeclaredDependenciesV5,
}

#[derive(Debug, Clone)]
pub struct WorkspaceDiscovery {
    pub root: String,
    pub workspace_name: Option<String>,
    pub declaration_source: Option<SemanticsDeclarationSource>,
    pub package_patterns: Vec<String>,
    pub package_patterns_unmatched: Vec<String>,
    pub exclude_unmatched: Vec<String>,
    pub units_discovered: usize,
    pub units_skipped: Vec<SemanticsSkippedDirectoryV5>,
    pub packages: Vec<DiscoveredPackage>,
    pub boundaries: Vec<BoundaryInput>,
    pub files_map: BTreeMap<String, String>,
    pub root_files: Vec<String>,
    pub compiler_paths: BTreeMap<String, Vec<String>>,
    pub tsconfig: Option<String>,
    pub all_files: Vec<String>,
}

pub fn discover_workspace(
    source: &dyn WorkspaceSource,
    config: &WorkspaceConfig,
) -> Result<WorkspaceDiscovery, SdkError> {
    let raw_files = source.list_files()?;
    let mut all_files: Vec<String> = raw_files
        .into_iter()
        .filter_map(|p| normalize_rel_path(&p))
        .filter(|p| !is_excluded_path(p) && !is_git_or_foundry_internal(p))
        .collect();
    all_files.sort();
    all_files.dedup();
    let file_set: BTreeSet<&str> = all_files.iter().map(String::as_str).collect();

    let mut all_dirs: BTreeSet<String> = BTreeSet::new();
    for path in &all_files {
        let mut cur = path.as_str();
        while let Some((parent, _)) = cur.rsplit_once('/') {
            if !parent.is_empty() {
                all_dirs.insert(parent.to_owned());
            }
            cur = parent;
        }
    }

    let root_pkg_json = source
        .read_text("package.json")?
        .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok());
    let workspace_name = root_pkg_json
        .as_ref()
        .and_then(|v| v.get("name"))
        .and_then(serde_json::Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let pnpm_yaml = source.read_text("pnpm-workspace.yaml")?;

    let pnpm_patterns = match pnpm_yaml.as_deref() {
        Some(yaml) => extract_pnpm_workspace_patterns(yaml)?,
        None => None,
    };
    let pkg_patterns = root_pkg_json
        .as_ref()
        .and_then(extract_package_json_workspaces);

    let (declared_source, declared_patterns) = if let Some(patterns) = pnpm_patterns {
        (
            Some(SemanticsDeclarationSource::PnpmWorkspaceYaml),
            patterns,
        )
    } else if let Some(patterns) = pkg_patterns {
        (
            Some(SemanticsDeclarationSource::PackageJsonWorkspaces),
            patterns,
        )
    } else {
        (None, Vec::new())
    };

    let positive_patterns: Vec<&str> = declared_patterns
        .iter()
        .map(String::as_str)
        .filter(|p| !p.starts_with('!'))
        .collect();
    let normalized_excludes: Vec<String> = config
        .exclude
        .iter()
        .map(|raw| normalize_workspace_path(raw).unwrap_or_else(|| raw.clone()))
        .collect();
    let excluded_set: BTreeSet<&str> = normalized_excludes.iter().map(String::as_str).collect();
    let mut excluded_seen: BTreeSet<String> = BTreeSet::new();
    let mut package_patterns_unmatched: Vec<String> = Vec::new();
    let mut seen_dirs: BTreeSet<String> = BTreeSet::new();
    let mut candidate_dirs: Vec<String> = Vec::new();

    if declared_source.is_some() {
        for &pat in &positive_patterns {
            let single = [pat.to_owned()];
            let mut matched_for_pat: Vec<String> = all_dirs
                .iter()
                .filter(|dir| {
                    matches_workspace_patterns(dir, &single)
                        && matches_workspace_patterns(dir, &declared_patterns)
                })
                .cloned()
                .collect();
            matched_for_pat.sort();
            if matched_for_pat.is_empty() {
                package_patterns_unmatched.push(pat.to_owned());
            }
            for dir in matched_for_pat {
                if seen_dirs.insert(dir.clone()) {
                    candidate_dirs.push(dir);
                }
            }
        }
    } else if file_set.contains("package.json") || !all_files.is_empty() {
        candidate_dirs.push(String::new());
    }

    let mut units_skipped: Vec<SemanticsSkippedDirectoryV5> = Vec::new();
    let mut packages: Vec<DiscoveredPackage> = Vec::new();
    let mut wildcard_aliases_by_pkg: BTreeMap<String, Vec<(String, String)>> = BTreeMap::new();

    for dir in candidate_dirs {
        if excluded_set.contains(dir.as_str()) {
            excluded_seen.insert(dir.clone());
        }

        let pkg_json_path = if dir.is_empty() {
            "package.json".to_owned()
        } else {
            format!("{dir}/package.json")
        };
        let pkg_text = source.read_text(&pkg_json_path)?;
        let pkg_val = pkg_text
            .as_deref()
            .and_then(|text| serde_json::from_str::<serde_json::Value>(text).ok());
        let name = pkg_val
            .as_ref()
            .and_then(|v| v.get("name"))
            .and_then(serde_json::Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);

        if excluded_set.contains(dir.as_str()) {
            units_skipped.push(SemanticsSkippedDirectoryV5 {
                name,
                path: dir,
                reason: SemanticsSkipReason::Excluded,
            });
            continue;
        }

        if declared_source.is_some() {
            let Some(pkg_id) = name.clone() else {
                units_skipped.push(SemanticsSkippedDirectoryV5 {
                    name: None,
                    path: dir,
                    reason: SemanticsSkipReason::NoPackageManifest,
                });
                continue;
            };
            if !dir_has_typescript_sources(&dir, &all_files, false) {
                units_skipped.push(SemanticsSkippedDirectoryV5 {
                    name: Some(pkg_id),
                    path: dir,
                    reason: SemanticsSkipReason::AnalysisUnsupported,
                });
                continue;
            }
        } else if pkg_val.is_some()
            && name.is_some()
            && !dir_has_typescript_sources(&dir, &all_files, true)
        {
            units_skipped.push(SemanticsSkippedDirectoryV5 {
                name,
                path: dir,
                reason: SemanticsSkipReason::AnalysisUnsupported,
            });
            continue;
        }

        let explicitly_publishable = pkg_val
            .as_ref()
            .and_then(|v| v.get("private"))
            .and_then(serde_json::Value::as_bool)
            == Some(false);

        let (export_subpaths, entrypoints, wildcard_aliases) =
            discover_entrypoints(&dir, pkg_val.as_ref(), pkg_text.as_deref(), &file_set);

        let id = name.clone().unwrap_or_else(|| {
            if dir.is_empty() {
                ".".to_owned()
            } else {
                dir.clone()
            }
        });
        if !wildcard_aliases.is_empty() {
            wildcard_aliases_by_pkg.insert(id.clone(), wildcard_aliases);
        }
        let boundary_type = if pkg_val.is_some() {
            "package".to_owned()
        } else {
            "directory".to_owned()
        };
        let declared_dependencies = pkg_val
            .as_ref()
            .map(extract_declared_dependencies)
            .unwrap_or_default();

        packages.push(DiscoveredPackage {
            id,
            name,
            path: dir,
            boundary_type,
            explicitly_publishable,
            export_subpaths,
            entrypoints,
            files: Vec::new(),
            declared_dependencies,
        });
    }

    units_skipped.sort_by(|a, b| a.path.cmp(&b.path));
    let declaration_source = if declared_source.is_some() {
        declared_source
    } else if !packages.is_empty()
        || units_skipped
            .iter()
            .any(|s| s.reason == SemanticsSkipReason::AnalysisUnsupported)
    {
        Some(SemanticsDeclarationSource::PackageJson)
    } else {
        None
    };
    let exclude_unmatched: Vec<String> = normalized_excludes
        .into_iter()
        .filter(|path| !excluded_seen.contains(path.as_str()))
        .collect();
    let units_discovered = if declared_source.is_some() {
        seen_dirs.len()
    } else {
        packages.len()
    };

    let mut dir_order: Vec<(usize, usize)> = packages
        .iter()
        .enumerate()
        .map(|(idx, pkg)| (idx, pkg.path.len()))
        .collect();
    dir_order.sort_by_key(|a| std::cmp::Reverse(a.1));

    let is_standalone = declared_source.is_none();
    let standalone_nested_dirs: BTreeSet<&str> = if is_standalone {
        all_files
            .iter()
            .filter_map(|p| p.strip_suffix("/package.json"))
            .collect()
    } else {
        BTreeSet::new()
    };

    for file in &all_files {
        if has_dot_segment(file)
            || !is_source_or_script_file(file)
            || is_excluded_analysis_source(file)
        {
            continue;
        }
        for &(idx, _) in &dir_order {
            let pkg_path = &packages[idx].path;
            if is_standalone
                && pkg_path.is_empty()
                && standalone_nested_dirs
                    .iter()
                    .any(|nested| path_within_package(file, nested))
            {
                continue;
            }
            if path_within_package(file, pkg_path) {
                packages[idx].files.push(file.clone());
                break;
            }
        }
    }

    packages.sort_by(|a, b| js_locale_compare(&a.id, &b.id).then_with(|| a.path.cmp(&b.path)));
    for pkg in &mut packages {
        pkg.files.sort();
    }

    let mut boundaries = Vec::with_capacity(packages.len());
    let mut compiler_paths: BTreeMap<String, Vec<String>> = BTreeMap::new();

    for pkg in &packages {
        let export_subpaths = if pkg.export_subpaths.is_empty() {
            None
        } else {
            Some(pkg.export_subpaths.clone())
        };
        boundaries.push(BoundaryInput {
            path: pkg.path.clone(),
            name: pkg.name.clone(),
            boundary_type: pkg.boundary_type.clone(),
            export_subpaths,
            entrypoints: pkg.entrypoints.clone(),
        });

        if let Some(pkg_name) = &pkg.name {
            for ep in &pkg.entrypoints {
                let alias = if ep.entrypoint == "." {
                    pkg_name.clone()
                } else {
                    let sub = ep.entrypoint.trim_start_matches("./");
                    format!("{pkg_name}/{sub}")
                };
                let targets = compiler_paths.entry(alias).or_default();
                if !targets.contains(&ep.file) {
                    targets.push(ep.file.clone());
                }
            }
            if let Some(wildcards) = wildcard_aliases_by_pkg.get(&pkg.id) {
                for (subpath_key, target_pattern) in wildcards {
                    let alias = if subpath_key == "." {
                        pkg_name.clone()
                    } else {
                        let sub = subpath_key.trim_start_matches("./");
                        format!("{pkg_name}/{sub}")
                    };
                    let targets = compiler_paths.entry(alias).or_default();
                    if !targets.contains(target_pattern) {
                        targets.push(target_pattern.clone());
                    }
                }
            }
        }
    }

    let owned_files: BTreeSet<&str> = packages
        .iter()
        .flat_map(|pkg| pkg.files.iter().map(String::as_str))
        .collect();

    let mut files_map = BTreeMap::new();
    let mut root_files = Vec::new();

    for file in &all_files {
        let is_src = is_source_or_script_file(file);
        let is_cfg = is_project_config_file(file);
        if !is_src && !is_cfg {
            continue;
        }
        if let Some(content) = source.read_text(file)? {
            if is_src && owned_files.contains(file.as_str()) {
                root_files.push(file.clone());
            }
            files_map.insert(file.clone(), content);
        }
    }

    load_tsconfig_extends(source, &mut files_map)?;

    let tsconfig = if files_map.contains_key("tsconfig.json") {
        Some("tsconfig.json".to_owned())
    } else {
        None
    };

    Ok(WorkspaceDiscovery {
        root: source.root().to_owned(),
        workspace_name,
        declaration_source,
        package_patterns: declared_patterns,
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
    })
}

fn dir_has_typescript_sources(dir: &str, all_files: &[String], standalone: bool) -> bool {
    let nested_pkg_dirs: BTreeSet<&str> = if standalone {
        all_files
            .iter()
            .filter_map(|p| p.strip_suffix("/package.json"))
            .collect()
    } else {
        BTreeSet::new()
    };

    all_files.iter().any(|path| {
        if has_dot_segment(path) || !path_within_package(path, dir) {
            return false;
        }
        if !(path.ends_with(".ts") || path.ends_with(".tsx")) || path.ends_with(".d.ts") {
            return false;
        }
        if standalone
            && nested_pkg_dirs
                .iter()
                .any(|nested| path_within_package(path, nested))
        {
            return false;
        }
        true
    })
}

fn extract_declared_dependencies(pkg_val: &serde_json::Value) -> SemanticsDeclaredDependenciesV5 {
    let read_map = |key: &str| -> Option<BTreeMap<String, String>> {
        let obj = pkg_val.get(key)?.as_object()?;
        let mut out = BTreeMap::new();
        for (k, v) in obj {
            if let Some(range) = v.as_str() {
                out.insert(k.clone(), range.to_owned());
            }
        }
        Some(out)
    };
    SemanticsDeclaredDependenciesV5 {
        dependencies: read_map("dependencies"),
        dev_dependencies: read_map("devDependencies"),
        optional_dependencies: read_map("optionalDependencies"),
        peer_dependencies: read_map("peerDependencies"),
    }
}

fn has_dot_segment(path: &str) -> bool {
    path.split('/').any(|seg| seg.starts_with('.'))
}

fn is_git_or_foundry_internal(path: &str) -> bool {
    path.split('/')
        .any(|seg| seg == ".git" || seg == ".foundry")
}

#[must_use]
pub fn path_within_package(file: &str, pkg_path: &str) -> bool {
    if pkg_path.is_empty() || pkg_path == "." {
        return true;
    }
    file == pkg_path
        || (file.starts_with(pkg_path) && file.as_bytes().get(pkg_path.len()) == Some(&b'/'))
}

fn is_source_or_script_file(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    lower.ends_with(".ts")
        || lower.ends_with(".tsx")
        || lower.ends_with(".mts")
        || lower.ends_with(".cts")
        || lower.ends_with(".js")
        || lower.ends_with(".jsx")
        || lower.ends_with(".mjs")
        || lower.ends_with(".cjs")
}

pub(crate) fn is_excluded_analysis_source(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    if lower.ends_with(".d.ts") || lower.ends_with(".d.mts") || lower.ends_with(".d.cts") {
        return true;
    }
    let fixture_prefix = format!("{FIXTURE_DIR}/");
    let fixture_infix = format!("/{FIXTURE_DIR}/");
    if lower.starts_with(&fixture_prefix) || lower.contains(&fixture_infix) {
        return true;
    }
    let file_name = lower.rsplit('/').next().unwrap_or(lower.as_str());
    for ext in [
        ".config.ts",
        ".config.tsx",
        ".config.mts",
        ".config.cts",
        ".config.js",
        ".config.mjs",
        ".config.cjs",
    ] {
        if let Some(stem) = file_name.strip_suffix(ext)
            && !stem.is_empty()
        {
            return true;
        }
    }
    false
}

fn is_tsconfig_file(path: &str) -> bool {
    let file_name = path.rsplit('/').next().unwrap_or(path);
    file_name == "tsconfig.json"
        || (file_name.starts_with("tsconfig.") && file_name.ends_with(".json"))
}

fn is_project_config_file(path: &str) -> bool {
    let file_name = path.rsplit('/').next().unwrap_or(path);
    file_name == "package.json" || is_tsconfig_file(path)
}

fn extract_extends_specs(val: &serde_json::Value) -> Vec<String> {
    match val.get("extends") {
        Some(serde_json::Value::String(s)) => vec![s.clone()],
        Some(serde_json::Value::Array(arr)) => arr
            .iter()
            .filter_map(serde_json::Value::as_str)
            .map(str::to_owned)
            .collect(),
        _ => Vec::new(),
    }
}

fn build_package_dirs_map(files_map: &BTreeMap<String, String>) -> BTreeMap<String, String> {
    let mut pkg_dirs = BTreeMap::new();
    for (path, content) in files_map {
        let pkg_dir = if path == "package.json" {
            ""
        } else if let Some(dir) = path.strip_suffix("/package.json") {
            if dir.split('/').any(|seg| seg == "node_modules") {
                continue;
            }
            dir
        } else {
            continue;
        };
        let Ok(val) = serde_json::from_str::<serde_json::Value>(content) else {
            continue;
        };
        if let Some(name) = val
            .get("name")
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            pkg_dirs
                .entry(name.to_owned())
                .or_insert_with(|| pkg_dir.to_owned());
        }
    }
    pkg_dirs
}

fn split_package_spec(spec: &str) -> Option<(&str, Option<&str>)> {
    if spec.starts_with('@') {
        let first_slash = spec.find('/')?;
        let rest = &spec[first_slash + 1..];
        if first_slash <= 1 || rest.is_empty() {
            return None;
        }
        if let Some(second_rel) = rest.find('/') {
            let split_at = first_slash + 1 + second_rel;
            let pkg_name = &spec[..split_at];
            let subpath = &spec[split_at + 1..];
            if second_rel == 0 {
                return None;
            }
            Some((pkg_name, (!subpath.is_empty()).then_some(subpath)))
        } else {
            Some((spec, None))
        }
    } else if let Some((pkg_name, subpath)) = spec.split_once('/') {
        if pkg_name.is_empty() {
            return None;
        }
        Some((pkg_name, (!subpath.is_empty()).then_some(subpath)))
    } else if spec.is_empty() {
        None
    } else {
        Some((spec, None))
    }
}

fn push_tsconfig_candidates(candidates: &mut Vec<String>, base: &str) {
    candidates.push(base.to_owned());
    candidates.push(format!("{base}.json"));
    candidates.push(format!("{base}/tsconfig.json"));
}

fn extends_candidate_paths(
    base_dir: &str,
    spec: &str,
    pkg_dirs: &BTreeMap<String, String>,
) -> Option<Vec<String>> {
    let trimmed = spec.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.starts_with("./") || trimmed.starts_with("../") {
        let resolved = resolve_relative_posix(base_dir, trimmed)?;
        let mut candidates = Vec::with_capacity(3);
        push_tsconfig_candidates(&mut candidates, &resolved);
        return Some(candidates);
    }
    if trimmed.starts_with('/') {
        let norm = normalize_rel_path(trimmed)?;
        let mut candidates = Vec::with_capacity(3);
        push_tsconfig_candidates(&mut candidates, &norm);
        return Some(candidates);
    }

    let norm = normalize_rel_path(trimmed)?;
    let mut candidates = Vec::new();

    if let Some((pkg_name, maybe_subpath)) = split_package_spec(&norm)
        && let Some(pkg_dir) = pkg_dirs.get(pkg_name)
    {
        if let Some(subpath) = maybe_subpath {
            if let Some(clean_sub) = normalize_rel_path(subpath) {
                let target = join_pkg_rel(pkg_dir, &clean_sub);
                push_tsconfig_candidates(&mut candidates, &target);
            }
        } else {
            candidates.push(join_pkg_rel(pkg_dir, "tsconfig.json"));
        }
    }

    let mut anc = if base_dir == "." {
        ""
    } else {
        base_dir.trim_end_matches('/')
    };
    loop {
        let nm_base = join_pkg_rel(anc, &format!("node_modules/{norm}"));
        push_tsconfig_candidates(&mut candidates, &nm_base);
        if anc.is_empty() {
            break;
        }
        anc = anc.rsplit_once('/').map_or("", |(parent, _)| parent);
    }

    push_tsconfig_candidates(&mut candidates, &norm);
    Some(candidates)
}

fn resolve_relative_posix(base_dir: &str, rel: &str) -> Option<String> {
    let normalized = rel.replace('\\', "/");
    let mut parts: Vec<&str> = if base_dir.is_empty() || base_dir == "." {
        Vec::new()
    } else {
        base_dir.split('/').filter(|s| !s.is_empty()).collect()
    };
    for seg in normalized.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                parts.pop()?;
            }
            other => parts.push(other),
        }
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join("/"))
    }
}

fn load_tsconfig_extends(
    source: &dyn WorkspaceSource,
    files_map: &mut BTreeMap<String, String>,
) -> Result<(), SdkError> {
    let pkg_dirs = build_package_dirs_map(files_map);
    let mut stack: Vec<String> = files_map
        .keys()
        .filter(|path| is_tsconfig_file(path))
        .cloned()
        .collect();
    let mut visited: BTreeSet<String> = BTreeSet::new();

    while let Some(current) = stack.pop() {
        if !visited.insert(current.clone()) {
            continue;
        }
        let Some(raw) = files_map.get(&current) else {
            continue;
        };
        let Ok(val) = serde_json::from_str::<serde_json::Value>(&strip_jsonc(raw)) else {
            continue;
        };
        let base_dir = current.rsplit_once('/').map_or("", |(dir, _)| dir);
        for spec in extract_extends_specs(&val) {
            let Some(candidates) = extends_candidate_paths(base_dir, &spec, &pkg_dirs) else {
                continue;
            };
            for candidate in candidates {
                if files_map.contains_key(&candidate) {
                    if !visited.contains(&candidate) {
                        stack.push(candidate);
                    }
                    break;
                }
                if let Some(content) = source.read_text(&candidate)? {
                    files_map.insert(candidate.clone(), content);
                    if !visited.contains(&candidate) {
                        stack.push(candidate);
                    }
                    break;
                }
            }
        }
    }
    Ok(())
}

pub(crate) fn collect_tsconfig_extends_chain(
    start_path: &str,
    files_map: &BTreeMap<String, String>,
) -> Vec<String> {
    let pkg_dirs = build_package_dirs_map(files_map);
    let mut chain = Vec::new();
    let mut visited = BTreeSet::new();
    let mut stack = vec![start_path.to_owned()];

    while let Some(current) = stack.pop() {
        if !visited.insert(current.clone()) {
            continue;
        }
        let Some(raw) = files_map.get(&current) else {
            continue;
        };
        chain.push(current.clone());
        let Ok(val) = serde_json::from_str::<serde_json::Value>(&strip_jsonc(raw)) else {
            continue;
        };
        let base_dir = current.rsplit_once('/').map_or("", |(dir, _)| dir);
        let specs = extract_extends_specs(&val);
        for spec in specs.into_iter().rev() {
            if let Some(candidates) = extends_candidate_paths(base_dir, &spec, &pkg_dirs) {
                for candidate in candidates {
                    if files_map.contains_key(&candidate) {
                        if !visited.contains(&candidate) {
                            stack.push(candidate);
                        }
                        break;
                    }
                }
            }
        }
    }

    chain
}

fn extract_package_json_workspaces(root: &serde_json::Value) -> Option<Vec<String>> {
    let ws = root.get("workspaces")?;
    let arr = ws
        .as_array()
        .or_else(|| ws.get("packages").and_then(serde_json::Value::as_array))?;
    Some(
        arr.iter()
            .filter_map(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .collect(),
    )
}

fn extract_pnpm_workspace_patterns(yaml: &str) -> Result<Option<Vec<String>>, SdkError> {
    let yaml = yaml.strip_prefix('\u{FEFF}').unwrap_or(yaml);
    let mut found_packages = false;
    let mut in_packages = false;
    let mut in_flow = false;
    let mut flow_buf = String::new();
    let mut patterns = Vec::new();

    for raw_line in yaml.lines() {
        let line = strip_yaml_comment(raw_line).trim_end();
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if in_flow {
            flow_buf.push(' ');
            flow_buf.push_str(trimmed);
            if has_unquoted_close_bracket(&flow_buf) {
                patterns.extend(parse_yaml_flow_sequence(&flow_buf)?);
                flow_buf.clear();
                in_flow = false;
            }
            continue;
        }

        if in_packages && trimmed.starts_with('[') {
            in_packages = false;
            if has_unquoted_close_bracket(trimmed) {
                patterns.extend(parse_yaml_flow_sequence(trimmed)?);
            } else {
                flow_buf.clear();
                flow_buf.push_str(trimmed);
                in_flow = true;
            }
            continue;
        }

        let is_indented = line.starts_with(' ') || line.starts_with('\t');
        if !is_indented {
            if in_packages && let Some(item) = strip_yaml_seq_dash(trimmed) {
                if let Some(value) = parse_yaml_scalar(item)? {
                    patterns.push(value);
                }
                continue;
            }
            if let Some(rest) = trimmed.strip_prefix("packages:") {
                found_packages = true;
                let after = rest.trim();
                if after.is_empty() {
                    in_packages = true;
                } else if after.starts_with('[') {
                    in_packages = false;
                    if has_unquoted_close_bracket(after) {
                        patterns.extend(parse_yaml_flow_sequence(after)?);
                    } else {
                        flow_buf.clear();
                        flow_buf.push_str(after);
                        in_flow = true;
                    }
                } else {
                    in_packages = false;
                }
            } else {
                in_packages = false;
            }
            continue;
        }

        if in_packages
            && let Some(item) = strip_yaml_seq_dash(trimmed)
            && let Some(value) = parse_yaml_scalar(item)?
        {
            patterns.push(value);
        }
    }

    if in_flow {
        patterns.extend(parse_yaml_flow_sequence(&flow_buf)?);
    }

    Ok(found_packages.then_some(patterns))
}

fn strip_yaml_seq_dash(trimmed: &str) -> Option<&str> {
    let rest = trimmed.strip_prefix('-')?;
    if rest.is_empty() || rest.starts_with(' ') || rest.starts_with('\t') {
        Some(rest)
    } else {
        None
    }
}

fn strip_yaml_comment(line: &str) -> &str {
    let mut in_single = false;
    let mut in_double = false;
    let mut escaped = false;
    let mut prev_ws = true;
    for (idx, ch) in line.char_indices() {
        if in_double {
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_double = false;
            }
            prev_ws = false;
            continue;
        }
        if in_single {
            if ch == '\'' {
                in_single = false;
            }
            prev_ws = false;
            continue;
        }
        match ch {
            '"' => {
                in_double = true;
                prev_ws = false;
            }
            '\'' => {
                in_single = true;
                prev_ws = false;
            }
            '#' if prev_ws => return &line[..idx],
            _ => prev_ws = ch.is_whitespace(),
        }
    }
    line
}

fn has_unquoted_close_bracket(text: &str) -> bool {
    let mut in_single = false;
    let mut in_double = false;
    let mut escaped = false;
    for ch in text.chars() {
        if in_double {
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_double = false;
            }
            continue;
        }
        if in_single {
            if ch == '\'' {
                in_single = false;
            }
            continue;
        }
        match ch {
            '"' => in_double = true,
            '\'' => in_single = true,
            ']' => return true,
            _ => {}
        }
    }
    false
}

fn parse_yaml_flow_sequence(raw: &str) -> Result<Vec<String>, SdkError> {
    let trimmed = raw.trim();
    let inner = trimmed.strip_prefix('[').unwrap_or(trimmed);
    let mut items = Vec::new();
    let mut current = String::new();
    let mut in_single = false;
    let mut in_double = false;
    let mut escaped = false;

    for ch in inner.chars() {
        if in_double {
            current.push(ch);
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_double = false;
            }
            continue;
        }
        if in_single {
            current.push(ch);
            if ch == '\'' {
                in_single = false;
            }
            continue;
        }
        match ch {
            '"' => {
                in_double = true;
                current.push(ch);
            }
            '\'' => {
                in_single = true;
                current.push(ch);
            }
            ',' => {
                if let Some(value) = parse_yaml_scalar(&current)? {
                    items.push(value);
                }
                current.clear();
            }
            ']' => break,
            _ => current.push(ch),
        }
    }
    if let Some(tail) = parse_yaml_scalar(&current)? {
        items.push(tail);
    }
    Ok(items)
}

fn is_yaml_non_string_unquoted(s: &str) -> bool {
    if s.is_empty() {
        return false;
    }
    if s.starts_with('{') || s.starts_with('[') {
        return true;
    }
    if matches!(
        s,
        "~" | "null" | "Null" | "NULL" | "true" | "True" | "TRUE" | "false" | "False" | "FALSE"
    ) {
        return true;
    }
    if s.parse::<i64>().is_ok() || s.parse::<f64>().is_ok() {
        return true;
    }
    if let Some(hex) = s.strip_prefix("0x").or_else(|| s.strip_prefix("0X"))
        && !hex.is_empty()
        && hex.chars().all(|c| c.is_ascii_hexdigit())
    {
        return true;
    }
    if let Some(oct) = s.strip_prefix("0o").or_else(|| s.strip_prefix("0O"))
        && !oct.is_empty()
        && oct.chars().all(|c| matches!(c, '0'..='7'))
    {
        return true;
    }
    false
}

fn parse_yaml_scalar(raw: &str) -> Result<Option<String>, SdkError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.len() >= 2 && trimmed.starts_with('"') && trimmed.ends_with('"') {
        let inner = &trimmed[1..trimmed.len() - 1];
        let mut out = String::with_capacity(inner.len());
        let mut chars = inner.chars();
        while let Some(ch) = chars.next() {
            if ch == '\\' {
                if let Some(next) = chars.next() {
                    out.push(next);
                }
            } else {
                out.push(ch);
            }
        }
        let cleaned = out.trim();
        return Ok((!cleaned.is_empty()).then(|| cleaned.to_owned()));
    }
    if trimmed.len() >= 2 && trimmed.starts_with('\'') && trimmed.ends_with('\'') {
        let inner = &trimmed[1..trimmed.len() - 1];
        let unescaped = inner.replace("''", "'");
        let cleaned = unescaped.trim();
        return Ok((!cleaned.is_empty()).then(|| cleaned.to_owned()));
    }
    if is_yaml_non_string_unquoted(trimmed) {
        return Err(SdkError::InvalidConfig {
            path: "pnpm-workspace.yaml".to_owned(),
            message: format!("non-string workspace pattern '{trimmed}'"),
        });
    }
    Ok(Some(trimmed.to_owned()))
}

#[must_use]
pub fn matches_workspace_patterns(dir: &str, patterns: &[String]) -> bool {
    let mut included = false;
    for raw in patterns {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Some(neg) = trimmed.strip_prefix('!') {
            let pat = neg.trim_start_matches("./").trim_end_matches('/');
            if glob_match_segments(pat, dir) {
                included = false;
            }
        } else {
            let pat = trimmed.trim_start_matches("./").trim_end_matches('/');
            if glob_match_segments(pat, dir) {
                included = true;
            }
        }
    }
    included
}

fn glob_match_segments(pattern: &str, candidate: &str) -> bool {
    let pat_segs: Vec<&str> = pattern.split('/').filter(|s| !s.is_empty()).collect();
    let cand_segs: Vec<&str> = candidate.split('/').filter(|s| !s.is_empty()).collect();
    match_seg_slice(&pat_segs, &cand_segs)
}

fn match_seg_slice(pat: &[&str], cand: &[&str]) -> bool {
    let mut p_idx = 0usize;
    let mut c_idx = 0usize;
    let mut star_p: Option<usize> = None;
    let mut star_c = 0usize;

    while c_idx < cand.len() {
        if p_idx < pat.len() && pat[p_idx] == "**" {
            star_p = Some(p_idx);
            star_c = c_idx;
            p_idx += 1;
        } else if p_idx < pat.len() && wildcard_match(pat[p_idx], cand[c_idx]) {
            p_idx += 1;
            c_idx += 1;
        } else if let Some(sp) = star_p {
            star_c += 1;
            c_idx = star_c;
            p_idx = sp + 1;
        } else {
            return false;
        }
    }

    while p_idx < pat.len() && pat[p_idx] == "**" {
        p_idx += 1;
    }
    p_idx == pat.len()
}

fn wildcard_match(pattern: &str, text: &str) -> bool {
    let p: Vec<char> = pattern.chars().collect();
    let t: Vec<char> = text.chars().collect();
    let (mut pi, mut ti) = (0usize, 0usize);
    let mut star_idx: Option<usize> = None;
    let mut match_idx = 0usize;

    while ti < t.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi] == t[ti]) {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star_idx = Some(pi);
            match_idx = ti;
            pi += 1;
        } else if let Some(star) = star_idx {
            pi = star + 1;
            match_idx += 1;
            ti = match_idx;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}

#[derive(Deserialize)]
struct OrderedPackageExports {
    #[serde(default)]
    exports: Option<OrderedExportValue>,
}

enum OrderedExportValue {
    String(String),
    Array(Vec<Self>),
    Object(Vec<(String, Self)>),
    Other,
}

impl<'de> Deserialize<'de> for OrderedExportValue {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        struct OrderedExportVisitor;

        impl<'de> serde::de::Visitor<'de> for OrderedExportVisitor {
            type Value = OrderedExportValue;

            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("a JSON value")
            }

            fn visit_bool<E>(self, _: bool) -> Result<Self::Value, E> {
                Ok(OrderedExportValue::Other)
            }

            fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
                Ok(OrderedExportValue::Other)
            }

            fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
                Ok(OrderedExportValue::Other)
            }

            fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
                Ok(OrderedExportValue::Other)
            }

            fn visit_unit<E>(self) -> Result<Self::Value, E> {
                Ok(OrderedExportValue::Other)
            }

            fn visit_str<E>(self, v: &str) -> Result<Self::Value, E> {
                Ok(OrderedExportValue::String(v.to_owned()))
            }

            fn visit_string<E>(self, v: String) -> Result<Self::Value, E> {
                Ok(OrderedExportValue::String(v))
            }

            fn visit_seq<A>(self, mut seq: A) -> Result<Self::Value, A::Error>
            where
                A: serde::de::SeqAccess<'de>,
            {
                let mut items = Vec::new();
                while let Some(item) = seq.next_element()? {
                    items.push(item);
                }
                Ok(OrderedExportValue::Array(items))
            }

            fn visit_map<A>(self, mut map: A) -> Result<Self::Value, A::Error>
            where
                A: serde::de::MapAccess<'de>,
            {
                let mut entries: Vec<(String, OrderedExportValue)> = Vec::new();
                while let Some((key, val)) = map.next_entry::<String, OrderedExportValue>()? {
                    if let Some((_, existing)) = entries.iter_mut().find(|(k, _)| k == &key) {
                        *existing = val;
                    } else {
                        entries.push((key, val));
                    }
                }
                Ok(OrderedExportValue::Object(entries))
            }
        }

        deserializer.deserialize_any(OrderedExportVisitor)
    }
}

fn discover_entrypoints(
    pkg_dir: &str,
    pkg_json: Option<&serde_json::Value>,
    pkg_text: Option<&str>,
    file_set: &BTreeSet<&str>,
) -> (
    Vec<String>,
    Vec<BoundaryEntrypointInput>,
    Vec<(String, String)>,
) {
    let mut subpaths = Vec::new();
    let mut entrypoints = Vec::new();
    let mut wildcard_aliases = Vec::new();
    let mut seen_eps: BTreeSet<String> = BTreeSet::new();

    let has_exports = pkg_json.and_then(|pkg| pkg.get("exports")).is_some();
    let ordered_exports = pkg_text
        .and_then(|text| serde_json::from_str::<OrderedPackageExports>(text).ok())
        .and_then(|parsed| parsed.exports);

    if let Some(pkg) = pkg_json {
        if has_exports {
            if let Some(ref exports) = ordered_exports {
                match exports {
                    OrderedExportValue::String(target) => {
                        subpaths.push(".".to_owned());
                        if let Some(resolved) = resolve_entry_target(pkg_dir, target, file_set)
                            && seen_eps.insert(".".to_owned())
                        {
                            entrypoints.push(BoundaryEntrypointInput {
                                entrypoint: ".".to_owned(),
                                file: resolved,
                            });
                        }
                    }
                    OrderedExportValue::Object(entries) => {
                        let is_subpath_map = entries.iter().any(|(k, _)| k.starts_with('.'));
                        if is_subpath_map {
                            let mut sorted: Vec<(&String, &OrderedExportValue)> =
                                entries.iter().map(|(k, v)| (k, v)).collect();
                            sorted.sort_by_key(|(a, _)| *a);
                            for (key, value) in sorted {
                                if key != "." && !key.starts_with("./") {
                                    continue;
                                }
                                subpaths.push(key.clone());
                                if key.contains('*') {
                                    if let Some(target) = pick_export_target(value)
                                        && let Some(resolved) =
                                            resolve_wildcard_target(pkg_dir, &target, file_set)
                                    {
                                        wildcard_aliases.push((key.clone(), resolved));
                                    }
                                    continue;
                                }
                                if let Some(target) = pick_export_target(value) {
                                    if target.contains('*') {
                                        if let Some(resolved) =
                                            resolve_wildcard_target(pkg_dir, &target, file_set)
                                        {
                                            wildcard_aliases.push((key.clone(), resolved));
                                        }
                                    } else if let Some(resolved) =
                                        resolve_entry_target(pkg_dir, &target, file_set)
                                        && seen_eps.insert(key.clone())
                                    {
                                        entrypoints.push(BoundaryEntrypointInput {
                                            entrypoint: key.clone(),
                                            file: resolved,
                                        });
                                    }
                                }
                            }
                        } else {
                            subpaths.push(".".to_owned());
                            if let Some(target) = pick_export_target(exports)
                                && let Some(resolved) =
                                    resolve_entry_target(pkg_dir, &target, file_set)
                                && seen_eps.insert(".".to_owned())
                            {
                                entrypoints.push(BoundaryEntrypointInput {
                                    entrypoint: ".".to_owned(),
                                    file: resolved,
                                });
                            }
                        }
                    }
                    OrderedExportValue::Array(_) | OrderedExportValue::Other => {}
                }
            }
        } else {
            for field in ["module", "main"] {
                if let Some(target) = pkg.get(field).and_then(serde_json::Value::as_str)
                    && let Some(resolved) = resolve_entry_target(pkg_dir, target, file_set)
                    && seen_eps.insert(".".to_owned())
                {
                    entrypoints.push(BoundaryEntrypointInput {
                        entrypoint: ".".to_owned(),
                        file: resolved,
                    });
                    break;
                }
            }
        }
    }

    if !has_exports && entrypoints.is_empty() && wildcard_aliases.is_empty() {
        for fallback in [
            "src/index.ts",
            "src/index.tsx",
            "index.ts",
            "index.tsx",
            "src/index.js",
            "index.js",
        ] {
            let candidate = join_pkg_rel(pkg_dir, fallback);
            if file_set.contains(candidate.as_str()) {
                entrypoints.push(BoundaryEntrypointInput {
                    entrypoint: ".".to_owned(),
                    file: candidate,
                });
                break;
            }
        }
    }

    subpaths.sort();
    subpaths.dedup();
    (subpaths, entrypoints, wildcard_aliases)
}

fn is_declaration_file(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    lower.ends_with(".d.ts") || lower.ends_with(".d.mts") || lower.ends_with(".d.cts")
}

fn is_ts_source_target(value: &str) -> bool {
    let lower = value.to_ascii_lowercase();
    (lower.ends_with(".ts")
        || lower.ends_with(".tsx")
        || lower.ends_with(".mts")
        || lower.ends_with(".cts"))
        && !is_declaration_file(&lower)
}

fn pick_export_condition_filtered(value: &OrderedExportValue, require_ts: bool) -> Option<String> {
    match value {
        OrderedExportValue::String(s) => (!require_ts || is_ts_source_target(s)).then(|| s.clone()),
        OrderedExportValue::Object(entries) => {
            for key in ["import", "default"] {
                if let Some((_, inner)) = entries.iter().find(|(k, _)| k == key)
                    && let Some(found) = pick_export_condition_filtered(inner, require_ts)
                {
                    return Some(found);
                }
            }
            for (key, inner) in entries {
                if key == "import" || key == "default" || key == "types" {
                    continue;
                }
                if let Some(found) = pick_export_condition_filtered(inner, require_ts) {
                    return Some(found);
                }
            }
            if let Some((_, inner)) = entries.iter().find(|(k, _)| k == "types")
                && let Some(found) = pick_export_condition_filtered(inner, require_ts)
            {
                return Some(found);
            }
            None
        }
        OrderedExportValue::Array(items) => items
            .iter()
            .find_map(|item| pick_export_condition_filtered(item, require_ts)),
        OrderedExportValue::Other => None,
    }
}

fn pick_export_target(value: &OrderedExportValue) -> Option<String> {
    pick_export_condition_filtered(value, true)
        .or_else(|| pick_export_condition_filtered(value, false))
}

fn resolve_wildcard_target(
    pkg_dir: &str,
    raw_target: &str,
    file_set: &BTreeSet<&str>,
) -> Option<String> {
    let cleaned = normalize_rel_path(raw_target.trim())?;
    if is_ts_source_target(&cleaned) {
        return Some(join_pkg_rel(pkg_dir, &cleaned));
    }
    let src_prefix = join_pkg_rel(pkg_dir, "src/");
    let has_src_files = file_set.iter().any(|f| f.starts_with(&src_prefix));
    if has_src_files {
        for from_prefix in ["dist/", "build/", "lib/"] {
            if let Some(rest) = cleaned.strip_prefix(from_prefix) {
                let stem = strip_js_or_dts_ext(rest);
                return Some(join_pkg_rel(pkg_dir, &format!("src/{stem}.ts")));
            }
        }
    }
    Some(join_pkg_rel(pkg_dir, &cleaned))
}

fn resolve_entry_target(
    pkg_dir: &str,
    raw_target: &str,
    file_set: &BTreeSet<&str>,
) -> Option<String> {
    let cleaned = raw_target.trim().trim_start_matches("./");
    let direct = join_pkg_rel(pkg_dir, cleaned);
    if !is_declaration_file(&direct) && file_set.contains(direct.as_str()) {
        return Some(direct);
    }

    for (from_prefix, to_prefix) in [("dist/", "src/"), ("build/", "src/"), ("lib/", "src/")] {
        if let Some(rest) = cleaned.strip_prefix(from_prefix) {
            let stem = strip_js_or_dts_ext(rest);
            for ext in [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx"] {
                let mapped = join_pkg_rel(pkg_dir, &format!("{to_prefix}{stem}{ext}"));
                if file_set.contains(mapped.as_str()) {
                    return Some(mapped);
                }
            }
        }
    }

    if !is_declaration_file(cleaned) {
        let stem = strip_js_or_dts_ext(cleaned);
        for ext in [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx"] {
            let candidate = join_pkg_rel(pkg_dir, &format!("{stem}{ext}"));
            if file_set.contains(candidate.as_str()) {
                return Some(candidate);
            }
        }
    }
    None
}

fn strip_js_or_dts_ext(path: &str) -> &str {
    for suffix in [
        ".d.ts", ".d.mts", ".d.cts", ".mjs", ".cjs", ".jsx", ".js", ".tsx", ".ts",
    ] {
        if let Some(stripped) = path.strip_suffix(suffix) {
            return stripped;
        }
    }
    path
}

fn join_pkg_rel(pkg_dir: &str, rel: &str) -> String {
    let cleaned = rel.trim_start_matches("./");
    if pkg_dir.is_empty() || pkg_dir == "." {
        cleaned.to_owned()
    } else {
        format!("{pkg_dir}/{cleaned}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::vfs::MemoryFs;

    #[test]
    fn wildcard_exports_preserve_subpaths_and_emit_compiler_paths() {
        let fs = MemoryFs::new("/repo")
            .with_file(
                "package.json",
                r#"{"name":"root","private":true,"workspaces":["packages/*"]}"#,
            )
            .with_file(
                "packages/a/package.json",
                r#"{"name":"a","private":true,"exports":{"./*":"./src/*.ts"}}"#,
            )
            .with_file("packages/a/src/foo.ts", "export const foo = 1;\n")
            .with_file(
                "packages/b/package.json",
                r#"{"name":"b","private":true,"exports":{".":"./src/index.ts"}}"#,
            )
            .with_file(
                "packages/b/src/index.ts",
                "import { foo } from \"a/foo\";\nexport const bar = foo;\n",
            );

        let discovered = discover_workspace(&fs, &WorkspaceConfig::default())
            .expect("discover wildcard workspace");
        let pkg_a = discovered
            .packages
            .iter()
            .find(|p| p.id == "a")
            .expect("package a");

        assert_eq!(pkg_a.export_subpaths, vec!["./*".to_owned()]);
        assert!(pkg_a.entrypoints.is_empty());
        assert_eq!(
            discovered.compiler_paths.get("a/*"),
            Some(&vec!["packages/a/src/*.ts".to_owned()])
        );
        assert_eq!(
            discovered.compiler_paths.get("b"),
            Some(&vec!["packages/b/src/index.ts".to_owned()])
        );
    }

    #[test]
    fn parses_all_pnpm_workspace_yaml_forms() {
        let inline_flow = r#"packages: ["packages/*", 'apps/*', libs/*] # comment"#;
        assert_eq!(
            extract_pnpm_workspace_patterns(inline_flow).unwrap(),
            Some(vec![
                "packages/*".to_owned(),
                "apps/*".to_owned(),
                "libs/*".to_owned(),
            ])
        );

        let bom_and_multiline_flow =
            "\u{FEFF}packages:\n  [\n    \"packages/*\",\n    'apps/*'\n  ]\n";
        assert_eq!(
            extract_pnpm_workspace_patterns(bom_and_multiline_flow).unwrap(),
            Some(vec!["packages/*".to_owned(), "apps/*".to_owned()])
        );

        assert!(matches!(
            extract_pnpm_workspace_patterns("packages: [1]\n"),
            Err(SdkError::InvalidConfig { .. })
        ));
        assert!(matches!(
            extract_pnpm_workspace_patterns("packages:\n  - true\n"),
            Err(SdkError::InvalidConfig { .. })
        ));

        let indentless_block =
            "packages:\n- packages/*\n- 'apps/*' # inline comment\ncatalog:\n  react: ^19\n";
        assert_eq!(
            extract_pnpm_workspace_patterns(indentless_block).unwrap(),
            Some(vec!["packages/*".to_owned(), "apps/*".to_owned()])
        );

        let indented_block = "packages:\n  - \"packages/*\"\n  - '!packages/ignored'\n";
        assert_eq!(
            extract_pnpm_workspace_patterns(indented_block).unwrap(),
            Some(vec![
                "packages/*".to_owned(),
                "!packages/ignored".to_owned()
            ])
        );

        let empty_declared = "packages: []\n";
        assert_eq!(
            extract_pnpm_workspace_patterns(empty_declared).unwrap(),
            Some(vec![])
        );

        let fs = MemoryFs::new("/repo")
            .with_file("pnpm-workspace.yaml", "packages: []\n")
            .with_file("package.json", r#"{"name":"root","private":true}"#)
            .with_file("src/index.ts", "export const x = 1;\n");
        let discovered = discover_workspace(&fs, &WorkspaceConfig::default())
            .expect("discover empty pnpm workspace");
        assert_eq!(
            discovered.declaration_source,
            Some(SemanticsDeclarationSource::PnpmWorkspaceYaml)
        );
        assert!(discovered.packages.is_empty());
    }

    #[test]
    fn excludes_dts_configs_and_test_fixtures_but_keeps_src_fixtures_and_scopes_root_files() {
        let fs = MemoryFs::new("/repo")
            .with_file(
                "package.json",
                r#"{"name":"root","private":true,"workspaces":["packages/*"]}"#,
            )
            .with_file(
                "packages/a/package.json",
                r#"{"name":"a","private":true,"exports":{".":{"types":"./src/types.d.ts","import":"./src/index.ts"}}}"#,
            )
            .with_file("packages/a/src/index.ts", "export const a = 1;\n")
            .with_file("packages/a/src/types.d.ts", "export declare const a: number;\n")
            .with_file("packages/a/src/fixtures/data.ts", "export const f = 1;\n")
            .with_file("packages/a/src/env.d.ts", "declare const FOO: string;\n")
            .with_file("packages/a/vitest.config.ts", "export default {};\n")
            .with_file(
                "packages/a/test/fixtures/sample.ts",
                "export const s = 1;\n",
            )
            .with_file(
                "packages/a/.storybook/main.ts",
                "export default {};\n",
            )
            .with_file("tools/unlisted.ts", "export const unlisted = 1;\n")
            .with_file(
                "packages/a/tsconfig.json",
                r#"{"extends":"../../configs/base.json"}"#,
            )
            .with_file(
                "configs/base.json",
                r#"{"compilerOptions":{"baseUrl":"."}}"#,
            );

        let discovered = discover_workspace(&fs, &WorkspaceConfig::default())
            .expect("discover with excluded sources");
        assert_eq!(
            discovered.root_files,
            vec![
                "packages/a/src/fixtures/data.ts".to_owned(),
                "packages/a/src/index.ts".to_owned(),
            ]
        );
        assert_eq!(
            discovered.packages[0].entrypoints[0].file,
            "packages/a/src/index.ts"
        );
        assert!(discovered.files_map.contains_key("packages/a/src/env.d.ts"));
        assert!(
            discovered
                .files_map
                .contains_key("packages/a/vitest.config.ts")
        );
        assert!(
            discovered
                .files_map
                .contains_key("packages/a/test/fixtures/sample.ts")
        );
        assert!(discovered.files_map.contains_key("configs/base.json"));
    }

    #[test]
    fn conditional_exports_prefers_import_over_types_and_rejects_unmapped_dts() {
        let fs = MemoryFs::new("/repo")
            .with_file(
                "package.json",
                r#"{"name":"root","private":true,"workspaces":["packages/*"]}"#,
            )
            .with_file(
                "packages/a/package.json",
                r#"{"name":"a","exports":{".":{"types":"./src/index.d.ts","import":"./src/index.ts"}}}"#,
            )
            .with_file("packages/a/src/index.ts", "export const a = 1;\n")
            .with_file("packages/a/src/index.d.ts", "export declare const a: number;\n")
            .with_file(
                "packages/b/package.json",
                r#"{"name":"b","exports":{".":{"types":"./src/only.d.ts"}},"main":"./src/index.ts"}"#,
            )
            .with_file("packages/b/src/index.ts", "export const b = 1;\n")
            .with_file("packages/b/src/only.d.ts", "export declare const b: number;\n");

        let discovered = discover_workspace(&fs, &WorkspaceConfig::default())
            .expect("discover conditional exports");
        let pkg_a = discovered.packages.iter().find(|p| p.id == "a").unwrap();
        assert_eq!(pkg_a.entrypoints.len(), 1);
        assert_eq!(pkg_a.entrypoints[0].file, "packages/a/src/index.ts");

        let pkg_b = discovered.packages.iter().find(|p| p.id == "b").unwrap();
        assert!(pkg_b.entrypoints.is_empty());
    }

    #[test]
    fn tsconfig_extends_resolves_workspace_packages_node_modules_and_rejects_traversal() {
        let fs = MemoryFs::new("/repo")
            .with_file(
                "package.json",
                r#"{"name":"root","private":true,"workspaces":["packages/*"]}"#,
            )
            .with_file(
                "tooling/typescript/package.json",
                r#"{"name":"@scope/tsconfig","private":true}"#,
            )
            .with_file(
                "tooling/typescript/base.json",
                r#"{"extends":"./strict.json","compilerOptions":{"strict":true}}"#,
            )
            .with_file(
                "tooling/typescript/strict.json",
                r#"{"compilerOptions":{"noImplicitAny":true}}"#,
            )
            .with_file(
                "tooling/typescript/tsconfig.json",
                r#"{"compilerOptions":{"target":"ES2022"}}"#,
            )
            .with_file(
                "node_modules/external-tsconfig/node.json",
                r#"{"compilerOptions":{"module":"NodeNext"}}"#,
            )
            .with_file(
                "packages/app/package.json",
                r#"{"name":"@scope/app","private":true}"#,
            )
            .with_file(
                "packages/app/tsconfig.json",
                r#"{"extends":"@scope/tsconfig/base.json"}"#,
            )
            .with_file("packages/app/src/index.ts", "export const app = 1;\n")
            .with_file(
                "packages/bare/package.json",
                r#"{"name":"@scope/bare","private":true}"#,
            )
            .with_file(
                "packages/bare/tsconfig.json",
                r#"{"extends":"@scope/tsconfig"}"#,
            )
            .with_file("packages/bare/src/index.ts", "export const bare = 1;\n")
            .with_file(
                "packages/nm/package.json",
                r#"{"name":"@scope/nm","private":true}"#,
            )
            .with_file(
                "packages/nm/tsconfig.json",
                r#"{"extends":"external-tsconfig/node.json"}"#,
            )
            .with_file("packages/nm/src/index.ts", "export const nm = 1;\n")
            .with_file(
                "packages/evil/package.json",
                r#"{"name":"@scope/evil","private":true}"#,
            )
            .with_file(
                "packages/evil/tsconfig.json",
                r#"{"extends":"@scope/tsconfig/../../secret.json"}"#,
            )
            .with_file("packages/evil/src/index.ts", "export const evil = 1;\n")
            .with_file("secret.json", r#"{"compilerOptions":{}}"#);

        let discovered = discover_workspace(&fs, &WorkspaceConfig::default())
            .expect("discover workspace with package and node_modules extends");

        assert!(
            discovered
                .files_map
                .contains_key("tooling/typescript/base.json")
        );
        assert!(
            discovered
                .files_map
                .contains_key("tooling/typescript/strict.json")
        );
        assert!(
            discovered
                .files_map
                .contains_key("tooling/typescript/tsconfig.json")
        );
        assert!(
            discovered
                .files_map
                .contains_key("node_modules/external-tsconfig/node.json")
        );
        assert!(!discovered.files_map.contains_key("secret.json"));

        assert_eq!(
            collect_tsconfig_extends_chain("packages/app/tsconfig.json", &discovered.files_map),
            vec![
                "packages/app/tsconfig.json".to_owned(),
                "tooling/typescript/base.json".to_owned(),
                "tooling/typescript/strict.json".to_owned(),
            ]
        );
        assert_eq!(
            collect_tsconfig_extends_chain("packages/bare/tsconfig.json", &discovered.files_map),
            vec![
                "packages/bare/tsconfig.json".to_owned(),
                "tooling/typescript/tsconfig.json".to_owned(),
            ]
        );
        assert_eq!(
            collect_tsconfig_extends_chain("packages/nm/tsconfig.json", &discovered.files_map),
            vec![
                "packages/nm/tsconfig.json".to_owned(),
                "node_modules/external-tsconfig/node.json".to_owned(),
            ]
        );
        assert_eq!(
            collect_tsconfig_extends_chain("packages/evil/tsconfig.json", &discovered.files_map),
            vec!["packages/evil/tsconfig.json".to_owned()]
        );

        let pkg_dirs = build_package_dirs_map(&discovered.files_map);
        assert!(
            extends_candidate_paths(
                "packages/app",
                "@scope/tsconfig/../../secret.json",
                &pkg_dirs
            )
            .is_none()
        );
        assert!(
            extends_candidate_paths(
                "packages/app",
                "external-tsconfig/../secret.json",
                &pkg_dirs
            )
            .is_none()
        );
    }

    #[test]
    fn conditional_exports_preserves_json_key_order_for_custom_conditions() {
        let fs = MemoryFs::new("/repo")
            .with_file(
                "package.json",
                r#"{"name":"root","private":true,"workspaces":["packages/*"]}"#,
            )
            .with_file(
                "packages/a/package.json",
                r#"{"name":"a","exports":{".":{"zebra":"./src/first.ts","alpha":"./src/second.ts"}}}"#,
            )
            .with_file("packages/a/src/first.ts", "export const first = 1;\n")
            .with_file("packages/a/src/second.ts", "export const second = 2;\n");

        let discovered = discover_workspace(&fs, &WorkspaceConfig::default())
            .expect("discover custom conditional exports");
        let pkg_a = discovered.packages.iter().find(|p| p.id == "a").unwrap();
        assert_eq!(pkg_a.entrypoints.len(), 1);
        assert_eq!(pkg_a.entrypoints[0].file, "packages/a/src/first.ts");
    }

    #[test]
    fn wildcard_export_rejects_parent_directory_traversal() {
        let fs = MemoryFs::new("/repo")
            .with_file(
                "package.json",
                r#"{"name":"root","private":true,"workspaces":["packages/*"]}"#,
            )
            .with_file(
                "packages/a/package.json",
                r#"{"name":"a","private":true,"exports":{"./*":"../other/*.ts"}}"#,
            )
            .with_file("packages/a/src/index.ts", "export const a = 1;\n")
            .with_file("packages/other/secret.ts", "export const secret = 2;\n");

        let discovered = discover_workspace(&fs, &WorkspaceConfig::default())
            .expect("discover wildcard traversal");
        assert!(!discovered.compiler_paths.contains_key("a/*"));
        assert!(resolve_wildcard_target("packages/a", "../other/*.ts", &BTreeSet::new()).is_none());
    }
}
