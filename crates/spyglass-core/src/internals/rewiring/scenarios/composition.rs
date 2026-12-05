use crate::internals::primitives::{ArchitecturalRoleFinding, ArchitecturalScopeClass};
use crate::internals::responsibilities::ResponsibilityAmbiguityReason;
use crate::internals::rewiring::facts::{
    CandidateSource, ConventionEffects, CurrentArrangement, InternalRewiringScenario,
    InternalRewiringScenarioKind, LocalityRelation, ProposedArrangement, ProposedScope,
    RewiringCompositionEvidence, RewiringFacts, RewiringPreservation, ScenarioProvenance,
    ScenarioRationale, ScenarioSubject, WIRING_ROLES, scenario_id,
};
use crate::internals::rewiring::movement::{no_effects, provenance_of};
use crate::internals::topology::InternalModuleNode;

use super::ScenarioCollection;

pub(super) struct CompositionPreservationContext<'a> {
    pub(super) composition: &'a RewiringCompositionEvidence,
    pub(super) exported: &'a [&'a ArchitecturalRoleFinding],
    pub(super) subject: &'a ScenarioSubject,
    pub(super) current: &'a CurrentArrangement,
    pub(super) module: &'a str,
    pub(super) node: Option<&'a InternalModuleNode>,
    pub(super) region: Option<&'a str>,
}

pub(super) fn collect_composition_preservation<'a, 'b>(
    facts: &RewiringFacts<'a>,
    collection: &mut ScenarioCollection<'a>,
    ctx: &CompositionPreservationContext<'b>,
    ensure_baseline: &mut impl FnMut(&mut ScenarioCollection<'a>, ScenarioProvenance),
) {
    if ctx.composition.composition_root {
        let local_ones = ctx
            .exported
            .iter()
            .filter(|f| {
                f.scope == ArchitecturalScopeClass::ResponsibilityLocal
                    && f.served.as_ref().is_some_and(|s| !s.declaration_agrees)
            })
            .count();
        let mut region_refs: Vec<Option<&str>> = vec![ctx.region];
        region_refs.extend(
            ctx.composition
                .responsibilities
                .iter()
                .map(|r| Some(r.as_str())),
        );
        let provenance = provenance_of(facts, ctx.exported, &[ctx.module], &[], &region_refs, &[]);
        ensure_baseline(collection, provenance.clone());

        let mut pres = vec![
            RewiringPreservation::ModuleIdentity,
            RewiringPreservation::CompositionRole,
            RewiringPreservation::SymbolIdentity,
        ];
        if ctx.node.and_then(|n| n.cycle.as_ref()).is_some() {
            pres.push(RewiringPreservation::CycleAtomicity);
        }

        let roles_str = ctx
            .composition
            .roles
            .iter()
            .map(|r| r.as_str())
            .collect::<Vec<_>>()
            .join(", ");
        let mut rationale_facts = ctx.composition.evidence.clone();
        rationale_facts.push(format!("roles: {roles_str}"));
        rationale_facts.push(if local_ones > 0 {
            format!(
                "{local_ones} responsibility-local declarations served elsewhere have their own scenarios"
            )
        } else {
            "no responsibility-local declarations served elsewhere".to_owned()
        });

        let scenario = InternalRewiringScenario {
            closure: None,
            current: ctx.current.clone(),
            effects: no_effects(
                facts,
                Some(ctx.module),
                ctx.exported.len(),
                LocalityRelation::NotApplicable,
                ConventionEffects::none(),
            ),
            id: scenario_id(
                InternalRewiringScenarioKind::PreserveCompositionRoot,
                [ctx.module],
                "composition-root",
            ),
            kind: InternalRewiringScenarioKind::PreserveCompositionRoot,
            preservations: pres,
            proposed: ProposedArrangement {
                responsibility: ctx.region.map(str::to_owned),
                ..ProposedArrangement::deferred(ProposedScope::Unchanged)
            },
            provenance,
            rationale: ScenarioRationale {
                facts: rationale_facts,
                sources: vec![CandidateSource::CompositionRoot],
            },
            subject: ctx.subject.clone(),
            uncertainties: Vec::new(),
        };

        collection.candidate(
            CandidateSource::CompositionRoot,
            InternalRewiringScenarioKind::PreserveCompositionRoot,
            ctx.subject.clone(),
            ScenarioCollection::eligible(ctx.composition.evidence.clone()),
            Some(scenario),
        );
    } else if ctx.composition.ambiguity == Some(ResponsibilityAmbiguityReason::WideDependent) {
        let sites = ctx.composition.wiring.total();
        let mut missing: Vec<String> = Vec::new();
        if !ctx
            .composition
            .roles
            .iter()
            .any(|r| WIRING_ROLES.contains(r))
        {
            missing.push(
                "construction, registration, orchestration, or provision across responsibilities"
                    .to_owned(),
            );
        }
        if ctx.composition.responsibilities.len()
            < facts.policy.composition_root.minimum_responsibilities
        {
            missing.push(format!(
                "{}+ responsibilities depended on",
                facts.policy.composition_root.minimum_responsibilities
            ));
        }
        if ctx.composition.exported_symbols > facts.policy.composition_root.maximum_exported_symbols
        {
            missing.push(format!(
                "at most {} exported symbols (has {})",
                facts.policy.composition_root.maximum_exported_symbols,
                ctx.composition.exported_symbols
            ));
        }
        if sites < facts.policy.composition_root.minimum_wiring_sites {
            missing.push(format!(
                "{}+ wiring sites",
                facts.policy.composition_root.minimum_wiring_sites
            ));
        }
        if ctx.composition.wired_responsibilities.len()
            < facts.policy.composition_root.minimum_wired_responsibilities
        {
            missing.push(format!(
                "wiring into {}+ responsibilities",
                facts.policy.composition_root.minimum_wired_responsibilities
            ));
        }
        let roles_str = ctx
            .composition
            .roles
            .iter()
            .map(|r| r.as_str())
            .collect::<Vec<_>>()
            .join(", ");
        collection.candidate(
            CandidateSource::WideDependent,
            InternalRewiringScenarioKind::PreserveCompositionRoot,
            ctx.subject.clone(),
            ScenarioCollection::ineligible(
                vec![format!(
                    "wide-dependent: {} responsibilities, {} exports, {sites} wiring sites, roles {roles_str}",
                    ctx.composition.responsibilities.len(),
                    ctx.composition.exported_symbols
                )],
                missing,
            ),
            None,
        );
    }
}
