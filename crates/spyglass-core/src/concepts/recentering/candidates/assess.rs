use indexmap::IndexSet;
use rustc_hash::{FxHashMap, FxHashSet};

use crate::concepts::locality::{BehavioralLocalityCautionKind, BehavioralLocalityShape};
use crate::concepts::ownership::ConceptOwnershipTensionKind;
use crate::ordering::js_locale_compare;

use super::super::percent;
use super::evidence::{EvaluatedTension, build_candidate_evidence, optional_share};
use super::policy::ConceptRecenteringPolicy;
use super::types::{
    RecenteringBehaviorPackageRow, RecenteringBoundaryUse, RecenteringCandidate,
    RecenteringCandidateShape, RecenteringCandidateSummary, RecenteringCaution,
    RecenteringCautionKind, RecenteringDimension, RecenteringEvidenceSource,
    RecenteringEvidenceValue, RecenteringFacts, RecenteringShapeCounts, RecenteringSourceCoupling,
    RecenteringStatus, RecenteringSubject, RecenteringSubjectKind, RecenteringTension,
    RecenteringTensionCounts,
};

fn contract_strong_in(row: &RecenteringBehaviorPackageRow) -> usize {
    row.by_kind.conversion + row.by_kind.return_count
}

fn collect_ownership_tensions(
    facts: &RecenteringFacts,
    strong_by_package: &FxHashMap<&str, &RecenteringBehaviorPackageRow>,
    policy: &ConceptRecenteringPolicy,
    tensions: &mut Vec<EvaluatedTension>,
) {
    let strong_in = |pkg: &str| strong_by_package.get(pkg).map_or(0, |row| row.strong);
    for tension in &facts.ownership_tensions {
        match tension.kind {
            ConceptOwnershipTensionKind::SeedVsBehavior => {
                tensions.push(EvaluatedTension {
                    dimension: RecenteringDimension::Behavior,
                    kind: RecenteringTension::SemanticVsBehavior,
                    package: Some(tension.observed_package.clone()),
                    source: RecenteringEvidenceSource::ConceptOwnership,
                    strong: strong_in(&tension.observed_package)
                        >= policy.candidates.min_strong_behaviors,
                    value: RecenteringEvidenceValue::Float(tension.value),
                });
            }
            ConceptOwnershipTensionKind::SeedVsRepresentation => {
                tensions.push(EvaluatedTension {
                    dimension: RecenteringDimension::Representation,
                    kind: RecenteringTension::SemanticVsRepresentation,
                    package: Some(tension.observed_package.clone()),
                    source: RecenteringEvidenceSource::ConceptOwnership,
                    strong: true,
                    value: RecenteringEvidenceValue::Float(tension.value),
                });
            }
            ConceptOwnershipTensionKind::SeedVsEvolution => {
                tensions.push(EvaluatedTension {
                    dimension: RecenteringDimension::Evolution,
                    kind: RecenteringTension::SemanticVsEvolution,
                    package: Some(tension.observed_package.clone()),
                    source: RecenteringEvidenceSource::ConceptOwnership,
                    strong: false,
                    value: RecenteringEvidenceValue::Float(tension.value),
                });
            }
            ConceptOwnershipTensionKind::AnchorVsObservedCenter => {
                tensions.push(EvaluatedTension {
                    dimension: RecenteringDimension::Intent,
                    kind: RecenteringTension::AnchorConflict,
                    package: Some(tension.observed_package.clone()),
                    source: RecenteringEvidenceSource::Anchor,
                    strong: false,
                    value: RecenteringEvidenceValue::Float(tension.value),
                });
            }
            ConceptOwnershipTensionKind::UsageVsSemanticCenter => {}
        }
    }
}

