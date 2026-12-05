use rustc_hash::{FxHashMap, FxHashSet};

use crate::concepts::recentering::scenarios::{ScenarioPlacement, ScenarioResponsibility};
use crate::ordering::js_locale_compare;

use super::plan::{leaves_responsibility, single_destination};
use super::types::{
    BehaviorImpact, ImpactCertainty, ScenarioBehaviorPlacement, ScenarioImpactFacts,
};

#[derive(Clone, Copy, PartialEq, Eq)]
enum BehaviorField {
    Governing,
    Implementation,
    Conversion,
}

pub(super) fn simulate_behavior_impact(
    facts: &ScenarioImpactFacts,
    current: &ScenarioPlacement,
    proposed: &ScenarioPlacement,
) -> BehaviorImpact {
    let mut rows: FxHashMap<String, ScenarioBehaviorPlacement> = FxHashMap::default();
    let empty_row = |pkg: &str| ScenarioBehaviorPlacement {
        conversion: Some(0),
        governing: Some(0),
        implementation: Some(0),
        package: pkg.to_string(),
        weak: 0,
    };

    for row in &facts.scenario.behavior {
        let entry = rows
            .entry(row.package.clone())
            .or_insert_with(|| empty_row(&row.package));
        entry.governing = Some(row.governing);
        entry.implementation = Some(row.adapters);
        entry.conversion = Some(row.conversions);
    }
    for row in &facts.weak_by_package {
        let entry = rows
            .entry(row.package.clone())
            .or_insert_with(|| empty_row(&row.package));
        entry.weak = row.weak;
    }

    let mut current_rows: Vec<ScenarioBehaviorPlacement> = rows.into_values().collect();
    current_rows.sort_by(|a, b| js_locale_compare(&a.package, &b.package));

    let mut predicted: FxHashMap<String, ScenarioBehaviorPlacement> = current_rows
        .iter()
        .map(|row| (row.package.clone(), row.clone()))
        .collect();
    let mut governing_relocated = 0usize;
    let mut governing_unplaced = 0usize;
    let mut adapter_unplaced = 0usize;

    let mut move_count = |from_pkg: &str,
                          count: usize,
                          responsibility: ScenarioResponsibility,
                          fields: &[BehaviorField]| {
        if count == 0 {
            return;
        }
        let moves_governing = fields.contains(&BehaviorField::Governing);
        if moves_governing {
            governing_relocated += count;
        }
        let from_row = predicted
            .entry(from_pkg.to_string())
            .or_insert_with(|| empty_row(from_pkg));
        for &field in fields {
            match field {
                BehaviorField::Governing => {
                    from_row.governing =
                        Some(from_row.governing.unwrap_or(0).saturating_sub(count));
                }
                BehaviorField::Implementation => {
                    from_row.implementation =
                        Some(from_row.implementation.unwrap_or(0).saturating_sub(count));
                }
                BehaviorField::Conversion => {
                    from_row.conversion =
                        Some(from_row.conversion.unwrap_or(0).saturating_sub(count));
                }
            }
        }
        let Some(to) = single_destination(proposed, responsibility) else {
            if moves_governing {
                governing_unplaced += count;
            } else {
                adapter_unplaced += count;
            }
            return;
        };
        let to_row = predicted
            .entry(to.to_string())
            .or_insert_with(|| empty_row(to));
        for &field in fields {
            match field {
                BehaviorField::Governing => {
                    to_row.governing = Some(to_row.governing.unwrap_or(0) + count);
                }
                BehaviorField::Implementation => {
                    to_row.implementation = Some(to_row.implementation.unwrap_or(0) + count);
                }
                BehaviorField::Conversion => {
                    to_row.conversion = Some(to_row.conversion.unwrap_or(0) + count);
                }
            }
        }
    };

    for row in &current_rows {
        let returns = row
            .governing
            .unwrap_or(0)
            .saturating_sub(row.conversion.unwrap_or(0));
        if leaves_responsibility(
            current,
            proposed,
            &row.package,
            ScenarioResponsibility::DomainBehavior,
        ) {
            move_count(
                &row.package,
                returns,
                ScenarioResponsibility::DomainBehavior,
                &[BehaviorField::Governing],
            );
        }
        if leaves_responsibility(
            current,
            proposed,
            &row.package,
            ScenarioResponsibility::Implementation,
        ) {
            move_count(
                &row.package,
                row.implementation.unwrap_or(0),
                ScenarioResponsibility::Implementation,
                &[BehaviorField::Implementation],
            );
        }
        if leaves_responsibility(
            current,
            proposed,
            &row.package,
            ScenarioResponsibility::Conversion,
        ) {
            move_count(
                &row.package,
                row.conversion.unwrap_or(0),
                ScenarioResponsibility::Conversion,
                &[BehaviorField::Governing, BehaviorField::Conversion],
            );
        }
    }

    let mut predicted_rows: Vec<ScenarioBehaviorPlacement> = predicted.into_values().collect();
    predicted_rows.sort_by(|a, b| js_locale_compare(&a.package, &b.package));

    let before: FxHashSet<&str> = current_rows
        .iter()
        .filter(|row| row.governing.unwrap_or(0) > 0)
        .map(|row| row.package.as_str())
        .collect();
    let after: FxHashSet<&str> = predicted_rows
        .iter()
        .filter(|row| row.governing.unwrap_or(0) > 0)
        .map(|row| row.package.as_str())
        .collect();

    let mut packages_added: Vec<String> = after
        .iter()
        .filter(|pkg| !before.contains(*pkg))
        .map(|pkg| (*pkg).to_string())
        .collect();
    packages_added.sort();
    let mut packages_removed: Vec<String> = before
        .iter()
        .filter(|pkg| !after.contains(*pkg))
        .map(|pkg| (*pkg).to_string())
        .collect();
    packages_removed.sort();

    let total: usize = current_rows
        .iter()
        .map(|row| row.governing.unwrap_or(0))
        .sum();
    let consumer_behavior_unaffected: usize = current_rows.iter().map(|row| row.weak).sum();

    BehaviorImpact {
        certainty: if governing_unplaced + adapter_unplaced > 0 {
            ImpactCertainty::Unknown
        } else {
            ImpactCertainty::Certain
        },
        consumer_behavior_unaffected,
        current_by_package: current_rows,
        governing_behavior_preserved: total.saturating_sub(governing_relocated) as i64,
        governing_behavior_relocated: governing_relocated,
        governing_behavior_unplaced: governing_unplaced,
        packages_added,
        packages_removed,
        predicted_by_package: predicted_rows,
    }
}

