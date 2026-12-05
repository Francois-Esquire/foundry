use std::collections::BTreeMap;

use rustc_hash::{FxHashMap, FxHashSet};

use crate::internals::locality::{LayerSpan, SymbolDistributionShape, SymbolLocalityFinding};
use crate::internals::topology::{
    ConceptRelationshipKind, InternalModuleRole, ROOT_DIRECTORY, strip_package_prefix,
};
use crate::ordering::{js_locale_compare, share, sorted_unique_locale};

use super::ResponsibilityContext;
use super::grouping::{DraftRegion, GroupingResult};
use super::types::{
    DominantBehaviorModule, DominantDirectoryInfo, ResponsibilityBehaviorInfo,
    ResponsibilityConceptEntry, ResponsibilityConceptsInfo, ResponsibilityConstructionInfo,
    ResponsibilityEvidenceKind, ResponsibilityJoin, ResponsibilityJoinReason,
    ResponsibilityLabelBasis, ResponsibilityPathAgreement, ResponsibilityPathInfo,
    ResponsibilityRegion, ResponsibilitySymbolsInfo, ResponsibilityTopologyInfo,
    ResponsibilityUnit,
};

struct Participation {
    module: String,
    kinds: Vec<ConceptRelationshipKind>,
}

pub(super) struct RegionIndexes<'a> {
    pub(super) seeds_by_module: FxHashMap<String, Vec<String>>,
    participants_by_concept: FxHashMap<String, Vec<Participation>>,
    pub(super) participation_by_module: FxHashMap<String, FxHashSet<String>>,
    pub(super) statements_by_module: FxHashMap<String, usize>,
    concept_owned_by_module: FxHashMap<String, usize>,
    owners_by_module: FxHashMap<String, FxHashSet<String>>,
    pub(super) declared_findings_by_module: FxHashMap<&'a str, Vec<&'a SymbolLocalityFinding>>,
    pub(super) consumed_findings_by_module: FxHashMap<&'a str, Vec<&'a SymbolLocalityFinding>>,
    primary_by_path_region: FxHashMap<&'a str, usize>,
}

impl<'a> RegionIndexes<'a> {
    pub(super) fn build(ctx: &ResponsibilityContext<'a>) -> Self {
        let mut seeds_by_module: FxHashMap<String, Vec<String>> = FxHashMap::default();
        for seed in &ctx.report.concept_seeds {
            let module = strip_package_prefix(&seed.file, &ctx.prefix).to_owned();
            seeds_by_module
                .entry(module)
                .or_default()
                .push(seed.id.clone());
        }

        let mut participants_by_concept: FxHashMap<String, Vec<Participation>> =
            FxHashMap::default();
        let mut participation_by_module: FxHashMap<String, FxHashSet<String>> =
            FxHashMap::default();
        for entry in &ctx.report.concept_participation {
            let module = strip_package_prefix(&entry.module, &ctx.prefix).to_owned();
            if !ctx.primary_set.contains(module.as_str())
                || ctx.seed_module(&entry.concept_id).as_deref() == Some(module.as_str())
            {
                continue;
            }
            let kinds: Vec<ConceptRelationshipKind> = entry.relationships.keys().copied().collect();
            participants_by_concept
                .entry(entry.concept_id.clone())
                .or_default()
                .push(Participation {
                    module: module.clone(),
                    kinds,
                });
            participation_by_module
                .entry(module)
                .or_default()
                .insert(entry.concept_id.clone());
        }

        let mut statements_by_module: FxHashMap<String, usize> = FxHashMap::default();
        let mut concept_owned_by_module: FxHashMap<String, usize> = FxHashMap::default();
        let mut owners_by_module: FxHashMap<String, FxHashSet<String>> = FxHashMap::default();
        for func in &ctx.report.local_complexity.functions {
            let module = strip_package_prefix(&func.file, &ctx.prefix).to_owned();
            *statements_by_module.entry(module.clone()).or_insert(0) += func.metrics.statements;
            if let Some(owner) = func.owner_symbol_id.as_deref()
                && ctx.seed_by_id.contains_key(owner)
            {
                *concept_owned_by_module.entry(module.clone()).or_insert(0) +=
                    func.metrics.statements;
                owners_by_module
                    .entry(module)
                    .or_default()
                    .insert(owner.to_owned());
            }
        }

        let mut declared_findings_by_module: FxHashMap<&'a str, Vec<&'a SymbolLocalityFinding>> =
            FxHashMap::default();
        let mut consumed_findings_by_module: FxHashMap<&'a str, Vec<&'a SymbolLocalityFinding>> =
            FxHashMap::default();
        for finding in &ctx.locality.symbols {
            declared_findings_by_module
                .entry(finding.declaration.module.as_str())
                .or_default()
                .push(finding);
            for consumer in &finding.consumer_modules {
                consumed_findings_by_module
                    .entry(consumer.as_str())
                    .or_default()
                    .push(finding);
            }
        }

        let mut primary_by_path_region: FxHashMap<&'a str, usize> = FxHashMap::default();
        for &m in &ctx.primary_modules {
            *primary_by_path_region
                .entry(ctx.path_region_of_mod(m))
                .or_insert(0) += 1;
        }

        Self {
            seeds_by_module,
            participants_by_concept,
            participation_by_module,
            statements_by_module,
            concept_owned_by_module,
            owners_by_module,
            declared_findings_by_module,
            consumed_findings_by_module,
            primary_by_path_region,
        }
    }

