use rustc_hash::FxHashSet;

use crate::ordering::js_locale_compare;

use super::super::candidates::{
    MiscenteringPolicy, PackageShareEntry, RecenteringEvidenceSource, RecenteringFacts,
};
use super::super::percent;
use super::types::{
    GoverningBehavior, MiscenteringCaution, MiscenteringCautionKind, MiscenteringEvidence,
    MiscenteringEvidenceKind, MiscenteringEvidenceValue, MiscenteringSignal, ObservedCenter,
};

const ROWS_PER_FAMILY: usize = 5;

fn push_share_rows(
    evidence: &mut Vec<MiscenteringEvidence>,
    family: MiscenteringEvidenceKind,
    rows: &[PackageShareEntry],
    metric: &str,
    source: RecenteringEvidenceSource,
    supporting: &[MiscenteringEvidenceKind],
    home: &str,
) {
    let mut sorted: Vec<&PackageShareEntry> = rows.iter().collect();
    sorted.sort_by(|a, b| {
        b.share
            .total_cmp(&a.share)
            .then_with(|| js_locale_compare(&a.package, &b.package))
    });
    for row in sorted.into_iter().take(ROWS_PER_FAMILY) {
        evidence.push(MiscenteringEvidence {
            kind: family,
            metric: metric.to_string(),
            package: Some(row.package.clone()),
            source,
            supports: supporting.contains(&family) && row.package != home,
            value: MiscenteringEvidenceValue::Float(row.share),
        });
    }
}

pub(super) fn build_evidence(
    facts: &RecenteringFacts,
    governing: &[GoverningBehavior],
    governing_total: usize,
    dependency_shares: &[PackageShareEntry],
    supporting: &[MiscenteringEvidenceKind],
    home: &str,
) -> Vec<MiscenteringEvidence> {
    let evolution_center = facts.placement.evolution_center.as_deref();
    let mut evidence: Vec<MiscenteringEvidence> = Vec::new();
    let mut top_governing: Vec<&GoverningBehavior> =
        governing.iter().filter(|item| item.count > 0).collect();
    top_governing.sort_by(|a, b| {
        b.count
            .cmp(&a.count)
            .then_with(|| js_locale_compare(&a.package, &b.package))
    });
    for row in top_governing.into_iter().take(ROWS_PER_FAMILY) {
        evidence.push(MiscenteringEvidence {
            kind: MiscenteringEvidenceKind::BehavioralLocality,
            metric: "governing-behavior-share".to_string(),
            package: Some(row.package.clone()),
            source: RecenteringEvidenceSource::ConceptOwnership,
            supports: supporting.contains(&MiscenteringEvidenceKind::BehavioralLocality)
                && row.package != home,
            value: MiscenteringEvidenceValue::Float(row.count as f64 / governing_total as f64),
        });
    }
    evidence.push(MiscenteringEvidence {
        kind: MiscenteringEvidenceKind::BehavioralLocality,
        metric: "locality-shape".to_string(),
        package: None,
        source: RecenteringEvidenceSource::ConceptLocality,
        supports: false,
        value: MiscenteringEvidenceValue::String(facts.locality.shape.as_str().to_string()),
    });

    push_share_rows(
        &mut evidence,
        MiscenteringEvidenceKind::SymbolDistribution,
        &facts.representation_shares,
        "representation-share",
        RecenteringEvidenceSource::ConceptDistribution,
        supporting,
        home,
    );
    push_share_rows(
        &mut evidence,
        MiscenteringEvidenceKind::ConsumerGravity,
        &facts.reference_shares,
        "reference-share",
        RecenteringEvidenceSource::ConceptDistribution,
        supporting,
        home,
    );
    push_share_rows(
        &mut evidence,
        MiscenteringEvidenceKind::DependencyGravity,
        dependency_shares,
        "seed-module-import-site-share",
        RecenteringEvidenceSource::BoundaryInteraction,
        supporting,
        home,
    );

    for boundary in &facts.boundaries {
        let both = !boundary.concept_importing_modules.is_empty()
            && !boundary.concept_imported_modules.is_empty();
        let mut modules = boundary.concept_importing_modules.clone();
        modules.extend(boundary.concept_imported_modules.iter().cloned());
        evidence.push(MiscenteringEvidence {
            kind: MiscenteringEvidenceKind::BoundaryCrossing,
            metric: if both {
                "concept-modules-on-both-sides".to_string()
            } else {
                "boundary-edge".to_string()
            },
            package: Some(boundary.foreign_package.clone()),
            source: RecenteringEvidenceSource::BoundaryInteraction,
            supports: both
                && supporting.contains(&MiscenteringEvidenceKind::BoundaryCrossing)
                && boundary.foreign_package != home,
            value: MiscenteringEvidenceValue::Strings(modules),
        });
    }

    evidence.push(MiscenteringEvidence {
        kind: MiscenteringEvidenceKind::ConceptDistribution,
        metric: "shapes".to_string(),
        package: None,
        source: RecenteringEvidenceSource::ConceptDistribution,
        supports: supporting.contains(&MiscenteringEvidenceKind::ConceptDistribution),
        value: MiscenteringEvidenceValue::Strings(
            facts
                .distribution_shapes
                .iter()
                .map(|s| s.as_str().to_string())
                .collect(),
        ),
    });
    evidence.push(MiscenteringEvidence {
        kind: MiscenteringEvidenceKind::Ownership,
        metric: "alignment".to_string(),
        package: None,
        source: RecenteringEvidenceSource::ConceptOwnership,
        supports: false,
        value: MiscenteringEvidenceValue::String(facts.alignment.as_str().to_string()),
    });

    for (metric, pkg) in [
        (
            "representation-center",
            facts.placement.representation_center.as_deref(),
        ),
        ("usage-center", facts.placement.usage_center.as_deref()),
        ("evolution-center", evolution_center),
    ] {
        let Some(pkg) = pkg else {
            continue;
        };
        evidence.push(MiscenteringEvidence {
            kind: MiscenteringEvidenceKind::Ownership,
            metric: metric.to_string(),
            package: Some(pkg.to_string()),
            source: RecenteringEvidenceSource::ConceptOwnership,
            supports: metric == "evolution-center"
                && supporting.contains(&MiscenteringEvidenceKind::Ownership)
                && pkg != home,
            value: MiscenteringEvidenceValue::String(pkg.to_string()),
        });
    }

    evidence
}

