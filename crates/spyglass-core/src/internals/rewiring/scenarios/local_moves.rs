use rustc_hash::FxHashSet;

use crate::internals::primitives::{
    ArchitecturalRoleFinding, ArchitecturalScopeClass, ConventionDimension,
};
use crate::internals::rewiring::facts::{
    BeforeAfter, CandidateSource, CurrentArrangement, CurrentDependencyInfo, CycleOutcome,
    InternalRewiringScenario, InternalRewiringScenarioKind, LocalityEffects, LocalityRelation,
    ProposedArrangement, ProposedScope, RewiringFacts, RewiringPreservation, ScenarioEdgeRef,
    ScenarioProvenance, ScenarioRationale, ScenarioSubject, ScenarioSubjectKind,
    ScenarioUncertainty, scenario_id, subject_ids,
};
use crate::internals::rewiring::movement::{
    alignment_of, candidate_modules_for, dominant_role, locality_of, provenance_of,
    symbol_uncertainties,
};
use crate::internals::rewiring::simulate::{MoveSpec, simulate_symbol_move};

use super::{ScenarioCollection, single_candidate_module};

pub(super) struct LocalMoveContext<'a> {
    pub(super) first: &'a ArchitecturalRoleFinding,
    pub(super) group: &'a [&'a ArchitecturalRoleFinding],
    pub(super) target: &'a str,
    pub(super) module: &'a str,
    pub(super) declaring_region: Option<&'a str>,
    pub(super) current: &'a CurrentArrangement,
    pub(super) subject: &'a ScenarioSubject,
    pub(super) base_preservations: &'a [RewiringPreservation],
    pub(super) group_facts: &'a [String],
    pub(super) public_uncertainty: &'a [ScenarioUncertainty],
}

