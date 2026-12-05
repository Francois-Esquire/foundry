use rustc_hash::{FxHashMap, FxHashSet};

use crate::discovery::{FileKind, ModuleRoleKind};
use crate::ordering::{js_locale_compare, share};

use super::directories::{directory_of, path_region_of};
use super::types::{
    InternalModuleEdge, InternalModuleNode, InternalRegionNode, InternalSeam,
    InternalSeamParticipant, InternalSeamSymbol,
};

#[derive(Default)]
struct RegionStatsDraft {
    internal: usize,
    incoming: usize,
    outgoing: usize,
    inbound: FxHashSet<String>,
    outbound: FxHashSet<String>,
}

pub(super) fn symbol_import_counts<'a>(
    edges: impl IntoIterator<Item = &'a InternalModuleEdge>,
) -> FxHashMap<String, usize> {
    let mut counts: FxHashMap<String, usize> = FxHashMap::default();
    for edge in edges {
        for symbol in &edge.symbols {
            *counts.entry(symbol.name.clone()).or_insert(0) += symbol.import_sites;
        }
    }
    counts
}

pub(super) fn ranked_seam_symbols(
    counts: &FxHashMap<String, usize>,
    limit: usize,
) -> Vec<InternalSeamSymbol> {
    let total: usize = counts.values().sum();
    let mut entries: Vec<(&str, usize)> = counts
        .iter()
        .map(|(name, &sites)| (name.as_str(), sites))
        .collect();
    entries.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| js_locale_compare(a.0, b.0)));
    entries
        .into_iter()
        .take(limit)
        .map(|(name, import_sites)| InternalSeamSymbol {
            import_sites,
            name: name.to_owned(),
            share: share(import_sites, total),
        })
        .collect()
}

fn top_participant(counts: &FxHashMap<String, usize>, total: usize) -> InternalSeamParticipant {
    let mut entries: Vec<(&str, usize)> = counts
        .iter()
        .map(|(module, &edges)| (module.as_str(), edges))
        .collect();
    entries.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| js_locale_compare(a.0, b.0)));
    let (module, module_edges) = entries.first().copied().unwrap_or(("", 0));
    InternalSeamParticipant {
        module: module.to_owned(),
        module_edges,
        share: share(module_edges, total),
    }
}

pub(super) fn build_regions_and_seams(
    module_ids: &[String],
    kind_of: &FxHashMap<String, FileKind>,
    module_by_id: &FxHashMap<&str, &InternalModuleNode>,
    edges: &[InternalModuleEdge],
    technical_roots: &[String],
) -> (Vec<InternalRegionNode>, Vec<InternalSeam>) {
    let is_primary = |module: &str| kind_of.get(module) == Some(&FileKind::Source);
    let region_of_module =
        |module: &str| path_region_of(directory_of(module), technical_roots).to_owned();

    let mut region_modules: FxHashMap<String, Vec<String>> = FxHashMap::default();
    for id in module_ids {
        region_modules
            .entry(region_of_module(id))
            .or_default()
            .push(id.clone());
    }
    let region_primary_count: FxHashMap<String, usize> = region_modules
        .iter()
        .map(|(region, list)| {
            (
                region.clone(),
                list.iter().filter(|id| is_primary(id)).count(),
            )
        })
        .collect();

    let mut region_stats: FxHashMap<String, RegionStatsDraft> = region_modules
        .keys()
        .map(|r| (r.clone(), RegionStatsDraft::default()))
        .collect();
    let mut seam_map: FxHashMap<(String, String), Vec<&InternalModuleEdge>> = FxHashMap::default();

    for edge in edges.iter().filter(|e| e.primary) {
        let from = region_of_module(&edge.source);
        let to = region_of_module(&edge.target);
        if from == to {
            if let Some(stats) = region_stats.get_mut(&from) {
                stats.internal += 1;
            }
            continue;
        }
        if let Some(stats) = region_stats.get_mut(&from) {
            stats.outgoing += 1;
            stats.outbound.insert(edge.source.clone());
        }
        if let Some(stats) = region_stats.get_mut(&to) {
            stats.incoming += 1;
            stats.inbound.insert(edge.target.clone());
        }
        seam_map.entry((from, to)).or_default().push(edge);
    }

    let mut regions: Vec<InternalRegionNode> = region_modules
        .iter()
        .map(|(id, list)| {
            let stats = region_stats.get(id);
            let dirs: FxHashSet<&str> = list.iter().map(|m| directory_of(m)).collect();
            InternalRegionNode {
                directories: dirs.len(),
                id: id.clone(),
                inbound_modules: stats.map_or(0, |s| s.inbound.len()),
                incoming_edges: stats.map_or(0, |s| s.incoming),
                internal_edges: stats.map_or(0, |s| s.internal),
                modules: list.len(),
                outbound_modules: stats.map_or(0, |s| s.outbound.len()),
                outgoing_edges: stats.map_or(0, |s| s.outgoing),
                primary_modules: region_primary_count.get(id).copied().unwrap_or(0),
            }
        })
        .collect();
    regions.sort_by(|a, b| js_locale_compare(&a.id, &b.id));

    let mut seams: Vec<InternalSeam> = seam_map
        .into_iter()
        .map(|((from, to), list)| {
            let mut sources: FxHashMap<String, usize> = FxHashMap::default();
            let mut targets: FxHashMap<String, usize> = FxHashMap::default();
            let mut import_sites = 0usize;
            let mut binding_occurrences = 0usize;
            let mut aggregator_targets = 0usize;
            for edge in &list {
                *sources.entry(edge.source.clone()).or_insert(0) += 1;
                *targets.entry(edge.target.clone()).or_insert(0) += 1;
                import_sites += edge.import_sites;
                binding_occurrences += edge.binding_occurrences;
                if module_by_id
                    .get(edge.target.as_str())
                    .is_some_and(|m| m.syntactic_role.kind == ModuleRoleKind::Aggregator)
                {
                    aggregator_targets += 1;
                }
            }
            let counts = symbol_import_counts(list.iter().copied());
            let top_symbol = ranked_seam_symbols(&counts, 1).into_iter().next();
            let mut source_modules: Vec<String> = sources.keys().cloned().collect();
            source_modules.sort();
            let mut target_modules: Vec<String> = targets.keys().cloned().collect();
            target_modules.sort();
            let from_primary = region_primary_count.get(&from).copied().unwrap_or(0);
            let to_primary = region_primary_count.get(&to).copied().unwrap_or(0);
            let edge_count = list.len();

            InternalSeam {
                aggregator_target_share: share(aggregator_targets, edge_count),
                binding_occurrences,
                from,
                import_sites,
                module_edges: edge_count,
                source_modules,
                source_participation: share(sources.len(), from_primary),
                symbol_flow: counts.len(),
                target_modules,
                target_participation: share(targets.len(), to_primary),
                to,
                top_source: top_participant(&sources, edge_count),
                top_symbol,
                top_target: top_participant(&targets, edge_count),
            }
        })
        .collect();
    seams.sort_by(|a, b| {
        b.module_edges
            .cmp(&a.module_edges)
            .then_with(|| js_locale_compare(&a.from, &b.from))
            .then_with(|| js_locale_compare(&a.to, &b.to))
    });

    (regions, seams)
}
