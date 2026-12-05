use rustc_hash::{FxHashMap, FxHashSet};

use crate::internals::primitives::{ArchitecturalRole, ArchitecturalRoleFinding};
use crate::internals::rewiring::facts::{
    BeforeAfter, CandidateModuleRef, ClosureBlockerReason, ConventionEffects, CycleEffects,
    CycleOutcome, DependencyEffects, EdgeBoundaryClass, InternalRewiringEffects, LocalityEffects,
    LocalityRelation, ModuleCompositionEffects, ModuleFanEffect, ProposedRedirect,
    ResponsibilityBoundaryEffects, RewiringFacts, SymbolMovementClosure, scope_group_key,
};
use crate::internals::rewiring::movement::closure_of;
use crate::ordering::{js_locale_compare, sorted_unique_locale};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MoveTarget<'a> {
    Existing(&'a str),
    NewModule,
    Ambiguous,
}

impl<'a> MoveTarget<'a> {
    #[must_use]
    pub fn from_candidates(candidates: &'a [CandidateModuleRef]) -> Self {
        match candidates {
            [] => Self::NewModule,
            [only] => Self::Existing(only.module.as_str()),
            _ => Self::Ambiguous,
        }
    }
}

#[derive(Debug, Clone)]
pub struct MoveSimulation {
    pub closure: SymbolMovementClosure,
    pub edges: Vec<ProposedRedirect>,
    pub effects: InternalRewiringEffects,
}

pub struct MoveSpec<'a> {
    pub group: &'a [&'a ArchitecturalRoleFinding],
    pub module: &'a str,
    pub target_region: Option<&'a str>,
    pub target_module: MoveTarget<'a>,
    pub before: LocalityRelation,
    pub after: LocalityRelation,
    pub conventions: ConventionEffects,
}

#[derive(Default)]
pub(super) struct BoundaryEdgeCounts {
    pub(super) within: BeforeAfter,
    pub(super) cross: BeforeAfter,
    pub(super) unresolved: BeforeAfter,
}

impl BoundaryEdgeCounts {
    pub(super) fn bump_before(&mut self, class: EdgeBoundaryClass) {
        match class {
            EdgeBoundaryClass::Within => self.within.before += 1,
            EdgeBoundaryClass::Cross => self.cross.before += 1,
            EdgeBoundaryClass::Unresolved => self.unresolved.before += 1,
        }
    }

    pub(super) fn bump_after(&mut self, class: EdgeBoundaryClass) {
        match class {
            EdgeBoundaryClass::Within => self.within.after += 1,
            EdgeBoundaryClass::Cross => self.cross.after += 1,
            EdgeBoundaryClass::Unresolved => self.unresolved.after += 1,
        }
    }
}

