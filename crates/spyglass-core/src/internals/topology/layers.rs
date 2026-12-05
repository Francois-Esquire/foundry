use std::collections::BTreeMap;

use rustc_hash::FxHashMap;

use crate::ordering::{js_locale_compare, sorted_unique_locale};

use super::directories::{directory_of, path_region_of};
use super::input::PackageLocalSymbol;
use super::types::{
    InternalConsumedSymbol, InternalLayer, InternalModuleEdge, InternalModuleNode,
    InternalSymbolConsumer,
};

struct ConsumedDraft {
    symbol_id: String,
    name: String,
    module: String,
    consumers: FxHashMap<String, InternalSymbolConsumer>,
}

pub(super) fn build_consumed_surface(
    edges: &[InternalModuleEdge],
    symbol_by_id: &FxHashMap<&str, &PackageLocalSymbol>,
    technical_roots: &[String],
) -> Vec<InternalConsumedSymbol> {
    let region_of_module =
        |module: &str| path_region_of(directory_of(module), technical_roots).to_owned();

    let mut consumed_map: FxHashMap<String, ConsumedDraft> = FxHashMap::default();
    for edge in edges.iter().filter(|e| e.primary) {
        for sym in &edge.symbols {
            let (Some(symbol_id), Some(decl_module)) =
                (sym.symbol_id.as_deref(), sym.declaration_module.as_deref())
            else {
                continue;
            };
            if decl_module == edge.source.as_str()
                || sym.re_export_sites == sym.import_sites + sym.namespace_sites
            {
                continue;
            }
            let entry = consumed_map
                .entry(symbol_id.to_owned())
                .or_insert_with(|| ConsumedDraft {
                    symbol_id: symbol_id.to_owned(),
                    name: symbol_by_id
                        .get(symbol_id)
                        .map_or_else(|| sym.name.clone(), |s| s.name.clone()),
                    module: decl_module.to_owned(),
                    consumers: FxHashMap::default(),
                });
            let consumer = entry
                .consumers
                .entry(edge.source.clone())
                .or_insert_with(|| InternalSymbolConsumer {
                    binding_occurrences: 0,
                    import_sites: 0,
                    module: edge.source.clone(),
                    namespace_sites: 0,
                    type_only_sites: 0,
                    via: sym.mediated.then(|| edge.target.clone()),
                });
            consumer.import_sites += sym.import_sites;
            consumer.type_only_sites += sym.type_only_sites;
            consumer.namespace_sites += sym.namespace_sites;
            consumer.binding_occurrences += sym.binding_occurrences;
        }
    }

    let mut consumed_surface: Vec<InternalConsumedSymbol> = consumed_map
        .into_values()
        .map(|draft| {
            let mut consumers: Vec<InternalSymbolConsumer> =
                draft.consumers.into_values().collect();
            consumers.sort_by(|a, b| js_locale_compare(&a.module, &b.module));
            let consumer_directories =
                sorted_unique_locale(consumers.iter().map(|c| directory_of(&c.module)));
            let consumer_regions =
                sorted_unique_locale(consumers.iter().map(|c| region_of_module(&c.module)));
            let binding_occurrences = consumers.iter().map(|c| c.binding_occurrences).sum();
            let import_sites = consumers.iter().map(|c| c.import_sites).sum();
            let namespace_sites = consumers.iter().map(|c| c.namespace_sites).sum();
            let consumer_modules = consumers.len();
            let declaration_region = region_of_module(&draft.module);
            let exported = symbol_by_id
                .get(draft.symbol_id.as_str())
                .is_some_and(|s| s.exported);
            InternalConsumedSymbol {
                binding_occurrences,
                consumer_directories,
                consumer_modules,
                consumer_regions,
                consumers,
                declaration_module: draft.module,
                declaration_region,
                exported,
                import_sites,
                name: draft.name,
                namespace_sites,
                symbol_id: draft.symbol_id,
            }
        })
        .collect();
    consumed_surface.sort_by(|a, b| {
        b.consumer_modules
            .cmp(&a.consumer_modules)
            .then_with(|| js_locale_compare(&a.symbol_id, &b.symbol_id))
    });
    consumed_surface
}

pub(super) fn build_layers(modules: &[InternalModuleNode]) -> Vec<InternalLayer> {
    let mut layer_map: BTreeMap<usize, Vec<String>> = BTreeMap::new();
    for module in modules {
        if let Some(layer) = module.layer {
            layer_map.entry(layer).or_default().push(module.id.clone());
        }
    }
    layer_map
        .into_iter()
        .map(|(index, mut list)| {
            list.sort();
            InternalLayer {
                index,
                modules: list,
            }
        })
        .collect()
}
