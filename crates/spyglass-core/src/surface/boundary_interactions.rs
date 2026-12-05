use rustc_hash::{FxHashMap, FxHashSet};
use serde::{Deserialize, Serialize};

use crate::ordering::{js_locale_compare, share};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum UsageNamespace {
    Type,
    Value,
    Both,
    None,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoundaryModuleEdge {
    pub from_file: String,
    pub to_file: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub type_only: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConsumerModuleUsage {
    pub module: String,
    pub package: String,
    pub import_sites: usize,
    pub references: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoundarySurfaceSymbol {
    pub id: String,
    pub declaration_file: String,
    pub package_public: bool,
    pub consumer_module_usage: Vec<ConsumerModuleUsage>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConsumerSymbolUsage {
    pub symbol_id: String,
    pub import_sites: usize,
    pub references: usize,
    pub usage_namespace: UsageNamespace,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IncomingBoundaryConsumer {
    pub package: String,
    pub usage_namespace: UsageNamespace,
    pub module_edges: Vec<BoundaryModuleEdge>,
    pub symbols: Vec<ConsumerSymbolUsage>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutgoingBoundaryDependency {
    pub package: String,
    pub modules: Vec<BoundaryModuleEdge>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutgoingImportSite {
    pub declaration_module: String,
    pub package: String,
    pub source_module: String,
    pub symbol_key: String,
    pub symbol_name: String,
    pub type_declaration: bool,
    pub type_only: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoundaryInteractionInput {
    pub target: String,
    pub package_public_symbols: usize,
    pub symbols: Vec<BoundarySurfaceSymbol>,
    pub incoming: Vec<IncomingBoundaryConsumer>,
    pub outgoing: Vec<OutgoingBoundaryDependency>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoundaryModuleContribution {
    pub module: String,
    pub module_edges: usize,
    pub import_sites: usize,
    pub references: Option<usize>,
    pub symbols: usize,
    pub share: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoundaryBreadth {
    pub source_modules: usize,
    pub destination_modules: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoundaryConcentration {
    pub source_module_share: f64,
    pub destination_module_share: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoundarySymbolsSummary {
    pub distinct: usize,
    pub package_public: Option<usize>,
    pub references: Option<usize>,
    pub references_per_symbol: Option<f64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoundaryUsageSummary {
    pub namespace: UsageNamespace,
    pub type_only_symbols: usize,
    pub value_only_symbols: usize,
    pub both_symbols: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoundaryInteraction {
    pub from: String,
    pub to: String,
    pub module_edges: usize,
    pub import_sites: usize,
    pub symbols: BoundarySymbolsSummary,
    pub usage: BoundaryUsageSummary,
    pub surface_coverage: Option<f64>,
    pub breadth: BoundaryBreadth,
    pub concentration: BoundaryConcentration,
    pub source_modules: Vec<BoundaryModuleContribution>,
    pub destination_modules: Vec<BoundaryModuleContribution>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoundaryInteractionTotals {
    pub import_sites: usize,
    pub module_edges: usize,
    pub packages: usize,
    pub references: Option<usize>,
    pub symbols: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoundaryInteractionSummary {
    pub incoming: BoundaryInteractionTotals,
    pub outgoing: BoundaryInteractionTotals,
    pub through_paths: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoundaryInteractionReport {
    pub target: String,
    pub summary: BoundaryInteractionSummary,
    pub incoming: Vec<BoundaryInteraction>,
    pub outgoing: Vec<BoundaryInteraction>,
}

#[derive(Default)]
struct ModuleTally {
    import_sites: usize,
    module_edges: usize,
    references: usize,
    symbols: FxHashSet<String>,
}

#[derive(Default, Clone, Copy)]
struct NamespaceCounts {
    both: usize,
    type_only: usize,
    value_only: usize,
}

#[must_use]
pub fn analyze_boundary_interactions(
    input: &BoundaryInteractionInput,
    outgoing_imports: &[OutgoingImportSite],
) -> BoundaryInteractionReport {
    let target = input.target.as_str();
    let symbols_by_id: FxHashMap<&str, &BoundarySurfaceSymbol> = input
        .symbols
        .iter()
        .map(|symbol| (symbol.id.as_str(), symbol))
        .collect();

    let incoming: Vec<BoundaryInteraction> = input
        .incoming
        .iter()
        .map(|consumer| {
            incoming_interaction(
                input.package_public_symbols,
                target,
                consumer,
                &symbols_by_id,
            )
        })
        .collect();

    let incoming_symbols: FxHashSet<&str> = input
        .incoming
        .iter()
        .flat_map(|consumer| {
            consumer
                .symbols
                .iter()
                .map(|usage| usage.symbol_id.as_str())
        })
        .collect();

    let mut sites_by_package: FxHashMap<&str, Vec<&OutgoingImportSite>> = FxHashMap::default();
    for site in outgoing_imports {
        sites_by_package
            .entry(site.package.as_str())
            .or_default()
            .push(site);
    }

    let edges_by_package: FxHashMap<&str, &[BoundaryModuleEdge]> = input
        .outgoing
        .iter()
        .map(|dep| (dep.package.as_str(), dep.modules.as_slice()))
        .collect();

    let mut dependency_names: FxHashSet<&str> = FxHashSet::default();
    dependency_names.extend(edges_by_package.keys().copied());
    dependency_names.extend(sites_by_package.keys().copied());

    let mut outgoing: Vec<BoundaryInteraction> = dependency_names
        .into_iter()
        .map(|name| {
            let edges = edges_by_package.get(name).copied().unwrap_or(&[]);
            let sites = sites_by_package.get(name).map_or(&[][..], Vec::as_slice);
            outgoing_interaction(target, name, edges, sites)
        })
        .collect();

    outgoing.sort_by(|a, b| {
        b.import_sites
            .cmp(&a.import_sites)
            .then_with(|| b.module_edges.cmp(&a.module_edges))
            .then_with(|| js_locale_compare(&a.to, &b.to))
    });

    let outgoing_symbols: FxHashSet<&str> = outgoing_imports
        .iter()
        .map(|site| site.symbol_key.as_str())
        .collect();

    let mut through_paths = 0usize;
    for consumer in &incoming {
        for dependency in &outgoing {
            if consumer.from != dependency.to {
                through_paths += 1;
            }
        }
    }

    BoundaryInteractionReport {
        target: input.target.clone(),
        summary: BoundaryInteractionSummary {
            incoming: compute_totals(&incoming, incoming_symbols.len(), true),
            outgoing: compute_totals(&outgoing, outgoing_symbols.len(), false),
            through_paths,
        },
        incoming,
        outgoing,
    }
}

fn tally_edges(
    edges: &[BoundaryModuleEdge],
    sources: &mut FxHashMap<String, ModuleTally>,
    destinations: &mut FxHashMap<String, ModuleTally>,
) {
    for edge in edges {
        sources
            .entry(edge.from_file.clone())
            .or_default()
            .module_edges += 1;
        destinations
            .entry(edge.to_file.clone())
            .or_default()
            .module_edges += 1;
    }
}

fn build_contributions(
    tallies: FxHashMap<String, ModuleTally>,
    boundary_import_sites: usize,
    measured: bool,
) -> Vec<BoundaryModuleContribution> {
    let mut out: Vec<BoundaryModuleContribution> = tallies
        .into_iter()
        .map(|(module, counts)| BoundaryModuleContribution {
            module,
            module_edges: counts.module_edges,
            import_sites: counts.import_sites,
            references: measured.then_some(counts.references),
            symbols: counts.symbols.len(),
            share: share(counts.import_sites, boundary_import_sites),
        })
        .collect();

    out.sort_by(|a, b| {
        b.import_sites
            .cmp(&a.import_sites)
            .then_with(|| b.references.unwrap_or(0).cmp(&a.references.unwrap_or(0)))
            .then_with(|| b.module_edges.cmp(&a.module_edges))
            .then_with(|| js_locale_compare(&a.module, &b.module))
    });
    out
}

fn carrying_modules(modules: &[BoundaryModuleContribution]) -> usize {
    modules.iter().filter(|m| m.import_sites > 0).count()
}

fn namespace_of(counts: NamespaceCounts) -> UsageNamespace {
    let has_type = counts.type_only > 0 || counts.both > 0;
    let has_value = counts.value_only > 0 || counts.both > 0;
    match (has_type, has_value) {
        (true, true) => UsageNamespace::Both,
        (true, false) => UsageNamespace::Type,
        (false, true) => UsageNamespace::Value,
        (false, false) => UsageNamespace::None,
    }
}

#[allow(clippy::too_many_arguments)]
fn assemble_interaction(
    from: String,
    to: String,
    module_edges: usize,
    import_sites: usize,
    symbols: BoundarySymbolsSummary,
    namespace: UsageNamespace,
    counts: NamespaceCounts,
    surface_coverage: Option<f64>,
    source_modules: Vec<BoundaryModuleContribution>,
    destination_modules: Vec<BoundaryModuleContribution>,
) -> BoundaryInteraction {
    let breadth = BoundaryBreadth {
        source_modules: carrying_modules(&source_modules),
        destination_modules: carrying_modules(&destination_modules),
    };
    let concentration = BoundaryConcentration {
        source_module_share: source_modules.first().map_or(0.0, |m| m.share),
        destination_module_share: destination_modules.first().map_or(0.0, |m| m.share),
    };
    BoundaryInteraction {
        from,
        to,
        module_edges,
        import_sites,
        symbols,
        usage: BoundaryUsageSummary {
            namespace,
            type_only_symbols: counts.type_only,
            value_only_symbols: counts.value_only,
            both_symbols: counts.both,
        },
        surface_coverage,
        breadth,
        concentration,
        source_modules,
        destination_modules,
    }
}

fn incoming_interaction(
    package_public_symbols: usize,
    target: &str,
    consumer: &IncomingBoundaryConsumer,
    symbols_by_id: &FxHashMap<&str, &BoundarySurfaceSymbol>,
) -> BoundaryInteraction {
    let mut sources: FxHashMap<String, ModuleTally> = FxHashMap::default();
    let mut destinations: FxHashMap<String, ModuleTally> = FxHashMap::default();
    tally_edges(&consumer.module_edges, &mut sources, &mut destinations);

    let mut counts = NamespaceCounts::default();
    let mut import_sites = 0usize;
    let mut references = 0usize;
    let mut package_public = 0usize;

    for usage in &consumer.symbols {
        let Some(&symbol) = symbols_by_id.get(usage.symbol_id.as_str()) else {
            continue;
        };
        import_sites += usage.import_sites;
        references += usage.references;
        if symbol.package_public {
            package_public += 1;
        }
        match usage.usage_namespace {
            UsageNamespace::Both => counts.both += 1,
            UsageNamespace::Type => counts.type_only += 1,
            UsageNamespace::Value => counts.value_only += 1,
            UsageNamespace::None => {}
        }
        let destination = destinations
            .entry(symbol.declaration_file.clone())
            .or_default();
        destination.import_sites += usage.import_sites;
        destination.references += usage.references;
        destination.symbols.insert(symbol.id.clone());

        for module_usage in &symbol.consumer_module_usage {
            if module_usage.package != consumer.package {
                continue;
            }
            let origin = sources.entry(module_usage.module.clone()).or_default();
            origin.import_sites += module_usage.import_sites;
            origin.references += module_usage.references;
            origin.symbols.insert(symbol.id.clone());
        }
    }

    let distinct = consumer.symbols.len();
    let references_per_symbol = if distinct == 0 {
        None
    } else {
        Some(references as f64 / distinct as f64)
    };
    let surface_coverage = if package_public_symbols == 0 {
        None
    } else {
        Some(package_public as f64 / package_public_symbols as f64)
    };

    let namespace =
        if consumer.usage_namespace == UsageNamespace::None && !consumer.module_edges.is_empty() {
            if consumer
                .module_edges
                .iter()
                .all(|edge| edge.type_only == Some(true))
            {
                UsageNamespace::Type
            } else {
                UsageNamespace::Value
            }
        } else {
            consumer.usage_namespace
        };

    assemble_interaction(
        consumer.package.clone(),
        target.to_owned(),
        consumer.module_edges.len(),
        import_sites,
        BoundarySymbolsSummary {
            distinct,
            package_public: Some(package_public),
            references: Some(references),
            references_per_symbol,
        },
        namespace,
        counts,
        surface_coverage,
        build_contributions(sources, import_sites, true),
        build_contributions(destinations, import_sites, true),
    )
}

fn outgoing_interaction(
    target: &str,
    dependency: &str,
    edges: &[BoundaryModuleEdge],
    sites: &[&OutgoingImportSite],
) -> BoundaryInteraction {
    let mut sources: FxHashMap<String, ModuleTally> = FxHashMap::default();
    let mut destinations: FxHashMap<String, ModuleTally> = FxHashMap::default();
    tally_edges(edges, &mut sources, &mut destinations);

    let mut spaces: FxHashMap<&str, (bool, bool)> = FxHashMap::default();
    for site in sites {
        let origin = sources.entry(site.source_module.clone()).or_default();
        origin.import_sites += 1;
        origin.symbols.insert(site.symbol_key.clone());

        let destination = destinations
            .entry(site.declaration_module.clone())
            .or_default();
        destination.import_sites += 1;
        destination.symbols.insert(site.symbol_key.clone());

        let entry = spaces
            .entry(site.symbol_key.as_str())
            .or_insert((false, false));
        if site.type_only || site.type_declaration {
            entry.0 = true;
        } else {
            entry.1 = true;
        }
    }

    let mut counts = NamespaceCounts::default();
    for &(has_type, has_value) in spaces.values() {
        match (has_type, has_value) {
            (true, true) => counts.both += 1,
            (true, false) => counts.type_only += 1,
            (false, true) => counts.value_only += 1,
            (false, false) => {}
        }
    }

    assemble_interaction(
        target.to_owned(),
        dependency.to_owned(),
        edges.len(),
        sites.len(),
        BoundarySymbolsSummary {
            distinct: spaces.len(),
            package_public: None,
            references: None,
            references_per_symbol: None,
        },
        namespace_of(counts),
        counts,
        None,
        build_contributions(sources, sites.len(), false),
        build_contributions(destinations, sites.len(), false),
    )
}

fn compute_totals(
    interactions: &[BoundaryInteraction],
    distinct_symbols: usize,
    measured: bool,
) -> BoundaryInteractionTotals {
    let import_sites = interactions.iter().map(|i| i.import_sites).sum();
    let module_edges = interactions.iter().map(|i| i.module_edges).sum();
    let references = measured.then(|| {
        interactions
            .iter()
            .map(|i| i.symbols.references.unwrap_or(0))
            .sum()
    });
    BoundaryInteractionTotals {
        packages: interactions.len(),
        module_edges,
        import_sites,
        references,
        symbols: distinct_symbols,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn analyzes_incoming_outgoing_concentration_and_through_paths() {
        let input = BoundaryInteractionInput {
            target: "@foundry/core".into(),
            package_public_symbols: 4,
            symbols: vec![
                BoundarySurfaceSymbol {
                    id: "sym-1".into(),
                    declaration_file: "packages/core/src/types.ts".into(),
                    package_public: true,
                    consumer_module_usage: vec![ConsumerModuleUsage {
                        module: "apps/web/src/a.ts".into(),
                        package: "@app/web".into(),
                        import_sites: 3,
                        references: 10,
                    }],
                },
                BoundarySurfaceSymbol {
                    id: "sym-2".into(),
                    declaration_file: "packages/core/src/fn.ts".into(),
                    package_public: true,
                    consumer_module_usage: vec![ConsumerModuleUsage {
                        module: "apps/web/src/b.ts".into(),
                        package: "@app/web".into(),
                        import_sites: 1,
                        references: 2,
                    }],
                },
            ],
            incoming: vec![IncomingBoundaryConsumer {
                package: "@app/web".into(),
                usage_namespace: UsageNamespace::Both,
                module_edges: vec![BoundaryModuleEdge {
                    from_file: "apps/web/src/a.ts".into(),
                    to_file: "packages/core/src/types.ts".into(),
                    type_only: Some(true),
                }],
                symbols: vec![
                    ConsumerSymbolUsage {
                        symbol_id: "sym-1".into(),
                        import_sites: 3,
                        references: 10,
                        usage_namespace: UsageNamespace::Type,
                    },
                    ConsumerSymbolUsage {
                        symbol_id: "sym-2".into(),
                        import_sites: 1,
                        references: 2,
                        usage_namespace: UsageNamespace::Value,
                    },
                ],
            }],
            outgoing: vec![
                OutgoingBoundaryDependency {
                    package: "@foundry/lib".into(),
                    modules: vec![BoundaryModuleEdge {
                        from_file: "packages/core/src/fn.ts".into(),
                        to_file: "packages/lib/src/index.ts".into(),
                        type_only: None,
                    }],
                },
                OutgoingBoundaryDependency {
                    package: "@app/web".into(),
                    modules: vec![BoundaryModuleEdge {
                        from_file: "packages/core/src/fn.ts".into(),
                        to_file: "apps/web/src/a.ts".into(),
                        type_only: None,
                    }],
                },
            ],
        };

        let outgoing_imports = vec![
            OutgoingImportSite {
                declaration_module: "packages/lib/src/util.ts".into(),
                package: "@foundry/lib".into(),
                source_module: "packages/core/src/fn.ts".into(),
                symbol_key: "packages/lib/src/util.ts#helper".into(),
                symbol_name: "helper".into(),
                type_declaration: false,
                type_only: false,
            },
            OutgoingImportSite {
                declaration_module: "packages/lib/src/util.ts".into(),
                package: "@foundry/lib".into(),
                source_module: "packages/core/src/fn.ts".into(),
                symbol_key: "packages/lib/src/util.ts#helper".into(),
                symbol_name: "helper".into(),
                type_declaration: false,
                type_only: true,
            },
        ];

        let report = analyze_boundary_interactions(&input, &outgoing_imports);
        assert_eq!(report.target, "@foundry/core");
        assert_eq!(report.summary.through_paths, 1);
        assert_eq!(report.summary.incoming.packages, 1);
        assert_eq!(report.summary.incoming.references, Some(12));
        assert_eq!(report.summary.outgoing.packages, 2);
        assert_eq!(report.summary.outgoing.references, None);
        assert_eq!(report.summary.outgoing.symbols, 1);

        let inc = &report.incoming[0];
        assert_eq!(inc.import_sites, 4);
        assert_eq!(inc.surface_coverage, Some(0.5));
        assert_eq!(inc.symbols.references_per_symbol, Some(6.0));
        assert_eq!(inc.breadth.source_modules, 2);
        assert_eq!(inc.breadth.destination_modules, 2);
        assert!((inc.concentration.destination_module_share - 0.75).abs() < 1e-12);

        assert_eq!(report.outgoing[0].to, "@foundry/lib");
        assert_eq!(report.outgoing[0].usage.namespace, UsageNamespace::Both);
        assert_eq!(report.outgoing[0].usage.both_symbols, 1);
        assert_eq!(report.outgoing[0].symbols.references, None);
        assert_eq!(report.outgoing[1].to, "@app/web");
        assert_eq!(report.outgoing[1].usage.namespace, UsageNamespace::None);
    }

    #[test]
    fn infers_edge_only_incoming_namespace_from_module_edges() {
        let input = BoundaryInteractionInput {
            target: "@l/store".into(),
            package_public_symbols: 2,
            symbols: vec![],
            incoming: vec![
                IncomingBoundaryConsumer {
                    package: "@l/type-only-app".into(),
                    usage_namespace: UsageNamespace::None,
                    module_edges: vec![BoundaryModuleEdge {
                        from_file: "packages/app/src/a.ts".into(),
                        to_file: "packages/store/src/index.ts".into(),
                        type_only: Some(true),
                    }],
                    symbols: vec![],
                },
                IncomingBoundaryConsumer {
                    package: "@l/value-app".into(),
                    usage_namespace: UsageNamespace::None,
                    module_edges: vec![
                        BoundaryModuleEdge {
                            from_file: "packages/app/src/a.ts".into(),
                            to_file: "packages/store/src/index.ts".into(),
                            type_only: Some(true),
                        },
                        BoundaryModuleEdge {
                            from_file: "packages/app/src/b.ts".into(),
                            to_file: "packages/store/src/index.ts".into(),
                            type_only: Some(false),
                        },
                    ],
                    symbols: vec![],
                },
            ],
            outgoing: vec![],
        };

        let report = analyze_boundary_interactions(&input, &[]);
        assert_eq!(report.incoming.len(), 2);
        assert_eq!(report.incoming[0].from, "@l/type-only-app");
        assert_eq!(report.incoming[0].usage.namespace, UsageNamespace::Type);
        assert_eq!(report.incoming[1].from, "@l/value-app");
        assert_eq!(report.incoming[1].usage.namespace, UsageNamespace::Value);
    }
}
