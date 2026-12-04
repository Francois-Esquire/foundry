use std::collections::BTreeMap;

use rustc_hash::{FxHashMap, FxHashSet};

use crate::internals::locality::SymbolLocalityFinding;
use crate::ordering::{js_locale_compare, share, sorted_unique_locale};

use super::ResponsibilityContext;
use super::grouping::GroupingResult;
use super::regions::RegionIndexes;
use super::types::{
    InternalResponsibilitySummary, ModuleConceptCounts, ModuleLocalizedSymbolCounts,
    ResponsibilityAffinity, ResponsibilityAffinityKind, ResponsibilityAmbiguityReason,
    ResponsibilityBehaviorMassSummary, ResponsibilityJoinReason, ResponsibilityLabelBasis,
    ResponsibilityModuleEvidence, ResponsibilityModuleStatus, ResponsibilityPathAgreement,
    ResponsibilityPathSeamComparison, ResponsibilityRegion, ResponsibilityRelationship,
    ResponsibilitySymbolContext, ResponsibilitySymbolLocality, ResponsibilityUnitKind,
};

pub(super) struct SummaryInputs<'a> {
    pub(super) grouping: &'a GroupingResult,
    pub(super) regions: &'a [ResponsibilityRegion],
    pub(super) relationships: &'a [ResponsibilityRelationship],
    pub(super) region_cycles: &'a [Vec<String>],
    pub(super) path_seams: &'a [ResponsibilityPathSeamComparison],
    pub(super) symbols: &'a [ResponsibilitySymbolContext],
    pub(super) modules: &'a [ResponsibilityModuleEvidence],
}

pub(super) fn build_symbol_contexts(
    ctx: &ResponsibilityContext<'_>,
    region_of_module: &FxHashMap<String, String>,
) -> Vec<ResponsibilitySymbolContext> {
    let mut sorted_findings: Vec<&SymbolLocalityFinding> = ctx.locality.symbols.iter().collect();
    sorted_findings.sort_by(|a, b| js_locale_compare(&a.symbol_id, &b.symbol_id));
    sorted_findings
        .into_iter()
        .map(|finding| {
            let declaration_region = region_of_module.get(&finding.declaration.module).cloned();
            let consumer_regions = sorted_unique_locale(
                finding
                    .consumer_modules
                    .iter()
                    .filter_map(|c| region_of_module.get(c).cloned()),
            );
            let unresolved_consumers = finding
                .consumer_modules
                .iter()
                .filter(|c| !region_of_module.contains_key(c.as_str()))
                .count();
            let sym_locality = if declaration_region.is_none() || consumer_regions.is_empty() {
                ResponsibilitySymbolLocality::Unplaced
            } else if consumer_regions.len() == 1
                && consumer_regions.first() == declaration_region.as_ref()
                && unresolved_consumers == 0
            {
                ResponsibilitySymbolLocality::ResponsibilityLocal
            } else {
                ResponsibilitySymbolLocality::ResponsibilityCrossing
            };
            ResponsibilitySymbolContext {
                concept_seed: finding.concept_seed,
                consumer_modules: finding.consumers.modules,
                consumer_regions,
                declaration_region,
                kind: finding.kind,
                locality: sym_locality,
                name: finding.name.clone(),
                symbol_id: finding.symbol_id.clone(),
                unresolved_consumers,
            }
        })
        .collect()
}