pub(super) fn holds_source_behavior(row: &ScenarioBehaviorPlacement) -> bool {
    row.governing.unwrap_or(0) > 0
        || row.implementation.unwrap_or(0) > 0
        || row.conversion.unwrap_or(0) > 0
        || row.weak > 0
}

pub(super) fn predicted_span(behavior: &BehaviorImpact) -> Vec<String> {
    let mut out: Vec<String> = behavior
        .predicted_by_package
        .iter()
        .filter(|row| holds_source_behavior(row))
        .map(|row| row.package.clone())
        .collect();
    out.sort();
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::concepts::recentering::candidates::ConceptRecenteringPolicy;
    use crate::concepts::recentering::impact::derive_scenario_impact_facts;
    use crate::concepts::recentering::miscentering::assess_miscentering;
    use crate::concepts::recentering::scenarios::{
        ScenarioBehaviorPackage, ScenarioResponsibilityPlacement,
    };

    #[test]
    fn adapter_relocations_do_not_reduce_governing_behavior_preserved() {
        let policy = ConceptRecenteringPolicy::default();
        let facts =
            super::super::super::candidates::tests::base_facts("@acme/core", "@acme/foreign");
        let finding = assess_miscentering(&facts, &[], &policy)
            .finding
            .expect("expected finding");
        let mut impact_facts = derive_scenario_impact_facts(&finding, &facts, &[]);
        impact_facts.scenario.behavior = vec![
            ScenarioBehaviorPackage {
                adapters: 0,
                construction: 0,
                conversions: 0,
                governing: 2,
                governing_share: 0.4,
                package: "@acme/core".to_string(),
            },
            ScenarioBehaviorPackage {
                adapters: 6,
                construction: 0,
                conversions: 0,
                governing: 3,
                governing_share: 0.6,
                package: "@acme/foreign".to_string(),
            },
        ];

        let current = ScenarioPlacement {
            responsibilities: vec![
                ScenarioResponsibilityPlacement {
                    packages: vec!["@acme/core".to_string(), "@acme/foreign".to_string()],
                    responsibility: ScenarioResponsibility::DomainBehavior,
                },
                ScenarioResponsibilityPlacement {
                    packages: vec!["@acme/foreign".to_string()],
                    responsibility: ScenarioResponsibility::Implementation,
                },
            ],
            semantic_center: "@acme/core".to_string(),
        };
        let proposed = ScenarioPlacement {
            responsibilities: vec![
                ScenarioResponsibilityPlacement {
                    packages: vec!["@acme/core".to_string()],
                    responsibility: ScenarioResponsibility::DomainBehavior,
                },
                ScenarioResponsibilityPlacement {
                    packages: vec!["@acme/impl".to_string()],
                    responsibility: ScenarioResponsibility::Implementation,
                },
            ],
            semantic_center: "@acme/core".to_string(),
        };

        let impact = simulate_behavior_impact(&impact_facts, &current, &proposed);
        assert!(impact.governing_behavior_preserved >= 0);
        assert_eq!(impact.governing_behavior_preserved, 2);
        assert_eq!(impact.governing_behavior_relocated, 3);
        assert_eq!(impact.governing_behavior_unplaced, 0);
        assert_eq!(impact.certainty, ImpactCertainty::Certain);

        let impl_row = impact
            .predicted_by_package
            .iter()
            .find(|row| row.package == "@acme/impl")
            .expect("predicted row for @acme/impl");
        assert_eq!(impl_row.implementation, Some(6));
        assert_eq!(impl_row.governing, Some(0));

        let core_row = impact
            .predicted_by_package
            .iter()
            .find(|row| row.package == "@acme/core")
            .expect("predicted row for @acme/core");
        assert_eq!(core_row.governing, Some(5));
    }
}