fn collect_shapes(
    facts: &RecenteringFacts,
    policy: &ConceptRecenteringPolicy,
    tensions: &[EvaluatedTension],
    friction: &[&RecenteringBoundaryUse],
    cross_couplings: &[RecenteringSourceCoupling],
    genuinely_spread: bool,
) -> Vec<RecenteringCandidateShape> {
    let seed = facts.placement.seed_package.as_str();
    let behavior = &facts.behavior;
    let implementation_centers = &facts.placement.implementation_centers;

    let has = |kind: RecenteringTension| tensions.iter().any(|item| item.kind == kind);
    let points_at = |kind: RecenteringTension, pkg: &str| {
        tensions
            .iter()
            .any(|item| item.kind == kind && item.package.as_deref() == Some(pkg))
    };
    let strong_behavior_at = tensions
        .iter()
        .find(|item| item.kind == RecenteringTension::SemanticVsBehavior && item.strong)
        .and_then(|item| item.package.as_deref());
    let representation_at = tensions
        .iter()
        .find(|item| item.kind == RecenteringTension::SemanticVsRepresentation)
        .and_then(|item| item.package.as_deref());

    let mut shapes: Vec<RecenteringCandidateShape> = Vec::new();
    if let Some(pkg) = strong_behavior_at
        && (points_at(RecenteringTension::SemanticVsRepresentation, pkg)
            || points_at(RecenteringTension::SemanticVsEvolution, pkg)
            || points_at(RecenteringTension::DependencyMisalignment, pkg))
    {
        shapes.push(RecenteringCandidateShape::MisCentered);
    }
    if has(RecenteringTension::BehavioralScatter) {
        shapes.push(RecenteringCandidateShape::BehaviorallyScattered);
    }
    let strong_primary_at = if behavior.strong >= policy.candidates.min_strong_behaviors {
        behavior.primary_strong_package.as_deref()
    } else {
        None
    };
    if let Some(rep_pkg) = representation_at
        && (strong_primary_at == Some(rep_pkg)
            || facts.placement.evolution_center.as_deref() == Some(rep_pkg))
    {
        shapes.push(RecenteringCandidateShape::RepresentationDrift);
    }
    if has(RecenteringTension::ImplementationScatter)
        || (!implementation_centers.is_empty()
            && !implementation_centers.iter().any(|p| p == seed)
            && strong_behavior_at
                .is_some_and(|pkg| implementation_centers.iter().any(|p| p == pkg)))
    {
        shapes.push(RecenteringCandidateShape::ImplementationDrift);
    }
    if genuinely_spread
        && friction.iter().any(|boundary| {
            cross_couplings.iter().any(|pair| {
                (pair.left_package == boundary.from && pair.right_package == boundary.to)
                    || (pair.left_package == boundary.to && pair.right_package == boundary.from)
            })
        })
    {
        shapes.push(RecenteringCandidateShape::BoundaryStrained);
    }
    shapes
}

fn collect_cautions(
    facts: &RecenteringFacts,
    policy: &ConceptRecenteringPolicy,
    distributed: bool,
    concentrated: bool,
) -> Vec<RecenteringCaution> {
    let behavior = &facts.behavior;
    let mut cautions: Vec<RecenteringCaution> = Vec::new();
    if behavior.weak > behavior.strong {
        cautions.push(RecenteringCaution {
            detail: format!(
                "{} source behaviors accept or construct the concept beside {} that implement, convert, or return it",
                behavior.weak, behavior.strong
            ),
            kind: RecenteringCautionKind::ParameterConsumerDominated,
        });
    }
    if behavior.strong < policy.candidates.min_strong_behaviors {
        cautions.push(RecenteringCaution {
            detail: format!(
                "{} strong source behaviors; below {} no behavior tension is strong",
                behavior.strong, policy.candidates.min_strong_behaviors
            ),
            kind: RecenteringCautionKind::SparseStrongBehavior,
        });
    }
    if distributed && concentrated && behavior.strong >= policy.candidates.min_strong_behaviors {
        let pct = percent(behavior.top_two_strong_module_share.unwrap_or(0.0));
        cautions.push(RecenteringCaution {
            detail: format!(
                "two modules hold {pct} of strong source behavior; the distributed shape rests on small satellites"
            ),
            kind: RecenteringCautionKind::BehaviorallyConcentrated,
        });
    }
    if !facts.intent.representation_boundaries.is_empty() {
        cautions.push(RecenteringCaution {
            detail: format!(
                "{} overlap partner(s) with converters in another package; a semantic/persistence split may be intentional",
                facts.intent.representation_boundaries.len()
            ),
            kind: RecenteringCautionKind::RepresentationBoundary,
        });
    }
    for caution in &facts.locality_cautions {
        let mapped = match caution.kind {
            BehavioralLocalityCautionKind::TestHeavyBehavior => {
                Some(RecenteringCautionKind::TestHeavyBehavior)
            }
            BehavioralLocalityCautionKind::StructuralConformanceUnobserved => {
                Some(RecenteringCautionKind::StructuralConformanceUnobserved)
            }
            BehavioralLocalityCautionKind::TargetScopedHistory => {
                Some(RecenteringCautionKind::TargetScopedHistory)
            }
            BehavioralLocalityCautionKind::SparseSourceBehavior
            | BehavioralLocalityCautionKind::DisconnectedStaticPath => None,
        };
        if let Some(kind) = mapped {
            cautions.push(RecenteringCaution {
                detail: caution.detail.clone(),
                kind,
            });
        }
    }
    cautions
}