pub(super) fn build_module_evidence(
    ctx: &ResponsibilityContext<'_>,
    grouping: &GroupingResult,
    indexes: &RegionIndexes<'_>,
    regions: &[ResponsibilityRegion],
) -> Vec<ResponsibilityModuleEvidence> {
    let region_by_id: FxHashMap<&str, &ResponsibilityRegion> =
        regions.iter().map(|r| (r.id.as_str(), r)).collect();

    ctx.primary_modules
        .iter()
        .map(|&module| {
            let region = grouping.region_of_module.get(module).cloned();
            let status = if grouping.unresolved_modules.contains(module) {
                ResponsibilityModuleStatus::Unresolved
            } else {
                grouping
                    .status_of
                    .get(module)
                    .copied()
                    .unwrap_or(ResponsibilityModuleStatus::Assigned)
            };

            let mut affinity_tallies: FxHashMap<String, ResponsibilityAffinity> =
                FxHashMap::default();
            if let Some(by_partner) = grouping.localized_neighbors.get(module) {
                for (partner, entry) in by_partner {
                    if entry.symbols.is_empty() {
                        continue;
                    }
                    let Some(partner_region) = grouping.region_of_module.get(partner) else {
                        continue;
                    };
                    if region.as_deref() == Some(partner_region.as_str()) {
                        continue;
                    }
                    let affinity = affinity_tallies
                        .entry(partner_region.clone())
                        .or_insert_with(|| ResponsibilityAffinity {
                            edges: 0,
                            kinds: Vec::new(),
                            region: partner_region.clone(),
                        });
                    affinity.edges += entry.edges;
                    if !affinity
                        .kinds
                        .contains(&ResponsibilityAffinityKind::Dependency)
                    {
                        affinity.kinds.push(ResponsibilityAffinityKind::Dependency);
                    }
                    if entry.concept
                        && !affinity
                            .kinds
                            .contains(&ResponsibilityAffinityKind::Concept)
                    {
                        affinity.kinds.push(ResponsibilityAffinityKind::Concept);
                    }
                }
            }
            let mut affinities: Vec<ResponsibilityAffinity> = affinity_tallies
                .into_values()
                .map(|mut a| {
                    a.kinds.sort();
                    a
                })
                .collect();
            affinities.sort_by(|a, b| {
                b.edges
                    .cmp(&a.edges)
                    .then_with(|| js_locale_compare(&a.region, &b.region))
            });

            let owner = region.as_deref().and_then(|rid| region_by_id.get(rid));
            let path_agrees_with_region =
                owner.map(|r| ctx.directory_of(module) == r.path.dominant_directory.id.as_str());
            let localized_declared =
                indexes
                    .declared_findings_by_module
                    .get(module)
                    .map_or(0, |list| {
                        list.iter()
                            .filter(|f| ctx.localized_finding(Some(f.symbol_id.as_str())).is_some())
                            .count()
                    });
            let localized_consumed =
                indexes
                    .consumed_findings_by_module
                    .get(module)
                    .map_or(0, |list| {
                        list.iter()
                            .filter(|f| ctx.localized_finding(Some(f.symbol_id.as_str())).is_some())
                            .count()
                    });

            ResponsibilityModuleEvidence {
                affinities,
                behavior_mass: indexes
                    .statements_by_module
                    .get(module)
                    .copied()
                    .unwrap_or(0),
                concepts: ModuleConceptCounts {
                    declared: indexes.seeds_by_module.get(module).map_or(0, Vec::len),
                    participating: indexes
                        .participation_by_module
                        .get(module)
                        .map_or(0, FxHashSet::len),
                },
                connector: ctx.is_connector(module),
                cycle: ctx.module_by_id.get(module).and_then(|m| m.cycle.clone()),
                directory: ctx.directory_of(module).to_owned(),
                localized_symbols: ModuleLocalizedSymbolCounts {
                    declared: localized_declared,
                    consumed: localized_consumed,
                },
                module: module.to_owned(),
                path_agrees_with_region,
                path_region: ctx.path_region_of_mod(module).to_owned(),
                region,
                roles: ctx
                    .roles_of
                    .get(module)
                    .map_or_else(Vec::new, |r| r.to_vec()),
                status,
                unit: grouping
                    .unit_of
                    .get(module)
                    .cloned()
                    .unwrap_or_else(|| format!("module:{module}")),
            }
        })
        .collect()
}