    fn build_concept_entry(
        &self,
        ctx: &ResponsibilityContext<'_>,
        concept_id: &str,
        inside: &FxHashSet<&str>,
    ) -> Option<ResponsibilityConceptEntry> {
        let seed = ctx.seed_by_id.get(concept_id)?;
        let participants: Vec<&Participation> = self
            .participants_by_concept
            .get(concept_id)
            .map_or(&[][..], Vec::as_slice)
            .iter()
            .filter(|p| inside.contains(p.module.as_str()))
            .collect();
        let mut rels: Vec<ConceptRelationshipKind> = participants
            .iter()
            .flat_map(|p| p.kinds.iter().copied())
            .collect();
        rels.sort_by(|a, b| js_locale_compare(a.as_str(), b.as_str()));
        rels.dedup();
        Some(ResponsibilityConceptEntry {
            concept_id: concept_id.to_owned(),
            modules: participants.len(),
            name: seed.name.clone(),
            relationships: rels,
        })
    }
}

pub(super) fn build_regions(
    ctx: &ResponsibilityContext<'_>,
    grouping: &GroupingResult,
    indexes: &RegionIndexes<'_>,
    top_modules_limit: usize,
) -> Vec<ResponsibilityRegion> {
    let unit_by_id: FxHashMap<&str, &ResponsibilityUnit> =
        grouping.units.iter().map(|u| (u.id.as_str(), u)).collect();
    let mut joins_by_group: FxHashMap<String, Vec<&ResponsibilityJoin>> = FxHashMap::default();
    for join in &grouping.joins {
        joins_by_group
            .entry(grouping.groups.find(&join.left))
            .or_default()
            .push(join);
    }

    grouping
        .drafts
        .iter()
        .map(|draft| {
            let group_joins = joins_by_group
                .get(&draft.group)
                .map_or(&[][..], Vec::as_slice);
            build_single_region(
                ctx,
                grouping,
                indexes,
                &unit_by_id,
                group_joins,
                draft,
                top_modules_limit,
            )
        })
        .collect()
}

