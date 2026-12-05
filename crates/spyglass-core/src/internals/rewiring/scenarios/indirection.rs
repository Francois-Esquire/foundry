use crate::internals::primitives::ArchitecturalRoleFinding;
use crate::internals::rewiring::facts::{
    BeforeAfter, CandidateModuleRef, CandidateSource, ConventionEffects, CurrentArrangement,
    CurrentDependencyInfo, CycleEffects, CycleOutcome, DependencyEffects, InternalRewiringEffects,
    InternalRewiringScenario, InternalRewiringScenarioKind, LocalityEffects, LocalityRelation,
    ModuleCompositionEffects, ModuleFanEffect, ProposedArrangement, ProposedCollapse,
    ProposedScope, ResponsibilityBoundaryEffects, RewiringFacts, RewiringPreservation, RoleGroup,
    STRUCTURAL_ROLES, ScenarioProvenance, ScenarioRationale, ScenarioSubject, ScenarioUncertainty,
    ScenarioUncertaintyReason, ScopeGroup, TargetEvidence, scenario_id,
};
use crate::internals::rewiring::movement::provenance_of;
use crate::internals::rewiring::simulate::BoundaryEdgeCounts;
use crate::internals::topology::InternalModuleNode;
use crate::ordering::sorted_unique_locale;

use super::ScenarioCollection;

pub(super) struct IndirectionContext<'a> {
    pub(super) consumer: &'a str,
    pub(super) module: &'a str,
    pub(super) node: &'a InternalModuleNode,
    pub(super) all: &'a [&'a ArchitecturalRoleFinding],
    pub(super) subject: &'a ScenarioSubject,
    pub(super) region: Option<&'a str>,
    pub(super) current: &'a CurrentArrangement,
    pub(super) role_list: &'a [RoleGroup],
    pub(super) groups: &'a [ScopeGroup],
}

