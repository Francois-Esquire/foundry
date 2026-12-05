use std::collections::BTreeMap;

use indexmap::IndexSet;
use rustc_hash::{FxHashMap, FxHashSet};

use crate::concepts::distribution::ConceptDistributionShape;
use crate::concepts::inventory::ConceptSeedKind;
use crate::ordering::{clamp01, js_locale_compare};

use super::super::candidates::{
    MiscenteringPolicy, PackageShareEntry, RecenteringBoundaryUse, RecenteringFacts,
};
use super::types::{
    GoverningBehavior, MiscenteringEvidenceKind, MiscenteringGravityFamily, MiscenteringSignal,
    ObservedCenter,
};

pub(super) fn is_contract_kind(kind: ConceptSeedKind) -> bool {
    matches!(kind, ConceptSeedKind::Interface | ConceptSeedKind::Type)
}

pub(super) fn points_at(rows: &[PackageShareEntry], pkg: &str, min_share: f64) -> bool {
    rows.iter()
        .any(|row| row.package == pkg && row.share >= min_share)
}

fn divided(
    rows: &[PackageShareEntry],
    max_share: f64,
    min_share: f64,
    min_packages: usize,
) -> bool {
    !rows.is_empty()
        && rows.iter().all(|row| row.share < max_share)
        && rows.iter().filter(|row| row.share >= min_share).count() >= min_packages
}

fn raw_weight(policy: &MiscenteringPolicy, family: MiscenteringGravityFamily) -> f64 {
    match family {
        MiscenteringGravityFamily::BehavioralLocality => policy.weights.behavioral_locality,
        MiscenteringGravityFamily::SymbolDistribution => policy.weights.symbol_distribution,
        MiscenteringGravityFamily::ConsumerGravity => policy.weights.consumer_gravity,
    }
}

#[must_use]
pub fn governing_behavior(facts: &RecenteringFacts) -> Vec<GoverningBehavior> {
    let contract = is_contract_kind(facts.seed.kind);
    facts
        .behavior
        .by_package
        .iter()
        .filter_map(|row| {
            let adapters = if contract {
                row.by_kind.implementation
            } else {
                0
            };
            let count = row.by_kind.conversion
                + row.by_kind.return_count
                + if contract {
                    0
                } else {
                    row.by_kind.implementation
                };
            (count > 0 || adapters > 0).then(|| GoverningBehavior {
                adapters,
                construction: row.by_kind.construction,
                conversions: row.by_kind.conversion,
                count,
                package: row.package.clone(),
            })
        })
        .collect()
}

pub(super) struct GravityCenters {
    pub(super) gravity_families: Vec<MiscenteringGravityFamily>,
    pub(super) weights: BTreeMap<MiscenteringGravityFamily, f64>,
    pub(super) centers: Vec<ObservedCenter>,
    pub(super) home_gravity: f64,
    pub(super) top: Option<ObservedCenter>,
}

