use rustc_hash::{FxHashMap, FxHashSet};

use crate::internals::primitives::{
    ArchitecturalRole, ArchitecturalRoleFinding, ArchitecturalScopeClass, ConventionDimension,
    ConventionScope, ConventionStatus, PlacementConvention,
};
use crate::internals::rewiring::facts::{
    BeforeAfter, CandidateSource, ConventionAlignment, ConventionEffects, InternalRewiringScenario,
    InternalRewiringScenarioKind, ProposedArrangement, ProposedScope, RewiringFacts,
    RewiringPreservation, ScenarioRationale, ScenarioSubject, ScenarioSubjectKind,
    format_js_number, scenario_id,
};
use crate::internals::rewiring::movement::{
    candidate_modules_for, closure_of, locality_of, no_effects, provenance_of, symbol_uncertainties,
};
use crate::ordering::{js_locale_compare, sorted_unique_locale};

use super::ScenarioCollection;

pub fn collect_conventions<'a>(facts: &RewiringFacts<'a>, collection: &mut ScenarioCollection<'a>) {
    for convention in &facts.primitives.conventions {
        visit_convention(facts, collection, convention);
    }
}

fn visit_convention<'a>(
    facts: &RewiringFacts<'a>,
    collection: &mut ScenarioCollection<'a>,
    convention: &PlacementConvention,
) {
    let scope = match convention.scope {
        ConventionScope::ModuleLocal => ArchitecturalScopeClass::ModuleLocal,
        ConventionScope::ResponsibilityLocal => ArchitecturalScopeClass::ResponsibilityLocal,
        ConventionScope::CrossResponsibility => ArchitecturalScopeClass::CrossResponsibility,
        ConventionScope::PackageWide => ArchitecturalScopeClass::PackageWide,
        ConventionScope::Unplaced => ArchitecturalScopeClass::Unplaced,
        ConventionScope::Unclear => ArchitecturalScopeClass::Unclear,
        ConventionScope::Any => return,
    };
    if convention.dimension != ConventionDimension::Module
        || convention.value != "dedicated-role-module"
        || convention.exceptions.symbols == 0
    {
        return;
    }
    let Some(group) = facts.convention_group(convention.role, scope, ConventionDimension::Module)
    else {
        return;
    };
    if group.status != ConventionStatus::Convention {
        return;
    }
    let strong = convention.support.symbols as f64
        >= facts.policy.alignment.minimum_support_ratio * convention.exceptions.symbols as f64;

    let mut by_module: FxHashMap<&'a str, Vec<&'a ArchitecturalRoleFinding>> = FxHashMap::default();
    for id in &convention.exceptions.symbol_ids {
        if let Some(&finding) = facts.finding_by_id.get(id.as_str()) {
            by_module
                .entry(finding.declaration.module.as_str())
                .or_default()
                .push(finding);
        }
    }
    let mut entries: Vec<(&'a str, Vec<&'a ArchitecturalRoleFinding>)> =
        by_module.into_iter().collect();
    entries.sort_by(|a, b| js_locale_compare(a.0, b.0));

    for (module, members) in entries {
        let Some(&first) = members.first() else {
            continue;
        };
        let subject_symbol_ids = sorted_unique_locale(members.iter().map(|f| f.symbol_id.as_str()));
        let subject = ScenarioSubject {
            edges: None,
            key: format!(
                "{module}|align:{}/{}",
                convention.role.as_str(),
                scope.as_str()
            ),
            kind: ScenarioSubjectKind::SymbolGroup,
            module: Some(module.to_owned()),
            relationship: None,
            symbol_ids: Some(subject_symbol_ids.clone()),
        };
        let declaring_region = facts.region_of(module);
        let target_region = if scope == ArchitecturalScopeClass::ResponsibilityLocal {
            first.served.as_ref().map(|s| s.responsibility.as_str())
        } else {
            None
        };
        let targets = candidate_modules_for(facts, &members, target_region, scope);
        let current = ScenarioCollection::current_of_group(facts, &members, module);
        let provenance = provenance_of(
            facts,
            &members,
            &[module],
            &[],
            &[declaring_region, target_region],
            &[convention.id.as_str()],
        );
        let reasons = vec![format!(
            "{}: {} symbols support, {} exceptions",
            convention.id, convention.support.symbols, convention.exceptions.symbols
        )];

        if !strong {
            collection.candidate(
                CandidateSource::ConventionOutlier,
                InternalRewiringScenarioKind::AlignWithConvention,
                subject,
                ScenarioCollection::ineligible(
                    reasons,
                    vec![format!(
                        "support at least {}× exceptions",
                        format_js_number(facts.policy.alignment.minimum_support_ratio)
                    )],
                ),
                None,
            );
            continue;
        }
        if collection.role_split_modules.contains(module) {
            collection.candidate(
                CandidateSource::ConventionOutlier,
                InternalRewiringScenarioKind::AlignWithConvention,
                subject,
                ScenarioCollection::ineligible(
                    reasons,
                    vec!["a module not already covered by a split-by-role scenario".to_owned()],
                ),
                None,
            );
            continue;
        }

        let mut carrying: FxHashSet<(&str, &str)> = FxHashSet::default();
        for &f in &members {
            if let Some(consumers) = facts.consumers_of.get(f.symbol_id.as_str()) {
                for c in *consumers {
                    carrying.insert((c.module.as_str(), c.via.as_deref().unwrap_or(module)));
                }
            }
        }
        let exported: Vec<&ArchitecturalRoleFinding> = facts
            .findings_by_module
            .get(module)
            .map(|list| {
                list.iter()
                    .copied()
                    .filter(|f| f.exported && f.primary_role != ArchitecturalRole::Unknown)
                    .collect()
            })
            .unwrap_or_default();
        let ids: FxHashSet<&str> = members.iter().map(|f| f.symbol_id.as_str()).collect();
        let roles_before: FxHashSet<ArchitecturalRole> =
            exported.iter().map(|f| f.primary_role).collect();
        let roles_after: FxHashSet<ArchitecturalRole> = exported
            .iter()
            .filter(|f| !ids.contains(f.symbol_id.as_str()))
            .map(|f| f.primary_role)
            .collect();

        let mut seen_ids: FxHashSet<&str> = FxHashSet::default();
        let id_vec: Vec<String> = members
            .iter()
            .filter(|f| seen_ids.insert(f.symbol_id.as_str()))
            .map(|f| f.symbol_id.clone())
            .collect();
        let closure = closure_of(facts, &id_vec, module);
        let mut effects = no_effects(
            facts,
            Some(module),
            members.len(),
            locality_of(first),
            ConventionEffects {
                alignment: ConventionAlignment::MatchesConvention,
                convention_ids: vec![convention.id.clone()],
            },
        );
        effects.dependencies.edges_retargeted = carrying.len();
        effects.module_composition.modules = BeforeAfter {
            after: facts.primary_modules.len() + usize::from(targets.is_empty()),
            before: facts.primary_modules.len(),
        };
        effects.module_composition.role_groups = BeforeAfter {
            after: roles_after.len(),
            before: roles_before.len(),
        };

        let mut base_preservations = vec![
            RewiringPreservation::ModuleIdentity,
            RewiringPreservation::SymbolIdentity,
        ];
        if declaring_region.is_some() {
            base_preservations.push(RewiringPreservation::ResponsibilityOwnership);
        }
        collection.push(ScenarioCollection::preserve_current(
            facts,
            subject.clone(),
            current.clone(),
            members.len(),
            Some(module),
            base_preservations,
            provenance.clone(),
        ));

        let mut preservations = vec![RewiringPreservation::SymbolIdentity];
        if declaring_region.is_some() {
            preservations.push(RewiringPreservation::ResponsibilityOwnership);
        }
        if members
            .iter()
            .any(|f| facts.package_public.contains(f.symbol_id.as_str()))
        {
            preservations.push(RewiringPreservation::PublicExposure);
        }

        let mut elig_reasons = reasons;
        elig_reasons.push(format!("placed in a mixed-role module: {module}"));

        let mut rationale_facts = ScenarioCollection::facts_of_group(facts, &members);
        rationale_facts.push(format!(
            "{} comparable symbols sit in dedicated {} modules; these {} sit beside other roles",
            convention.support.symbols,
            convention.role.as_str(),
            members.len()
        ));

        let uncertainties = symbol_uncertainties(
            facts,
            &members,
            module,
            Some(&closure),
            true,
            !targets.is_empty(),
        );

        let scen_id = scenario_id(
            InternalRewiringScenarioKind::AlignWithConvention,
            subject_symbol_ids,
            &convention.id,
        );
        let scenario = InternalRewiringScenario {
            closure: Some(closure),
            current,
            effects,
            id: scen_id,
            kind: InternalRewiringScenarioKind::AlignWithConvention,
            preservations,
            proposed: ProposedArrangement {
                candidate_modules: targets,
                responsibility: target_region.map(str::to_owned),
                ..ProposedArrangement::deferred(ProposedScope::DedicatedRoleModules)
            },
            provenance,
            rationale: ScenarioRationale {
                facts: rationale_facts,
                sources: vec![CandidateSource::ConventionOutlier],
            },
            subject: subject.clone(),
            uncertainties,
        };

        collection.candidate(
            CandidateSource::ConventionOutlier,
            InternalRewiringScenarioKind::AlignWithConvention,
            subject,
            ScenarioCollection::eligible(elig_reasons),
            Some(scenario),
        );
    }
}