pub(super) fn collect_indirection_candidate<'a, 'b>(
    facts: &RewiringFacts<'a>,
    collection: &mut ScenarioCollection<'a>,
    ctx: &IndirectionContext<'b>,
    ensure_baseline: &mut impl FnMut(&mut ScenarioCollection<'a>, ScenarioProvenance),
) {
    let providers = sorted_unique_locale(
        facts
            .edges_by_source
            .get(ctx.module)
            .map_or(&[][..], Vec::as_slice)
            .iter()
            .map(|e| e.target.as_str()),
    );
    let evidence = facts.module_evidence.get(ctx.module).copied();
    let behavior_mass = evidence.map_or(0, |e| e.behavior_mass);
    let declared_concepts = evidence.map_or(0, |e| e.concepts.declared);

    let mut missing: Vec<String> = Vec::new();
    if providers.len() > facts.policy.indirection.maximum_providers {
        missing.push(format!(
            "at most {} providers (has {})",
            facts.policy.indirection.maximum_providers,
            providers.len()
        ));
    }
    if ctx.node.exported_symbols > facts.policy.indirection.maximum_exported_symbols {
        missing.push(format!(
            "at most {} exported symbols (has {})",
            facts.policy.indirection.maximum_exported_symbols, ctx.node.exported_symbols
        ));
    }
    if behavior_mass > facts.policy.indirection.maximum_statements {
        missing.push(format!(
            "at most {} statements (has {behavior_mass})",
            facts.policy.indirection.maximum_statements
        ));
    }
    if declared_concepts > 0 {
        missing.push(format!(
            "no declared concept (declares {declared_concepts})"
        ));
    }
    let structural: Vec<&ArchitecturalRoleFinding> = ctx
        .all
        .iter()
        .copied()
        .filter(|f| f.roles.iter().any(|r| STRUCTURAL_ROLES.contains(r)))
        .collect();
    if !structural.is_empty() {
        let desc = structural
            .iter()
            .map(|f| format!("{}: {}", f.name, f.primary_role.as_str()))
            .collect::<Vec<_>>()
            .join(", ");
        missing.push(format!(
            "no contract, adapter, or implementation role ({desc})"
        ));
    }
    let reasons = vec![format!(
        "one consumer ({}), {} providers, {} exports",
        ctx.consumer,
        providers.len(),
        ctx.node.exported_symbols
    )];

    if !missing.is_empty() {
        if ctx.node.exported_symbols <= facts.policy.indirection.maximum_exported_symbols {
            collection.candidate(
                CandidateSource::Indirection,
                InternalRewiringScenarioKind::CollapseIndirection,
                ctx.subject.clone(),
                ScenarioCollection::ineligible(reasons, missing),
                None,
            );
        }
        return;
    }

    let mut counts = BoundaryEdgeCounts::default();
    counts.bump_before(facts.classify_edge(ctx.consumer, ctx.module));
    let mut added = 0usize;
    for provider in &providers {
        counts.bump_before(facts.classify_edge(ctx.module, provider));
        if facts.edge_between(ctx.consumer, provider).is_none() {
            added += 1;
            counts.bump_after(facts.classify_edge(ctx.consumer, provider));
        }
    }

    let consumer_node = facts.module_node.get(ctx.consumer).copied();
    let consumer_region = facts.region_of(ctx.consumer);
    let potential = providers
        .iter()
        .any(|p| facts.reaches(p, |m| m == ctx.consumer));

    let mut mod_refs: Vec<&str> = vec![ctx.module, ctx.consumer];
    mod_refs.extend(providers.iter().map(String::as_str));
    let mut edge_refs: Vec<(&str, &str)> = vec![(ctx.consumer, ctx.module)];
    edge_refs.extend(providers.iter().map(|p| (ctx.module, p.as_str())));
    let mut region_refs: Vec<Option<&str>> = vec![ctx.region, consumer_region];
    region_refs.extend(providers.iter().map(|p| facts.region_of(p)));
    let provenance = provenance_of(facts, ctx.all, &mod_refs, &edge_refs, &region_refs, &[]);
    ensure_baseline(collection, provenance.clone());

    let responsibilities_touched = sorted_unique_locale(region_refs.iter().flatten().copied());

    let mut current_with_dep = ctx.current.clone();
    current_with_dep.dependency = Some(CurrentDependencyInfo {
        edges: 1 + providers.len(),
        symbols: ctx.node.provided_symbols,
    });

    let mut uncertainties: Vec<ScenarioUncertainty> = Vec::new();
    if ctx
        .all
        .iter()
        .any(|f| facts.package_public.contains(f.symbol_id.as_str()))
    {
        uncertainties.push(ScenarioUncertainty {
            detail: "the intermediary exports a package-public symbol".to_owned(),
            reason: ScenarioUncertaintyReason::PackagePublicExternalImpact,
        });
    }
    uncertainties.push(ScenarioUncertainty {
        detail: "the intermediary's own declarations fold into the consumer or a provider; function-body references are not measured".to_owned(),
        reason: ScenarioUncertaintyReason::MovementClosureIncomplete,
    });

    let candidate_modules = if ctx.region.is_some() && consumer_region == ctx.region {
        vec![CandidateModuleRef {
            evidence: vec![TargetEvidence::SameResponsibility],
            module: ctx.consumer.to_owned(),
        }]
    } else {
        Vec::new()
    };

    let consumer_fan_out = consumer_node.map_or(0, |n| n.fan_out);
    let mut rationale_facts = reasons.clone();
    rationale_facts.push(format!(
        "{behavior_mass} statements, {declared_concepts} declared concepts"
    ));

    let scenario = InternalRewiringScenario {
        closure: None,
        current: current_with_dep,
        effects: InternalRewiringEffects {
            conventions: ConventionEffects::none(),
            cycles: CycleEffects {
                membership: Vec::new(),
                outcome: if potential {
                    CycleOutcome::PotentialNewCycle
                } else {
                    CycleOutcome::None
                },
                detail: potential.then(|| format!("a provider already reaches {}", ctx.consumer)),
            },
            dependencies: DependencyEffects {
                edges_added: added,
                edges_removed: 1 + providers.len(),
                edges_retargeted: 0,
                modules: vec![
                    ModuleFanEffect {
                        fan_in: BeforeAfter {
                            after: 0,
                            before: 1,
                        },
                        fan_out: BeforeAfter {
                            after: 0,
                            before: ctx.node.fan_out,
                        },
                        module: ctx.module.to_owned(),
                    },
                    ModuleFanEffect {
                        fan_in: BeforeAfter::same(consumer_node.map_or(0, |n| n.fan_in)),
                        fan_out: BeforeAfter {
                            after: consumer_fan_out.saturating_sub(1) + added,
                            before: consumer_fan_out,
                        },
                        module: ctx.consumer.to_owned(),
                    },
                ],
                deep_imports: None,
            },
            locality: LocalityEffects {
                after: LocalityRelation::NotApplicable,
                before: LocalityRelation::NotApplicable,
                symbols: ctx.all.len(),
            },
            module_composition: ModuleCompositionEffects {
                module: ctx.module.to_owned(),
                modules: BeforeAfter {
                    after: facts.primary_modules.len().saturating_sub(1),
                    before: facts.primary_modules.len(),
                },
                role_groups: BeforeAfter {
                    after: 0,
                    before: ctx.role_list.len(),
                },
                scope_groups: BeforeAfter {
                    after: 0,
                    before: ctx.groups.len(),
                },
            },
            responsibility_boundaries: ResponsibilityBoundaryEffects {
                cross_edges: counts.cross,
                crossing_symbols: BeforeAfter::same(0),
                responsibilities_touched,
                unresolved_edges: counts.unresolved,
                within_edges: counts.within,
            },
        },
        id: scenario_id(
            InternalRewiringScenarioKind::CollapseIndirection,
            [ctx.module],
            &format!("direct:{}", ctx.consumer),
        ),
        kind: InternalRewiringScenarioKind::CollapseIndirection,
        preservations: vec![RewiringPreservation::SymbolIdentity],
        proposed: ProposedArrangement {
            candidate_modules,
            collapse: Some(ProposedCollapse {
                consumer: ctx.consumer.to_owned(),
                intermediary: ctx.module.to_owned(),
                providers,
            }),
            responsibility: consumer_region.map(str::to_owned),
            ..ProposedArrangement::deferred(ProposedScope::DirectDependency)
        },
        provenance,
        rationale: ScenarioRationale {
            facts: rationale_facts,
            sources: vec![CandidateSource::Indirection],
        },
        subject: ctx.subject.clone(),
        uncertainties,
    };

    collection.candidate(
        CandidateSource::Indirection,
        InternalRewiringScenarioKind::CollapseIndirection,
        ctx.subject.clone(),
        ScenarioCollection::eligible(reasons),
        Some(scenario),
    );
}
