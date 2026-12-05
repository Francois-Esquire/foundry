use rustc_hash::{FxHashMap, FxHashSet};

use crate::internals::topology::InternalModuleEdge;
use crate::ordering::{js_locale_compare, sorted_unique_locale};
use crate::surface::gravity::{DirectedGraph, condense};

use super::ResponsibilityContext;
use super::types::{
    DominantRelationshipSymbol, RelationshipPathRegions, ResponsibilityPathSeamComparison,
    ResponsibilityRegion, ResponsibilityRelationship,
};

pub(super) fn build_relationships(
    ctx: &ResponsibilityContext<'_>,
    region_of_module: &FxHashMap<String, String>,
    top_symbols_limit: usize,
) -> Vec<ResponsibilityRelationship> {
    let mut rel_drafts: FxHashMap<(String, String), Vec<&InternalModuleEdge>> =
        FxHashMap::default();
    for edge in &ctx.primary_edges {
        let (Some(from), Some(to)) = (
            region_of_module.get(&edge.source),
            region_of_module.get(&edge.target),
        ) else {
            continue;
        };
        if from == to {
            continue;
        }
        rel_drafts
            .entry((from.clone(), to.clone()))
            .or_default()
            .push(edge);
    }

    let mut relationships: Vec<ResponsibilityRelationship> = rel_drafts
        .into_iter()
        .map(|((from, to), edge_list)| {
            let mut symbol_sites: FxHashMap<String, (Option<String>, usize)> = FxHashMap::default();
            let mut concepts: FxHashSet<String> = FxHashSet::default();
            let mut import_sites = 0usize;
            let mut within = 0usize;
            let mut mediated_edges = 0usize;

            for edge in &edge_list {
                import_sites += edge.import_sites;
                if ctx.path_region_of_mod(&edge.source) == ctx.path_region_of_mod(&edge.target) {
                    within += 1;
                }
                if !edge.symbols.is_empty() && edge.symbols.iter().all(|s| s.mediated) {
                    mediated_edges += 1;
                }
                for sym in &edge.symbols {
                    let key = sym
                        .symbol_id
                        .clone()
                        .unwrap_or_else(|| format!("name:{}", sym.name));
                    let entry = symbol_sites
                        .entry(key)
                        .or_insert_with(|| (sym.symbol_id.clone(), 0));
                    entry.1 += sym.import_sites + sym.namespace_sites;
                    if let Some(sid) = sym.symbol_id.as_deref()
                        && ctx.finding_by_id.get(sid).is_some_and(|f| f.concept_seed)
                    {
                        concepts.insert(sid.to_owned());
                    }
                }
            }

            let symbol_flow = symbol_sites.len();
            let mut ranked_syms: Vec<(String, Option<String>, usize)> = symbol_sites
                .into_iter()
                .map(|(k, (sid, sites))| (k, sid, sites))
                .collect();
            ranked_syms.sort_by(|a, b| b.2.cmp(&a.2).then_with(|| js_locale_compare(&a.0, &b.0)));
            let dominant_symbols: Vec<DominantRelationshipSymbol> = ranked_syms
                .into_iter()
                .take(top_symbols_limit)
                .map(|(key, symbol_id, sites)| {
                    let name = match symbol_id.as_deref() {
                        None => key.strip_prefix("name:").unwrap_or(&key).to_owned(),
                        Some(sid) => ctx
                            .finding_by_id
                            .get(sid)
                            .map_or_else(|| key.clone(), |f| f.name.clone()),
                    };
                    DominantRelationshipSymbol {
                        name,
                        symbol_id,
                        import_sites: sites,
                    }
                })
                .collect();

            let module_edges = edge_list.len();
            ResponsibilityRelationship {
                concepts: sorted_unique_locale(concepts),
                dominant_symbols,
                from,
                import_sites,
                mediated_edges,
                module_edges,
                path_regions: RelationshipPathRegions {
                    within,
                    across: module_edges.saturating_sub(within),
                },
                source_modules: sorted_unique_locale(edge_list.iter().map(|e| e.source.clone())),
                symbol_flow,
                target_modules: sorted_unique_locale(edge_list.iter().map(|e| e.target.clone())),
                to,
            }
        })
        .collect();
    relationships.sort_by(|a, b| {
        b.module_edges
            .cmp(&a.module_edges)
            .then_with(|| js_locale_compare(&a.from, &b.from))
            .then_with(|| js_locale_compare(&a.to, &b.to))
    });
    relationships
}

pub(super) fn build_region_cycles(
    regions: &[ResponsibilityRegion],
    relationships: &[ResponsibilityRelationship],
) -> Vec<Vec<String>> {
    let rel_graph = DirectedGraph::new(
        regions.iter().map(|r| r.id.as_str()),
        relationships
            .iter()
            .map(|r| (r.from.as_str(), r.to.as_str())),
    );
    let rel_cond = condense(&rel_graph);
    let mut region_cycles: Vec<Vec<String>> = rel_cond
        .members
        .into_values()
        .filter(|members| members.len() > 1)
        .map(sorted_unique_locale)
        .collect();
    region_cycles.sort_by(|a, b| {
        b.len().cmp(&a.len()).then_with(|| {
            js_locale_compare(
                a.first().map_or("", String::as_str),
                b.first().map_or("", String::as_str),
            )
        })
    });
    region_cycles
}

pub(super) fn build_path_seams(
    ctx: &ResponsibilityContext<'_>,
    region_of_module: &FxHashMap<String, String>,
) -> Vec<ResponsibilityPathSeamComparison> {
    let mut path_seam_map: FxHashMap<(String, String), ResponsibilityPathSeamComparison> =
        FxHashMap::default();
    for edge in &ctx.primary_edges {
        let from = ctx.path_region_of_mod(&edge.source);
        let to = ctx.path_region_of_mod(&edge.target);
        if from == to {
            continue;
        }
        let draft = path_seam_map
            .entry((from.to_owned(), to.to_owned()))
            .or_insert_with(|| ResponsibilityPathSeamComparison {
                across_responsibilities: 0,
                from: from.to_owned(),
                module_edges: 0,
                to: to.to_owned(),
                unresolved: 0,
                within_responsibility: 0,
            });
        draft.module_edges += 1;
        match (
            region_of_module.get(&edge.source),
            region_of_module.get(&edge.target),
        ) {
            (Some(src), Some(dst)) if src == dst => draft.within_responsibility += 1,
            (Some(_), Some(_)) => draft.across_responsibilities += 1,
            _ => draft.unresolved += 1,
        }
    }
    let mut path_seams: Vec<ResponsibilityPathSeamComparison> =
        path_seam_map.into_values().collect();
    path_seams.sort_by(|a, b| {
        b.module_edges
            .cmp(&a.module_edges)
            .then_with(|| js_locale_compare(&a.from, &b.from))
            .then_with(|| js_locale_compare(&a.to, &b.to))
    });
    path_seams
}
