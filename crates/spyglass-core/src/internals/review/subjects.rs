use std::collections::BTreeMap;

use rustc_hash::{FxHashMap, FxHashSet};

use crate::internals::rewiring::facts::{
    InternalRewiringReport, InternalRewiringScenario, RewiringCompositionEvidence,
    ScenarioSubjectKind,
};
use crate::ordering::{js_locale_compare, sorted_unique_locale};

use super::types::{
    EffectDirection, FamilyReviewDisposition, InternalReviewPolicy, ReviewDimension,
    ReviewDimensionRole, ReviewedRewiringScenario, ScenarioFamilyReview, ScenarioReviewStatus,
    SubjectArchitectureReview, SubjectComplexity, SubjectCurrentEvidence, SubjectReviewKind,
    SubjectReviewRef,
};

pub(super) fn build_subjects(
    families: &[ScenarioFamilyReview],
    scenarios: &[ReviewedRewiringScenario],
    rewiring: &InternalRewiringReport,
    policy: &InternalReviewPolicy,
) -> Vec<SubjectArchitectureReview> {
    let composition_by_module: FxHashMap<&str, &RewiringCompositionEvidence> = rewiring
        .composition
        .iter()
        .map(|c| (c.module.as_str(), c))
        .collect();
    let scenario_by_id: FxHashMap<&str, &InternalRewiringScenario> = rewiring
        .scenarios
        .iter()
        .map(|s| (s.id.as_str(), s))
        .collect();
    let mut reviewed_by_family: FxHashMap<&str, Vec<&ReviewedRewiringScenario>> =
        FxHashMap::default();
    for reviewed in scenarios {
        reviewed_by_family
            .entry(reviewed.family_id.as_str())
            .or_default()
            .push(reviewed);
    }

    struct SubjectGroup<'a> {
        kind: SubjectReviewKind,
        families: Vec<&'a ScenarioFamilyReview>,
    }

    let mut by_subject: FxHashMap<&str, SubjectGroup<'_>> = FxHashMap::default();
    for family in families {
        let (key, kind) = if family.subject.kind == ScenarioSubjectKind::ResponsibilityRelationship
        {
            (
                family.subject.key.as_str(),
                SubjectReviewKind::ResponsibilityRelationship,
            )
        } else {
            (
                family
                    .subject
                    .module
                    .as_deref()
                    .unwrap_or(family.subject.key.as_str()),
                SubjectReviewKind::Module,
            )
        };
        let entry = by_subject.entry(key).or_insert_with(|| SubjectGroup {
            kind,
            families: Vec::new(),
        });
        entry.families.push(family);
    }

    let mut out: Vec<SubjectArchitectureReview> = by_subject
        .into_iter()
        .map(|(key, entry)| {
            let reviewed: Vec<&ReviewedRewiringScenario> = entry
                .families
                .iter()
                .flat_map(|f| {
                    reviewed_by_family
                        .get(f.id.as_str())
                        .map_or(&[][..], Vec::as_slice)
                        .iter()
                        .copied()
                })
                .collect();
            let alternatives: Vec<&ReviewedRewiringScenario> = reviewed
                .iter()
                .copied()
                .filter(|r| {
                    r.status != ScenarioReviewStatus::Baseline
                        && r.status != ScenarioReviewStatus::Preservation
                })
                .collect();
            let nondominated_alts = alternatives
                .iter()
                .filter(|r| {
                    r.dominated_by.is_empty()
                        && r.status != ScenarioReviewStatus::PreservationConflict
                })
                .count();

            let mut dispositions: BTreeMap<FamilyReviewDisposition, usize> = BTreeMap::new();
            for family in &entry.families {
                *dispositions.entry(family.disposition).or_insert(0) += 1;
            }

            let mut changing: FxHashSet<ReviewDimension> = FxHashSet::default();
            for r in &alternatives {
                for d in &r.effects {
                    if d.dimension.role() == ReviewDimensionRole::Comparison
                        && d.direction != EffectDirection::Unchanged
                    {
                        changing.insert(d.dimension);
                    }
                }
            }

            let largest_closure = alternatives
                .iter()
                .filter_map(|r| r.closure)
                .max_by_key(|c| c.order_index());

            let composition = composition_by_module.get(key).copied();
            let module_scenario = entry
                .families
                .iter()
                .flat_map(|f| f.scenarios.iter())
                .filter_map(|id| scenario_by_id.get(id.as_str()).copied())
                .find(|s| s.subject.kind == ScenarioSubjectKind::Module);
            let cycle = entry
                .families
                .iter()
                .flat_map(|f| f.scenarios.iter())
                .filter_map(|id| {
                    scenario_by_id
                        .get(id.as_str())
                        .and_then(|s| s.effects.cycles.membership.first())
                })
                .next()
                .cloned();
            let scope_groups_count = module_scenario
                .and_then(|s| s.current.scope_groups.as_ref())
                .map(Vec::len);

            let unresolved_questions = sorted_unique_locale(
                alternatives
                    .iter()
                    .flat_map(|r| {
                        r.effects
                            .iter()
                            .flat_map(|d| d.conditions.iter().map(String::as_str))
                    })
                    .chain(
                        entry
                            .families
                            .iter()
                            .flat_map(|f| f.missing_evidence.iter().map(String::as_str)),
                    ),
            );

            let complexity = SubjectComplexity {
                alternatives: alternatives.len(),
                changing_dimensions: changing.len(),
                families: entry.families.len(),
                largest_closure,
                nondominated_alternatives: nondominated_alts,
                scope_groups: scope_groups_count,
                uncertain_alternatives: alternatives
                    .iter()
                    .filter(|r| r.status == ScenarioReviewStatus::Uncertain)
                    .count(),
            };
            let complex = complexity.nondominated_alternatives
                >= policy.complex_subject.minimum_nondominated_alternatives
                && complexity.changing_dimensions
                    >= policy.complex_subject.minimum_changing_dimensions;

            let current_evidence = SubjectCurrentEvidence {
                status: composition.map(|c| c.status.as_str().to_owned()),
                responsibility: composition.and_then(|c| c.responsibility.clone()),
                composition_roles: composition.map(|c| c.roles.clone()),
                composition_root: composition.map(|c| c.composition_root),
                exported_symbols: composition.map(|c| c.exported_symbols),
                scope_groups: scope_groups_count,
                cycle,
            };

            SubjectArchitectureReview {
                complex,
                complexity,
                current_evidence,
                dispositions,
                families: entry.families.iter().map(|f| f.id.clone()).collect(),
                nondominated_scenarios: sorted_unique_locale(
                    reviewed
                        .iter()
                        .filter(|r| r.dominated_by.is_empty())
                        .map(|r| r.scenario_id.as_str()),
                ),
                subject: SubjectReviewRef {
                    key: key.to_owned(),
                    kind: entry.kind,
                },
                unresolved_questions,
            }
        })
        .collect();
    out.sort_by(|a, b| js_locale_compare(&a.subject.key, &b.subject.key));
    out
}
