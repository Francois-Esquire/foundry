use rustc_hash::{FxHashMap, FxHashSet};

use crate::concepts::recentering::scenarios::{
    RecenteringScenario, RecenteringScenarioKind, ScenarioResponsibility, ScenarioStatus,
};
use crate::ordering::sorted_unique;

use super::plan::{Relocation, packages_of, responsibilities_of, same_set};
use super::types::{
    EvolutionImpact, HistoricalEvidenceAlignment, ImpactCertainty, ImplementationImpact,
    IntentCompatibility, IntentImpact, RepresentationImpact, ScenarioImpactFacts,
    SurfaceConsumerImpact, SurfaceConsumerImpactKind, SurfaceImpact,
};

pub(super) fn simulate_surface_impact(
    facts: &ScenarioImpactFacts,
    scenario: &RecenteringScenario,
) -> SurfaceImpact {
    let home = scenario.current.semantic_center.as_str();
    let center = scenario.proposed.semantic_center.as_str();
    let relocates = center != home;
    let mut consumers: Vec<String> = facts
        .scenario
        .reference_shares
        .iter()
        .filter(|row| row.package != home && row.share > 0.0)
        .map(|row| row.package.clone())
        .collect();
    consumers.sort();

    let public_now = if facts.seed.package_public {
        vec![home.to_string()]
    } else {
        Vec::new()
    };
    let public_next = if facts.seed.package_public {
        vec![center.to_string()]
    } else {
        Vec::new()
    };

    let mut cautions: Vec<String> = Vec::new();
    if relocates && facts.seed.package_public {
        cautions.push(
            "public contract relocation requires an exposure strategy; none is modeled".to_string(),
        );
        cautions.push("surface transition unresolved".to_string());
    }
    if scenario.kind == RecenteringScenarioKind::SplitResponsibility {
        cautions
            .push("responsibility partition may need new contract surfaces; unknown".to_string());
    }
    if scenario.kind == RecenteringScenarioKind::FormalizeRepresentationBoundary {
        cautions.push("converter surface stays where it is; no new module modeled".to_string());
    }

    let public_exposure_added = if relocates {
        public_next
            .iter()
            .filter(|pkg| pkg.as_str() != home)
            .cloned()
            .collect()
    } else {
        Vec::new()
    };
    let public_exposure_removed = if relocates {
        public_now.clone()
    } else {
        Vec::new()
    };

    SurfaceImpact {
        consumers: SurfaceConsumerImpact {
            externally_used: facts.seed.externally_used,
            impact: if relocates && !consumers.is_empty() {
                SurfaceConsumerImpactKind::Unresolved
            } else {
                SurfaceConsumerImpactKind::Unaffected
            },
            package_public: facts.seed.package_public,
            packages: consumers,
        },
        current_public_packages: public_now,
        package_public_contract_relocated: relocates && facts.seed.package_public,
        predicted_public_packages: public_next,
        public_exposure_added,
        public_exposure_removed,
        reexport_requirement: relocates.then_some(ImpactCertainty::Unknown),
        surface_cautions: cautions,
    }
}

pub(super) fn simulate_representation_impact(
    facts: &ScenarioImpactFacts,
    scenario: &RecenteringScenario,
) -> RepresentationImpact {
    let current = &scenario.current;
    let proposed = &scenario.proposed;
    let relocates = proposed.semantic_center != current.semantic_center;
    let representation_now = packages_of(current, ScenarioResponsibility::Representation).to_vec();
    let representation_next = if relocates {
        sorted_unique(
            packages_of(proposed, ScenarioResponsibility::Representation)
                .iter()
                .cloned()
                .chain(std::iter::once(proposed.semantic_center.clone())),
        )
    } else {
        packages_of(proposed, ScenarioResponsibility::Representation).to_vec()
    };
    let persistence_now = packages_of(current, ScenarioResponsibility::Persistence);
    let persistence_next = packages_of(proposed, ScenarioResponsibility::Persistence);
    let conversion_now = packages_of(current, ScenarioResponsibility::Conversion);
    let conversion_next = packages_of(proposed, ScenarioResponsibility::Conversion);

    let changed_converters = sorted_unique(
        conversion_now
            .iter()
            .filter(|pkg| !conversion_next.contains(pkg))
            .chain(
                conversion_next
                    .iter()
                    .filter(|pkg| !conversion_now.contains(pkg)),
            )
            .cloned(),
    );

    RepresentationImpact {
        certainty: if relocates {
            ImpactCertainty::Conditional
        } else {
            ImpactCertainty::Certain
        },
        converters_preserved: conversion_now
            .iter()
            .filter(|pkg| conversion_next.contains(pkg))
            .cloned()
            .collect(),
        overlap_pairs_affected: facts
            .scenario
            .boundaries
            .iter()
            .filter(|boundary| {
                boundary
                    .converter_packages
                    .iter()
                    .any(|pkg| changed_converters.contains(pkg))
            })
            .map(|boundary| boundary.concept.name.clone())
            .collect(),
        persistence_representations_preserved: persistence_now
            .iter()
            .filter(|pkg| persistence_next.contains(pkg))
            .cloned()
            .collect(),
        representation_boundaries_added: if scenario.kind
            == RecenteringScenarioKind::FormalizeRepresentationBoundary
        {
            facts
                .scenario
                .boundaries
                .iter()
                .map(|boundary| boundary.concept.name.clone())
                .collect()
        } else {
            Vec::new()
        },
        representation_boundaries_removed: Vec::new(),
        semantic_representations_current: representation_now,
        semantic_representations_predicted: representation_next,
    }
}

