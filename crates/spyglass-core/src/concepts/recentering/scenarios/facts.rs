use rustc_hash::FxHashMap;

use crate::concepts::ownership::OwnershipAnchor;
use crate::concepts::recentering::candidates::{RecenteringFacts, RelatedFamilyRelation};
use crate::concepts::recentering::miscentering::{
    MiscenteredConceptFinding, MiscenteringCautionKind, governing_behavior,
};
use crate::ordering::{js_locale_compare, sorted_unique};

use super::types::{
    PackageSupportingFamilies, ScenarioAnchorInfo, ScenarioBehaviorPackage, ScenarioBoundary,
    ScenarioFacts,
};

fn is_strong_relation(relation: RelatedFamilyRelation) -> bool {
    matches!(
        relation,
        RelatedFamilyRelation::Conversion
            | RelatedFamilyRelation::NearEquivalent
            | RelatedFamilyRelation::Projection
    )
}

#[must_use]
pub fn derive_scenario_facts(
    finding: &MiscenteredConceptFinding,
    facts: &RecenteringFacts,
    anchors: &[OwnershipAnchor],
) -> ScenarioFacts {
    let governing = governing_behavior(facts);
    let total: usize = governing.iter().map(|row| row.count).sum();
    let mut rows: FxHashMap<String, ScenarioBehaviorPackage> = FxHashMap::default();
    for row in governing {
        let governing_share = if total == 0 {
            0.0
        } else {
            row.count as f64 / total as f64
        };
        rows.insert(
            row.package.clone(),
            ScenarioBehaviorPackage {
                adapters: row.adapters,
                construction: row.construction,
                conversions: row.conversions,
                governing: row.count,
                governing_share,
                package: row.package,
            },
        );
    }
    for row in &facts.behavior.by_package {
        if rows.contains_key(&row.package) || row.by_kind.construction == 0 {
            continue;
        }
        rows.insert(
            row.package.clone(),
            ScenarioBehaviorPackage {
                adapters: 0,
                construction: row.by_kind.construction,
                conversions: 0,
                governing: 0,
                governing_share: 0.0,
                package: row.package.clone(),
            },
        );
    }
    let mut behavior: Vec<ScenarioBehaviorPackage> = rows.into_values().collect();
    behavior.sort_by(|a, b| js_locale_compare(&a.package, &b.package));

    let mut supporting: FxHashMap<String, Vec<String>> = FxHashMap::default();
    let mut add_supporting = |pkg: &str, name: &str| {
        let list = supporting.entry(pkg.to_string()).or_default();
        if !list.iter().any(|item| item == name) {
            list.push(name.to_string());
        }
    };
    for related in &facts.related_families {
        if !is_strong_relation(related.relation) {
            continue;
        }
        add_supporting(&related.concept.package, &related.concept.name);
        for pkg in &related.converter_packages {
            add_supporting(pkg, &related.concept.name);
        }
    }
    let mut supporting_families: Vec<PackageSupportingFamilies> = supporting
        .into_iter()
        .map(|(pkg, mut families)| {
            families.sort();
            PackageSupportingFamilies {
                families,
                package: pkg,
            }
        })
        .collect();
    supporting_families.sort_by(|a, b| js_locale_compare(&a.package, &b.package));

    let boundaries: Vec<ScenarioBoundary> = facts
        .intent
        .representation_boundaries
        .iter()
        .filter_map(|context| {
            let concept = context.overlapping_concept.as_ref()?;
            let related = facts
                .related_families
                .iter()
                .find(|item| item.concept.id == concept.id);
            let converter_packages = sorted_unique(context.converter_packages.iter().cloned());
            let persistence_like = related
                .is_some_and(|r| r.relation == RelatedFamilyRelation::Projection)
                && !converter_packages.is_empty()
                && converter_packages.iter().all(|pkg| pkg == &concept.package);
            Some(ScenarioBoundary {
                concept: concept.clone(),
                converter_packages,
                package: concept.package.clone(),
                persistence_like,
            })
        })
        .collect();

    let home = facts.placement.seed_package.clone();
    let public_contract = facts.seed.package_public
        && facts
            .reference_shares
            .iter()
            .any(|row| row.package != home && row.share > 0.0);

    ScenarioFacts {
        anchors: anchors
            .iter()
            .map(|anchor| ScenarioAnchorInfo {
                package: anchor.target.clone(),
                reason: anchor.reason.clone(),
            })
            .collect(),
        behavior,
        boundaries,
        consumption_heavy: finding
            .cautions
            .iter()
            .any(|c| c.kind == MiscenteringCautionKind::ConsumptionHeavy),
        evolution_center: facts.placement.evolution_center.clone(),
        finding: finding.clone(),
        home,
        implementation_centers: facts.placement.implementation_centers.clone(),
        public_contract,
        reference_shares: facts.reference_shares.clone(),
        representation_shares: facts.representation_shares.clone(),
        supporting_families,
        unobserved_conformance: finding
            .cautions
            .iter()
            .any(|c| c.kind == MiscenteringCautionKind::UnobservedConformance),
    }
}
