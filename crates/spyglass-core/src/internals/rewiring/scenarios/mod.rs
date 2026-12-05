mod composition;
mod conventions;
mod indirection;
mod local_moves;
mod modules;
mod relationships;
mod responsibility_split;
mod role_splits;
mod symbols;

use std::collections::BTreeMap;

use rustc_hash::{FxHashMap, FxHashSet};

use crate::internals::locality::DeclarationPlacement;
use crate::internals::primitives::{
    ArchitecturalRoleFinding, ArchitecturalScopeClass, ScopeEvidence,
};
use crate::internals::responsibilities::ResponsibilityModuleStatus;
use crate::internals::rewiring::facts::{
    CandidateModuleRef, CandidateSource, ConventionEffects, CurrentArrangement,
    InternalRewiringScenario, InternalRewiringScenarioKind, LocalityRelation, ProposedArrangement,
    ProposedScope, RewiringFacts, RewiringPreservation, ScenarioCandidate, ScenarioEligibility,
    ScenarioProvenance, ScenarioRationale, ScenarioSubject, format_role_counts, role_counts,
    scenario_id, subject_ids,
};
use crate::internals::rewiring::movement::{local_dependencies, locality_of, no_effects};
use crate::ordering::sorted_unique_locale;

pub(super) use conventions::collect_conventions;
pub use modules::collect_modules;
pub use relationships::collect_relationships;
pub use symbols::collect_symbols;

pub(super) fn single_candidate_module(candidates: &[CandidateModuleRef]) -> Option<&str> {
    if candidates.len() == 1 {
        candidates.first().map(|c| c.module.as_str())
    } else {
        None
    }
}

pub(super) fn groups_interdepend<T>(
    facts: &RewiringFacts<'_>,
    groups: &[T],
    symbol_ids: impl Fn(&T) -> &[String],
) -> bool {
    let mut owner: FxHashMap<&str, usize> = FxHashMap::default();
    for (idx, group) in groups.iter().enumerate() {
        for id in symbol_ids(group) {
            owner.insert(id.as_str(), idx);
        }
    }
    for (idx, group) in groups.iter().enumerate() {
        for id in symbol_ids(group) {
            if local_dependencies(facts, id).iter().any(|(dep_id, _)| {
                owner
                    .get(dep_id.as_str())
                    .is_some_and(|&other| other != idx)
            }) {
                return true;
            }
        }
    }
    false
}

pub struct FamilyEntry {
    pub subject: ScenarioSubject,
    pub ids: Vec<String>,
}

pub struct SymbolGroupEntry<'a> {
    pub module: String,
    pub target: String,
    pub members: Vec<&'a ArchitecturalRoleFinding>,
}

pub struct ScenarioCollection<'a> {
    pub grouped: FxHashMap<String, SymbolGroupEntry<'a>>,
    pub role_split_modules: FxHashSet<String>,
    pub scenarios: Vec<InternalRewiringScenario>,
    pub candidates: Vec<ScenarioCandidate>,
    pub family_by_key: FxHashMap<String, FamilyEntry>,
}

impl<'a> ScenarioCollection<'a> {
    #[must_use]
    pub fn new() -> Self {
        Self {
            grouped: FxHashMap::default(),
            role_split_modules: FxHashSet::default(),
            scenarios: Vec::new(),
            candidates: Vec::new(),
            family_by_key: FxHashMap::default(),
        }
    }

    pub fn push(&mut self, scenario: InternalRewiringScenario) {
        let key = scenario.subject.key.clone();
        let id = scenario.id.clone();
        let entry = self
            .family_by_key
            .entry(key)
            .or_insert_with(|| FamilyEntry {
                subject: scenario.subject.clone(),
                ids: Vec::new(),
            });
        entry.ids.push(id);
        self.scenarios.push(scenario);
    }

    pub fn candidate(
        &mut self,
        source: CandidateSource,
        kind: InternalRewiringScenarioKind,
        subject: ScenarioSubject,
        eligibility: ScenarioEligibility,
        scenario: Option<InternalRewiringScenario>,
    ) {
        let scenario_id_opt = scenario.as_ref().map(|s| s.id.clone());
        self.candidates.push(ScenarioCandidate {
            eligibility,
            kind,
            scenario_id: scenario_id_opt,
            source,
            subject,
        });
        if let Some(s) = scenario {
            self.push(s);
        }
    }

    #[must_use]
    pub fn eligible(reasons: Vec<String>) -> ScenarioEligibility {
        ScenarioEligibility {
            eligible: true,
            missing_evidence: Vec::new(),
            reasons,
        }
    }

    #[must_use]
    pub fn ineligible(reasons: Vec<String>, missing: Vec<String>) -> ScenarioEligibility {
        ScenarioEligibility {
            eligible: false,
            missing_evidence: missing,
            reasons,
        }
    }

    pub fn visit_finding(&mut self, finding: &'a ArchitecturalRoleFinding) {
        if !finding.exported {
            return;
        }
        let target = match finding.scope {
            ArchitecturalScopeClass::ResponsibilityLocal => {
                let Some(served) = &finding.served else {
                    return;
                };
                if served.declaration_agrees {
                    return;
                }
                served.responsibility.clone()
            }
            ArchitecturalScopeClass::CrossResponsibility | ArchitecturalScopeClass::PackageWide => {
                finding.scope.as_str().to_owned()
            }
            _ => return,
        };
        let key = format!("{}|{target}", finding.declaration.module);
        let entry = self.grouped.entry(key).or_insert_with(|| SymbolGroupEntry {
            module: finding.declaration.module.clone(),
            target,
            members: Vec::new(),
        });
        entry.members.push(finding);
    }