pub(super) fn compute_gravity_centers(
    facts: &RecenteringFacts,
    behavior_shares: &[PackageShareEntry],
    home: &str,
    anchored: &FxHashSet<&str>,
    m_policy: &MiscenteringPolicy,
) -> GravityCenters {
    let shares_for = |family: MiscenteringGravityFamily| -> &[PackageShareEntry] {
        match family {
            MiscenteringGravityFamily::BehavioralLocality => behavior_shares,
            MiscenteringGravityFamily::SymbolDistribution => &facts.representation_shares,
            MiscenteringGravityFamily::ConsumerGravity => &facts.reference_shares,
        }
    };

    let gravity_families: Vec<MiscenteringGravityFamily> = MiscenteringGravityFamily::ALL
        .iter()
        .copied()
        .filter(|&family| !shares_for(family).is_empty())
        .collect();
    let weight_total: f64 = gravity_families
        .iter()
        .map(|&family| raw_weight(m_policy, family))
        .sum();
    let mut weights: BTreeMap<MiscenteringGravityFamily, f64> = BTreeMap::new();
    for &family in &gravity_families {
        if weight_total > 0.0 {
            weights.insert(family, raw_weight(m_policy, family) / weight_total);
        }
    }

    let mut packages: IndexSet<&str> = IndexSet::new();
    packages.insert(home);
    let mut family_maps: Vec<(MiscenteringGravityFamily, FxHashMap<&str, f64>)> =
        Vec::with_capacity(gravity_families.len());
    for &family in &gravity_families {
        let rows = shares_for(family);
        let mut by_pkg: FxHashMap<&str, f64> =
            FxHashMap::with_capacity_and_hasher(rows.len(), Default::default());
        for row in rows {
            let pkg = row.package.as_str();
            packages.insert(pkg);
            by_pkg.entry(pkg).or_insert(row.share);
        }
        family_maps.push((family, by_pkg));
    }

    let mut centers: Vec<ObservedCenter> = packages
        .into_iter()
        .map(|pkg| {
            let mut per_family: BTreeMap<MiscenteringGravityFamily, f64> = BTreeMap::new();
            let mut gravity = 0.0;
            for (family, by_pkg) in &family_maps {
                let value = by_pkg.get(pkg).copied().unwrap_or(0.0);
                per_family.insert(*family, value);
                gravity += weights.get(family).copied().unwrap_or(0.0) * value;
            }
            ObservedCenter {
                anchored: anchored.contains(pkg),
                gravity,
                shares: per_family,
                target: pkg.to_string(),
            }
        })
        .collect();
    centers.sort_by(|a, b| {
        b.gravity
            .total_cmp(&a.gravity)
            .then_with(|| js_locale_compare(&a.target, &b.target))
    });

    let home_gravity = centers
        .iter()
        .find(|center| center.target == home)
        .map_or(0.0, |center| center.gravity);
    let top = centers.iter().find(|center| center.target != home).cloned();

    GravityCenters {
        gravity_families,
        weights,
        centers,
        home_gravity,
        top,
    }
}

pub(super) struct SignalDetection {
    pub(super) signal: MiscenteringSignal,
    pub(super) supporting: Vec<MiscenteringEvidenceKind>,
    pub(super) magnitude: f64,
}

pub(super) struct SignalContext<'a> {
    pub(super) facts: &'a RecenteringFacts,
    pub(super) policy: &'a MiscenteringPolicy,
    pub(super) centers: &'a [ObservedCenter],
    pub(super) top: &'a ObservedCenter,
    pub(super) home: &'a str,
    pub(super) mismatch: f64,
    pub(super) behavior_shares: &'a [PackageShareEntry],
    pub(super) dependency_shares: &'a [PackageShareEntry],
    pub(super) crossings: &'a [&'a RecenteringBoundaryUse],
    pub(super) foreign_behavior_share: f64,
    pub(super) foreign_behaviors: usize,
    pub(super) consumption_heavy: bool,
}