fn build_single_region(
    ctx: &ResponsibilityContext<'_>,
    grouping: &GroupingResult,
    indexes: &RegionIndexes<'_>,
    unit_by_id: &FxHashMap<&str, &ResponsibilityUnit>,
    group_joins: &[&ResponsibilityJoin],
    draft: &DraftRegion,
    top_modules_limit: usize,
) -> ResponsibilityRegion {
    let id = grouping
        .id_by_group
        .get(&draft.group)
        .cloned()
        .unwrap_or_else(|| draft.group.clone());
    let inside: FxHashSet<&str> = draft.modules.iter().map(String::as_str).collect();
    let directories = sorted_unique_locale(draft.modules.iter().map(|m| ctx.directory_of(m)));
    let path_regions =
        sorted_unique_locale(draft.modules.iter().map(|m| ctx.path_region_of_mod(m)));

    let mut dir_counts: FxHashMap<&str, usize> = FxHashMap::default();
    for m in &draft.modules {
        *dir_counts.entry(ctx.directory_of(m)).or_insert(0) += 1;
    }
    let mut dir_entries: Vec<(&str, usize)> = dir_counts.into_iter().collect();
    dir_entries.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| js_locale_compare(a.0, b.0)));
    let (dom_dir, dom_count) = dir_entries.first().copied().unwrap_or((ROOT_DIRECTORY, 0));
    let dominant_directory = DominantDirectoryInfo {
        id: dom_dir.to_owned(),
        modules: dom_count,
        share: share(dom_count, draft.modules.len()),
    };

    let agreement = if path_regions.len() > 1 {
        ResponsibilityPathAgreement::SpansPathRegions
    } else if draft.modules.len()
        == indexes
            .primary_by_path_region
            .get(path_regions.first().map_or("", String::as_str))
            .copied()
            .unwrap_or(0)
    {
        ResponsibilityPathAgreement::MatchesPathRegion
    } else {
        ResponsibilityPathAgreement::WithinPathRegion
    };

    let mut internal_edges = 0usize;
    let mut inbound_edges = 0usize;
    let mut outbound_edges = 0usize;
    for edge in &ctx.primary_edges {
        let from_in = inside.contains(edge.source.as_str());
        let to_in = inside.contains(edge.target.as_str());
        if from_in && to_in {
            internal_edges += 1;
        } else if to_in {
            inbound_edges += 1;
        } else if from_in {
            outbound_edges += 1;
        }
    }

    let layers: Vec<usize> = draft
        .modules
        .iter()
        .map(|m| {
            ctx.module_by_id
                .get(m.as_str())
                .and_then(|n| n.layer)
                .unwrap_or(0)
        })
        .collect();
    let layer_span = if layers.is_empty() {
        LayerSpan::default()
    } else {
        LayerSpan {
            min: layers.iter().copied().min().unwrap_or(0),
            max: layers.iter().copied().max().unwrap_or(0),
        }
    };
    let mut roles_map: BTreeMap<InternalModuleRole, usize> = BTreeMap::new();
    for m in &draft.modules {
        if let Some(m_roles) = ctx.roles_of.get(m.as_str()) {
            for &r in *m_roles {
                *roles_map.entry(r).or_insert(0) += 1;
            }
        }
    }

    let mut declared: Vec<ResponsibilityConceptEntry> = draft
        .modules
        .iter()
        .flat_map(|m| {
            indexes
                .seeds_by_module
                .get(m)
                .map_or(&[][..], Vec::as_slice)
                .iter()
        })
        .filter_map(|cid| indexes.build_concept_entry(ctx, cid, &inside))
        .filter(|entry| entry.modules > 0)
        .collect();
    declared.sort_by(|a, b| {
        b.modules
            .cmp(&a.modules)
            .then_with(|| js_locale_compare(&a.concept_id, &b.concept_id))
    });

    let mut referenced_ids: FxHashSet<&str> = FxHashSet::default();
    for m in &draft.modules {
        if let Some(cids) = indexes.participation_by_module.get(m) {
            for cid in cids {
                if ctx
                    .seed_module(cid)
                    .as_deref()
                    .is_some_and(|sm| inside.contains(sm))
                {
                    continue;
                }
                if ctx.localized_finding(Some(cid.as_str())).is_none() {
                    continue;
                }
                referenced_ids.insert(cid.as_str());
            }
        }
    }
    let mut referenced: Vec<ResponsibilityConceptEntry> = referenced_ids
        .into_iter()
        .filter_map(|cid| indexes.build_concept_entry(ctx, cid, &inside))
        .collect();
    referenced.sort_by(|a, b| {
        b.modules
            .cmp(&a.modules)
            .then_with(|| js_locale_compare(&a.concept_id, &b.concept_id))
    });

    let statements: Vec<(&str, usize)> = draft
        .modules
        .iter()
        .map(|m| {
            (
                m.as_str(),
                indexes.statements_by_module.get(m).copied().unwrap_or(0),
            )
        })
        .collect();
    let mass: usize = statements.iter().map(|&(_, s)| s).sum();
    let bearing_modules = statements.iter().filter(|&&(_, s)| s > 0).count();
    let mut dominant_mods: Vec<(&str, usize)> =
        statements.iter().copied().filter(|&(_, s)| s > 0).collect();
    dominant_mods.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| js_locale_compare(a.0, b.0)));
    let dominant_modules = dominant_mods
        .into_iter()
        .take(top_modules_limit)
        .map(|(m, stmts)| DominantBehaviorModule {
            module: m.to_owned(),
            statements: stmts,
            share: share(stmts, mass),
        })
        .collect();
    let concept_owned_mass: usize = draft
        .modules
        .iter()
        .map(|m| indexes.concept_owned_by_module.get(m).copied().unwrap_or(0))
        .sum();
    let concept_owners = sorted_unique_locale(
        draft
            .modules
            .iter()
            .filter_map(|m| indexes.owners_by_module.get(m))
            .flat_map(|s| s.iter().cloned()),
    );

    let declared_findings: Vec<&SymbolLocalityFinding> = draft
        .modules
        .iter()
        .filter_map(|m| indexes.declared_findings_by_module.get(m.as_str()))
        .flat_map(|list| list.iter().copied())
        .collect();
    let local_count = declared_findings
        .iter()
        .filter(|f| {
            f.consumer_modules
                .iter()
                .all(|c| inside.contains(c.as_str()))
        })
        .count();
    let mut consumed_outside: FxHashSet<&str> = FxHashSet::default();
    let mut distributed_consumed: FxHashSet<&str> = FxHashSet::default();
    for m in &draft.modules {
        if let Some(list) = indexes.consumed_findings_by_module.get(m.as_str()) {
            for finding in list {
                if inside.contains(finding.declaration.module.as_str()) {
                    continue;
                }
                consumed_outside.insert(finding.symbol_id.as_str());
                if finding.distribution == SymbolDistributionShape::PackageDistributed {
                    distributed_consumed.insert(finding.symbol_id.as_str());
                }
            }
        }
    }

    let mut joins_here: Vec<ResponsibilityJoin> = group_joins.iter().copied().cloned().collect();
    joins_here.sort_by(|a, b| {
        js_locale_compare(&a.left, &b.left).then_with(|| js_locale_compare(&a.right, &b.right))
    });
    let mut joins_by_reason: BTreeMap<ResponsibilityJoinReason, usize> =
        ResponsibilityJoinReason::ALL
            .iter()
            .copied()
            .map(|r| (r, 0))
            .collect();
    for join in &joins_here {
        for &reason in &join.reasons {
            *joins_by_reason.entry(reason).or_insert(0) += 1;
        }
    }

    let cycles = sorted_unique_locale(draft.units.iter().filter_map(|u| {
        unit_by_id
            .get(u.as_str())
            .and_then(|unit| unit.cycle.clone())
    }));

    let mut evidence = Vec::new();
    if (directories.len() == 1
        && !ctx.above_regions(directories.first().map_or(ROOT_DIRECTORY, String::as_str)))
        || joins_by_reason
            .get(&ResponsibilityJoinReason::DirectoryDependency)
            .copied()
            .unwrap_or(0)
            > 0
        || joins_by_reason
            .get(&ResponsibilityJoinReason::DirectoryFallback)
            .copied()
            .unwrap_or(0)
            > 0
    {
        evidence.push(ResponsibilityEvidenceKind::Path);
    }
    if internal_edges > 0 {
        evidence.push(ResponsibilityEvidenceKind::Dependency);
    }
    if !cycles.is_empty() {
        evidence.push(ResponsibilityEvidenceKind::Cycle);
    }
    if !declared.is_empty()
        || joins_by_reason
            .get(&ResponsibilityJoinReason::ConceptFlow)
            .copied()
            .unwrap_or(0)
            > 0
    {
        evidence.push(ResponsibilityEvidenceKind::Concept);
    }
    if mass > 0 {
        evidence.push(ResponsibilityEvidenceKind::Behavior);
    }
    if local_count > 0 {
        evidence.push(ResponsibilityEvidenceKind::SymbolFlow);
    }
    if inbound_edges > 0 || outbound_edges > 0 {
        evidence.push(ResponsibilityEvidenceKind::Seam);
    }

    let (label, label_basis) = if directories.len() == 1
        && !ctx.above_regions(directories.first().map_or(ROOT_DIRECTORY, String::as_str))
    {
        (
            directories
                .first()
                .cloned()
                .unwrap_or_else(|| ROOT_DIRECTORY.to_owned()),
            ResponsibilityLabelBasis::Directory,
        )
    } else if let Some(top_concept) = declared.first() {
        (top_concept.name.clone(), ResponsibilityLabelBasis::Concept)
    } else {
        let mut by_fan_in = draft.modules.clone();
        by_fan_in.sort_by(|a, b| {
            let fb = ctx.module_by_id.get(b.as_str()).map_or(0, |n| n.fan_in);
            let fa = ctx.module_by_id.get(a.as_str()).map_or(0, |n| n.fan_in);
            fb.cmp(&fa).then_with(|| js_locale_compare(a, b))
        });
        (
            by_fan_in.into_iter().next().unwrap_or_else(|| id.clone()),
            ResponsibilityLabelBasis::Module,
        )
    };

    let behavior_disagrees_with_usage = declared_findings
        .iter()
        .filter(|f| f.behavior.agrees_with_usage == Some(false))
        .count();
    let dependency_sinks = roles_map
        .get(&InternalModuleRole::DependencySink)
        .copied()
        .unwrap_or(0);
    let dependency_sources = roles_map
        .get(&InternalModuleRole::DependencySource)
        .copied()
        .unwrap_or(0);

    ResponsibilityRegion {
        attached: draft.attached.clone(),
        behavior: ResponsibilityBehaviorInfo {
            mass,
            bearing_modules,
            dominant_modules,
            concept_owned_mass,
            concept_owners,
        },
        concepts: ResponsibilityConceptsInfo {
            declared,
            referenced,
        },
        construction: ResponsibilityConstructionInfo {
            joins: joins_here,
            joins_by_reason,
        },
        evidence,
        id,
        label,
        label_basis,
        modules: draft.modules.clone(),
        path: ResponsibilityPathInfo {
            directories,
            path_regions,
            dominant_directory,
            agreement,
        },
        symbols: ResponsibilitySymbolsInfo {
            declared: declared_findings.len(),
            local: local_count,
            crossing: declared_findings.len().saturating_sub(local_count),
            consumed_from_outside: consumed_outside.len(),
            distributed_consumed: distributed_consumed.len(),
            behavior_disagrees_with_usage,
        },
        topology: ResponsibilityTopologyInfo {
            internal_edges,
            inbound_edges,
            outbound_edges,
            cycles,
            layer_span,
            dependency_sources,
            dependency_sinks,
            roles: roles_map,
        },
        units: draft.units.clone(),
    }
}
