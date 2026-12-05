use std::collections::BTreeMap;

use rustc_hash::{FxHashMap, FxHashSet};

use crate::hash::sha256_prefix12;
use crate::internals::composition::CompositionRoleKind;
use crate::internals::primitives::{
    ArchitecturalRole, ArchitecturalRoleFinding, ArchitecturalScopeClass,
};
use crate::internals::responsibilities::{
    InternalResponsibilityReport, ResponsibilityAmbiguityReason,
};
use crate::ordering::{js_locale_compare, sorted_unique_locale};

use super::composition::ALL_COMPOSITION_ROLES;
use super::types::{
    CandidateCounts, ClosureSize, CompositionSummary, ConventionAlignment, CycleOutcome,
    EffectsSummary, FamilySummaryCounts, InternalRewiringScenario, InternalRewiringScenarioKind,
    InternalRewiringSummary, RewiringCompositionEvidence, RewiringPreservation, RoleGroup,
    ScenarioCandidate, ScenarioFamily, ScenarioSubject, ScenarioSubjectKind,
    ScenarioUncertaintyReason, ScopeGroup, WideDependentCounts,
};

#[must_use]
pub fn scenario_id<I, S>(
    kind: InternalRewiringScenarioKind,
    referenced_subject_ids: I,
    target: &str,
) -> String
where
    I: IntoIterator<Item = S>,
    S: Into<String>,
{
    let sorted_ids = sorted_unique_locale(referenced_subject_ids);
    let payload = serde_json::json!([kind.as_str(), sorted_ids, target]).to_string();
    format!("{}:{}", kind.as_str(), sha256_prefix12(payload.as_bytes()))
}

#[must_use]
pub fn subject_ids(subject: &ScenarioSubject) -> Vec<String> {
    if let Some(ids) = &subject.symbol_ids {
        return ids.clone();
    }
    if let Some(rel) = &subject.relationship {
        return vec![format!("{}→{}", rel.from, rel.to)];
    }
    if let Some(edges) = &subject.edges {
        return edges
            .iter()
            .map(|edge| format!("{}→{}", edge.source, edge.target))
            .collect();
    }
    subject
        .module
        .as_ref()
        .map_or_else(Vec::new, |m| vec![m.clone()])
}

#[must_use]
pub fn role_counts(findings: &[&ArchitecturalRoleFinding]) -> BTreeMap<ArchitecturalRole, usize> {
    let mut counts = BTreeMap::new();
    for finding in findings {
        *counts.entry(finding.primary_role).or_insert(0) += 1;
    }
    counts
}

#[must_use]
pub fn format_role_counts(counts: &BTreeMap<ArchitecturalRole, usize>) -> String {
    counts
        .iter()
        .map(|(role, count)| format!("{count} {}", role.as_str()))
        .collect::<Vec<_>>()
        .join(", ")
}

#[must_use]
pub fn scope_group_key(finding: &ArchitecturalRoleFinding) -> String {
    if finding.scope == ArchitecturalScopeClass::ResponsibilityLocal {
        let resp = finding
            .served
            .as_ref()
            .map_or("", |s| s.responsibility.as_str());
        format!("responsibility-local:{resp}")
    } else {
        finding.scope.as_str().to_owned()
    }
}

#[must_use]
pub fn scope_groups(findings: &[&ArchitecturalRoleFinding]) -> Vec<ScopeGroup> {
    let mut groups: FxHashMap<String, Vec<&ArchitecturalRoleFinding>> = FxHashMap::default();
    for &finding in findings {
        let key = scope_group_key(finding);
        groups.entry(key).or_default().push(finding);
    }
    let mut out: Vec<ScopeGroup> = groups
        .into_iter()
        .map(|(key, members)| {
            let first = members.first().copied();
            let scope = first.map_or(ArchitecturalScopeClass::Unclear, |f| f.scope);
            let responsibility = first.and_then(|f| {
                (f.scope == ArchitecturalScopeClass::ResponsibilityLocal)
                    .then(|| f.served.as_ref().map(|s| s.responsibility.clone()))
                    .flatten()
            });
            ScopeGroup {
                key,
                responsibility,
                roles: role_counts(&members),
                scope,
                symbol_ids: sorted_unique_locale(members.iter().map(|m| m.symbol_id.as_str())),
            }
        })
        .collect();
    out.sort_by(|a, b| {
        b.symbol_ids
            .len()
            .cmp(&a.symbol_ids.len())
            .then_with(|| js_locale_compare(&a.key, &b.key))
    });
    out
}

#[must_use]
pub fn role_groups(findings: &[&ArchitecturalRoleFinding]) -> Vec<RoleGroup> {
    let mut groups: FxHashMap<ArchitecturalRole, Vec<&str>> = FxHashMap::default();
    for &finding in findings {
        groups
            .entry(finding.primary_role)
            .or_default()
            .push(finding.symbol_id.as_str());
    }
    let mut out: Vec<RoleGroup> = groups
        .into_iter()
        .map(|(role, ids)| RoleGroup {
            role,
            symbol_ids: sorted_unique_locale(ids),
        })
        .collect();
    out.sort_by(|a, b| {
        b.symbol_ids
            .len()
            .cmp(&a.symbol_ids.len())
            .then_with(|| js_locale_compare(a.role.as_str(), b.role.as_str()))
    });
    out
}

