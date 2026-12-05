use std::collections::BTreeMap;

use rustc_hash::{FxHashMap, FxHashSet};

use crate::internals::locality::SymbolLocalityFinding;
use crate::internals::topology::InternalModuleRole;
use crate::ordering::{js_locale_compare, sorted_unique_locale};

use super::ResponsibilityContext;
use super::types::{
    ResponsibilityAmbiguity, ResponsibilityAmbiguityReason, ResponsibilityCandidate,
    ResponsibilityJoin, ResponsibilityJoinReason, ResponsibilityModuleStatus, ResponsibilityUnit,
    ResponsibilityUnitKind, responsibility_id,
};

pub(super) struct DisjointGroups {
    parent: FxHashMap<String, String>,
}

impl DisjointGroups {
    pub(super) fn new<'a>(ids: impl IntoIterator<Item = &'a str>) -> Self {
        let mut parent = FxHashMap::default();
        for id in ids {
            parent.insert(id.to_owned(), id.to_owned());
        }
        Self { parent }
    }

    pub(super) fn find(&self, id: &str) -> String {
        let mut current = id;
        while let Some(next) = self.parent.get(current) {
            if next == current {
                break;
            }
            current = next.as_str();
        }
        current.to_owned()
    }

    pub(super) fn union(&mut self, a: &str, b: &str) {
        let left = self.find(a);
        let right = self.find(b);
        if left == right {
            return;
        }
        if left < right {
            self.parent.insert(right, left);
        } else {
            self.parent.insert(left, right);
        }
    }
}

#[derive(Default)]
struct PairEvidence {
    concepts: FxHashSet<String>,
    directory_symbols: FxHashSet<String>,
    edges: usize,
    localized: FxHashSet<String>,
}

#[derive(Default)]
pub(super) struct NeighborEntry {
    pub(super) edges: usize,
    pub(super) symbols: FxHashSet<String>,
    pub(super) concept: bool,
}

pub(super) struct DraftRegion {
    pub(super) group: String,
    pub(super) modules: Vec<String>,
    pub(super) attached: Vec<String>,
    pub(super) units: Vec<String>,
}

pub(super) struct GroupingResult {
    pub(super) units: Vec<ResponsibilityUnit>,
    pub(super) unit_of: FxHashMap<String, String>,
    pub(super) groups: DisjointGroups,
    pub(super) joins: Vec<ResponsibilityJoin>,
    pub(super) localized_neighbors: FxHashMap<String, FxHashMap<String, NeighborEntry>>,
    pub(super) unresolved: Vec<ResponsibilityAmbiguity>,
    pub(super) unresolved_modules: FxHashSet<String>,
    pub(super) status_of: FxHashMap<String, ResponsibilityModuleStatus>,
    pub(super) drafts: Vec<DraftRegion>,
    pub(super) id_by_group: FxHashMap<String, String>,
    pub(super) region_of_module: FxHashMap<String, String>,
}

fn pair_key(a: &str, b: &str) -> (String, String) {
    if a < b {
        (a.to_owned(), b.to_owned())
    } else {
        (b.to_owned(), a.to_owned())
    }
}

fn ambiguity_reason_for(roles: &[InternalModuleRole]) -> ResponsibilityAmbiguityReason {
    if roles.contains(&InternalModuleRole::Aggregator) {
        ResponsibilityAmbiguityReason::Aggregator
    } else if roles.contains(&InternalModuleRole::HighFanIn) {
        ResponsibilityAmbiguityReason::DistributedPrimitive
    } else {
        ResponsibilityAmbiguityReason::WideDependent
    }
}

struct NeighborLookup<'a> {
    ctx: &'a ResponsibilityContext<'a>,
    localized_neighbors: &'a FxHashMap<String, FxHashMap<String, NeighborEntry>>,
    unit_of: &'a FxHashMap<String, String>,
    unit_kind_of: &'a FxHashMap<&'a str, ResponsibilityUnitKind>,
}

