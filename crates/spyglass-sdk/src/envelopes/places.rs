use std::collections::BTreeMap;

use rustc_hash::FxHashSet;
use serde::Serialize;
use spyglass_core::internals::pipeline::PackageInternals;
use spyglass_core::lenses::{WORKSPACE_ROOT, folder_of};

use crate::SdkError;
use crate::discovery::DiscoveredPackage;
use crate::surface_envelope::SurfaceReportV35;

use super::lenses::DomainPlaceKind;
use super::modules::SemanticsModuleIndexV5;

pub(super) struct PlacesIndex {
    files: FxHashSet<String>,
    folders: FxHashSet<String>,
    packages: FxHashSet<String>,
    symbols: FxHashSet<String>,
}

fn is_workspace_root_path(root: &str) -> bool {
    root.is_empty() || root == WORKSPACE_ROOT
}

fn root_holds(root: &str, path: &str) -> bool {
    is_workspace_root_path(root)
        || (path.starts_with(root) && path.as_bytes().get(root.len()) == Some(&b'/'))
}

fn root_depth(root: &str) -> usize {
    if is_workspace_root_path(root) {
        0
    } else {
        root.split('/').count()
    }
}

pub(super) fn build_places_index(
    packages: &[DiscoveredPackage],
    surfaces: &BTreeMap<String, SurfaceReportV35>,
    module_index: &SemanticsModuleIndexV5,
    facets: &[&str],
) -> PlacesIndex {
    let mut files = FxHashSet::default();
    let mut folders = FxHashSet::default();
    for module in &module_index.modules {
        files.insert(module.id.clone());
        let mut dir = folder_of(&module.id);
        while dir != WORKSPACE_ROOT && !folders.contains(dir) {
            folders.insert(dir.to_owned());
            dir = folder_of(dir);
        }
    }

    let pkg_roots: FxHashSet<String> = packages
        .iter()
        .filter(|pkg| surfaces.contains_key(&pkg.id) && !is_workspace_root_path(&pkg.path))
        .map(|pkg| pkg.path.clone())
        .collect();

    let mut named_pkgs: FxHashSet<&str> = FxHashSet::default();
    for facet in facets {
        let Some((file, _symbol)) = facet.split_once('#') else {
            continue;
        };
        let owner = packages
            .iter()
            .filter(|pkg| root_holds(&pkg.path, file))
            .max_by_key(|pkg| root_depth(&pkg.path));
        if let Some(pkg) = owner
            && surfaces.contains_key(&pkg.id)
        {
            named_pkgs.insert(pkg.id.as_str());
        }
    }

    let mut symbols = FxHashSet::default();
    for pkg_id in named_pkgs {
        if let Some(report) = surfaces.get(pkg_id) {
            for sym in &report.symbols {
                symbols.insert(sym.id.clone());
            }
        }
    }

    PlacesIndex {
        files,
        folders,
        packages: pkg_roots,
        symbols,
    }
}

pub(super) fn place_kind_of(facet: &str, places: &PlacesIndex) -> Option<DomainPlaceKind> {
    if facet.contains('#') {
        return places
            .symbols
            .contains(facet)
            .then_some(DomainPlaceKind::Symbol);
    }
    if places.packages.contains(facet) {
        return Some(DomainPlaceKind::Package);
    }
    if places.files.contains(facet) {
        return Some(DomainPlaceKind::File);
    }
    places
        .folders
        .contains(facet)
        .then_some(DomainPlaceKind::Folder)
}

pub(super) fn missing_internals_packages(
    packages: &[DiscoveredPackage],
    surfaces: &BTreeMap<String, SurfaceReportV35>,
    internals: &BTreeMap<String, PackageInternals>,
) -> Vec<String> {
    let mut missing: Vec<String> = packages
        .iter()
        .filter(|pkg| surfaces.contains_key(&pkg.id) && !internals.contains_key(&pkg.id))
        .map(|pkg| pkg.id.clone())
        .collect();
    missing.sort();
    missing
}

pub(crate) fn posix_basename(path: &str) -> &str {
    let trimmed = path.trim_end_matches('/');
    if trimmed.is_empty() {
        return "";
    }
    trimmed.rsplit('/').next().unwrap_or(trimmed)
}

pub(crate) fn to_json<T: Serialize>(value: &T) -> Result<String, SdkError> {
    serde_json::to_string(value).map_err(|err| SdkError::Serialization(err.to_string()))
}
