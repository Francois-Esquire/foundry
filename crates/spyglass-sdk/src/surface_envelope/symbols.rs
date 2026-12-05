use std::collections::{BTreeMap, BTreeSet};

use rustc_hash::FxHashMap;
use serde::{Deserialize, Serialize};
use spyglass_core::ordering::{js_locale_compare, share};
use spyglass_core::surface::boundary_interactions::{ConsumerModuleUsage, UsageNamespace};
use spyglass_core::surface::report::SurfaceSummary;
use spyglass_ts::types::{ClassifiedReferenceSite, FileImportRecord};

use crate::bridge::{compute_public_symbol_ids, owner_of_file, usage_namespace_of};
use crate::discovery::{DiscoveredPackage, path_within_package};

use super::types::SurfaceCoreInputV35;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SymbolAccessV35 {
    Public,
    Deep,
    Both,
    Unused,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConsumerUsageV35 {
    pub boundary: String,
    pub import_sites: usize,
    pub references: usize,
    pub usage_contexts: BTreeMap<String, usize>,
    pub usage_namespace: UsageNamespace,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SurfaceSymbolV35 {
    pub access: SymbolAccessV35,
    pub consumer_module_usage: Vec<ConsumerModuleUsage>,
    pub consumer_modules: Vec<String>,
    pub consumer_packages: Vec<String>,
    pub consumers: Vec<ConsumerUsageV35>,
    pub declaration_file: String,
    pub exported: bool,
    pub external_import_sites: usize,
    pub external_references: usize,
    pub id: String,
    pub kind: String,
    pub name: String,
    pub package_public: bool,
    pub primary_consumer_share: f64,
    pub usage_contexts: BTreeMap<String, usize>,
    pub usage_namespace: UsageNamespace,
}

struct BaseSymbolInfo {
    declaration_file: String,
    exported: bool,
    id: String,
    kind: String,
    name: String,
    package_public: bool,
    start_line: usize,
    reference_findable: bool,
}

#[derive(Default)]
struct ConsumerCountsAcc {
    contexts: BTreeMap<String, usize>,
    import_sites: usize,
    references: usize,
    saw_type: bool,
    saw_value: bool,
}

struct ExternalUsageV35 {
    access: SymbolAccessV35,
    consumer_modules: Vec<String>,
    consumer_module_usage: Vec<ConsumerModuleUsage>,
    consumer_packages: Vec<String>,
    consumers: Vec<ConsumerUsageV35>,
    external_import_sites: usize,
    external_references: usize,
    primary_consumer_share: f64,
    usage_contexts: BTreeMap<String, usize>,
    usage_namespace: UsageNamespace,
}

fn empty_usage_v35() -> ExternalUsageV35 {
    ExternalUsageV35 {
        access: SymbolAccessV35::Unused,
        consumer_modules: Vec::new(),
        consumer_module_usage: Vec::new(),
        consumer_packages: Vec::new(),
        consumers: Vec::new(),
        external_import_sites: 0,
        external_references: 0,
        primary_consumer_share: 0.0,
        usage_contexts: BTreeMap::new(),
        usage_namespace: UsageNamespace::None,
    }
}

fn normalized_subpath(raw: &str) -> &str {
    if raw == "." {
        ""
    } else {
        raw.strip_prefix("./").unwrap_or(raw)
    }
}

pub(super) fn classify_specifier(pkg: &DiscoveredPackage, specifier: &str) -> bool {
    let Some(name) = pkg.name.as_deref() else {
        return false;
    };
    if specifier == name {
        return true;
    }
    if let Some(subpath) = specifier
        .strip_prefix(name)
        .and_then(|rest| rest.strip_prefix('/'))
    {
        if pkg.export_subpaths.is_empty() {
            return false;
        }
        for raw in &pkg.export_subpaths {
            let entry = normalized_subpath(raw);
            if entry == subpath {
                return true;
            }
            if let Some((prefix, suffix)) = entry.split_once('*')
                && subpath.starts_with(prefix)
                && subpath.ends_with(suffix)
            {
                return true;
            }
        }
        return false;
    }
    false
}

fn file_access_fallback(
    consumer_files: &BTreeSet<String>,
    pkg: &DiscoveredPackage,
    file_imports: Option<&BTreeMap<String, Vec<FileImportRecord>>>,
) -> (bool, bool) {
    let Some(imports_map) = file_imports else {
        return (false, false);
    };
    let mut saw_public = false;
    let mut saw_deep = false;
    for file in consumer_files {
        let Some(imports) = imports_map.get(file) else {
            continue;
        };
        for imp in imports {
            if let Some(name) = pkg.name.as_deref()
                && (imp.specifier == name
                    || (imp.specifier.starts_with(name)
                        && imp.specifier.as_bytes().get(name.len()) == Some(&b'/')))
            {
                if classify_specifier(pkg, &imp.specifier) {
                    saw_public = true;
                } else {
                    saw_deep = true;
                }
                continue;
            }
            if imp
                .resolved_file
                .as_deref()
                .is_some_and(|resolved| path_within_package(resolved, &pkg.path))
            {
                saw_deep = true;
            }
        }
    }
    (saw_public, saw_deep)
}

fn usage_from_reference_sites(
    sites: &[ClassifiedReferenceSite],
    input: &SurfaceCoreInputV35<'_>,
) -> ExternalUsageV35 {
    let pkg = input.pkg;
    let mut consumers: FxHashMap<String, ConsumerCountsAcc> = FxHashMap::default();
    let mut consumer_modules: BTreeSet<String> = BTreeSet::new();
    let mut module_usage: FxHashMap<String, ConsumerModuleUsage> = FxHashMap::default();
    let mut saw_type = false;
    let mut saw_value = false;
    let mut saw_public = false;
    let mut saw_deep = false;
    let mut usage_contexts: BTreeMap<String, usize> = BTreeMap::new();
    let mut references = 0usize;
    let mut import_sites = 0usize;

    for site in sites {
        let file = site.file();
        if path_within_package(file, &pkg.path)
            || file.contains("/node_modules/")
            || file.starts_with("node_modules/")
        {
            continue;
        }
        let owner = owner_of_file(file, input.all_packages, input.module_graph);
        consumer_modules.insert(file.to_owned());

        let consumer = consumers.entry(owner.to_owned()).or_default();
        let mod_counts =
            module_usage
                .entry(file.to_owned())
                .or_insert_with(|| ConsumerModuleUsage {
                    import_sites: 0,
                    module: file.to_owned(),
                    package: owner.to_owned(),
                    references: 0,
                });

        match site {
            ClassifiedReferenceSite::ImportSite {
                re_export,
                specifier,
                type_only,
                ..
            } => {
                import_sites += 1;
                consumer.import_sites += 1;
                mod_counts.import_sites += 1;
                if let Some(spec) = specifier.as_deref() {
                    if classify_specifier(pkg, spec) {
                        saw_public = true;
                    } else {
                        saw_deep = true;
                    }
                }
                if *type_only {
                    saw_type = true;
                    consumer.saw_type = true;
                }
                if *re_export {
                    *usage_contexts.entry("re-export".to_owned()).or_insert(0) += 1;
                    *consumer.contexts.entry("re-export".to_owned()).or_insert(0) += 1;
                }
            }
            ClassifiedReferenceSite::Usage { context, space, .. } => {
                references += 1;
                consumer.references += 1;
                mod_counts.references += 1;
                *usage_contexts.entry(context.clone()).or_insert(0) += 1;
                *consumer.contexts.entry(context.clone()).or_insert(0) += 1;
                if space == "type" {
                    saw_type = true;
                    consumer.saw_type = true;
                } else if space == "value" {
                    saw_value = true;
                    consumer.saw_value = true;
                }
            }
        }
    }

    if references + import_sites == 0 {
        return empty_usage_v35();
    }

    if !saw_public && !saw_deep {
        let (fb_pub, fb_deep) = file_access_fallback(&consumer_modules, pkg, input.file_imports);
        saw_public |= fb_pub;
        saw_deep |= fb_deep;
    }

    let mut sorted_consumers: Vec<ConsumerUsageV35> = consumers
        .iter()
        .map(|(boundary, counts)| ConsumerUsageV35 {
            boundary: boundary.clone(),
            import_sites: counts.import_sites,
            references: counts.references,
            usage_contexts: counts.contexts.clone(),
            usage_namespace: usage_namespace_of(counts.saw_type, counts.saw_value),
        })
        .collect();
    sorted_consumers.sort_by(|a, b| {
        b.references
            .cmp(&a.references)
            .then_with(|| b.import_sites.cmp(&a.import_sites))
            .then_with(|| js_locale_compare(&a.boundary, &b.boundary))
    });

    let primary_consumer_share = if references > 0 {
        sorted_consumers
            .first()
            .map_or(0.0, |p| p.references as f64 / references as f64)
    } else {
        0.0
    };

    let access = match (saw_public, saw_deep) {
        (true, true) => SymbolAccessV35::Both,
        (true, false) => SymbolAccessV35::Public,
        (false, true) => SymbolAccessV35::Deep,
        (false, false) => SymbolAccessV35::Public,
    };

    let mut consumer_packages: Vec<String> = consumers.into_keys().collect();
    consumer_packages.sort();

    let mut sorted_module_usage: Vec<ConsumerModuleUsage> = module_usage.into_values().collect();
    sorted_module_usage.sort_by(|a, b| js_locale_compare(&a.module, &b.module));

    ExternalUsageV35 {
        access,
        consumer_modules: consumer_modules.into_iter().collect(),
        consumer_module_usage: sorted_module_usage,
        consumer_packages,
        consumers: sorted_consumers,
        external_import_sites: import_sites,
        external_references: references,
        primary_consumer_share,
        usage_contexts,
        usage_namespace: usage_namespace_of(saw_type, saw_value),
    }
}

fn collect_base_symbols(input: &SurfaceCoreInputV35<'_>) -> Vec<BaseSymbolInfo> {
    let findable_by_id: FxHashMap<&str, bool> = input
        .pkg_facts
        .map(|pf| {
            pf.symbols
                .iter()
                .map(|s| (s.id.as_str(), s.reference_findable))
                .collect()
        })
        .unwrap_or_default();

    let public_symbol_ids =
        compute_public_symbol_ids(input.pkg, input.local_facts, input.pkg_facts);

    let mut base: Vec<BaseSymbolInfo> = if let Some(lf) = input.local_facts {
        lf.symbols
            .iter()
            .map(|s| BaseSymbolInfo {
                declaration_file: s.declaration_file.clone(),
                exported: s.exported,
                id: s.id.clone(),
                kind: s.kind.clone(),
                name: s.name.clone(),
                package_public: public_symbol_ids.contains(s.id.as_str()),
                start_line: s.start_line,
                reference_findable: findable_by_id.get(s.id.as_str()).copied().unwrap_or(true),
            })
            .collect()
    } else if let Some(pf) = input.pkg_facts {
        pf.symbols
            .iter()
            .map(|s| BaseSymbolInfo {
                declaration_file: s.declaration_file.clone(),
                exported: s.exported,
                id: s.id.clone(),
                kind: s.kind.clone(),
                name: s.name.clone(),
                package_public: public_symbol_ids.contains(s.id.as_str()),
                start_line: s.start_line,
                reference_findable: s.reference_findable,
            })
            .collect()
    } else {
        Vec::new()
    };

    base.sort_by(|a, b| {
        js_locale_compare(&a.declaration_file, &b.declaration_file)
            .then_with(|| a.start_line.cmp(&b.start_line))
            .then_with(|| js_locale_compare(&a.name, &b.name))
    });
    base
}

pub(super) fn build_symbols_v35(input: &SurfaceCoreInputV35<'_>) -> Vec<SurfaceSymbolV35> {
    let base_symbols = collect_base_symbols(input);

    base_symbols
        .into_iter()
        .map(|sym| {
            let usage = if !sym.exported || !sym.reference_findable {
                empty_usage_v35()
            } else if let Some(pf) = input.pkg_facts {
                match pf.references.get(&sym.id) {
                    Some(sites) => usage_from_reference_sites(sites, input),
                    None => empty_usage_v35(),
                }
            } else {
                empty_usage_v35()
            };

            SurfaceSymbolV35 {
                access: usage.access,
                consumer_module_usage: usage.consumer_module_usage,
                consumer_modules: usage.consumer_modules,
                consumer_packages: usage.consumer_packages,
                consumers: usage.consumers,
                declaration_file: sym.declaration_file,
                exported: sym.exported,
                external_import_sites: usage.external_import_sites,
                external_references: usage.external_references,
                id: sym.id,
                kind: sym.kind,
                name: sym.name,
                package_public: sym.package_public,
                primary_consumer_share: usage.primary_consumer_share,
                usage_contexts: usage.usage_contexts,
                usage_namespace: usage.usage_namespace,
            }
        })
        .collect()
}

pub(super) fn compute_surface_summary_v35(symbols: &[SurfaceSymbolV35]) -> SurfaceSummary {
    let total_symbols = symbols.len();
    let module_exported_symbols = symbols.iter().filter(|s| s.exported).count();
    let package_public_symbols = symbols.iter().filter(|s| s.package_public).count();
    let externally_used_symbols = symbols
        .iter()
        .filter(|s| s.package_public && s.external_references + s.external_import_sites > 0)
        .count();

    SurfaceSummary {
        declared_surface_ratio: share(package_public_symbols, total_symbols),
        export_utilization: share(externally_used_symbols, package_public_symbols),
        externally_used_symbols,
        external_surface_ratio: share(externally_used_symbols, total_symbols),
        module_exported_symbols,
        module_only_exports: module_exported_symbols.saturating_sub(package_public_symbols),
        package_public_symbols,
        total_symbols,
        unused_external_exports: package_public_symbols.saturating_sub(externally_used_symbols),
    }
}