pub(super) fn simulate_implementation_impact(
    scenario: &RecenteringScenario,
) -> ImplementationImpact {
    let now = packages_of(&scenario.current, ScenarioResponsibility::Implementation);
    let next = packages_of(&scenario.proposed, ScenarioResponsibility::Implementation);
    ImplementationImpact {
        current_centers: now.to_vec(),
        parallel_implementation_preserved: now.len() >= 2 && same_set(now, next),
        predicted_centers: next.to_vec(),
        preserved_implementations: now
            .iter()
            .filter(|pkg| next.contains(pkg))
            .cloned()
            .collect(),
        relocated_implementation_responsibility: now
            .iter()
            .filter(|pkg| !next.contains(pkg))
            .cloned()
            .collect(),
    }
}

pub(super) fn simulate_evolution_impact(
    facts: &ScenarioImpactFacts,
    moves: &FxHashMap<String, Relocation>,
) -> EvolutionImpact {
    fn placed<'a>(
        moves: &'a FxHashMap<String, Relocation>,
        module: &str,
        pkg: &'a str,
    ) -> Option<&'a str> {
        match moves.get(module) {
            None => Some(pkg),
            Some(mov) => mov.to.as_deref(),
        }
    }
    let mut preserved = 0usize;
    let mut co_located = 0usize;
    let mut still_cross = 0usize;
    let mut unknown = 0usize;
    let mut newly_cross = 0usize;
    let mut coupled_moved: FxHashSet<&str> = FxHashSet::default();

    for pair in &facts.couplings {
        let left_moved = moves.contains_key(&pair.left);
        let right_moved = moves.contains_key(&pair.right);
        if !left_moved && !right_moved {
            preserved += 1;
            continue;
        }
        if left_moved {
            coupled_moved.insert(pair.left.as_str());
        }
        if right_moved {
            coupled_moved.insert(pair.right.as_str());
        }
        let left = placed(moves, &pair.left, &pair.left_package);
        let right = placed(moves, &pair.right, &pair.right_package);
        match (left, right) {
            (None, _) | (_, None) => unknown += 1,
            (Some(l), Some(r)) if l == r => {
                if pair.left_package == pair.right_package {
                    preserved += 1;
                } else {
                    co_located += 1;
                }
            }
            (Some(_), Some(_)) => {
                still_cross += 1;
                if pair.left_package == pair.right_package {
                    newly_cross += 1;
                }
            }
        }
    }

    let hotspots: FxHashSet<&str> = facts.hotspot_modules.iter().map(String::as_str).collect();
    let affected_pairs = co_located + still_cross + unknown;
    let alignment = if facts.history_available {
        if affected_pairs == 0 {
            HistoricalEvidenceAlignment::Unchanged
        } else if co_located > 0 && newly_cross == 0 && unknown == 0 {
            HistoricalEvidenceAlignment::Improves
        } else {
            HistoricalEvidenceAlignment::Mixed
        }
    } else {
        HistoricalEvidenceAlignment::Unknown
    };

    EvolutionImpact {
        coupling_relationships_co_located: co_located,
        coupling_relationships_preserved: preserved,
        coupling_relationships_still_cross_boundary: still_cross,
        coupling_relationships_unknown: unknown,
        historical_evidence_alignment: alignment,
        historically_coupled_files_affected: coupled_moved.len(),
        hotspot_behavior_relocated: moves
            .keys()
            .filter(|module| hotspots.contains(module.as_str()))
            .count(),
    }
}

pub(super) fn simulate_intent_impact(
    facts: &ScenarioImpactFacts,
    scenario: &RecenteringScenario,
) -> IntentImpact {
    let current = &scenario.current;
    let proposed = &scenario.proposed;
    let home = current.semantic_center.as_str();
    let mut preserved: Vec<String> = Vec::new();
    let mut violated: Vec<String> = Vec::new();
    let mut added: Vec<String> = Vec::new();
    let mut removed: Vec<String> = Vec::new();

    for anchor in &facts.scenario.anchors {
        let pkg = anchor.package.as_str();
        let before = responsibilities_of(current, pkg);
        let after = responsibilities_of(proposed, pkg);
        if before.is_empty() && after.is_empty() {
            continue;
        }
        if pkg == home && proposed.semantic_center != home {
            violated.push(pkg.to_string());
        }
        for resp in &before {
            if !after.contains(resp) {
                removed.push(format!("{pkg}: {}", resp.as_str()));
            }
        }
        for resp in &after {
            if !before.contains(resp) {
                added.push(format!("{pkg}: {}", resp.as_str()));
            }
        }
        if before == after {
            preserved.push(pkg.to_string());
        }
    }

    added.sort();
    removed.sort();
    preserved.sort();
    violated.sort();

    let mut public_changes: Vec<String> = Vec::new();
    if proposed.semantic_center != home && facts.seed.package_public {
        public_changes.push(format!(
            "package-public contract leaves {home} for {}",
            proposed.semantic_center
        ));
    }

    let compatibility = if scenario.status == ScenarioStatus::Blocked || !violated.is_empty() {
        IntentCompatibility::Incompatible
    } else if !added.is_empty() || !removed.is_empty() {
        IntentCompatibility::Constrained
    } else {
        IntentCompatibility::Compatible
    };

    IntentImpact {
        anchored_responsibilities_added: added,
        anchored_responsibilities_removed: removed,
        anchors_preserved: preserved,
        anchors_violated: violated,
        compatibility,
        public_boundary_changes: public_changes,
    }
}
