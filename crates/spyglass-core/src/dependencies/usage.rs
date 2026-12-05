use std::collections::{BTreeMap, BTreeSet};

use super::types::{
    DependencyEdgeUsage, DependencyInventory, DependencyUsageMethod, DependencyUsageSummary,
    ResolvedDependencyGraph,
};

pub struct ExternalImportSite<'a> {
    pub source_module: &'a str,
    pub specifier: &'a str,
    pub type_only: bool,
}

#[derive(Default)]
struct UsageFiles {
    runtime: BTreeSet<String>,
    type_only: BTreeSet<String>,
}

#[must_use]
pub fn imported_package(specifier: &str) -> Option<String> {
    if specifier.starts_with('.')
        || specifier.starts_with('/')
        || specifier.starts_with('#')
        || specifier.contains(':')
    {
        return None;
    }
    let mut segments = specifier.split('/');
    let first = segments.next()?;
    if specifier.starts_with('@') {
        if let Some(second) = segments.next() {
            Some(format!("{first}/{second}"))
        } else {
            Some(first.to_owned())
        }
    } else {
        Some(first.to_owned())
    }
}

fn collect_import_evidence(sites: &[ExternalImportSite<'_>]) -> BTreeMap<String, UsageFiles> {
    let mut names: BTreeMap<String, UsageFiles> = BTreeMap::new();
    for site in sites {
        let Some(pkg_name) = imported_package(site.specifier) else {
            continue;
        };
        let entry = names.entry(pkg_name).or_default();
        if site.type_only {
            entry.type_only.insert(site.source_module.to_owned());
        } else {
            entry.runtime.insert(site.source_module.to_owned());
        }
    }
    names
}

fn build_edge_usage(files: Option<&UsageFiles>) -> DependencyEdgeUsage {
    let Some(files) = files else {
        return DependencyEdgeUsage {
            importing_files: Vec::new(),
            runtime_files: Vec::new(),
            type_only_files: Vec::new(),
        };
    };
    let mut importing: BTreeSet<&str> = BTreeSet::new();
    for f in &files.runtime {
        importing.insert(f.as_str());
    }
    for f in &files.type_only {
        importing.insert(f.as_str());
    }
    let importing_files: Vec<String> = importing.into_iter().map(str::to_owned).collect();
    let runtime_files: Vec<String> = files.runtime.iter().cloned().collect();
    let type_only_files: Vec<String> = files
        .type_only
        .iter()
        .filter(|file| !files.runtime.contains(*file))
        .cloned()
        .collect();
    DependencyEdgeUsage {
        importing_files,
        runtime_files,
        type_only_files,
    }
}

#[must_use]
pub fn enrich_dependency_usage(
    inventory: &DependencyInventory,
    imports_by_package: &BTreeMap<String, Vec<ExternalImportSite<'_>>>,
) -> DependencyInventory {
    let evidence: BTreeMap<&str, BTreeMap<String, UsageFiles>> = imports_by_package
        .iter()
        .map(|(pkg_id, sites)| (pkg_id.as_str(), collect_import_evidence(sites)))
        .collect();

    let graph = inventory.graph.as_ref().map(|g| ResolvedDependencyGraph {
        edges: g
            .edges
            .iter()
            .map(|edge| {
                let mut next = edge.clone();
                if let Some(pkg_evidence) = evidence.get(edge.source.as_str()) {
                    next.usage = Some(build_edge_usage(pkg_evidence.get(&edge.name)));
                }
                next
            })
            .collect(),
        nodes: g.nodes.clone(),
        resolution: g.resolution.clone(),
        schema_version: g.schema_version,
    });

    let mut analyzed_packages: Vec<String> = inventory
        .packages
        .iter()
        .filter(|pkg| evidence.contains_key(pkg.id.as_str()))
        .map(|pkg| pkg.id.clone())
        .collect();
    analyzed_packages.sort();

    let mut unavailable_packages: Vec<String> = inventory
        .packages
        .iter()
        .filter(|pkg| !evidence.contains_key(pkg.id.as_str()))
        .map(|pkg| pkg.id.clone())
        .collect();
    unavailable_packages.sort();

    DependencyInventory {
        graph,
        packages: inventory.packages.clone(),
        schema_version: inventory.schema_version,
        skipped: inventory.skipped.clone(),
        usage: Some(DependencyUsageSummary {
            analyzed_packages,
            method: DependencyUsageMethod::StaticImports,
            unavailable_packages,
        }),
    }
}