impl NeighborLookup<'_> {
    fn compute(
        &self,
        module: &str,
        localized_only: bool,
        groups: &DisjointGroups,
        unresolved: &FxHashSet<String>,
    ) -> Vec<ResponsibilityCandidate> {
        let mut tallies: FxHashMap<String, ResponsibilityCandidate> = FxHashMap::default();
        if let Some(by_partner) = self.localized_neighbors.get(module) {
            for (partner, entry) in by_partner {
                if localized_only && entry.symbols.is_empty() {
                    continue;
                }
                let partner_unit_kind = self
                    .unit_of
                    .get(partner)
                    .and_then(|u| self.unit_kind_of.get(u.as_str()))
                    .copied();
                let placeable = !unresolved.contains(partner)
                    && (partner_unit_kind == Some(ResponsibilityUnitKind::Cycle)
                        || !self.ctx.is_connector(partner));
                if !placeable {
                    continue;
                }
                let Some(partner_unit) = self.unit_of.get(partner) else {
                    continue;
                };
                let group = groups.find(partner_unit);
                let cand =
                    tallies
                        .entry(group.clone())
                        .or_insert_with(|| ResponsibilityCandidate {
                            edges: 0,
                            localized_symbols: 0,
                            region: group,
                        });
                cand.edges += entry.edges;
                cand.localized_symbols += entry.symbols.len();
            }
        }
        let mut out: Vec<ResponsibilityCandidate> = tallies.into_values().collect();
        out.sort_by(|a, b| {
            b.edges
                .cmp(&a.edges)
                .then_with(|| b.localized_symbols.cmp(&a.localized_symbols))
                .then_with(|| js_locale_compare(&a.region, &b.region))
        });
        out
    }
}

pub(super) fn run_grouping(ctx: &ResponsibilityContext<'_>) -> GroupingResult {
    let (units, unit_of) = build_units(ctx);
    let pairs = collect_pair_evidence(ctx, &unit_of);
    let (mut groups, mut joins, joined_units) = union_joined_pairs(&units, &pairs);
    let localized_neighbors = build_localized_neighbors(ctx);

    let unit_kind_of: FxHashMap<&str, ResponsibilityUnitKind> =
        units.iter().map(|u| (u.id.as_str(), u.kind)).collect();
    let lookup = NeighborLookup {
        ctx,
        localized_neighbors: &localized_neighbors,
        unit_of: &unit_of,
        unit_kind_of: &unit_kind_of,
    };

    let (mut unresolved, mut unresolved_modules) = detect_bridges_and_directory_fallback(
        ctx,
        &units,
        &joined_units,
        &lookup,
        &mut groups,
        &mut joins,
    );

    let (mut members_by_group, mut status_of) =
        assign_group_members(ctx, &units, &groups, &unresolved_modules);

    let mut state = ConnectorState {
        members_by_group: &mut members_by_group,
        status_of: &mut status_of,
        unresolved: &mut unresolved,
        unresolved_modules: &mut unresolved_modules,
    };
    let mut attached_by_group = attach_connectors(ctx, &units, &lookup, &groups, &mut state);

    let (drafts, id_by_group, region_of_module) = finalize_drafts(
        members_by_group,
        &mut attached_by_group,
        &unit_of,
        &mut unresolved,
    );

    unresolved.sort_by(|a, b| js_locale_compare(&a.module, &b.module));

    GroupingResult {
        units,
        unit_of,
        groups,
        joins,
        localized_neighbors,
        unresolved,
        unresolved_modules,
        status_of,
        drafts,
        id_by_group,
        region_of_module,
    }
}

fn build_units(
    ctx: &ResponsibilityContext<'_>,
) -> (Vec<ResponsibilityUnit>, FxHashMap<String, String>) {
    let mut unit_of: FxHashMap<String, String> = FxHashMap::default();
    let mut units: Vec<ResponsibilityUnit> = Vec::new();
    for cycle in &ctx.topology.cycles {
        let id = format!("cycle:{}", cycle.id);
        let mut mods = cycle.modules.clone();
        mods.sort_by(|a, b| js_locale_compare(a, b));
        for m in &mods {
            unit_of.insert(m.clone(), id.clone());
        }
        units.push(ResponsibilityUnit {
            cycle: Some(cycle.id.clone()),
            id,
            kind: ResponsibilityUnitKind::Cycle,
            modules: mods,
        });
    }
    for &module in &ctx.primary_modules {
        if unit_of.contains_key(module) {
            continue;
        }
        let id = format!("module:{module}");
        unit_of.insert(module.to_owned(), id.clone());
        units.push(ResponsibilityUnit {
            cycle: None,
            id,
            kind: ResponsibilityUnitKind::Module,
            modules: vec![module.to_owned()],
        });
    }
    units.sort_by(|a, b| js_locale_compare(&a.id, &b.id));
    (units, unit_of)
}