pub(super) fn collect_local_symbol_moves<'a, 'b>(
    facts: &RewiringFacts<'a>,
    collection: &mut ScenarioCollection<'a>,
    ctx: &LocalMoveContext<'b>,
    ensure_baseline: &mut impl FnMut(&mut ScenarioCollection<'a>, ScenarioProvenance),
) {
    let placed = ctx.first.declaration.placed;
    let kind = if placed {
        InternalRewiringScenarioKind::DemotePrimitive
    } else {
        InternalRewiringScenarioKind::ColocatePrimitive
    };
    let source = if placed {
        CandidateSource::DeclaredOutsideServedResponsibility
    } else {
        CandidateSource::DeclaredInUnresolvedModule
    };
    let target_modules = candidate_modules_for(
        facts,
        ctx.group,
        Some(ctx.target),
        ArchitecturalScopeClass::ResponsibilityLocal,
    );
    let target_module = single_candidate_module(&target_modules);
    let role = dominant_role(ctx.group);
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
    let simulation = simulate_symbol_move(
        facts,
        MoveSpec {
            group: ctx.group,
            module: ctx.module,
            target_region: Some(ctx.target),
            target_module,
            before: locality_of(ctx.first),
            after: LocalityRelation::DeclaredInServingResponsibility,
            conventions: directory.clone(),
        },
    );
    let edge_refs: Vec<(&str, &str)> = simulation
        .edges
        .iter()
        .map(|e| (e.source.as_str(), e.target.as_str()))
        .collect();
    let conv_refs: Vec<&str> = directory
        .convention_ids
        .iter()
        .map(String::as_str)
        .collect();
    let provenance = provenance_of(
        facts,
        ctx.group,
        &[ctx.module],
        &edge_refs,
        &[ctx.declaring_region, Some(ctx.target)],
        &conv_refs,
    );
    ensure_baseline(collection, provenance.clone());

    let mut pres = ctx.base_preservations.to_vec();
    if facts.is_root(ctx.module) {
        pres.push(RewiringPreservation::CompositionRole);
    }
    if simulation.effects.cycles.outcome == CycleOutcome::Unchanged {
        pres.push(RewiringPreservation::CycleAtomicity);
    }

    let uncertainties = symbol_uncertainties(
        facts,
        ctx.group,
        ctx.module,
        Some(&simulation.closure),
        true,
        !target_modules.is_empty(),
    );
    let sym_ids = ctx.subject.symbol_ids.clone().unwrap_or_default();
    let scenario_id_str = scenario_id(
        kind,
        sym_ids,
        &format!("responsibility-local:{}", ctx.target),
    );
    let has_redirect = !simulation.edges.is_empty();
    let redirect_effects = has_redirect.then(|| simulation.effects.clone());
    let redirect_targets = if has_redirect {
        target_modules.clone()
    } else {
        Vec::new()
    };
    let redirect_provenance = has_redirect.then(|| provenance.clone());
    let scenario = InternalRewiringScenario {
        closure: Some(simulation.closure),
        current: ctx.current.clone(),
        effects: simulation.effects,
        id: scenario_id_str.clone(),
        kind,
        preservations: pres,
        proposed: ProposedArrangement {
            candidate_modules: target_modules,
            responsibility: Some(ctx.target.to_owned()),
            ..ProposedArrangement::deferred(ProposedScope::ResponsibilityLocal)
        },
        provenance,
        rationale: ScenarioRationale {
            facts: ctx.group_facts.to_vec(),
            sources: vec![source],
        },
        subject: ctx.subject.clone(),
        uncertainties,
    };

    let decl_reason = if placed {
        format!("declared in {}", ctx.declaring_region.unwrap_or(""))
    } else {
        format!("declared in unresolved module {}", ctx.module)
    };
    collection.candidate(
        source,
        kind,
        ctx.subject.clone(),
        ScenarioCollection::eligible(vec![
            format!("responsibility-local scope served by {}", ctx.target),
            decl_reason,
        ]),
        Some(scenario),
    );

    if let (Some(mut redirect_effects), Some(redirect_provenance)) =
        (redirect_effects, redirect_provenance)
    {
        let redirect_subject = ScenarioSubject {
            edges: Some(
                simulation
                    .edges
                    .iter()
                    .map(|e| ScenarioEdgeRef {
                        source: e.source.clone(),
                        target: e.target.clone(),
                    })
                    .collect(),
            ),
            key: format!("{}→{}", ctx.target, ctx.module),
            kind: ScenarioSubjectKind::InternalDependency,
            module: Some(ctx.module.to_owned()),
            relationship: None,
            symbol_ids: None,
        };
        let unique_symbols: FxHashSet<&str> = simulation
            .edges
            .iter()
            .flat_map(|e| e.symbol_ids.iter().map(String::as_str))
            .collect();
        let redirect_current = CurrentArrangement {
            module: Some(ctx.module.to_owned()),
            module_status: ctx.current.module_status,
            responsibility: ctx.declaring_region.map(str::to_owned),
            dependency: Some(CurrentDependencyInfo {
                edges: simulation.edges.len(),
                symbols: unique_symbols.len(),
            }),
            ..CurrentArrangement::default()
        };
        collection.push(ScenarioCollection::preserve_current(
            facts,
            redirect_subject.clone(),
            redirect_current.clone(),
            ctx.group.len(),
            Some(ctx.module),
            vec![
                RewiringPreservation::SymbolIdentity,
                RewiringPreservation::ModuleIdentity,
            ],
            redirect_provenance.clone(),
        ));

        redirect_effects.locality = LocalityEffects {
            after: LocalityRelation::NotApplicable,
            before: LocalityRelation::NotApplicable,
            symbols: 0,
        };
        redirect_effects.module_composition.modules =
            BeforeAfter::same(facts.primary_modules.len());
        redirect_effects.module_composition.role_groups =
            BeforeAfter::same(redirect_effects.module_composition.role_groups.before);
        redirect_effects.module_composition.scope_groups =
            BeforeAfter::same(redirect_effects.module_composition.scope_groups.before);

        let redirect_id = scenario_id(
            InternalRewiringScenarioKind::RedirectInternalDependency,
            subject_ids(&redirect_subject),
            &format!("responsibility-local:{}", ctx.target),
        );
        let edge_count = simulation.edges.len();
        let edges_removed = redirect_effects.dependencies.edges_removed;
        let redirect = InternalRewiringScenario {
            closure: None,
            current: redirect_current,
            effects: redirect_effects,
            id: redirect_id,
            kind: InternalRewiringScenarioKind::RedirectInternalDependency,
            preservations: vec![RewiringPreservation::SymbolIdentity],
            proposed: ProposedArrangement {
                candidate_modules: redirect_targets,
                redirect: Some(simulation.edges),
                responsibility: Some(ctx.target.to_owned()),
                ..ProposedArrangement::deferred(ProposedScope::ResponsibilityLocal)
            },
            provenance: redirect_provenance,
            rationale: ScenarioRationale {
                facts: vec![
                    format!("follows {scenario_id_str}"),
                    format!(
                        "{edge_count} consumer edges carry the group; {edges_removed} carry nothing else"
                    ),
                ],
                sources: vec![source],
            },
            subject: redirect_subject.clone(),
            uncertainties: ctx.public_uncertainty.to_vec(),
        };
        collection.candidate(
            source,
            InternalRewiringScenarioKind::RedirectInternalDependency,
            redirect_subject,
            ScenarioCollection::eligible(vec![format!("{edge_count} consumer edges")]),
            Some(redirect),
        );
    }
}
