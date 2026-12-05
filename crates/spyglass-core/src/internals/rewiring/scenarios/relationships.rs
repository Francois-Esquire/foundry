use rustc_hash::FxHashSet;

use crate::internals::primitives::{
    ArchitecturalRoleFinding, ArchitecturalScopeClass, ConventionDimension, ModuleRoleComposition,
    PlacementColocationShape, PrimitiveModuleShape,
};
use crate::internals::responsibilities::ResponsibilityRelationship;
use crate::internals::rewiring::facts::{
    BeforeAfter, CONTRACT_FAMILY, CandidateModuleRef, CandidateSource, ConventionEffects,
    CurrentArrangement, CurrentRelationshipInfo, CycleEffects, CycleOutcome, DependencyEffects,
    InternalRewiringEffects, InternalRewiringScenario, InternalRewiringScenarioKind,
    LocalityEffects, LocalityRelation, ModuleCompositionEffects, ProposedArrangement,
    ProposedScope, ProposedSurface, ResponsibilityBoundaryEffects, RewiringFacts,
    RewiringPreservation, ScenarioProvenance, ScenarioRationale, ScenarioRelationshipRef,
    ScenarioSubject, ScenarioSubjectKind, ScenarioUncertainty, ScenarioUncertaintyReason,
    TargetEvidence, format_role_counts, role_counts, scenario_id,
};
use crate::internals::rewiring::movement::{alignment_of, dominant_role, provenance_of};
use crate::ordering::{js_locale_compare, sorted_unique_locale};

use super::ScenarioCollection;

pub fn collect_relationships<'a>(
    facts: &RewiringFacts<'a>,
    collection: &mut ScenarioCollection<'a>,
) {
    let mut relationships: Vec<&ResponsibilityRelationship> =
        facts.responsibilities.relationships.iter().collect();
    relationships.sort_by(|a, b| {
        js_locale_compare(&a.from, &b.from).then_with(|| js_locale_compare(&a.to, &b.to))
    });

    for relationship in relationships {
        collect_relationship_candidates(facts, collection, relationship);
    }
}

fn target_candidates_for(
    facts: &RewiringFacts<'_>,
    target_region: &str,
) -> Vec<CandidateModuleRef> {
    let mut found: Vec<CandidateModuleRef> = Vec::new();
    if let Some(region) = facts.region_by_id.get(target_region) {
        for module in &region.modules {
            let Some(mf) = facts.module_finding.get(module.as_str()).copied() else {
                continue;
            };
            let mut evidence: Vec<TargetEvidence> = Vec::new();
            if mf.shapes.contains(&PrimitiveModuleShape::Aggregator) {
                evidence.push(TargetEvidence::ExistingHub);
            }
            if mf.composition.roles == ModuleRoleComposition::SingleRole
                && mf
                    .composition
                    .dominant_role
                    .is_some_and(|dom| CONTRACT_FAMILY.contains(&dom.role))
            {
                evidence.push(TargetEvidence::DedicatedRoleModule);
            }
            if !evidence.is_empty() {
                found.push(CandidateModuleRef {
                    evidence,
                    module: module.clone(),
                });
            }
        }
    }
    found.sort_by(|a, b| {
        b.evidence
            .len()
            .cmp(&a.evidence.len())
            .then_with(|| js_locale_compare(&a.module, &b.module))
    });
    found.truncate(facts.policy.candidate_modules);
    found
}

