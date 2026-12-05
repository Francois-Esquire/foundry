use rustc_hash::{FxHashMap, FxHashSet};

use crate::ordering::js_locale_compare;

use super::types::{InternalDirectoryEdge, InternalDirectoryNode, InternalModuleEdge};

pub(crate) const ROOT_DIRECTORY: &str = ".";

pub(crate) fn is_directory_above_regions(
    node: Option<&InternalDirectoryNode>,
    directory: &str,
    technical_roots: &[String],
    missing_is_above: bool,
) -> bool {
    let Some(node) = node else {
        return missing_is_above || directory == ROOT_DIRECTORY;
    };
    if node.parent.is_none() {
        return true;
    }
    node.depth == 1 && technical_roots.iter().any(|root| root == &node.id)
}

#[must_use]
pub fn path_region_of<'a>(directory: &'a str, technical_roots: &[String]) -> &'a str {
    if directory.is_empty() || directory == ROOT_DIRECTORY {
        return ROOT_DIRECTORY;
    }
    let mut parts = directory.split('/');
    let Some(first) = parts.next() else {
        return ROOT_DIRECTORY;
    };
    if technical_roots.iter().any(|root| root == first) {
        parts.next().unwrap_or(ROOT_DIRECTORY)
    } else {
        first
    }
}

pub(crate) fn directory_of(module_id: &str) -> &str {
    module_id
        .rsplit_once('/')
        .map_or(ROOT_DIRECTORY, |(dir, _)| dir)
}

pub(crate) fn strip_package_prefix<'a>(path: &'a str, prefix: &str) -> &'a str {
    path.strip_prefix(prefix).unwrap_or(path)
}

pub(crate) fn package_prefix(package_path: &str) -> String {
    if package_path.is_empty() || package_path == ROOT_DIRECTORY {
        String::new()
    } else {
        format!("{package_path}/")
    }
}

fn directory_segments(directory: &str) -> Vec<&str> {
    if directory == ROOT_DIRECTORY || directory.is_empty() {
        Vec::new()
    } else {
        directory.split('/').collect()
    }
}

fn parent_of(directory: &str) -> Option<String> {
    let parts = directory_segments(directory);
    match parts.len() {
        0 => None,
        1 => Some(ROOT_DIRECTORY.to_owned()),
        n => Some(parts[..n - 1].join("/")),
    }
}

fn directory_lineage(directory: &str) -> Vec<String> {
    let parts = directory_segments(directory);
    let mut out = Vec::with_capacity(parts.len() + 1);
    out.push(ROOT_DIRECTORY.to_owned());
    for depth in 1..=parts.len() {
        out.push(parts[..depth].join("/"));
    }
    out
}

pub(super) fn directory_distance(left: &str, right: &str) -> usize {
    let left_parts = directory_segments(left);
    let right_parts = directory_segments(right);
    let common = left_parts
        .iter()
        .zip(right_parts.iter())
        .take_while(|(a, b)| a == b)
        .count();
    left_parts.len() + right_parts.len() - 2 * common
}

#[derive(Default)]
struct DirectoryEdgeDraft {
    from: String,
    to: String,
    module_edges: usize,
    import_sites: usize,
    symbols: FxHashSet<String>,
    sources: FxHashSet<String>,
    targets: FxHashSet<String>,
}