    #[must_use]
    pub fn current_of_group(
        facts: &RewiringFacts<'_>,
        group: &[&ArchitecturalRoleFinding],
        module: &str,
    ) -> CurrentArrangement {
        let evidence = facts.module_evidence.get(module).copied();
        let mut placements: BTreeMap<DeclarationPlacement, usize> = BTreeMap::new();
        for &finding in group {
            if let Some(loc) = finding.locality {
                *placements.entry(loc.placement).or_insert(0) += 1;
            }
        }
        let first = group.first().copied();
        let consumer_modules: FxHashSet<&str> = group
            .iter()
            .flat_map(|f| {
                facts
                    .consumers_of
                    .get(f.symbol_id.as_str())
                    .copied()
                    .unwrap_or(&[])
                    .iter()
                    .map(|c| c.module.as_str())
            })
            .collect();
        let consumer_responsibilities = sorted_unique_locale(
            group
                .iter()
                .flat_map(|f| f.consumers.responsibilities.iter().map(String::as_str)),
        );
        let unresolved_consumers: usize =
            group.iter().map(|f| f.consumers.unresolved_modules).sum();

        CurrentArrangement {
            composition_roles: if facts.is_root(module) {
                Some(
                    facts
                        .composition_by_module
                        .get(module)
                        .map_or_else(Vec::new, |c| c.roles.clone()),
                )
            } else {
                None
            },
            consumer_modules: Some(consumer_modules.len()),
            consumer_responsibilities: Some(consumer_responsibilities),
            dependency: None,
            locality: first.map(locality_of),
            module: Some(module.to_owned()),
            module_status: Some(
                evidence.map_or(ResponsibilityModuleStatus::Unresolved, |e| e.status),
            ),
            placements: Some(placements),
            relationship: None,
            responsibility: evidence.and_then(|e| e.region.clone()),
            role_groups: None,
            roles: Some(role_counts(group)),
            scope: first.map(|f| f.scope),
            scope_groups: None,
            unresolved_consumers: Some(unresolved_consumers),
        }
    }

    #[must_use]
    pub fn facts_of_group(
        facts: &RewiringFacts<'_>,
        group: &[&ArchitecturalRoleFinding],
    ) -> Vec<String> {
        let Some(&first) = group.first() else {
            return Vec::new();
        };
        let consumers: FxHashSet<&str> = group
            .iter()
            .flat_map(|f| {
                facts
                    .consumers_of
                    .get(f.symbol_id.as_str())
                    .copied()
                    .unwrap_or(&[])
                    .iter()
                    .map(|c| c.module.as_str())
            })
            .collect();
        let responsibilities_served: FxHashSet<&str> = group
            .iter()
            .flat_map(|f| f.consumers.responsibilities.iter().map(String::as_str))
            .collect();
        let unresolved: usize = group.iter().map(|f| f.consumers.unresolved_modules).sum();
        let evidence = if group
            .iter()
            .all(|f| f.evidence.scope == ScopeEvidence::Complete)
        {
            "complete"
        } else {
            "partial"
        };
        let role_summary = format_role_counts(&role_counts(group));
        let unresolved_suffix = if unresolved > 0 {
            format!(" (+{unresolved} unresolved)")
        } else {
            String::new()
        };
        let resp_suffix = first
            .declaration
            .responsibility
            .as_deref()
            .map_or_else(String::new, |r| format!(" in {r}"));
        let ambig_suffix = facts
            .ambiguity_of
            .get(first.declaration.module.as_str())
            .map_or_else(String::new, |a| format!(" ({})", a.as_str()));

        vec![
            format!(
                "{} {} symbols · {role_summary}",
                group.len(),
                first.scope.as_str()
            ),
            format!(
                "{} consumer modules in {} responsibilities{unresolved_suffix} · {evidence} evidence",
                consumers.len(),
                responsibilities_served.len()
            ),
            format!(
                "declaring module {}{resp_suffix}{ambig_suffix}",
                first.declaration.status.as_str()
            ),
        ]
    }

    #[must_use]
    pub fn preserve_current(
        facts: &RewiringFacts<'_>,
        subject: ScenarioSubject,
        current: CurrentArrangement,
        symbol_count: usize,
        module: Option<&str>,
        preservations: Vec<RewiringPreservation>,
        provenance: ScenarioProvenance,
    ) -> InternalRewiringScenario {
        let locality = current.locality.unwrap_or(LocalityRelation::NotApplicable);
        let id = scenario_id(
            InternalRewiringScenarioKind::PreserveCurrent,
            subject_ids(&subject),
            "unchanged",
        );
        InternalRewiringScenario {
            closure: None,
            current,
            effects: no_effects(
                facts,
                module,
                symbol_count,
                locality,
                ConventionEffects::none(),
            ),
            id,
            kind: InternalRewiringScenarioKind::PreserveCurrent,
            preservations,
            proposed: ProposedArrangement::deferred(ProposedScope::Unchanged),
            provenance,
            rationale: ScenarioRationale {
                facts: vec!["baseline: nothing moves".to_owned()],
                sources: Vec::new(),
            },
            subject,
            uncertainties: Vec::new(),
        }
    }
}

impl Default for ScenarioCollection<'_> {
    fn default() -> Self {
        Self::new()
    }
}
