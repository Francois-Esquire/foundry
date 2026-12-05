mod assess;
mod behavior;
mod evolution;
mod types;

#[cfg(test)]
mod tests;

use std::collections::{BTreeMap, BTreeSet};

use rustc_hash::FxHashMap;

use crate::concepts::overlap::ConceptIdentity;
use crate::ordering::js_locale_compare;

use behavior::{behavior_of, representation_kinds_of};
use evolution::{evolution_of, index_temporal};

pub use assess::assess_ownership;
pub use types::{
    BehaviorKindCounts, BehaviorMemberKind, BehaviorParticipantRole, ConceptBehaviorDistribution,
    ConceptBehaviorPackageSummary, ConceptBehaviorParticipant, ConceptEvolutionCoupling,
    ConceptEvolutionEvidence, ConceptEvolutionHotspot, ConceptOwnershipAnalysis,
    ConceptOwnershipCandidate, ConceptOwnershipCenter, ConceptOwnershipInput,
    ConceptOwnershipOverlapContext, ConceptOwnershipParticipation, ConceptOwnershipPolicy,
    ConceptOwnershipReport, ConceptOwnershipSummary, ConceptOwnershipTension,
    ConceptOwnershipTensionKind, ConceptRepresentationKinds, OwnershipAlignment, OwnershipAnchor,
    OwnershipAnchorNotice, OwnershipCaution, OwnershipCautionKind, OwnershipClassMemberInput,
    OwnershipDeclarationInput, OwnershipDimension, OwnershipEvidence, OwnershipEvidenceValue,
    OwnershipFacts, OwnershipHotspotInput, OwnershipRole, PackageConversionCount,
    ParticipantLineRange, TemporalOwnershipInput,
};

#[must_use]
pub fn analyze_concept_ownership(
    input: &ConceptOwnershipInput<'_>,
    policy: &ConceptOwnershipPolicy,
) -> ConceptOwnershipReport {
    let temporal = input.temporal.and_then(|t| index_temporal(t, policy));

    let mut overlap_by_seed: FxHashMap<String, Vec<ConceptOwnershipOverlapContext>> =
        FxHashMap::default();
    let mut conversions_by_seed: FxHashMap<String, BTreeMap<String, usize>> = FxHashMap::default();

    for candidate in &input.overlap.candidates {
        for (mine, other) in [
            (&candidate.left, &candidate.right),
            (&candidate.right, &candidate.left),
        ] {
            if !mine.in_target {
                continue;
            }
            let mut packages: BTreeSet<String> = BTreeSet::new();
            for conversion in &candidate.conversions {
                let pkg = input
                    .package_by_file
                    .get(&conversion.file)
                    .cloned()
                    .unwrap_or_else(|| "<root>".to_string());
                packages.insert(pkg.clone());
                *conversions_by_seed
                    .entry(mine.id.clone())
                    .or_default()
                    .entry(pkg)
                    .or_insert(0) += 1;
            }
            let representation_boundary =
                other.package != mine.package && packages.contains(&other.package);
            overlap_by_seed.entry(mine.id.clone()).or_default().push(
                ConceptOwnershipOverlapContext {
                    conversion_packages: packages.into_iter().collect(),
                    other: other.clone(),
                    representation_boundary,
                },
            );
        }
    }

    let mut concepts: Vec<ConceptOwnershipAnalysis> = Vec::new();
    for family in &input.inventory.families {
        let Some(analysis) = &family.distribution_analysis else {
            continue;
        };
        let seed_package = family.seed.declaration.package.clone();
        let contract_like = input
            .declarations_by_file
            .get(&family.seed.declaration.file)
            .and_then(|decls| decls.get(&family.seed.name))
            .is_some_and(|decl| decl.contract_like);

        let mut conversions: Vec<PackageConversionCount> = conversions_by_seed
            .get(&family.seed.id)
            .map(|counts| {
                counts
                    .iter()
                    .map(|(pkg, &count)| PackageConversionCount {
                        package: pkg.clone(),
                        count,
                    })
                    .collect()
            })
            .unwrap_or_default();
        conversions.sort_by(|a, b| {
            b.count
                .cmp(&a.count)
                .then_with(|| js_locale_compare(&a.package, &b.package))
        });

        let mut overlap = overlap_by_seed
            .get(&family.seed.id)
            .cloned()
            .unwrap_or_default();
        overlap.sort_by(|a, b| js_locale_compare(&a.other.id, &b.other.id));

        let anchor_notice =
            input
                .anchor
                .filter(|a| a.target == seed_package)
                .map(|a| OwnershipAnchorNotice {
                    reason: a.reason.clone(),
                });

        let architecture_signals = if seed_package == input.target {
            input.architecture_signals.to_vec()
        } else {
            Vec::new()
        };

        let facts = OwnershipFacts {
            anchor: anchor_notice,
            architecture_signals,
            behavior: behavior_of(family, input.declarations_by_file),
            concept: ConceptIdentity {
                file: family.seed.declaration.file.clone(),
                id: family.seed.id.clone(),
                in_target: true,
                kind: family.seed.kind,
                name: family.seed.name.clone(),
                package: seed_package,
            },
            contract_like,
            conversions,
            evolution: temporal.as_ref().map(|idx| evolution_of(family, idx)),
            overlap,
            packages: analysis.packages.clone(),
            reference_total: analysis.references.total,
            representation_kinds: representation_kinds_of(family),
            representation_total: analysis.representations.total,
        };
        concepts.push(assess_ownership(&facts, policy));
    }

    let count_alignment = |alignment: OwnershipAlignment| {
        concepts.iter().filter(|c| c.alignment == alignment).count()
    };

    let summary = ConceptOwnershipSummary {
        aligned: count_alignment(OwnershipAlignment::Aligned),
        analyzed: concepts.len(),
        distributed: count_alignment(OwnershipAlignment::Distributed),
        divergent: count_alignment(OwnershipAlignment::Divergent),
        insufficient_evidence: count_alignment(OwnershipAlignment::InsufficientEvidence),
        tensions: concepts.iter().map(|c| c.tensions.len()).sum(),
    };

    ConceptOwnershipReport {
        concepts,
        summary,
        target: input.target.to_string(),
    }
}