#[must_use]
pub fn simulate_symbol_move(facts: &RewiringFacts<'_>, spec: MoveSpec<'_>) -> MoveSimulation {
    let ids: FxHashSet<&str> = spec.group.iter().map(|f| f.symbol_id.as_str()).collect();

    let mut touched: FxHashMap<(String, String), FxHashSet<String>> = FxHashMap::default();
    for &finding in spec.group {
        if let Some(consumers) = facts.consumers_of.get(finding.symbol_id.as_str()) {
            for consumer in *consumers {
                let target = consumer.via.as_deref().unwrap_or(spec.module);
                touched
                    .entry((consumer.module.clone(), target.to_owned()))
                    .or_default()
                    .insert(finding.symbol_id.clone());
            }
        }
    }

    let mut touched_entries: Vec<(String, (String, String), FxHashSet<String>)> = touched
        .into_iter()
        .map(|((source, target), covered)| {
            let key = format!("{source}→{target}");
            (key, (source, target), covered)
        })
        .collect();
    touched_entries.sort_by(|a, b| js_locale_compare(&a.0, &b.0));

    let mut counts = BoundaryEdgeCounts::default();
    let mut removed: FxHashSet<(&str, &str)> = FxHashSet::default();
    let mut retargeted = 0usize;
    let mut added = 0usize;
    let mut consumers: FxHashSet<String> = FxHashSet::default();
    let mut edge_list: Vec<ProposedRedirect> = Vec::new();

    for (_, (source, target), covered) in touched_entries {
        let Some(edge) = facts.edge_between(&source, &target) else {
            continue;
        };
        consumers.insert(edge.source.clone());
        let fully = edge
            .symbols
            .iter()
            .all(|s| s.symbol_id.as_deref().is_some_and(|id| ids.contains(id)));
        let class = facts.classify_edge(&edge.source, &edge.target);
        counts.bump_before(class);
        if fully {
            removed.insert((edge.source.as_str(), edge.target.as_str()));
        } else {
            retargeted += 1;
            counts.bump_after(class);
        }
        edge_list.push(ProposedRedirect {
            source: edge.source.clone(),
            symbol_ids: sorted_unique_locale(covered),
            target: edge.target.clone(),
        });
        if spec.target_module != MoveTarget::Existing(edge.source.as_str()) {
            added += 1;
            let source_region = facts.region_of(&edge.source);
            let after_class = match (source_region, spec.target_region) {
                (Some(sr), Some(tr)) if sr == tr => EdgeBoundaryClass::Within,
                (Some(_), Some(_)) => EdgeBoundaryClass::Cross,
                _ => EdgeBoundaryClass::Unresolved,
            };
            counts.bump_after(after_class);
        }
    }

    let id_list: Vec<String> = ids.iter().map(|&id| id.to_owned()).collect();
    let closure = closure_of(facts, &id_list, spec.module);
    let reverse = closure
        .blockers
        .iter()
        .any(|b| b.reason == ClosureBlockerReason::ReverseDependency);
    let back = !closure.optional.is_empty();
    if reverse {
        added += 1;
    }
    if back {
        added += 1;
    }

    let node = facts.module_node.get(spec.module).copied();
    let mut removed_by_target: FxHashMap<&str, FxHashSet<&str>> = FxHashMap::default();
    for &(source, target) in &removed {
        removed_by_target.entry(target).or_default().insert(source);
    }

    let fan_in_before = node.map_or(0, |n| n.fan_in);
    let fan_in_after =
        fan_in_before.saturating_sub(removed_by_target.get(spec.module).map_or(0, FxHashSet::len));

    let mut forwarding_entries: Vec<(&str, usize)> = removed_by_target
        .iter()
        .filter(|&(&target, _)| target != spec.module)
        .map(|(&target, sources)| (target, sources.len()))
        .collect();
    forwarding_entries.sort_by(|a, b| js_locale_compare(a.0, b.0));

    let mut module_effects = Vec::with_capacity(1 + forwarding_entries.len());
    module_effects.push(ModuleFanEffect {
        fan_in: BeforeAfter {
            after: fan_in_after,
            before: fan_in_before,
        },
        fan_out: BeforeAfter {
            after: node.map_or(0, |n| n.fan_out) + usize::from(reverse),
            before: node.map_or(0, |n| n.fan_out),
        },
        module: spec.module.to_owned(),
    });
    for (target, removed_count) in forwarding_entries {
        let via = facts.module_node.get(target).copied();
        let via_fan_in = via.map_or(0, |n| n.fan_in);
        module_effects.push(ModuleFanEffect {
            fan_in: BeforeAfter {
                after: via_fan_in.saturating_sub(removed_count),
                before: via_fan_in,
            },
            fan_out: BeforeAfter::same(via.map_or(0, |n| n.fan_out)),
            module: target.to_owned(),
        });
    }

    let membership: Vec<String> = node.and_then(|n| n.cycle.clone()).into_iter().collect();
    let mut outcome = if membership.is_empty() {
        CycleOutcome::None
    } else {
        CycleOutcome::Unchanged
    };
    let mut detail: Option<String> = None;
    if !membership.is_empty() && !facts.still_cyclic(spec.module, &removed) {
        outcome = CycleOutcome::MembershipRemoved;
        detail = Some(format!(
            "{} leaves {} once {} edges go",
            spec.module,
            membership[0],
            removed.len()
        ));
    }

    let reaches_target = match spec.target_region {
        None => facts.reaches(spec.module, |m| consumers.contains(m)),
        Some(tr) => facts.reaches(spec.module, |m| facts.region_of(m) == Some(tr)),
    };
    if back && reaches_target {
        outcome = CycleOutcome::PotentialNewCycle;
        detail = Some(format!(
            "{} exported dependencies stay in {}, which already reaches the target scope",
            closure.optional.len(),
            spec.module
        ));
    } else if reverse && retargeted > 0 {
        outcome = CycleOutcome::PotentialNewCycle;
        detail = Some(format!(
            "{} would import the group back while consumers of the group still import {}",
            spec.module, spec.module
        ));
    }

    let declaring_region = facts.region_of(spec.module);
    let crossing_before = spec
        .group
        .iter()
        .filter(|f| {
            f.consumers
                .responsibilities
                .iter()
                .any(|r| Some(r.as_str()) != declaring_region)
        })
        .count();
    let crossing_after = match spec.target_region {
        None => crossing_before,
        Some(tr) => spec
            .group
            .iter()
            .filter(|f| f.consumers.responsibilities.iter().any(|r| r != tr))
            .count(),
    };

    let finding = facts.module_finding.get(spec.module).copied();
    let exported: Vec<&ArchitecturalRoleFinding> = facts
        .findings_by_module
        .get(spec.module)
        .map(|list| list.iter().copied().filter(|f| f.exported).collect())
        .unwrap_or_default();
    let staying_exported: Vec<&ArchitecturalRoleFinding> = exported
        .iter()
        .copied()
        .filter(|f| !ids.contains(f.symbol_id.as_str()))
        .collect();

    let group_keys: FxHashSet<String> = exported.iter().map(|f| scope_group_key(f)).collect();
    let staying_keys: FxHashSet<String> = staying_exported
        .iter()
        .map(|f| scope_group_key(f))
        .collect();

    let roles_before: FxHashSet<ArchitecturalRole> = exported
        .iter()
        .filter(|f| f.primary_role != ArchitecturalRole::Unknown)
        .map(|f| f.primary_role)
        .collect();
    let roles_after: FxHashSet<ArchitecturalRole> = staying_exported
        .iter()
        .filter(|f| f.primary_role != ArchitecturalRole::Unknown)
        .map(|f| f.primary_role)
        .collect();

    let scope_groups_before = finding.map_or(group_keys.len(), |f| f.composition.scope_groups);
    let scope_groups_after =
        scope_groups_before.saturating_sub(group_keys.len().saturating_sub(staying_keys.len()));

    let responsibilities_touched = sorted_unique_locale(
        declaring_region
            .into_iter()
            .chain(spec.target_region)
            .chain(
                spec.group
                    .iter()
                    .flat_map(|f| f.consumers.responsibilities.iter().map(String::as_str)),
            ),
    );

    MoveSimulation {
        closure,
        edges: edge_list,
        effects: InternalRewiringEffects {
            conventions: spec.conventions,
            cycles: CycleEffects {
                membership,
                outcome,
                detail,
            },
            dependencies: DependencyEffects {
                edges_added: added,
                edges_removed: removed.len(),
                edges_retargeted: retargeted,
                modules: module_effects,
                deep_imports: None,
            },
            locality: LocalityEffects {
                after: spec.after,
                before: spec.before,
                symbols: spec.group.len(),
            },
            module_composition: ModuleCompositionEffects {
                module: spec.module.to_owned(),
                modules: BeforeAfter {
                    after: facts.primary_modules.len()
                        + usize::from(spec.target_module == MoveTarget::NewModule),
                    before: facts.primary_modules.len(),
                },
                role_groups: BeforeAfter {
                    after: roles_after.len(),
                    before: roles_before.len(),
                },
                scope_groups: BeforeAfter {
                    after: scope_groups_after,
                    before: scope_groups_before,
                },
            },
            responsibility_boundaries: ResponsibilityBoundaryEffects {
                cross_edges: counts.cross,
                crossing_symbols: BeforeAfter {
                    after: crossing_after,
                    before: crossing_before,
                },
                responsibilities_touched,
                unresolved_edges: counts.unresolved,
                within_edges: counts.within,
            },
        },
    }
}
