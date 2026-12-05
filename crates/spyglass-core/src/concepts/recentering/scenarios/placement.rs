use std::collections::BTreeMap;

use rustc_hash::{FxHashMap, FxHashSet};

use crate::concepts::recentering::candidates::ConceptRecenteringPolicy;
use crate::ordering::{js_locale_compare, sorted_unique};

use super::types::{
    RecenteringScenarioEvidence, RecenteringScenarioEvidenceKind, RecenteringScenarioKind,
    ScenarioCandidateCenter, ScenarioCandidateCenterReasons, ScenarioConstraint,
    ScenarioEvidenceConfidence, ScenarioFacts, ScenarioPlacement, ScenarioResponsibility,
    ScenarioResponsibilityPlacement,
};

pub(super) fn current_placement(facts: &ScenarioFacts) -> ScenarioPlacement {
    let mut rows: BTreeMap<ScenarioResponsibility, Vec<String>> = BTreeMap::new();
    rows.insert(
        ScenarioResponsibility::SemanticContract,
        vec![facts.home.clone()],
    );

    let behavior = sorted_unique(
        facts
            .behavior
            .iter()
            .filter(|row| row.governing > 0)
            .map(|row| row.package.clone()),
    );
    if !behavior.is_empty() {
        rows.insert(ScenarioResponsibility::DomainBehavior, behavior);
    }

    let implementation = sorted_unique(
        facts.implementation_centers.iter().cloned().chain(
            facts
                .behavior
                .iter()
                .filter(|row| row.adapters > 0)
                .map(|row| row.package.clone()),
        ),
    );
    if !implementation.is_empty() {
        rows.insert(ScenarioResponsibility::Implementation, implementation);
    }

    let persistence = sorted_unique(
        facts
            .boundaries
            .iter()
            .filter(|b| b.persistence_like)
            .map(|b| b.package.clone()),
    );
    if !persistence.is_empty() {
        rows.insert(ScenarioResponsibility::Persistence, persistence);
    }

    let representation = sorted_unique(
        facts
            .representation_shares
            .iter()
            .filter(|row| row.share > 0.0)
            .map(|row| row.package.clone())
            .chain(facts.boundaries.iter().map(|b| b.package.clone())),
    );
    if !representation.is_empty() {
        rows.insert(ScenarioResponsibility::Representation, representation);
    }

    let conversion = sorted_unique(
        facts
            .boundaries
            .iter()
            .flat_map(|b| b.converter_packages.iter().cloned())
            .chain(
                facts
                    .behavior
                    .iter()
                    .filter(|row| row.conversions > 0)
                    .map(|row| row.package.clone()),
            ),
    );
    if !conversion.is_empty() {
        rows.insert(ScenarioResponsibility::Conversion, conversion);
    }

    let integration = sorted_unique(
        facts
            .behavior
            .iter()
            .filter(|row| row.governing == 0 && row.construction > 0)
            .map(|row| row.package.clone()),
    );
    if !integration.is_empty() {
        rows.insert(ScenarioResponsibility::Integration, integration);
    }

    let consumption = sorted_unique(
        facts
            .reference_shares
            .iter()
            .filter(|row| row.share > 0.0)
            .map(|row| row.package.clone()),
    );
    if !consumption.is_empty() {
        rows.insert(ScenarioResponsibility::Consumption, consumption);
    }

    ScenarioPlacement {
        responsibilities: ScenarioResponsibility::ALL
            .iter()
            .copied()
            .filter_map(|responsibility| {
                rows.remove(&responsibility)
                    .map(|packages| ScenarioResponsibilityPlacement {
                        packages,
                        responsibility,
                    })
            })
            .collect(),
        semantic_center: facts.home.clone(),
    }
}

pub(super) fn with_responsibilities(
    base: &ScenarioPlacement,
    semantic_center: &str,
    overrides: &[(ScenarioResponsibility, Vec<String>)],
) -> ScenarioPlacement {
    let mut rows: BTreeMap<ScenarioResponsibility, Vec<String>> = base
        .responsibilities
        .iter()
        .map(|row| (row.responsibility, row.packages.clone()))
        .collect();
    for (responsibility, packages) in overrides {
        rows.insert(*responsibility, sorted_unique(packages.iter().cloned()));
    }
    ScenarioPlacement {
        responsibilities: ScenarioResponsibility::ALL
            .iter()
            .copied()
            .filter_map(|responsibility| {
                rows.remove(&responsibility)
                    .filter(|packages| !packages.is_empty())
                    .map(|packages| ScenarioResponsibilityPlacement {
                        packages,
                        responsibility,
                    })
            })
            .collect(),
        semantic_center: semantic_center.to_string(),
    }
}

