use rustc_hash::FxHashSet;

use crate::internals::primitives::{
    ArchitecturalRole, ArchitecturalRoleFinding, ArchitecturalScopeClass, ConventionDimension,
    PrimitiveModuleFinding,
};
use crate::internals::responsibilities::ResponsibilityModuleStatus;
use crate::internals::rewiring::facts::{
    BeforeAfter, CandidateModuleRef, CandidateSource, ConventionAlignment, ConventionEffects,
    CurrentArrangement, CycleEffects, CycleOutcome, DependencyEffects, InternalRewiringEffects,
    InternalRewiringScenario, InternalRewiringScenarioKind, LocalityEffects, LocalityRelation,
    ModuleCompositionEffects, ModuleFanEffect, ProposedArrangement, ProposedScope,
    ProposedSeparated, ResponsibilityBoundaryEffects, RewiringFacts, RewiringPreservation,
    RoleGroup, ScenarioRationale, ScenarioSubject, ScenarioUncertainty, ScenarioUncertaintyReason,
    ScopeGroup, role_groups, scenario_id,
};
use crate::internals::rewiring::movement::{
    alignment_of, candidate_modules_for, closure_of, dominant_role, locality_of, provenance_of,
    symbol_uncertainties,
};
use crate::internals::rewiring::simulate::{MoveSimulation, MoveSpec, simulate_symbol_move};
use crate::internals::topology::InternalModuleNode;
use crate::ordering::sorted_unique_locale;

use super::{groups_interdepend, single_candidate_module};

#[derive(Clone, Copy)]
pub(super) enum SplitVariant {
    Partial,
    Full,
}

impl SplitVariant {
    const fn as_str(self) -> &'static str {
        match self {
            Self::Partial => "partial",
            Self::Full => "full",
        }
    }
}

pub(super) struct ResponsibilitySplitContext<'a> {
    pub(super) module: &'a str,
    pub(super) node: Option<&'a InternalModuleNode>,
    pub(super) finding: &'a PrimitiveModuleFinding,
    pub(super) exported: &'a [&'a ArchitecturalRoleFinding],
    pub(super) all_groups: &'a [ScopeGroup],
    pub(super) local_groups: &'a [ScopeGroup],
    pub(super) role_list: &'a [RoleGroup],
    pub(super) current: &'a CurrentArrangement,
    pub(super) subject: &'a ScenarioSubject,
    pub(super) region: Option<&'a str>,
}

fn is_scoped_group(g: &ScopeGroup) -> bool {
    matches!(
        g.scope,
        ArchitecturalScopeClass::ResponsibilityLocal
            | ArchitecturalScopeClass::CrossResponsibility
            | ArchitecturalScopeClass::PackageWide
    )
}

fn combined_cycle_outcome(cycles: &[&CycleEffects]) -> CycleOutcome {
    if cycles
        .iter()
        .any(|c| c.outcome == CycleOutcome::PotentialNewCycle)
    {
        CycleOutcome::PotentialNewCycle
    } else if cycles
        .iter()
        .any(|c| c.outcome == CycleOutcome::MembershipRemoved)
    {
        CycleOutcome::MembershipRemoved
    } else {
        cycles.first().map_or(CycleOutcome::None, |c| c.outcome)
    }
}

