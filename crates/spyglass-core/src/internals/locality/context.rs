use std::borrow::Cow;
use std::collections::VecDeque;

use rustc_hash::{FxHashMap, FxHashSet};

use crate::config::policy::InternalLocalityPolicy;
use crate::internals::topology::{
    InternalConsumedSymbol, InternalDirectoryNode, InternalModuleNode, InternalModuleRole,
    InternalPackageTopology, InternalSymbolConsumer, PackageLocalSymbol, ROOT_DIRECTORY,
    SymbolKind, is_directory_above_regions,
};
use crate::ordering::{js_locale_compare, share, sorted_unique_locale};

use super::scopes::{compute_lineage, scope_ref};
use super::types::{
    ArchitecturalScopeKind, CommonDirectoryInfo, DeclarationPlacement, DeclarationShape,
    DirectoryRelationship, DominantBehaviorRegion, LayerSpan, LocalityShare, RegionShare,
    SymbolBehaviorInfo, SymbolConsumersInfo, SymbolCycleInfo, SymbolDeclarationInfo,
    SymbolDistributionShape, SymbolLocalityEvidence, SymbolLocalityFinding,
    SymbolLocalityLimitation, SymbolSeamsInfo, SymbolStructureInfo, SymbolUsage,
};

#[derive(Debug, Clone, Copy, Default)]
struct Tally {
    binding_occurrences: usize,
    import_sites: usize,
    modules: usize,
}

fn tally_consumers<'a>(
    consumers: &'a [InternalSymbolConsumer],
    key_of: impl Fn(&'a str) -> &'a str,
) -> FxHashMap<&'a str, Tally> {
    let mut tallies: FxHashMap<&'a str, Tally> = FxHashMap::default();
    for consumer in consumers {
        let key = key_of(&consumer.module);
        let entry = tallies.entry(key).or_default();
        entry.modules += 1;
        entry.import_sites += consumer.import_sites + consumer.namespace_sites;
        entry.binding_occurrences += consumer.binding_occurrences;
    }
    tallies
}

fn shares_by(
    tallies: FxHashMap<&str, Tally>,
    totals: Tally,
    primary_key: impl Fn(&Tally) -> usize,
) -> Vec<LocalityShare> {
    let mut entries: Vec<(&str, Tally)> = tallies.into_iter().collect();
    entries.sort_by(|a, b| {
        primary_key(&b.1)
            .cmp(&primary_key(&a.1))
            .then_with(|| b.1.import_sites.cmp(&a.1.import_sites))
            .then_with(|| js_locale_compare(a.0, b.0))
    });
    entries
        .into_iter()
        .map(|(id, entry)| LocalityShare {
            binding_occurrences: entry.binding_occurrences,
            binding_share: share(entry.binding_occurrences, totals.binding_occurrences),
            id: id.to_owned(),
            import_site_share: share(entry.import_sites, totals.import_sites),
            import_sites: entry.import_sites,
            modules: entry.modules,
            share: share(entry.modules, totals.modules),
        })
        .collect()
}

pub(super) struct LocalityContext<'a> {
    pub(super) topology: &'a InternalPackageTopology,
    pub(super) policy: &'a InternalLocalityPolicy,
    pub(super) module_by_id: FxHashMap<&'a str, &'a InternalModuleNode>,
    pub(super) directory_by_id: FxHashMap<&'a str, &'a InternalDirectoryNode>,
    pub(super) symbol_by_id: FxHashMap<&'a str, &'a PackageLocalSymbol>,
    pub(super) roles_of: FxHashMap<&'a str, &'a [InternalModuleRole]>,
    pub(super) neighbors: FxHashMap<&'a str, FxHashSet<&'a str>>,
    pub(super) statements_by_module: FxHashMap<String, usize>,
    pub(super) functions_by_symbol: FxHashMap<&'a str, usize>,
    pub(super) bare_namespace_targets: FxHashSet<String>,
    pub(super) seed_kinds: FxHashSet<&'a str>,
    pub(super) lineages: FxHashMap<&'a str, Vec<&'a str>>,
}