fn collect_pair_evidence(
    ctx: &ResponsibilityContext<'_>,
    unit_of: &FxHashMap<String, String>,
) -> BTreeMap<(String, String), PairEvidence> {
    let mut pairs: BTreeMap<(String, String), PairEvidence> = BTreeMap::new();
    for edge in &ctx.primary_edges {
        if ctx.is_connector(&edge.source) {
            continue;
        }
        let Some(source_unit) = unit_of.get(&edge.source) else {
            continue;
        };
        let mut touched: FxHashSet<String> = FxHashSet::default();
        for symbol in &edge.symbols {
            let Some(finding) = ctx.localized_finding(symbol.symbol_id.as_deref()) else {
                continue;
            };
            let partner = if symbol.mediated
                && let Some(dm) = symbol.declaration_module.as_deref()
            {
                dm
            } else {
                edge.target.as_str()
            };
            let Some(partner_unit) = unit_of.get(partner) else {
                continue;
            };
            if partner_unit == source_unit || ctx.is_connector(partner) {
                continue;
            }
            let key = pair_key(source_unit, partner_unit);
            let evidence = pairs.entry(key).or_default();
            if touched.insert(partner_unit.clone()) {
                evidence.edges += 1;
            }
            evidence.localized.insert(finding.symbol_id.clone());
            if finding.concept_seed {
                evidence.concepts.insert(finding.symbol_id.clone());
            }
            let src_dir = ctx.directory_of(&edge.source);
            if src_dir == ctx.directory_of(partner) && !ctx.above_regions(src_dir) {
                evidence.directory_symbols.insert(finding.symbol_id.clone());
            }
        }
    }
    pairs
}

fn union_joined_pairs(
    units: &[ResponsibilityUnit],
    pairs: &BTreeMap<(String, String), PairEvidence>,
) -> (DisjointGroups, Vec<ResponsibilityJoin>, FxHashSet<String>) {
    let mut groups = DisjointGroups::new(units.iter().map(|u| u.id.as_str()));
    let mut joins: Vec<ResponsibilityJoin> = Vec::new();
    let mut joined_units: FxHashSet<String> = FxHashSet::default();
    let mut ordered_pairs: Vec<(String, &(String, String), &PairEvidence)> = pairs
        .iter()
        .map(|(pair, evidence)| (format!("{}\n{}", pair.0, pair.1), pair, evidence))
        .collect();
    ordered_pairs.sort_by(|(k1, _, _), (k2, _, _)| js_locale_compare(k1, k2));
    for (_, (left, right), evidence) in ordered_pairs {
        let mut reasons = Vec::new();
        if !evidence.concepts.is_empty() {
            reasons.push(ResponsibilityJoinReason::ConceptFlow);
        }
        if !evidence.directory_symbols.is_empty() {
            reasons.push(ResponsibilityJoinReason::DirectoryDependency);
        }
        if reasons.is_empty() {
            continue;
        }
        groups.union(left, right);
        joined_units.insert(left.clone());
        joined_units.insert(right.clone());
        let symbols = sorted_unique_locale(
            evidence
                .concepts
                .iter()
                .chain(evidence.directory_symbols.iter())
                .cloned(),
        );
        joins.push(ResponsibilityJoin {
            left: left.clone(),
            reasons,
            right: right.clone(),
            symbols,
        });
    }
    (groups, joins, joined_units)
}

