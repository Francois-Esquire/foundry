use std::collections::BTreeMap;

use indexmap::IndexSet;
use rustc_hash::FxHashMap;

use crate::concepts::distribution::ConceptPackagePresence;
use crate::discovery::FileKind;
use crate::ordering::{js_locale_compare, share};

use super::types::{
    BehaviorKindCounts, ConceptBehaviorPackageSummary, ConceptEvolutionEvidence,
    ConceptOwnershipAnalysis, ConceptOwnershipCandidate, ConceptOwnershipCenter,
    ConceptOwnershipParticipation, ConceptOwnershipPolicy, ConceptOwnershipTension,
    ConceptOwnershipTensionKind, OwnershipAlignment, OwnershipCaution, OwnershipCautionKind,
    OwnershipDimension, OwnershipEvidence, OwnershipEvidenceValue, OwnershipFacts, OwnershipRole,
};

struct PackageRow<'a> {
    behaviors: usize,
    contract: usize,
    conversions: usize,
    evolution: Option<&'a ConceptEvolutionEvidence>,
    implementations: usize,
    package: String,
    references: usize,
    representations: usize,
    seed: bool,
    source_contract: usize,
    source_representations: usize,
}

fn leader<'a, 'b, F>(
    rows: &'a [PackageRow<'b>],
    value: F,
    prefer: &str,
) -> Option<&'a PackageRow<'b>>
where
    F: Fn(&PackageRow<'b>) -> usize,
{
    let mut best: Option<&'a PackageRow<'b>> = None;
    for row in rows {
        let v = value(row);
        if v == 0 {
            continue;
        }
        match best {
            None => best = Some(row),
            Some(current) => {
                let cv = value(current);
                if v > cv
                    || (v == cv
                        && (row.package.as_str() == prefer
                            || (current.package.as_str() != prefer
                                && row.package < current.package)))
                {
                    best = Some(row);
                }
            }
        }
    }
    best
}

fn sum_file_kinds(counts: &BTreeMap<FileKind, usize>, allowed: &[FileKind]) -> usize {
    allowed
        .iter()
        .map(|kind| counts.get(kind).copied().unwrap_or(0))
        .sum()
}

fn sum_contract_kinds(
    counts: &BTreeMap<FileKind, BehaviorKindCounts>,
    allowed: &[FileKind],
) -> usize {
    allowed
        .iter()
        .map(|kind| counts.get(kind).map_or(0, |c| c.contract))
        .sum()
}

fn build_package_rows<'a>(
    facts: &'a OwnershipFacts,
    policy: &ConceptOwnershipPolicy,
) -> Vec<PackageRow<'a>> {
    let seed = facts.concept.package.as_str();
    let behavior_by_package: FxHashMap<&str, &ConceptBehaviorPackageSummary> = facts
        .behavior
        .by_package
        .iter()
        .map(|row| (row.package.as_str(), row))
        .collect();
    let rep_kinds_by_package: FxHashMap<&str, &BTreeMap<FileKind, usize>> = facts
        .representation_kinds
        .iter()
        .map(|row| (row.package.as_str(), &row.kinds))
        .collect();
    let conversions_by_package: FxHashMap<&str, usize> = facts
        .conversions
        .iter()
        .map(|row| (row.package.as_str(), row.count))
        .collect();
    let evolution_by_package: FxHashMap<&str, &ConceptEvolutionEvidence> = facts
        .evolution
        .as_deref()
        .unwrap_or(&[])
        .iter()
        .map(|row| (row.package.as_str(), row))
        .collect();
    let presence_by_package: FxHashMap<&str, &ConceptPackagePresence> = facts
        .packages
        .iter()
        .map(|row| (row.package.as_str(), row))
        .collect();

    let mut names: IndexSet<&str> = IndexSet::new();
    names.insert(seed);
    for row in &facts.packages {
        names.insert(row.package.as_str());
    }
    for row in &facts.behavior.by_package {
        names.insert(row.package.as_str());
    }
    for row in &facts.conversions {
        names.insert(row.package.as_str());
    }

    names
        .into_iter()
        .map(|name| {
            let presence = presence_by_package.get(name).copied();
            let behavior = behavior_by_package.get(name).copied();
            let behaviors = behavior.map_or(0, |b| b.contract + b.implementation);
            let source_contract = behavior.map_or(0, |b| {
                sum_contract_kinds(&b.kinds, &policy.behavior_center_file_kinds)
            });
            let source_representations = rep_kinds_by_package.get(name).map_or(0, |kinds| {
                sum_file_kinds(kinds, &policy.representation_center_file_kinds)
            });
            PackageRow {
                behaviors,
                contract: behavior.map_or(0, |b| b.contract),
                conversions: conversions_by_package.get(name).copied().unwrap_or(0),
                evolution: evolution_by_package.get(name).copied(),
                implementations: presence.map_or(0, |p| p.implementations),
                package: name.to_string(),
                references: presence.map_or(0, |p| p.references),
                representations: presence.map_or(0, |p| p.representations),
                seed: name == seed,
                source_contract,
                source_representations,
            }
        })
        .collect()
}