pub(super) fn simulate_responsibility_split(
    facts: &RewiringFacts<'_>,
    ctx: &ResponsibilitySplitContext<'_>,
    separated: &[ScopeGroup],
    variant: SplitVariant,
) -> InternalRewiringScenario {
    let separated_keys: FxHashSet<&str> = separated.iter().map(|g| g.key.as_str()).collect();
    let remainder: Vec<ScopeGroup> = ctx
        .all_groups
        .iter()
        .filter(|g| !separated_keys.contains(g.key.as_str()))
        .cloned()
        .collect();
    let moving: Vec<&ArchitecturalRoleFinding> = separated
        .iter()
        .flat_map(|g| {
            g.symbol_ids
                .iter()
                .filter_map(|id| facts.finding_by_id.get(id.as_str()).copied())
        })
        .collect();
    let moving_ids: FxHashSet<&str> = moving.iter().map(|f| f.symbol_id.as_str()).collect();

    struct GroupSim {
        simulation: MoveSimulation,
        targets: Vec<CandidateModuleRef>,
    }

    let mut simulations: Vec<GroupSim> = Vec::new();
    for g in separated {
        let members: Vec<&ArchitecturalRoleFinding> = g
            .symbol_ids
            .iter()
            .filter_map(|id| facts.finding_by_id.get(id.as_str()).copied())
            .collect();
        let Some(&head) = members.first() else {
            continue;
        };
        let targets = if separated.len() == 1 {
            candidate_modules_for(
                facts,
                &members,
                g.responsibility.as_deref(),
                ArchitecturalScopeClass::ResponsibilityLocal,
            )
        } else {
            Vec::new()
        };
        let role = dominant_role(&members);
        let directory = alignment_of(
            facts,
            role,
            ArchitecturalScopeClass::ResponsibilityLocal,
            ConventionDimension::Directory,
            &[
                "inside-responsibility",
                "responsibility-root",
                "dedicated-role-directory",
            ],
        );
        let target_mod = single_candidate_module(&targets);
        let sim = simulate_symbol_move(
            facts,
            MoveSpec {
                group: &members,
                module: ctx.module,
                target_region: g.responsibility.as_deref(),
                target_module: target_mod,
                before: locality_of(head),
                after: LocalityRelation::DeclaredInServingResponsibility,
                conventions: directory,
            },
        );
        simulations.push(GroupSim {
            simulation: sim,
            targets,
        });
    }

    let sum_ba = |pick: fn(&MoveSimulation) -> BeforeAfter| -> BeforeAfter {
        simulations.iter().fold(BeforeAfter::default(), |acc, s| {
            let v = pick(&s.simulation);
            BeforeAfter {
                after: acc.after + v.after,
                before: acc.before + v.before,
            }
        })
    };

    let moving_id_vec: Vec<String> = moving.iter().map(|f| f.symbol_id.clone()).collect();
    let closure = closure_of(facts, &moving_id_vec, ctx.module);

    let cross_group = groups_interdepend(facts, separated, |g| g.symbol_ids.as_slice());

    let alignments: Vec<&ConventionEffects> = simulations
        .iter()
        .map(|s| &s.simulation.effects.conventions)
        .collect();
    let first_alignment = alignments
        .first()
        .map_or(ConventionAlignment::NoApplicableConvention, |a| a.alignment);
    let alignment = if alignments.iter().all(|a| a.alignment == first_alignment) {
        first_alignment
    } else {
        ConventionAlignment::CompetingConvention
    };
    let conv_ids = sorted_unique_locale(
        alignments
            .iter()
            .flat_map(|a| a.convention_ids.iter().map(String::as_str)),
    );

    let removed_edges: usize = simulations
        .iter()
        .map(|s| s.simulation.effects.dependencies.edges_removed)
        .sum();
    let cycles_vec: Vec<&CycleEffects> = simulations
        .iter()
        .map(|s| &s.simulation.effects.cycles)
        .collect();
    let outcome = combined_cycle_outcome(&cycles_vec);
    let cycle_detail = cycles_vec.iter().find_map(|c| c.detail.clone());
    let target_known = simulations.iter().all(|s| !s.targets.is_empty());

    let mut dropped_sources: FxHashSet<&str> = FxHashSet::default();
    for s in &simulations {
        for e in &s.simulation.edges {
            if e.target == ctx.module
                && facts
                    .edge_between(&e.source, &e.target)
                    .is_some_and(|edge| {
                        edge.symbols.iter().all(|sym| {
                            sym.symbol_id
                                .as_deref()
                                .is_some_and(|id| moving_ids.contains(id))
                        })
                    })
            {
                dropped_sources.insert(e.source.as_str());
            }
        }
    }

    let remaining_known: Vec<&ArchitecturalRoleFinding> = ctx
        .exported
        .iter()
        .copied()
        .filter(|f| {
            f.primary_role != ArchitecturalRole::Unknown
                && !moving_ids.contains(f.symbol_id.as_str())
        })
        .collect();

    let effects = InternalRewiringEffects {
        conventions: ConventionEffects {
            alignment,
            convention_ids: conv_ids.clone(),
        },
        cycles: CycleEffects {
            membership: ctx.node.and_then(|n| n.cycle.clone()).into_iter().collect(),
            outcome,
            detail: cycle_detail,
        },
        dependencies: DependencyEffects {
            edges_added: simulations
                .iter()
                .map(|s| s.simulation.effects.dependencies.edges_added)
                .sum(),
            edges_removed: removed_edges,
            edges_retargeted: simulations
                .iter()
                .map(|s| s.simulation.effects.dependencies.edges_retargeted)
                .sum(),
            modules: vec![ModuleFanEffect {
                fan_in: BeforeAfter {
                    after: ctx
                        .node
                        .map_or(0, |n| n.fan_in)
                        .saturating_sub(dropped_sources.len()),
                    before: ctx.node.map_or(0, |n| n.fan_in),
                },
                fan_out: BeforeAfter::same(ctx.node.map_or(0, |n| n.fan_out)),
                module: ctx.module.to_owned(),
            }],
            deep_imports: None,
        },
        locality: LocalityEffects {
            after: LocalityRelation::DeclaredInServingResponsibility,
            before: if ctx.finding.status == ResponsibilityModuleStatus::Unresolved {
                LocalityRelation::DeclaredInUnresolvedModule
            } else {
                LocalityRelation::DeclaredOutsideServingResponsibility
            },
            symbols: moving.len(),
        },
        module_composition: ModuleCompositionEffects {
            module: ctx.module.to_owned(),
            modules: BeforeAfter {
                after: facts.primary_modules.len()
                    + simulations.iter().filter(|s| s.targets.is_empty()).count(),
                before: facts.primary_modules.len(),
            },
            role_groups: BeforeAfter {
                after: role_groups(&remaining_known).len(),
                before: ctx.role_list.len(),
            },
            scope_groups: BeforeAfter {
                after: remainder.iter().filter(|g| is_scoped_group(g)).count(),
                before: ctx.finding.composition.scope_groups,
            },
        },
        responsibility_boundaries: ResponsibilityBoundaryEffects {
            cross_edges: sum_ba(|s| s.effects.responsibility_boundaries.cross_edges),
            crossing_symbols: sum_ba(|s| s.effects.responsibility_boundaries.crossing_symbols),
            responsibilities_touched: sorted_unique_locale(simulations.iter().flat_map(|s| {
                s.simulation
                    .effects
                    .responsibility_boundaries
                    .responsibilities_touched
                    .iter()
                    .map(String::as_str)
            })),
            unresolved_edges: sum_ba(|s| s.effects.responsibility_boundaries.unresolved_edges),
            within_edges: sum_ba(|s| s.effects.responsibility_boundaries.within_edges),
        },
    };

    let mut uncertainties = symbol_uncertainties(
        facts,
        &moving,
        ctx.module,
        Some(&closure),
        true,
        target_known,
    );
    if cross_group {
        uncertainties.push(ScenarioUncertainty {
            detail: "a separated group depends on another separated group".to_owned(),
            reason: ScenarioUncertaintyReason::ClosureCrossesGroups,
        });
    }
    uncertainties.sort_by_key(|u| u.reason.order_index());

    let separated_keys_joined = separated
        .iter()
        .map(|g| g.key.as_str())
        .collect::<Vec<_>>()
        .join(",");
    let target_str = format!("split:{}:{separated_keys_joined}", variant.as_str());

    let mut pres = vec![RewiringPreservation::SymbolIdentity];
    if remainder
        .iter()
        .any(|g| g.scope == ArchitecturalScopeClass::PackageWide)
    {
        pres.push(RewiringPreservation::PackageWideScope);
    }
    if remainder
        .iter()
        .any(|g| g.scope == ArchitecturalScopeClass::CrossResponsibility)
    {
        pres.push(RewiringPreservation::CrossResponsibilityContract);
    }
    if facts.is_root(ctx.module) {
        pres.push(RewiringPreservation::CompositionRole);
    }
    if outcome == CycleOutcome::Unchanged {
        pres.push(RewiringPreservation::CycleAtomicity);
    }

    let edge_refs: Vec<(&str, &str)> = simulations
        .iter()
        .flat_map(|s| {
            s.simulation
                .edges
                .iter()
                .map(|e| (e.source.as_str(), e.target.as_str()))
        })
        .collect();
    let mut region_refs: Vec<Option<&str>> = vec![ctx.region];
    region_refs.extend(separated.iter().map(|g| g.responsibility.as_deref()));
    let conv_refs: Vec<&str> = conv_ids.iter().map(String::as_str).collect();
    let provenance = provenance_of(
        facts,
        &moving,
        &[ctx.module],
        &edge_refs,
        &region_refs,
        &conv_refs,
    );

    let remainder_total: usize = remainder.iter().map(|g| g.symbol_ids.len()).sum();
    let remainder_desc = remainder
        .iter()
        .map(|g| {
            let label = g
                .key
                .strip_prefix("responsibility-local:")
                .map_or_else(|| g.key.clone(), |rest| format!("local to {rest}"));
            format!("{} {label}", g.symbol_ids.len())
        })
        .collect::<Vec<_>>()
        .join(", ");

    let candidate_modules = if simulations.len() == 1 {
        simulations[0].targets.clone()
    } else {
        Vec::new()
    };

    InternalRewiringScenario {
        closure: Some(closure),
        current: ctx.current.clone(),
        effects,
        id: scenario_id(
            InternalRewiringScenarioKind::SplitModuleByResponsibility,
            [ctx.module],
            &target_str,
        ),
        kind: InternalRewiringScenarioKind::SplitModuleByResponsibility,
        preservations: pres,
        proposed: ProposedArrangement {
            candidate_modules,
            remainder: Some(remainder),
            separated: Some(ProposedSeparated::ScopeGroups(separated.to_vec())),
            ..ProposedArrangement::deferred(ProposedScope::ResponsibilityLocal)
        },
        provenance,
        rationale: ScenarioRationale {
            facts: vec![
                format!(
                    "{} scope groups among {} exported symbols",
                    ctx.finding.composition.scope_groups,
                    ctx.exported.len()
                ),
                format!(
                    "{}: separate {} of {} responsibility-local groups ({} symbols)",
                    variant.as_str(),
                    separated.len(),
                    ctx.local_groups.len(),
                    moving.len()
                ),
                format!("remainder keeps {remainder_total} symbols: {remainder_desc}"),
            ],
            sources: vec![CandidateSource::MixedScope],
        },
        subject: ctx.subject.clone(),
        uncertainties,
    }
}