#[must_use]
pub fn assess_recentering(
    facts: &RecenteringFacts,
    policy: &ConceptRecenteringPolicy,
) -> Option<RecenteringCandidate> {
    let seed = facts.placement.seed_package.as_str();
    let behavior = &facts.behavior;
    let locality = &facts.locality;
    let strong_by_package: FxHashMap<&str, &RecenteringBehaviorPackageRow> = behavior
        .by_package
        .iter()
        .map(|row| (row.package.as_str(), row))
        .collect();
    let returning_in = |pkg: &str| {
        strong_by_package
            .get(pkg)
            .map_or(0, |row| row.by_kind.return_count)
    };

    let mut tensions: Vec<EvaluatedTension> = Vec::new();
    collect_ownership_tensions(facts, &strong_by_package, policy, &mut tensions);

    let strong_packages: Vec<&RecenteringBehaviorPackageRow> = behavior
        .by_package
        .iter()
        .filter(|row| row.strong > 0)
        .collect();
    let distributed = locality.shape == BehavioralLocalityShape::CrossPackageDistributed;
    let concentrated = behavior
        .top_two_strong_module_share
        .is_some_and(|s| s >= policy.scatter.max_top_two_module_share);
    let weak_share = optional_share(behavior.weak, behavior.source).unwrap_or(0.0);
    let broadly_used = weak_share > policy.scatter.max_weak_share;
    let genuinely_spread = distributed && !concentrated && !broadly_used;

    if genuinely_spread
        && behavior.strong >= policy.candidates.min_strong_behaviors
        && behavior.strong_modules >= policy.scatter.min_strong_modules
        && strong_packages.len() >= policy.scatter.min_strong_packages
    {
        tensions.push(EvaluatedTension {
            dimension: RecenteringDimension::Locality,
            kind: RecenteringTension::BehavioralScatter,
            package: None,
            source: RecenteringEvidenceSource::ConceptLocality,
            strong: true,
            value: RecenteringEvidenceValue::Strings(
                strong_packages
                    .iter()
                    .map(|row| row.package.clone())
                    .collect(),
            ),
        });
    }

    let implementation_centers = &facts.placement.implementation_centers;
    if !implementation_centers.is_empty() {
        let supporting: Vec<&RecenteringBehaviorPackageRow> = behavior
            .by_package
            .iter()
            .filter(|row| {
                row.package != seed
                    && !implementation_centers.contains(&row.package)
                    && contract_strong_in(row) > 0
            })
            .collect();
        let total: usize = supporting.iter().map(|row| contract_strong_in(row)).sum();
        if total >= policy.implementation_scatter.min_supporting_behaviors {
            tensions.push(EvaluatedTension {
                dimension: RecenteringDimension::Implementation,
                kind: RecenteringTension::ImplementationScatter,
                package: None,
                source: RecenteringEvidenceSource::ConceptOwnership,
                strong: false,
                value: RecenteringEvidenceValue::Strings(
                    supporting.iter().map(|row| row.package.clone()).collect(),
                ),
            });
        }
    }

    let friction: Vec<&RecenteringBoundaryUse> = facts
        .boundaries
        .iter()
        .filter(|boundary| {
            boundary.import_sites >= policy.boundary_friction.min_import_sites
                && boundary.source_modules >= policy.boundary_friction.min_source_modules
                && !boundary.concept_importing_modules.is_empty()
                && !boundary.concept_imported_modules.is_empty()
                && returning_in(&boundary.foreign_package)
                    >= policy.boundary_friction.min_foreign_return_behaviors
        })
        .collect();
    for boundary in &friction {
        tensions.push(EvaluatedTension {
            dimension: RecenteringDimension::Boundary,
            kind: RecenteringTension::BoundaryFriction,
            package: Some(boundary.foreign_package.clone()),
            source: RecenteringEvidenceSource::BoundaryInteraction,
            strong: genuinely_spread,
            value: RecenteringEvidenceValue::Int(boundary.import_sites),
        });
    }

    let primary = behavior.primary_strong_package.as_deref();
    if let Some(primary_pkg) = primary
        && primary_pkg != seed
        && behavior.strong >= policy.candidates.min_strong_behaviors
        && behavior.primary_strong_share.unwrap_or(0.0)
            >= policy.dependency_misalignment.min_strong_share
    {
        let total: usize = facts
            .seed_import_sites
            .iter()
            .map(|row| row.import_sites)
            .sum();
        let from_primary = facts
            .seed_import_sites
            .iter()
            .find(|row| row.package == primary_pkg)
            .map_or(0, |row| row.import_sites);
        if let Some(import_share) = optional_share(from_primary, total)
            && import_share >= policy.dependency_misalignment.min_seed_import_site_share
        {
            tensions.push(EvaluatedTension {
                dimension: RecenteringDimension::Dependency,
                kind: RecenteringTension::DependencyMisalignment,
                package: Some(primary_pkg.to_string()),
                source: RecenteringEvidenceSource::BoundaryInteraction,
                strong: false,
                value: RecenteringEvidenceValue::Float(import_share),
            });
        }
    }

    let cross_couplings: &[RecenteringSourceCoupling] = facts
        .history
        .as_ref()
        .map_or(&[], |h| h.cross_package_couplings.as_slice());
    if cross_couplings.len() >= policy.temporal.min_cross_package_couplings {
        tensions.push(EvaluatedTension {
            dimension: RecenteringDimension::Evolution,
            kind: RecenteringTension::TemporalMisalignment,
            package: None,
            source: RecenteringEvidenceSource::ChangeCoupling,
            strong: false,
            value: RecenteringEvidenceValue::Int(cross_couplings.len()),
        });
    }

    if tensions.is_empty() {
        return None;
    }

    let mut shapes = collect_shapes(
        facts,
        policy,
        &tensions,
        &friction,
        cross_couplings,
        genuinely_spread,
    );

    let dimension_set: IndexSet<RecenteringDimension> =
        tensions.iter().map(|item| item.dimension).collect();
    let dimensions: Vec<RecenteringDimension> = dimension_set.into_iter().collect();
    let strong_tensions: Vec<RecenteringTension> = tensions
        .iter()
        .filter(|item| item.strong)
        .map(|item| item.kind)
        .collect();
    let eligible =
        dimensions.len() >= policy.candidates.min_evidence_dimensions && !shapes.is_empty();

    let status = if eligible {
        if facts.intent.seed_anchored {
            RecenteringStatus::Protected
        } else {
            RecenteringStatus::Candidate
        }
    } else {
        RecenteringStatus::InsufficientEvidence
    };
    if status == RecenteringStatus::Protected {
        shapes.push(RecenteringCandidateShape::IntentProtected);
    }

    let cautions = collect_cautions(facts, policy, distributed, concentrated);
    let evidence = build_candidate_evidence(facts, &tensions, &friction, primary, seed);
    let tension_kinds = tensions.into_iter().map(|item| item.kind).collect();

    Some(RecenteringCandidate {
        behavior: behavior.clone(),
        cautions,
        current_placement: facts.placement.clone(),
        dimensions,
        evidence,
        history: facts.history.clone(),
        id: facts.concept.id.clone(),
        intent: facts.intent.clone(),
        locality: locality.clone(),
        shapes,
        status,
        strong_tensions,
        subject: RecenteringSubject {
            concept: facts.concept.clone(),
            kind: RecenteringSubjectKind::ConceptFamily,
        },
        tensions: tension_kinds,
    })
}

