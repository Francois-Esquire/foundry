use rustc_hash::FxHashSet;

use crate::internals::primitives::{
    ArchitecturalRoleFinding, ArchitecturalScopeClass, ConventionDimension, PlacementModuleShape,
};
use crate::internals::rewiring::facts::{
    CONTRACT_FAMILY, CandidateSource, ConventionEffects, CycleOutcome, InternalRewiringScenario,
    InternalRewiringScenarioKind, LocalityRelation, ProposedArrangement, ProposedScope,
    RewiringFacts, RewiringPreservation, ScenarioRationale, ScenarioSubject, ScenarioSubjectKind,
    scenario_id,
};
use crate::internals::rewiring::movement::{
    alignment_of, candidate_modules_for, dominant_role, locality_of, no_effects, provenance_of,
    symbol_uncertainties,
};
use crate::internals::rewiring::simulate::{MoveSpec, simulate_symbol_move};
use crate::ordering::{js_locale_compare, sorted_unique_locale};

use super::local_moves::{LocalMoveContext, collect_local_symbol_moves};
use super::{ScenarioCollection, SymbolGroupEntry, single_candidate_module};

pub fn collect_symbols<'a>(facts: &RewiringFacts<'a>, collection: &mut ScenarioCollection<'a>) {
    for finding in &facts.primitives.symbols {
        collection.visit_finding(finding);
    }

    let mut grouped: Vec<(String, SymbolGroupEntry<'a>)> = std::mem::take(&mut collection.grouped)
        .into_iter()
        .collect();
    grouped.sort_by(|a, b| js_locale_compare(&a.0, &b.0));

    for (key, entry) in grouped {
        let module = entry.module;
        let target = entry.target;
        let mut group = entry.members;
        group.sort_by(|a, b| js_locale_compare(&a.symbol_id, &b.symbol_id));
        let Some(&first) = group.first() else {
            continue;
        };

        let symbol_ids: Vec<String> = group.iter().map(|f| f.symbol_id.clone()).collect();
        let subject = ScenarioSubject {
            edges: None,
            key: key.clone(),
            kind: ScenarioSubjectKind::SymbolGroup,
            module: Some(module.clone()),
            relationship: None,
            symbol_ids: Some(symbol_ids.clone()),
        };
        let current = ScenarioCollection::current_of_group(facts, &group, &module);
        let group_facts = ScenarioCollection::facts_of_group(facts, &group);
        let declaring_region = facts.region_of(&module);
        let mut base_preservations = vec![RewiringPreservation::SymbolIdentity];
        if group
            .iter()
            .any(|f| facts.package_public.contains(f.symbol_id.as_str()))
        {
            base_preservations.push(RewiringPreservation::PublicExposure);
        }
        let public_uncertainty = symbol_uncertainties(facts, &group, &module, None, false, true);
        let mut baseline_added = false;

        let mut ensure_baseline = |collection: &mut ScenarioCollection<'a>, provenance| {
            if baseline_added {
                return;
            }
            baseline_added = true;
            let mut pres = vec![RewiringPreservation::ModuleIdentity];
            pres.extend(base_preservations.iter().copied());
            if declaring_region.is_some() {
                pres.push(RewiringPreservation::ResponsibilityOwnership);
            }
            let baseline = ScenarioCollection::preserve_current(
                facts,
                subject.clone(),
                current.clone(),
                group.len(),
                Some(&module),
                pres,
                provenance,
            );
            collection.push(baseline);
        };

        if first.scope == ArchitecturalScopeClass::ResponsibilityLocal {
            collect_local_symbol_moves(
                facts,
                collection,
                &LocalMoveContext {
                    first,
                    group: &group,
                    target: &target,
                    module: &module,
                    declaring_region,
                    current: &current,
                    subject: &subject,
                    base_preservations: &base_preservations,
                    group_facts: &group_facts,
                    public_uncertainty: &public_uncertainty,
                },
                &mut ensure_baseline,
            );
            continue;
        }

        if !matches!(
            first.scope,
            ArchitecturalScopeClass::CrossResponsibility | ArchitecturalScopeClass::PackageWide
        ) {
            continue;
        }

        let scope = first.scope;
        let source = if scope == ArchitecturalScopeClass::PackageWide {
            CandidateSource::PackageWide
        } else {
            CandidateSource::CrossResponsibility
        };
        let foreign = sorted_unique_locale(group.iter().flat_map(|f| {
            f.consumers
                .responsibilities
                .iter()
                .filter(|r| Some(r.as_str()) != declaring_region)
                .map(String::as_str)
        }));

        if scope == ArchitecturalScopeClass::PackageWide {
            let provenance =
                provenance_of(facts, &group, &[&module], &[], &[declaring_region], &[]);
            ensure_baseline(collection, provenance.clone());
            let mut pres = vec![
                RewiringPreservation::ModuleIdentity,
                RewiringPreservation::PackageWideScope,
            ];
            pres.extend(base_preservations.iter().copied());
            let served_count: FxHashSet<&str> = group
                .iter()
                .flat_map(|f| f.consumers.responsibilities.iter().map(String::as_str))
                .collect();
            let mut rationale_facts = group_facts.clone();
            rationale_facts.push(format!(
                "serves {} responsibilities, at or above the package-wide threshold of {}",
                served_count.len(),
                facts.primitives.policy.package_wide.threshold
            ));
            let scenario = InternalRewiringScenario {
                closure: None,
                current: current.clone(),
                effects: no_effects(
                    facts,
                    Some(&module),
                    group.len(),
                    locality_of(first),
                    ConventionEffects::none(),
                ),
                id: scenario_id(
                    InternalRewiringScenarioKind::PreservePackagePrimitive,
                    symbol_ids.clone(),
                    "package-wide",
                ),
                kind: InternalRewiringScenarioKind::PreservePackagePrimitive,
                preservations: pres,
                proposed: ProposedArrangement::deferred(ProposedScope::PackageWide),
                provenance,
                rationale: ScenarioRationale {
                    facts: rationale_facts,
                    sources: vec![source],
                },
                subject: subject.clone(),
                uncertainties: public_uncertainty.clone(),
            };
            collection.candidate(
                source,
                InternalRewiringScenarioKind::PreservePackagePrimitive,
                subject.clone(),
                ScenarioCollection::eligible(vec![format!(
                    "package-wide: {} responsibilities consume the group",
                    foreign.len()
                )]),
                Some(scenario),
            );
        }

        if scope == ArchitecturalScopeClass::CrossResponsibility {
            let contracts: Vec<&ArchitecturalRoleFinding> = group
                .iter()
                .copied()
                .filter(|f| CONTRACT_FAMILY.contains(&f.primary_role))
                .collect();
            if !contracts.is_empty() {
                let dedicated = first.placement.module == PlacementModuleShape::DedicatedRoleModule;
                let owned_by_consumer = declaring_region
                    .is_some_and(|r| first.consumers.responsibilities.iter().any(|c| c == r));
                let preserve_ids: Vec<String> =
                    contracts.iter().map(|f| f.symbol_id.clone()).collect();
                let preserve_subject = ScenarioSubject {
                    symbol_ids: Some(preserve_ids.clone()),
                    ..subject.clone()
                };
                let holds = !first.declaration.placed || dedicated || owned_by_consumer;
                let provenance =
                    provenance_of(facts, &contracts, &[&module], &[], &[declaring_region], &[]);
                if holds {
                    ensure_baseline(collection, provenance.clone());
                }
                let eligibility = if holds {
                    let ownership_reason = if first.declaration.placed {
                        if dedicated {
                            "declared in a dedicated-role module"
                        } else {
                            "owned by a consuming responsibility"
                        }
                    } else {
                        "declared in an unresolved module"
                    };
                    ScenarioCollection::eligible(vec![
                        format!(
                            "{} contract-family symbols shared by {} responsibilities",
                            contracts.len(),
                            foreign.len() + usize::from(owned_by_consumer)
                        ),
                        ownership_reason.to_owned(),
                    ])
                } else {
                    ScenarioCollection::ineligible(
                        vec!["declared in a responsibility that does not consume it".to_owned()],
                        vec![
                            "ownership by a consumer, a dedicated-role module, or a hub".to_owned(),
                        ],
                    )
                };
                let scenario = holds.then(|| {
                    let mut pres = vec![
                        RewiringPreservation::ModuleIdentity,
                        RewiringPreservation::CrossResponsibilityContract,
                    ];
                    if declaring_region.is_some() {
                        pres.push(RewiringPreservation::ResponsibilityOwnership);
                    }
                    pres.extend(base_preservations.iter().copied());
                    InternalRewiringScenario {
                        closure: None,
                        current: ScenarioCollection::current_of_group(facts, &contracts, &module),
                        effects: no_effects(
                            facts,
                            Some(&module),
                            contracts.len(),
                            locality_of(first),
                            ConventionEffects::none(),
                        ),
                        id: scenario_id(
                            InternalRewiringScenarioKind::PreserveCrossResponsibilityContract,
                            preserve_ids,
                            "cross-responsibility",
                        ),
                        kind: InternalRewiringScenarioKind::PreserveCrossResponsibilityContract,
                        preservations: pres,
                        proposed: ProposedArrangement {
                            responsibility: declaring_region.map(str::to_owned),
                            ..ProposedArrangement::deferred(ProposedScope::CrossResponsibility)
                        },
                        provenance,
                        rationale: ScenarioRationale {
                            facts: ScenarioCollection::facts_of_group(facts, &contracts),
                            sources: vec![source],
                        },
                        subject: preserve_subject.clone(),
                        uncertainties: symbol_uncertainties(
                            facts, &contracts, &module, None, false, true,
                        ),
                    }
                });
                collection.candidate(
                    source,
                    InternalRewiringScenarioKind::PreserveCrossResponsibilityContract,
                    preserve_subject,
                    eligibility,
                    scenario,
                );
            }
        }

        if first.declaration.placed {
            let promotable = foreign.len() >= 2;
            let target_modules = candidate_modules_for(facts, &group, None, scope);
            let role = dominant_role(&group);
            let directory = alignment_of(
                facts,
                role,
                scope,
                ConventionDimension::Directory,
                &["package-root", "dedicated-role-directory"],
            );
            let simulation = promotable.then(|| {
                let target_mod = single_candidate_module(&target_modules);
                simulate_symbol_move(
                    facts,
                    MoveSpec {
                        group: &group,
                        module: &module,
                        target_region: None,
                        target_module: target_mod,
                        before: locality_of(first),
                        after: LocalityRelation::DeclaredAtSharedScope,
                        conventions: directory.clone(),
                    },
                )
            });

            let edge_refs: Vec<(&str, &str)> = simulation
                .as_ref()
                .map(|s| {
                    s.edges
                        .iter()
                        .map(|e| (e.source.as_str(), e.target.as_str()))
                        .collect()
                })
                .unwrap_or_default();
            let mut region_refs: Vec<Option<&str>> = vec![declaring_region];
            region_refs.extend(foreign.iter().map(|r| Some(r.as_str())));
            let conv_refs: Vec<&str> = directory
                .convention_ids
                .iter()
                .map(String::as_str)
                .collect();
            let provenance = provenance_of(
                facts,
                &group,
                &[&module],
                &edge_refs,
                &region_refs,
                &conv_refs,
            );
            if promotable {
                ensure_baseline(collection, provenance.clone());
            }

            let eligibility = if promotable {
                ScenarioCollection::eligible(vec![
                    format!(
                        "{} scope declared inside {}",
                        scope.as_str(),
                        declaring_region.unwrap_or("")
                    ),
                    format!("{} other responsibilities consume the group", foreign.len()),
                ])
            } else {
                ScenarioCollection::ineligible(
                    vec![
                        "one other responsibility consumes the group: an ordinary dependency"
                            .to_owned(),
                    ],
                    vec!["a second consuming responsibility".to_owned()],
                )
            };

            let proposed_scope = if scope == ArchitecturalScopeClass::PackageWide {
                ProposedScope::PackageWide
            } else {
                ProposedScope::CrossResponsibility
            };

            let scenario = simulation.map(|sim| {
                let mut pres = base_preservations.clone();
                if scope == ArchitecturalScopeClass::PackageWide {
                    pres.push(RewiringPreservation::PackageWideScope);
                } else if group
                    .iter()
                    .any(|f| CONTRACT_FAMILY.contains(&f.primary_role))
                {
                    pres.push(RewiringPreservation::CrossResponsibilityContract);
                }
                if sim.effects.cycles.outcome == CycleOutcome::Unchanged {
                    pres.push(RewiringPreservation::CycleAtomicity);
                }
                let uncertainties = symbol_uncertainties(
                    facts,
                    &group,
                    &module,
                    Some(&sim.closure),
                    true,
                    !target_modules.is_empty(),
                );
                InternalRewiringScenario {
                    closure: Some(sim.closure),
                    current: current.clone(),
                    effects: sim.effects,
                    id: scenario_id(
                        InternalRewiringScenarioKind::PromotePrimitive,
                        symbol_ids.clone(),
                        scope.as_str(),
                    ),
                    kind: InternalRewiringScenarioKind::PromotePrimitive,
                    preservations: pres,
                    proposed: ProposedArrangement {
                        candidate_modules: target_modules,
                        ..ProposedArrangement::deferred(proposed_scope)
                    },
                    provenance,
                    rationale: ScenarioRationale {
                        facts: group_facts.clone(),
                        sources: vec![source],
                    },
                    subject: subject.clone(),
                    uncertainties,
                }
            });

            collection.candidate(
                source,
                InternalRewiringScenarioKind::PromotePrimitive,
                subject,
                eligibility,
                scenario,
            );
        }
    }
}
