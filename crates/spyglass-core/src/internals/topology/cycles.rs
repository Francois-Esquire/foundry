use rustc_hash::{FxHashMap, FxHashSet};

use crate::ordering::{js_locale_compare, sorted_unique};
use crate::surface::gravity::Condensation;

use super::directories::{directory_of, path_region_of};
use super::regions::{ranked_seam_symbols, symbol_import_counts};
use super::types::{InternalCycle, InternalCycleScope, InternalModuleEdge};

pub(super) type CyclicComponents = Vec<(String, Vec<String>)>;

pub(super) fn collect_cyclic_components(
    condensation: &Condensation,
) -> (CyclicComponents, FxHashMap<String, String>) {
    let mut cyclic_components: Vec<(String, Vec<String>)> = condensation
        .members
        .iter()
        .filter(|(_, members)| members.len() > 1)
        .map(|(comp, members)| {
            let mut sorted = members.clone();
            sorted.sort();
            (comp.clone(), sorted)
        })
        .collect();
    cyclic_components.sort_by(|a, b| {
        b.1.len().cmp(&a.1.len()).then_with(|| {
            js_locale_compare(
                a.1.first().map_or("", String::as_str),
                b.1.first().map_or("", String::as_str),
            )
        })
    });

    let mut cycle_ids: FxHashMap<String, String> = FxHashMap::default();
    for (idx, (comp, members)) in cyclic_components.iter().enumerate() {
        let id = format!("cycle-{}", idx + 1);
        cycle_ids.insert(comp.clone(), id.clone());
        for member in members {
            cycle_ids.insert(member.clone(), id.clone());
        }
    }

    (cyclic_components, cycle_ids)
}

pub(super) fn build_cycles(
    cyclic_components: &[(String, Vec<String>)],
    cycle_ids: &FxHashMap<String, String>,
    edges: &[InternalModuleEdge],
    technical_roots: &[String],
    top_symbols_limit: usize,
) -> Vec<InternalCycle> {
    let region_of_module =
        |module: &str| path_region_of(directory_of(module), technical_roots).to_owned();

    cyclic_components
        .iter()
        .map(|(component, members)| {
            let member_set: FxHashSet<&str> = members.iter().map(String::as_str).collect();
            let mut internal: Vec<&InternalModuleEdge> = Vec::new();
            let mut entry_edges = 0usize;
            let mut exit_edges = 0usize;
            for edge in edges {
                if !edge.primary {
                    continue;
                }
                let src_in = member_set.contains(edge.source.as_str());
                let tgt_in = member_set.contains(edge.target.as_str());
                match (src_in, tgt_in) {
                    (true, true) => internal.push(edge),
                    (false, true) => entry_edges += 1,
                    (true, false) => exit_edges += 1,
                    (false, false) => {}
                }
            }
            let cycle_dirs = sorted_unique(members.iter().map(|m| directory_of(m)));
            let cycle_regions = sorted_unique(members.iter().map(|m| region_of_module(m)));
            let scope = if cycle_dirs.len() == 1 {
                InternalCycleScope::Directory
            } else if cycle_regions.len() == 1 {
                InternalCycleScope::Region
            } else {
                InternalCycleScope::CrossRegion
            };
            let counts = symbol_import_counts(internal.iter().copied());
            InternalCycle {
                directories: cycle_dirs,
                entry_edges,
                exit_edges,
                id: cycle_ids
                    .get(component)
                    .cloned()
                    .unwrap_or_else(|| component.clone()),
                import_sites: internal.iter().map(|e| e.import_sites).sum(),
                internal_edges: internal.len(),
                modules: members.clone(),
                regions: cycle_regions,
                scope,
                symbol_flow: counts.len(),
                top_symbols: ranked_seam_symbols(&counts, top_symbols_limit),
            }
        })
        .collect()
}