pub(super) fn detect_signal(ctx: &SignalContext<'_>) -> Option<SignalDetection> {
    let SignalContext {
        facts,
        policy,
        centers,
        top,
        home,
        mismatch,
        behavior_shares,
        dependency_shares,
        crossings,
        foreign_behavior_share,
        foreign_behaviors,
        consumption_heavy,
    } = *ctx;
    let min_share = policy.min_family_share;
    let evolution_center = facts.placement.evolution_center.as_deref();

    let mut top_supporters: Vec<MiscenteringEvidenceKind> = Vec::new();
    if points_at(behavior_shares, &top.target, min_share) {
        top_supporters.push(MiscenteringEvidenceKind::BehavioralLocality);
    }
    if points_at(&facts.representation_shares, &top.target, min_share) {
        top_supporters.push(MiscenteringEvidenceKind::SymbolDistribution);
    }
    if points_at(&facts.reference_shares, &top.target, min_share) {
        top_supporters.push(MiscenteringEvidenceKind::ConsumerGravity);
    }
    if points_at(dependency_shares, &top.target, min_share) {
        top_supporters.push(MiscenteringEvidenceKind::DependencyGravity);
    }
    if crossings.iter().any(|b| b.foreign_package == top.target) {
        top_supporters.push(MiscenteringEvidenceKind::BoundaryCrossing);
    }
    if evolution_center == Some(top.target.as_str()) {
        top_supporters.push(MiscenteringEvidenceKind::Ownership);
    }

    if top.gravity >= policy.external.min_alternative_gravity
        && mismatch >= policy.external.min_mismatch
        && top_supporters.len() >= policy.min_evidence_families
        && top_supporters.contains(&MiscenteringEvidenceKind::BehavioralLocality)
    {
        return Some(SignalDetection {
            signal: MiscenteringSignal::ExternalGravity,
            supporting: top_supporters,
            magnitude: clamp01(mismatch / (2.0 * policy.external.min_mismatch)),
        });
    }

    if points_at(&facts.representation_shares, home, min_share)
        && foreign_behavior_share >= policy.drift.min_foreign_share
        && foreign_behaviors >= policy.drift.min_foreign_behaviors
    {
        let mut second: Vec<MiscenteringEvidenceKind> = Vec::new();
        if !crossings.is_empty() {
            second.push(MiscenteringEvidenceKind::BoundaryCrossing);
        }
        if evolution_center.is_some_and(|e| e != home) {
            second.push(MiscenteringEvidenceKind::Ownership);
        }
        if facts
            .distribution_shapes
            .contains(&ConceptDistributionShape::ImplementationSplit)
        {
            second.push(MiscenteringEvidenceKind::ConceptDistribution);
        }
        if second.len() + 1 >= policy.min_evidence_families {
            let mut supporting = Vec::with_capacity(1 + second.len());
            supporting.push(MiscenteringEvidenceKind::BehavioralLocality);
            supporting.extend(second);
            return Some(SignalDetection {
                signal: MiscenteringSignal::BoundaryDrift,
                supporting,
                magnitude: foreign_behavior_share,
            });
        }
    }

    if !consumption_heavy
        && centers
            .iter()
            .all(|center| center.gravity < policy.split.max_top_gravity)
        && centers
            .iter()
            .filter(|center| center.gravity >= policy.split.min_share)
            .count()
            >= policy.split.min_packages
        && divided(
            behavior_shares,
            min_share,
            policy.split.min_share,
            policy.split.min_packages,
        )
    {
        let mut second: Vec<MiscenteringEvidenceKind> = Vec::new();
        if divided(
            &facts.representation_shares,
            min_share,
            policy.split.min_share,
            policy.split.min_packages,
        ) {
            second.push(MiscenteringEvidenceKind::SymbolDistribution);
        }
        if divided(
            &facts.reference_shares,
            min_share,
            policy.split.min_share,
            policy.split.min_packages,
        ) {
            second.push(MiscenteringEvidenceKind::ConsumerGravity);
        }
        if facts
            .distribution_shapes
            .contains(&ConceptDistributionShape::ReferenceDistributed)
            || facts
                .distribution_shapes
                .contains(&ConceptDistributionShape::ImplementationSplit)
        {
            second.push(MiscenteringEvidenceKind::ConceptDistribution);
        }
        if second.len() + 1 >= policy.min_evidence_families {
            let mut supporting = Vec::with_capacity(1 + second.len());
            supporting.push(MiscenteringEvidenceKind::BehavioralLocality);
            supporting.extend(second);
            let top_gravity = centers.first().map_or(0.0, |c| c.gravity);
            return Some(SignalDetection {
                signal: MiscenteringSignal::SplitGravity,
                supporting,
                magnitude: 1.0 - top_gravity,
            });
        }
    }

    None
}