pub(super) fn build_summary(
    ctx: &ResponsibilityContext<'_>,
    inputs: &SummaryInputs<'_>,
) -> InternalResponsibilitySummary {
    let regions = inputs.regions;
    let relationships = inputs.relationships;
    let path_seams = inputs.path_seams;
    let symbols = inputs.symbols;
    let modules = inputs.modules;

    let mut regions_by_path_region: FxHashMap<&str, FxHashSet<&str>> = FxHashMap::default();
    for region in regions {
        for pr in &region.path.path_regions {
            regions_by_path_region
                .entry(pr.as_str())
                .or_default()
                .insert(region.id.as_str());
        }
    }
    let total_mass: usize = regions.iter().map(|r| r.behavior.mass).sum();
    let max_region_mass = regions.iter().map(|r| r.behavior.mass).max().unwrap_or(0);

    let mut by_label_basis: BTreeMap<ResponsibilityLabelBasis, usize> =
        ResponsibilityLabelBasis::ALL
            .iter()
            .copied()
            .map(|k| (k, 0))
            .collect();
    let mut by_path_agreement: BTreeMap<ResponsibilityPathAgreement, usize> =
        ResponsibilityPathAgreement::ALL
            .iter()
            .copied()
            .map(|k| (k, 0))
            .collect();
    for region in regions {
        *by_path_agreement.entry(region.path.agreement).or_insert(0) += 1;
        *by_label_basis.entry(region.label_basis).or_insert(0) += 1;
    }

    let mut joins_by_reason: BTreeMap<ResponsibilityJoinReason, usize> =
        ResponsibilityJoinReason::ALL
            .iter()
            .copied()
            .map(|k| (k, 0))
            .collect();
    for join in &inputs.grouping.joins {
        for &reason in &join.reasons {
            *joins_by_reason.entry(reason).or_insert(0) += 1;
        }
    }

    let mut unresolved_by_reason: BTreeMap<ResponsibilityAmbiguityReason, usize> =
        ResponsibilityAmbiguityReason::ALL
            .iter()
            .copied()
            .map(|k| (k, 0))
            .collect();
    for amb in &inputs.grouping.unresolved {
        *unresolved_by_reason.entry(amb.reason).or_insert(0) += 1;
    }

    let mut symbols_summary: BTreeMap<ResponsibilitySymbolLocality, usize> =
        ResponsibilitySymbolLocality::ALL
            .iter()
            .copied()
            .map(|k| (k, 0))
            .collect();
    for sym in symbols {
        *symbols_summary.entry(sym.locality).or_insert(0) += 1;
    }

    InternalResponsibilitySummary {
        assigned_modules: modules
            .iter()
            .filter(|m| m.status == ResponsibilityModuleStatus::Assigned)
            .count(),
        attached_modules: modules
            .iter()
            .filter(|m| m.status == ResponsibilityModuleStatus::Attached)
            .count(),
        behavior_bearing_regions: regions.iter().filter(|r| r.behavior.mass > 0).count(),
        behavior_light_regions: regions.iter().filter(|r| r.behavior.mass == 0).count(),
        behavior_mass: ResponsibilityBehaviorMassSummary {
            total: total_mass,
            top_region_share: share(max_region_mass, total_mass),
        },
        by_label_basis,
        by_path_agreement,
        connectors: ctx
            .primary_modules
            .iter()
            .filter(|m| ctx.is_connector(m))
            .count(),
        cycle_units: inputs
            .grouping
            .units
            .iter()
            .filter(|u| u.kind == ResponsibilityUnitKind::Cycle)
            .count(),
        joins_by_reason,
        largest_region: regions.first().map_or(0, |r| r.modules.len()),
        multi_module_regions: regions.iter().filter(|r| r.modules.len() > 1).count(),
        path_regions_split: regions_by_path_region
            .values()
            .filter(|set| set.len() > 1)
            .count(),
        path_seams_collapsed: path_seams
            .iter()
            .filter(|s| s.across_responsibilities == 0 && s.within_responsibility > 0)
            .count(),
        primary_modules: ctx.primary_modules.len(),
        region_cycles: inputs.region_cycles.len(),
        regions: regions.len(),
        regions_with_declared_concepts: regions
            .iter()
            .filter(|r| !r.concepts.declared.is_empty())
            .count(),
        regions_without_concepts: regions
            .iter()
            .filter(|r| r.concepts.declared.is_empty())
            .count(),
        regions_with_several_concepts: regions
            .iter()
            .filter(|r| r.concepts.declared.len() > 1)
            .count(),
        relationships: relationships.len(),
        relationships_hidden_in_path_regions: relationships
            .iter()
            .filter(|r| r.path_regions.across == 0)
            .count(),
        responsibilities_spanning_directories: regions
            .iter()
            .filter(|r| r.path.directories.len() > 1)
            .count(),
        responsibilities_spanning_paths: regions
            .iter()
            .filter(|r| r.path.path_regions.len() > 1)
            .count(),
        single_module_regions: regions.iter().filter(|r| r.modules.len() == 1).count(),
        symbols: symbols_summary,
        units: inputs.grouping.units.len(),
        unresolved_by_reason,
        unresolved_modules: inputs.grouping.unresolved.len(),
    }
}