fn compute_centers_and_tensions(
    facts: &OwnershipFacts,
    policy: &ConceptOwnershipPolicy,
    rows: &[PackageRow<'_>],
    source_representation_total: usize,
    source_contract_total: usize,
) -> (ConceptOwnershipCenter, Vec<ConceptOwnershipTension>) {
    let seed = facts.concept.package.as_str();
    let mut center = ConceptOwnershipCenter::default();
    let mut tensions: Vec<ConceptOwnershipTension> = Vec::new();

    center.semantic = Some(seed.to_string());
    let mut impl_packages: Vec<String> = rows
        .iter()
        .filter(|r| r.implementations > 0)
        .map(|r| r.package.clone())
        .collect();
    impl_packages.sort();
    center.implementations = impl_packages;

    let representation = leader(rows, |r| r.source_representations, seed);
    if let Some(rep) = representation
        && source_representation_total >= policy.representation_center_min_representations
        && share(rep.source_representations, source_representation_total)
            >= policy.representation_center_min_share
    {
        center.representation = Some(rep.package.clone());
    }

    let usage = leader(rows, |r| r.references, seed);
    if let Some(u) = usage
        && facts.reference_total >= policy.usage_center_min_references
        && share(u.references, facts.reference_total) >= policy.usage_center_min_share
    {
        center.usage = Some(u.package.clone());
    }

    let behavior = leader(rows, |r| r.source_contract, seed);
    if let Some(b) = behavior
        && source_contract_total >= policy.behavior_center_min_behaviors
        && share(b.source_contract, source_contract_total) >= policy.behavior_center_min_share
    {
        center.behavior = Some(b.package.clone());
    }

    let evolution = leader(rows, |r| r.evolution.map_or(0, |e| e.support), seed);
    if let Some(ev_row) = evolution
        && let Some(ev) = ev_row.evolution
        && ev.support >= policy.evolution_center_min_historical_support
    {
        center.evolution = Some(ev_row.package.clone());
    }

    if let Some(rep) = representation
        && center
            .representation
            .as_deref()
            .is_some_and(|pkg| pkg != seed)
        && source_representation_total >= policy.tensions_min_representations
        && share(rep.source_representations, source_representation_total)
            >= policy.tensions_min_share
    {
        tensions.push(ConceptOwnershipTension {
            kind: ConceptOwnershipTensionKind::SeedVsRepresentation,
            observed_package: rep.package.clone(),
            seed_package: seed.to_string(),
            value: share(rep.source_representations, source_representation_total),
        });
    }

    if let Some(beh) = behavior
        && center.behavior.as_deref().is_some_and(|pkg| pkg != seed)
        && source_contract_total >= policy.tensions_min_behaviors
        && share(beh.source_contract, source_contract_total) >= policy.tensions_min_share
    {
        tensions.push(ConceptOwnershipTension {
            kind: ConceptOwnershipTensionKind::SeedVsBehavior,
            observed_package: beh.package.clone(),
            seed_package: seed.to_string(),
            value: share(beh.source_contract, source_contract_total),
        });
    }

    if let Some(ev_row) = evolution
        && let Some(ev) = ev_row.evolution
        && center.evolution.as_deref().is_some_and(|pkg| pkg != seed)
    {
        tensions.push(ConceptOwnershipTension {
            kind: ConceptOwnershipTensionKind::SeedVsEvolution,
            observed_package: ev_row.package.clone(),
            seed_package: seed.to_string(),
            value: ev.support as f64,
        });
    }

    if let Some(u) = usage
        && center.usage.as_deref().is_some_and(|pkg| pkg != seed)
    {
        tensions.push(ConceptOwnershipTension {
            kind: ConceptOwnershipTensionKind::UsageVsSemanticCenter,
            observed_package: u.package.clone(),
            seed_package: seed.to_string(),
            value: share(u.references, facts.reference_total),
        });
    }

    if facts.anchor.is_some() {
        let mut converging: BTreeMap<String, usize> = BTreeMap::new();
        for tension in &tensions {
            if tension.kind.is_seed_vs() {
                *converging
                    .entry(tension.observed_package.clone())
                    .or_insert(0) += 1;
            }
        }
        let mut ranked: Vec<(String, usize)> = converging
            .into_iter()
            .filter(|(_, count)| *count >= policy.tensions_anchor_min_converging_dimensions)
            .collect();
        ranked.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| js_locale_compare(&a.0, &b.0)));
        if let Some((observed_package, count)) = ranked.into_iter().next() {
            tensions.push(ConceptOwnershipTension {
                kind: ConceptOwnershipTensionKind::AnchorVsObservedCenter,
                observed_package,
                seed_package: seed.to_string(),
                value: count as f64,
            });
        }
    }

    (center, tensions)
}