#[must_use]
pub fn summarize_rewiring(
    scenarios: &[InternalRewiringScenario],
    candidates: &[ScenarioCandidate],
    families: &[ScenarioFamily],
    composition: &[RewiringCompositionEvidence],
    responsibilities: &InternalResponsibilityReport,
) -> InternalRewiringSummary {
    let mut by_kind: BTreeMap<InternalRewiringScenarioKind, usize> =
        InternalRewiringScenarioKind::ALL
            .iter()
            .copied()
            .map(|k| (k, 0))
            .collect();
    let mut by_subject_kind: BTreeMap<ScenarioSubjectKind, usize> = ScenarioSubjectKind::ALL
        .iter()
        .copied()
        .map(|k| (k, 0))
        .collect();
    let mut conventions: BTreeMap<ConventionAlignment, usize> = ConventionAlignment::ALL
        .iter()
        .copied()
        .map(|k| (k, 0))
        .collect();
    let mut cycles: BTreeMap<CycleOutcome, usize> =
        CycleOutcome::ALL.iter().copied().map(|k| (k, 0)).collect();
    let mut closures: BTreeMap<ClosureSize, usize> =
        ClosureSize::ALL.iter().copied().map(|k| (k, 0)).collect();
    let mut by_preservation: BTreeMap<RewiringPreservation, usize> = RewiringPreservation::ALL
        .iter()
        .copied()
        .map(|k| (k, 0))
        .collect();
    let mut by_uncertainty: BTreeMap<ScenarioUncertaintyReason, usize> =
        ScenarioUncertaintyReason::ALL
            .iter()
            .copied()
            .map(|k| (k, 0))
            .collect();
    let mut effects = EffectsSummary::default();

    for scenario in scenarios {
        *by_kind.entry(scenario.kind).or_insert(0) += 1;
        *by_subject_kind.entry(scenario.subject.kind).or_insert(0) += 1;
        if !scenario.kind.is_preserving() {
            *conventions
                .entry(scenario.effects.conventions.alignment)
                .or_insert(0) += 1;
            *cycles.entry(scenario.effects.cycles.outcome).or_insert(0) += 1;
        }
        if let Some(closure) = &scenario.closure {
            *closures.entry(closure.size).or_insert(0) += 1;
        }
        for &p in &scenario.preservations {
            *by_preservation.entry(p).or_insert(0) += 1;
        }
        for u in &scenario.uncertainties {
            *by_uncertainty.entry(u.reason).or_insert(0) += 1;
        }
        let cross = scenario.effects.responsibility_boundaries.cross_edges;
        if cross.after < cross.before {
            effects.cross_edges_reduced += 1;
        }
        if cross.after > cross.before {
            effects.cross_edges_increased += 1;
        }
        let unresolved = scenario.effects.responsibility_boundaries.unresolved_edges;
        if unresolved.after < unresolved.before {
            effects.unresolved_edges_reduced += 1;
        }
        if matches!(
            scenario.kind,
            InternalRewiringScenarioKind::DemotePrimitive
                | InternalRewiringScenarioKind::ColocatePrimitive
        ) {
            effects.local_declarations_moved +=
                scenario.subject.symbol_ids.as_ref().map_or(0, Vec::len);
        }
        if scenario.kind == InternalRewiringScenarioKind::PreservePackagePrimitive {
            effects.package_wide_preserved +=
                scenario.subject.symbol_ids.as_ref().map_or(0, Vec::len);
        }
    }

    let family_keys: FxHashSet<&str> = families.iter().map(|f| f.subject.key.as_str()).collect();
    let ineligible_subjects: FxHashSet<&str> = candidates
        .iter()
        .filter(|c| !c.eligibility.eligible)
        .map(|c| c.subject.key.as_str())
        .filter(|key| !family_keys.contains(key))
        .collect();

    let mut by_role: BTreeMap<String, usize> = ALL_COMPOSITION_ROLES
        .into_iter()
        .map(|r| (r.as_str().to_owned(), 0))
        .collect();
    for entry in composition {
        for &role in &entry.roles {
            *by_role.entry(role.as_str().to_owned()).or_insert(0) += 1;
        }
    }

    let wide_dependents: Vec<&str> = responsibilities
        .unresolved
        .iter()
        .filter(|u| u.reason == ResponsibilityAmbiguityReason::WideDependent)
        .map(|u| u.module.as_str())
        .collect();
    let comp_by_module: FxHashMap<&str, &RewiringCompositionEvidence> =
        composition.iter().map(|c| (c.module.as_str(), c)).collect();

    let eligible_count = candidates.iter().filter(|c| c.eligibility.eligible).count();
    let preservation_only_count = families.iter().filter(|f| f.preservation_only).count();

    InternalRewiringSummary {
        by_kind,
        by_preservation,
        by_subject_kind,
        by_uncertainty,
        candidates: CandidateCounts {
            eligible: eligible_count,
            ineligible: candidates.len() - eligible_count,
            total: candidates.len(),
        },
        closures,
        composition: CompositionSummary {
            by_role,
            modules: composition
                .iter()
                .filter(|c| c.responsibilities.len() >= 2)
                .count(),
            roots: composition.iter().filter(|c| c.composition_root).count(),
            wide_dependents: WideDependentCounts {
                roots: wide_dependents
                    .iter()
                    .filter(|&&m| comp_by_module.get(m).is_some_and(|c| c.composition_root))
                    .count(),
                total: wide_dependents.len(),
                unclear: wide_dependents
                    .iter()
                    .filter(|&&m| {
                        comp_by_module
                            .get(m)
                            .is_some_and(|c| c.roles.contains(&CompositionRoleKind::Unclear))
                    })
                    .count(),
            },
        },
        conventions,
        cycles,
        effects,
        families: FamilySummaryCounts {
            insufficient_evidence: ineligible_subjects.len(),
            preservation_only: preservation_only_count,
            total: families.len(),
            with_alternatives: families.len() - preservation_only_count,
        },
        scenarios: scenarios.len(),
    }
}
