use crate::internals::composition::CompositionRoleKind;
use crate::internals::primitives::{
    ArchitecturalRole, ArchitecturalRoleFinding, ArchitecturalScopeClass, ModuleScopeComposition,
    PrimitiveModuleFinding,
};
use crate::internals::rewiring::facts::{
    CandidateSource, CurrentArrangement, InternalRewiringScenarioKind, RewiringFacts,
    RewiringPreservation, ScenarioProvenance, ScenarioSubject, ScenarioSubjectKind, ScopeGroup,
    role_counts, role_groups, scope_groups,
};

use super::ScenarioCollection;
use super::composition::{CompositionPreservationContext, collect_composition_preservation};
use super::indirection::{IndirectionContext, collect_indirection_candidate};
use super::responsibility_split::{
    ResponsibilitySplitContext, SplitVariant, simulate_responsibility_split,
};
use super::role_splits::{RoleSplitContext, collect_role_splits};

pub fn collect_modules<'a>(facts: &RewiringFacts<'a>, collection: &mut ScenarioCollection<'a>) {
    for finding in &facts.primitives.modules {
        collect_module_candidates(facts, collection, finding);
    }
}

fn collect_module_candidates<'a>(
    facts: &RewiringFacts<'a>,
    collection: &mut ScenarioCollection<'a>,
    finding: &'a PrimitiveModuleFinding,
) {
    let module = finding.module.as_str();
    let all: Vec<&ArchitecturalRoleFinding> = facts
        .findings_by_module
        .get(module)
        .cloned()
        .unwrap_or_default();
    let exported: Vec<&ArchitecturalRoleFinding> =
        all.iter().copied().filter(|f| f.exported).collect();
    let subject = ScenarioSubject {
        edges: None,
        key: module.to_owned(),
        kind: ScenarioSubjectKind::Module,
        module: Some(module.to_owned()),
        relationship: None,
        symbol_ids: None,
    };
    let region = facts.region_of(module);
    let groups = scope_groups(&exported);
    let known_exported: Vec<&ArchitecturalRoleFinding> = exported
        .iter()
        .copied()
        .filter(|f| f.primary_role != ArchitecturalRole::Unknown)
        .collect();
    let role_list = role_groups(&known_exported);
    let current = CurrentArrangement {
        composition_roles: facts
            .composition_by_module
            .get(module)
            .map(|c| c.roles.clone()),
        module: Some(module.to_owned()),
        module_status: Some(finding.status),
        responsibility: region.map(str::to_owned),
        role_groups: Some(role_list.clone()),
        roles: Some(role_counts(&exported)),
        scope_groups: Some(groups.clone()),
        ..CurrentArrangement::default()
    };
    let node = facts.module_node.get(module).copied();
    let mut baseline_added = false;
    let mut ensure_baseline = |collection: &mut ScenarioCollection<'a>,
                               provenance: ScenarioProvenance| {
        if baseline_added {
            return;
        }
        baseline_added = true;
        let mut pres = vec![
            RewiringPreservation::ModuleIdentity,
            RewiringPreservation::SymbolIdentity,
        ];
        if region.is_some() {
            pres.push(RewiringPreservation::ResponsibilityOwnership);
        }
        if facts.is_root(module) {
            pres.push(RewiringPreservation::CompositionRole);
        }
        let baseline = ScenarioCollection::preserve_current(
            facts,
            subject.clone(),
            current.clone(),
            exported.len(),
            Some(module),
            pres,
            provenance,
        );
        collection.push(baseline);
    };

    if finding.composition.scopes == ModuleScopeComposition::MixedScope {
        let local_groups: Vec<ScopeGroup> = groups
            .iter()
            .filter(|g| g.scope == ArchitecturalScopeClass::ResponsibilityLocal)
            .cloned()
            .collect();
        let qualifying: Vec<ScopeGroup> = local_groups
            .iter()
            .filter(|g| g.symbol_ids.len() >= facts.policy.split.minimum_group_symbols)
            .cloned()
            .collect();
        if qualifying.is_empty() {
            let largest = local_groups.first().map_or(0, |g| g.symbol_ids.len());
            collection.candidate(
                CandidateSource::MixedScope,
                InternalRewiringScenarioKind::SplitModuleByResponsibility,
                subject.clone(),
                ScenarioCollection::ineligible(
                    vec![format!(
                        "{} responsibility-local groups, largest {largest} symbols",
                        local_groups.len()
                    )],
                    vec![format!(
                        "a responsibility-local group of {}+ symbols",
                        facts.policy.split.minimum_group_symbols
                    )],
                ),
                None,
            );
        } else {
            let strongest = qualifying[0].clone();
            let split_ctx = ResponsibilitySplitContext {
                module,
                node,
                finding,
                exported: &exported,
                all_groups: &groups,
                local_groups: &local_groups,
                role_list: &role_list,
                current: &current,
                subject: &subject,
                region,
            };
            let partial = simulate_responsibility_split(
                facts,
                &split_ctx,
                &[strongest],
                SplitVariant::Partial,
            );
            ensure_baseline(collection, partial.provenance.clone());
            collection.candidate(
                CandidateSource::MixedScope,
                InternalRewiringScenarioKind::SplitModuleByResponsibility,
                subject.clone(),
                ScenarioCollection::eligible(vec![
                    format!("mixed-scope: {} scope groups", groups.len()),
                    format!(
                        "{} responsibility-local groups at or above {} symbols",
                        qualifying.len(),
                        facts.policy.split.minimum_group_symbols
                    ),
                ]),
                Some(partial),
            );
            if qualifying.len() > 1 {
                let full = simulate_responsibility_split(
                    facts,
                    &split_ctx,
                    &qualifying,
                    SplitVariant::Full,
                );
                collection.push(full);
            }
        }
    }

    let role_ctx = RoleSplitContext {
        finding,
        groups: &groups,
        role_list: &role_list,
        module,
        subject: &subject,
        current: &current,
        node,
        region,
        exported: &exported,
    };
    collect_role_splits(facts, collection, &role_ctx, &mut ensure_baseline);

    if let Some(composition) = facts.composition_by_module.get(module) {
        collect_composition_preservation(
            facts,
            collection,
            &CompositionPreservationContext {
                composition,
                exported: &exported,
                subject: &subject,
                current: &current,
                module,
                node,
                region,
            },
            &mut ensure_baseline,
        );
    }

    if let Some(n) = node {
        let thin = n.fan_in == 1 && n.fan_out >= 1 && n.cycle.is_none();
        let consumer_of_thin = facts
            .edges_by_target
            .get(module)
            .and_then(|v| v.first())
            .map(|e| e.source.as_str())
            .unwrap_or("");
        let is_self_agg = facts
            .composition_by_module
            .get(module)
            .is_some_and(|c| c.roles.contains(&CompositionRoleKind::Aggregation));
        let is_consumer_agg = facts
            .composition_by_module
            .get(consumer_of_thin)
            .is_some_and(|c| c.roles.contains(&CompositionRoleKind::Aggregation));
        if thin && !is_self_agg && !is_consumer_agg {
            collect_indirection_candidate(
                facts,
                collection,
                &IndirectionContext {
                    consumer: consumer_of_thin,
                    module,
                    node: n,
                    all: &all,
                    subject: &subject,
                    region,
                    current: &current,
                    role_list: &role_list,
                    groups: &groups,
                },
                &mut ensure_baseline,
            );
        }
    }
}