pub(super) fn canonical_placement(placement: &ScenarioPlacement) -> String {
    let mut parts: Vec<String> = Vec::with_capacity(1 + placement.responsibilities.len());
    parts.push(format!("semantic={}", placement.semantic_center));
    for row in &placement.responsibilities {
        let mut pkgs = row.packages.clone();
        pkgs.sort();
        parts.push(format!(
            "{}={}",
            row.responsibility.as_str(),
            pkgs.join(",")
        ));
    }
    parts.join(";")
}

pub(super) fn candidate_centers(
    facts: &ScenarioFacts,
    policy: &ConceptRecenteringPolicy,
) -> Vec<ScenarioCandidateCenter> {
    let s_policy = &policy.scenarios;
    let anchored: FxHashSet<&str> = facts.anchors.iter().map(|a| a.package.as_str()).collect();
    let mut centers: FxHashMap<String, ScenarioCandidateCenterReasons> = FxHashMap::default();

    centers.entry(facts.home.clone()).or_default().semantic = Some(true);

    for row in &facts.behavior {
        if row.governing_share >= s_policy.min_observed_center_share {
            centers.entry(row.package.clone()).or_default().behavior = Some(row.governing_share);
        }
        if row.adapters > 0 {
            let entry = centers.entry(row.package.clone()).or_default();
            entry.implementation = Some(entry.implementation.unwrap_or(0) + row.adapters);
        }
        if row.conversions > 0 {
            let entry = centers.entry(row.package.clone()).or_default();
            entry.conversion = Some(entry.conversion.unwrap_or(0) + row.conversions);
        }
    }
    for row in &facts.representation_shares {
        if row.share >= s_policy.min_observed_center_share {
            centers
                .entry(row.package.clone())
                .or_default()
                .representation = Some(row.share);
        }
    }
    for pkg in &facts.implementation_centers {
        let entry = centers.entry(pkg.clone()).or_default();
        entry.implementation = Some(entry.implementation.unwrap_or(0).max(1));
    }
    if let Some(ev) = &facts.evolution_center {
        centers.entry(ev.clone()).or_default().evolution = Some(true);
    }
    for boundary in &facts.boundaries {
        for pkg in &boundary.converter_packages {
            let entry = centers.entry(pkg.clone()).or_default();
            entry.conversion = Some(entry.conversion.unwrap_or(0) + 1);
        }
    }
    for row in &facts.supporting_families {
        if row.families.len() >= s_policy.min_supporting_families {
            centers
                .entry(row.package.clone())
                .or_default()
                .supporting_families = Some(row.families.len());
        }
    }

    let mut out: Vec<ScenarioCandidateCenter> = centers
        .into_iter()
        .map(|(pkg, reasons)| ScenarioCandidateCenter {
            anchored: anchored.contains(pkg.as_str()),
            package: pkg,
            reasons,
        })
        .collect();
    out.sort_by(|a, b| js_locale_compare(&a.package, &b.package));
    out
}

pub(super) fn confidence_of(
    kind: RecenteringScenarioKind,
    rationale: &[RecenteringScenarioEvidence],
    constraints: &[ScenarioConstraint],
) -> ScenarioEvidenceConfidence {
    if constraints
        .iter()
        .any(|c| matches!(c, ScenarioConstraint::StructuralConformanceUnknown { .. }))
    {
        return ScenarioEvidenceConfidence::Weak;
    }
    let dir = kind.direction();
    let kinds: FxHashSet<RecenteringScenarioEvidenceKind> = rationale
        .iter()
        .filter(|item| item.supports == dir)
        .map(|item| item.kind)
        .collect();
    if kinds.len() >= 3 {
        ScenarioEvidenceConfidence::Strong
    } else if kinds.len() == 2 {
        ScenarioEvidenceConfidence::Moderate
    } else {
        ScenarioEvidenceConfidence::Weak
    }
}

pub(super) fn diff_placement(
    current: &ScenarioPlacement,
    proposed: &ScenarioPlacement,
) -> (Vec<ScenarioResponsibility>, Vec<ScenarioResponsibility>) {
    let key = |placement: &ScenarioPlacement, responsibility: ScenarioResponsibility| -> String {
        placement
            .responsibilities
            .iter()
            .find(|row| row.responsibility == responsibility)
            .map(|row| row.packages.join(","))
            .unwrap_or_default()
    };
    let mut affected = Vec::new();
    let mut preserved = Vec::new();
    for &responsibility in ScenarioResponsibility::ALL {
        let before = key(current, responsibility);
        let after = key(proposed, responsibility);
        if before.is_empty() && after.is_empty() {
            continue;
        }
        if before == after {
            preserved.push(responsibility);
        } else {
            affected.push(responsibility);
        }
    }
    (affected, preserved)
}