#[allow(clippy::too_many_arguments)]
pub(super) fn build_cautions(
    facts: &RecenteringFacts,
    centers: &[ObservedCenter],
    home: &str,
    anchored: &FxHashSet<&str>,
    contract: bool,
    foreign_adapters: usize,
    consumption_heavy: bool,
    m_policy: &MiscenteringPolicy,
) -> Vec<MiscenteringCaution> {
    let mut cautions: Vec<MiscenteringCaution> = Vec::new();
    if foreign_adapters > 0 {
        cautions.push(MiscenteringCaution {
            detail: format!(
                "{foreign_adapters} implementation(s) of the {} outside {home} read as adapters and do not count as governing behavior",
                facts.seed.kind.as_str()
            ),
            kind: MiscenteringCautionKind::AdapterImplementations,
        });
    }
    if anchored.contains(home) {
        let reason_suffix = match &facts.intent.anchor_reason {
            Some(reason) => format!(" ({reason})"),
            None => String::new(),
        };
        cautions.push(MiscenteringCaution {
            detail: format!(
                "{home} is anchored{reason_suffix}; treat this as architecture evidence, not a relocation suggestion"
            ),
            kind: MiscenteringCautionKind::DeclaredHomeAnchored,
        });
    }
    for center in centers {
        if center.target != home && center.anchored && center.gravity >= m_policy.split.min_share {
            cautions.push(MiscenteringCaution {
                detail: format!(
                    "{} holds {} of gravity and is anchored",
                    center.target,
                    percent(center.gravity)
                ),
                kind: MiscenteringCautionKind::ObservedCenterAnchored,
            });
        }
    }
    let foreign_returns: usize = facts
        .behavior
        .by_package
        .iter()
        .filter(|row| row.package != home)
        .map(|row| row.by_kind.return_count)
        .sum();
    if contract && facts.contract_without_implementations && foreign_returns > 0 {
        cautions.push(MiscenteringCaution {
            detail: format!(
                "no `implements` names this {}; {foreign_returns} foreign function(s) returning it may be adapter factories, which structural evidence cannot tell from governing behavior",
                facts.seed.kind.as_str()
            ),
            kind: MiscenteringCautionKind::UnobservedConformance,
        });
    }
    if consumption_heavy {
        cautions.push(MiscenteringCaution {
            detail: format!(
                "{} source behaviors accept or construct the concept beside {} that implement, convert, or return it",
                facts.behavior.weak, facts.behavior.strong
            ),
            kind: MiscenteringCautionKind::ConsumptionHeavy,
        });
    }
    if !facts.intent.representation_boundaries.is_empty() {
        cautions.push(MiscenteringCaution {
            detail: format!(
                "{} overlap partner(s) with converters in another package; a semantic/persistence split may be intentional",
                facts.intent.representation_boundaries.len()
            ),
            kind: MiscenteringCautionKind::RepresentationBoundary,
        });
    }
    cautions
}

#[allow(clippy::too_many_arguments)]
pub(super) fn format_summary(
    signal: MiscenteringSignal,
    name: &str,
    home: &str,
    home_gravity: f64,
    top: &ObservedCenter,
    supporting: &[MiscenteringEvidenceKind],
    foreign_behavior_share: f64,
    governing: &[GoverningBehavior],
    centers: &[ObservedCenter],
    m_policy: &MiscenteringPolicy,
) -> String {
    match signal {
        MiscenteringSignal::ExternalGravity => format!(
            "{name} is declared in {home} ({}) while gravity points to {} ({}) across {}",
            percent(home_gravity),
            top.target,
            percent(top.gravity),
            supporting
                .iter()
                .map(|k| k.as_str())
                .collect::<Vec<_>>()
                .join(", ")
        ),
        MiscenteringSignal::BoundaryDrift => format!(
            "{name} keeps its symbols in {home} while {} of governing behavior sits in {}",
            percent(foreign_behavior_share),
            governing
                .iter()
                .filter(|row| row.package != home && row.count > 0)
                .map(|row| row.package.as_str())
                .collect::<Vec<_>>()
                .join(", ")
        ),
        MiscenteringSignal::SplitGravity => format!(
            "{name} has no dominant observed center: {}",
            centers
                .iter()
                .filter(|center| center.gravity >= m_policy.split.min_share)
                .map(|center| format!("{} {}", center.target, percent(center.gravity)))
                .collect::<Vec<_>>()
                .join(", ")
        ),
    }
}