fn classify_alignment(
    insufficient: bool,
    seed: &str,
    center: &ConceptOwnershipCenter,
    tensions: &[ConceptOwnershipTension],
) -> OwnershipAlignment {
    let divergent = tensions.iter().any(|t| t.kind.is_seed_vs());
    if insufficient {
        OwnershipAlignment::InsufficientEvidence
    } else if divergent {
        OwnershipAlignment::Divergent
    } else if [
        center.representation.as_deref(),
        center.usage.as_deref(),
        center.behavior.as_deref(),
        center.evolution.as_deref(),
    ]
    .into_iter()
    .all(|pkg| pkg.is_none() || pkg == Some(seed))
        && center
            .implementations
            .iter()
            .all(|pkg| pkg.as_str() == seed)
    {
        OwnershipAlignment::Aligned
    } else {
        OwnershipAlignment::Distributed
    }
}

fn collect_candidate_evidence(
    row: &PackageRow<'_>,
    facts: &OwnershipFacts,
    source_representation_total: usize,
    source_contract_total: usize,
) -> Vec<OwnershipEvidence> {
    let mut evidence: Vec<OwnershipEvidence> = Vec::new();
    let mut push = |dimension: OwnershipDimension, metric: &str, value: OwnershipEvidenceValue| {
        evidence.push(OwnershipEvidence {
            dimension,
            metric: metric.to_string(),
            package: row.package.clone(),
            value,
        });
    };

    if row.seed {
        push(
            OwnershipDimension::Declaration,
            "seed",
            OwnershipEvidenceValue::Bool(true),
        );
    }
    if row.representations > 0 {
        push(
            OwnershipDimension::Representation,
            "count",
            OwnershipEvidenceValue::Int(row.representations),
        );
        push(
            OwnershipDimension::Representation,
            "share",
            OwnershipEvidenceValue::Float(share(row.representations, facts.representation_total)),
        );
        if row.source_representations > 0 {
            push(
                OwnershipDimension::Representation,
                "sourceCount",
                OwnershipEvidenceValue::Int(row.source_representations),
            );
            push(
                OwnershipDimension::Representation,
                "sourceShare",
                OwnershipEvidenceValue::Float(share(
                    row.source_representations,
                    source_representation_total,
                )),
            );
        }
    }
    if row.implementations > 0 {
        push(
            OwnershipDimension::Implementation,
            "count",
            OwnershipEvidenceValue::Int(row.implementations),
        );
    }
    if row.references > 0 {
        push(
            OwnershipDimension::Reference,
            "count",
            OwnershipEvidenceValue::Int(row.references),
        );
        push(
            OwnershipDimension::Reference,
            "share",
            OwnershipEvidenceValue::Float(share(row.references, facts.reference_total)),
        );
    }
    if row.behaviors > 0 {
        push(
            OwnershipDimension::Behavior,
            "count",
            OwnershipEvidenceValue::Int(row.behaviors),
        );
        push(
            OwnershipDimension::Behavior,
            "share",
            OwnershipEvidenceValue::Float(share(row.behaviors, facts.behavior.total)),
        );
        push(
            OwnershipDimension::Behavior,
            "contract",
            OwnershipEvidenceValue::Int(row.contract),
        );
        if row.contract > 0 {
            push(
                OwnershipDimension::Behavior,
                "contractShare",
                OwnershipEvidenceValue::Float(share(row.contract, facts.behavior.contract_total)),
            );
        }
        if row.source_contract > 0 {
            push(
                OwnershipDimension::Behavior,
                "sourceContract",
                OwnershipEvidenceValue::Int(row.source_contract),
            );
            push(
                OwnershipDimension::Behavior,
                "sourceContractShare",
                OwnershipEvidenceValue::Float(share(row.source_contract, source_contract_total)),
            );
        }
    }
    if row.conversions > 0 {
        push(
            OwnershipDimension::Conversion,
            "count",
            OwnershipEvidenceValue::Int(row.conversions),
        );
    }
    if let Some(ev) = row.evolution
        && ev.support > 0
    {
        push(
            OwnershipDimension::Evolution,
            "support",
            OwnershipEvidenceValue::Int(ev.support),
        );
        push(
            OwnershipDimension::Evolution,
            "commits",
            OwnershipEvidenceValue::Int(ev.commits),
        );
        if ev.hotspot_representations > 0 {
            push(
                OwnershipDimension::Evolution,
                "hotspotRepresentations",
                OwnershipEvidenceValue::Int(ev.hotspot_representations),
            );
        }
        if let Some(strongest) = ev.couplings.first() {
            push(
                OwnershipDimension::Evolution,
                "strongestCoupling",
                OwnershipEvidenceValue::Int(strongest.co_change_commits),
            );
            push(
                OwnershipDimension::Evolution,
                "strongestConditional",
                OwnershipEvidenceValue::Float(strongest.conditional),
            );
            push(
                OwnershipDimension::Evolution,
                "strongestJaccard",
                OwnershipEvidenceValue::Float(strongest.jaccard),
            );
            push(
                OwnershipDimension::Evolution,
                "strongestContext",
                OwnershipEvidenceValue::String(strongest.context.as_str().to_string()),
            );
        }
    }
    if row.seed && !facts.architecture_signals.is_empty() {
        push(
            OwnershipDimension::Architecture,
            "profile",
            OwnershipEvidenceValue::String(facts.architecture_signals.join(", ")),
        );
    }
    if row.seed && facts.anchor.is_some() {
        push(
            OwnershipDimension::Intent,
            "anchored",
            OwnershipEvidenceValue::Bool(true),
        );
    }

    evidence
}

