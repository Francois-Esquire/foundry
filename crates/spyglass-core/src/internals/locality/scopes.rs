use rustc_hash::{FxHashMap, FxHashSet};

use crate::internals::topology::{
    InternalDirectoryNode, InternalModuleNode, InternalPackageTopology, ROOT_DIRECTORY,
};
use crate::ordering::js_locale_compare;

use super::types::{ArchitecturalScope, ArchitecturalScopeKind, ArchitecturalScopeRef};

pub(super) fn scope_id(kind: ArchitecturalScopeKind, path: &str) -> String {
    format!("{}:{path}", kind.as_str())
}

pub(super) fn scope_ref(kind: ArchitecturalScopeKind, path: &str) -> ArchitecturalScopeRef {
    ArchitecturalScopeRef {
        id: scope_id(kind, path),
        kind,
        path: path.to_owned(),
    }
}

pub(super) fn compute_lineage<'a>(
    directory: &'a str,
    directory_by_id: &FxHashMap<&'a str, &'a InternalDirectoryNode>,
    cache: &FxHashMap<&'a str, Vec<&'a str>>,
) -> Vec<&'a str> {
    let mut suffix = Vec::new();
    let mut visited: FxHashSet<&'a str> = FxHashSet::default();
    let mut cur = directory;
    let mut prefix: Option<&[&'a str]> = None;
    while visited.insert(cur) {
        if let Some(cached) = cache.get(cur) {
            prefix = Some(cached.as_slice());
            break;
        }
        suffix.push(cur);
        let Some(parent) = directory_by_id
            .get(cur)
            .copied()
            .and_then(|d| d.parent.as_deref())
        else {
            break;
        };
        cur = parent;
    }
    suffix.reverse();
    match prefix {
        Some(base) => {
            let mut chain = Vec::with_capacity(base.len() + suffix.len());
            chain.extend_from_slice(base);
            chain.extend(suffix);
            chain
        }
        None => suffix,
    }
}

pub(super) fn build_lineages<'a>(
    directories: &'a [InternalDirectoryNode],
    directory_by_id: &FxHashMap<&'a str, &'a InternalDirectoryNode>,
) -> FxHashMap<&'a str, Vec<&'a str>> {
    let mut lineages: FxHashMap<&'a str, Vec<&'a str>> = FxHashMap::default();
    for dir in directories {
        let id = dir.id.as_str();
        if !lineages.contains_key(id) {
            let chain = compute_lineage(id, directory_by_id, &lineages);
            lineages.insert(id, chain);
        }
    }
    lineages
}

pub(super) fn build_scopes<'a>(
    topology: &'a InternalPackageTopology,
    module_by_id: &FxHashMap<&'a str, &'a InternalModuleNode>,
    lineages: &FxHashMap<&'a str, Vec<&'a str>>,
) -> Vec<ArchitecturalScope> {
    let primary_modules: Vec<String> = topology
        .modules
        .iter()
        .filter(|m| m.primary)
        .map(|m| m.id.clone())
        .collect();
    let mut directory_scope_modules: FxHashMap<&str, Vec<String>> = FxHashMap::default();
    let mut region_scope_modules: FxHashMap<&str, Vec<String>> = FxHashMap::default();
    for id in &primary_modules {
        let Some(module) = module_by_id.get(id.as_str()) else {
            continue;
        };
        if let Some(chain) = lineages.get(module.directory.as_str()) {
            for &ancestor in chain {
                directory_scope_modules
                    .entry(ancestor)
                    .or_default()
                    .push(id.clone());
            }
        }
        region_scope_modules
            .entry(module.region.as_str())
            .or_default()
            .push(id.clone());
    }

    let package_id = &topology.package.id;
    let package_scope_id = scope_id(ArchitecturalScopeKind::Package, package_id);
    let mut scopes = Vec::new();
    scopes.push(ArchitecturalScope {
        id: package_scope_id.clone(),
        kind: ArchitecturalScopeKind::Package,
        modules: primary_modules.clone(),
        parent: None,
        path: package_id.clone(),
    });

    let mut region_keys: Vec<&str> = region_scope_modules.keys().copied().collect();
    region_keys.sort_by(|a, b| js_locale_compare(a, b));
    for region in region_keys {
        scopes.push(ArchitecturalScope {
            id: scope_id(ArchitecturalScopeKind::Region, region),
            kind: ArchitecturalScopeKind::Region,
            modules: region_scope_modules.remove(region).unwrap_or_default(),
            parent: Some(package_scope_id.clone()),
            path: region.to_owned(),
        });
    }
    for dir in &topology.directories {
        scopes.push(ArchitecturalScope {
            id: scope_id(ArchitecturalScopeKind::Directory, &dir.id),
            kind: ArchitecturalScopeKind::Directory,
            modules: directory_scope_modules
                .remove(dir.id.as_str())
                .unwrap_or_default(),
            parent: Some(match dir.parent.as_deref() {
                None => package_scope_id.clone(),
                Some(p) => scope_id(ArchitecturalScopeKind::Directory, p),
            }),
            path: dir.id.clone(),
        });
    }
    for id in &primary_modules {
        let dir = module_by_id
            .get(id.as_str())
            .map_or(ROOT_DIRECTORY, |m| m.directory.as_str());
        scopes.push(ArchitecturalScope {
            id: scope_id(ArchitecturalScopeKind::Module, id),
            kind: ArchitecturalScopeKind::Module,
            modules: vec![id.clone()],
            parent: Some(scope_id(ArchitecturalScopeKind::Directory, dir)),
            path: id.clone(),
        });
    }
    scopes
}