pub fn sort_recentering_candidates(candidates: &mut [RecenteringCandidate]) {
    let support = |item: &RecenteringCandidate| -> usize {
        item.history
            .as_ref()
            .map_or(0, |h| h.hotspot_modules + h.cross_package_couplings.len())
    };
    candidates.sort_by(|a, b| {
        b.strong_tensions
            .len()
            .cmp(&a.strong_tensions.len())
            .then_with(|| b.dimensions.len().cmp(&a.dimensions.len()))
            .then_with(|| b.behavior.strong.cmp(&a.behavior.strong))
            .then_with(|| support(b).cmp(&support(a)))
            .then_with(|| js_locale_compare(&a.subject.concept.name, &b.subject.concept.name))
    });
}

#[must_use]
pub fn summarize_candidates(
    emitted: &[RecenteringCandidate],
    evaluated: usize,
) -> RecenteringCandidateSummary {
    let mut by_shape = RecenteringShapeCounts::default();
    let mut by_tension = RecenteringTensionCounts::default();
    let mut candidates = 0usize;
    let mut protected = 0usize;
    let mut insufficient_evidence = 0usize;

    for item in emitted {
        for &shape in &item.shapes {
            by_shape.increment(shape);
        }
        let mut seen_tensions: FxHashSet<RecenteringTension> = FxHashSet::default();
        for &tension in &item.tensions {
            if seen_tensions.insert(tension) {
                by_tension.increment(tension);
            }
        }
        match item.status {
            RecenteringStatus::Candidate => candidates += 1,
            RecenteringStatus::Protected => protected += 1,
            RecenteringStatus::InsufficientEvidence => insufficient_evidence += 1,
        }
    }

    RecenteringCandidateSummary {
        by_shape,
        by_tension,
        candidates,
        evaluated,
        insufficient_evidence,
        protected,
    }
}
