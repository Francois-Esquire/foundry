use crate::internals::primitives::{
    ArchitecturalRoleFinding, ArchitecturalScopeClass, ConventionDimension, ConventionStatus,
    ModuleRoleComposition, ModuleScopeComposition, PrimitiveModuleFinding,
};
use crate::internals::rewiring::facts::{
    BeforeAfter, CandidateSource, ConventionAlignment, ConventionEffects, CurrentArrangement,
    DependencyEffects, InternalRewiringScenario, InternalRewiringScenarioKind, LocalityRelation,
    ModuleCompositionEffects, ModuleFanEffect, ProposedArrangement, ProposedScope,
    ProposedSeparated, RewiringFacts, RewiringPreservation, RoleGroup, ScenarioProvenance,
    ScenarioRationale, ScenarioSubject, ScenarioUncertainty, ScenarioUncertaintyReason, ScopeGroup,
    scenario_id,
};
use crate::internals::rewiring::movement::{
    closure_of, no_effects, provenance_of, symbol_uncertainties,
};
use crate::internals::topology::InternalModuleNode;
use crate::ordering::sorted_unique_locale;

use super::{ScenarioCollection, groups_interdepend};

pub(super) struct RoleSplitContext<'a> {
    pub(super) finding: &'a PrimitiveModuleFinding,
    pub(super) groups: &'a [ScopeGroup],
    pub(super) role_list: &'a [RoleGroup],
    pub(super) module: &'a str,
    pub(super) subject: &'a ScenarioSubject,
    pub(super) current: &'a CurrentArrangement,
    pub(super) node: Option<&'a InternalModuleNode>,
    pub(super) region: Option<&'a str>,
    pub(super) exported: &'a [&'a ArchitecturalRoleFinding],
}