impl<'a> LocalityContext<'a> {
    fn lineage_of(&self, directory: &'a str) -> Cow<'_, [&'a str]> {
        if let Some(cached) = self.lineages.get(directory) {
            return Cow::Borrowed(cached.as_slice());
        }
        Cow::Owned(compute_lineage(
            directory,
            &self.directory_by_id,
            &self.lineages,
        ))
    }

    fn above_regions(&self, directory: &str) -> bool {
        is_directory_above_regions(
            self.directory_by_id.get(directory).copied(),
            directory,
            &self.topology.policy.technical_roots,
            true,
        )
    }

    fn common_ancestor(&self, directories: &[&'a str]) -> &'a str {
        let first = self.lineage_of(directories.first().copied().unwrap_or(ROOT_DIRECTORY));
        let mut common_len = first.len();
        for &dir in directories.iter().skip(1) {
            let chain = self.lineage_of(dir);
            common_len = first[..common_len]
                .iter()
                .zip(chain.iter())
                .take_while(|(a, b)| a == b)
                .count();
            if common_len == 0 {
                break;
            }
        }
        if common_len == 0 {
            ROOT_DIRECTORY
        } else {
            first[common_len - 1]
        }
    }

    fn consumer_components(&self, consumers: &[&str]) -> usize {
        let inside: FxHashSet<&str> = consumers.iter().copied().collect();
        let mut seen: FxHashSet<&str> = FxHashSet::default();
        let mut count = 0usize;
        for &start in consumers {
            if !seen.insert(start) {
                continue;
            }
            count += 1;
            let mut queue = VecDeque::new();
            queue.push_back(start);
            while let Some(current) = queue.pop_front() {
                if let Some(adj) = self.neighbors.get(current) {
                    for &next in adj {
                        if inside.contains(next) && seen.insert(next) {
                            queue.push_back(next);
                        }
                    }
                }
            }
        }
        count
    }

    pub(super) fn evaluate_consumed(
        &self,
        consumed: &'a InternalConsumedSymbol,
    ) -> Option<SymbolLocalityFinding> {
        let declared = self.symbol_by_id.get(consumed.symbol_id.as_str())?;
        let declaration = self
            .module_by_id
            .get(consumed.declaration_module.as_str())?;
        let consumers = &consumed.consumers;
        let consumer_ids: Vec<&str> = consumers.iter().map(|c| c.module.as_str()).collect();
        let directory_of = |module: &str| -> &'a str {
            self.module_by_id
                .get(module)
                .copied()
                .map_or(ROOT_DIRECTORY, |m| m.directory.as_str())
        };
        let region_of = |module: &str| -> &'a str {
            self.module_by_id
                .get(module)
                .copied()
                .map_or(ROOT_DIRECTORY, |m| m.region.as_str())
        };

        let totals = Tally {
            binding_occurrences: consumed.binding_occurrences,
            import_sites: consumed.import_sites + consumed.namespace_sites,
            modules: consumers.len(),
        };

        let dominant_module = shares_by(tally_consumers(consumers, |m| m), totals, |t| {
            t.binding_occurrences
        })
        .into_iter()
        .next()?;
        let dominant_directory = shares_by(tally_consumers(consumers, directory_of), totals, |t| {
            t.modules
        })
        .into_iter()
        .next()?;
        let regions: Vec<RegionShare> =
            shares_by(tally_consumers(consumers, region_of), totals, |t| t.modules)
                .into_iter()
                .map(|entry| RegionShare {
                    significant: entry.share >= self.policy.significant_share_threshold,
                    binding_occurrences: entry.binding_occurrences,
                    binding_share: entry.binding_share,
                    id: entry.id,
                    import_site_share: entry.import_site_share,
                    import_sites: entry.import_sites,
                    modules: entry.modules,
                    share: entry.share,
                })
                .collect();
        let top_region = regions.first()?.clone();

        let dominant_region = if top_region.share >= self.policy.dominant_share_threshold {
            Some(top_region.clone())
        } else {
            None
        };
        let significant_regions = regions.iter().filter(|r| r.significant).count();
        let second_share = regions.get(1).map_or(0.0, |r| r.share);
        let split = dominant_region.is_none()
            && significant_regions == 2
            && (top_region.share + second_share) >= self.policy.dominant_share_threshold;

        let consumer_dirs: Vec<&str> = consumer_ids.iter().map(|&id| directory_of(id)).collect();
        let common_directory = self.common_ancestor(&consumer_dirs);

        let common_scope = if consumers.len() == 1 {
            scope_ref(
                ArchitecturalScopeKind::Module,
                consumer_ids.first().copied().unwrap_or(""),
            )
        } else if regions.len() > 1 {
            scope_ref(ArchitecturalScopeKind::Package, &self.topology.package.id)
        } else if self.above_regions(common_directory) {
            scope_ref(ArchitecturalScopeKind::Region, &top_region.id)
        } else {
            scope_ref(ArchitecturalScopeKind::Directory, common_directory)
        };

        let declaration_dir = declaration.directory.as_str();
        let directory_relationship = if declaration_dir == common_directory
            || (self.above_regions(declaration_dir) && self.above_regions(common_directory))
        {
            DirectoryRelationship::Same
        } else if self.lineage_of(common_directory).contains(&declaration_dir) {
            DirectoryRelationship::Ancestor
        } else if self.lineage_of(declaration_dir).contains(&common_directory) {
            DirectoryRelationship::Descendant
        } else {
            DirectoryRelationship::Disjoint
        };

        let distribution_shape = if consumers.len() == 1 {
            SymbolDistributionShape::ModuleLocalized
        } else if consumed.consumer_directories.len() == 1 {
            SymbolDistributionShape::DirectoryLocalized
        } else if regions.len() == 1 {
            SymbolDistributionShape::RegionLocalized
        } else if dominant_region.is_some() || split {
            SymbolDistributionShape::MultiRegion
        } else {
            SymbolDistributionShape::PackageDistributed
        };

        let placement = if consumers.len() < self.policy.minimum_consumers {
            DeclarationPlacement::Unclear
        } else if distribution_shape == SymbolDistributionShape::PackageDistributed {
            DeclarationPlacement::Distributed
        } else if split {
            DeclarationPlacement::Split
        } else if let Some(dom) = &dominant_region {
            if declaration.region == dom.id {
                match directory_relationship {
                    DirectoryRelationship::Same => DeclarationPlacement::Aligned,
                    DirectoryRelationship::Ancestor => DeclarationPlacement::BroaderThanConsumers,
                    DirectoryRelationship::Descendant => {
                        if significant_regions >= 2 {
                            DeclarationPlacement::NarrowerThanConsumers
                        } else {
                            DeclarationPlacement::Aligned
                        }
                    }
                    DirectoryRelationship::Disjoint => DeclarationPlacement::CrossDirectory,
                }
            } else if directory_relationship == DirectoryRelationship::Ancestor {
                DeclarationPlacement::BroaderThanConsumers
            } else {
                DeclarationPlacement::CrossRegion
            }
        } else {
            DeclarationPlacement::Split
        };

        let cross_region: Vec<&InternalSymbolConsumer> = consumers
            .iter()
            .filter(|c| region_of(&c.module) != declaration.region.as_str())
            .collect();
        let crossed = sorted_unique_locale(
            cross_region
                .iter()
                .map(|c| format!("{}→{}", region_of(&c.module), declaration.region)),
        );

        let layers: Vec<usize> = consumer_ids
            .iter()
            .map(|&id| self.module_by_id.get(id).and_then(|m| m.layer).unwrap_or(0))
            .collect();
        let layer_span = LayerSpan {
            min: layers.iter().copied().min().unwrap_or(0),
            max: layers.iter().copied().max().unwrap_or(0),
        };

        let mut cycle_counts: FxHashMap<&str, usize> = FxHashMap::default();
        let mut bridges = 0usize;
        let mut aggregators = 0usize;
        for &id in &consumer_ids {
            if let Some(cycle) = self.module_by_id.get(id).and_then(|m| m.cycle.as_deref()) {
                *cycle_counts.entry(cycle).or_insert(0) += 1;
            }
            if let Some(roles) = self.roles_of.get(id) {
                if roles.contains(&InternalModuleRole::Bridge) {
                    bridges += 1;
                }
                if roles.contains(&InternalModuleRole::Aggregator) {
                    aggregators += 1;
                }
            }
        }
        let mut cycle_entries: Vec<(&str, usize)> = cycle_counts.into_iter().collect();
        cycle_entries.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| js_locale_compare(a.0, b.0)));
        let cycle = cycle_entries.first().map(|&(id, count)| SymbolCycleInfo {
            id: id.to_owned(),
            consumer_share: share(count, consumers.len()),
            declaration_member: declaration.cycle.as_deref() == Some(id),
        });