fn build_localized_neighbors(
    ctx: &ResponsibilityContext<'_>,
) -> FxHashMap<String, FxHashMap<String, NeighborEntry>> {
    let mut localized_neighbors: FxHashMap<String, FxHashMap<String, NeighborEntry>> =
        FxHashMap::default();
    for edge in &ctx.primary_edges {
        if !(ctx.primary_set.contains(edge.source.as_str())
            && ctx.primary_set.contains(edge.target.as_str()))
            || edge.source == edge.target
        {
            continue;
        }
        let edge_localized: Vec<&SymbolLocalityFinding> = edge
            .symbols
            .iter()
            .filter_map(|s| ctx.localized_finding(s.symbol_id.as_deref()))
            .collect();
        for (a, b) in [(&edge.source, &edge.target), (&edge.target, &edge.source)] {
            let entry = localized_neighbors
                .entry(a.clone())
                .or_default()
                .entry(b.clone())
                .or_default();
            entry.edges += 1;
            for finding in &edge_localized {
                entry.symbols.insert(finding.symbol_id.clone());
                if finding.concept_seed {
                    entry.concept = true;
                }
            }
        }
    }
    localized_neighbors
}

fn detect_bridges_and_directory_fallback(
    ctx: &ResponsibilityContext<'_>,
    units: &[ResponsibilityUnit],
    joined_units: &FxHashSet<String>,
    lookup: &NeighborLookup<'_>,
    groups: &mut DisjointGroups,
    joins: &mut Vec<ResponsibilityJoin>,
) -> (Vec<ResponsibilityAmbiguity>, FxHashSet<String>) {
    let mut unresolved: Vec<ResponsibilityAmbiguity> = Vec::new();
    let mut unresolved_modules: FxHashSet<String> = FxHashSet::default();
    let mut fallback_by_directory: FxHashMap<String, Vec<String>> = FxHashMap::default();

    for unit in units {
        if unit.kind != ResponsibilityUnitKind::Module || joined_units.contains(&unit.id) {
            continue;
        }
        let Some(module) = unit.modules.first() else {
            continue;
        };
        if ctx.is_connector(module) {
            continue;
        }
        let roles: Vec<InternalModuleRole> = ctx
            .roles_of
            .get(module.as_str())
            .map_or_else(Vec::new, |r| r.to_vec());
        if roles.contains(&InternalModuleRole::Bridge) {
            let candidates: Vec<ResponsibilityCandidate> = lookup
                .compute(module, true, groups, &unresolved_modules)
                .into_iter()
                .filter(|c| c.region != unit.id)
                .collect();
            if candidates.len() >= 2 {
                unresolved.push(ResponsibilityAmbiguity {
                    candidates,
                    module: module.clone(),
                    reason: ResponsibilityAmbiguityReason::Bridge,
                    roles,
                });
                unresolved_modules.insert(module.clone());
                continue;
            }
        }
        let dir = ctx.directory_of(module);
        if !ctx.above_regions(dir) {
            fallback_by_directory
                .entry(dir.to_owned())
                .or_default()
                .push(unit.id.clone());
        }
    }

    let fallback_dirs = sorted_unique_locale(fallback_by_directory.keys().cloned());
    for dir in fallback_dirs {
        let Some(list) = fallback_by_directory.get(&dir) else {
            continue;
        };
        if list.len() < 2 {
            continue;
        }
        let first = &list[0];
        for unit_id in &list[1..] {
            groups.union(first, unit_id);
            joins.push(ResponsibilityJoin {
                left: first.clone(),
                reasons: vec![ResponsibilityJoinReason::DirectoryFallback],
                right: unit_id.clone(),
                symbols: Vec::new(),
            });
        }
    }

    (unresolved, unresolved_modules)
}

fn assign_group_members(
    ctx: &ResponsibilityContext<'_>,
    units: &[ResponsibilityUnit],
    groups: &DisjointGroups,
    unresolved_modules: &FxHashSet<String>,
) -> (
    FxHashMap<String, Vec<String>>,
    FxHashMap<String, ResponsibilityModuleStatus>,
) {
    let mut members_by_group: FxHashMap<String, Vec<String>> = FxHashMap::default();
    let mut status_of: FxHashMap<String, ResponsibilityModuleStatus> = FxHashMap::default();
    for unit in units {
        let connector_unit = unit.kind == ResponsibilityUnitKind::Module
            && unit.modules.first().is_some_and(|m| ctx.is_connector(m));
        if connector_unit || unit.modules.iter().any(|m| unresolved_modules.contains(m)) {
            continue;
        }
        let group = groups.find(&unit.id);
        let list = members_by_group.entry(group).or_default();
        for m in &unit.modules {
            list.push(m.clone());
            status_of.insert(m.clone(), ResponsibilityModuleStatus::Assigned);
        }
    }
    (members_by_group, status_of)
}