pub(super) fn collect_role_splits<'a, 'b>(
    facts: &RewiringFacts<'a>,
    collection: &mut ScenarioCollection<'a>,
    ctx: &RoleSplitContext<'b>,
    ensure_baseline: &mut impl FnMut(&mut ScenarioCollection<'a>, ScenarioProvenance),
) {
    if ctx.finding.composition.roles != ModuleRoleComposition::MixedRole
        || ctx.finding.composition.scopes != ModuleScopeComposition::SingleScope
    {
        return;
    }
    let scope = ctx
        .groups
        .first()
        .map_or(ArchitecturalScopeClass::Unclear, |g| g.scope);
    let qualifying: Vec<RoleGroup> = ctx
        .role_list
        .iter()
        .filter(|g| g.symbol_ids.len() >= facts.policy.split.minimum_group_symbols)
        .cloned()
        .collect();
    if qualifying.len() < 2 {
        return;
    }

    let supporting: Vec<&RoleGroup> = qualifying
        .iter()
        .filter(|g| {
            facts
                .convention_group(g.role, scope, ConventionDimension::Module)
                .is_some_and(|conv| {
                    conv.status != ConventionStatus::InsufficientEvidence
                        && conv.conventions.iter().any(|id| {
                            facts
                                .convention_by_id
                                .get(id.as_str())
                                .is_some_and(|c| c.value == "dedicated-role-module")
                        })
                })
        })
        .collect();

    if supporting.is_empty() {
        collection.candidate(
            CandidateSource::MixedRole,
            InternalRewiringScenarioKind::SplitModuleByRole,
            ctx.subject.clone(),
            ScenarioCollection::ineligible(
                vec![format!(
                    "{} role groups, no dedicated-role-module convention at {}",
                    qualifying.len(),
                    scope.as_str()
                )],
                vec![
                    "an observed dedicated-role-module convention for one of the roles".to_owned(),
                ],
            ),
            None,
        );
        return;
    }

    let ids = sorted_unique_locale(supporting.iter().flat_map(|g| {
        facts
            .convention_group(g.role, scope, ConventionDimension::Module)
            .map_or(&[][..], |c| c.conventions.as_slice())
            .iter()
            .map(String::as_str)
    }));
    let flat_ids: Vec<String> = qualifying
        .iter()
        .flat_map(|g| g.symbol_ids.iter().cloned())
        .collect();
    let closure = closure_of(facts, &flat_ids, ctx.module);

    let cross_group = groups_interdepend(facts, &qualifying, |g| g.symbol_ids.as_slice());

    let moving: Vec<&ArchitecturalRoleFinding> = qualifying
        .iter()
        .flat_map(|g| {
            g.symbol_ids
                .iter()
                .filter_map(|id| facts.finding_by_id.get(id.as_str()).copied())
        })
        .collect();

    let group_resp = ctx.groups.first().and_then(|g| g.responsibility.as_deref());
    let conv_refs: Vec<&str> = ids.iter().map(String::as_str).collect();
    let provenance = provenance_of(
        facts,
        &moving,
        &[ctx.module],
        &[],
        &[ctx.region, group_resp],
        &conv_refs,
    );
    ensure_baseline(collection, provenance.clone());

    let mut uncertainties: Vec<ScenarioUncertainty> =
        symbol_uncertainties(facts, &moving, ctx.module, Some(&closure), true, false)
            .into_iter()
            .filter(|u| u.reason != ScenarioUncertaintyReason::TargetModuleUnresolved)
            .collect();
    if cross_group {
        uncertainties.push(ScenarioUncertainty {
            detail: "a role group depends on another role group".to_owned(),
            reason: ScenarioUncertaintyReason::ClosureCrossesGroups,
        });
    }
    uncertainties.sort_by_key(|u| u.reason.order_index());

    collection.role_split_modules.insert(ctx.module.to_owned());

    let mut effects = no_effects(
        facts,
        Some(ctx.module),
        moving.len(),
        LocalityRelation::NotApplicable,
        ConventionEffects {
            alignment: ConventionAlignment::MatchesConvention,
            convention_ids: ids.clone(),
        },
    );
    effects.dependencies = DependencyEffects {
        edges_added: 0,
        edges_removed: 0,
        edges_retargeted: ctx.node.map_or(0, |n| n.fan_in),
        modules: vec![ModuleFanEffect {
            fan_in: BeforeAfter::same(ctx.node.map_or(0, |n| n.fan_in)),
            fan_out: BeforeAfter::same(ctx.node.map_or(0, |n| n.fan_out)),
            module: ctx.module.to_owned(),
        }],
        deep_imports: None,
    };
    effects.module_composition = ModuleCompositionEffects {
        module: ctx.module.to_owned(),
        modules: BeforeAfter {
            after: facts.primary_modules.len() + qualifying.len() - 1,
            before: facts.primary_modules.len(),
        },
        role_groups: BeforeAfter {
            after: 1,
            before: ctx.role_list.len(),
        },
        scope_groups: BeforeAfter::same(ctx.groups.len()),
    };

    let mut pres = vec![RewiringPreservation::SymbolIdentity];
    if ctx.region.is_some() {
        pres.push(RewiringPreservation::ResponsibilityOwnership);
    }

    let roles_joined = qualifying
        .iter()
        .map(|g| g.role.as_str())
        .collect::<Vec<_>>()
        .join(",");
    let supporting_roles = supporting
        .iter()
        .map(|g| g.role.as_str())
        .collect::<Vec<_>>()
        .join(", ");
    let role_group_summary = qualifying
        .iter()
        .map(|g| format!("{} {}", g.symbol_ids.len(), g.role.as_str()))
        .collect::<Vec<_>>()
        .join(", ");

    let scenario = InternalRewiringScenario {
        closure: Some(closure),
        current: ctx.current.clone(),
        effects,
        id: scenario_id(
            InternalRewiringScenarioKind::SplitModuleByRole,
            [ctx.module],
            &format!("roles:{roles_joined}"),
        ),
        kind: InternalRewiringScenarioKind::SplitModuleByRole,
        preservations: pres,
        proposed: ProposedArrangement {
            responsibility: group_resp.map(str::to_owned),
            separated: Some(ProposedSeparated::RoleGroups(qualifying.clone())),
            ..ProposedArrangement::deferred(ProposedScope::DedicatedRoleModules)
        },
        provenance,
        rationale: ScenarioRationale {
            facts: vec![
                format!(
                    "{} roles among {} exported symbols at one scope",
                    ctx.role_list.len(),
                    ctx.exported.len()
                ),
                format!("role groups: {role_group_summary}"),
                format!("convention: {}", ids.join(", ")),
            ],
            sources: vec![CandidateSource::MixedRole],
        },
        subject: ctx.subject.clone(),
        uncertainties,
    };

    collection.candidate(
        CandidateSource::MixedRole,
        InternalRewiringScenarioKind::SplitModuleByRole,
        ctx.subject.clone(),
        ScenarioCollection::eligible(vec![
            format!("mixed-role at one scope ({})", scope.as_str()),
            format!(
                "{} role groups at or above {} symbols",
                qualifying.len(),
                facts.policy.split.minimum_group_symbols
            ),
            format!("dedicated-role-module convention observed for {supporting_roles}"),
        ]),
        Some(scenario),
    );
}