        let declaration_functions = self
            .functions_by_symbol
            .get(consumed.symbol_id.as_str())
            .copied()
            .unwrap_or(0);
        let declaration_shape = if declaration_functions > 0 {
            DeclarationShape::Behavior
        } else if matches!(declared.kind, SymbolKind::Interface | SymbolKind::Type) {
            DeclarationShape::Contract
        } else {
            DeclarationShape::Value
        };

        let mut statements_by_region: FxHashMap<&str, usize> = FxHashMap::default();
        let mut consumer_statements = 0usize;
        for &id in &consumer_ids {
            let stmts = self.statements_by_module.get(id).copied().unwrap_or(0);
            consumer_statements += stmts;
            *statements_by_region.entry(region_of(id)).or_insert(0) += stmts;
        }
        let mut behavior_regions: Vec<(&str, usize)> = statements_by_region
            .into_iter()
            .filter(|&(_, stmts)| stmts > 0)
            .collect();
        behavior_regions.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| js_locale_compare(a.0, b.0)));
        let dominant_behavior_region =
            behavior_regions
                .first()
                .map(|&(id, stmts)| DominantBehaviorRegion {
                    id: id.to_owned(),
                    share: share(stmts, consumer_statements),
                });
        let agrees_with_usage = dominant_behavior_region
            .as_ref()
            .map(|r| r.id == top_region.id);

        let type_only = consumers
            .iter()
            .filter(|c| c.type_only_sites == c.import_sites + c.namespace_sites)
            .count();
        let usage = if type_only == consumers.len() {
            SymbolUsage::Type
        } else if consumers.iter().all(|c| c.type_only_sites == 0) {
            SymbolUsage::Value
        } else {
            SymbolUsage::Both
        };

        let mut limitations = Vec::new();
        if consumers.len() == 1 {
            limitations.push(SymbolLocalityLimitation::SingleConsumer);
        }
        if consumers.iter().any(|c| c.namespace_sites > 0) {
            limitations.push(SymbolLocalityLimitation::NamespaceMemberDerived);
        }
        if self
            .bare_namespace_targets
            .contains(consumed.declaration_module.as_str())
            || consumers.iter().any(|c| {
                c.via
                    .as_deref()
                    .is_some_and(|via| self.bare_namespace_targets.contains(via))
            })
        {
            limitations.push(SymbolLocalityLimitation::NamespaceBareUse);
        }

        let evidence = if consumers.len() == 1 {
            SymbolLocalityEvidence::Limited
        } else if !limitations.is_empty() {
            SymbolLocalityEvidence::Partial
        } else {
            SymbolLocalityEvidence::Complete
        };

        let mediated = consumers.iter().filter(|c| c.via.is_some()).count();

        Some(SymbolLocalityFinding {
            behavior: SymbolBehaviorInfo {
                declaration_shape,
                declaration_functions,
                consumer_statements,
                dominant_behavior_region,
                agrees_with_usage,
            },
            common_directory: CommonDirectoryInfo {
                path: common_directory.to_owned(),
                depth: self
                    .directory_by_id
                    .get(common_directory)
                    .map_or(0, |d| d.depth),
            },
            common_scope,
            concept_seed: self.seed_kinds.contains(declared.kind.as_str()),
            consumer_modules: consumer_ids.iter().map(|&id| id.to_owned()).collect(),
            consumers: SymbolConsumersInfo {
                modules: consumers.len(),
                directories: consumed.consumer_directories.len(),
                regions: regions.len(),
                import_sites: consumed.import_sites,
                namespace_sites: consumed.namespace_sites,
                binding_occurrences: consumed.binding_occurrences,
                mediated,
                type_only,
            },
            declaration: SymbolDeclarationInfo {
                module: declaration.id.clone(),
                directory: declaration_dir.to_owned(),
                region: declaration.region.clone(),
                depth: self
                    .directory_by_id
                    .get(declaration_dir)
                    .map_or(0, |d| d.depth),
                scope: scope_ref(ArchitecturalScopeKind::Directory, declaration_dir),
            },
            directory_relationship,
            distribution: distribution_shape,
            dominant_directory,
            dominant_module,
            dominant_region,
            evidence,
            exported: declared.exported,
            kind: declared.kind,
            limitations,
            name: consumed.name.clone(),
            package_public: declared.package_public,
            placement,
            regions,
            seams: SymbolSeamsInfo {
                crossed,
                cross_region_consumers: cross_region.len(),
                cross_region_share: share(cross_region.len(), consumers.len()),
            },
            significant_regions,
            structure: SymbolStructureInfo {
                consumer_components: self.consumer_components(&consumer_ids),
                layer_span,
                cycle,
                bridge_consumer_share: share(bridges, consumers.len()),
                aggregator_consumer_share: share(aggregators, consumers.len()),
            },
            symbol_id: consumed.symbol_id.clone(),
            top_region,
            usage,
        })
    }
}