struct ConnectorState<'a> {
    members_by_group: &'a mut FxHashMap<String, Vec<String>>,
    status_of: &'a mut FxHashMap<String, ResponsibilityModuleStatus>,
    unresolved: &'a mut Vec<ResponsibilityAmbiguity>,
    unresolved_modules: &'a mut FxHashSet<String>,
}

fn attach_connectors(
    ctx: &ResponsibilityContext<'_>,
    units: &[ResponsibilityUnit],
    lookup: &NeighborLookup<'_>,
    groups: &DisjointGroups,
    state: &mut ConnectorState<'_>,
) -> FxHashMap<String, Vec<String>> {
    let mut attached_by_group: FxHashMap<String, Vec<String>> = FxHashMap::default();
    for unit in units {
        if unit.kind != ResponsibilityUnitKind::Module {
            continue;
        }
        let Some(module) = unit.modules.first() else {
            continue;
        };
        if !ctx.is_connector(module) {
            continue;
        }
        let roles: Vec<InternalModuleRole> = ctx
            .roles_of
            .get(module.as_str())
            .map_or_else(Vec::new, |r| r.to_vec());
        let localized = lookup.compute(module, true, groups, state.unresolved_modules);
        let candidates = if !localized.is_empty() {
            localized
        } else {
            lookup.compute(module, false, groups, state.unresolved_modules)
        };
        if candidates.len() == 1 {
            let group = candidates[0].region.clone();
            attached_by_group
                .entry(group)
                .or_default()
                .push(module.clone());
            state
                .status_of
                .insert(module.clone(), ResponsibilityModuleStatus::Attached);
        } else if candidates.is_empty() {
            state
                .members_by_group
                .insert(unit.id.clone(), vec![module.clone()]);
            state
                .status_of
                .insert(module.clone(), ResponsibilityModuleStatus::Assigned);
        } else {
            state.unresolved.push(ResponsibilityAmbiguity {
                candidates,
                module: module.clone(),
                reason: ambiguity_reason_for(&roles),
                roles,
            });
            state.unresolved_modules.insert(module.clone());
        }
    }
    attached_by_group
}

fn finalize_drafts(
    members_by_group: FxHashMap<String, Vec<String>>,
    attached_by_group: &mut FxHashMap<String, Vec<String>>,
    unit_of: &FxHashMap<String, String>,
    unresolved: &mut [ResponsibilityAmbiguity],
) -> (
    Vec<DraftRegion>,
    FxHashMap<String, String>,
    FxHashMap<String, String>,
) {
    let mut drafts: Vec<DraftRegion> = members_by_group
        .into_iter()
        .map(|(group, members)| {
            let mut attached = attached_by_group.remove(&group).unwrap_or_default();
            attached.sort_by(|a, b| js_locale_compare(a, b));
            let modules = sorted_unique_locale(members.iter().chain(attached.iter()).cloned());
            let draft_units = sorted_unique_locale(members.iter().map(|m| {
                unit_of
                    .get(m)
                    .cloned()
                    .unwrap_or_else(|| format!("module:{m}"))
            }));
            DraftRegion {
                group,
                modules,
                attached,
                units: draft_units,
            }
        })
        .collect();
    drafts.sort_by(|a, b| {
        b.modules.len().cmp(&a.modules.len()).then_with(|| {
            js_locale_compare(
                a.modules.first().map_or("", String::as_str),
                b.modules.first().map_or("", String::as_str),
            )
        })
    });

    let id_by_group: FxHashMap<String, String> = drafts
        .iter()
        .map(|d| (d.group.clone(), responsibility_id(&d.modules)))
        .collect();
    let mut region_of_module: FxHashMap<String, String> = FxHashMap::default();
    for draft in &drafts {
        let id = id_by_group
            .get(&draft.group)
            .cloned()
            .unwrap_or_else(|| draft.group.clone());
        for m in &draft.modules {
            region_of_module.insert(m.clone(), id.clone());
        }
    }
    for ambiguity in unresolved {
        for cand in &mut ambiguity.candidates {
            if let Some(renamed) = id_by_group.get(&cand.region) {
                cand.region = renamed.clone();
            }
        }
    }

    (drafts, id_by_group, region_of_module)
}