fn collect_relationship_candidates<'a>(
    facts: &RewiringFacts<'a>,
    collection: &mut ScenarioCollection<'a>,
    relationship: &'a ResponsibilityRelationship,
) {
    let key = format!("{}→{}", relationship.from, relationship.to);
    let subject = ScenarioSubject {
        edges: None,
        key: key.clone(),
        kind: ScenarioSubjectKind::ResponsibilityRelationship,
        module: None,
        relationship: Some(ScenarioRelationshipRef {
            from: relationship.from.clone(),
            to: relationship.to.clone(),
        }),
        symbol_ids: None,
    };

    let mut crossing_ids: FxHashSet<&str> = FxHashSet::default();
    for source in &relationship.source_modules {
        for target in &relationship.target_modules {
            if let Some(edge) = facts.edge_between(source, target) {
                for sym in &edge.symbols {
                    if let Some(id) = sym.symbol_id.as_deref() {
                        crossing_ids.insert(id);
                    }
                }
            }
        }
    }
    let crossing_ids_sorted = sorted_unique_locale(crossing_ids);
    let crossing: Vec<&ArchitecturalRoleFinding> = crossing_ids_sorted
        .iter()
        .filter_map(|id| facts.finding_by_id.get(id.as_str()).copied())
        .collect();

    let current = CurrentArrangement {
        consumer_responsibilities: Some(vec![relationship.from.clone()]),
        relationship: Some(CurrentRelationshipInfo {
            module_edges: relationship.module_edges,
            source_modules: relationship.source_modules.len(),
            symbol_flow: relationship.symbol_flow,
            target_modules: relationship.target_modules.len(),
        }),
        responsibility: Some(relationship.to.clone()),
        roles: Some(role_counts(&crossing)),
        ..CurrentArrangement::default()
    };

    let mut edges: Vec<(&str, &str)> = Vec::new();
    for source in &relationship.source_modules {
        for target in &relationship.target_modules {
            if facts.edge_between(source, target).is_some() {
                edges.push((source.as_str(), target.as_str()));
            }
        }
    }

    let all_mods = sorted_unique_locale(
        relationship
            .source_modules
            .iter()
            .chain(relationship.target_modules.iter())
            .map(String::as_str),
    );
    let mod_refs: Vec<&str> = all_mods.iter().map(String::as_str).collect();
    let provenance = provenance_of(
        facts,
        &crossing,
        &mod_refs,
        &edges,
        &[
            Some(relationship.from.as_str()),
            Some(relationship.to.as_str()),
            Some(key.as_str()),
        ],
        &[],
    );

    let mut baseline_added = false;
    let mut ensure_baseline =
        |collection: &mut ScenarioCollection<'a>, scenario_provenance: ScenarioProvenance| {
            if baseline_added {
                return;
            }
            baseline_added = true;
            collection.push(ScenarioCollection::preserve_current(
                facts,
                subject.clone(),
                current.clone(),
                crossing.len(),
                None,
                vec![
                    RewiringPreservation::SymbolIdentity,
                    RewiringPreservation::ResponsibilityOwnership,
                ],
                scenario_provenance,
            ));
        };

    if relationship.target_modules.len() >= 2 {
        let deep = relationship.target_modules.len() >= facts.policy.surface.minimum_target_modules;
        let enough = relationship.symbol_flow >= facts.policy.surface.minimum_symbols;
        let candidates_found = target_candidates_for(facts, relationship.to.as_str());
        if deep && enough {
            ensure_baseline(collection, provenance.clone());
            let in_region_cycle = facts.responsibilities.region_cycles.iter().any(|cycle| {
                cycle.iter().any(|c| c == &relationship.from)
                    && cycle.iter().any(|c| c == &relationship.to)
            });
            let mut touched = vec![relationship.from.clone(), relationship.to.clone()];
            touched.sort();
            let role_summary = format_role_counts(&role_counts(&crossing));
            let cand_fact = if candidates_found.is_empty() {
                "no existing aggregator or contract module in the target responsibility".to_owned()
            } else {
                let mods = candidates_found
                    .iter()
                    .map(|c| c.module.as_str())
                    .collect::<Vec<_>>()
                    .join(", ");
                format!("existing surface candidates: {mods}")
            };
            let mut uncertainties: Vec<ScenarioUncertainty> = Vec::new();
            if candidates_found.is_empty() {
                uncertainties.push(ScenarioUncertainty {
                    detail:
                        "no existing module matches a surface role in the target responsibility"
                            .to_owned(),
                    reason: ScenarioUncertaintyReason::TargetModuleUnresolved,
                });
            }
            uncertainties.push(ScenarioUncertainty {
                detail: "whether the deep imports are intentional cannot be told without an internal anchor model".to_owned(),
                reason: ScenarioUncertaintyReason::InternalAnchorsUnavailable,
            });

            let scenario = InternalRewiringScenario {
                closure: None,
                current: current.clone(),
                effects: InternalRewiringEffects {
                    conventions: ConventionEffects::none(),
                    cycles: CycleEffects {
                        membership: Vec::new(),
                        outcome: if in_region_cycle {
                            CycleOutcome::Unchanged
                        } else {
                            CycleOutcome::None
                        },
                        detail: None,
                    },
                    dependencies: DependencyEffects {
                        deep_imports: Some(BeforeAfter {
                            after: 1,
                            before: relationship.target_modules.len(),
                        }),
                        edges_added: relationship.source_modules.len(),
                        edges_removed: relationship.module_edges,
                        edges_retargeted: 0,
                        modules: Vec::new(),
                    },
                    locality: LocalityEffects {
                        after: LocalityRelation::NotApplicable,
                        before: LocalityRelation::NotApplicable,
                        symbols: crossing.len(),
                    },
                    module_composition: ModuleCompositionEffects {
                        module: String::new(),
                        modules: BeforeAfter {
                            after: facts.primary_modules.len()
                                + usize::from(candidates_found.is_empty()),
                            before: facts.primary_modules.len(),
                        },
                        role_groups: BeforeAfter::same(0),
                        scope_groups: BeforeAfter::same(0),
                    },
                    responsibility_boundaries: ResponsibilityBoundaryEffects {
                        cross_edges: BeforeAfter {
                            after: relationship.source_modules.len(),
                            before: relationship.module_edges,
                        },
                        crossing_symbols: BeforeAfter::same(crossing.len()),
                        responsibilities_touched: touched,
                        unresolved_edges: BeforeAfter::same(0),
                        within_edges: BeforeAfter::same(0),
                    },
                },
                id: scenario_id(
                    InternalRewiringScenarioKind::FormalizeResponsibilitySurface,
                    [key.as_str()],
                    &format!("surface:{}", relationship.to),
                ),
                kind: InternalRewiringScenarioKind::FormalizeResponsibilitySurface,
                preservations: vec![
                    RewiringPreservation::SymbolIdentity,
                    RewiringPreservation::ResponsibilityOwnership,
                    RewiringPreservation::CrossResponsibilityContract,
                ],
                proposed: ProposedArrangement {
                    candidate_modules: candidates_found,
                    responsibility: Some(relationship.to.clone()),
                    surface: Some(ProposedSurface {
                        consumer_modules: relationship.source_modules.clone(),
                        deep_modules: relationship.target_modules.clone(),
                        responsibility: relationship.to.clone(),
                        symbol_ids: crossing.iter().map(|f| f.symbol_id.clone()).collect(),
                    }),
                    ..ProposedArrangement::deferred(ProposedScope::ResponsibilitySurface)
                },
                provenance,
                rationale: ScenarioRationale {
                    facts: vec![
                        format!(
                            "{} module edges, {} already mediated by a re-export",
                            relationship.module_edges, relationship.mediated_edges
                        ),
                        format!("crossing roles: {role_summary}"),
                        cand_fact,
                    ],
                    sources: vec![CandidateSource::DeepResponsibilityDependency],
                },
                subject: subject.clone(),
                uncertainties,
            };

            collection.candidate(
                CandidateSource::DeepResponsibilityDependency,
                InternalRewiringScenarioKind::FormalizeResponsibilitySurface,
                subject.clone(),
                ScenarioCollection::eligible(vec![
                    format!(
                        "{} modules of {} reach {} modules of {}",
                        relationship.source_modules.len(),
                        relationship.from,
                        relationship.target_modules.len(),
                        relationship.to
                    ),
                    format!("{} symbols cross", relationship.symbol_flow),
                ]),
                Some(scenario),
            );
        } else {
            let mut missing = Vec::new();
            if !deep {
                missing.push(format!(
                    "{}+ target modules",
                    facts.policy.surface.minimum_target_modules
                ));
            }
            if !enough {
                missing.push(format!(
                    "{}+ crossing symbols",
                    facts.policy.surface.minimum_symbols
                ));
            }
            collection.candidate(
                CandidateSource::DeepResponsibilityDependency,
                InternalRewiringScenarioKind::FormalizeResponsibilitySurface,
                subject.clone(),
                ScenarioCollection::ineligible(
                    vec![format!(
                        "{} target modules, {} symbols",
                        relationship.target_modules.len(),
                        relationship.symbol_flow
                    )],
                    missing,
                ),
                None,
            );
        }
    }

    let beside: Vec<&ArchitecturalRoleFinding> = crossing
        .iter()
        .copied()
        .filter(|f| {
            CONTRACT_FAMILY.contains(&f.primary_role)
                && f.placement.colocation == PlacementColocationShape::WithBehavior
                && f.declaration.responsibility.as_deref() == Some(relationship.to.as_str())
        })
        .collect();
    if beside.is_empty() {
        return;
    }

    let enough = beside.len() >= facts.policy.contract.minimum_symbols;
    let candidates_found: Vec<CandidateModuleRef> =
        target_candidates_for(facts, relationship.to.as_str())
            .into_iter()
            .filter(|c| c.evidence.contains(&TargetEvidence::DedicatedRoleModule))
            .collect();
    let contract_subject = ScenarioSubject {
        key: format!("{key}|contract"),
        ..subject
    };

    if !enough {
        collection.candidate(
            CandidateSource::ContractBesideImplementation,
            InternalRewiringScenarioKind::FormalizeCrossResponsibilityContract,
            contract_subject,
            ScenarioCollection::ineligible(
                vec![format!(
                    "{} contract-family symbol declared beside behavior",
                    beside.len()
                )],
                vec![format!(
                    "{}+ such symbols",
                    facts.policy.contract.minimum_symbols
                )],
            ),
            None,
        );
        return;
    }

    let beside_mods = sorted_unique_locale(beside.iter().map(|f| f.declaration.module.as_str()));
    let beside_mod_refs: Vec<&str> = beside_mods.iter().map(String::as_str).collect();
    let beside_edges: Vec<(&str, &str)> = edges
        .iter()
        .copied()
        .filter(|(_, t)| beside.iter().any(|f| f.declaration.module == *t))
        .collect();
    let contract_provenance = provenance_of(
        facts,
        &beside,
        &beside_mod_refs,
        &beside_edges,
        &[
            Some(relationship.from.as_str()),
            Some(relationship.to.as_str()),
            Some(key.as_str()),
        ],
        &[],
    );
    let mut contract_current = current;
    contract_current.roles = Some(role_counts(&beside));

    collection.push(ScenarioCollection::preserve_current(
        facts,
        contract_subject.clone(),
        contract_current.clone(),
        beside.len(),
        None,
        vec![
            RewiringPreservation::SymbolIdentity,
            RewiringPreservation::ResponsibilityOwnership,
            RewiringPreservation::CrossResponsibilityContract,
        ],
        contract_provenance.clone(),
    ));

    let beside_ids: FxHashSet<&str> = beside.iter().map(|f| f.symbol_id.as_str()).collect();
    let carrying: Vec<(&str, &str)> = edges
        .iter()
        .copied()
        .filter(|&(s, t)| {
            facts.edge_between(s, t).is_some_and(|edge| {
                edge.symbols.iter().any(|sym| {
                    sym.symbol_id
                        .as_deref()
                        .is_some_and(|id| beside_ids.contains(id))
                })
            })
        })
        .collect();
    let deep_targets: FxHashSet<&str> = carrying.iter().map(|&(_, t)| t).collect();

    let dom_role = dominant_role(&beside);
    let contract_conventions = alignment_of(
        facts,
        dom_role,
        ArchitecturalScopeClass::CrossResponsibility,
        ConventionDimension::Module,
        &["dedicated-role-module"],
    );

    let mut touched = vec![relationship.from.clone(), relationship.to.clone()];
    touched.sort();

    let contracts_desc = beside
        .iter()
        .map(|f| format!("{} ({})", f.name, f.primary_role.as_str()))
        .collect::<Vec<_>>()
        .join(", ");
    let cand_fact = if candidates_found.is_empty() {
        "no dedicated contract module in the owning responsibility".to_owned()
    } else {
        let mods = candidates_found
            .iter()
            .map(|c| c.module.as_str())
            .collect::<Vec<_>>()
            .join(", ");
        format!("existing contract modules: {mods}")
    };

    let mut uncertainties: Vec<ScenarioUncertainty> = Vec::new();
    if beside
        .iter()
        .any(|f| facts.package_public.contains(f.symbol_id.as_str()))
    {
        uncertainties.push(ScenarioUncertainty {
            detail: "a contract is package-public; external surface impact not evaluated"
                .to_owned(),
            reason: ScenarioUncertaintyReason::PackagePublicExternalImpact,
        });
    }
    if candidates_found.is_empty() {
        uncertainties.push(ScenarioUncertainty {
            detail: "no dedicated contract module exists in the owning responsibility".to_owned(),
            reason: ScenarioUncertaintyReason::TargetModuleUnresolved,
        });
    }

    let beside_id_list: Vec<String> = beside.iter().map(|f| f.symbol_id.clone()).collect();
    let scenario = InternalRewiringScenario {
        closure: None,
        current: contract_current,
        effects: InternalRewiringEffects {
            conventions: contract_conventions,
            cycles: CycleEffects {
                membership: Vec::new(),
                outcome: CycleOutcome::None,
                detail: None,
            },
            dependencies: DependencyEffects {
                deep_imports: Some(BeforeAfter {
                    after: 1,
                    before: deep_targets.len(),
                }),
                edges_added: 0,
                edges_removed: 0,
                edges_retargeted: carrying.len(),
                modules: Vec::new(),
            },
            locality: LocalityEffects {
                after: LocalityRelation::DeclaredInOneServingResponsibility,
                before: LocalityRelation::DeclaredInOneServingResponsibility,
                symbols: beside.len(),
            },
            module_composition: ModuleCompositionEffects {
                module: String::new(),
                modules: BeforeAfter {
                    after: facts.primary_modules.len() + usize::from(candidates_found.is_empty()),
                    before: facts.primary_modules.len(),
                },
                role_groups: BeforeAfter::same(0),
                scope_groups: BeforeAfter::same(0),
            },
            responsibility_boundaries: ResponsibilityBoundaryEffects {
                cross_edges: BeforeAfter::same(carrying.len()),
                crossing_symbols: BeforeAfter::same(beside.len()),
                responsibilities_touched: touched,
                unresolved_edges: BeforeAfter::same(0),
                within_edges: BeforeAfter::same(0),
            },
        },
        id: scenario_id(
            InternalRewiringScenarioKind::FormalizeCrossResponsibilityContract,
            beside_id_list.clone(),
            &format!("contract-surface:{}", relationship.to),
        ),
        kind: InternalRewiringScenarioKind::FormalizeCrossResponsibilityContract,
        preservations: vec![
            RewiringPreservation::SymbolIdentity,
            RewiringPreservation::ResponsibilityOwnership,
            RewiringPreservation::CrossResponsibilityContract,
        ],
        proposed: ProposedArrangement {
            candidate_modules: candidates_found,
            responsibility: Some(relationship.to.clone()),
            surface: Some(ProposedSurface {
                consumer_modules: sorted_unique_locale(carrying.iter().map(|&(s, _)| s)),
                deep_modules: beside_mods,
                responsibility: relationship.to.clone(),
                symbol_ids: beside_id_list,
            }),
            ..ProposedArrangement::deferred(ProposedScope::CrossResponsibilitySurface)
        },
        provenance: contract_provenance,
        rationale: ScenarioRationale {
            facts: vec![
                format!("contracts: {contracts_desc}"),
                format!("{} module edges carry them", carrying.len()),
                cand_fact,
            ],
            sources: vec![CandidateSource::ContractBesideImplementation],
        },
        subject: contract_subject.clone(),
        uncertainties,
    };

    let beside_decl_mod_count: FxHashSet<&str> = beside
        .iter()
        .map(|f| f.declaration.module.as_str())
        .collect();
    collection.candidate(
        CandidateSource::ContractBesideImplementation,
        InternalRewiringScenarioKind::FormalizeCrossResponsibilityContract,
        contract_subject,
        ScenarioCollection::eligible(vec![
            format!(
                "{} contract-family symbols of {} consumed by {}",
                beside.len(),
                relationship.to,
                relationship.from
            ),
            format!(
                "declared in {} modules that also export behavior",
                beside_decl_mod_count.len()
            ),
        ]),
        Some(scenario),
    );
}