fn build_candidates(
    rows: &[PackageRow<'_>],
    facts: &OwnershipFacts,
    policy: &ConceptOwnershipPolicy,
    center: &ConceptOwnershipCenter,
    source_representation_total: usize,
    source_contract_total: usize,
) -> Vec<ConceptOwnershipCandidate> {
    let mut candidates: Vec<ConceptOwnershipCandidate> = rows
        .iter()
        .filter(|row| {
            row.seed
                || row.implementations > 0
                || row.representations >= policy.candidates_min_representations
                || row.behaviors >= policy.candidates_min_behaviors
                || share(row.references, facts.reference_total)
                    >= policy.candidates_min_reference_share
        })
        .map(|row| {
            let evidence = collect_candidate_evidence(
                row,
                facts,
                source_representation_total,
                source_contract_total,
            );
            let roles: Vec<OwnershipRole> = OwnershipRole::ALL
                .iter()
                .copied()
                .filter(|role| match role {
                    OwnershipRole::SemanticCenter => {
                        center.semantic.as_deref() == Some(row.package.as_str())
                    }
                    OwnershipRole::ImplementationCenter => {
                        center.implementations.iter().any(|p| p == &row.package)
                    }
                    OwnershipRole::UsageCenter => {
                        center.usage.as_deref() == Some(row.package.as_str())
                    }
                    OwnershipRole::RepresentationCenter => {
                        center.representation.as_deref() == Some(row.package.as_str())
                    }
                    OwnershipRole::BehaviorCenter => {
                        center.behavior.as_deref() == Some(row.package.as_str())
                    }
                    OwnershipRole::EvolutionCenter => {
                        center.evolution.as_deref() == Some(row.package.as_str())
                    }
                })
                .collect();
            let dimensions: Vec<OwnershipDimension> = OwnershipDimension::ALL
                .iter()
                .copied()
                .filter(|dim| evidence.iter().any(|e| e.dimension == *dim))
                .collect();

            ConceptOwnershipCandidate {
                dimensions,
                evidence,
                package: row.package.clone(),
                participation: ConceptOwnershipParticipation {
                    behaviors: row.behaviors,
                    conversions: row.conversions,
                    implementations: row.implementations,
                    references: row.references,
                    representations: row.representations,
                },
                roles,
            }
        })
        .collect();

    candidates.sort_by(|a, b| {
        b.dimensions
            .len()
            .cmp(&a.dimensions.len())
            .then_with(|| {
                b.participation
                    .representations
                    .cmp(&a.participation.representations)
            })
            .then_with(|| b.participation.references.cmp(&a.participation.references))
            .then_with(|| b.participation.behaviors.cmp(&a.participation.behaviors))
            .then_with(|| js_locale_compare(&a.package, &b.package))
    });

    candidates
}

fn collect_cautions(
    facts: &OwnershipFacts,
    policy: &ConceptOwnershipPolicy,
    insufficient: bool,
    center: &ConceptOwnershipCenter,
) -> Vec<OwnershipCaution> {
    let mut cautions: Vec<OwnershipCaution> = Vec::new();
    match &facts.evolution {
        None => cautions.push(OwnershipCaution {
            detail: "history unavailable".to_string(),
            kind: OwnershipCautionKind::SparseHistory,
        }),
        Some(ev_list) => {
            let max_support = ev_list.iter().map(|r| r.support).max().unwrap_or(0);
            if !insufficient && max_support < policy.evolution_center_min_historical_support {
                cautions.push(OwnershipCaution {
                    detail: format!(
                        "no package reaches historical support {}",
                        policy.evolution_center_min_historical_support
                    ),
                    kind: OwnershipCautionKind::SparseHistory,
                });
            }
        }
    }
    if let Some(anchor) = &facts.anchor {
        cautions.push(OwnershipCaution {
            detail: anchor
                .reason
                .clone()
                .unwrap_or_else(|| "seed package is anchored".to_string()),
            kind: OwnershipCautionKind::AnchoredSeed,
        });
    }
    if !insufficient && facts.contract_like && center.implementations.is_empty() {
        cautions.push(OwnershipCaution {
            detail: "explicit `implements` only; structural (object-literal, factory) conformance is not analyzed, so implementations may exist unseen".to_string(),
            kind: OwnershipCautionKind::NoImplementationEvidence,
        });
    }
    cautions
}

#[must_use]
pub fn assess_ownership(
    facts: &OwnershipFacts,
    policy: &ConceptOwnershipPolicy,
) -> ConceptOwnershipAnalysis {
    let seed = facts.concept.package.as_str();
    let rows = build_package_rows(facts, policy);
    let source_representation_total: usize = rows.iter().map(|r| r.source_representations).sum();
    let source_contract_total: usize = rows.iter().map(|r| r.source_contract).sum();
    let insufficient = facts.reference_total < policy.support_min_references
        && facts.behavior.total < policy.support_min_behaviors;

    let (center, tensions) = if insufficient {
        (ConceptOwnershipCenter::default(), Vec::new())
    } else {
        compute_centers_and_tensions(
            facts,
            policy,
            &rows,
            source_representation_total,
            source_contract_total,
        )
    };

    let alignment = classify_alignment(insufficient, seed, &center, &tensions);
    let candidates = build_candidates(
        &rows,
        facts,
        policy,
        &center,
        source_representation_total,
        source_contract_total,
    );
    let cautions = collect_cautions(facts, policy, insufficient, &center);

    ConceptOwnershipAnalysis {
        alignment,
        behavior: facts.behavior.clone(),
        candidates,
        cautions,
        center,
        concept: facts.concept.clone(),
        evolution: facts.evolution.clone(),
        overlap: facts.overlap.clone(),
        representation_kinds: facts.representation_kinds.clone(),
        tensions,
    }
}