pub(super) fn build_directories_and_edges(
    module_ids: &[String],
    edges: &[InternalModuleEdge],
    technical_roots: &[String],
) -> (Vec<InternalDirectoryNode>, Vec<InternalDirectoryEdge>) {
    let mut directory_modules: FxHashMap<String, Vec<String>> = FxHashMap::default();
    let mut descendants: FxHashMap<String, usize> = FxHashMap::default();
    let mut lineage_cache: FxHashMap<String, Vec<String>> = FxHashMap::default();
    descendants.insert(ROOT_DIRECTORY.to_owned(), 0);
    for id in module_ids {
        let owning = directory_of(id).to_owned();
        directory_modules
            .entry(owning.clone())
            .or_default()
            .push(id.clone());
        let lineage = lineage_cache
            .entry(owning.clone())
            .or_insert_with(|| directory_lineage(&owning));
        for ancestor in lineage.iter() {
            *descendants.entry(ancestor.clone()).or_insert(0) += 1;
        }
    }
    let mut directory_ids: Vec<String> = descendants.keys().cloned().collect();
    directory_ids.sort_by(|a, b| js_locale_compare(a, b));

    let mut children: FxHashMap<String, Vec<String>> = FxHashMap::default();
    for id in &directory_ids {
        if let Some(parent) = parent_of(id) {
            children.entry(parent).or_default().push(id.clone());
        }
    }
    let mut directory_stats: FxHashMap<String, (usize, usize, usize)> = directory_ids
        .iter()
        .map(|d| (d.clone(), (0, 0, 0)))
        .collect();
    for edge in edges.iter().filter(|e| e.primary) {
        let from_dir = directory_of(&edge.source);
        let to_dir = directory_of(&edge.target);
        if !lineage_cache.contains_key(from_dir) {
            lineage_cache.insert(from_dir.to_owned(), directory_lineage(from_dir));
        }
        if !lineage_cache.contains_key(to_dir) {
            lineage_cache.insert(to_dir.to_owned(), directory_lineage(to_dir));
        }
        if let (Some(from_lin), Some(to_lin_vec)) =
            (lineage_cache.get(from_dir), lineage_cache.get(to_dir))
        {
            let mut to_lin: FxHashSet<&str> = to_lin_vec.iter().map(String::as_str).collect();
            for dir in from_lin {
                if let Some(stats) = directory_stats.get_mut(dir) {
                    if to_lin.remove(dir.as_str()) {
                        stats.0 += 1;
                    } else {
                        stats.2 += 1;
                    }
                }
            }
            for dir in to_lin {
                if let Some(stats) = directory_stats.get_mut(dir) {
                    stats.1 += 1;
                }
            }
        }
    }

    let directories: Vec<InternalDirectoryNode> = directory_ids
        .iter()
        .map(|id| {
            let (internal_edges, incoming_edges, outgoing_edges) =
                directory_stats.get(id).copied().unwrap_or((0, 0, 0));
            let mut direct_modules = directory_modules.remove(id).unwrap_or_default();
            direct_modules.sort();
            InternalDirectoryNode {
                child_directories: children.remove(id).unwrap_or_default(),
                depth: directory_segments(id).len(),
                descendant_modules: descendants.get(id).copied().unwrap_or(0),
                direct_modules,
                id: id.clone(),
                incoming_edges,
                internal_edges,
                outgoing_edges,
                parent: parent_of(id),
                region: path_region_of(id, technical_roots).to_owned(),
            }
        })
        .collect();

    let mut dir_edge_map: FxHashMap<(String, String), DirectoryEdgeDraft> = FxHashMap::default();
    for edge in edges.iter().filter(|e| e.primary) {
        let from = directory_of(&edge.source);
        let to = directory_of(&edge.target);
        if from == to {
            continue;
        }
        let entry = dir_edge_map
            .entry((from.to_owned(), to.to_owned()))
            .or_insert_with(|| DirectoryEdgeDraft {
                from: from.to_owned(),
                to: to.to_owned(),
                ..Default::default()
            });
        entry.module_edges += 1;
        entry.import_sites += edge.import_sites;
        for sym in &edge.symbols {
            entry.symbols.insert(sym.name.clone());
        }
        entry.sources.insert(edge.source.clone());
        entry.targets.insert(edge.target.clone());
    }
    let mut directory_edges: Vec<InternalDirectoryEdge> = dir_edge_map
        .into_values()
        .map(|entry| InternalDirectoryEdge {
            from: entry.from,
            import_sites: entry.import_sites,
            module_edges: entry.module_edges,
            source_modules: entry.sources.len(),
            symbols: entry.symbols.len(),
            target_modules: entry.targets.len(),
            to: entry.to,
        })
        .collect();
    directory_edges.sort_by(|a, b| {
        js_locale_compare(&a.from, &b.from).then_with(|| js_locale_compare(&a.to, &b.to))
    });

    (directories, directory_edges)
}
