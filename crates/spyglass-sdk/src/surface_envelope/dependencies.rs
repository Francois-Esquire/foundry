use std::collections::{BTreeMap, BTreeSet};

use rustc_hash::FxHashMap;
use serde::{Deserialize, Serialize};
use spyglass_core::evolution::churn::ModuleDependencyEdge;
use spyglass_core::ordering::{js_locale_compare, share};
use spyglass_core::surface::boundary_interactions::UsageNamespace;
use spyglass_core::surface::dependencies::{PackageShapeSignal, PrimaryConsumer};

use crate::bridge::owner_of_file;
use crate::discovery::path_within_package;

use super::symbols::SurfaceSymbolV35;
use super::types::SurfaceCoreInputV35;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SymbolDependencyUsageV35 {
    pub import_sites: usize,
    pub references: usize,
    pub symbol_id: String,
    pub symbol_name: String,
    pub usage_contexts: BTreeMap<String, usize>,
    pub usage_namespace: UsageNamespace,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageConsumerV35 {
    pub import_sites: usize,
    pub module_edges: Vec<ModuleDependencyEdge>,
    pub package: String,
    pub reference_share: f64,
    pub references: usize,
    pub surface_share: f64,
    pub symbols: Vec<SymbolDependencyUsageV35>,
    pub symbols_used: usize,
    pub usage_namespace: UsageNamespace,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageDependencyV35 {
    pub module_edges: usize,
    pub modules: Vec<ModuleDependencyEdge>,
    pub package: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SurfaceDependenciesV35 {
    pub average_symbol_distribution: f64,
    pub consumer_packages: usize,
    pub dependency_packages: usize,
    pub incoming: Vec<PackageConsumerV35>,
    pub outgoing: Vec<PackageDependencyV35>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub primary_consumer: Option<PrimaryConsumer>,
    pub shape_signals: Vec<PackageShapeSignal>,
}

fn merge_namespace(current: UsageNamespace, next: UsageNamespace) -> UsageNamespace {
    if current == UsageNamespace::None {
        return next;
    }
    if next == UsageNamespace::None || current == next {
        return current;
    }
    UsageNamespace::Both
}

struct IncomingEdgeGroup {
    edges: Vec<ModuleDependencyEdge>,
    type_only: bool,
}

struct ConsumerAccV35 {
    import_sites: usize,
    references: usize,
    symbols: Vec<SymbolDependencyUsageV35>,
    usage_namespace: UsageNamespace,
}

fn sort_module_edges(edges: &mut [ModuleDependencyEdge]) {
    edges.sort_by(|a, b| {
        js_locale_compare(&a.from_file, &b.from_file)
            .then_with(|| js_locale_compare(&a.to_file, &b.to_file))
    });
}

pub(super) fn build_dependencies_v35(
    input: &SurfaceCoreInputV35<'_>,
    symbols: &[SurfaceSymbolV35],
) -> SurfaceDependenciesV35 {
    let pkg = input.pkg;
    let mut incoming_edges: FxHashMap<String, IncomingEdgeGroup> = FxHashMap::default();
    let mut outgoing_edges: FxHashMap<String, Vec<ModuleDependencyEdge>> = FxHashMap::default();

    for edge in &input.module_graph.edges {
        let from_in = path_within_package(&edge.from_file, &pkg.path);
        let to_in = path_within_package(&edge.to_file, &pkg.path);
        if from_in == to_in {
            continue;
        }
        if to_in {
            let owner = owner_of_file(&edge.from_file, input.all_packages, input.module_graph);
            let group =
                incoming_edges
                    .entry(owner.to_owned())
                    .or_insert_with(|| IncomingEdgeGroup {
                        edges: Vec::new(),
                        type_only: true,
                    });
            group.edges.push(edge.clone());
            if edge.type_only != Some(true) {
                group.type_only = false;
            }
        } else {
            let owner = owner_of_file(&edge.to_file, input.all_packages, input.module_graph);
            outgoing_edges
                .entry(owner.to_owned())
                .or_default()
                .push(edge.clone());
        }
    }
    for group in incoming_edges.values_mut() {
        sort_module_edges(&mut group.edges);
    }
    for list in outgoing_edges.values_mut() {
        sort_module_edges(list);
    }

    let used: Vec<&SurfaceSymbolV35> = symbols
        .iter()
        .filter(|s| s.exported && s.external_references + s.external_import_sites > 0)
        .collect();
    let total_references: usize = used.iter().map(|s| s.external_references).sum();

    let mut accumulators: FxHashMap<String, ConsumerAccV35> = FxHashMap::default();
    for symbol in &used {
        for consumer in &symbol.consumers {
            let acc = accumulators
                .entry(consumer.boundary.clone())
                .or_insert_with(|| ConsumerAccV35 {
                    import_sites: 0,
                    references: 0,
                    symbols: Vec::new(),
                    usage_namespace: UsageNamespace::None,
                });
            acc.references += consumer.references;
            acc.import_sites += consumer.import_sites;
            acc.usage_namespace = merge_namespace(acc.usage_namespace, consumer.usage_namespace);
            acc.symbols.push(SymbolDependencyUsageV35 {
                import_sites: consumer.import_sites,
                references: consumer.references,
                symbol_id: symbol.id.clone(),
                symbol_name: symbol.name.clone(),
                usage_contexts: consumer.usage_contexts.clone(),
                usage_namespace: consumer.usage_namespace,
            });
        }
    }

    let mut consumer_names: BTreeSet<String> = BTreeSet::new();
    for name in accumulators.keys() {
        consumer_names.insert(name.clone());
    }
    for name in incoming_edges.keys() {
        consumer_names.insert(name.clone());
    }

    let mut incoming: Vec<PackageConsumerV35> = consumer_names
        .into_iter()
        .map(|name| {
            let acc = accumulators.remove(&name);
            let edge_entry = incoming_edges.remove(&name);
            let (mut symbol_usages, usage_namespace, references, import_sites) = match acc {
                Some(a) => (a.symbols, a.usage_namespace, a.references, a.import_sites),
                None => {
                    let ns = if edge_entry.as_ref().is_some_and(|e| e.type_only) {
                        UsageNamespace::Type
                    } else {
                        UsageNamespace::Value
                    };
                    (Vec::new(), ns, 0, 0)
                }
            };
            symbol_usages.sort_by(|a, b| {
                b.references
                    .cmp(&a.references)
                    .then_with(|| b.import_sites.cmp(&a.import_sites))
                    .then_with(|| js_locale_compare(&a.symbol_name, &b.symbol_name))
            });
            let symbols_used = symbol_usages.len();
            PackageConsumerV35 {
                import_sites,
                module_edges: edge_entry.map_or_else(Vec::new, |e| e.edges),
                package: name,
                reference_share: share(references, total_references),
                references,
                surface_share: share(symbols_used, used.len()),
                symbols: symbol_usages,
                symbols_used,
                usage_namespace,
            }
        })
        .collect();
    incoming.sort_by(|a, b| {
        b.references
            .cmp(&a.references)
            .then_with(|| b.symbols_used.cmp(&a.symbols_used))
            .then_with(|| js_locale_compare(&a.package, &b.package))
    });

    let mut outgoing: Vec<PackageDependencyV35> = outgoing_edges
        .into_iter()
        .map(|(package, modules)| PackageDependencyV35 {
            module_edges: modules.len(),
            modules,
            package,
        })
        .collect();
    outgoing.sort_by(|a, b| {
        b.module_edges
            .cmp(&a.module_edges)
            .then_with(|| js_locale_compare(&a.package, &b.package))
    });

    let primary_consumer = incoming.first().map(|p| PrimaryConsumer {
        package: p.package.clone(),
        reference_share: p.reference_share,
        surface_share: p.surface_share,
    });
    let average_symbol_distribution = if used.is_empty() {
        0.0
    } else {
        used.iter()
            .map(|s| s.consumer_packages.len())
            .sum::<usize>() as f64
            / used.len() as f64
    };
    let shape_signals = classify_shape_signals_v35(&incoming, &outgoing, &input.policy.dependency);

    SurfaceDependenciesV35 {
        average_symbol_distribution,
        consumer_packages: incoming.len(),
        dependency_packages: outgoing.len(),
        incoming,
        outgoing,
        primary_consumer,
        shape_signals,
    }
}

fn classify_shape_signals_v35(
    incoming: &[PackageConsumerV35],
    outgoing: &[PackageDependencyV35],
    policy: &spyglass_core::config::policy::DependencyPolicy,
) -> Vec<PackageShapeSignal> {
    let mut signals = Vec::new();
    let primary = incoming.first();
    let concentrated = primary.is_some_and(|p| {
        p.reference_share >= policy.high_share || p.surface_share >= policy.high_share
    });
    let distributed = primary.is_some_and(|p| {
        incoming.len() >= policy.distributed_min_consumers
            && p.references > 0
            && p.reference_share < policy.distributed_max_share
    });

    if incoming.len() == 1 {
        signals.push(PackageShapeSignal::SingleConsumer);
    }
    if concentrated {
        signals.push(PackageShapeSignal::ConcentratedConsumption);
    }
    if distributed {
        signals.push(PackageShapeSignal::DistributedConsumption);
    }
    if incoming.len() >= policy.high_fan_in {
        signals.push(PackageShapeSignal::HighFanIn);
    }
    if outgoing.len() >= policy.high_fan_out {
        signals.push(PackageShapeSignal::HighFanOut);
    }
    if let Some(p) = primary
        && incoming.len() == 1
        && p.references + p.import_sites + p.module_edges.len() > 0
        && !outgoing.iter().any(|d| d.package == p.package)
    {
        signals.push(PackageShapeSignal::OneWaySatellite);
    }
    if distributed && incoming.len() >= policy.high_fan_in && incoming.len() > outgoing.len() {
        signals.push(PackageShapeSignal::SharedHub);
    }
    signals
}
